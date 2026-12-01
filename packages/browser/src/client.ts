import {
  CATALOG_METHODS,
  type CatalogClient,
  type CatalogMethod,
  type CatalogRequest,
  type CatalogResponse,
} from './protocol.js';
import type { FetchSnapshotOptions } from './snapshot.js';

/** The parts of `Worker` that `createCatalogClient` uses. */
export interface CatalogWorker {
  postMessage(message: CatalogRequest): void;
  addEventListener(type: 'message', listener: (event: { data: CatalogResponse }) => void): void;
  addEventListener(type: 'error', listener: (event: { preventDefault(): void }) => void): void;
  terminate(): void;
}

export interface CatalogClientOptions extends FetchSnapshotOptions {
  /**
   * Creates the worker that loads and queries the catalog. Defaults to this package's worker
   * module. Pass a function that returns `null` to index on the main thread.
   */
  createWorker?: () => CatalogWorker | null;
}

class WorkerUnavailable extends Error {}

const defaultWorker = (): CatalogWorker =>
  new Worker(new URL('./worker.js', import.meta.url), { type: 'module', name: 'boat-catalog' });

function clientFrom(call: (method: CatalogMethod, args: unknown[]) => Promise<unknown>, close: () => void): CatalogClient {
  const queries = Object.fromEntries(CATALOG_METHODS.map((method) => [method, (...args: unknown[]) => call(method, args)]));
  return { ...queries, close } as CatalogClient;
}

function loadInWorker(endpoint: string, createWorker: () => CatalogWorker | null): Promise<CatalogClient> {
  let worker: CatalogWorker | null;
  try {
    worker = createWorker();
  } catch {
    worker = null;
  }
  if (!worker) return Promise.reject(new WorkerUnavailable());
  const active = worker;
  let next = 0;
  let closed = false;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  active.addEventListener('message', ({ data }) => {
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (data.error !== undefined) request.reject(new Error(data.error));
    else request.resolve(data.result);
  });
  // The worker script failed to load or threw outside a request.
  active.addEventListener('error', (event) => {
    event.preventDefault();
    for (const request of pending.values()) request.reject(new WorkerUnavailable('The catalog worker stopped.'));
    pending.clear();
    closed = true;
    active.terminate();
  });

  const call = (method: CatalogRequest['method'], args: unknown[]) => new Promise<unknown>((resolve, reject) => {
    if (closed) {
      reject(new Error('The catalog client is closed.'));
      return;
    }
    const id = ++next;
    pending.set(id, { resolve, reject });
    active.postMessage({ id, method, args });
  });
  const close = () => {
    closed = true;
    for (const request of pending.values()) request.reject(new Error('The catalog client is closed.'));
    pending.clear();
    active.terminate();
  };

  return call('load', [endpoint]).then(
    () => clientFrom(call, close),
    (error: unknown) => {
      close();
      throw error;
    },
  );
}

async function loadOnMainThread(endpoint: string, options: FetchSnapshotOptions): Promise<CatalogClient> {
  // Loaded only here, so pages that use the worker do not ship the search code twice.
  const [{ createVesselCatalog }, { fetchCatalogSnapshot }] = await Promise.all([
    import('@boat-catalog/search'),
    import('./snapshot.js'),
  ]);
  const catalog = createVesselCatalog(await fetchCatalogSnapshot(endpoint, options));
  return clientFrom(async (method, args) => (catalog[method] as (...input: unknown[]) => unknown).apply(catalog, args), () => {});
}

/**
 * Load a catalog from a static origin or snapshot URL and query it without blocking the page.
 * Fetching, parsing and indexing run in a Web Worker. When a worker cannot start, the catalog
 * is indexed on the main thread instead, with the same API.
 */
export function createCatalogClient(endpoint: string, options: CatalogClientOptions = {}): Promise<CatalogClient> {
  const { createWorker = defaultWorker, ...fetchOptions } = options;
  return loadInWorker(endpoint, createWorker).catch((error: unknown) => {
    if (error instanceof WorkerUnavailable) return loadOnMainThread(endpoint, fetchOptions);
    throw error;
  });
}
