import {
  BUILDER_STATUSES, HULL_CONFIGURATIONS, PRODUCTION_STATUSES, VESSEL_TYPES,
  type BuilderRecord, type ModelRecord, type VariantRecord,
} from './builder.js';

/**
 * Field descriptors: the single runtime description of catalog records. The validator and
 * column projections derive from these tables. The `satisfies Record<keyof X, FieldSpec>`
 * clauses keep them in lockstep with the interfaces.
 */
export type FieldType = 'string' | 'integer' | 'number' | 'string[]' | 'variants';

export interface FieldSpec {
  readonly type: FieldType;
  readonly nullable: boolean;
  readonly required?: true;
  readonly enum?: readonly string[];
  readonly pattern?: RegExp;
  /** Derived field attached when models are flattened into a catalog. */
  readonly derived?: true;
}

const ID_PATTERN = /^[a-z0-9-]+$/;
const s = { type: 'string', nullable: true } as const;
const i = { type: 'integer', nullable: true } as const;
const n = { type: 'number', nullable: true } as const;
const arr = { type: 'string[]', nullable: false } as const;

export const BUILDER_FIELDS = {
  id: { type: 'string', nullable: false, required: true, pattern: ID_PATTERN },
  name: { type: 'string', nullable: false, required: true },
  aliases: arr,
  mic_codes: arr,
  country: s,
  founded_year: i,
  status: { type: 'string', nullable: false, enum: BUILDER_STATUSES },
  parent_group: s,
  website: s,
  vessel_categories: arr,
  notes: s,
} as const satisfies Record<keyof BuilderRecord, FieldSpec>;

export const VARIANT_FIELDS = {
  id: { type: 'string', nullable: false, required: true },
  name: { type: 'string', nullable: false, required: true },
  variant_type: s,
  first_year: i,
  last_year: i,
  loa_ft: n,
  loa_mm: i,
  loa_raw: s,
  loa_basis: s,
  beam_ft: n,
  beam_mm: i,
  draft_min_ft: n,
  draft_max_ft: n,
  draft_min_mm: i,
  draft_max_mm: i,
  draft_raw: s,
  draft_basis: s,
  air_draft_ft: n,
  displacement_kg: n,
  ballast_kg: n,
  keel_type: s,
  propulsion_type: s,
  standard_engine: s,
  notes: s,
} as const satisfies Record<keyof VariantRecord, FieldSpec>;

export const MODEL_FIELDS = {
  id: { type: 'string', nullable: false, required: true, pattern: ID_PATTERN },
  make_id: { type: 'string', nullable: false, derived: true, pattern: ID_PATTERN },
  family: s,
  model: { type: 'string', nullable: false, required: true },
  full_name: s,
  aliases: arr,
  vessel_type: { type: 'string', nullable: false, required: true, enum: VESSEL_TYPES },
  hull_configuration: { type: 'string', nullable: true, enum: HULL_CONFIGURATIONS },
  hull_material: s,
  first_year: i,
  last_year: i,
  production_status: { type: 'string', nullable: true, enum: PRODUCTION_STATUSES },
  units_built: i,
  designer: s,
  ce_category: s,
  country_of_origin: s,
  loa_ft: n,
  loa_mm: i,
  loa_raw: s,
  loa_basis: s,
  hull_length_ft: n,
  hull_length_mm: i,
  lwl_ft: n,
  lwl_mm: i,
  beam_ft: n,
  beam_mm: i,
  beam_raw: s,
  draft_min_ft: n,
  draft_max_ft: n,
  draft_min_mm: i,
  draft_max_mm: i,
  draft_raw: s,
  draft_basis: s,
  air_draft_ft: n,
  air_draft_mm: i,
  freeboard_ft: n,
  headroom_ft: n,
  deadrise_deg: n,
  displacement_kg: n,
  dry_weight_kg: n,
  ballast_kg: n,
  fuel_capacity_l: n,
  water_capacity_l: n,
  holding_tank_l: n,
  propulsion_type: s,
  standard_engine: s,
  max_hp: n,
  cruise_speed_kn: n,
  max_speed_kn: n,
  range_nm: n,
  rig_type: s,
  keel_type: s,
  sail_area_sqm: n,
  i_ft: n,
  j_ft: n,
  p_ft: n,
  e_ft: n,
  ballast_ratio: n,
  sa_disp_ratio: n,
  disp_len_ratio: n,
  cabins: i,
  berths: i,
  heads: i,
  max_passengers: i,
  shore_power: s,
  notes: s,
  variants: { type: 'variants', nullable: false },
} as const satisfies Record<keyof ModelRecord, FieldSpec>;

export type ModelField = keyof typeof MODEL_FIELDS;
export type VariantField = keyof typeof VARIANT_FIELDS;
export type BuilderField = keyof typeof BUILDER_FIELDS;

/** Scalar (non-array) model columns, in schema order. */
export const MODEL_SCALAR_FIELDS = (Object.keys(MODEL_FIELDS) as ModelField[]).filter(
  (field) => !['string[]', 'variants'].includes(MODEL_FIELDS[field].type),
);

/** Scalar variant columns, in schema order. */
export const VARIANT_SCALAR_FIELDS = Object.keys(VARIANT_FIELDS) as VariantField[];

/**
 * Paired length columns. Each pair stores the same measurement as decimal feet and integer
 * millimetres; `raw` keeps the formatted specification text when available.
 */
export const LENGTH_PAIRS = [
  { ft: 'loa_ft', mm: 'loa_mm', raw: 'loa_raw' },
  { ft: 'hull_length_ft', mm: 'hull_length_mm' },
  { ft: 'lwl_ft', mm: 'lwl_mm' },
  { ft: 'beam_ft', mm: 'beam_mm', raw: 'beam_raw' },
  { ft: 'draft_min_ft', mm: 'draft_min_mm' },
  { ft: 'draft_max_ft', mm: 'draft_max_mm' },
  { ft: 'air_draft_ft', mm: 'air_draft_mm' },
] as const;

/** Model fields that a variant may override. */
export const VARIANT_OVERRIDE_FIELDS = VARIANT_SCALAR_FIELDS.filter(
  (field): field is Exclude<VariantField, 'id' | 'name' | 'variant_type' | 'notes'> =>
    !['id', 'name', 'variant_type', 'notes'].includes(field),
);
