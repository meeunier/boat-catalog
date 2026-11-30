import type { ManifestV1 } from '@boat-catalog/schema';
import { buildLoadedReleaseFromBuffers, ReleaseIntegrityError, type LoadedRelease } from './release.js';
import { ARTIFACTS } from './sqlite.js';

export interface LoadRemoteReleaseOptions {
  /** Base URL serving `manifest.v1.json` and release artifacts (for example `https://data.boatcatalog.com/v1`). */
  originUrl: string;
  /** Download `vessel-catalog.sqlite` when declared in the manifest to enable `engine=fts`. Default `true`. */
  includeSqlite?: boolean;
  /** Per-request HTTP timeout in milliseconds. Default `30000`. */
  timeoutMs?: number;
  /** Custom `fetch` implementation (tests). */
  fetchImpl?: typeof fetch;
}

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

function isSafeRelativePath(path: string): boolean {
  if (!path || path.startsWith('/') || path.endsWith('/')) return false;
  return path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..' && SAFE_SEGMENT.test(segment));
}

async function fetchBuffer(url: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      signal: controller.signal,
      headers: { Accept: '*/*' },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} fetching ${url}`);
    }
    return Buffer.from(await response.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Load a release over HTTP(S) from a static CDN/R2 origin. Fetches `manifest.v1.json`,
 * resolves its immutable release prefix, downloads the snapshots (and optionally SQLite),
 * verifies every SHA-256 against the manifest, and pins the release in memory.
 */
export async function loadRemoteRelease(options: LoadRemoteReleaseOptions): Promise<LoadedRelease> {
  const base = options.originUrl.replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const includeSqlite = options.includeSqlite ?? true;

  const manifestUrl = `${base}/${ARTIFACTS.manifest}`;
  const manifestBytes = await fetchBuffer(manifestUrl, fetchImpl, timeoutMs);
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as ManifestV1 & { release_path?: unknown };

  if (typeof manifest.catalog_version !== 'string' || !SAFE_SEGMENT.test(manifest.catalog_version)) {
    throw new ReleaseIntegrityError(`Remote manifest at ${manifestUrl} has an invalid catalog_version`);
  }
  const declared = manifest.artifacts;
  if (!declared || typeof declared !== 'object' || !declared[ARTIFACTS.catalog] || !declared[ARTIFACTS.details]) {
    throw new ReleaseIntegrityError(`Remote manifest at ${manifestUrl} must declare ${ARTIFACTS.catalog} and ${ARTIFACTS.details}`);
  }

  let artifactBase = base;
  if (typeof manifest.release_path === 'string') {
    if (!isSafeRelativePath(manifest.release_path)) {
      throw new ReleaseIntegrityError(`Remote manifest release_path "${manifest.release_path}" is not a safe relative path`);
    }
    if (!base.endsWith(`/${manifest.release_path}`)) {
      artifactBase = `${base}/${manifest.release_path}`;
    }
  }

  const wantsSqlite = includeSqlite && Boolean(declared[ARTIFACTS.sqlite]);
  const wantsCatalogBr = Boolean(declared['catalog.v1.json.br']);
  const wantsDetailsBr = Boolean(declared['details.v1.json.br']);

  const [catalogGz, detailsGz, sqliteBytes, catalogBr, detailsBr] = await Promise.all([
    fetchBuffer(`${artifactBase}/${ARTIFACTS.catalog}`, fetchImpl, timeoutMs),
    fetchBuffer(`${artifactBase}/${ARTIFACTS.details}`, fetchImpl, timeoutMs),
    wantsSqlite ? fetchBuffer(`${artifactBase}/${ARTIFACTS.sqlite}`, fetchImpl, timeoutMs) : Promise.resolve(null),
    wantsCatalogBr ? fetchBuffer(`${artifactBase}/catalog.v1.json.br`, fetchImpl, timeoutMs) : Promise.resolve(null),
    wantsDetailsBr ? fetchBuffer(`${artifactBase}/details.v1.json.br`, fetchImpl, timeoutMs) : Promise.resolve(null),
  ]);

  return buildLoadedReleaseFromBuffers({
    catalogGz,
    detailsGz,
    catalogBr,
    detailsBr,
    sqliteBytes,
    manifest,
    source: { dbPath: null, releaseDir: null, originUrl: base },
  });
}
