import type { CatalogSnapshotV1, DetailMake, DetailModel } from '@boat-catalog/schema';
import {
  ARTIFACTS, compressBrotli, createServer, exportStaticRelease, IMMUTABLE_CACHE_CONTROL, loadRelease,
  loadRemoteRelease, POINTER_CACHE_CONTROL, publishToR2, ReleaseIntegrityError, rollbackR2Release, sha256,
} from '@boat-catalog/service';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { golden, tempDir } from './helpers.js';

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function httpGet(port: number, path: string): Promise<{ status: number; json: <T>() => T }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode ?? 0, json: <T>() => JSON.parse(body.toString('utf8')) as T });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const LEAK_MARKER = 'LEAK_MARKER_MUST_NOT_EXPORT';

function writeReleaseDir(dir: string, snapshot: CatalogSnapshotV1): void {
  mkdirSync(dir, { recursive: true });
  // Inject non-public fields at every nesting level to verify deep allowlisting.
  const dirtySnapshot = {
    ...snapshot,
    top_secret_snap: LEAK_MARKER,
    makes: snapshot.makes.map((make, idx) => (idx === 0 ? { ...make, secret_make: LEAK_MARKER } : make)),
    models: snapshot.models.map((model) =>
      model.id === 'beneteau-oceanis-40'
        ? {
            ...model,
            secret_model: LEAK_MARKER,
            dims: { ...model.dims, secret_dim: LEAK_MARKER },
            variants: (model.variants ?? []).map((v, idx) =>
              idx === 0 ? { ...v, secret_variant: LEAK_MARKER, dims: { ...v.dims, secret_vdim: LEAK_MARKER } } : v),
          }
        : model),
    redirects: snapshot.redirects.map((r, idx) => (idx === 0 ? { ...r, secret_redirect: LEAK_MARKER } : r)),
  };

  const makes: Record<string, DetailMake> = {};
  for (const make of snapshot.makes) {
    makes[make.id] = {
      ...make,
      ...(make.id === 'beneteau' ? { secret_detail_make: LEAK_MARKER } : {}),
    } as unknown as DetailMake;
  }
  const models: Record<string, DetailModel> = {};
  for (const model of snapshot.models) {
    models[model.id] = {
      id: model.id,
      make_id: model.make_id,
      ...(model.family ? { family: model.family } : {}),
      model: model.model,
      ...(model.full_name ? { full_name: model.full_name } : {}),
      ...(model.aliases ? { aliases: model.aliases } : {}),
      vessel_type: model.vessel_type,
      ...model.dims,
      ...(model.variants
        ? {
            variants: model.variants.map((v, idx) => ({
              id: v.id,
              name: v.name,
              ...v.dims,
              ...(model.id === 'beneteau-oceanis-40' && idx === 0 ? { secret_detail_variant: LEAK_MARKER } : {}),
            })),
          }
        : {}),
      ...(model.id === 'beneteau-oceanis-40' ? { private_internal_note: LEAK_MARKER } : {}),
    } as unknown as DetailModel;
  }
  const dirtyDetails = {
    format: 'vessel-catalog.details',
    version: 1,
    catalog_version: snapshot.catalog_version,
    generated_at: snapshot.generated_at,
    top_secret_details: LEAK_MARKER,
    makes,
    models,
    redirects: snapshot.redirects.map((r, idx) => (idx === 0 ? { ...r, secret_detail_redirect: LEAK_MARKER } : r)),
  };
  const catalogGz = gzipSync(Buffer.from(JSON.stringify(dirtySnapshot)), { level: 9 });
  const detailsGz = gzipSync(Buffer.from(JSON.stringify(dirtyDetails)), { level: 9 });
  writeFileSync(join(dir, ARTIFACTS.catalog), catalogGz);
  writeFileSync(join(dir, ARTIFACTS.details), detailsGz);
  writeFileSync(join(dir, ARTIFACTS.manifest), JSON.stringify({
    format: 'vessel-catalog.manifest',
    version: 1,
    schema_version: '2.0',
    catalog_version: snapshot.catalog_version,
    generated_at: snapshot.generated_at,
    counts: { makes: snapshot.makes.length, models: snapshot.models.length, variants: 4, families: 4, redirects: snapshot.redirects.length, extra_hidden: 12 },
    artifacts: {
      [ARTIFACTS.catalog]: { bytes: catalogGz.length, sha256: sha256(catalogGz) },
      [ARTIFACTS.details]: { bytes: detailsGz.length, sha256: sha256(detailsGz) },
    },
  }));
}

const snapshot = golden<CatalogSnapshotV1>('catalog.snapshot.json');
const tmp = tempDir('boat-catalog-infra-');
const releaseDir = join(tmp.path, 'release');
const staticDir = join(tmp.path, 'static');

before(() => {
  writeReleaseDir(releaseDir, snapshot);
});
after(() => tmp.dispose());

describe('infra: static CDN export and remote origin loading', () => {
  test('exportStaticRelease deeply sanitizes every level, omits SQLite by default, and writes atomic layout', () => {
    const result = exportStaticRelease({ releaseDir, outDir: staticDir });
    assert.equal(result.catalogVersion, snapshot.catalog_version);
    assert.equal(result.releasePath, `releases/${snapshot.catalog_version}`);
    assert.equal(result.counts.models, snapshot.models.length);
    assert.equal(result.counts.redirects, snapshot.redirects.length);
    assert.equal(result.objects.some((o) => o.key.endsWith('.sqlite')), false, 'SQLite must be omitted by default');

    const pointers = result.objects.filter((o) => o.pointer);
    assert.deepEqual(pointers.map((o) => o.key), ['v1/manifest.v1.json']);
    assert.equal(pointers[0]!.cacheControl, POINTER_CACHE_CONTROL);
    for (const obj of result.objects.filter((o) => !o.pointer)) {
      assert.equal(obj.cacheControl, IMMUTABLE_CACHE_CONTROL);
      assert.ok(obj.key.startsWith(`v1/releases/${snapshot.catalog_version}/`), obj.key);
    }

    // Verify ZERO leaked marker strings survive anywhere in ANY exported file (plain, gzip, or brotli).
    for (const obj of result.objects) {
      const raw = readFileSync(obj.filePath);
      const text = obj.key.endsWith('.gz')
        ? gunzipSync(raw).toString('utf8')
        : obj.key.endsWith('.br')
          ? brotliDecompressSync(raw).toString('utf8')
          : raw.toString('utf8');
      assert.equal(text.includes(LEAK_MARKER), false, `leaked marker found in ${obj.key}`);
    }

    // Per-model JSON includes resolved dimensions + variants.
    const modelFile = join(staticDir, `v1/releases/${snapshot.catalog_version}/models/beneteau-oceanis-40.json`);
    assert.ok(existsSync(modelFile));
    const modelPayload = JSON.parse(readFileSync(modelFile, 'utf8')) as {
      catalogVersion: string;
      make: { id: string };
      model: Record<string, unknown>;
      dimensions: { loaMm: number; variantRequired: boolean };
      variants: { id: string }[];
    };
    assert.equal(modelPayload.catalogVersion, snapshot.catalog_version);
    assert.equal(modelPayload.make.id, 'beneteau');
    assert.equal(modelPayload.dimensions.loaMm, 12421);
    assert.equal(modelPayload.dimensions.variantRequired, true);
    assert.equal(modelPayload.variants.length, 2);

    // Redirects and tombstones are exported for edge lookup.
    const redirectPayload = JSON.parse(
      readFileSync(join(staticDir, `v1/releases/${snapshot.catalog_version}/redirects/model/ranger-r31cb.json`), 'utf8'),
    ) as { status: string; id: string };
    assert.deepEqual([redirectPayload.status, redirectPayload.id], ['redirected', 'ranger-tugs-r-31-cb']);
    const tombPayload = JSON.parse(
      readFileSync(join(staticDir, `v1/releases/${snapshot.catalog_version}/redirects/model/sea-ray-sundancer-999.json`), 'utf8'),
    ) as { status: string; id: string | null };
    assert.deepEqual([tombPayload.status, tombPayload.id], ['tombstoned', null]);

    // Top-level pointer manifest includes release_path and excludes non-public counts.
    const exportedBr = readFileSync(join(staticDir, `v1/releases/${snapshot.catalog_version}/catalog.v1.json.br`));
    const manifest = JSON.parse(readFileSync(join(staticDir, 'v1/manifest.v1.json'), 'utf8')) as {
      release_path: string;
      export_sha256: string;
      counts: Record<string, unknown>;
      artifacts: Record<string, { sha256: string }>;
    };
    assert.equal(manifest.release_path, `releases/${snapshot.catalog_version}`);
    assert.match(manifest.export_sha256, /^[a-f0-9]{64}$/);
    assert.equal('extra_hidden' in manifest.counts, false);
    assert.equal(manifest.artifacts['catalog.v1.json.br']?.sha256, sha256(exportedBr));
  });

  test('loadRelease ignores unlisted stale .br files and rejects manifest-listed .br content mismatch', () => {
    const staleDir = join(tmp.path, 'stale-br');
    writeReleaseDir(staleDir, snapshot);
    const staleBr = compressBrotli(Buffer.from(JSON.stringify({ ...snapshot, catalog_version: 'STALE' })));
    writeFileSync(join(staleDir, 'catalog.v1.json.br'), staleBr);

    // Unlisted stale .br must be ignored and re-compressed from verified catalog.v1.json.gz.
    const loaded = loadRelease({ releaseDir: staleDir });
    try {
      const servedBr = loaded.artifacts.get(ARTIFACTS.catalog)?.brotli;
      assert.ok(servedBr);
      assert.equal(JSON.parse(brotliDecompressSync(servedBr).toString('utf8')).catalog_version, snapshot.catalog_version);
    } finally {
      loaded.close();
    }

    // If manifest explicitly lists the mismatched .br checksum, loadRelease must refuse it.
    const manifestPath = join(staleDir, ARTIFACTS.manifest);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { artifacts: Record<string, { bytes: number; sha256: string }> };
    manifest.artifacts['catalog.v1.json.br'] = { bytes: staleBr.length, sha256: sha256(staleBr) };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.throws(() => loadRelease({ releaseDir: staleDir }), ReleaseIntegrityError);
  });

  test('loadRemoteRelease boots from /v1 root or pinned release URL and rejects tampered bytes', async () => {
    let tamperCatalog = false;
    const cdn = createHttpServer((req, res) => {
      const rel = (req.url ?? '/').replace(/^\/+/, '');
      const filePath = join(staticDir, rel);
      if (!existsSync(filePath)) {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      let data = readFileSync(filePath);
      if (tamperCatalog && rel.endsWith('catalog.v1.json.gz')) {
        data = Buffer.concat([data.subarray(0, -1), Buffer.from([data[data.length - 1]! ^ 0xff])]);
      }
      res.statusCode = 200;
      res.end(data);
    });
    const cdnPort = await listen(cdn);
    const originUrl = `http://127.0.0.1:${cdnPort}/v1`;
    const pinnedReleaseUrl = `${originUrl}/releases/${snapshot.catalog_version}`;
    try {
      const release = await loadRemoteRelease({ originUrl });
      const api = createServer({ release });
      const apiPort = await listen(api);
      try {
        const health = await httpGet(apiPort, '/v1/health');
        assert.equal(health.status, 200);
        assert.equal(health.json<{ catalogVersion: string }>().catalogVersion, snapshot.catalog_version);

        const search = await httpGet(apiPort, '/v1/search?q=ranger%20r31cb');
        assert.equal(search.status, 200);
        assert.equal(search.json<{ results: { id: string }[] }>().results[0]?.id, 'ranger-tugs-r-31-cb');

        const model = await httpGet(apiPort, '/v1/models/beneteau-oceanis-40');
        assert.equal(model.status, 200);
        assert.equal('private_internal_note' in model.json<{ model: Record<string, unknown> }>().model, false);
      } finally {
        await close(api);
        release.close();
      }

      // Pinning VESSEL_CATALOG_ORIGIN_URL directly to /v1/releases/<ver> must not double release_path.
      const pinned = await loadRemoteRelease({ originUrl: pinnedReleaseUrl });
      try {
        assert.equal(pinned.catalog.version, snapshot.catalog_version);
      } finally {
        pinned.close();
      }

      // Tampering with origin bytes must fail integrity check.
      tamperCatalog = true;
      await assert.rejects(() => loadRemoteRelease({ originUrl }), ReleaseIntegrityError);
    } finally {
      await close(cdn);
    }
  });
});

describe('infra: atomic R2 publisher, immutability guard, and rollback', () => {
  test('publishToR2 signs SigV4, fails fast on 4xx, guards immutable overwrites, uploads manifest last, and rolls back', async () => {
    const exported = exportStaticRelease({ releaseDir, outDir: join(tmp.path, 'r2-export') });
    const stored = new Map<string, { body: Buffer; cacheControl: string; contentType: string; auth: string }>();
    const putOrder: string[] = [];
    let failKey: string | null = null;
    let failStatus = 500;
    let putAttempts = 0;

    const r2 = createHttpServer((req, res) => {
      const key = decodeURIComponent((req.url ?? '/').replace(/^\/test-bucket\//, ''));
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          putAttempts++;
          if (failKey && key === failKey) {
            res.statusCode = failStatus;
            res.end('simulated failure');
            return;
          }
          const body = Buffer.concat(chunks);
          assert.equal(req.headers['x-amz-content-sha256'], sha256(body), `sha256 header for ${key}`);
          assert.match(String(req.headers.authorization), /^AWS4-HMAC-SHA256 Credential=AKIA_TEST\/\d{8}\/auto\/s3\/aws4_request/);
          putOrder.push(key);
          stored.set(key, {
            body,
            cacheControl: String(req.headers['cache-control'] ?? ''),
            contentType: String(req.headers['content-type'] ?? ''),
            auth: String(req.headers.authorization ?? ''),
          });
          res.statusCode = 200;
          res.end();
        });
        return;
      }
      if (req.method === 'GET') {
        const item = stored.get(key);
        if (!item) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.statusCode = 200;
        res.end(item.body);
        return;
      }
      res.statusCode = 405;
      res.end();
    });
    const r2Port = await listen(r2);
    const config = {
      endpoint: `http://127.0.0.1:${r2Port}`,
      bucket: 'test-bucket',
      accessKeyId: 'AKIA_TEST',
      secretAccessKey: 'SECRET_TEST',
      concurrency: 4,
      maxAttempts: 3,
    };

    try {
      // Dry-run sends zero requests.
      const dry = await publishToR2(exported.objects, { ...config, dryRun: true });
      assert.deepEqual([dry.dryRun, dry.uploaded, putOrder.length], [true, 0, 0]);

      // 4xx error must NOT be retried (fails on first attempt for that object).
      failKey = `v1/releases/${snapshot.catalog_version}/catalog.v1.json`;
      failStatus = 403;
      putAttempts = 0;
      await assert.rejects(() => publishToR2([exported.objects[0]!], { ...config, concurrency: 1 }), /HTTP 403/);
      assert.equal(putAttempts, 1);

      // If any immutable data object fails (500), neither the release manifest nor the live pointer
      // may be uploaded, so a subsequent retry uploads the complete release instead of skipping it.
      const releaseManifestKey = `v1/releases/${snapshot.catalog_version}/manifest.v1.json`;
      failKey = `v1/releases/${snapshot.catalog_version}/models/sea-ray-sundancer-350.json`;
      failStatus = 500;
      stored.clear();
      await assert.rejects(() => publishToR2(exported.objects, { ...config, concurrency: 8, maxAttempts: 1 }), /HTTP 500/);
      assert.equal(stored.has(releaseManifestKey), false, 'release manifest must not upload before all data objects succeed');
      assert.equal(stored.has('v1/manifest.v1.json'), false, 'pointer must not be flipped on failed immutable upload');

      // Retry after transient failure uploads everything cleanly (does NOT skip immutable phase),
      // with release manifest second-to-last and live pointer strictly last.
      failKey = null;
      putOrder.length = 0;
      const published = await publishToR2(exported.objects, config);
      assert.equal(published.dryRun, false);
      assert.equal(published.skippedImmutable, false);
      assert.equal(published.pointersUploaded, 1);
      assert.equal(published.uploaded, exported.objects.length - 1);
      assert.equal(putOrder[putOrder.length - 2], releaseManifestKey);
      assert.equal(putOrder[putOrder.length - 1], 'v1/manifest.v1.json');
      assert.equal(stored.has(`v1/releases/${snapshot.catalog_version}/models/sea-ray-sundancer-350.json`), true);
      assert.equal(stored.get('v1/manifest.v1.json')?.cacheControl, POINTER_CACHE_CONTROL);
      assert.equal(stored.get(`v1/releases/${snapshot.catalog_version}/catalog.v1.json.br`)?.cacheControl, IMMUTABLE_CACHE_CONTROL);

      // Republishing identical release is idempotent and skips immutable uploads.
      putOrder.length = 0;
      const repeat = await publishToR2(exported.objects, config);
      assert.deepEqual([repeat.skippedImmutable, repeat.uploaded, repeat.pointersUploaded], [true, 0, 1]);
      assert.deepEqual(putOrder, ['v1/manifest.v1.json']);

      // Republishing different bytes under the same catalog_version is refused without force.
      stored.set(releaseManifestKey, { ...stored.get(releaseManifestKey)!, body: Buffer.from('{"different":true}') });
      await assert.rejects(() => publishToR2(exported.objects, config), /Refusing to overwrite immutable release/);

      // Passing force: true overrides the immutability guard explicitly.
      const forced = await publishToR2(exported.objects, { ...config, force: true });
      assert.equal(forced.skippedImmutable, false);
      assert.equal(forced.uploaded, exported.objects.length - 1);

      // Instant rollback restores the release manifest onto v1/manifest.v1.json.
      const rolled = await rollbackR2Release(snapshot.catalog_version, config);
      assert.equal(rolled.catalogVersion, snapshot.catalog_version);
      assert.equal(rolled.sha256, sha256(stored.get('v1/manifest.v1.json')!.body));
    } finally {
      await close(r2);
    }
  });
});
