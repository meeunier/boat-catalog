import {
  BUILDER_FIELDS, MODEL_FIELDS, MODEL_SCALAR_FIELDS, VARIANT_SCALAR_FIELDS,
  type CatalogDetailsV1, type CatalogSnapshotV1, type DetailMake, type DetailModel,
} from '@boat-catalog/schema';
import { compactKey, normalizeText } from '@boat-catalog/search';
import { ARTIFACTS, createServer, loadRelease, openDatabase, ReleaseIntegrityError, sanitizeSnapshot, sha256 } from '@boat-catalog/service';
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { golden, tempDir } from './helpers.js';

interface Response {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  json: <T = Record<string, unknown>>() => T;
}

function request(server: Server, path: string, options: { method?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: options.headers ?? {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json: <T>() => JSON.parse(body.toString('utf8')) as T });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function listen(server: Server): Promise<void> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

/** Build a synthetic release directory (snapshots + SQLite + manifest) for service tests. */
function writeSyntheticRelease(dir: string, snapshot: CatalogSnapshotV1, extraModelFields?: Record<string, Record<string, unknown>>): string {
  mkdirSync(dir, { recursive: true });
  const makesMap: Record<string, DetailMake> = {};
  for (const make of snapshot.makes) {
    makesMap[make.id] = {
      id: make.id,
      name: make.name,
      ...(make.aliases ? { aliases: make.aliases } : {}),
      ...(make.mic_codes ? { mic_codes: make.mic_codes } : {}),
      ...(make.country ? { country: make.country } : {}),
      ...(make.status ? { status: make.status } : {}),
    };
  }
  const modelsMap: Record<string, DetailModel> = {};
  for (const model of snapshot.models) {
    const detail: Record<string, unknown> = {
      id: model.id,
      make_id: model.make_id,
      ...(model.family ? { family: model.family } : {}),
      model: model.model,
      ...(model.full_name ? { full_name: model.full_name } : {}),
      ...(model.aliases ? { aliases: model.aliases } : {}),
      vessel_type: model.vessel_type,
      ...(model.hull_configuration ? { hull_configuration: model.hull_configuration } : {}),
      ...(model.first_year !== undefined ? { first_year: model.first_year } : {}),
      ...(model.last_year !== undefined ? { last_year: model.last_year } : {}),
      ...model.dims,
      ...(model.variants
        ? {
            variants: model.variants.map((variant) => ({
              id: variant.id,
              name: variant.name,
              ...(variant.variant_type ? { variant_type: variant.variant_type } : {}),
              ...variant.dims,
            })),
          }
        : {}),
      ...(extraModelFields?.[model.id] ?? {}),
    };
    modelsMap[model.id] = detail as unknown as DetailModel;
  }
  const details: CatalogDetailsV1 = {
    format: 'vessel-catalog.details',
    version: 1,
    catalog_version: snapshot.catalog_version,
    generated_at: snapshot.generated_at,
    makes: makesMap,
    models: modelsMap,
    redirects: snapshot.redirects,
  };

  // Write SQLite database matching the public catalog tables + FTS5 index.
  const dbPath = join(dir, ARTIFACTS.sqlite);
  const db = openDatabase(dbPath);
  const builderCols = (Object.keys(BUILDER_FIELDS) as (keyof typeof BUILDER_FIELDS)[])
    .filter((f) => BUILDER_FIELDS[f].type !== 'string[]' && f !== 'id');
  const modelCols = MODEL_SCALAR_FIELDS.filter((f) => f !== 'id' && f !== 'make_id');
  const variantCols = VARIANT_SCALAR_FIELDS.filter((f) => f !== 'id');
  const colDef = (col: string, table: Record<string, { type: string }>): string => {
    const type = table[col]?.type;
    return `${col} ${type === 'integer' ? 'INTEGER' : type === 'number' ? 'REAL' : 'TEXT'}`;
  };
  db.exec(`
    CREATE TABLE catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE makes (id TEXT PRIMARY KEY, ${builderCols.map((c) => colDef(c, BUILDER_FIELDS)).join(', ')}, vessel_categories TEXT NOT NULL DEFAULT '[]', search_key TEXT NOT NULL);
    CREATE TABLE make_aliases (make_id TEXT NOT NULL, position INTEGER NOT NULL, alias TEXT NOT NULL, alias_key TEXT NOT NULL, PRIMARY KEY (make_id, position));
    CREATE TABLE make_mic_codes (mic TEXT NOT NULL, make_id TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (mic, make_id));
    CREATE TABLE models (id TEXT PRIMARY KEY, make_id TEXT NOT NULL, ${modelCols.map((c) => colDef(c, MODEL_FIELDS)).join(', ')}, search_key TEXT NOT NULL, group_id TEXT, group_label TEXT);
    CREATE TABLE model_aliases (model_id TEXT NOT NULL, position INTEGER NOT NULL, alias TEXT NOT NULL, alias_key TEXT NOT NULL, PRIMARY KEY (model_id, position));
    CREATE TABLE variants (id TEXT NOT NULL, model_id TEXT NOT NULL, position INTEGER NOT NULL, ${variantCols.map((c) => colDef(c, { ...MODEL_FIELDS, name: { type: 'string' }, variant_type: { type: 'string' } })).join(', ')}, PRIMARY KEY (model_id, id));
    CREATE TABLE id_redirects (entity TEXT NOT NULL, old_id TEXT NOT NULL, new_id TEXT, reason TEXT NOT NULL, redirected_at TEXT NOT NULL, PRIMARY KEY (entity, old_id));
    CREATE TABLE prefill_holds (model_id TEXT NOT NULL, variant_id TEXT NOT NULL DEFAULT '', measurement TEXT NOT NULL, PRIMARY KEY (model_id, variant_id, measurement));
    CREATE VIRTUAL TABLE models_fts USING fts5(model_id UNINDEXED, make, model, family, aliases, compact_keys, tokenize = 'unicode61');
  `);
  const putMeta = db.prepare('INSERT INTO catalog_meta(key, value) VALUES (?, ?)');
  putMeta.run('schema_version', '2.0');
  putMeta.run('catalog_version', snapshot.catalog_version);
  putMeta.run('generated_at', snapshot.generated_at);

  const putMake = db.prepare(`INSERT INTO makes(id, ${builderCols.join(', ')}, vessel_categories, search_key) VALUES (${['?', ...builderCols.map(() => '?'), '?', '?'].join(', ')})`);
  const putMakeAlias = db.prepare('INSERT INTO make_aliases(make_id, position, alias, alias_key) VALUES (?, ?, ?, ?)');
  const putMic = db.prepare('INSERT INTO make_mic_codes(mic, make_id, position) VALUES (?, ?, ?)');
  for (const make of snapshot.makes) {
    const rec = makesMap[make.id]! as unknown as Record<string, unknown>;
    putMake.run(make.id, ...builderCols.map((c) => (rec[c] ?? null) as string | number | null), '[]', compactKey(make.name));
    (make.aliases ?? []).forEach((alias, idx) => putMakeAlias.run(make.id, idx, alias, compactKey(alias)));
    (make.mic_codes ?? []).forEach((mic, idx) => putMic.run(mic, make.id, idx));
  }

  const putModel = db.prepare(`INSERT INTO models(id, make_id, ${modelCols.join(', ')}, search_key, group_id, group_label) VALUES (${['?', '?', ...modelCols.map(() => '?'), '?', '?', '?'].join(', ')})`);
  const putModelAlias = db.prepare('INSERT INTO model_aliases(model_id, position, alias, alias_key) VALUES (?, ?, ?, ?)');
  const putVariant = db.prepare(`INSERT INTO variants(id, model_id, position, ${variantCols.join(', ')}) VALUES (${['?', '?', '?', ...variantCols.map(() => '?')].join(', ')})`);
  const putFts = db.prepare('INSERT INTO models_fts(model_id, make, model, family, aliases, compact_keys) VALUES (?, ?, ?, ?, ?, ?)');
  for (const model of snapshot.models) {
    const rec = modelsMap[model.id]! as unknown as Record<string, unknown>;
    const make = makesMap[model.make_id]!;
    putModel.run(model.id, model.make_id, ...modelCols.map((c) => (rec[c] ?? null) as string | number | null), compactKey(model.model), model.group_id ?? null, model.group_label ?? null);
    (model.aliases ?? []).forEach((alias, idx) => putModelAlias.run(model.id, idx, alias, compactKey(alias)));
    (model.variants ?? []).forEach((variant, idx) => {
      const vRec = { id: variant.id, name: variant.name, variant_type: variant.variant_type ?? null, ...variant.dims } as Record<string, unknown>;
      putVariant.run(variant.id, model.id, idx, ...variantCols.map((c) => (vRec[c] ?? null) as string | number | null));
    });
    const makeText = normalizeText([make.name, ...(make.aliases ?? [])].join(' '));
    const modelText = normalizeText([model.model, model.full_name ?? ''].join(' '));
    const aliasText = normalizeText((model.aliases ?? []).join(' '));
    const compact = [compactKey(model.model), compactKey(`${make.name} ${model.model}`), ...(model.aliases ?? []).map(compactKey)].join(' ');
    putFts.run(model.id, makeText, modelText, normalizeText(model.family ?? ''), aliasText, compact);
  }
  const putRedirect = db.prepare('INSERT INTO id_redirects(entity, old_id, new_id, reason, redirected_at) VALUES (?, ?, ?, ?, ?)');
  for (const r of snapshot.redirects) putRedirect.run(r.entity, r.old_id, r.new_id, r.reason, r.redirected_at);
  db.close();

  const catalogGz = gzipSync(Buffer.from(JSON.stringify(snapshot)), { level: 9 });
  const detailsGz = gzipSync(Buffer.from(JSON.stringify(details)), { level: 9 });
  const sqliteBytes = readFileSync(dbPath);
  writeFileSync(join(dir, ARTIFACTS.catalog), catalogGz);
  writeFileSync(join(dir, ARTIFACTS.details), detailsGz);
  const manifest = {
    format: 'vessel-catalog.manifest',
    version: 1,
    schema_version: '2.0',
    catalog_version: snapshot.catalog_version,
    generated_at: snapshot.generated_at,
    counts: {
      makes: snapshot.makes.length,
      models: snapshot.models.length,
      variants: snapshot.models.reduce((sum, m) => sum + (m.variants?.length ?? 0), 0),
      families: new Set(snapshot.models.map((m) => m.family).filter(Boolean)).size,
      redirects: snapshot.redirects.length,
      internal_count: 99,
    },
    internal_meta: { key: 'private' },
    artifacts: {
      [ARTIFACTS.catalog]: { bytes: catalogGz.length, sha256: sha256(catalogGz) },
      [ARTIFACTS.details]: { bytes: detailsGz.length, sha256: sha256(detailsGz) },
      [ARTIFACTS.sqlite]: { bytes: sqliteBytes.length, sha256: sha256(sqliteBytes) },
    },
  };
  writeFileSync(join(dir, ARTIFACTS.manifest), JSON.stringify(manifest, null, 2));
  return snapshot.catalog_version;
}

const baseSnapshot = golden<CatalogSnapshotV1>('catalog.snapshot.json');
const tmp = tempDir();
const releaseDir = join(tmp.path, 'release');
let catalogVersion = '';

before(() => {
  catalogVersion = writeSyntheticRelease(releaseDir, baseSnapshot, {
    'beneteau-oceanis-40': {
      internal_ref: 'REF-001',
      internal_url: 'https://internal.invalid/boat/oceanis-40',
      internal_score: 108,
      extra_records: [{ label: 'private-only' }],
    },
  });
});
after(() => tmp.dispose());

describe('service: release directory', () => {
  let server: ReturnType<typeof createServer>;
  const logged: string[] = [];
  before(async () => {
    server = createServer({ releaseDir, onRequest: (entry) => logged.push(`${entry.method} ${entry.path} ${entry.status}`) });
    await listen(server);
  });
  after(() => close(server));

  test('GET /v1/health', async () => {
    const res = await request(server, '/v1/health');
    assert.equal(res.status, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    const body = res.json<{ status: string; catalogVersion: string; counts: { makes: number; models: number }; engines: { fts: boolean }; uptimeSeconds: number }>();
    assert.equal(body.status, 'ok');
    assert.equal(body.catalogVersion, catalogVersion);
    assert.deepEqual([body.counts.makes, body.counts.models], [baseSnapshot.makes.length, baseSnapshot.models.length]);
    assert.equal(body.engines.fts, true);
    assert.equal(typeof body.uptimeSeconds, 'number');
    assert.equal(res.headers['x-catalog-version'], catalogVersion);
  });

  test('GET /v1/manifest returns sanitized public manifest', async () => {
    const res = await request(server, '/v1/manifest');
    assert.equal(res.status, 200);
    const manifest = res.json<Record<string, unknown> & { catalog_version: string; counts: Record<string, unknown>; artifacts: Record<string, { sha256: string }> }>();
    assert.equal(manifest.catalog_version, catalogVersion);
    assert.deepEqual(Object.keys(manifest.artifacts).sort(), ['catalog.v1.json.gz', 'details.v1.json.gz', 'vessel-catalog.sqlite']);
    assert.equal('internal_meta' in manifest, false);
    assert.equal('internal_count' in manifest.counts, false);
  });

  test('GET /v1/makes', async () => {
    const res = await request(server, '/v1/makes?q=b%C3%A9n%C3%A9teau&limit=5');
    assert.equal(res.status, 200);
    assert.deepEqual(res.json<{ results: { id: string }[] }>().results.map((make) => make.id), ['beneteau']);
    assert.deepEqual((await request(server, '/v1/makes')).json<{ results: unknown[] }>().results, []);
  });

  test('GET /v1/makes/:makeId/families and /models, following make redirects', async () => {
    const families = await request(server, '/v1/makes/sea-ray/families');
    assert.deepEqual(families.json<{ results: { family: string; modelCount: number }[] }>().results.map((f) => [f.family, f.modelCount]), [['SPX', 1], ['Sundancer', 3]]);
    const models = await request(server, '/v1/makes/sea-ray/models?family=Sundancer&q=3');
    assert.deepEqual(models.json<{ results: { id: string }[] }>().results.map((m) => m.id), ['sea-ray-sundancer-320', 'sea-ray-sundancer-350']);
    const redirected = await request(server, '/v1/makes/searay-boats/models');
    const body = redirected.json<{ make: { id: string }; redirectedFrom: string; results: { id: string }[] }>();
    assert.deepEqual([body.make.id, body.redirectedFrom], ['sea-ray', 'searay-boats']);
    assert.equal((await request(server, '/v1/makes/no-such-make/models')).status, 404);
  });

  test('GET /v1/search with both engines and filters', async () => {
    const memory = await request(server, '/v1/search?q=ranger%20r31cb');
    assert.deepEqual(memory.json<{ engine: string; results: { id: string }[] }>().results.map((m) => m.id), ['ranger-tugs-r-31-cb']);
    const fts = await request(server, '/v1/search?q=ranger%20r31cb&engine=fts');
    const ftsBody = fts.json<{ engine: string; results: { id: string; displayName: string }[] }>();
    assert.equal(ftsBody.engine, 'fts');
    assert.equal(ftsBody.results[0]?.id, 'ranger-tugs-r-31-cb');
    assert.equal(ftsBody.results[0]?.displayName, 'Ranger Tugs R-31 CB');
    const filtered = await request(server, '/v1/search?q=sundancer&type=express_cruiser&min_loa_ft=30&max_loa_ft=35&limit=5');
    assert.deepEqual(filtered.json<{ results: { id: string }[] }>().results.map((m) => m.id), ['sea-ray-sundancer-320']);
    const scoped = await request(server, '/v1/search?make=beneteau');
    assert.equal(scoped.json<{ results: unknown[] }>().results.length, 4);
    const fuzzy = await request(server, '/v1/search?q=Gramnd%20bansdks');
    assert.ok(fuzzy.json<{ results: { makeId: string }[] }>().results.some((m) => m.makeId === 'grand-banks'));
    const fuzzyMake = await request(server, '/v1/makes?q=Gramnd%20bansdks');
    assert.equal(fuzzyMake.json<{ results: { id: string }[] }>().results[0]?.id, 'grand-banks');
    const fuzzyModel = await request(server, '/v1/makes/beneteau/models?q=ocaenis%2040');
    assert.equal(fuzzyModel.json<{ results: { id: string }[] }>().results[0]?.id, 'beneteau-oceanis-40');
  });

  test('GET /v1/search validates input', async () => {
    for (const query of [
      '', '?q=a&limit=0', '?q=a&limit=abc', '?q=a&limit=101', '?q=a&type=hovercraft',
      '?q=a&min_loa_ft=-1', '?q=a&min_loa_ft=40&max_loa_ft=30', '?q=a&engine=elastic', `?q=${'x'.repeat(201)}`,
      '?q=a&mode=unknown', '?q=a&variants=expanded', '?q=a&simplify=maybe',
      '?q=a&mode=grouped&variants=inline', '?q=a&mode=grouped&simplify=0',
      '?q=a&mode=variants&simplify=1', '?q=a&mode=variants&variants=none',
      '?q=a&mode=models&simplify=1', '?q=a&mode=models&variants=inline',
      '?q=a&engine=fts&mode=variants', '?q=a&engine=fts&variants=inline',
    ]) {
      const res = await request(server, `/v1/search${query}`);
      assert.equal(res.status, 400, query);
      assert.equal(res.json<{ error: { code: string; status: number } }>().error.status, 400);
      assert.equal(res.headers['access-control-allow-origin'], '*');
    }
    assert.equal((await request(server, '/v1/search?q=a&make=nope')).status, 404);
    for (const query of ['?q=a&mode=unknown', '?q=a&variants=expanded', '?q=a&mode=grouped&variants=inline', '?q=a&mode=variants&simplify=1']) {
      assert.equal((await request(server, `/v1/makes/beneteau/models${query}`)).status, 400, query);
    }
  });

  test('GET /v1/models/:id returns specs and variants while stripping non-public fields', async () => {
    const res = await request(server, '/v1/models/beneteau-oceanis-40');
    assert.equal(res.status, 200);
    const body = res.json<{
      redirectedFrom: string | null;
      make: { id: string };
      model: Record<string, unknown>;
      dimensions: { variantRequired: boolean; unresolvedFields: string[]; loaMm: number };
      variants: { id: string; dimensions: { draftFt: number } }[];
    }>();
    assert.equal(body.redirectedFrom, null);
    assert.equal(body.make.id, 'beneteau');
    assert.equal('extra_records' in body.model, false);
    assert.equal('internal_ref' in body.model, false);
    assert.equal('internal_url' in body.model, false);
    assert.equal('internal_score' in body.model, false);
    assert.equal(body.dimensions.variantRequired, true);
    assert.equal(body.dimensions.loaMm, 12421);
    assert.deepEqual(body.variants.map((v) => [v.id, v.dimensions.draftFt]), [['deep', 6.5], ['shoal', 5]]);
    const variant = await request(server, '/v1/models/beneteau-oceanis-40?variant=shoal');
    assert.equal(variant.json<{ dimensions: { draftFt: number } }>().dimensions.draftFt, 5);
    assert.equal((await request(server, '/v1/models/beneteau-oceanis-40?variant=nope')).status, 404);
  });

  test('GET /v1/models/:id resolves redirects, tombstones, and unknown IDs', async () => {
    const res = await request(server, '/v1/models/ranger-r31cb');
    assert.equal(res.status, 200);
    const body = res.json<{ redirectedFrom: string; redirectChain: string[]; model: { id: string } }>();
    assert.deepEqual([body.model.id, body.redirectedFrom], ['ranger-tugs-r-31-cb', 'ranger-r31cb']);
    assert.deepEqual(body.redirectChain, ['ranger-r31cb', 'ranger-tugs-r-31-cb-2015', 'ranger-tugs-r-31-cb']);
    const tomb = await request(server, '/v1/models/sea-ray-sundancer-999');
    assert.equal(tomb.status, 410);
    assert.equal(tomb.json<{ error: { code: string } }>().error.code, 'gone');
    const missing = await request(server, '/v1/models/nope');
    assert.equal(missing.status, 404);
    assert.equal(missing.json<{ error: { code: string } }>().error.code, 'not_found');
    assert.equal((await request(server, '/v1/models/bad%20id')).status, 400);
    assert.equal((await request(server, '/v1/models/%E0%A4%A')).status, 400);
  });

  test('GET /v1/hin/:hin decodes and matches the builder', async () => {
    const res = await request(server, '/v1/hin/US-ZSR45678D404');
    const body = res.json<{ valid: boolean; countryPrefix: string; make: { id: string } }>();
    assert.deepEqual([res.status, body.valid, body.countryPrefix, body.make.id], [200, true, 'US', 'sea-ray']);
    const invalid = await request(server, '/v1/hin/short');
    assert.equal(invalid.json<{ valid: boolean; format: string }>().format, 'invalid');
    assert.equal((await request(server, `/v1/hin/${'A'.repeat(40)}`)).status, 400);
  });

  test('snapshot downloads carry ETag and Cache-Control and honour If-None-Match', async () => {
    const res = await request(server, '/v1/snapshots/catalog.v1.json.gz');
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'application/gzip');
    assert.equal(res.headers['cache-control'], 'public, max-age=60, must-revalidate');
    const expected = sha256(readFileSync(join(releaseDir, 'catalog.v1.json.gz')));
    assert.equal(res.headers.etag, `"${expected}"`);
    assert.equal(sha256(res.body), expected);
    const notModified = await request(server, '/v1/snapshots/catalog.v1.json.gz', { headers: { 'If-None-Match': `W/"other", "${expected}"` } });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.body.length, 0);
    const pinned = await request(server, `/v1/snapshots/catalog.v1.json.gz?v=${expected}`);
    assert.equal(pinned.headers['cache-control'], 'public, max-age=31536000, immutable');
    const versionPinned = await request(server, `/v1/snapshots/catalog.v1.json.gz?v=${catalogVersion}`);
    assert.equal(versionPinned.headers['cache-control'], 'public, max-age=60, must-revalidate');
    const head = await request(server, '/v1/snapshots/details.v1.json.gz', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(Number(head.headers['content-length']), readFileSync(join(releaseDir, 'details.v1.json.gz')).length);
    const sqlite = await request(server, '/v1/snapshots/vessel-catalog.sqlite');
    assert.equal(sqlite.status, 200);
    assert.equal(sha256(sqlite.body), sha256(readFileSync(join(releaseDir, 'vessel-catalog.sqlite'))));
    assert.equal(sqlite.body.subarray(0, 15).toString('latin1'), 'SQLite format 3');
    assert.equal((await request(server, '/v1/snapshots/../../etc/passwd')).status, 404);
    assert.equal((await request(server, '/v1/snapshots/secrets.json')).status, 404);
  });

  test('decoded JSON snapshot negotiates brotli and gzip', async () => {
    const plain = await request(server, '/v1/snapshots/catalog.v1.json');
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(plain.json<{ catalog_version: string }>().catalog_version, catalogVersion);
    const br = await request(server, '/v1/snapshots/catalog.v1.json', { headers: { 'Accept-Encoding': 'br, gzip' } });
    assert.equal(br.headers['content-encoding'], 'br');
    assert.equal(JSON.parse(brotliDecompressSync(br.body).toString('utf8')).catalog_version, catalogVersion);
    assert.match(String(br.headers.vary), /Accept-Encoding/);
    const gz = await request(server, '/v1/snapshots/catalog.v1.json', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(gz.headers['content-encoding'], 'gzip');
    assert.equal(JSON.parse(gunzipSync(gz.body).toString('utf8')).catalog_version, catalogVersion);
    assert.notEqual(br.headers.etag, gz.headers.etag);
    const rawBr = await request(server, '/v1/snapshots/catalog.v1.json.br');
    assert.equal(rawBr.status, 200);
    assert.equal(JSON.parse(brotliDecompressSync(rawBr.body).toString('utf8')).catalog_version, catalogVersion);
  });

  test('JSON API responses support conditional requests', async () => {
    const first = await request(server, '/v1/models/cutwater-c-28');
    assert.ok(first.headers.etag);
    assert.equal(first.headers['cache-control'], 'public, max-age=60');
    const second = await request(server, '/v1/models/cutwater-c-28', { headers: { 'If-None-Match': String(first.headers.etag) } });
    assert.equal(second.status, 304);
  });

  test('CORS preflight, 404 and 405', async () => {
    const preflight = await request(server, '/v1/search', { method: 'OPTIONS', headers: { Origin: 'https://example.invalid', 'Access-Control-Request-Method': 'GET' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], '*');
    assert.equal(preflight.headers['access-control-allow-methods'], 'GET, HEAD, OPTIONS');
    assert.match(String(preflight.headers['access-control-allow-headers']), /If-None-Match/);
    const notFound = await request(server, '/v2/health');
    assert.equal(notFound.status, 404);
    assert.equal(notFound.json<{ error: { code: string } }>().error.code, 'not_found');
    assert.equal((await request(server, '/v1/health/extra')).status, 404);
    const post = await request(server, '/v1/search?q=a', { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, 'GET, HEAD, OPTIONS');
    assert.equal(post.json<{ error: { code: string } }>().error.code, 'method_not_allowed');
  });

  test('request hook sees each request', () => {
    assert.ok(logged.includes('GET /v1/health 200'));
    assert.ok(logged.includes('POST /v1/search 405'));
  });
});

describe('service: database only and custom CORS', () => {
  let server: ReturnType<typeof createServer>;
  const dbDir = join(tmp.path, 'db-only');
  before(async () => {
    mkdirSync(dbDir, { recursive: true });
    copyFileSync(join(releaseDir, 'vessel-catalog.sqlite'), join(dbDir, 'catalog.sqlite'));
    server = createServer({ dbPath: join(dbDir, 'catalog.sqlite'), corsOrigin: 'https://marina.example' });
    await listen(server);
  });
  after(() => close(server));

  test('snapshots are rebuilt from the database with the same catalog version', async () => {
    const health = (await request(server, '/v1/health')).json<{ catalogVersion: string; engines: { fts: boolean } }>();
    assert.deepEqual(health, { ...health, catalogVersion, engines: { memory: true, fts: true } });
    const snapshot = await request(server, '/v1/snapshots/catalog.v1.json');
    assert.equal(snapshot.json<{ catalog_version: string; models: unknown[] }>().models.length, baseSnapshot.models.length);
    const manifest = (await request(server, '/v1/manifest')).json<{ catalog_version: string; note: string }>();
    assert.equal(manifest.catalog_version, catalogVersion);
    assert.match(manifest.note, /Synthesised/);
  });

  test('custom CORS origin is echoed with Vary', async () => {
    const res = await request(server, '/v1/health');
    assert.equal(res.headers['access-control-allow-origin'], 'https://marina.example');
    assert.match(String(res.headers.vary), /Origin/);
  });

  test('model lookups behave like the release-directory mode', async () => {
    const res = await request(server, '/v1/models/ranger-r31cb');
    assert.equal(res.json<{ model: { id: string } }>().model.id, 'ranger-tugs-r-31-cb');
  });
});

describe('service: search modes', () => {
  const modeSnapshot: CatalogSnapshotV1 = {
    format: 'vessel-catalog.snapshot',
    version: 1,
    catalog_version: 'search-modes-example',
    generated_at: '2026-12-01T00:00:00Z',
    redirects: [],
    makes: [{ id: 'example', name: 'Example' }, { id: 'rival', name: 'Rival' }],
    models: [
      {
        id: 'example-30',
        make_id: 'example',
        family: 'Coastal',
        model: '30',
        group_id: 'example-30-series',
        group_label: 'Example 30',
        vessel_type: 'sail',
        prefill_holds: ['beam'],
        dims: { loa_ft: 30, beam_ft: 10, draft_max_ft: 5.5 },
        variants: [
          { id: 'shoal', name: 'Shoal draft', dims: { draft_max_ft: 4.2 } },
          { id: 'twin', name: 'Twin keel', dims: { draft_max_ft: 3.5 } },
        ],
      },
      {
        id: 'example-30-mk-ii',
        make_id: 'example',
        family: 'Coastal',
        model: '30 Mk II',
        group_id: 'example-30-series',
        group_label: 'Example 30',
        vessel_type: 'sail',
        dims: { loa_ft: 30.5, draft_max_ft: 5.5 },
        variants: [{ id: 'shoal', name: 'Shoal draft', dims: { draft_max_ft: 4.1 } }],
      },
      {
        id: 'rival-example-30',
        make_id: 'rival',
        model: 'Example 30',
        vessel_type: 'power',
        dims: { loa_ft: 30, draft_max_ft: 2.5 },
      },
    ],
  };
  let server: ReturnType<typeof createServer>;
  before(async () => {
    const dir = join(tmp.path, 'modes-release');
    writeSyntheticRelease(dir, modeSnapshot);
    server = createServer({ releaseDir: dir });
    await listen(server);
  });
  after(() => close(server));

  test('GET /v1/search supports models, grouped and variants modes and distinct ETags', async () => {
    type Row = {
      id: string;
      variantId?: string;
      variantName?: string;
      displayName: string;
      primaryLabel: string;
      secondaryLabel: string | null;
      draftFt: number | null;
      beamFt: number | null;
      groupedCount?: number;
    };
    type Body = { mode?: string; simplify?: boolean; variants?: string; results: Row[] };

    const omitted = await request(server, '/v1/search?q=Example%2030&make=example');
    const omittedBody = omitted.json<Body>();
    assert.equal(omitted.status, 200);
    assert.equal('mode' in omittedBody, false);
    assert.equal('simplify' in omittedBody, false);
    assert.equal('variants' in omittedBody, false);
    assert.deepEqual(omittedBody.results.map((r) => [r.id, r.variantId]), [['example-30', undefined], ['example-30-mk-ii', undefined]]);

    const models = await request(server, '/v1/search?q=Example%2030&make=example&mode=models');
    assert.equal(models.status, 200);
    assert.equal(models.json<Body>().mode, 'models');
    assert.deepEqual(models.json<Body>().results, omittedBody.results);

    const grouped = await request(server, '/v1/search?q=Example%2030&make=example&mode=grouped');
    const groupedBody = grouped.json<Body>();
    assert.equal(grouped.status, 200);
    assert.equal(groupedBody.mode, 'grouped');
    assert.equal(groupedBody.simplify, true);
    assert.equal(groupedBody.results.length, 1);
    assert.equal(groupedBody.results[0]?.id, 'example-30');
    assert.equal(groupedBody.results[0]?.groupedCount, 2);
    assert.equal(groupedBody.results[0]?.variantId, undefined);

    const ftsGrouped = await request(server, '/v1/search?q=Example%2030&make=example&engine=fts&mode=grouped');
    assert.equal(ftsGrouped.status, 200);
    assert.equal(ftsGrouped.json<Body>().mode, 'grouped');
    assert.equal(ftsGrouped.json<Body>().results.length, 1);
    assert.equal(ftsGrouped.json<Body>().results[0]?.groupedCount, 2);

    const expanded = await request(server, '/v1/search?q=Example%2030&mode=variants&limit=10');
    const expandedBody = expanded.json<Body>();
    assert.equal(expanded.status, 200);
    assert.equal(expandedBody.mode, 'variants');
    assert.equal(expandedBody.variants, 'inline');
    // `example-30` stays clustered with its shoal and twin keel variants ahead of `rival-example-30`.
    assert.deepEqual(expandedBody.results.slice(0, 4).map((r) => [r.id, r.variantId]), [
      ['example-30', undefined],
      ['example-30', 'shoal'],
      ['example-30', 'twin'],
      ['rival-example-30', undefined],
    ]);
    assert.deepEqual(expandedBody.results.slice(0, 3).map((r) => [r.primaryLabel, r.secondaryLabel, r.displayName]), [
      ['Example 30', null, 'Example 30'],
      ['Example 30', 'Shoal draft', 'Example 30 Shoal draft'],
      ['Example 30', 'Twin keel', 'Example 30 Twin keel'],
    ]);
    // Composite (id, variantId) keys are unique across the whole response.
    const keys = expandedBody.results.map((r) => JSON.stringify([r.id, r.variantId ?? null]));
    assert.equal(new Set(keys).size, keys.length);

    // Every variant row round-trips into GET /v1/models/:id?variant= with identical prefill-eligible dimensions.
    for (const row of expandedBody.results.filter((r) => r.variantId)) {
      const detail = await request(server, `/v1/models/${encodeURIComponent(row.id)}?variant=${encodeURIComponent(row.variantId!)}`);
      assert.equal(detail.status, 200);
      const dims = detail.json<{ dimensions: { draftFt: number | null; beamFt: number | null; variantRequired: boolean } }>().dimensions;
      assert.equal(dims.variantRequired, false);
      assert.equal(dims.draftFt, row.draftFt);
      assert.equal(dims.beamFt, row.beamFt);
    }

    // `variants=inline` produces the same results as `mode=variants` and distinct ETags per mode.
    const inlineParam = await request(server, '/v1/search?q=Example%2030&make=example&variants=inline');
    assert.equal(inlineParam.status, 200);
    assert.equal(inlineParam.json<Body>().variants, 'inline');
    assert.notEqual(omitted.headers.etag, models.headers.etag);
    assert.notEqual(models.headers.etag, grouped.headers.etag);
    assert.notEqual(grouped.headers.etag, inlineParam.headers.etag);

    // `sanitizeSnapshot` preserves optional variant display overrides while stripping unknown fields.
    const sanitized = sanitizeSnapshot({
      format: 'vessel-catalog.snapshot',
      version: 1,
      catalog_version: 'override-test',
      generated_at: '2026-12-05T00:00:00Z',
      redirects: [],
      makes: [{ id: 'albemarle', name: 'Albemarle' }],
      models: [{
        id: 'albemarle-280',
        make_id: 'albemarle',
        model: '280 Express Fisherman',
        vessel_type: 'power',
        dims: { loa_ft: 28 },
        variants: [{
          id: '282-single',
          name: '282 Express Fisherman - single Jackshaft',
          display_primary: 'Albemarle 282 Express Fisherman',
          display_secondary: 'Single Jackshaft',
          dims: {},
          ...({ secret_field: 'drop-me' } as object),
        }],
      }],
    });
    assert.deepEqual(sanitized.models[0]?.variants?.[0], {
      id: '282-single',
      name: '282 Express Fisherman - single Jackshaft',
      display_primary: 'Albemarle 282 Express Fisherman',
      display_secondary: 'Single Jackshaft',
      dims: {},
    });
  });

  test('GET /v1/makes/:makeId/models supports mode and variants parameters', async () => {
    type Row = { id: string; variantId?: string; groupedCount?: number };
    type Body = { mode?: string; simplify?: boolean; variants?: string; results: Row[] };

    const grouped = await request(server, '/v1/makes/example/models?q=30&mode=grouped');
    assert.equal(grouped.status, 200);
    assert.equal(grouped.json<Body>().mode, 'grouped');
    assert.equal(grouped.json<Body>().results.length, 1);
    assert.equal(grouped.json<Body>().results[0]?.groupedCount, 2);

    const variants = await request(server, '/v1/makes/example/models?q=30&mode=variants');
    assert.equal(variants.status, 200);
    assert.equal(variants.json<Body>().mode, 'variants');
    assert.equal(variants.json<Body>().variants, 'inline');
    assert.deepEqual(variants.json<Body>().results.map((r) => [r.id, r.variantId]), [
      ['example-30', undefined],
      ['example-30', 'shoal'],
      ['example-30', 'twin'],
      ['example-30-mk-ii', undefined],
      ['example-30-mk-ii', 'shoal'],
    ]);

    const direct = await request(server, '/v1/makes/example/models?q=30%20twin%20keel&variants=inline');
    assert.equal(direct.status, 200);
    assert.deepEqual(direct.json<Body>().results.map((r) => [r.id, r.variantId]), [['example-30', 'twin']]);
  });
});

describe('service: loading', () => {
  test('a release whose files do not match the manifest is refused', () => {
    const tampered = join(tmp.path, 'tampered');
    cpSync(releaseDir, tampered, { recursive: true });
    const manifestPath = join(tampered, 'manifest.v1.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { artifacts: Record<string, { sha256: string }> };
    manifest.artifacts['catalog.v1.json.gz']!.sha256 = '0'.repeat(64);
    rmSync(manifestPath);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.throws(() => loadRelease({ releaseDir: tampered }), ReleaseIntegrityError);
  });

  test('missing configuration is a clear error', () => {
    assert.throws(() => loadRelease({}), /VESSEL_CATALOG_RELEASE_DIR/);
    assert.throws(() => loadRelease({ dbPath: join(tmp.path, 'missing.sqlite') }), /not found/);
  });
});
