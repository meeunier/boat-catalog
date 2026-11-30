import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import cc0 from './licenses/CC0-1.0.json' with { type: 'json' };
import { compressBrotli, loadRelease, type LoadedRelease } from './release.js';
import { ARTIFACTS, sanitizeDetails, sanitizeSnapshot, sha256 } from './sqlite.js';
import {
  CHANGELOG, DATA_LICENSE, DATA_NOTICE, PUBLIC_DOWNLOAD, PUBLIC_DOWNLOAD_CHECKSUM,
  downloadChecksum, exportDigest, modelPayload, redirectPayload, releaseZip,
} from './public-payloads.js';
import { publicSchemas, validatePublicJson } from './public-schemas.js';
import type { CatalogChangelog, DatasetLicense, PublicManifest } from './public-types.js';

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
  changelog?: CatalogChangelog;
  datasetLicense?: DatasetLicense;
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

    if (existsSync(join(options.outDir, 'v1'))) {
      throw new Error('Export requires a fresh output directory without a v1 entry');
    }
    mkdirSync(join(options.outDir, releasePrefix, 'models'), { recursive: true });

    const objects: StaticObjectDescriptor[] = [];
    const archiveFiles = new Map<string, Buffer>();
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
      if (!pointer && !key.endsWith(`/${PUBLIC_DOWNLOAD}`) && !key.endsWith(`/${PUBLIC_DOWNLOAD_CHECKSUM}`)) {
        archiveFiles.set(key.slice(releasePrefix.length + 1), data);
      }
      return descriptor;
    };

    // 1. Deeply allowlisted client snapshot (JSON, gzip, brotli).
    const cleanSnapshot = sanitizeSnapshot(release.snapshot);
    const snapshotJson = Buffer.from(JSON.stringify(cleanSnapshot));
    const snapshotGz = gzipSync(snapshotJson, { level: 9 });
    const snapshotBr = compressBrotli(snapshotJson);

    const artifacts: PublicManifest['artifacts'] = {};
    const writeArtifact = (name: string, body: Buffer, contentType: string) => {
      const { bytes, sha256 } = writeObject(`${releasePrefix}/${name}`, body, contentType);
      artifacts[name] = { bytes, sha256 };
    };
    const jsonType = 'application/json; charset=utf-8';
    writeArtifact('catalog.v1.json', snapshotJson, jsonType);
    writeArtifact(ARTIFACTS.catalog, snapshotGz, 'application/gzip');
    writeArtifact('catalog.v1.json.br', snapshotBr, 'application/octet-stream');

    const cleanDetails = sanitizeDetails(release.details);
    const detailsJson = Buffer.from(JSON.stringify(cleanDetails));
    writeArtifact(ARTIFACTS.details, gzipSync(detailsJson, { level: 9 }), 'application/gzip');
    writeArtifact('details.v1.json.br', compressBrotli(detailsJson), 'application/octet-stream');

    for (const [modelId, detail] of Object.entries(cleanDetails.models)) {
      assertSafeId(modelId, 'model id');
      const payload = Buffer.from(JSON.stringify(modelPayload(release.catalog, detail)));
      writeObject(`${releasePrefix}/models/${modelId}.json`, payload, jsonType);
    }
    for (const redirect of cleanSnapshot.redirects) {
      if (redirect.entity !== 'make' && redirect.entity !== 'model') {
        throw new Error('Refusing to export unsupported redirect entity');
      }
      assertSafeId(redirect.old_id, 'redirect old_id');
      const payload = Buffer.from(JSON.stringify(redirectPayload(release.catalog, redirect)));
      writeObject(`${releasePrefix}/redirects/${redirect.entity}/${redirect.old_id}.json`, payload, jsonType);
    }

    for (const [name, schema] of Object.entries(publicSchemas)) {
      writeArtifact(name, Buffer.from(`${JSON.stringify(schema, null, 2)}\n`), jsonType);
    }
    const changelog = options.changelog ?? {
      format: 'vessel-catalog.changelog',
      version: 1,
      catalog_version: catalogVersion,
      previous_catalog_version: null,
      summary: 'Initial catalog snapshot.',
      changes: [],
    };
    validatePublicJson('changelog', changelog);
    writeArtifact(CHANGELOG, Buffer.from(`${JSON.stringify(changelog, null, 2)}\n`), jsonType);

    const license: DatasetLicense = options.datasetLicense ?? cc0;
    const textType = 'text/plain; charset=utf-8';
    writeArtifact(DATA_LICENSE, Buffer.from(license.text), textType);
    if (license.notices !== undefined) writeArtifact(DATA_NOTICE, Buffer.from(license.notices), textType);
    const counts = {
      makes: cleanSnapshot.makes.length,
      models: cleanSnapshot.models.length,
      variants: cleanSnapshot.models.reduce((total, model) => total + (model.variants?.length ?? 0), 0),
      families: new Set(cleanSnapshot.models.map((model) => model.family).filter(Boolean)).size,
      redirects: cleanSnapshot.redirects.length,
    };
    const exportedManifest: PublicManifest = {
      format: 'vessel-catalog.manifest',
      version: 1,
      schema_version: '2.0',
      catalog_version: catalogVersion,
      generated_at: release.catalog.generatedAt,
      release_path: releasePath,
      export_sha256: exportDigest(objects.map(({ key, sha256 }) => [key, sha256])),
      counts,
      artifacts,
      download: PUBLIC_DOWNLOAD,
      dataset_license: {
        id: license.id,
        url: license.url,
        file: DATA_LICENSE,
        ...(license.notices === undefined ? {} : { notices: DATA_NOTICE }),
      },
    };
    validatePublicJson('schemas/manifest.v1.schema.json', exportedManifest);
    const manifestBytes = Buffer.from(`${JSON.stringify(exportedManifest, null, 2)}\n`);
    writeObject(`${releasePrefix}/${ARTIFACTS.manifest}`, manifestBytes, jsonType);
    const archive = releaseZip(archiveFiles);
    writeObject(`${releasePrefix}/${PUBLIC_DOWNLOAD}`, archive, 'application/zip');
    writeObject(`${releasePrefix}/${PUBLIC_DOWNLOAD_CHECKSUM}`, downloadChecksum(archive), textType);
    writeObject(`v1/${ARTIFACTS.manifest}`, manifestBytes, jsonType, true);

    return {
      catalogVersion,
      releasePath,
      outDir: options.outDir,
      counts: {
        makes: counts.makes,
        models: counts.models,
        redirects: counts.redirects,
        objects: objects.length,
        totalBytes,
      },
      objects,
    };
  } finally {
    if (owned) release.close();
  }
}
