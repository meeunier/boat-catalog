/**
 * Core data types for boat builders, models, and variants.
 *
 * One model entry represents a production hull or generation, for example
 * Beneteau Oceanis 40 (2007-2011). Variants describe keels, drives or trims that
 * override a subset of the parent model's measurements.
 */

export const SCHEMA_VERSION = '2.0' as const;

export const BUILDER_STATUSES = ['active', 'defunct', 'acquired', 'unknown'] as const;
export type BuilderStatus = (typeof BUILDER_STATUSES)[number];

export const VESSEL_TYPES = [
  'power', 'sail', 'motor_sailer', 'catamaran_power', 'catamaran_sail',
  'trimaran', 'trawler', 'express_cruiser', 'flybridge', 'sedan',
  'center_console', 'cuddy_cabin', 'bowrider', 'sportfish',
  'pilothouse', 'walkaround', 'rib', 'dinghy', 'other',
] as const;
export type VesselType = (typeof VESSEL_TYPES)[number];

export const HULL_CONFIGURATIONS = ['monohull', 'catamaran', 'trimaran', 'pontoon'] as const;
export type HullConfiguration = (typeof HULL_CONFIGURATIONS)[number];

export const PRODUCTION_STATUSES = ['in_production', 'discontinued', 'unknown'] as const;
export type ProductionStatus = (typeof PRODUCTION_STATUSES)[number];

export interface BuilderRecord {
  id: string;
  name: string;
  aliases?: string[];
  mic_codes?: string[];
  country?: string | null;
  founded_year?: number | null;
  status?: BuilderStatus;
  parent_group?: string | null;
  website?: string | null;
  vessel_categories?: string[];
  notes?: string | null;
}

export interface VariantRecord {
  id: string;
  name: string;
  variant_type?: string | null;
  first_year?: number | null;
  last_year?: number | null;
  loa_ft?: number | null;
  loa_mm?: number | null;
  loa_raw?: string | null;
  loa_basis?: string | null;
  beam_ft?: number | null;
  beam_mm?: number | null;
  draft_min_ft?: number | null;
  draft_max_ft?: number | null;
  draft_min_mm?: number | null;
  draft_max_mm?: number | null;
  draft_raw?: string | null;
  draft_basis?: string | null;
  air_draft_ft?: number | null;
  displacement_kg?: number | null;
  ballast_kg?: number | null;
  keel_type?: string | null;
  propulsion_type?: string | null;
  standard_engine?: string | null;
  notes?: string | null;
}

export interface ModelRecord {
  id: string;
  /** Owning builder ID. */
  make_id?: string;
  family?: string | null;
  model: string;
  full_name?: string | null;
  aliases?: string[];
  vessel_type: VesselType;
  hull_configuration?: HullConfiguration | null;
  hull_material?: string | null;
  first_year?: number | null;
  last_year?: number | null;
  production_status?: ProductionStatus | null;
  units_built?: number | null;
  designer?: string | null;
  ce_category?: string | null;
  country_of_origin?: string | null;

  loa_ft?: number | null;
  loa_mm?: number | null;
  loa_raw?: string | null;
  loa_basis?: string | null;

  hull_length_ft?: number | null;
  hull_length_mm?: number | null;
  lwl_ft?: number | null;
  lwl_mm?: number | null;

  beam_ft?: number | null;
  beam_mm?: number | null;
  beam_raw?: string | null;

  draft_min_ft?: number | null;
  draft_max_ft?: number | null;
  draft_min_mm?: number | null;
  draft_max_mm?: number | null;
  draft_raw?: string | null;
  draft_basis?: string | null;

  air_draft_ft?: number | null;
  air_draft_mm?: number | null;
  freeboard_ft?: number | null;
  headroom_ft?: number | null;
  deadrise_deg?: number | null;

  displacement_kg?: number | null;
  dry_weight_kg?: number | null;
  ballast_kg?: number | null;

  fuel_capacity_l?: number | null;
  water_capacity_l?: number | null;
  holding_tank_l?: number | null;

  propulsion_type?: string | null;
  standard_engine?: string | null;
  max_hp?: number | null;
  cruise_speed_kn?: number | null;
  max_speed_kn?: number | null;
  range_nm?: number | null;

  rig_type?: string | null;
  keel_type?: string | null;
  sail_area_sqm?: number | null;
  i_ft?: number | null;
  j_ft?: number | null;
  p_ft?: number | null;
  e_ft?: number | null;
  ballast_ratio?: number | null;
  sa_disp_ratio?: number | null;
  disp_len_ratio?: number | null;

  cabins?: number | null;
  berths?: number | null;
  heads?: number | null;
  max_passengers?: number | null;
  shore_power?: string | null;

  notes?: string | null;

  variants?: VariantRecord[];
}

export interface BuilderFile {
  schema_version: typeof SCHEMA_VERSION;
  builder: BuilderRecord;
  models: ModelRecord[];
}
