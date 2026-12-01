// Web Worker entry. Run it with `new Worker(url, { type: 'module' })`; `createCatalogClient`
// does this by default.
import { serveCatalog, type CatalogWorkerScope } from './serve.js';

serveCatalog(globalThis as unknown as CatalogWorkerScope);
