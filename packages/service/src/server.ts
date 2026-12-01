import { VESSEL_TYPES, type VesselType } from '@boat-catalog/schema';
import {
  MAX_LIMIT, resolveSearchOptions, SEARCH_MODES,
  type ModelSuggestion, type SearchMode, type VariantSearchMode,
} from '@boat-catalog/search';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { loadRelease, type Artifact, type LoadedRelease, type LoadReleaseOptions } from './release.js';
import { ARTIFACTS, ftsSearch, sha256 } from './sqlite.js';

export interface ServiceOptions extends LoadReleaseOptions {
  /** A release loaded by the caller (takes precedence over `dbPath` / `releaseDir`). */
  release?: LoadedRelease;
  /** `Access-Control-Allow-Origin` value. Default `*` (the catalog is public reference data). */
  corsOrigin?: string;
  /** Called once per request after the response finishes. */
  onRequest?: (entry: RequestLogEntry) => void;
}

export interface RequestLogEntry {
  method: string;
  path: string;
  status: number;
  durationMs: number;
}

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

const ALLOWED_METHODS = 'GET, HEAD, OPTIONS';
const ID_PATTERN = /^[A-Za-z0-9._-]{1,200}$/;
const MAX_QUERY_LENGTH = 200;
const API_CACHE = 'public, max-age=60';
const SNAPSHOT_CACHE = 'public, max-age=60, must-revalidate';
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';

function parseLimit(params: URLSearchParams, fallback = 10): number {
  const raw = params.get('limit');
  if (raw === null || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new HttpError(400, 'invalid_parameter', 'limit must be a positive integer');
  const limit = Number(raw);
  if (limit < 1 || limit > MAX_LIMIT) throw new HttpError(400, 'invalid_parameter', `limit must be between 1 and ${MAX_LIMIT}`);
  return limit;
}

function parseText(params: URLSearchParams, name: string): string {
  const value = params.get(name) ?? '';
  if (value.length > MAX_QUERY_LENGTH) throw new HttpError(400, 'invalid_parameter', `${name} must be at most ${MAX_QUERY_LENGTH} characters`);
  return value;
}

/** Optional boolean query flag: `1`/`true`/`yes` -> true, `0`/`false`/`no` -> false, absent/empty -> undefined. */
function parseOptionalFlag(params: URLSearchParams, name: string): boolean | undefined {
  const raw = params.get(name);
  if (raw === null || raw === '') return undefined;
  const value = raw.toLowerCase();
  if (value === '1' || value === 'true' || value === 'yes') return true;
  if (value === '0' || value === 'false' || value === 'no') return false;
  throw new HttpError(400, 'invalid_parameter', `${name} must be 1, true, 0 or false`);
}

function parseSearchMode(params: URLSearchParams): SearchMode | undefined {
  const raw = params.get('mode');
  if (raw === null || raw === '') return undefined;
  if ((SEARCH_MODES as readonly string[]).includes(raw)) return raw as SearchMode;
  throw new HttpError(400, 'invalid_parameter', `mode must be ${SEARCH_MODES.join(', ')}`);
}

function parseVariantsMode(params: URLSearchParams): VariantSearchMode | undefined {
  const raw = params.get('variants');
  if (raw === null || raw === '') return undefined;
  if (raw === 'none' || raw === 'inline') return raw;
  throw new HttpError(400, 'invalid_parameter', 'variants must be none or inline');
}

function parseSearchPresentation(params: URLSearchParams): {
  mode: SearchMode | undefined;
  simplify: boolean;
  variants: VariantSearchMode;
} {
  const mode = parseSearchMode(params);
  const simplify = parseOptionalFlag(params, 'simplify');
  const variants = parseVariantsMode(params);
  try {
    const resolved = resolveSearchOptions({
      ...(mode !== undefined ? { mode } : {}),
      ...(simplify !== undefined ? { simplify } : {}),
      ...(variants !== undefined ? { variants } : {}),
    });
    return { mode, ...resolved };
  } catch (error) {
    throw new HttpError(400, 'invalid_parameter', error instanceof Error ? error.message : String(error));
  }
}

function presentationResponseFields(presentation: {
  mode: SearchMode | undefined;
  simplify: boolean;
  variants: VariantSearchMode;
}): Record<string, unknown> {
  return {
    ...(presentation.mode ? { mode: presentation.mode } : {}),
    ...(presentation.simplify ? { simplify: true } : {}),
    ...(presentation.variants === 'inline' ? { variants: 'inline' } : {}),
  };
}

function parseLength(params: URLSearchParams, name: string): number | null {
  const raw = params.get(name);
  if (raw === null || raw === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1000) throw new HttpError(400, 'invalid_parameter', `${name} must be a number between 0 and 1000`);
  return value;
}

function parseTypes(params: URLSearchParams): VesselType[] | null {
  const raw = params.get('type');
  if (raw === null || raw === '') return null;
  const types = raw.split(',').map((type) => type.trim()).filter(Boolean);
  for (const type of types) {
    if (!(VESSEL_TYPES as readonly string[]).includes(type)) {
      throw new HttpError(400, 'invalid_parameter', `type "${type}" is not one of ${VESSEL_TYPES.join(', ')}`);
    }
  }
  return types as VesselType[];
}

function pathId(segment: string, label: string): string {
  let id: string;
  try {
    id = decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'invalid_parameter', `${label} is not valid percent-encoding`);
  }
  if (!ID_PATTERN.test(id)) throw new HttpError(400, 'invalid_parameter', `${label} must be 1-200 letters, digits, dots, underscores or hyphens`);
  return id;
}

/**
 * Quality value of `coding` in an `Accept-Encoding` header (RFC 9110 §12.5.3): an explicit
 * entry wins over `*`; a coding that is not listed and not covered by `*` is 0, except
 * `identity`, which is acceptable unless refused.
 */
export function encodingQuality(header: string | undefined, coding: string): number {
  if (header === undefined) return coding === 'identity' ? 1 : 0;
  let explicit: number | null = null;
  let wildcard: number | null = null;
  for (const part of header.split(',')) {
    const [name = '', ...params] = part.trim().toLowerCase().split(';').map((item) => item.trim());
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const match = /^q=([0-9.]+)$/.exec(param);
      if (match) q = Math.min(1, Math.max(0, Number(match[1]) || 0));
    }
    if (name === coding) explicit = q;
    else if (name === '*') wildcard = q;
  }
  if (explicit !== null) return explicit;
  if (wildcard !== null) return wildcard;
  return coding === 'identity' ? 1 : 0;
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((candidate) => candidate.trim().replace(/^W\//, '') === etag);
}

/** Create the request handler for a loaded release (useful for adapters and tests). */
export function createRequestHandler(release: LoadedRelease, options: Pick<ServiceOptions, 'corsOrigin' | 'onRequest'> = {}) {
  const corsOrigin = options.corsOrigin ?? '*';
  const startedAt = Date.now();
  const { catalog } = release;

  function baseHeaders(res: ServerResponse): void {
    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    if (corsOrigin !== '*') res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Expose-Headers', 'ETag, X-Catalog-Version, Content-Length');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Catalog-Version', catalog.version);
  }

  function sendJson(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, cache = API_CACHE): void {
    const payload = Buffer.from(JSON.stringify(body));
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (status === 200 && cache !== 'no-store') {
      const etag = `"${sha256(payload).slice(0, 32)}"`;
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', cache);
      if (etagMatches(req.headers['if-none-match'], etag)) {
        res.statusCode = 304;
        res.end();
        return;
      }
    } else {
      res.setHeader('Cache-Control', 'no-store');
    }
    res.statusCode = status;
    res.setHeader('Content-Length', payload.length);
    res.end(req.method === 'HEAD' ? undefined : payload);
  }

  function sendArtifact(req: IncomingMessage, res: ServerResponse, url: URL, artifact: Artifact, decode: boolean): void {
    // Decoded JSON supports three representations (br, gzip, identity), each with its own
    // strong ETag; raw `.gz`, `.br` and SQLite downloads have one. All bodies are pinned buffers.
    const header = req.headers['accept-encoding'];
    let encoding: 'br' | 'gzip' | null = null;
    let body = artifact.body;
    let hash = artifact.sha256;
    if (decode) {
      const brQ = artifact.brotli ? encodingQuality(header, 'br') : 0;
      const gzipQ = encodingQuality(header, 'gzip');
      const identityQ = encodingQuality(header, 'identity');
      if (brQ > 0 && brQ >= gzipQ && brQ >= identityQ) {
        encoding = 'br';
        body = artifact.brotli!;
        hash = artifact.brotliSha256 ?? sha256(body);
      } else if (gzipQ > 0 && gzipQ >= identityQ) {
        encoding = 'gzip';
        body = artifact.body;
        hash = artifact.sha256;
      } else {
        body = artifact.decoded!;
        hash = artifact.decodedSha256 ?? sha256(body);
      }
    }
    const etag = `"${hash}"`;
    // Immutable only for a URL pinned to the exact bytes served: `?v=` must equal the SHA-256 of
    // this representation (its ETag value). A catalog version does not pin bytes: a database-only
    // service rebuilds the JSON snapshots, and br, gzip and identity bodies differ.
    const immutable = url.searchParams.get('v') === hash;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', immutable ? IMMUTABLE_CACHE : SNAPSHOT_CACHE);
    if (decode) res.setHeader('Vary', corsOrigin === '*' ? 'Accept-Encoding' : 'Origin, Accept-Encoding');
    if (etagMatches(req.headers['if-none-match'], etag)) {
      res.statusCode = 304;
      res.end();
      return;
    }
    res.statusCode = 200;
    if (decode) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      if (encoding) res.setHeader('Content-Encoding', encoding);
    } else {
      res.setHeader('Content-Type', artifact.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${artifact.name}"`);
    }
    res.setHeader('Content-Length', body.length);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  function makeOr404(id: string) {
    const resolved = catalog.resolveId(id, 'make');
    const make = resolved.id ? catalog.getMake(resolved.id) : null;
    if (!make) throw new HttpError(resolved.status === 'tombstoned' ? 410 : 404, resolved.status === 'tombstoned' ? 'gone' : 'not_found', `make "${id}" ${resolved.status === 'tombstoned' ? 'was withdrawn' : 'was not found'}`);
    return { make: { id: make.id, name: make.name }, redirectedFrom: resolved.status === 'redirected' ? id : null };
  }

  function route(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const segments = url.pathname.split('/').filter(Boolean);
    const params = url.searchParams;
    if (segments[0] !== 'v1') throw new HttpError(404, 'not_found', `no route for ${url.pathname}`);
    const [, resource, id, sub, ...extra] = segments;
    if (extra.length > 0) throw new HttpError(404, 'not_found', `no route for ${url.pathname}`);

    if (resource === 'health' && !id) {
      sendJson(req, res, 200, {
        status: 'ok',
        catalogVersion: catalog.version,
        generatedAt: catalog.generatedAt,
        counts: catalog.counts,
        engines: { memory: true, fts: release.db !== null },
        startedAt: new Date(startedAt).toISOString(),
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      }, 'no-store');
      return;
    }
    if (resource === 'manifest' && !id) {
      sendJson(req, res, 200, release.manifest);
      return;
    }
    if (resource === 'makes') {
      if (!id) {
        const q = parseText(params, 'q');
        sendJson(req, res, 200, { query: q, results: catalog.searchMakes(q, { limit: parseLimit(params) }) });
        return;
      }
      const makeId = pathId(id, 'makeId');
      const { make, redirectedFrom } = makeOr404(makeId);
      if (sub === 'families') {
        const q = parseText(params, 'q');
        sendJson(req, res, 200, { make, redirectedFrom, query: q, results: catalog.searchFamilies(make.id, q, { limit: parseLimit(params, 50) }) });
        return;
      }
      if (sub === 'models') {
        const q = parseText(params, 'q');
        const family = parseText(params, 'family') || null;
        const presentation = parseSearchPresentation(params);
        const results = catalog.searchModels(make.id, q, {
          family,
          limit: parseLimit(params),
          simplify: presentation.simplify,
          variants: presentation.variants,
        });
        sendJson(req, res, 200, { make, redirectedFrom, query: q, family, ...presentationResponseFields(presentation), results });
        return;
      }
      throw new HttpError(404, 'not_found', `no route for ${url.pathname}`);
    }
    if (resource === 'search' && !id) {
      const q = parseText(params, 'q');
      const make = parseText(params, 'make') || null;
      if (!q.trim() && !make) throw new HttpError(400, 'invalid_parameter', 'q or make is required');
      const minLoaFt = parseLength(params, 'min_loa_ft');
      const maxLoaFt = parseLength(params, 'max_loa_ft');
      if (minLoaFt !== null && maxLoaFt !== null && minLoaFt > maxLoaFt) {
        throw new HttpError(400, 'invalid_parameter', 'min_loa_ft must not exceed max_loa_ft');
      }
      const types = parseTypes(params);
      const limit = parseLimit(params);
      const engine = params.get('engine') ?? 'memory';
      const presentation = parseSearchPresentation(params);
      let makeId: string | null = null;
      if (make) makeId = makeOr404(pathId(make, 'make')).make.id;
      let results: ModelSuggestion[];
      if (engine === 'memory') {
        results = catalog.searchAll(q, {
          makeId,
          vesselType: types,
          minLoaFt,
          maxLoaFt,
          limit,
          simplify: presentation.simplify,
          variants: presentation.variants,
        });
      } else if (engine === 'fts') {
        if (!release.db) throw new HttpError(400, 'engine_unavailable', 'the fts engine needs the SQLite database');
        if (types && types.length > 1) throw new HttpError(400, 'invalid_parameter', 'the fts engine accepts one type');
        if (presentation.variants === 'inline') {
          throw new HttpError(400, 'invalid_parameter', 'the fts engine does not support inline variants; use engine=memory');
        }
        results = ftsSearch(release.db, q, { makeId, vesselType: types?.[0] ?? null, minLoaFt, maxLoaFt, limit, simplify: presentation.simplify })
          .map((hit) => {
            const suggestion = catalog.describeModel(hit.id);
            if (!suggestion) return null;
            const grouped = hit.grouped_count
              ? { groupedCount: hit.grouped_count, groupLabel: hit.group_label, groupMembers: hit.group_members ?? [] }
              : {};
            return { ...suggestion, score: Math.round(-hit.rank * 1000) / 1000, ...grouped };
          })
          .filter((item): item is ModelSuggestion => item !== null);
      } else {
        throw new HttpError(400, 'invalid_parameter', 'engine must be memory or fts');
      }
      sendJson(req, res, 200, { query: q, engine, ...presentationResponseFields(presentation), results });
      return;
    }
    if (resource === 'models' && id && !sub) {
      const modelId = pathId(id, 'modelId');
      const resolved = catalog.resolveId(modelId, 'model');
      if (resolved.status === 'tombstoned') {
        throw new HttpError(410, 'gone', `model "${modelId}" was withdrawn`, { reason: resolved.reason });
      }
      const detail = resolved.id ? release.details.models[resolved.id] : undefined;
      if (!resolved.id || !detail) throw new HttpError(404, 'not_found', `model "${modelId}" was not found`);
      const variantParam = params.get('variant');
      const dimensions = catalog.resolveDimensions({ modelId: resolved.id, variantId: variantParam || null });
      if (!dimensions) throw new HttpError(404, 'not_found', `variant "${variantParam}" was not found for model "${resolved.id}"`);
      const make = catalog.getMake(detail.make_id);
      sendJson(req, res, 200, {
        catalogVersion: catalog.version,
        redirectedFrom: resolved.status === 'redirected' ? modelId : null,
        redirectChain: resolved.chain,
        make: make ? { id: make.id, name: make.name } : null,
        model: detail,
        dimensions,
        variants: catalog.listVariants(resolved.id).map((variant) => ({
          ...variant,
          dimensions: catalog.resolveDimensions({ modelId: resolved.id!, variantId: variant.id }),
        })),
      });
      return;
    }
    if (resource === 'hin' && id && !sub) {
      let hin: string;
      try {
        hin = decodeURIComponent(id);
      } catch {
        throw new HttpError(400, 'invalid_parameter', 'hin is not valid percent-encoding');
      }
      if (hin.length > 32) throw new HttpError(400, 'invalid_parameter', 'hin must be at most 32 characters');
      sendJson(req, res, 200, catalog.decodeHin(hin));
      return;
    }
    if (resource === 'snapshots' && id && !sub) {
      const decode = id === 'catalog.v1.json' || id === 'details.v1.json';
      const name = decode ? `${id}.gz` : id;
      const artifact = release.artifacts.get(name);
      if (!artifact || (decode && !artifact.decoded)) {
        throw new HttpError(404, 'not_found', `snapshot "${id}" is not available; known: ${[...release.artifacts.keys(), 'catalog.v1.json', 'details.v1.json'].join(', ')}`);
      }
      sendArtifact(req, res, url, artifact, decode);
      return;
    }
    throw new HttpError(404, 'not_found', `no route for ${url.pathname}`);
  }

  return function handle(req: IncomingMessage, res: ServerResponse): void {
    const started = process.hrtime.bigint();
    const method = req.method ?? 'GET';
    let path = req.url ?? '/';
    res.on('finish', () => {
      options.onRequest?.({ method, path, status: res.statusCode, durationMs: Number(process.hrtime.bigint() - started) / 1e6 });
    });
    baseHeaders(res);
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      path = url.pathname;
      if (method === 'OPTIONS') {
        res.statusCode = 204;
        res.setHeader('Access-Control-Allow-Methods', ALLOWED_METHODS);
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, If-None-Match');
        res.setHeader('Access-Control-Max-Age', '86400');
        res.setHeader('Allow', ALLOWED_METHODS);
        res.end();
        return;
      }
      if (method !== 'GET' && method !== 'HEAD') {
        res.setHeader('Allow', ALLOWED_METHODS);
        throw new HttpError(405, 'method_not_allowed', `${method} is not allowed; use GET`);
      }
      route(req, res, url);
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const httpError = error instanceof HttpError ? error : new HttpError(500, 'internal_error', 'internal server error');
      if (!(error instanceof HttpError)) process.emitWarning(`vessel-catalog-service: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      for (const header of ['ETag', 'Content-Encoding', 'Content-Disposition']) res.removeHeader(header);
      sendJson(req, res, httpError.status, { error: { status: httpError.status, code: httpError.code, message: httpError.message, ...httpError.extra } }, 'no-store');
    }
  };
}

/**
 * Create (but do not start) the HTTP server. Loads the release from `release`, or from
 * `dbPath` / `releaseDir`. Call `server.listen(port)`; closing the server closes the database.
 */
export function createServer(options: ServiceOptions = {}): Server & { release: LoadedRelease } {
  const release = options.release ?? loadRelease(options);
  const handlerOptions: Pick<ServiceOptions, 'corsOrigin' | 'onRequest'> = {};
  if (options.corsOrigin !== undefined) handlerOptions.corsOrigin = options.corsOrigin;
  if (options.onRequest !== undefined) handlerOptions.onRequest = options.onRequest;
  const server = createHttpServer(createRequestHandler(release, handlerOptions)) as Server & { release: LoadedRelease };
  server.keepAliveTimeout = 5000;
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.release = release;
  if (!options.release) server.on('close', () => release.close());
  return server;
}

export { ARTIFACTS };
