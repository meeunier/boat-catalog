import { createVesselCatalog, type VesselCatalog } from '@boat-catalog/search';
import { isCatalogMethod, type CatalogRequest, type CatalogResponse } from './protocol.js';
import { fetchCatalogSnapshot, type FetchSnapshotOptions } from './snapshot.js';

/** The parts of a worker's global scope that `serveCatalog` uses. */
export interface CatalogWorkerScope {
  addEventListener(type: 'message', listener: (event: { data: CatalogRequest }) => void): void;
  postMessage(message: CatalogResponse): void;
}

/**
 * Answer catalog requests in a worker. A `load` request fetches and indexes the snapshot once;
 * later requests run `VesselCatalog` queries against it.
 */
export function serveCatalog(scope: CatalogWorkerScope, options: FetchSnapshotOptions = {}): void {
  let catalog: Promise<VesselCatalog> | undefined;

  scope.addEventListener('message', ({ data }) => {
    void (async () => {
      const { id, method, args } = data;
      try {
        if (method === 'load') {
          const loading = catalog ?? fetchCatalogSnapshot(String(args[0]), options).then(createVesselCatalog);
          catalog = loading;
          try {
            await loading;
          } catch (error) {
            // Let a later load retry.
            if (catalog === loading) catalog = undefined;
            throw error;
          }
          scope.postMessage({ id, result: null });
          return;
        }
        if (!catalog) throw new Error('Load the catalog before querying it.');
        if (!isCatalogMethod(method)) throw new Error(`Unknown catalog method: ${String(method)}`);
        const loaded = await catalog;
        const query = loaded[method] as (...input: unknown[]) => unknown;
        scope.postMessage({ id, result: query.apply(loaded, args) });
      } catch (error) {
        scope.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
      }
    })();
  });
}
