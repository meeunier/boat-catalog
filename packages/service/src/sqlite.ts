import {
  BUILDER_FIELDS, MODEL_FIELDS, MODEL_SCALAR_FIELDS, PREFILL_MEASUREMENTS, SCHEMA_VERSION,
  SNAPSHOT_DIMENSION_FIELDS, VARIANT_FIELDS, VARIANT_SCALAR_FIELDS, feetToMm,
  type BuilderFile, type BuilderRecord, type CatalogDetailsV1, type CatalogSnapshotV1,
  type DetailModel, type IdRedirect, type ManifestV1, type ModelGroupRecord, type ModelRecord,
  type PrefillHoldRecord, type PrefillMeasurement, type SnapshotDimensions, type SnapshotMake,
  type SnapshotModel, type SnapshotVariant, type VariantRecord,
} from '@boat-catalog/schema';
import { exactTrimFlags, naturalCompare, tokenize } from '@boat-catalog/search';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';

export const ARTIFACTS = {
  sqlite: 'vessel-catalog.sqlite',
  catalog: 'catalog.v1.json.gz',
  details: 'details.v1.json.gz',
  manifest: 'manifest.v1.json',
} as const;

export const CURRENT_LINK = 'current';

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Block the thread for `ms` milliseconds (used for short synchronous retry backoff). */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

type SqliteModule = typeof import('node:sqlite');
let sqliteModule: SqliteModule | undefined;

/**
 * Load `node:sqlite` without printing Node 22's one-time "SQLite is an experimental feature"
 * warning. Only that warning is filtered; every other warning still reaches the process.
 */
export function loadSqlite(): SqliteModule {
  if (sqliteModule) return sqliteModule;
  const require = createRequire(import.meta.url);
  const original = process.emitWarning;
  process.emitWarning = function filtered(this: unknown, warning: string | Error, ...rest: unknown[]) {
    const message = typeof warning === 'string' ? warning : warning.message;
    if (/SQLite is an experimental feature/.test(message)) return;
    return (original as (...args: unknown[]) => void).call(process, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    sqliteModule = require('node:sqlite') as SqliteModule;
  } finally {
    process.emitWarning = original;
  }
  return sqliteModule;
}

export type Database = DatabaseSyncType;

export function openDatabase(path: string, options: { readOnly?: boolean } = {}): Database {
  const { DatabaseSync } = loadSqlite();
  return new DatabaseSync(path, { readOnly: options.readOnly ?? false });
}

type Row = Record<string, SQLInputValue>;

const BUILDER_COLUMNS = (Object.keys(BUILDER_FIELDS) as (keyof typeof BUILDER_FIELDS)[])
  .filter((field) => BUILDER_FIELDS[field].type !== 'string[]' && field !== 'id');
const MODEL_COLUMNS = MODEL_SCALAR_FIELDS.filter((field) => field !== 'id' && field !== 'make_id');
const VARIANT_COLUMNS = VARIANT_SCALAR_FIELDS.filter((field) => field !== 'id');

const PUBLIC_BUILDER_KEYS = new Set(Object.keys(BUILDER_FIELDS));
const PUBLIC_MODEL_KEYS = new Set(Object.keys(MODEL_FIELDS));
const PUBLIC_VARIANT_KEYS = new Set(Object.keys(VARIANT_FIELDS));
const PUBLIC_SNAPSHOT_MAKE_KEYS = ['id', 'name', 'aliases', 'mic_codes', 'country', 'status'] as const;
const PUBLIC_SNAPSHOT_VARIANT_KEYS = [
  'id', 'name', 'variant_type', 'first_year', 'last_year', 'display_primary', 'display_secondary', 'prefill_holds',
] as const;
const PUBLIC_SNAPSHOT_MODEL_KEYS = [
  'id', 'make_id', 'family', 'model', 'full_name', 'aliases', 'vessel_type',
  'hull_configuration', 'first_year', 'last_year', 'prefill_holds', 'prominence',
  'group_id', 'group_label',
] as const;
const PUBLIC_REDIRECT_KEYS = ['entity', 'old_id', 'new_id', 'reason', 'redirected_at'] as const;

function present<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

function compactObject<T extends object>(value: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!present(item)) continue;
    if (Array.isArray(item) && item.length === 0) continue;
    out[key] = item;
  }
  return out as T;
}

function rowToRecord(row: Row, columns: readonly string[]): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (const column of columns) {
    const item = row[column];
    if (item !== null && item !== undefined) record[column] = typeof item === 'bigint' ? Number(item) : item;
  }
  return record;
}

function groupBy<T extends Row>(rows: T[], key: string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = String(row[key]);
    const list = groups.get(id) ?? [];
    list.push(row);
    groups.set(id, list);
  }
  return groups;
}

function hasColumn(db: Database, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Row[];
  return rows.some((row) => row.name === column);
}

/** Keep only allowlisted public schema fields on a builder record. */
export function sanitizeBuilder(builder: BuilderRecord): BuilderRecord {
  const src = builder as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of PUBLIC_BUILDER_KEYS) {
    if (src[key] !== undefined) out[key] = src[key];
  }
  return out as unknown as BuilderRecord;
}

/** Keep only allowlisted public schema fields on a variant record. */
export function sanitizeVariant(variant: VariantRecord): VariantRecord {
  const src = variant as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of PUBLIC_VARIANT_KEYS) {
    if (src[key] !== undefined) out[key] = src[key];
  }
  return out as unknown as VariantRecord;
}

/** Keep only allowlisted public schema fields on a detail model record. */
export function sanitizeDetailModel(model: DetailModel): DetailModel {
  const src = model as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of PUBLIC_MODEL_KEYS) {
    if (src[key] === undefined) continue;
    if (key === 'variants' && Array.isArray(src[key])) {
      out[key] = (src[key] as VariantRecord[]).map(sanitizeVariant);
    } else {
      out[key] = src[key];
    }
  }
  return out as unknown as DetailModel;
}

function pickKeys<T extends object>(record: T, keys: readonly string[]): Record<string, unknown> {
  const src = record as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (src[key] !== undefined) out[key] = src[key];
  }
  return out;
}

function sanitizeSnapshotDimensions(dims: SnapshotDimensions): SnapshotDimensions {
  return pickKeys(dims, SNAPSHOT_DIMENSION_FIELDS) as SnapshotDimensions;
}

function sanitizeSnapshotVariant(variant: SnapshotVariant): SnapshotVariant {
  return {
    ...(pickKeys(variant, PUBLIC_SNAPSHOT_VARIANT_KEYS) as Omit<SnapshotVariant, 'dims'>),
    dims: sanitizeSnapshotDimensions(variant.dims ?? {}),
  };
}

function sanitizeRedirect(redirect: IdRedirect): IdRedirect {
  return pickKeys(redirect, PUBLIC_REDIRECT_KEYS) as unknown as IdRedirect;
}

/** Rebuild a client snapshot strictly from public schema allowlists at every level. */
export function sanitizeSnapshot(snapshot: CatalogSnapshotV1): CatalogSnapshotV1 {
  return {
    format: snapshot.format,
    version: snapshot.version,
    catalog_version: snapshot.catalog_version,
    generated_at: snapshot.generated_at,
    makes: snapshot.makes.map((make) => pickKeys(make, PUBLIC_SNAPSHOT_MAKE_KEYS) as unknown as SnapshotMake),
    models: snapshot.models.map((model) => {
      const base = pickKeys(model, PUBLIC_SNAPSHOT_MODEL_KEYS);
      base.dims = sanitizeSnapshotDimensions(model.dims ?? {});
      if (model.variants !== undefined) {
        base.variants = model.variants.map(sanitizeSnapshotVariant);
      }
      return base as unknown as SnapshotModel;
    }),
    redirects: snapshot.redirects.map(sanitizeRedirect),
  };
}

/** Rebuild a details archive strictly from public schema allowlists at every level. */
export function sanitizeDetails(details: CatalogDetailsV1): CatalogDetailsV1 {
  const makes: CatalogDetailsV1['makes'] = {};
  for (const [id, make] of Object.entries(details.makes)) {
    makes[id] = sanitizeBuilder(make);
  }
  const models: CatalogDetailsV1['models'] = {};
  for (const [id, model] of Object.entries(details.models)) {
    models[id] = sanitizeDetailModel(model);
  }
  return {
    format: details.format,
    version: details.version,
    catalog_version: details.catalog_version,
    generated_at: details.generated_at,
    makes,
    models,
    ...(details.redirects !== undefined ? { redirects: details.redirects.map(sanitizeRedirect) } : {}),
  };
}

/** Keep only public manifest fields (strip any non-public internal metadata). */
export function sanitizeManifest(manifest: ManifestV1 | Record<string, unknown>): Record<string, unknown> {
  const m = manifest as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ['format', 'version', 'schema_version', 'catalog_version', 'generated_at', 'content_hash', 'export_sha256', 'release_path', 'note', 'artifacts']) {
    if (m[key] !== undefined) out[key] = m[key];
  }
  if (m.counts && typeof m.counts === 'object' && !Array.isArray(m.counts)) {
    const counts = m.counts as Record<string, unknown>;
    const cleanCounts: Record<string, unknown> = {};
    for (const key of ['makes', 'models', 'variants', 'families', 'redirects']) {
      if (counts[key] !== undefined) cleanCounts[key] = counts[key];
    }
    out.counts = cleanCounts;
  }
  if (m.field_fill_rates && typeof m.field_fill_rates === 'object' && !Array.isArray(m.field_fill_rates)) {
    const rates = m.field_fill_rates as Record<string, unknown>;
    const cleanRates: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rates)) {
      if (PUBLIC_MODEL_KEYS.has(key)) cleanRates[key] = value;
    }
    out.field_fill_rates = cleanRates;
  }
  return out;
}

export interface CatalogMeta {
  schema_version: string;
  catalog_version: string;
  generated_at: string;
  [key: string]: string;
}

export interface CatalogDbContents {
  builders: BuilderFile[];
  redirects: IdRedirect[];
  meta: CatalogMeta;
  prefillHolds: PrefillHoldRecord[];
  modelGroups: ModelGroupRecord[];
}

/** Read public catalog records, redirects, and metadata from a catalog SQLite database. */
export function readCatalogDb(db: Database): CatalogDbContents {
  const all = (sql: string): Row[] => db.prepare(sql).all() as Row[];
  const meta = Object.fromEntries(all('SELECT key, value FROM catalog_meta').map((row) => [String(row.key), String(row.value)])) as CatalogMeta;
  const makeAliases = groupBy(all('SELECT * FROM make_aliases ORDER BY make_id, position'), 'make_id');
  const mics = groupBy(all('SELECT * FROM make_mic_codes ORDER BY make_id, position'), 'make_id');
  const modelAliases = groupBy(all('SELECT * FROM model_aliases ORDER BY model_id, position'), 'model_id');
  const variants = groupBy(all('SELECT * FROM variants ORDER BY model_id, position'), 'model_id');
  const modelsByMake = groupBy(all('SELECT * FROM models ORDER BY make_id, rowid'), 'make_id');

  const builders: BuilderFile[] = all('SELECT * FROM makes ORDER BY id').map((row) => {
    const builder = rowToRecord(row, ['id', ...BUILDER_COLUMNS]) as unknown as BuilderRecord;
    const aliases = (makeAliases.get(builder.id) ?? []).map((alias) => String(alias.alias));
    if (aliases.length > 0) builder.aliases = aliases;
    const codes = (mics.get(builder.id) ?? []).map((code) => String(code.mic));
    if (codes.length > 0) builder.mic_codes = codes;
    const categories = JSON.parse(String(row.vessel_categories ?? '[]')) as string[];
    if (categories.length > 0) builder.vessel_categories = categories;
    const models = (modelsByMake.get(builder.id) ?? []).map((modelRow) => {
      const model = rowToRecord(modelRow, ['id', ...MODEL_COLUMNS]) as unknown as ModelRecord;
      const aliasList = (modelAliases.get(model.id) ?? []).map((alias) => String(alias.alias));
      if (aliasList.length > 0) model.aliases = aliasList;
      const variantList = (variants.get(model.id) ?? []).map((variantRow) =>
        sanitizeVariant(rowToRecord(variantRow, ['id', ...VARIANT_COLUMNS]) as unknown as VariantRecord));
      if (variantList.length > 0) model.variants = variantList;
      return sanitizeDetailModel({ ...model, make_id: builder.id }) as unknown as ModelRecord;
    });
    return { schema_version: SCHEMA_VERSION, builder: sanitizeBuilder(builder), models };
  });

  const redirects = all('SELECT * FROM id_redirects ORDER BY entity, old_id').map((row) => ({
    entity: row.entity === 'make' ? 'make' : 'model',
    old_id: String(row.old_id),
    new_id: row.new_id === null ? null : String(row.new_id),
    reason: String(row.reason),
    redirected_at: String(row.redirected_at),
  }) satisfies IdRedirect);

  const hasHolds = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'prefill_holds'").length > 0;
  const holdRows = hasHolds ? all('SELECT model_id, variant_id, measurement FROM prefill_holds ORDER BY model_id, variant_id, measurement') : [];
  const holdIndex = new Map<string, PrefillHoldRecord>();
  for (const row of holdRows) {
    const modelId = String(row.model_id);
    const variantId = String(row.variant_id ?? '') || null;
    const key = `${modelId}\u0000${variantId ?? ''}`;
    const hold = holdIndex.get(key) ?? { model_id: modelId, variant_id: variantId, measurements: [] };
    hold.measurements.push(String(row.measurement) as PrefillMeasurement);
    holdIndex.set(key, hold);
  }
  const prefillHolds = [...holdIndex.values()].map((hold) => ({
    ...hold,
    measurements: PREFILL_MEASUREMENTS.filter((measurement) => hold.measurements.includes(measurement)),
  }));

  return { builders, redirects, meta, prefillHolds, modelGroups: readModelGroups(db) };
}

export function readModelGroups(db: Database): ModelGroupRecord[] {
  if (!hasColumn(db, 'models', 'group_id')) return [];
  const groups = new Map<string, ModelGroupRecord>();
  for (const row of db.prepare('SELECT id, make_id, group_id, group_label FROM models WHERE group_id IS NOT NULL ORDER BY group_id, rowid').all() as Row[]) {
    const groupId = String(row.group_id);
    let group = groups.get(groupId);
    if (!group) {
      group = {
        group_id: groupId,
        group_label: String(row.group_label ?? groupId),
        make_id: String(row.make_id),
        representative_id: null,
        member_ids: [],
      };
      groups.set(groupId, group);
    }
    group.member_ids.push(String(row.id));
  }
  return [...groups.values()];
}

function dimensionsOf(record: ModelRecord | VariantRecord): SnapshotDimensions {
  const source = record as unknown as Record<string, unknown>;
  const dims: Record<string, unknown> = {};
  for (const field of SNAPSHOT_DIMENSION_FIELDS) {
    const value = source[field];
    if (present(value)) dims[field] = value;
  }
  if (typeof dims.air_draft_ft === 'number' && dims.air_draft_mm === undefined) {
    dims.air_draft_mm = feetToMm(dims.air_draft_ft);
  }
  return dims as SnapshotDimensions;
}

/** Build public client snapshot and details projections from database contents. */
export function projectFromDb(contents: CatalogDbContents): { snapshot: CatalogSnapshotV1; details: CatalogDetailsV1 } {
  const holds = new Map<string, PrefillMeasurement[]>();
  for (const hold of contents.prefillHolds) {
    if (hold.measurements.length === 0) continue;
    const key = hold.variant_id ? `${hold.model_id}\u0000${hold.variant_id}` : hold.model_id;
    holds.set(key, [...hold.measurements]);
  }
  const groups = new Map<string, ModelGroupRecord>();
  for (const group of contents.modelGroups) {
    for (const memberId of group.member_ids) groups.set(memberId, group);
  }

  const sortedBuilders = [...contents.builders].sort((a, b) => a.builder.id.localeCompare(b.builder.id));
  const makes: SnapshotMake[] = sortedBuilders.map(({ builder }) => compactObject<SnapshotMake>({
    id: builder.id,
    name: builder.name,
    aliases: builder.aliases,
    mic_codes: builder.mic_codes,
    country: builder.country,
    status: builder.status,
  }));

  const detailModels: DetailModel[] = [];
  for (const file of sortedBuilders) {
    for (const model of file.models) {
      detailModels.push(sanitizeDetailModel({ ...model, make_id: file.builder.id }));
    }
  }
  detailModels.sort((a, b) =>
    a.make_id.localeCompare(b.make_id)
    || naturalCompare(a.model, b.model)
    || (a.first_year ?? 0) - (b.first_year ?? 0)
    || a.id.localeCompare(b.id));

  const models: SnapshotModel[] = detailModels.map((model) => {
    const variants: SnapshotVariant[] = (model.variants ?? []).map((variant) => ({
      ...compactObject<Omit<SnapshotVariant, 'dims'>>({
        id: variant.id,
        name: variant.name,
        variant_type: variant.variant_type,
        first_year: variant.first_year,
        last_year: variant.last_year,
      }),
      dims: dimensionsOf(variant),
      ...compactObject<Pick<SnapshotVariant, 'prefill_holds'>>({ prefill_holds: holds.get(`${model.id}\u0000${variant.id}`) }),
    }));
    return compactObject<SnapshotModel>({
      id: model.id,
      make_id: model.make_id,
      family: model.family,
      model: model.model,
      full_name: model.full_name,
      aliases: model.aliases,
      vessel_type: model.vessel_type,
      hull_configuration: model.hull_configuration,
      first_year: model.first_year,
      last_year: model.last_year,
      dims: dimensionsOf(model),
      prefill_holds: holds.get(model.id),
      variants,
      group_id: groups.get(model.id)?.group_id,
      group_label: groups.get(model.id)?.group_label,
    });
  });

  const sortedRedirects = [...contents.redirects].sort((a, b) => a.entity.localeCompare(b.entity) || a.old_id.localeCompare(b.old_id));
  const generatedAt = contents.meta.generated_at ?? new Date().toISOString();
  const contentHash = sha256(JSON.stringify({ makes, models, redirects: sortedRedirects, details: detailModels }));
  const catalogVersion = contents.meta.catalog_version
    ?? `${generatedAt.slice(0, 10).replace(/-/g, '.')}-${sha256(JSON.stringify({ content: contentHash, generated_at: generatedAt })).slice(0, 12)}`;

  const snapshot: CatalogSnapshotV1 = {
    format: 'vessel-catalog.snapshot',
    version: 1,
    catalog_version: catalogVersion,
    generated_at: generatedAt,
    makes,
    models,
    redirects: sortedRedirects,
  };
  const details: CatalogDetailsV1 = {
    format: 'vessel-catalog.details',
    version: 1,
    catalog_version: catalogVersion,
    generated_at: generatedAt,
    makes: Object.fromEntries(sortedBuilders.map(({ builder }) => [builder.id, sanitizeBuilder(builder)])),
    models: Object.fromEntries(detailModels.map((model) => [model.id, model])),
    redirects: sortedRedirects,
  };
  return { snapshot, details };
}

/**
 * FTS5 MATCH expression: every query token as a prefix term, or the whole query as a prefix of
 * a compact key (`cdory`, `r31cb`). Tokens contain only [a-z0-9.] so quoting is safe.
 */
export function ftsQuery(query: string): string | null {
  const tokens = tokenize(query);
  if (tokens.length === 0) return null;
  const terms = tokens.map((token) => `"${token}"*`).join(' AND ');
  return `(${terms}) OR (compact_keys : "${tokens.join('')}"*)`;
}

export interface FtsSearchOptions {
  limit?: number;
  makeId?: string | null;
  vesselType?: string | null;
  minLoaFt?: number | null;
  maxLoaFt?: number | null;
  simplify?: boolean;
}

export interface FtsHit {
  id: string;
  make_id: string;
  make_name: string;
  model: string;
  family: string | null;
  full_name: string | null;
  vessel_type: string;
  first_year: number | null;
  last_year: number | null;
  loa_ft: number | null;
  rank: number;
  group_id: string | null;
  group_label: string | null;
  grouped_count?: number;
  group_members?: { id: string; name: string }[];
}

function toHit(row: Row): FtsHit {
  return {
    id: String(row.id),
    make_id: String(row.make_id),
    make_name: String(row.make_name),
    model: String(row.model),
    family: row.family === null ? null : String(row.family),
    full_name: row.full_name === null ? null : String(row.full_name),
    vessel_type: String(row.vessel_type),
    first_year: row.first_year === null ? null : Number(row.first_year),
    last_year: row.last_year === null ? null : Number(row.last_year),
    loa_ft: row.loa_ft === null ? null : Number(row.loa_ft),
    rank: Number(row.rank),
    group_id: row.group_id === null || row.group_id === undefined ? null : String(row.group_id),
    group_label: row.group_label === null || row.group_label === undefined ? null : String(row.group_label),
  };
}

export function simplifyFtsHits(
  hits: readonly FtsHit[],
  query: string,
  limit: number,
  makeAliases?: ReadonlyMap<string, readonly string[]>,
): FtsHit[] {
  const key = (hit: FtsHit): string | null => (hit.group_id ? `${hit.make_id}\u0000${hit.vessel_type}\u0000${hit.group_id}` : null);
  const groups = new Map<string, FtsHit[]>();
  for (const hit of hits) {
    const k = key(hit);
    if (k) groups.set(k, [...(groups.get(k) ?? []), hit]);
  }
  const out: FtsHit[] = [];
  const done = new Set<FtsHit>();
  for (const hit of hits) {
    if (out.length >= limit) break;
    if (done.has(hit)) continue;
    const k = key(hit);
    const members = k ? (groups.get(k) ?? []).filter((member) => !done.has(member)) : [];
    if (members.length <= 1) {
      done.add(hit);
      out.push(hit);
      continue;
    }
    for (const member of members) done.add(member);
    const makeNames = [hit.make_name, ...(makeAliases?.get(hit.make_id) ?? [])];
    const flags = exactTrimFlags(query, makeNames, hit.group_label, members.map((member) => ({ model: member.model, fullName: member.full_name })));
    for (const member of members.filter((_, index) => flags[index])) if (out.length < limit) out.push(member);
    const rest = members.filter((_, index) => !flags[index]);
    const head = rest[0];
    if (!head || out.length >= limit) continue;
    out.push(rest.length > 1
      ? { ...head, grouped_count: rest.length, group_members: rest.map((member) => ({ id: member.id, name: member.model })) }
      : head);
  }
  return out;
}

function loadMakeAliasesForHits(db: Database, hits: readonly FtsHit[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const makeIds = [...new Set(hits.filter((hit) => hit.group_id).map((hit) => hit.make_id))];
  if (makeIds.length === 0) return map;
  const stmt = db.prepare('SELECT alias FROM make_aliases WHERE make_id = ?');
  for (const makeId of makeIds) {
    const rows = stmt.all(makeId) as Record<string, unknown>[];
    if (rows.length > 0) map.set(makeId, rows.map((row) => String(row.alias)));
  }
  return map;
}

/**
 * BM25-ranked full-text search (model and alias columns weigh most). An empty query with at
 * least one filter lists the filtered models (rank 0) in display-name order; an empty query
 * without filters returns nothing.
 */
export function ftsSearch(db: Database, query: string, options: FtsSearchOptions = {}): FtsHit[] {
  const match = ftsQuery(query);
  const requested = Math.min(100, Math.max(1, Math.floor(options.limit ?? 10)));
  const limit = options.simplify ? null : requested;
  const groupColumns = hasColumn(db, 'models', 'group_id') ? 'm.group_id, m.group_label' : 'NULL AS group_id, NULL AS group_label';
  const finish = (hits: FtsHit[]): FtsHit[] => (options.simplify
    ? simplifyFtsHits(hits, query, requested, loadMakeAliasesForHits(db, hits))
    : hits.slice(0, requested));
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  if (match) {
    where.push('models_fts MATCH ?');
    params.push(match);
  }
  if (options.makeId) {
    where.push('m.make_id = ?');
    params.push(options.makeId);
  }
  if (options.vesselType) {
    where.push('m.vessel_type = ?');
    params.push(options.vesselType);
  }
  const bounds: string[] = [];
  const boundParams: SQLInputValue[] = [];
  if (options.minLoaFt != null) {
    bounds.push('{loa} >= ?');
    boundParams.push(options.minLoaFt);
  }
  if (options.maxLoaFt != null) {
    bounds.push('{loa} <= ?');
    boundParams.push(options.maxLoaFt);
  }
  if (bounds.length > 0) {
    const within = (column: string): string => bounds.map((bound) => bound.replace('{loa}', column)).join(' AND ');
    where.push(`((m.loa_ft IS NOT NULL AND ${within('m.loa_ft')})
      OR EXISTS (SELECT 1 FROM variants v WHERE v.model_id = m.id AND v.loa_ft IS NOT NULL AND ${within('v.loa_ft')}))`);
    params.push(...boundParams, ...boundParams);
  }
  if (!match) {
    if (where.length === 0) return [];
    const rows = db.prepare(`
      SELECT m.id, m.make_id, k.name AS make_name, m.model, m.family, m.full_name, m.vessel_type,
             m.first_year, m.last_year, m.loa_ft, 0.0 AS rank, ${groupColumns}
      FROM models m
      JOIN makes k ON k.id = m.make_id
      WHERE ${where.join(' AND ')}`).all(...params) as Row[];
    const display = (hit: FtsHit): string => hit.full_name ?? `${hit.make_name} ${hit.model}`;
    return finish(rows.map(toHit)
      .sort((a, b) => naturalCompare(display(a), display(b))
        || (a.first_year ?? Number.MAX_SAFE_INTEGER) - (b.first_year ?? Number.MAX_SAFE_INTEGER)
        || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
  }
  if (limit !== null) params.push(limit);
  const rows = db.prepare(`
    SELECT m.id, m.make_id, k.name AS make_name, m.model, m.family, m.full_name, m.vessel_type,
           m.first_year, m.last_year, m.loa_ft,
           bm25(models_fts, 0.0, 2.0, 10.0, 4.0, 6.0, 8.0) AS rank, ${groupColumns}
    FROM models_fts
    JOIN models m ON m.id = models_fts.model_id
    JOIN makes k ON k.id = m.make_id
    WHERE ${where.join(' AND ')}
    ORDER BY rank, length(m.model), m.model, m.id${limit === null ? '' : '\n    LIMIT ?'}`).all(...params) as Row[];
  return finish(rows.map(toHit));
}
