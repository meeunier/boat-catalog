import { SCHEMA_VERSION, type ModelRecord, type VariantRecord } from './builder.js';
import {
  BUILDER_FIELDS, LENGTH_PAIRS, MODEL_FIELDS, VARIANT_FIELDS, type FieldSpec,
} from './fields.js';
import { MM_PER_FOOT } from './units.js';

export type IssueSeverity = 'error' | 'warning';

export interface ValidationIssue {
  severity: IssueSeverity;
  code: string;
  message: string;
  /** JSON-pointer-like location inside the file, for example `/models/3/beam_ft`. */
  path: string;
  file?: string;
  builder_id?: string;
  model_id?: string;
  variant_id?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function checkValue(spec: FieldSpec, value: unknown, path: string, issues: ValidationIssue[]): void {
  if (value === null) {
    if (!spec.nullable) issues.push({ severity: 'error', code: 'type', message: `must not be null`, path });
    return;
  }
  const fail = (expected: string): void => {
    issues.push({ severity: 'error', code: 'type', message: `expected ${expected}, got ${describe(value)}`, path });
  };
  switch (spec.type) {
    case 'string':
      if (typeof value !== 'string') return fail('string');
      if (spec.enum && !spec.enum.includes(value)) {
        issues.push({ severity: 'error', code: 'enum', message: `"${value}" is not one of ${spec.enum.join(', ')}`, path });
      }
      if (spec.pattern && !spec.pattern.test(value)) {
        issues.push({ severity: 'error', code: 'pattern', message: `"${value}" does not match ${spec.pattern}`, path });
      }
      if (spec.required && value.trim() === '') {
        issues.push({ severity: 'error', code: 'empty', message: 'must not be empty', path });
      }
      return;
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) fail('integer');
      return;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) fail('number');
      return;
    case 'string[]':
      if (!Array.isArray(value)) return fail('array of strings');
      value.forEach((item, index) => {
        if (typeof item !== 'string') {
          issues.push({ severity: 'error', code: 'type', message: `expected string, got ${describe(item)}`, path: `${path}/${index}` });
        }
      });
      return;
    case 'variants':
      if (!Array.isArray(value)) fail('array');
      return;
  }
}

function checkObject(
  fields: Readonly<Record<string, FieldSpec>>,
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  options: { allowDerived?: boolean } = {},
): value is Record<string, unknown> {
  if (!isRecord(value)) {
    issues.push({ severity: 'error', code: 'type', message: `expected object, got ${describe(value)}`, path });
    return false;
  }
  for (const [key, spec] of Object.entries(fields)) {
    if (spec.required && !(key in value)) {
      issues.push({ severity: 'error', code: 'required', message: `missing required property "${key}"`, path });
    }
  }
  for (const [key, item] of Object.entries(value)) {
    const spec = fields[key];
    if (!spec || (spec.derived && !options.allowDerived)) {
      issues.push({ severity: 'warning', code: 'unknown_property', message: `property "${key}" is not in schema 2.0`, path: `${path}/${key}` });
      continue;
    }
    checkValue(spec, item, `${path}/${key}`, issues);
  }
  return true;
}

/**
 * Structural validation of one builder file against schema 2.0. Unknown properties are
 * warnings (the schema does not forbid them, but they usually indicate a typo).
 */
export function validateBuilderFile(file: unknown, options: { allowDerived?: boolean } = {}): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!isRecord(file)) {
    return [{ severity: 'error', code: 'type', message: `expected object, got ${describe(file)}`, path: '' }];
  }
  if (file.schema_version !== SCHEMA_VERSION) {
    issues.push({ severity: 'error', code: 'schema_version', message: `schema_version must be "${SCHEMA_VERSION}"`, path: '/schema_version' });
  }
  for (const key of Object.keys(file)) {
    if (!['schema_version', 'builder', 'models'].includes(key)) {
      issues.push({ severity: 'warning', code: 'unknown_property', message: `property "${key}" is not in schema 2.0`, path: `/${key}` });
    }
  }
  const builderId = isRecord(file.builder) && typeof file.builder.id === 'string' ? file.builder.id : undefined;
  if (!('builder' in file)) issues.push({ severity: 'error', code: 'required', message: 'missing required property "builder"', path: '' });
  else checkObject(BUILDER_FIELDS, file.builder, '/builder', issues);

  if (!('models' in file)) {
    issues.push({ severity: 'error', code: 'required', message: 'missing required property "models"', path: '' });
  } else if (!Array.isArray(file.models)) {
    issues.push({ severity: 'error', code: 'type', message: 'expected array', path: '/models' });
  } else {
    file.models.forEach((model, index) => {
      const path = `/models/${index}`;
      const start = issues.length;
      if (!checkObject(MODEL_FIELDS, model, path, issues, options)) return;
      const modelId = typeof model.id === 'string' ? model.id : undefined;
      if (Array.isArray(model.variants)) {
        const seen = new Set<string>();
        model.variants.forEach((variant, vIndex) => {
          const vPath = `${path}/variants/${vIndex}`;
          if (checkObject(VARIANT_FIELDS, variant, vPath, issues) && typeof variant.id === 'string') {
            if (seen.has(variant.id)) {
              issues.push({ severity: 'error', code: 'duplicate_variant_id', message: `duplicate variant id "${variant.id}"`, path: vPath, variant_id: variant.id });
            }
            seen.add(variant.id);
          }
        });
      }
      for (let k = start; k < issues.length; k++) {
        const issue = issues[k]!;
        if (modelId !== undefined && issue.model_id === undefined) issue.model_id = modelId;
      }
    });
  }
  if (builderId !== undefined) for (const issue of issues) issue.builder_id ??= builderId;
  return issues;
}

type Measured = Partial<Record<string, unknown>>;

function num(record: Measured, key: string): number | null {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Feet value for a length pair, falling back to the millimetre column. */
function feetOf(record: Measured, ft: string, mm: string): number | null {
  const feet = num(record, ft);
  if (feet !== null) return feet;
  const millimetres = num(record, mm);
  return millimetres === null ? null : millimetres / MM_PER_FOOT;
}

const DEEP_KEEL = /\b(fin|bulb|deep|performance|racing|t[- ]?keel|l[- ]?keel|canting)\b/i;
const SAIL_TYPES = new Set(['sail', 'catamaran_sail', 'trimaran', 'motor_sailer']);

/** A sailboat with a fin, bulb or other deep keel, whose draft may reach beam x 1.1. */
export function isDeepKeelSail(record: { vessel_type?: unknown; keel_type?: unknown }): boolean {
  const keel = typeof record.keel_type === 'string' ? record.keel_type : '';
  return SAIL_TYPES.has(String(record.vessel_type)) && DEEP_KEEL.test(keel);
}

/**
 * True when a draft is physically implausible for the beam: draft >= beam, except deep-keel
 * sailboats, which may reach beam x 1.1 (narrow racing hulls).
 */
export function draftExceedsBeam(draftFt: number, beamFt: number, record: { vessel_type?: unknown; keel_type?: unknown }): boolean {
  if (!(beamFt > 0) || draftFt < beamFt) return false;
  return !isDeepKeelSail(record) || draftFt > beamFt * 1.1;
}

export interface PlausibilityOptions {
  /** Maximum supported LOA in feet. Default 120. */
  maxLoaFt?: number;
  /** Latest plausible production year. Default: current UTC year + 2. */
  maxYear?: number;
}

/**
 * Physical sanity checks for one model, or one variant merged over its parent model.
 *
 * Errors: LOA outside (0, maxLoaFt]; non-positive beam or draft; beam >= LOA;
 * draft_min > draft_max; draft >= beam, except fin, bulb or other deep keels on sailboats,
 * which may reach beam * 1.1 (narrow racing hulls); a feet/millimetre pair that disagrees by
 * more than 2% (differences up to 3 mm are treated as rounding); first_year > last_year.
 * Warnings: feet/millimetre disagreement between 0.5% and 2%; LWL or hull length above LOA;
 * production years outside 1850..maxYear.
 */
export function checkPlausibility(
  record: ModelRecord | (VariantRecord & Pick<ModelRecord, 'vessel_type'>),
  options: PlausibilityOptions = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const r = record as unknown as Measured;
  const maxLoaFt = options.maxLoaFt ?? 120;
  const maxYear = options.maxYear ?? new Date().getUTCFullYear() + 2;
  const add = (severity: IssueSeverity, code: string, message: string, field: string): void => {
    issues.push({ severity, code, message, path: `/${field}` });
  };

  for (const pair of LENGTH_PAIRS) {
    const ft = num(r, pair.ft);
    const mm = num(r, pair.mm);
    for (const [field, value] of [[pair.ft, ft], [pair.mm, mm]] as const) {
      if (value !== null && value < 0) add('error', 'negative_length', `${field} must not be negative`, field);
    }
    if (ft !== null && mm !== null && ft > 0 && mm > 0) {
      const expected = ft * MM_PER_FOOT;
      const diff = Math.abs(expected - mm) / Math.max(expected, mm);
      // Feet are usually published to two decimals (±1.5 mm), so differences up to 3 mm are rounding.
      if (Math.abs(expected - mm) <= 3) continue;
      if (diff > 0.02) {
        add('error', 'unit_mismatch', `${pair.ft}=${ft} (${Math.round(expected)} mm) disagrees with ${pair.mm}=${mm} by ${(diff * 100).toFixed(1)}%`, pair.mm);
      } else if (diff > 0.005) {
        add('warning', 'unit_mismatch', `${pair.ft}=${ft} (${Math.round(expected)} mm) differs from ${pair.mm}=${mm} by ${(diff * 100).toFixed(1)}%`, pair.mm);
      }
    }
  }

  const loa = feetOf(r, 'loa_ft', 'loa_mm');
  const beam = feetOf(r, 'beam_ft', 'beam_mm');
  const draftMin = feetOf(r, 'draft_min_ft', 'draft_min_mm');
  const draftMax = feetOf(r, 'draft_max_ft', 'draft_max_mm');
  const draft = draftMax ?? draftMin;

  if (loa !== null && (loa <= 0 || loa > maxLoaFt)) {
    add('error', 'loa_out_of_range', `LOA ${loa.toFixed(2)} ft is outside (0, ${maxLoaFt}] ft`, 'loa_ft');
  }
  if (beam !== null && beam <= 0) add('error', 'beam_out_of_range', 'beam must be positive', 'beam_ft');
  if (draftMax !== null && draftMax <= 0) add('error', 'draft_out_of_range', 'maximum draft must be positive', 'draft_max_ft');
  if (loa !== null && beam !== null && loa > 0 && beam >= loa) {
    add('error', 'beam_exceeds_loa', `beam ${beam.toFixed(2)} ft is not less than LOA ${loa.toFixed(2)} ft`, 'beam_ft');
  }
  if (draftMin !== null && draftMax !== null && draftMin > draftMax) {
    add('error', 'draft_range_inverted', `draft_min ${draftMin.toFixed(2)} ft exceeds draft_max ${draftMax.toFixed(2)} ft`, 'draft_min_ft');
  }
  if (draft !== null && beam !== null && draftExceedsBeam(draft, beam, r)) {
    const deepKeelSail = isDeepKeelSail(r);
    {
      add(
        'error',
        'draft_exceeds_beam',
        deepKeelSail
          ? `draft ${draft.toFixed(2)} ft exceeds beam ${beam.toFixed(2)} ft x 1.1 for a deep-keel sailboat`
          : `draft ${draft.toFixed(2)} ft is not less than beam ${beam.toFixed(2)} ft`,
        'draft_max_ft',
      );
    }
  }
  for (const [field, mmField] of [['lwl_ft', 'lwl_mm'], ['hull_length_ft', 'hull_length_mm']] as const) {
    const value = feetOf(r, field, mmField);
    if (value !== null && loa !== null && loa > 0 && value > loa * 1.02) {
      add('warning', `${field.replace('_ft', '')}_exceeds_loa`, `${field} ${value.toFixed(2)} ft exceeds LOA ${loa.toFixed(2)} ft`, field);
    }
  }
  const first = num(r, 'first_year');
  const last = num(r, 'last_year');
  if (first !== null && last !== null && first > last) {
    add('error', 'year_range_inverted', `first_year ${first} is after last_year ${last}`, 'first_year');
  }
  for (const [field, value] of [['first_year', first], ['last_year', last]] as const) {
    if (value !== null && (value < 1850 || value > maxYear)) {
      add('warning', 'year_out_of_range', `${field} ${value} is outside 1850..${maxYear}`, field);
    }
  }
  return issues;
}

/**
 * Measurement groups a variant overrides as a unit. When a variant sets any column of a group,
 * the parent's other columns in that group are not inherited: a variant that publishes only
 * `draft_max_ft` describes its own fixed draft, not the parent's range.
 */
export const VARIANT_MEASUREMENT_GROUPS: readonly (readonly string[])[] = [
  ['loa_ft', 'loa_mm', 'loa_raw', 'loa_basis'],
  ['beam_ft', 'beam_mm', 'beam_raw'],
  ['draft_min_ft', 'draft_min_mm', 'draft_max_ft', 'draft_max_mm', 'draft_raw', 'draft_basis'],
  ['air_draft_ft', 'air_draft_mm'],
];

/** Overlay a variant's non-null override values on its parent model, one measurement group at a time. */
export function mergeVariantOverModel(model: ModelRecord, variant: VariantRecord): ModelRecord {
  const merged: Record<string, unknown> = { ...model };
  const v = variant as unknown as Measured;
  const present = (key: string): boolean => v[key] !== null && v[key] !== undefined;
  for (const group of VARIANT_MEASUREMENT_GROUPS) {
    if (group.some(present)) for (const key of group) delete merged[key];
  }
  for (const [key, value] of Object.entries(variant)) {
    if (key === 'id' || key === 'name' || key === 'variant_type' || key === 'notes') continue;
    if (value !== null && value !== undefined) merged[key] = value;
  }
  return merged as unknown as ModelRecord;
}
