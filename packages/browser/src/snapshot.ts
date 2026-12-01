import type { CatalogSnapshotV1 } from '@boat-catalog/schema';

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

export interface FetchSnapshotOptions {
  /** Replaces the global `fetch`, for tests or custom transports. */
  fetch?: typeof fetch;
  /** Milliseconds to wait for the manifest. Defaults to 8 seconds. */
  manifestTimeoutMs?: number;
  /** Milliseconds to wait for the snapshot. Defaults to 20 seconds. */
  snapshotTimeoutMs?: number;
}

function isSafeRelativePath(path: string): boolean {
  if (!path || path.startsWith('/') || path.endsWith('/')) return false;
  return path.split('/').every((segment) => segment !== '.' && segment !== '..' && SAFE_SEGMENT.test(segment));
}

async function fetchJson<T>(fetcher: typeof fetch, url: string, timeoutMs: number): Promise<T> {
  const response = await fetcher(url, { credentials: 'omit', signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`Boat Catalog returned ${response.status} for ${url}`);
  return (await response.json()) as T;
}

/**
 * The snapshot URL for an endpoint. A URL ending in `.json` is the snapshot itself. Any other
 * URL is a static origin: its `v1/manifest.v1.json` names the current immutable release.
 */
export async function resolveSnapshotUrl(endpoint: string, options: FetchSnapshotOptions = {}): Promise<string> {
  const normalized = endpoint.trim().replace(/\/+$/, '');
  if (/\.json(\?.*)?$/i.test(normalized)) return normalized;
  const v1Base = /\/v1(?:\/|$)/i.test(normalized) ? normalized : `${normalized}/v1`;
  const manifest = await fetchJson<{ release_path?: unknown }>(
    options.fetch ?? fetch,
    `${v1Base}/manifest.v1.json`,
    options.manifestTimeoutMs ?? 8000,
  );
  const release = manifest.release_path;
  if (typeof release !== 'string' || !isSafeRelativePath(release)) return `${v1Base}/catalog.v1.json`;
  return v1Base.endsWith(`/${release}`) ? `${v1Base}/catalog.v1.json` : `${v1Base}/${release}/catalog.v1.json`;
}

/** Fetch the search snapshot from a static origin or a direct snapshot URL. */
export async function fetchCatalogSnapshot(endpoint: string, options: FetchSnapshotOptions = {}): Promise<CatalogSnapshotV1> {
  const url = await resolveSnapshotUrl(endpoint, options);
  return fetchJson<CatalogSnapshotV1>(options.fetch ?? fetch, url, options.snapshotTimeoutMs ?? 20000);
}
