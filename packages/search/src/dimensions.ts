import type { SnapshotDimensionField, SnapshotDimensions } from '@boat-catalog/schema';

/** Measurement groups that move together when a variant overrides one of their columns. */
export const DIMENSION_GROUPS: Readonly<Record<string, readonly SnapshotDimensionField[]>> = {
  loa: ['loa_ft', 'loa_mm', 'loa_raw', 'loa_basis'],
  beam: ['beam_ft', 'beam_mm', 'beam_raw'],
  draft: ['draft_min_ft', 'draft_min_mm', 'draft_max_ft', 'draft_max_mm', 'draft_raw', 'draft_basis'],
  air_draft: ['air_draft_ft', 'air_draft_mm'],
  displacement: ['displacement_kg'],
  ballast: ['ballast_kg'],
  fuel_capacity: ['fuel_capacity_l'],
  water_capacity: ['water_capacity_l'],
  holding_tank: ['holding_tank_l'],
  keel_type: ['keel_type'],
  propulsion_type: ['propulsion_type'],
};

/**
 * Overlay variant overrides on the parent model one measurement group at a time: when a
 * variant sets any column of a group, the whole group comes from the variant so feet,
 * millimetres, raw text and basis always describe the same measurement.
 */
export function overlayDimensions(base: SnapshotDimensions, override: SnapshotDimensions): SnapshotDimensions {
  const result: SnapshotDimensions = { ...base };
  const target = result as Record<string, unknown>;
  const source = override as Record<string, unknown>;
  for (const fields of Object.values(DIMENSION_GROUPS)) {
    if (!fields.some((field) => source[field] !== undefined)) continue;
    for (const field of fields) {
      if (source[field] === undefined) delete target[field];
      else target[field] = source[field];
    }
  }
  return result;
}

/** Columns that carry the measurement itself; `_raw` text and `_basis` notes only describe it. */
function measuredFields(fields: readonly SnapshotDimensionField[]): SnapshotDimensionField[] {
  return fields.filter((field) => !field.endsWith('_raw') && !field.endsWith('_basis'));
}

function present(value: unknown): boolean {
  return value !== null && value !== undefined;
}

/** Millimetre column paired with a feet column (`loa_ft` -> `loa_mm`), when the group has one. */
function metricPair(field: SnapshotDimensionField, fields: readonly SnapshotDimensionField[]): SnapshotDimensionField | null {
  if (!field.endsWith('_ft')) return null;
  const mm = `${field.slice(0, -3)}_mm` as SnapshotDimensionField;
  return fields.includes(mm) ? mm : null;
}

/** Distinct values of one column across a set of dimensions, missing values as `null`. */
function distinct(list: readonly Record<string, unknown>[], field: string, includeMissing: boolean): Set<unknown> {
  const values = new Set<unknown>();
  for (const dims of list) {
    const value = dims[field] ?? null;
    if (value !== null || includeMissing) values.add(value);
  }
  return values;
}

/**
 * Whether every set of dimensions in `list` states the same measurement, judged on all of them
 * at once so the answer never depends on their order. A length is compared in canonical integer
 * millimetres: two different stated millimetre values always disagree, so `37.043 ft / 11290 mm`
 * and `37.04 ft / 11290 mm` agree while `11290 mm` and `11289 mm` do not, whatever other entries
 * say. When any entry lacks millimetres, the feet of every entry must also be equal. Other
 * columns (kilograms, litres, keel and propulsion type) must be equal.
 */
function agree(list: readonly SnapshotDimensions[], fields: readonly SnapshotDimensionField[]): boolean {
  const all = list as readonly Record<string, unknown>[];
  for (const field of fields) {
    const mm = metricPair(field, fields);
    if (mm !== null) {
      if (distinct(all, mm, false).size > 1) return false;
      const metricEverywhere = all.every((dims) => present(dims[mm]));
      if (!metricEverywhere && distinct(all, field, true).size > 1) return false;
      continue;
    }
    // A millimetre column paired with feet is judged with its feet column above.
    if (field.endsWith('_mm') && fields.includes(`${field.slice(0, -3)}_ft` as SnapshotDimensionField)) continue;
    if (field.endsWith('_mm')) {
      if (distinct(all, field, false).size > 1) return false;
      continue;
    }
    if (distinct(all, field, true).size > 1) return false;
  }
  return true;
}

/** Whether two sets of dimensions state the same measurement (see `agree`). */
function sameMeasurement(a: SnapshotDimensions, b: SnapshotDimensions, fields: readonly SnapshotDimensionField[]): boolean {
  return agree([a, b], fields);
}

/** Decimal places a stated number carries. */
function decimals(value: number): number {
  return (String(value).split('.')[1] ?? '').length;
}

/**
 * Feet to show for a length whose millimetres every variant shares: the most precisely stated
 * feet value (then the smallest), so the choice never depends on variant order.
 */
function representativeFeet(values: readonly unknown[]): number | undefined {
  const numbers = values.filter((value): value is number => typeof value === 'number');
  numbers.sort((a, b) => decimals(b) - decimals(a) || a - b);
  return numbers[0];
}

/** Whether two sets of dimensions state the same measured value for one group (see `agree`). */
export function sameGroupMeasurement(a: SnapshotDimensions, b: SnapshotDimensions, group: string): boolean {
  return sameMeasurement(a, b, measuredFields(DIMENSION_GROUPS[group] ?? []));
}

/** True when the variant sets any column of the group. */
export function overridesGroup(variant: SnapshotDimensions, group: string): boolean {
  const source = variant as Record<string, unknown>;
  return (DIMENSION_GROUPS[group] ?? []).some((field) => source[field] !== undefined);
}

/** True when the variant states its own measured value for the group (not only `_raw` text or a `_basis` note). */
export function overridesMeasurement(variant: SnapshotDimensions, group: string): boolean {
  const source = variant as Record<string, unknown>;
  return measuredFields(DIMENSION_GROUPS[group] ?? []).some((field) => present(source[field]));
}

export interface VariantAgnosticDimensions {
  /** Measurements that hold whichever variant is chosen. */
  dims: SnapshotDimensions;
  /** Groups whose measured value differs between variants: left for direct entry. */
  unresolved: string[];
  /** Groups taken from values every variant shares (the parent lacks or differs from them). */
  fromVariants: string[];
}

/**
 * Measurements that apply without a variant choice. Variants are compared on their effective
 * measured values all at once (see `agree`), never on `_raw` text or `_basis` notes, so the
 * result is the same whatever order the variants come in: `37' 1"` and `11.29 m` both resolve
 * to 11,290 mm, and any two different stated millimetre values leave the group unresolved. When
 * every variant agrees, the group resolves; its values come from the parent when the parent
 * states the same measurement. Otherwise each column takes the value every variant shares; a
 * feet column whose millimetres every variant states takes the most precisely stated feet, and
 * text no variant shares is left out.
 */
export function resolveWithoutVariant(base: SnapshotDimensions, variants: readonly SnapshotDimensions[]): VariantAgnosticDimensions {
  const result: Record<string, unknown> = { ...base };
  const unresolved: string[] = [];
  const fromVariants: string[] = [];
  if (variants.length === 0) return { dims: base, unresolved, fromVariants };
  const effective = variants.map((variant) => overlayDimensions(base, variant) as Record<string, unknown>);
  for (const [group, fields] of Object.entries(DIMENSION_GROUPS)) {
    const measured = measuredFields(fields);
    if (!agree(effective, measured)) {
      unresolved.push(group);
      for (const field of fields) delete result[field];
      continue;
    }
    if (agree([base, ...effective], measured)) continue;
    fromVariants.push(group);
    for (const field of fields) {
      const mm = metricPair(field, measured);
      if (mm !== null && effective.every((dims) => present(dims[mm]))) {
        const feet = representativeFeet(effective.map((dims) => dims[field]));
        if (feet === undefined) delete result[field];
        else result[field] = feet;
        continue;
      }
      const value = effective[0]![field];
      if (value !== undefined && effective.every((dims) => dims[field] === value)) result[field] = value;
      else delete result[field];
    }
  }
  return { dims: result as SnapshotDimensions, unresolved, fromVariants };
}

/** Groups whose measured value differs between at least one variant and the parent model. */
export function variantDependentGroups(base: SnapshotDimensions, variants: readonly SnapshotDimensions[]): string[] {
  const groups: string[] = [];
  for (const [group, fields] of Object.entries(DIMENSION_GROUPS)) {
    const measured = measuredFields(fields);
    if (variants.some((variant) => !sameMeasurement(overlayDimensions(base, variant), base, measured))) groups.push(group);
  }
  return groups;
}

/** Source of a field value in a boat form. */
export type FieldSource = 'entered' | 'catalog' | 'empty';

export interface FieldState<T = number | string | null> {
  value: T;
  source: FieldSource;
}

export type FieldStates = Partial<Record<string, FieldState>>;

export const DEFAULT_PREFILL_FIELDS = ['loaFt', 'beamFt', 'draftFt'] as const;

/**
 * Apply a new catalog selection to an intake form. A field marked `entered` (typed by a guest
 * or staff member, or carried from a prior vessel record) is never changed. Every other field
 * takes the suggestion's value (`catalog`) or is cleared (`empty`), so stale autocomplete
 * values never survive a changed selection. Pass `null` to clear a withdrawn selection.
 */
export function applyCatalogDimensions(
  fields: FieldStates | null | undefined,
  suggestion: object | null | undefined,
  options: { fields?: readonly string[] } = {},
): Record<string, FieldState> {
  const names = options.fields ?? DEFAULT_PREFILL_FIELDS;
  const values = (suggestion ?? {}) as Record<string, unknown>;
  const next: Record<string, FieldState> = {};
  for (const name of names) {
    const current = fields?.[name];
    if (current?.source === 'entered') {
      next[name] = { ...current };
      continue;
    }
    const raw = values[name];
    const value = typeof raw === 'number' || typeof raw === 'string' ? raw : null;
    next[name] = { value, source: value === null ? 'empty' : 'catalog' };
  }
  return next;
}
