import type { ManifestV1, RedirectEntity } from '@boat-catalog/schema';

export interface CatalogChange {
  entity: RedirectEntity;
  id: string;
  kind: 'added' | 'corrected' | 'redirected' | 'withdrawn';
  fields?: string[];
  summary: string;
}

export interface CatalogChangelog {
  format: 'vessel-catalog.changelog';
  version: 1;
  catalog_version: string;
  previous_catalog_version: string | null;
  summary: string;
  changes: CatalogChange[];
}

export interface DatasetLicense {
  id: string;
  url: string;
  text: string;
  notices?: string;
}

export interface PublicManifest extends ManifestV1 {
  release_path: string;
  export_sha256: string;
  download: 'release.zip';
  dataset_license: {
    id: string;
    url: string;
    file: 'LICENSE-DATA.txt';
    notices?: 'NOTICE-DATA.txt';
  };
}
