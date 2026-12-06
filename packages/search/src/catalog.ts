import type {
  CatalogSnapshotV1, IdRedirect, RedirectEntity, SnapshotDimensions, SnapshotMake, SnapshotModel,
  SnapshotVariant, VesselType,
} from '@boat-catalog/schema';
import { DIMENSION_GROUPS, overlayDimensions, overridesGroup, overridesMeasurement, resolveWithoutVariant, sameGroupMeasurement } from './dimensions.js';
import {
  bestFuzzyLabel, buildVocab, charMask, isFuzzableToken, mergeSplitAlphaTokens, resolveVocabToken,
  type FuzzyCandidate, type FuzzyVocab,
} from './fuzzy.js';
import { exactTrimFlags } from './groups.js';
import { decodeHin, type HinDecodeResult, type HinMakeMatch } from './hin.js';
import { MAKE_NICKNAMES, queryGroups, readQuery, type QueryReading } from './listing.js';
import { bestMatch, haystackOf, mayMatch, MatchTier, prepare, prepareTokens, scoreQuery, type PreparedQuery, type PreparedText } from './match.js';
import { compactKey, naturalCompare, slugify } from './normalize.js';
import { makeWeight, modelProminence, prominenceBonus } from './prominence.js';

export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 100;

export interface MakeSuggestion {
  id: string;
  name: string;
  country: string | null;
  modelCount: number;
  score: number;
  matchedLabel: string | null;
}

export interface FamilySuggestion {
  makeId: string;
  family: string;
  /** Slug used for the `family` filter of `searchModels`. */
  key: string;
  modelCount: number;
  firstYear: number | null;
  lastYear: number | null;
  score: number;
}

export type VariantSearchMode = 'none' | 'inline';
export const SEARCH_MODES = ['models', 'grouped', 'variants'] as const;
export type SearchMode = (typeof SEARCH_MODES)[number];

export interface SearchPresentationOptions {
  /**
   * High-level result granularity:
   * - `'models'`: one row per model (default)
   * - `'grouped'`: collapse floorplan/series groups (`simplify: true`, `variants: 'none'`)
   * - `'variants'`: list published configurations alongside base models (`variants: 'inline'`)
   */
  mode?: SearchMode;
  /** Collapse matching models of one floorplan/series group into one suggestion (default false). */
  simplify?: boolean;
  /** List configurations as separate results (default `'none'`). */
  variants?: VariantSearchMode;
}

/** Resolve `mode`, `simplify` and `variants` into the effective flags, rejecting invalid or conflicting combinations. */
export function resolveSearchOptions(options: SearchPresentationOptions = {}): { simplify: boolean; variants: VariantSearchMode } {
  const { mode, simplify, variants } = options;
  if (mode !== undefined && !(SEARCH_MODES as readonly string[]).includes(mode)) {
    throw new TypeError(`Unsupported search mode "${String(mode)}"; expected ${SEARCH_MODES.join(', ')}`);
  }
  if (variants !== undefined && variants !== 'none' && variants !== 'inline') {
    throw new TypeError(`Unsupported variants option "${String(variants)}"; expected none or inline`);
  }
  if (mode !== undefined) {
    const expectedSimplify = mode === 'grouped';
    const expectedVariants: VariantSearchMode = mode === 'variants' ? 'inline' : 'none';
    if (simplify !== undefined && simplify !== expectedSimplify) {
      throw new TypeError(`mode "${mode}" conflicts with simplify=${String(simplify)}`);
    }
    if (variants !== undefined && variants !== expectedVariants) {
      throw new TypeError(`mode "${mode}" conflicts with variants="${variants}"`);
    }
    return { simplify: expectedSimplify, variants: expectedVariants };
  }
  return { simplify: simplify ?? false, variants: variants ?? 'none' };
}

export interface ModelSuggestion {
  /** Parent model ID, including when this row describes a variant. */
  id: string;
  /** The variant selection, present only on inline variant rows. */
  variantId?: string;
  /** The published configuration name, present only on inline variant rows. */
  variantName?: string;
  makeId: string;
  makeName: string;
  family: string | null;
  /** The model designation as published, for example `Sundancer 320` or `R-31 CB`. */
  name: string;
  fullName: string | null;
  /**
   * Full plain-text label for display, `<input>` values and screen readers.
   * Always equals `primaryLabel` when `secondaryLabel` is `null`, or `primaryLabel + ' ' + secondaryLabel`.
   */
  displayName: string;
  /** Primary (bold) entity label, always non-empty and free of doubled leading builder names. */
  primaryLabel: string;
  /**
   * Optional secondary (regular/muted) configuration qualifier on inline variant rows.
   * `null` on base rows, grouped rows, and non-splittable variants (for example `Targa 35+`).
   */
  secondaryLabel: string | null;
  vesselType: VesselType;
  firstYear: number | null;
  lastYear: number | null;
  loaFt: number | null;
  beamFt: number | null;
  /** Maximum draft (or the only published draft), the conservative figure for slip fit. */
  draftFt: number | null;
  /** Number of published configurations on the parent model. */
  variantCount: number;
  score: number;
  matchedLabel: string | null;
  /**
   * `simplify` only: how many matching models of one floorplan/series group this suggestion
   * stands for (itself included). Present only when it stands for more than one.
   */
  groupedCount?: number;
  /** `simplify` only: the group's label (`Bennington 22 L Line`), with `groupedCount`. */
  groupLabel?: string | null;
  /** `simplify` only: the grouped models in rank order (the suggestion itself first), with `groupedCount`. */
  groupMembers?: { id: string; name: string }[];
}

/** Options of `searchModels`. */
export interface SearchModelsOptions extends SearchPresentationOptions {
  family?: string | null;
  limit?: number;
}

export interface VariantSummary {
  id: string;
  name: string;
  variantType: string | null;
  firstYear: number | null;
  lastYear: number | null;
}

export type ResolveStatus = 'current' | 'redirected' | 'tombstoned' | 'unknown';

export interface ResolvedId {
  entity: RedirectEntity;
  requestedId: string;
  /** Current ID, or null when the record was withdrawn or never existed. */
  id: string | null;
  status: ResolveStatus;
  /** IDs visited, starting with `requestedId`. */
  chain: string[];
  reason: string | null;
}

export interface DimensionSelection {
  makeId?: string | null;
  modelId: string;
  variantId?: string | null | undefined;
}

export interface ResolvedDimensions {
  makeId: string;
  modelId: string;
  variantId: string | null;
  /** The model ID that was asked for when it was redirected to `modelId`. */
  redirectedFrom: string | null;
  catalogVersion: string;
  loaFt: number | null;
  loaMm: number | null;
  loaRaw: string | null;
  loaBasis: string | null;
  beamFt: number | null;
  beamMm: number | null;
  beamRaw: string | null;
  /** Maximum draft, or the only published draft. The conservative figure for slip fit. */
  draftFt: number | null;
  draftMm: number | null;
  draftMinFt: number | null;
  draftMinMm: number | null;
  draftMaxFt: number | null;
  draftMaxMm: number | null;
  draftRaw: string | null;
  draftBasis: string | null;
  airDraftFt: number | null;
  airDraftMm: number | null;
  displacementKg: number | null;
  ballastKg: number | null;
  fuelCapacityL: number | null;
  waterCapacityL: number | null;
  holdingTankL: number | null;
  keelType: string | null;
  propulsionType: string | null;
  /** True when the model has variants and none was chosen. */
  variantRequired: boolean;
  /**
   * Measurement groups (`loa`, `beam`, `draft`, ...) left empty because they depend on a
   * variant that was not chosen. Leave those fields for direct entry.
   */
  unresolvedFields: string[];
  /**
   * Measurement groups (`loa`, `beam`, `draft`) marked as reference only.
   * Their fields above are null so they never prefill; the catalog values stay
   * available as reference in `heldValues` and in the model details.
   */
  heldFields: string[];
  /** Reference values of the held groups, keyed like the fields above (`beamFt`, `beamRaw`...). */
  heldValues: Partial<Record<string, number | string>>;
}

export interface SearchAllOptions extends SearchPresentationOptions {
  makeId?: string | null;
  vesselType?: VesselType | readonly VesselType[] | null;
  minLoaFt?: number | null;
  maxLoaFt?: number | null;
  limit?: number;
}

export interface VesselCatalog {
  readonly version: string;
  readonly generatedAt: string;
  readonly counts: { makes: number; models: number; variants: number; redirects: number };
  searchMakes(query?: string, options?: { limit?: number }): MakeSuggestion[];
  searchFamilies(makeId: string, query?: string, options?: { limit?: number }): FamilySuggestion[];
  searchModels(makeId: string, query?: string, options?: SearchModelsOptions): ModelSuggestion[];
  searchAll(query: string, options?: SearchAllOptions): ModelSuggestion[];
  listVariants(modelId: string): VariantSummary[];
  resolveId(id: string, entity?: RedirectEntity): ResolvedId;
  resolveDimensions(selection: DimensionSelection): ResolvedDimensions | null;
  decodeHin(hin: string, options?: { currentYear?: number }): HinDecodeResult;
  getMake(makeId: string): SnapshotMake | null;
  getModel(modelId: string): SnapshotModel | null;
  /** A model as a suggestion (score 0), following redirects. */
  describeModel(modelId: string): ModelSuggestion | null;
  makesForMic(mic: string): HinMakeMatch[];
}

interface MakeEntry {
  make: SnapshotMake;
  /** Name, aliases and builder nicknames. */
  labels: PreparedText[];
  /** `labels` plus nicknames that only apply next to a model number (`Cat 30`). */
  contextLabels: PreparedText[];
  /** Precomputed 26-bit character masks parallel to `labels` and `contextLabels`. */
  labelMasks: number[];
  contextLabelMasks: number[];
  /** Longest token count across `contextLabels`, to skip impossible make splits early. */
  maxLabelTokens: number;
  /** First characters of every label, a cheap prefilter for make splits. */
  initials: Set<string>;
  /** Unique 3+ letter alphabetic tokens across this make's labels and models (for fuzzy fallback). */
  vocab: FuzzyVocab;
  weight: number;
  models: ModelEntry[];
}

interface ModelEntry {
  model: SnapshotModel;
  variant?: SnapshotVariant;
  make: SnapshotMake;
  labels: PreparedText[];
  haystack: string;
  /** Labels without the full names that start with the make; the make split covers those. */
  globalLabels: PreparedText[];
  globalHaystack: string;
  /** Ranking bonus from prominence. */
  bonus: number;
  familyKey: string | null;
  displayName: string;
  primaryLabel: string;
  secondaryLabel: string | null;
  loaValues: number[];
}

interface SearchIndex {
  models: readonly ModelEntry[];
  makes: ReadonlyMap<string, MakeEntry>;
  vocab: FuzzyVocab;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

function uniqueLabels(values: readonly (string | null | undefined)[]): PreparedText[] {
  const seen = new Set<string>();
  const labels: PreparedText[] = [];
  for (const value of values) {
    if (!value) continue;
    const label = prepare(value);
    if (!label.compact || seen.has(label.compact)) continue;
    seen.add(label.compact);
    labels.push(label);
  }
  return labels;
}

function startsWithWords(text: string, prefix: string): boolean {
  const a = prepare(text).tokens;
  const b = prepare(prefix).tokens;
  return b.length > 0 && b.every((token, index) => a[index] === token);
}

/**
 * Model labels. `all` serves make-scoped search; `global` leaves out labels that start with the
 * make (`Sea Ray 310`, full names) because global search reads the make separately and scores
 * the rest (`310`), which is added as a label of its own.
 */
function modelLabels(model: SnapshotModel, make: SnapshotMake): { all: PreparedText[]; global: PreparedText[] } {
  const values: (string | undefined)[] = [model.model];
  if (model.family && !startsWithWords(model.model, model.family)) values.push(`${model.family} ${model.model}`);
  const makePrefixed = new Set<string>();
  for (const value of [...(model.aliases ?? []), model.full_name]) {
    if (!value) continue;
    values.push(value);
    for (const makeLabel of [make.name, ...(make.aliases ?? [])]) {
      if (startsWithWords(value, makeLabel)) {
        const rest = prepare(value).tokens.slice(prepare(makeLabel).tokens.length).join(' ');
        if (rest) {
          makePrefixed.add(prepare(value).compact);
          values.push(rest);
        }
      }
    }
  }
  const all = uniqueLabels(values);
  const global = makePrefixed.size === 0 ? all : all.filter((label) => !makePrefixed.has(label.compact));
  return { all, global: global.length > 0 ? global : all };
}

const VARIANT_UNITS = new Set(['hp', 'kw', 'ft', 'in', 'm', 'cm', 'mm', 'lb', 'lbs', 'kg', 'gal', 'l']);
/** Pontoon tube-package codes (`23-2.75 (2018)`, `27UD-3.0+ (2018)`, `25x925S-Twin-3.0+ (2025)`) are qualifiers, not model rewrites. */
const TUBE_PACKAGE_CODE = /^\d+[a-z]*(?:x\d+[a-z]*)?(?:-[a-z]+)*[- ]\d+\.\d+\+?(?![a-z])/i;
const MODEL_YEAR_TOKEN = /^(?:19|20)\d{2}$/;

function collapseDoubledMake(text: string, makeName: string): string {
  const make = makeName.trim();
  let out = text.trim();
  if (!make) return out;
  const doubled = `${make} ${make}`.toLowerCase();
  while (out.toLowerCase().startsWith(`${doubled} `) || out.toLowerCase() === doubled) {
    out = out.slice(make.length + 1).trimStart();
  }
  return out;
}

function cleanSecondary(text: string): string | null {
  const cleaned = text.replace(/^[,;:\s\u2014\u2013-]+/, '').trim();
  return cleaned.length > 0 ? cleaned : null;
}

function composeDisplayName(primaryLabel: string, secondaryLabel: string | null): string {
  return secondaryLabel ? `${primaryLabel} ${secondaryLabel}` : primaryLabel;
}

function withMakeIfMissing(text: string, makeName: string): string {
  const trimmed = text.trim();
  const raw = startsWithWords(trimmed, makeName) ? trimmed : `${makeName} ${trimmed}`.trim();
  return collapseDoubledMake(raw, makeName);
}

/**
 * Strip a leading token prefix from `text` while preserving original casing/punctuation.
 * Marks `attached: true` when the prefix is glued to the next token (`Targa 35+`, `T250S`,
 * `34-III`) so callers keep attached designations unsplit.
 */
function stripLeadingTokenPrefix(
  text: string,
  prefix: string,
): { attached: boolean; head: string; tail: string } | null {
  const pTokens = prepare(prefix).tokens;
  const tTokens = prepare(text).tokens;
  if (pTokens.length === 0 || tTokens.length < pTokens.length) return null;
  if (!pTokens.every((token, index) => tTokens[index] === token)) return null;
  let end = -1;
  for (let i = 1; i <= text.length; i++) {
    const sub = prepare(text.slice(0, i)).tokens;
    if (sub.length === pTokens.length && pTokens.every((token, index) => sub[index] === token)) {
      end = i;
      break;
    }
  }
  if (end === -1) return null;
  while (end < text.length && /[\u0300-\u036f]/.test(text.charAt(end))) end++;
  const remainder = text.slice(end);
  if (remainder.length > 0 && (!/^[\s,;:\u2014\u2013-]/.test(remainder) || /^-[A-Za-z0-9]/.test(remainder))) {
    return { attached: true, head: text.slice(0, end), tail: remainder };
  }
  return {
    attached: false,
    head: text.slice(0, end).trim(),
    tail: remainder.replace(/^[,;:\s\u2014\u2013-]+/, '').trim(),
  };
}

function stripRepeatedModelPrefix(tail: string, modelName: string): string | null {
  let current = tail;
  for (let pass = 0; pass < 2; pass++) {
    const stripped = stripLeadingTokenPrefix(current, modelName);
    if (stripped && !stripped.attached && stripped.tail) current = stripped.tail;
    else break;
  }
  return cleanSecondary(current);
}

interface ResolvedVariantLabels {
  primaryLabel: string;
  secondaryLabel: string | null;
  displayName: string;
  /** True when the variant replaces/rewrites the parent model designation rather than appending to it. */
  isRewrite: boolean;
  /** True when `variant.name` began with the model designation (non-unit). */
  startsWithModel: boolean;
}

function resolveVariantLabels(parent: ModelEntry, variant: SnapshotVariant): ResolvedVariantLabels {
  const { model, make } = parent;
  const name = variant.name.trim();

  // Explicit build-time overrides from the catalog snapshot take precedence over heuristics.
  const overridePrimary = variant.display_primary?.trim();
  const overrideSecondary = variant.display_secondary?.trim();
  if (overridePrimary) {
    const primaryLabel = collapseDoubledMake(overridePrimary, make.name);
    const secondaryLabel = overrideSecondary ? cleanSecondary(overrideSecondary) : null;
    return {
      primaryLabel,
      secondaryLabel,
      displayName: composeDisplayName(primaryLabel, secondaryLabel),
      isRewrite: true,
      startsWithModel: false,
    };
  }
  if (overrideSecondary) {
    const secondaryLabel = cleanSecondary(overrideSecondary);
    return {
      primaryLabel: parent.primaryLabel,
      secondaryLabel,
      displayName: composeDisplayName(parent.primaryLabel, secondaryLabel),
      isRewrite: false,
      startsWithModel: false,
    };
  }

  const nameTokens = prepare(name).tokens;
  const modelTokens = prepare(model.model).tokens;
  const makeModel = withMakeIfMissing(model.model, make.name);

  // A configuration such as "30 hp" does not begin with the model designation "30".
  const isNumericUnit = modelTokens.length === 1 && /^\d/.test(modelTokens[0]!) && nameTokens[0] === modelTokens[0]
    && VARIANT_UNITS.has(nameTokens[1] ?? '');

  // 1. Variant starts with the parent's full display name or `<make/alias> <model>`.
  for (const prefix of [parent.primaryLabel, makeModel, ...(make.aliases ?? []).map((alias) => `${alias} ${model.model}`)]) {
    const stripped = stripLeadingTokenPrefix(name, prefix);
    if (!stripped) continue;
    if (stripped.attached || !stripped.tail) {
      const primaryLabel = collapseDoubledMake(name, make.name);
      return { primaryLabel, secondaryLabel: null, displayName: primaryLabel, isRewrite: true, startsWithModel: false };
    }
    const primaryLabel = collapseDoubledMake(stripped.head, make.name);
    const secondaryLabel = stripRepeatedModelPrefix(stripped.tail, model.model);
    return {
      primaryLabel,
      secondaryLabel,
      displayName: composeDisplayName(primaryLabel, secondaryLabel),
      isRewrite: false,
      startsWithModel: false,
    };
  }

  // 2. Variant starts with the model designation (`22 Spyder`, `36, fin keel`, `35+`).
  if (!isNumericUnit) {
    const stripped = stripLeadingTokenPrefix(name, model.model);
    if (stripped) {
      if (stripped.attached || !stripped.tail) {
        const primaryLabel = withMakeIfMissing(name, make.name);
        return { primaryLabel, secondaryLabel: null, displayName: primaryLabel, isRewrite: true, startsWithModel: true };
      }
      const primaryLabel = withMakeIfMissing(stripped.head, make.name);
      const secondaryLabel = stripRepeatedModelPrefix(stripped.tail, model.model);
      return {
        primaryLabel,
        secondaryLabel,
        displayName: composeDisplayName(primaryLabel, secondaryLabel),
        isRewrite: false,
        startsWithModel: true,
      };
    }
  }

  // 3. Genuine model-number / designation rewrites (`282 Express Fisherman - single Jackshaft`,
  //    `AX/E 22 (electric)`, `Top Fish TF-168`, `AV28S — ...`), guarded against tube-package codes
  //    and leading measurement-unit qualifiers (`57 ft length`, `30 hp outboard`).
  if (!isNumericUnit && !TUBE_PACKAGE_CODE.test(name)) {
    const beforeParen = name.replace(/\s*\([^)]*\)\s*$/, '').trim();
    const bpTokens = prepare(beforeParen).tokens;
    const isLeadingUnit = /^\d/.test(bpTokens[0] ?? '') && VARIANT_UNITS.has(bpTokens[1] ?? '');
    const modelNum = modelTokens.find((token) => /^\d/.test(token) && !MODEL_YEAR_TOKEN.test(token));
    const variantFirstNum = bpTokens.find((token) => /^\d/.test(token) && !MODEL_YEAR_TOKEN.test(token));
    const sharesTailWords = modelTokens.length >= 2 && modelTokens.slice(1).every((token) => bpTokens.includes(token));
    const compactModel = compactKey(model.model);
    const isLeadingYear = MODEL_YEAR_TOKEN.test(bpTokens[0] ?? '');
    const isRewrite = !isLeadingUnit && !isLeadingYear && (
      (modelNum !== undefined && variantFirstNum !== undefined && modelNum !== variantFirstNum && sharesTailWords)
      || (compactModel.length >= 3 && compactKey(beforeParen).startsWith(compactModel) && !startsWithWords(beforeParen, model.model))
      || (modelNum !== undefined && beforeParen.includes(`/${modelNum}`))
      || (modelTokens.length >= 2 && bpTokens[0] === modelTokens[0] && modelNum !== undefined && bpTokens.includes(modelNum))
      || (modelNum !== undefined && bpTokens.indexOf(modelNum) > 0 && beforeParen.includes('/'))
    );

    if (isRewrite) {
      const sepMatch = /^(.+?)\s+[\u2014\u2013-]\s+(.+)$/.exec(name);
      if (sepMatch) {
        const primaryLabel = withMakeIfMissing(sepMatch[1]!, make.name);
        const secondaryLabel = cleanSecondary(sepMatch[2]!);
        return {
          primaryLabel,
          secondaryLabel,
          displayName: composeDisplayName(primaryLabel, secondaryLabel),
          isRewrite: true,
          startsWithModel: false,
        };
      }
      const primaryLabel = withMakeIfMissing(name, make.name);
      return { primaryLabel, secondaryLabel: null, displayName: primaryLabel, isRewrite: true, startsWithModel: false };
    }
  }

  // 4. Standard qualifier suffix (`Deep draft`, `Shoal draft`, `30 hp outboard`, `23-2.75 (2018)`).
  const secondaryLabel = cleanSecondary(name);
  return {
    primaryLabel: parent.primaryLabel,
    secondaryLabel,
    displayName: composeDisplayName(parent.primaryLabel, secondaryLabel),
    isRewrite: false,
    startsWithModel: false,
  };
}

function variantEntry(parent: ModelEntry, variant: SnapshotVariant): ModelEntry {
  const { model, make } = parent;
  const name = variant.name.trim();
  const resolved = resolveVariantLabels(parent, variant);
  const tail = resolved.secondaryLabel ?? name;
  const withoutMake = stripLeadingTokenPrefix(resolved.displayName, make.name);
  const modelLabel = resolved.isRewrite
    ? (withoutMake && !withoutMake.attached && withoutMake.tail ? withoutMake.tail : resolved.displayName)
    : resolved.startsWithModel
      ? name
      : `${model.model} ${tail}`.trimEnd();
  const extraAliases = resolved.isRewrite
    ? (resolved.startsWithModel ? [name] : [`${model.model} ${tail}`.trimEnd(), name])
    : (variant.display_primary || variant.display_secondary ? [`${model.model} ${name}`.trimEnd(), name] : []);
  const { all: labels, global: globalLabels } = modelLabels({
    ...model,
    model: modelLabel,
    full_name: resolved.displayName,
    aliases: [
      ...(model.aliases ?? []).map((alias) => `${alias} ${tail}`.trimEnd()),
      ...extraAliases,
    ],
  }, make);
  const loa = overridesGroup(variant.dims, 'loa') ? variant.dims.loa_ft : model.dims.loa_ft;
  return {
    ...parent,
    variant,
    displayName: resolved.displayName,
    primaryLabel: resolved.primaryLabel,
    secondaryLabel: resolved.secondaryLabel,
    labels,
    haystack: haystackOf(labels),
    globalLabels,
    globalHaystack: globalLabels === labels ? '' : haystackOf(globalLabels),
    loaValues: typeof loa === 'number' ? [loa] : [],
  };
}

function makeLabelsOf(make: SnapshotMake): { labels: PreparedText[]; contextLabels: PreparedText[] } {
  const nicknames = MAKE_NICKNAMES[compactKey(make.name)];
  const labels = uniqueLabels([make.name, ...(make.aliases ?? []), ...(nicknames?.aliases ?? [])]);
  const contextLabels = nicknames?.context ? uniqueLabels([...labels.map((label) => label.text), ...nicknames.context]) : labels;
  return { labels, contextLabels };
}

/** Year fit for a query that names a model year: covered ranges rise, excluded ones sink. */
function yearFit({ model, variant }: ModelEntry, year: number | null): number {
  if (year === null) return 0;
  const first = variant?.first_year ?? model.first_year;
  const last = variant?.last_year ?? model.last_year;
  if (typeof first !== 'number') return 0;
  if (year < first - 1) return -8;
  if (typeof last === 'number') return year <= last + 1 ? 12 : -8;
  return 6;
}

/** LOA fit for a query that gives a length (`40ft`, `34'`). */
function lengthFit(entry: ModelEntry, lengths: ReadonlySet<string>): number {
  if (lengths.size === 0) return 0;
  for (const raw of lengths) {
    const target = Number(raw);
    if (!(target > 0)) continue;
    const tolerance = Math.max(1.5, target * 0.06);
    if (entry.loaValues.some((loa) => Math.abs(loa - target) <= tolerance)) return 5;
  }
  return 0;
}

function hasDigit(tokens: readonly string[]): boolean {
  return tokens.some((token) => /\d/.test(token));
}

/** True when `relaxed: true` can change matching (any non-trailing numeric token, including length-marked numbers). */
function needsRelaxed(reading: QueryReading): boolean {
  const last = reading.tokens.length - 1;
  for (let i = 0; i < last; i++) {
    if (/^\d/.test(reading.tokens[i]!)) return true;
  }
  return false;
}

/** Map a fuzzy edit cost to a score inside the `MatchTier.FUZZY` band (strictly below `SUBSTRING`). */
function fuzzyLabelScore(cost: number): number {
  return Math.max(50, Math.round((MatchTier.FUZZY + 80 - cost * 35) * 100) / 100);
}

/** Map an exact/relaxed model score into the `MatchTier.FUZZY` band when the make matched fuzzily. */
function fuzzyModelScore(score: number): number {
  return Math.max(1, Math.min(MatchTier.SUBSTRING - 1, Math.round((MatchTier.FUZZY + (score - MatchTier.TOKENS) * 0.25) * 100) / 100));
}

function draftOf(dims: SnapshotDimensions): number | null {
  return dims.draft_max_ft ?? dims.draft_min_ft ?? null;
}

function compareModels(a: { entry: ModelEntry; score: number }, b: { entry: ModelEntry; score: number }): number {
  if (a.score !== b.score) return b.score - a.score;
  const byName = naturalCompare(a.entry.displayName, b.entry.displayName);
  if (byName !== 0) return byName;
  const yearA = a.entry.model.first_year ?? Number.MAX_SAFE_INTEGER;
  const yearB = b.entry.model.first_year ?? Number.MAX_SAFE_INTEGER;
  if (yearA !== yearB) return yearA - yearB;
  const modelA = a.entry.model.id;
  const modelB = b.entry.model.id;
  if (modelA !== modelB) return modelA < modelB ? -1 : 1;
  if (!a.entry.variant) return b.entry.variant ? -1 : 0;
  if (!b.entry.variant) return 1;
  const variantA = a.entry.variant.id;
  const variantB = b.entry.variant.id;
  return variantA < variantB ? -1 : variantA > variantB ? 1 : 0;
}

function isHeld(holds: readonly string[] | undefined, group: string): boolean {
  return holds?.includes(group) ?? false;
}

/** `draft_min_ft` -> `draftMinFt`. */
function camelField(field: string): string {
  return field.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

/** Stated draft endpoints (minimum and maximum) of a set of dimensions, in feet and millimetres. */
function draftEndpoints(dims: SnapshotDimensions): { ft: number[]; mm: number[] } {
  const numbers = (values: readonly unknown[]): number[] => values.filter((value): value is number => typeof value === 'number');
  return {
    ft: numbers([dims.draft_min_ft, dims.draft_max_ft]),
    mm: numbers([dims.draft_min_mm, dims.draft_max_mm]),
  };
}

/**
 * Whether a variant supplies the model's value for a group, so a hold on the variant also
 * withholds the model value (the parent value was copied from it). LOA and beam compare the
 * whole measurement. A draft range is copied endpoint by endpoint from configurations (4 ft
 * shoal, 6 ft deep -> 4-6 ft), so any variant endpoint equal to the model's minimum or maximum
 * counts, in feet (to 0.005 ft) or in millimetres.
 */
function variantSuppliesModelValue(modelDims: SnapshotDimensions, variantDims: SnapshotDimensions, group: string): boolean {
  const effective = overlayDimensions(modelDims, variantDims);
  if (sameGroupMeasurement(effective, modelDims, group)) return true;
  if (group !== 'draft') return false;
  const parent = draftEndpoints(modelDims);
  const variant = draftEndpoints(effective);
  return variant.ft.some((value) => parent.ft.some((end) => Math.abs(value - end) < 0.005))
    || variant.mm.some((value) => parent.mm.includes(value));
}

function toSuggestion(entry: ModelEntry, score: number, matchedLabel: string | null): ModelSuggestion {
  const { model, make } = entry;
  // A model value is withheld when the model holds it, or when a variant that holds
  // that measurement supplies the model value (for a draft range, either endpoint).
  const withheld = (group: string): boolean => isHeld(model.prefill_holds, group)
    || (model.variants ?? []).some((variant) => isHeld(variant.prefill_holds, group)
      && variantSuppliesModelValue(model.dims, variant.dims, group));
  return {
    id: model.id,
    makeId: make.id,
    makeName: make.name,
    family: model.family ?? null,
    name: model.model,
    fullName: model.full_name ?? null,
    displayName: entry.displayName,
    primaryLabel: entry.primaryLabel,
    secondaryLabel: entry.secondaryLabel,
    vesselType: model.vessel_type,
    firstYear: model.first_year ?? null,
    lastYear: model.last_year ?? null,
    // Held measurements are reference data only and never offered for prefill.
    loaFt: withheld('loa') ? null : model.dims.loa_ft ?? null,
    beamFt: withheld('beam') ? null : model.dims.beam_ft ?? null,
    draftFt: withheld('draft') ? null : draftOf(model.dims),
    variantCount: model.variants?.length ?? 0,
    score: Math.round(score * 100) / 100,
    matchedLabel,
  };
}

type RankedModel = { entry: ModelEntry; score: number; label: string | null };

function groupKeyOf({ model, variant }: ModelEntry): string | null {
  return !variant && model.group_id ? `${model.make_id}\u0000${model.vessel_type}\u0000${model.group_id}` : null;
}

/**
 * Group inline variant rows immediately after their parent base model when the base model
 * itself ranks ahead of them, preserving relative variant order and prefix consistency across
 * `limit` values. Variants that outrank their base (or whose base is absent) stay in place.
 */
function clusterInlineVariants(ranked: readonly RankedModel[]): RankedModel[] {
  const variantsByModel = new Map<string, RankedModel[]>();
  for (const item of ranked) {
    if (!item.entry.variant) continue;
    const list = variantsByModel.get(item.entry.model.id);
    if (list) list.push(item);
    else variantsByModel.set(item.entry.model.id, [item]);
  }
  if (variantsByModel.size === 0) return ranked as RankedModel[];
  const out: RankedModel[] = [];
  const done = new Set<RankedModel>();
  for (const item of ranked) {
    if (done.has(item)) continue;
    done.add(item);
    out.push(item);
    if (item.entry.variant) continue;
    const children = variantsByModel.get(item.entry.model.id);
    if (!children) continue;
    for (const child of children) {
      if (done.has(child)) continue;
      done.add(child);
      out.push(child);
    }
  }
  return out;
}

/**
 * Collapse ranked models (best first) by floorplan/series group and take `limit` results.
 * Where a group first appears, the members the query names exactly (`exactTrimFlags`) come
 * first on their own, then the best-ranked remaining member stands for the rest. When inline
 * variant rows are also present, surviving base rows keep their variants directly below them
 * and variants belonging to collapsed sibling models are suppressed.
 */
function simplifyRanked(
  ranked: readonly RankedModel[],
  query: string,
  limit: number,
  describe: (entry: ModelEntry, score: number, label: string | null) => ModelSuggestion,
): ModelSuggestion[] {
  const members = new Map<string, RankedModel[]>();
  const variantsByModel = new Map<string, RankedModel[]>();
  for (const item of ranked) {
    if (item.entry.variant) {
      const list = variantsByModel.get(item.entry.model.id);
      if (list) list.push(item);
      else variantsByModel.set(item.entry.model.id, [item]);
      continue;
    }
    const key = groupKeyOf(item.entry);
    if (!key) continue;
    const list = members.get(key);
    if (list) list.push(item);
    else members.set(key, [item]);
  }
  const out: ModelSuggestion[] = [];
  const done = new Set<RankedModel>();
  const collapsedModelIds = new Set<string>();
  const emitVariants = (modelId: string): void => {
    const children = variantsByModel.get(modelId);
    if (!children) return;
    for (const child of children) {
      if (out.length >= limit) break;
      if (done.has(child)) continue;
      done.add(child);
      out.push(describe(child.entry, child.score, child.label));
    }
  };
  for (const item of ranked) {
    if (out.length >= limit) break;
    if (done.has(item)) continue;
    if (item.entry.variant) {
      done.add(item);
      if (!collapsedModelIds.has(item.entry.model.id)) {
        out.push(describe(item.entry, item.score, item.label));
      }
      continue;
    }
    const key = groupKeyOf(item.entry);
    const group = key ? (members.get(key) ?? []).filter((member) => !done.has(member)) : [];
    if (group.length <= 1) {
      done.add(item);
      out.push(describe(item.entry, item.score, item.label));
      emitVariants(item.entry.model.id);
      continue;
    }
    for (const member of group) done.add(member);
    const make = item.entry.make;
    const nicknames = MAKE_NICKNAMES[compactKey(make.name)];
    const makeNames = [
      make.name,
      ...(make.aliases ?? []),
      ...(nicknames?.aliases ?? []),
      ...(nicknames?.context ?? []),
    ];
    const flags = exactTrimFlags(query, makeNames, item.entry.model.group_label ?? null,
      group.map((member) => ({ model: member.entry.model.model, fullName: member.entry.model.full_name ?? null })));
    for (const member of group.filter((_, index) => flags[index])) {
      if (out.length < limit) {
        out.push(describe(member.entry, member.score, member.label));
        emitVariants(member.entry.model.id);
      }
    }
    const rest = group.filter((_, index) => !flags[index]);
    const head = rest[0];
    if (!head) continue;
    for (const collapsed of rest.slice(1)) collapsedModelIds.add(collapsed.entry.model.id);
    if (out.length >= limit) continue;
    out.push(rest.length === 1 ? describe(head.entry, head.score, head.label) : {
      ...describe(head.entry, head.score, head.label),
      groupedCount: rest.length,
      groupLabel: head.entry.model.group_label ?? null,
      groupMembers: rest.map((member) => ({ id: member.entry.model.id, name: member.entry.model.model })),
    });
    emitVariants(head.entry.model.id);
  }
  return out;
}

function assertSnapshot(snapshot: CatalogSnapshotV1): void {
  if (!snapshot || typeof snapshot !== 'object') throw new TypeError('Catalog snapshot must be an object');
  if (snapshot.format !== 'vessel-catalog.snapshot' || snapshot.version !== 1) {
    throw new TypeError(`Unsupported catalog snapshot format ${String(snapshot.format)} v${String(snapshot.version)}`);
  }
  if (!Array.isArray(snapshot.makes) || !Array.isArray(snapshot.models)) {
    throw new TypeError('Catalog snapshot needs makes and models arrays');
  }
}

/**
 * Index a compiled catalog snapshot for autocomplete and prefill. Pure and synchronous; the
 * same code runs in browsers, Node and React Native. Throws `TypeError` on a malformed
 * snapshot (duplicate IDs, a model whose make is missing).
 */
export function createVesselCatalog(snapshot: CatalogSnapshotV1): VesselCatalog {
  assertSnapshot(snapshot);
  const makes = new Map<string, MakeEntry>();
  const emptyVocab = buildVocab([]);
  for (const make of snapshot.makes) {
    if (makes.has(make.id)) throw new TypeError(`Duplicate make ID ${make.id}`);
    const { labels, contextLabels } = makeLabelsOf(make);
    const labelMasks = labels.map((label) => charMask(label.compact));
    const contextLabelMasks = contextLabels === labels ? labelMasks : contextLabels.map((label) => charMask(label.compact));
    let maxLabelTokens = 1;
    const initials = new Set<string>();
    for (const label of contextLabels) {
      if (label.tokens.length > maxLabelTokens) maxLabelTokens = label.tokens.length;
      for (const token of label.tokens) initials.add(token.charAt(0));
    }
    makes.set(make.id, { make, labels, contextLabels, labelMasks, contextLabelMasks, maxLabelTokens, initials, vocab: emptyVocab, weight: 0, models: [] });
  }
  const models = new Map<string, ModelEntry>();
  let variantCount = 0;
  for (const model of snapshot.models) {
    if (models.has(model.id)) throw new TypeError(`Duplicate model ID ${model.id}`);
    const makeEntry = makes.get(model.make_id);
    if (!makeEntry) throw new TypeError(`Unknown make ${model.make_id} for model ${model.id}`);
    const variantIds = new Set<string>();
    for (const variant of model.variants ?? []) {
      if (variantIds.has(variant.id)) throw new TypeError(`Duplicate variant ID ${variant.id} in model ${model.id}`);
      variantIds.add(variant.id);
    }
    variantCount += variantIds.size;
    const { all: labels, global: globalLabels } = modelLabels(model, makeEntry.make);
    const loaValues = [model.dims.loa_ft, ...(model.variants ?? []).map((variant) => variant.dims.loa_ft)]
      .filter((value): value is number => typeof value === 'number');
    const primaryLabel = collapseDoubledMake(
      model.full_name?.trim()
        || (startsWithWords(model.model, makeEntry.make.name) ? model.model.trim() : `${makeEntry.make.name} ${model.model}`.trim()),
      makeEntry.make.name,
    );
    const entry: ModelEntry = {
      model,
      make: makeEntry.make,
      labels,
      haystack: haystackOf(labels),
      globalLabels,
      globalHaystack: globalLabels === labels ? '' : haystackOf(globalLabels),
      bonus: prominenceBonus(modelProminence(model, makeEntry.make)),
      familyKey: model.family ? slugify(model.family) : null,
      displayName: primaryLabel,
      primaryLabel,
      secondaryLabel: null,
      loaValues,
    };
    models.set(model.id, entry);
    makeEntry.models.push(entry);
  }
  const allModels = [...models.values()];
  const catalogWords = new Set<string>();
  const makeNumbers = new Set<string>();
  let maxMakeTokens = 1;
  for (const makeEntry of makes.values()) {
    makeEntry.weight = makeWeight(makeEntry.models.length);
    const makeWords = new Set<string>();
    for (const label of makeEntry.contextLabels) {
      if (label.tokens.length > maxMakeTokens) maxMakeTokens = label.tokens.length;
      for (const token of label.tokens) {
        catalogWords.add(token);
        makeWords.add(token);
        if (/\d/.test(token)) makeNumbers.add(token);
      }
    }
    for (const entry of makeEntry.models) {
      for (const label of entry.labels) {
        for (const token of label.tokens) {
          catalogWords.add(token);
          makeWords.add(token);
        }
      }
    }
    makeEntry.vocab = buildVocab(makeWords);
  }
  const standardIndex: SearchIndex = { models: allModels, makes, vocab: buildVocab(catalogWords) };
  let inlineIndex: SearchIndex | undefined;

  function indexFor(mode: VariantSearchMode | undefined): SearchIndex {
    if (mode !== 'inline') return standardIndex;
    if (inlineIndex) return inlineIndex;
    const inlineMakes = new Map<string, MakeEntry>();
    const inlineModels: ModelEntry[] = [];
    const inlineWords = new Set(catalogWords);
    for (const [id, makeEntry] of makes) {
      const variants = makeEntry.models.flatMap((entry) =>
        (entry.model.variants ?? []).map((variant) => variantEntry(entry, variant)));
      if (!variants.length) {
        inlineMakes.set(id, makeEntry);
        for (const entry of makeEntry.models) inlineModels.push(entry);
        continue;
      }
      const words = new Set(makeEntry.vocab.exact);
      for (const variant of variants) {
        for (const label of variant.labels) {
          for (const token of label.tokens) {
            words.add(token);
            inlineWords.add(token);
          }
        }
      }
      const entries = [...makeEntry.models, ...variants];
      inlineMakes.set(id, { ...makeEntry, models: entries, vocab: buildVocab(words) });
      for (const entry of entries) inlineModels.push(entry);
    }
    inlineIndex = { models: inlineModels, makes: inlineMakes, vocab: buildVocab(inlineWords) };
    return inlineIndex;
  }

  const redirects: Record<RedirectEntity, Map<string, IdRedirect>> = { make: new Map(), model: new Map() };
  for (const redirect of snapshot.redirects ?? []) {
    const index = redirects[redirect.entity];
    if (!index) throw new TypeError(`Unknown redirect entity ${String(redirect.entity)}`);
    index.set(redirect.old_id, redirect);
  }

  const micIndex = new Map<string, HinMakeMatch[]>();
  for (const { make } of makes.values()) {
    for (const code of make.mic_codes ?? []) {
      const key = code.trim().toUpperCase();
      const list = micIndex.get(key) ?? [];
      if (!list.some((item) => item.id === make.id)) list.push({ id: make.id, name: make.name });
      micIndex.set(key, list);
    }
  }

  function resolveId(id: string, entity: RedirectEntity = 'model'): ResolvedId {
    const live = entity === 'make' ? makes : models;
    const chain = [id];
    let current: string | null = id;
    let reason: string | null = null;
    while (current !== null && !live.has(current)) {
      const redirect = redirects[entity].get(current);
      if (!redirect) {
        return { entity, requestedId: id, id: null, status: 'unknown', chain, reason };
      }
      reason = redirect.reason;
      current = redirect.new_id;
      if (current === null) return { entity, requestedId: id, id: null, status: 'tombstoned', chain, reason };
      if (chain.includes(current)) {
        return { entity, requestedId: id, id: null, status: 'unknown', chain: [...chain, current], reason: 'redirect cycle' };
      }
      chain.push(current);
    }
    return { entity, requestedId: id, id: current, status: chain.length > 1 ? 'redirected' : 'current', chain, reason };
  }

  function makeEntryFor(makeId: string): MakeEntry | null {
    const resolved = resolveId(makeId, 'make');
    return resolved.id === null ? null : makes.get(resolved.id) ?? null;
  }

  function modelEntryFor(modelId: string): ModelEntry | null {
    const resolved = resolveId(modelId, 'model');
    return resolved.id === null ? null : models.get(resolved.id) ?? null;
  }

  function toSearchSuggestion(entry: ModelEntry, score: number, label: string | null): ModelSuggestion {
    const base = toSuggestion(entry, score, label);
    const { variant } = entry;
    if (!variant) return base;
    const dimensions = resolveDimensions({ modelId: base.id, variantId: variant.id });
    return {
      ...base,
      variantId: variant.id,
      variantName: variant.name,
      firstYear: variant.first_year ?? base.firstYear,
      lastYear: variant.last_year ?? base.lastYear,
      loaFt: dimensions?.loaFt ?? null,
      beamFt: dimensions?.beamFt ?? null,
      draftFt: dimensions?.draftFt ?? null,
    };
  }

  function finishSearch(
    ranked: RankedModel[], query: string, options: { limit?: number | undefined; simplify: boolean; variants: VariantSearchMode },
  ): ModelSuggestion[] {
    ranked.sort(compareModels);
    const limit = clampLimit(options.limit);
    if (options.simplify) return simplifyRanked(ranked, query, limit, toSearchSuggestion);
    const ordered = options.variants === 'inline' ? clusterInlineVariants(ranked) : ranked;
    return ordered.slice(0, limit).map(({ entry, score, label }) => toSearchSuggestion(entry, score, label));
  }

  function queryOf(tokens: string[], reading: QueryReading, relaxed: boolean): PreparedQuery {
    return { ...prepareTokens(tokens), groups: queryGroups(tokens, reading.lengths), relaxed };
  }

  type VocabCache = Map<FuzzyVocab, Map<string, FuzzyCandidate[]>>;
  type FuzzyMakeHit = { makeEntry: MakeEntry; score: number; label: string; whole: boolean; cost: number };
  type MakeSplitCache = Map<string, FuzzyMakeHit[]>;

  function resolveCached(token: string, vocab: FuzzyVocab, cache?: VocabCache): FuzzyCandidate[] {
    if (!cache) return resolveVocabToken(token, vocab, { allowPrefix: true, limit: 5 });
    let perVocab = cache.get(vocab);
    if (!perVocab) {
      perVocab = new Map();
      cache.set(vocab, perVocab);
    }
    let hits = perVocab.get(token);
    if (!hits) {
      hits = resolveVocabToken(token, vocab, { allowPrefix: true, limit: 5 });
      perVocab.set(token, hits);
    }
    return hits;
  }

  function fuzzyQueryOf(
    tokens: string[],
    reading: QueryReading,
    vocab: FuzzyVocab,
    relaxed: boolean,
    vocabCache?: VocabCache,
  ): PreparedQuery | null {
    const base = queryOf(tokens, reading, relaxed);
    let added = false;
    const groups = base.groups.map((group) => {
      const literal = group.alts[0];
      if (!literal || literal.length !== 1 || !isFuzzableToken(literal[0]!)) return group;
      // Do not rewrite a token that is already an exact word in this vocabulary.
      if (vocab.exact.has(literal[0]!)) return group;
      const candidates = resolveCached(literal[0]!, vocab, vocabCache);
      if (candidates.length === 0) return group;
      const seen = new Set(group.alts.map((alt) => alt.join(' ')));
      const alts = [...group.alts];
      const costs = group.alts.map(() => 0);
      for (const candidate of candidates) {
        if (seen.has(candidate.word)) continue;
        seen.add(candidate.word);
        alts.push([candidate.word]);
        costs.push(candidate.cost);
        added = true;
      }
      return { ...group, alts, costs };
    });
    return added ? { ...base, groups } : null;
  }

  /** Expand readings with space-repaired variants (`ben eteau` -> `beneteau`, `sun dancer` -> `sundancer`). */
  function expandSpaceMergedReadings(readings: readonly QueryReading[], vocab: FuzzyVocab): QueryReading[] {
    const out: QueryReading[] = [...readings];
    const seen = new Set(readings.map((r) => `${r.year ?? ''}|${r.tokens.join(' ')}`));
    const joinCache = new Map<string, boolean>();
    for (const reading of readings) {
      for (const merged of mergeSplitAlphaTokens(reading.tokens, vocab, joinCache)) {
        const key = `${reading.year ?? ''}|${merged.join(' ')}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push({ tokens: merged, year: reading.year, lengths: reading.lengths });
        }
      }
    }
    return out;
  }

  /** Score a query against model labels; `global` uses labels without make-prefixed full names. */
  function scoreModels(query: PreparedQuery, candidates: Iterable<ModelEntry>, global = false): RankedModel[] {
    const results: RankedModel[] = [];
    if (!query.compact) return results;
    for (const entry of candidates) {
      const haystack = global && entry.globalHaystack ? entry.globalHaystack : entry.haystack;
      if (!mayMatch(query, haystack)) continue;
      let best = 0;
      let label: string | null = null;
      for (const candidate of global ? entry.globalLabels : entry.labels) {
        const score = scoreQuery(query, candidate);
        if (score > best) {
          best = score;
          label = candidate.text;
        }
      }
      if (best > 0) results.push({ entry, score: best, label });
    }
    return results;
  }

  /** Ranking adjustments shared by every match: prominence, model year and length fit. */
  function adjusted(entry: ModelEntry, score: number, reading: QueryReading, prominence = true): number {
    // On an equal match, prefer the base row over its configuration.
    return score + (prominence ? entry.bonus : 0) + yearFit(entry, reading.year) + lengthFit(entry, reading.lengths)
      - (entry.variant ? 0.01 : 0);
  }

  /** Make labels matching a run of query tokens, or null. */
  function matchMake(makeEntry: MakeEntry, tokens: string[], withModel: boolean): { score: number; label: string } | null {
    if (!makeEntry.initials.has(tokens[0]!.charAt(0))) return null;
    return bestMatch(prepareTokens(tokens), withModel ? makeEntry.contextLabels : makeEntry.labels);
  }

  /** Fuzzy make match used only when exact search returned no results. */
  function fuzzyMatchMake(
    makeEntry: MakeEntry,
    tokens: string[],
    withModel: boolean,
    allowPrefix: boolean,
  ): { score: number; label: string; whole: boolean; cost: number } | null {
    const exact = matchMake(makeEntry, tokens, withModel);
    if (exact && (exact.score >= MatchTier.PREFIX_ALIGNED || (allowPrefix && exact.score >= MatchTier.PREFIX))) {
      return { score: fuzzyLabelScore(0), label: exact.label, whole: exact.score >= MatchTier.REORDERED, cost: 0 };
    }
    const labels = withModel ? makeEntry.contextLabels : makeEntry.labels;
    const masks = withModel ? makeEntry.contextLabelMasks : makeEntry.labelMasks;
    const fuzzy = bestFuzzyLabel(prepareTokens(tokens), labels, allowPrefix, masks);
    if (!fuzzy) return null;
    return { score: fuzzyLabelScore(fuzzy.cost), label: fuzzy.label, whole: fuzzy.whole, cost: fuzzy.cost };
  }

  /**
   * Models of a make scored against a query, listing readings, relaxed and fuzzy fallbacks included.
   * `prominence: false` keeps a browse list (a family drill-down) in match-then-natural order.
   */
  function rankModels(query: string, pool: readonly ModelEntry[], vocab: FuzzyVocab, prominence = true): RankedModel[] {
    const readings = readQuery(query);
    const run = (relaxed: boolean): Map<ModelEntry, RankedModel> => {
      const best = new Map<ModelEntry, RankedModel>();
      for (const reading of readings) {
        for (const { entry, score, label } of scoreModels(queryOf(reading.tokens, reading, relaxed), pool)) {
          const total = adjusted(entry, score, reading, prominence);
          const current = best.get(entry);
          if (!current || total > current.score) best.set(entry, { entry, score: total, label });
        }
      }
      return best;
    };
    let best = run(false);
    if (best.size === 0 && readings.some(needsRelaxed)) best = run(true);
    if (best.size === 0) {
      const fuzzyReadings = expandSpaceMergedReadings(readings, vocab);
      const vocabCache: VocabCache = new Map();
      const runFuzzy = (relaxed: boolean): Map<ModelEntry, RankedModel> => {
        const hits = new Map<ModelEntry, RankedModel>();
        const record = (entry: ModelEntry, score: number, reading: QueryReading, label: string | null): void => {
          const total = adjusted(entry, score, reading, prominence);
          const current = hits.get(entry);
          if (!current || total > current.score) hits.set(entry, { entry, score: total, label });
        };
        for (let idx = 0; idx < fuzzyReadings.length; idx++) {
          const reading = fuzzyReadings[idx]!;
          if (idx >= readings.length) {
            for (const { entry, score, label } of scoreModels(queryOf(reading.tokens, reading, relaxed), pool)) {
              record(entry, fuzzyModelScore(score), reading, label);
            }
          }
          const fuzzyQuery = fuzzyQueryOf(reading.tokens, reading, vocab, relaxed, vocabCache);
          if (!fuzzyQuery) continue;
          for (const { entry, score, label } of scoreModels(fuzzyQuery, pool)) {
            record(entry, score, reading, label);
          }
        }
        return hits;
      };
      best = runFuzzy(false);
      if (best.size === 0 && fuzzyReadings.some(needsRelaxed)) best = runFuzzy(true);
    }
    return [...best.values()];
  }

  function searchMakes(query = '', options: { limit?: number } = {}): MakeSuggestion[] {
    const prepared = prepare(query);
    if (!prepared.compact) return [];
    const results: MakeSuggestion[] = [];
    for (const { make, labels, models: list, weight } of makes.values()) {
      const match = bestMatch(prepared, labels);
      if (!match) continue;
      results.push({
        id: make.id,
        name: make.name,
        country: make.country ?? null,
        modelCount: list.length,
        score: Math.round((match.score + weight) * 100) / 100,
        matchedLabel: match.label,
      });
    }
    if (results.length === 0) {
      for (const { make, labels, labelMasks, models: list, weight } of makes.values()) {
        const match = bestFuzzyLabel(prepared, labels, true, labelMasks);
        if (!match) continue;
        results.push({
          id: make.id,
          name: make.name,
          country: make.country ?? null,
          modelCount: list.length,
          score: Math.round((fuzzyLabelScore(match.cost) + weight) * 100) / 100,
          matchedLabel: match.label,
        });
      }
    }
    return results
      .sort((a, b) => b.score - a.score || naturalCompare(a.name, b.name) || (a.id < b.id ? -1 : 1))
      .slice(0, clampLimit(options.limit));
  }

  function searchFamilies(makeId: string, query = '', options: { limit?: number } = {}): FamilySuggestion[] {
    const makeEntry = makeEntryFor(makeId);
    if (!makeEntry) return [];
    const families = new Map<string, FamilySuggestion>();
    for (const { model, familyKey } of makeEntry.models) {
      if (!model.family || !familyKey) continue;
      const existing = families.get(familyKey);
      const first = model.first_year ?? null;
      const last = model.last_year ?? null;
      if (existing) {
        existing.modelCount++;
        if (first !== null && (existing.firstYear === null || first < existing.firstYear)) existing.firstYear = first;
        if (last !== null && (existing.lastYear === null || last > existing.lastYear)) existing.lastYear = last;
      } else {
        families.set(familyKey, {
          makeId: makeEntry.make.id, family: model.family, key: familyKey, modelCount: 1, firstYear: first, lastYear: last, score: 0,
        });
      }
    }
    const prepared = prepare(query);
    const results: FamilySuggestion[] = [];
    for (const family of families.values()) {
      if (prepared.compact) {
        const match = bestMatch(prepared, [prepare(family.family)]);
        if (!match) continue;
        family.score = match.score;
      }
      results.push(family);
    }
    if (prepared.compact && results.length === 0) {
      for (const family of families.values()) {
        const match = bestFuzzyLabel(prepared, [prepare(family.family)], true);
        if (!match) continue;
        family.score = fuzzyLabelScore(match.cost);
        results.push(family);
      }
    }
    return results
      .sort((a, b) => b.score - a.score || naturalCompare(a.family, b.family))
      .slice(0, clampLimit(options.limit));
  }

  function searchModels(
    makeId: string,
    query = '',
    options: SearchModelsOptions = {},
  ): ModelSuggestion[] {
    const { simplify, variants } = resolveSearchOptions(options);
    const hasQuery = !!prepare(query ?? '').compact;
    const resolved = resolveId(makeId, 'make');
    const makeEntry = resolved.id === null ? undefined : indexFor(hasQuery ? variants : undefined).makes.get(resolved.id);
    if (!makeEntry) return [];
    const familyKey = options.family ? slugify(options.family) : null;
    const pool = familyKey ? makeEntry.models.filter((entry) => entry.familyKey === familyKey) : makeEntry.models;
    const ranked: RankedModel[] = hasQuery
      ? rankModels(query, pool, makeEntry.vocab, familyKey === null)
      : pool.map((entry) => ({ entry, score: 0, label: null }));
    return finishSearch(ranked, query ?? '', { limit: options.limit, simplify, variants });
  }

  function passesFilters(
    entry: ModelEntry,
    options: SearchAllOptions,
    types: Set<string> | null,
    variants: VariantSearchMode,
  ): boolean {
    if (types && !types.has(entry.model.vessel_type)) return false;
    const min = options.minLoaFt ?? null;
    const max = options.maxLoaFt ?? null;
    if (min !== null || max !== null) {
      const fits = (loa: number): boolean => (min === null || loa >= min) && (max === null || loa <= max);
      if (variants === 'inline' && !entry.variant) {
        const modelLoa = entry.model.dims.loa_ft;
        return typeof modelLoa === 'number' && fits(modelLoa);
      }
      return entry.loaValues.some(fits);
    }
    return true;
  }

  /**
   * One listing reading of a global query: the whole query against model labels, then a make
   * named first (`ranger r31cb`, `sea ray sundancer`) or last (`42 grand banks`, `31 ranger tug`)
   * with the rest against that make's models.
   */
  function searchReading(
    reading: QueryReading,
    relaxed: boolean,
    pool: readonly ModelEntry[],
    makePool: readonly MakeEntry[],
    offerMatch: (entry: ModelEntry, score: number, label: string | null) => void,
  ): void {
    const { tokens } = reading;
    if (tokens.length === 0) return;
    // A query that is exactly a builder name (`Beneteau`, `Sea Ray`) asks for that builder's
    // line-up: model labels that merely repeat the name (`Sea Ray 310`, `Figaro Beneteau`) are
    // scaled like the make listing so commonness, not label wording, orders the list.
    const wholeMake = makePool.some((makeEntry) => (matchMake(makeEntry, tokens, false)?.score ?? 0) >= MatchTier.EXACT);
    const scale = wholeMake ? 0.25 : 1;
    const offer = (entry: ModelEntry, score: number, label: string | null): void => {
      if (!wholeMake || !entry.variant) offerMatch(entry, score, label);
    };
    for (const { entry, score, label } of scoreModels(queryOf(tokens, reading, relaxed), pool, true)) {
      offer(entry, adjusted(entry, score * scale, reading), label);
    }
    const consider = (makeTokens: string[], modelTokens: string[], leading: boolean): void => {
      const makeQuery = prepareTokens(makeTokens);
      if (!makeQuery.compact) return;
      const withModel = modelTokens.length > 0;
      const contextual = withModel && hasDigit(modelTokens);
      // A make still being typed (`boston wh`, `42 grand ba`) counts when nothing follows it.
      const trailing = !leading || !withModel;
      const unfinished = trailing && makeQuery.compact.length >= 3;
      const modelQuery = withModel ? queryOf(modelTokens, reading, relaxed) : null;
      for (const makeEntry of makePool) {
        const makeMatch = matchMake(makeEntry, makeTokens, contextual);
        if (!makeMatch) continue;
        if (makeMatch.score < MatchTier.PREFIX_ALIGNED) {
          const labels = contextual ? makeEntry.contextLabels : makeEntry.labels;
          if (!unfinished || !labels.some((label) => label.compact.startsWith(makeQuery.compact))) continue;
        }
        if (!modelQuery) {
          // Only a make: list its models below any direct model match, most common first.
          for (const entry of makeEntry.models) {
            if (!entry.variant) offerMatch(entry, adjusted(entry, makeMatch.score / 4, reading), makeMatch.label);
          }
          continue;
        }
        const makeBonus = makeMatch.score / 10 - (leading ? 0 : 2);
        for (const { entry, score, label } of scoreModels(modelQuery, makeEntry.models, true)) {
          offer(entry, adjusted(entry, score + makeBonus, reading), label);
        }
      }
    };
    for (let split = 1; split <= tokens.length; split++) consider(tokens.slice(0, split), tokens.slice(split), true);
    for (let split = 1; split < tokens.length; split++) consider(tokens.slice(split), tokens.slice(0, split), false);
  }

  /**
   * Fat-thumb fallback for `searchAll`: runs only when literal/relaxed search yields 0 matches.
   * Mirrors `searchReading`'s whole-query and leading/trailing make-split passes using fuzzy
   * vocabulary resolution and keyboard-weighted make matching.
   */
  function searchFuzzyReading(
    reading: QueryReading,
    relaxed: boolean,
    pool: readonly ModelEntry[],
    vocab: FuzzyVocab,
    isSpaceMerged: boolean,
    makePool: readonly MakeEntry[],
    makeSplitCache: MakeSplitCache,
    vocabCache: VocabCache,
    offerMatch: (entry: ModelEntry, score: number, label: string | null) => void,
  ): void {
    const { tokens } = reading;
    if (tokens.length === 0) return;
    const maxSplitLen = maxMakeTokens + 1;

    const matchingMakes = (makeTokens: string[], withModel: boolean, allowPrefix: boolean): FuzzyMakeHit[] => {
      if (makeTokens.length > maxSplitLen) return [];
      if (makeTokens.some((token) => /\d/.test(token) && !makeNumbers.has(token))) return [];
      const key = `${makeTokens.join(' ')}|${withModel ? 1 : 0}|${allowPrefix ? 1 : 0}`;
      const cached = makeSplitCache.get(key);
      if (cached) return cached;
      const hits: FuzzyMakeHit[] = [];
      for (const makeEntry of makePool) {
        if (makeTokens.length > makeEntry.maxLabelTokens + 1) continue;
        const makeMatch = fuzzyMatchMake(makeEntry, makeTokens, withModel, allowPrefix);
        if (makeMatch) hits.push({ makeEntry, ...makeMatch });
      }
      makeSplitCache.set(key, hits);
      return hits;
    };

    const wholeMakeIds = new Set<string>();
    if (!relaxed) {
      const fullMakeAllowPrefix = tokens.join('').length >= 3;
      for (const makeMatch of matchingMakes(tokens, false, fullMakeAllowPrefix)) {
        if (makeMatch.whole) wholeMakeIds.add(makeMatch.makeEntry.make.id);
        const lineupScore = makeMatch.whole ? makeMatch.score : Math.max(50, makeMatch.score - 30);
        for (const entry of makeMatch.makeEntry.models) {
          if (!entry.variant) offerMatch(entry, adjusted(entry, lineupScore, reading), makeMatch.label);
        }
      }
    }
    const scale = wholeMakeIds.size > 0 ? 0.25 : 1;
    const offer = (entry: ModelEntry, score: number, label: string | null): void => {
      if (!wholeMakeIds.size || !entry.variant) offerMatch(entry, score, label);
    };

    if (isSpaceMerged) {
      for (const { entry, score, label } of scoreModels(queryOf(tokens, reading, relaxed), pool, true)) {
        offer(entry, adjusted(entry, fuzzyModelScore(score) * scale, reading), label);
      }
    }
    const directFuzzy = fuzzyQueryOf(tokens, reading, vocab, relaxed, vocabCache);
    if (directFuzzy) {
      for (const { entry, score, label } of scoreModels(directFuzzy, pool, true)) {
        offer(entry, adjusted(entry, score * scale, reading), label);
      }
    }

    const consider = (makeTokens: string[], modelTokens: string[], leading: boolean): void => {
      if (makeTokens.length > maxSplitLen) return;
      const makeQuery = prepareTokens(makeTokens);
      if (!makeQuery.compact) return;
      const contextual = hasDigit(modelTokens);
      const allowPrefix = !leading && makeQuery.compact.length >= 3;
      const matched = matchingMakes(makeTokens, contextual, allowPrefix);
      if (matched.length === 0) return;
      const modelQuery = queryOf(modelTokens, reading, relaxed);
      for (const makeMatch of matched) {
        const { makeEntry } = makeMatch;
        // When the entire query already matched this builder as a whole make (`Bostn Whalr`,
        // `Halberg Rasy`), don't split the make name in half and lift models that repeat it.
        if (wholeMakeIds.has(makeEntry.make.id)) continue;
        const makeBonus = makeMatch.score * 0.4 - (leading ? 0 : 2);
        const exactHits = scoreModels(modelQuery, makeEntry.models, true);
        if (exactHits.length > 0) {
          for (const { entry, score, label } of exactHits) {
            offer(entry, adjusted(entry, fuzzyModelScore(score) + makeBonus, reading), label);
          }
          continue;
        }
        const fuzzyModel = fuzzyQueryOf(modelTokens, reading, makeEntry.vocab, relaxed, vocabCache);
        if (!fuzzyModel) continue;
        for (const { entry, score, label } of scoreModels(fuzzyModel, makeEntry.models, true)) {
          offer(entry, adjusted(entry, score + makeBonus, reading), label);
        }
      }
    };
    const leadingMax = Math.min(tokens.length - 1, maxSplitLen);
    for (let split = 1; split <= leadingMax; split++) consider(tokens.slice(0, split), tokens.slice(split), true);
    const trailingMin = Math.max(1, tokens.length - maxSplitLen);
    for (let split = trailingMin; split < tokens.length; split++) consider(tokens.slice(split), tokens.slice(0, split), false);
  }

  function searchAll(query: string, options: SearchAllOptions = {}): ModelSuggestion[] {
    const { simplify, variants } = resolveSearchOptions(options);
    const prepared = prepare(query ?? '');
    const types = options.vesselType
      ? new Set<string>(typeof options.vesselType === 'string' ? [options.vesselType] : options.vesselType)
      : null;
    const index = indexFor(prepared.compact ? variants : undefined);
    const makeId = options.makeId ? resolveId(options.makeId, 'make').id : null;
    const scopedMake = makeId === null ? undefined : index.makes.get(makeId);
    if (options.makeId && !scopedMake) return [];
    const pool = scopedMake?.models ?? index.models;
    const makePool = scopedMake ? [scopedMake] : [...index.makes.values()];
    const best = new Map<ModelEntry, RankedModel>();
    const offer = (entry: ModelEntry, score: number, label: string | null): void => {
      if (!passesFilters(entry, options, types, variants)) return;
      const current = best.get(entry);
      if (!current || score > current.score) best.set(entry, { entry, score, label });
    };
    if (!prepared.compact) {
      if (!scopedMake) return [];
      for (const entry of scopedMake.models) offer(entry, 0, null);
    } else {
      const readings = readQuery(query);
      const run = (relaxed: boolean): void => {
        for (const reading of readings) {
          if (relaxed && !needsRelaxed(reading)) continue;
          searchReading(reading, relaxed, pool, makePool, offer);
        }
      };
      run(false);
      if (best.size === 0 && readings.some(needsRelaxed)) run(true);
      if (best.size === 0) {
        const vocab = scopedMake?.vocab ?? index.vocab;
        const fuzzyReadings = expandSpaceMergedReadings(readings, vocab);
        const makeSplitCache: MakeSplitCache = new Map();
        const vocabCache: VocabCache = new Map();
        const runFuzzy = (relaxed: boolean): void => {
          for (let idx = 0; idx < fuzzyReadings.length; idx++) {
            const reading = fuzzyReadings[idx]!;
            if (relaxed && !needsRelaxed(reading)) continue;
            searchFuzzyReading(reading, relaxed, pool, vocab, idx >= readings.length, makePool, makeSplitCache, vocabCache, offer);
          }
        };
        runFuzzy(false);
        if (best.size === 0 && fuzzyReadings.some(needsRelaxed)) runFuzzy(true);
      }
    }
    return finishSearch([...best.values()], query ?? '', { limit: options.limit, simplify, variants });
  }

  function listVariants(modelId: string): VariantSummary[] {
    const entry = modelEntryFor(modelId);
    if (!entry) return [];
    return (entry.model.variants ?? []).map((variant: SnapshotVariant) => ({
      id: variant.id,
      name: variant.name,
      variantType: variant.variant_type ?? null,
      firstYear: variant.first_year ?? null,
      lastYear: variant.last_year ?? null,
    }));
  }

  function resolveDimensions(selection: DimensionSelection): ResolvedDimensions | null {
    if (!selection || typeof selection.modelId !== 'string') return null;
    const resolved = resolveId(selection.modelId, 'model');
    if (resolved.id === null) return null;
    const entry = models.get(resolved.id);
    if (!entry) return null;
    if (selection.makeId != null) {
      const make = resolveId(selection.makeId, 'make');
      if (make.id !== entry.make.id) return null;
    }
    const variants = entry.model.variants ?? [];
    let dims: SnapshotDimensions = entry.model.dims;
    let variantId: string | null = null;
    let unresolved: string[] = [];
    const modelHolds = entry.model.prefill_holds;
    // A variant's own hold always applies when it is chosen. A model hold applies too unless the
    // variant replaces the group with its own measured value (which its own holds then govern).
    const variantHolds = (variant: SnapshotVariant, group: string): boolean =>
      isHeld(variant.prefill_holds, group) || (!overridesMeasurement(variant.dims, group) && isHeld(modelHolds, group));
    let held: (group: string) => boolean = (group) => isHeld(modelHolds, group);
    if (selection.variantId != null) {
      const variant = variants.find((item) => item.id === selection.variantId);
      if (!variant) return null;
      variantId = variant.id;
      dims = overlayDimensions(entry.model.dims, variant.dims);
      held = (group) => variantHolds(variant, group);
    } else if (variants.length > 0) {
      const agnostic = resolveWithoutVariant(entry.model.dims, variants.map((variant) => variant.dims));
      dims = agnostic.dims;
      unresolved = agnostic.unresolved;
      const fromVariants = new Set(agnostic.fromVariants);
      // A value every variant shares is held when any variant holds it, also when the
      // parent states the same value: a configuration withheld at variant level never prefills
      // through the model. A parent value of its own keeps the parent's hold as well.
      // This is stricter than `toSuggestion`: any variant hold on the group withholds it, so a
      // parent draft range with a minimum or maximum a held variant supplies is always withheld.
      const anyVariantHolds = (group: string): boolean => variants.some((variant) => variantHolds(variant, group));
      held = (group) => (fromVariants.has(group) ? anyVariantHolds(group) : isHeld(modelHolds, group) || anyVariantHolds(group));
    }
    const heldFields: string[] = [];
    const heldValues: Partial<Record<string, number | string>> = {};
    const prefillable: Record<string, unknown> = { ...dims };
    for (const group of ['loa', 'beam', 'draft']) {
      if (unresolved.includes(group) || !held(group)) continue;
      const fields = DIMENSION_GROUPS[group] ?? [];
      if (!fields.some((field) => prefillable[field] !== undefined)) continue;
      heldFields.push(group);
      for (const field of fields) {
        const value = prefillable[field];
        if (typeof value === 'number' || typeof value === 'string') heldValues[camelField(field)] = value;
        delete prefillable[field];
      }
    }
    dims = prefillable as SnapshotDimensions;
    const draftMaxFt = dims.draft_max_ft ?? null;
    const draftMinFt = dims.draft_min_ft ?? null;
    return {
      makeId: entry.make.id,
      modelId: entry.model.id,
      variantId,
      redirectedFrom: resolved.status === 'redirected' ? resolved.requestedId : null,
      catalogVersion: snapshot.catalog_version,
      loaFt: dims.loa_ft ?? null,
      loaMm: dims.loa_mm ?? null,
      loaRaw: dims.loa_raw ?? null,
      loaBasis: dims.loa_basis ?? null,
      beamFt: dims.beam_ft ?? null,
      beamMm: dims.beam_mm ?? null,
      beamRaw: dims.beam_raw ?? null,
      draftFt: draftMaxFt ?? draftMinFt,
      draftMm: dims.draft_max_mm ?? dims.draft_min_mm ?? null,
      draftMinFt,
      draftMinMm: dims.draft_min_mm ?? null,
      draftMaxFt,
      draftMaxMm: dims.draft_max_mm ?? null,
      draftRaw: dims.draft_raw ?? null,
      draftBasis: dims.draft_basis ?? null,
      airDraftFt: dims.air_draft_ft ?? null,
      airDraftMm: dims.air_draft_mm ?? null,
      displacementKg: dims.displacement_kg ?? null,
      ballastKg: dims.ballast_kg ?? null,
      fuelCapacityL: dims.fuel_capacity_l ?? null,
      waterCapacityL: dims.water_capacity_l ?? null,
      holdingTankL: dims.holding_tank_l ?? null,
      keelType: dims.keel_type ?? null,
      propulsionType: dims.propulsion_type ?? null,
      variantRequired: variants.length > 0 && variantId === null,
      unresolvedFields: unresolved,
      heldFields,
      heldValues,
    };
  }

  function makesForMic(mic: string): HinMakeMatch[] {
    return (micIndex.get(mic.trim().toUpperCase()) ?? []).map((item) => ({ ...item }));
  }

  return {
    version: snapshot.catalog_version,
    generatedAt: snapshot.generated_at,
    counts: { makes: makes.size, models: models.size, variants: variantCount, redirects: (snapshot.redirects ?? []).length },
    searchMakes,
    searchFamilies,
    searchModels,
    searchAll,
    listVariants,
    resolveId,
    resolveDimensions,
    decodeHin: (hin, options = {}) => decodeHin(hin, { ...options, lookupMic: makesForMic }),
    getMake: (makeId) => makeEntryFor(makeId)?.make ?? null,
    getModel: (modelId) => modelEntryFor(modelId)?.model ?? null,
    describeModel: (modelId) => {
      const entry = modelEntryFor(modelId);
      return entry ? toSuggestion(entry, 0, null) : null;
    },
    makesForMic,
  };
}
