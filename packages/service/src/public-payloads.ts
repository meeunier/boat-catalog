import type { DetailModel, IdRedirect } from '@boat-catalog/schema';
import { createVesselCatalog } from '@boat-catalog/search';
import { zipSync } from 'fflate';
import { sha256 } from './sqlite.js';

type Catalog = ReturnType<typeof createVesselCatalog>;

export const PUBLIC_DOWNLOAD = 'release.zip';
export const PUBLIC_DOWNLOAD_CHECKSUM = `${PUBLIC_DOWNLOAD}.sha256`;
export const DATA_LICENSE = 'LICENSE-DATA.txt';
export const DATA_NOTICE = 'NOTICE-DATA.txt';
export const CHANGELOG = 'changelog.v1.json';

export function modelPayload(catalog: Catalog, model: DetailModel) {
  const make = catalog.getMake(model.make_id);
  return {
    catalogVersion: catalog.version,
    make: make ? { id: make.id, name: make.name } : null,
    model,
    dimensions: catalog.resolveDimensions({ modelId: model.id }),
    variants: catalog.listVariants(model.id).map((variant) => ({
      ...variant,
      dimensions: catalog.resolveDimensions({ modelId: model.id, variantId: variant.id }),
    })),
  };
}

export function redirectPayload(catalog: Catalog, redirect: IdRedirect) {
  const resolved = catalog.resolveId(redirect.old_id, redirect.entity);
  return {
    catalogVersion: catalog.version,
    entity: redirect.entity,
    oldId: redirect.old_id,
    status: resolved.status,
    id: resolved.id,
    chain: resolved.chain,
    reason: resolved.reason ?? redirect.reason,
  };
}

export function exportDigest(entries: Iterable<[key: string, sha256: string]>): string {
  return sha256([...entries].map(([key, hash]) => `${key}:${hash}`).sort().join('\n'));
}

export function releaseZip(files: ReadonlyMap<string, Buffer>): Buffer {
  const ordered = Object.fromEntries([...files.keys()].sort().map((name) => [name, files.get(name)!]));
  return Buffer.from(zipSync(ordered, { level: 6, mtime: new Date(1980, 0, 1) }));
}

export function downloadChecksum(zip: Buffer): Buffer {
  return Buffer.from(`${sha256(zip)}  ${PUBLIC_DOWNLOAD}\n`);
}
