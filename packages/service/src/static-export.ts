import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { compressBrotli, loadRelease, type LoadedRelease } from './release.js';
import { ARTIFACTS, sanitizeDetails, sanitizeManifest, sanitizeSnapshot, sha256 } from './sqlite.js';

export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const POINTER_CACHE_CONTROL = 'public, max-age=60, stale-while-revalidate=300';

const SAFE_ID = /^[A-Za-z0-9._-]+$/;

export interface StaticObjectDescriptor {
  /** Object key relative to bucket root (for example `v1/releases/<ver>/catalog.v1.json.br`). */
  key: string;
  /** Local absolute file path written by `exportStaticRelease`. */
  filePath: string;
  contentType: string;
  cacheControl: string;
  bytes: number;
  sha256: string;
  /** True for mutable pointer objects (`v1/manifest.v1.json`) that must be uploaded strictly last. */
  pointer: boolean;
}

export interface ExportStaticReleaseOptions {
  /** Input compiled release directory (alternative to `release` or `dbPath`). */
  releaseDir?: string | null;
  /** Input SQLite database path (alternative to `release` or `releaseDir`). */
  dbPath?: string | null;
  /** Already-loaded release to export. */
  release?: LoadedRelease;
  /** Output directory where `v1/...` will be written. */
  outDir: string;
  /**
   * Include raw `vessel-catalog.sqlite` in the exported release when available.
   * Default `false`: public exports emit strictly allowlisted JSON artifacts only;
   * pass `true` only when the input SQLite database is already known to contain public tables only.
   */
  includeSqlite?: boolean;
  /** Remove any existing `v1/` directory inside `outDir` before writing. Default `true`. */
  clean?: boolean;
}

export interface ExportStaticReleaseResult {
  catalogVersion: string;
  releasePath: string;
  outDir: string;
  counts: {
    makes: number;
    models: number;
    redirects: number;
    objects: number;
    totalBytes: number;
  };
  objects: StaticObjectDescriptor[];
}

function assertSafeId(value: string, label: string): void {
  if (!SAFE_ID.test(value) || value === '.' || value === '..') {
    throw new Error(`Refusing to export unsafe ${label}: "${value}"`);
  }
}

/**
 * Export a compiled release into a CDN/R2-ready static directory tree with immutable release paths,
 * Brotli + Gzip snapshots, pre-fanned-out per-model JSON files, redirect records, and an atomic
 * short-TTL `v1/manifest.v1.json` pointer.
 *
 * Every exported JSON payload is rebuilt strictly from public schema allowlists at every nesting level.
 */
export function exportStaticRelease(options: ExportStaticReleaseOptions): ExportStaticReleaseResult {
  const owned = !options.release;
  const release = options.release ?? loadRelease({
    releaseDir: options.releaseDir ?? null,
    dbPath: options.dbPath ?? null,
  });

  try {
    const catalogVersion = release.catalog.version;
    assertSafeId(catalogVersion, 'catalog_version');
    const releasePath = `releases/${catalogVersion}`;
    const releasePrefix = `v1/${releasePath}`;

    if (options.clean !== false) {
      rmSync(join(options.outDir, 'v1'), { recursive: true, force: true });
    }
    mkdirSync(join(options.outDir, releasePrefix, 'models'), { recursive: true });

    const objects: StaticObjectDescriptor[] = [];
    const seenKeysLower = new Map<string, string>();
    let totalBytes = 0;

    const writeObject = (
      key: string,
      data: Buffer,
      contentType: string,
      pointer = false,
    ): StaticObjectDescriptor => {
      const lower = key.toLowerCase();
      const existing = seenKeysLower.get(lower);
      if (existing && existing !== key) {
        throw new Error(`Case-insensitive key collision between "${existing}" and "${key}"`);
      }
      seenKeysLower.set(lower, key);
      const filePath = join(options.outDir, key);
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, data);
      const descriptor: StaticObjectDescriptor = {
        key,
        filePath,
        contentType,
        cacheControl: pointer ? POINTER_CACHE_CONTROL : IMMUTABLE_CACHE_CONTROL,
        bytes: data.length,
        sha256: sha256(data),
        pointer,
      };
      objects.push(descriptor);
      totalBytes += data.length;
      return descriptor;
    };

    // 1. Deeply allowlisted client snapshot (JSON, gzip, brotli).
    const cleanSnapshot = sanitizeSnapshot(release.snapshot);
    const snapshotJson = Buffer.from(JSON.stringify(cleanSnapshot));
    const snapshotGz = gzipSync(snapshotJson, { level: 9 });
    const snapshotBr = compressBrotli(snapshotJson);

    writeObject(`${releasePrefix}/catalog.v1.json`, snapshotJson, 'application/json; charset=utf-8');
    const catalogGzObj = writeObject(`${releasePrefix}/${ARTIFACTS.catalog}`, snapshotGz, 'application/gzip');
    const catalogBrObj = writeObject(`${releasePrefix}/catalog.v1.json.br`, snapshotBr, 'application/octet-stream');

    // 2. Deeply allowlisted details archive (gzip, brotli).
    const cleanDetails = sanitizeDetails(release.details);
    const detailsJson = Buffer.from(JSON.stringify(cleanDetails));
    const detailsGz = gzipSync(detailsJson, { level: 9 });
    const detailsBr = compressBrotli(detailsJson);

    const detailsGzObj = writeObject(`${releasePrefix}/${ARTIFACTS.details}`, detailsGz, 'application/gzip');
    const detailsBrObj = writeObject(`${releasePrefix}/details.v1.json.br`, detailsBr, 'application/octet-stream');

    // 3. Optional SQLite database (opt-in only; omitted by default so public exports stay pure allowlisted JSON).
    const sqliteArtifact = options.includeSqlite === true ? release.artifacts.get(ARTIFACTS.sqlite) : undefined;
    const sqliteObj = sqliteArtifact
      ? writeObject(`${releasePrefix}/${ARTIFACTS.sqlite}`, sqliteArtifact.body, 'application/vnd.sqlite3')
      : undefined;

    // 4. Pre-fanned-out per-model JSON files for zero-compute CDN detail lookups.
    let modelCount = 0;
    for (const [modelId, detail] of Object.entries(cleanDetails.models)) {
      assertSafeId(modelId, 'model id');
      const make = release.catalog.getMake(detail.make_id);
      const dimensions = release.catalog.resolveDimensions({ modelId });
      const variants = release.catalog.listVariants(modelId).map((variant) => ({
        ...variant,
        dimensions: release.catalog.resolveDimensions({ modelId, variantId: variant.id }),
      }));
      const payload = Buffer.from(JSON.stringify({
        catalogVersion,
        make: make ? { id: make.id, name: make.name } : null,
        model: detail,
        dimensions,
        variants,
      }));
      writeObject(`${releasePrefix}/models/${modelId}.json`, payload, 'application/json; charset=utf-8');
      modelCount++;
    }

    // 5. Redirect & tombstone files so static CDN / edge callers can resolve old IDs cleanly.
    let redirectCount = 0;
    for (const redirect of cleanSnapshot.redirects) {
      if (redirect.entity !== 'make' && redirect.entity !== 'model') {
        throw new Error(`Refusing to export unsupported redirect entity: "${String(redirect.entity)}"`);
      }
      assertSafeId(redirect.old_id, 'redirect old_id');
      const resolved = release.catalog.resolveId(redirect.old_id, redirect.entity);
      const payload = Buffer.from(JSON.stringify({
        catalogVersion,
        entity: redirect.entity,
        oldId: redirect.old_id,
        status: resolved.status,
        id: resolved.id,
        chain: resolved.chain,
        reason: resolved.reason ?? redirect.reason,
      }));
      writeObject(`${releasePrefix}/redirects/${redirect.entity}/${redirect.old_id}.json`, payload, 'application/json; charset=utf-8');
      redirectCount++;
    }

    // 6. Sanitized manifest with accurate checksums for every exported artifact.
    const artifactsManifest: Record<string, { bytes: number; sha256: string }> = {
      [ARTIFACTS.catalog]: { bytes: catalogGzObj.bytes, sha256: catalogGzObj.sha256 },
      'catalog.v1.json.br': { bytes: catalogBrObj.bytes, sha256: catalogBrObj.sha256 },
      [ARTIFACTS.details]: { bytes: detailsGzObj.bytes, sha256: detailsGzObj.sha256 },
      'details.v1.json.br': { bytes: detailsBrObj.bytes, sha256: detailsBrObj.sha256 },
      ...(sqliteObj ? { [ARTIFACTS.sqlite]: { bytes: sqliteObj.bytes, sha256: sqliteObj.sha256 } } : {}),
    };

    // Hash every immutable payload (including per-model and redirect JSON) so the release
    // manifest commits to the entire exported tree.
    const exportSha256 = sha256(
      objects
        .map((obj) => `${obj.key}:${obj.sha256}`)
        .sort()
        .join('\n'),
    );

    const exportedManifest = sanitizeManifest({
      ...release.manifest,
      format: 'vessel-catalog.manifest',
      version: 1,
      catalog_version: catalogVersion,
      generated_at: release.catalog.generatedAt,
      export_sha256: exportSha256,
      release_path: releasePath,
      counts: {
        makes: release.catalog.counts.makes,
        models: release.catalog.counts.models,
        variants: release.catalog.counts.variants,
        families: new Set(cleanSnapshot.models.map((m) => m.family).filter(Boolean)).size,
        redirects: cleanSnapshot.redirects.length,
      },
      artifacts: artifactsManifest,
    });
    const manifestBytes = Buffer.from(`${JSON.stringify(exportedManifest, null, 2)}\n`);

    // Immutable release manifest + mutable top-level pointer (uploaded strictly last).
    writeObject(`${releasePrefix}/${ARTIFACTS.manifest}`, manifestBytes, 'application/json; charset=utf-8', false);
    writeObject(`v1/${ARTIFACTS.manifest}`, manifestBytes, 'application/json; charset=utf-8', true);

    return {
      catalogVersion,
      releasePath,
      outDir: options.outDir,
      counts: {
        makes: release.catalog.counts.makes,
        models: modelCount,
        redirects: redirectCount,
        objects: objects.length,
        totalBytes,
      },
      objects,
    };
  } finally {
    if (owned) release.close();
  }
}
