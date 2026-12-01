import type { VesselCatalog } from '@boat-catalog/search';

/** The `VesselCatalog` queries a `CatalogClient` forwards to the worker. */
export const CATALOG_METHODS = [
  'searchMakes',
  'searchFamilies',
  'searchModels',
  'searchAll',
  'listVariants',
  'resolveId',
  'resolveDimensions',
  'decodeHin',
  'getMake',
  'getModel',
  'describeModel',
  'makesForMic',
] as const;

export type CatalogMethod = (typeof CATALOG_METHODS)[number];

/** `VesselCatalog` with every query returning a promise. */
export type CatalogClient = {
  [M in CatalogMethod]: (...args: Parameters<VesselCatalog[M]>) => Promise<ReturnType<VesselCatalog[M]>>;
} & {
  /** Stops the worker. Later queries reject. */
  close(): void;
};

export type CatalogRequest = { id: number; method: CatalogMethod | 'load'; args: unknown[] };
export type CatalogResponse = { id: number; result?: unknown; error?: string };

export function isCatalogMethod(method: string): method is CatalogMethod {
  return (CATALOG_METHODS as readonly string[]).includes(method);
}
