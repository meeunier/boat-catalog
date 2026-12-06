import type {
  BuilderRecord, BuilderStatus, HullConfiguration, ModelRecord, VesselType,
} from './builder.js';

/** Which ID namespace a redirect applies to. Make and model IDs are separate namespaces. */
export type RedirectEntity = 'make' | 'model';

/**
 * A stable-ID redirect. `new_id: null` is a tombstone: the record was withdrawn and has no
 * successor. Stored `catalog_id` values are resolved through these records so a rename never
 * breaks them.
 */
export interface IdRedirect {
  entity: RedirectEntity;
  old_id: string;
  new_id: string | null;
  reason: string;
  redirected_at: string;
}

export interface IdRedirectsFile {
  schema_version: '1.0';
  redirects: IdRedirect[];
}

/** Measurement groups that can be held back from automatic form prefill. */
export type PrefillMeasurement = 'loa' | 'beam' | 'draft';

export const PREFILL_MEASUREMENTS: readonly PrefillMeasurement[] = ['loa', 'beam', 'draft'];

/**
 * A measurement whose catalog value is reference data only: intake forms must not prefill it.
 * `variant_id: null` applies to the model-level value.
 */
export interface PrefillHoldRecord {
  model_id: string;
  variant_id: string | null;
  measurements: PrefillMeasurement[];
}

/** Prefill holds metadata (`prefill_holds.json`). */
export interface PrefillHoldsFile {
  schema_version: '1.0';
  holds: PrefillHoldRecord[];
}

/**
 * Core measurements carried in the client snapshot. Properties are omitted when unknown
 * (never `null`) to keep the projection compact. Lengths are given in decimal feet and
 * integer millimetres; the `_basis` text says what the published figure measures.
 */
export interface SnapshotDimensions {
  loa_ft?: number;
  loa_mm?: number;
  loa_raw?: string;
  loa_basis?: string;
  beam_ft?: number;
  beam_mm?: number;
  beam_raw?: string;
  draft_min_ft?: number;
  draft_min_mm?: number;
  draft_max_ft?: number;
  draft_max_mm?: number;
  draft_raw?: string;
  draft_basis?: string;
  air_draft_ft?: number;
  air_draft_mm?: number;
  displacement_kg?: number;
  ballast_kg?: number;
  fuel_capacity_l?: number;
  water_capacity_l?: number;
  holding_tank_l?: number;
  keel_type?: string;
  propulsion_type?: string;
}

export type SnapshotDimensionField = keyof SnapshotDimensions;

export const SNAPSHOT_DIMENSION_FIELDS: readonly SnapshotDimensionField[] = [
  'loa_ft', 'loa_mm', 'loa_raw', 'loa_basis', 'beam_ft', 'beam_mm', 'beam_raw',
  'draft_min_ft', 'draft_min_mm', 'draft_max_ft', 'draft_max_mm', 'draft_raw', 'draft_basis',
  'air_draft_ft', 'air_draft_mm', 'displacement_kg', 'ballast_kg',
  'fuel_capacity_l', 'water_capacity_l', 'holding_tank_l', 'keel_type', 'propulsion_type',
];

export interface SnapshotMake {
  id: string;
  name: string;
  aliases?: string[];
  mic_codes?: string[];
  country?: string;
  status?: BuilderStatus;
}

export interface SnapshotVariant {
  id: string;
  name: string;
  variant_type?: string;
  first_year?: number;
  last_year?: number;
  /**
   * Optional pre-resolved primary (bold) label when this variant rewrites or replaces
   * the parent model designation (for example `"Albemarle 282 Express Fisherman"` or
   * `"Targa 35+"`). When set without `display_secondary`, the row is non-splittable.
   */
  display_primary?: string;
  /**
   * Optional pre-resolved secondary (regular) qualifier (for example `"Single Jackshaft"`
   * or `"Deep Draft"`).
   */
  display_secondary?: string;
  /** Only the measurements this variant overrides. */
  dims: SnapshotDimensions;
  /** Measurement groups of `dims` that must not prefill (reference only). */
  prefill_holds?: PrefillMeasurement[];
}

export interface SnapshotModel {
  id: string;
  make_id: string;
  family?: string;
  model: string;
  full_name?: string;
  aliases?: string[];
  vessel_type: VesselType;
  hull_configuration?: HullConfiguration;
  first_year?: number;
  last_year?: number;
  dims: SnapshotDimensions;
  /** Measurement groups of `dims` that must not prefill (reference only). */
  prefill_holds?: PrefillMeasurement[];
  variants?: SnapshotVariant[];
  /**
   * Prominence score (0–100) reflecting how common this model is.
   * Used as a ranking signal so common production models surface before obscure variants.
   */
  prominence?: number;
  /**
   * Floorplan/series group this model belongs to (`<make_id>:<series slug>`).
   * Search can collapse a group into one result with `simplify`.
   */
  group_id?: string;
  /** Display label of `group_id` (for example `Bennington 22 L Line`). */
  group_label?: string;
}

/** One floorplan/series group of models for a make. */
export interface ModelGroupRecord {
  group_id: string;
  group_label: string;
  make_id: string;
  /** Model shown for the group when nothing else ranks a member first. */
  representative_id: string | null;
  member_ids: string[];
}

/** Compact client search projection (`catalog.v1.json.gz`). */
export interface CatalogSnapshotV1 {
  format: 'vessel-catalog.snapshot';
  version: 1;
  catalog_version: string;
  generated_at: string;
  makes: SnapshotMake[];
  models: SnapshotModel[];
  redirects: IdRedirect[];
}

/** Full make record in the details file. */
export type DetailMake = BuilderRecord;

/** Full model record in the details file. */
export type DetailModel = ModelRecord & { make_id: string };

/** Full records keyed by ID (`details.v1.json.gz`). */
export interface CatalogDetailsV1 {
  format: 'vessel-catalog.details';
  version: 1;
  catalog_version: string;
  generated_at: string;
  makes: Record<string, DetailMake>;
  models: Record<string, DetailModel>;
  /** Stable-ID redirects and tombstones, matching the client snapshot. */
  redirects?: IdRedirect[];
}

export interface ManifestArtifact {
  bytes: number;
  sha256: string;
}

export interface FieldFillRate {
  filled: number;
  total: number;
  rate: number;
}

/** Release manifest (`manifest.v1.json`). */
export interface ManifestV1 {
  format: 'vessel-catalog.manifest';
  version: 1;
  schema_version: string;
  catalog_version: string;
  generated_at: string;
  /** Hash of the catalog content without `generated_at`. */
  content_hash?: string;
  counts: {
    makes: number;
    models: number;
    variants: number;
    families: number;
    redirects: number;
  };
  field_fill_rates?: Record<string, FieldFillRate>;
  artifacts: Record<string, ManifestArtifact>;
}
