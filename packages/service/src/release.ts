import type { CatalogDetailsV1, CatalogSnapshotV1, ManifestV1 } from '@boat-catalog/schema';
import { createVesselCatalog, type VesselCatalog } from '@boat-catalog/search';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants, gunzipSync, gzipSync } from 'node:zlib';
import {
  ARTIFACTS, CURRENT_LINK, openDatabase, projectFromDb, readCatalogDb, sanitizeDetails, sanitizeManifest,
  sanitizeSnapshot, sha256, sleepSync, type Database,
} from './sqlite.js';

export interface Artifact {
  name: string;
  contentType: string;
  sha256: string;
  bytes: number;
  /**
   * The verified bytes, pinned in memory at startup. A release rebuilt into the same directory
   * while the service runs never changes what is served under this artifact's ETag.
   */
  body: Buffer;
  /** For gzip artifacts: the decompressed JSON, served when a client cannot accept compression. */
  decoded?: Buffer;
  /** SHA-256 of `decoded`, the identity representation's ETag. */
  decodedSha256?: string;
  /** For gzip JSON artifacts: Brotli-compressed representation for `Accept-Encoding: br`. */
  brotli?: Buffer;
  /** SHA-256 of `brotli`, the Brotli representation's ETag. */
  brotliSha256?: string;
}

export interface LoadedRelease {
  catalog: VesselCatalog;
  snapshot: CatalogSnapshotV1;
  details: CatalogDetailsV1;
  manifest: ManifestV1 | Record<string, unknown>;
  artifacts: Map<string, Artifact>;
  /** Open read-only database for the FTS5 engine, when one was loaded. */
  db: Database | null;
  loadedAt: Date;
  source: { dbPath: string | null; releaseDir: string | null; originUrl: string | null };
  close(): void;
}

export interface LoadReleaseOptions {
  /** Compiled `vessel-catalog.sqlite`. */
  dbPath?: string | null;
  /** Directory holding `catalog.v1.json.gz`, `details.v1.json.gz` and optionally the manifest and SQLite file. */
  releaseDir?: string | null;
  /** Called after each attempt resolves the directory it reads, with that directory and the attempt number (tests). */
  afterResolve?: (readDir: string, attempt: number) => void;
}

export class ReleaseIntegrityError extends Error {
  override name = 'ReleaseIntegrityError';
}

/** A legacy top-level read that `<dir>/current` appeared during; `loadRelease` retries through `current`. */
export class ReleaseRaceError extends ReleaseIntegrityError {
  override name = 'ReleaseRaceError';
}

export function compressBrotli(data: Buffer): Buffer {
  return brotliCompressSync(data, {
    params: {
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
      [zlibConstants.BROTLI_PARAM_QUALITY]: 6,
    },
  });
}

function gzipArtifact(name: string, gz: Buffer, decoded: Buffer, precomputedBr?: Buffer): Artifact {
  const brotli = precomputedBr ?? compressBrotli(decoded);
  return {
    name,
    contentType: 'application/gzip',
    sha256: sha256(gz),
    bytes: gz.length,
    body: gz,
    decoded,
    decodedSha256: sha256(decoded),
    brotli,
    brotliSha256: sha256(brotli),
  };
}

function brotliArtifact(name: string, br: Buffer): Artifact {
  return {
    name,
    contentType: 'application/octet-stream',
    sha256: sha256(br),
    bytes: br.length,
    body: br,
  };
}

/**
 * Open the pinned SQLite bytes from a private copy, so the FTS engine reads exactly the
 * database that is served and checked against the manifest, whatever later happens to the
 * original file. The copy is removed on close.
 */
export function openPinnedDatabase(bytes: Buffer): { db: Database; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'vessel-catalog-db-'));
  const remove = (): void => rmSync(dir, { recursive: true, force: true });
  try {
    const path = join(dir, ARTIFACTS.sqlite);
    writeFileSync(path, bytes);
    const db = openDatabase(path, { readOnly: true });
    let disposed = false;
    return {
      db,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        db.close();
        remove();
      },
    };
  } catch (error) {
    remove();
    throw error;
  }
}

export interface ReleaseBuffersInput {
  catalogGz: Buffer;
  detailsGz: Buffer;
  /** Skip checking `detailsGz` against `manifest.artifacts` when details were synthesized locally from SQLite. */
  detailsSynthesized?: boolean;
  catalogBr?: Buffer | null;
  detailsBr?: Buffer | null;
  sqliteBytes?: Buffer | null;
  manifest: ManifestV1 | Record<string, unknown>;
  source: { dbPath: string | null; releaseDir: string | null; originUrl: string | null };
}

/**
 * Verify, sanitize, and materialize an in-memory `LoadedRelease` from raw release buffers.
 * Shared by local filesystem loading and remote CDN/R2 origin loading.
 */
export function buildLoadedReleaseFromBuffers(input: ReleaseBuffersInput): LoadedRelease {
  // Verify raw artifact checksums BEFORE decompressing or opening SQLite.
  const declared = (input.manifest as Partial<ManifestV1>).artifacts ?? {};
  const checkRaw = (name: string, bytes: Buffer | null | undefined): void => {
    if (!bytes) return;
    const expected = declared[name];
    if (!expected) return;
    const actual = sha256(bytes);
    if (expected.sha256 !== actual) {
      throw new ReleaseIntegrityError(`${name} checksum ${actual} does not match manifest ${expected.sha256}`);
    }
  };
  checkRaw(ARTIFACTS.catalog, input.catalogGz);
  if (!input.detailsSynthesized) checkRaw(ARTIFACTS.details, input.detailsGz);
  // Only trust precomputed `.br` buffers when explicitly declared in the manifest (and verified).
  const verifiedCatalogBr = input.catalogBr && declared['catalog.v1.json.br'] ? input.catalogBr : null;
  const verifiedDetailsBr = input.detailsBr && !input.detailsSynthesized && declared['details.v1.json.br'] ? input.detailsBr : null;
  checkRaw('catalog.v1.json.br', verifiedCatalogBr);
  checkRaw('details.v1.json.br', verifiedDetailsBr);
  checkRaw(ARTIFACTS.sqlite, input.sqliteBytes);

  const pinned = input.sqliteBytes ? openPinnedDatabase(input.sqliteBytes) : null;
  const db = pinned?.db ?? null;
  try {
    const catalogJson = gunzipSync(input.catalogGz);
    const detailsJson = gunzipSync(input.detailsGz);
    if (verifiedCatalogBr && !brotliDecompressSync(verifiedCatalogBr).equals(catalogJson)) {
      throw new ReleaseIntegrityError('catalog.v1.json.br does not decompress to catalog.v1.json.gz');
    }
    if (verifiedDetailsBr && !brotliDecompressSync(verifiedDetailsBr).equals(detailsJson)) {
      throw new ReleaseIntegrityError('details.v1.json.br does not decompress to details.v1.json.gz');
    }

    const rawSnapshot = JSON.parse(catalogJson.toString('utf8')) as CatalogSnapshotV1;
    const rawDetails = JSON.parse(detailsJson.toString('utf8')) as CatalogDetailsV1;

    const artifacts = new Map<string, Artifact>();
    const catalogArt = gzipArtifact(ARTIFACTS.catalog, input.catalogGz, catalogJson, verifiedCatalogBr ?? undefined);
    const detailsArt = gzipArtifact(ARTIFACTS.details, input.detailsGz, detailsJson, verifiedDetailsBr ?? undefined);
    artifacts.set(ARTIFACTS.catalog, catalogArt);
    if (!input.detailsSynthesized) {
      artifacts.set(ARTIFACTS.details, detailsArt);
      if (detailsArt.brotli) artifacts.set('details.v1.json.br', brotliArtifact('details.v1.json.br', detailsArt.brotli));
    }
    if (catalogArt.brotli) artifacts.set('catalog.v1.json.br', brotliArtifact('catalog.v1.json.br', catalogArt.brotli));

    if (input.sqliteBytes) {
      artifacts.set(ARTIFACTS.sqlite, {
        name: ARTIFACTS.sqlite,
        contentType: 'application/vnd.sqlite3',
        sha256: sha256(input.sqliteBytes),
        bytes: input.sqliteBytes.length,
        body: input.sqliteBytes,
      });
    }

    verifyManifestIntegrity(input.manifest, rawSnapshot, rawDetails, artifacts);

    const cleanSnapshot = sanitizeSnapshot(rawSnapshot);
    const cleanDetails = sanitizeDetails(rawDetails);
    const cleanManifest = sanitizeManifest(input.manifest);

    const catalog = createVesselCatalog(cleanSnapshot);
    return {
      catalog,
      snapshot: cleanSnapshot,
      details: cleanDetails,
      manifest: cleanManifest,
      artifacts,
      db,
      loadedAt: new Date(),
      source: input.source,
      close: () => pinned?.dispose(),
    };
  } catch (error) {
    pinned?.dispose();
    throw error;
  }
}

function verifyManifestIntegrity(
  manifest: ManifestV1 | Record<string, unknown>,
  snapshot: CatalogSnapshotV1,
  details: CatalogDetailsV1,
  artifacts: ReadonlyMap<string, Artifact>,
): void {
  const declared = (manifest as Partial<ManifestV1>).artifacts ?? {};
  for (const [name, artifact] of artifacts) {
    const expected = declared[name];
    if (expected && expected.sha256 !== artifact.sha256) {
      throw new ReleaseIntegrityError(`${name} checksum ${artifact.sha256} does not match manifest ${expected.sha256}`);
    }
  }
  if (typeof manifest.catalog_version === 'string' && manifest.catalog_version !== snapshot.catalog_version) {
    throw new ReleaseIntegrityError(`manifest catalog_version ${manifest.catalog_version} does not match snapshot ${snapshot.catalog_version}`);
  }
  if (typeof manifest.catalog_version === 'string' && details.catalog_version && manifest.catalog_version !== details.catalog_version) {
    throw new ReleaseIntegrityError(`manifest catalog_version ${manifest.catalog_version} does not match details ${details.catalog_version}`);
  }
}

/** Attempts and backoff for a release directory read that races a publisher. */
const LOAD_ATTEMPTS = 4;
const LOAD_RETRY_MS = 25;

interface ReadDir {
  path: string;
  /** True when `path` is a generation `current` resolved to: it always holds all four artifacts. */
  generation: boolean;
}

/**
 * The directory to read a release from: the immutable generation `<dir>/current` points at,
 * resolved once per attempt so every artifact comes from the same release, or `dir` itself for
 * a release built before generations existed. A `current` link whose generation was pruned
 * after it was read raises `ENOENT`, which `loadRelease` retries.
 */
function resolveReleaseDir(dir: string): ReadDir {
  const current = join(dir, CURRENT_LINK);
  return currentExists(dir) ? { path: realpathSync(current), generation: true } : { path: dir, generation: false };
}

function currentExists(dir: string): boolean {
  try {
    lstatSync(join(dir, CURRENT_LINK));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function retryable(error: unknown): boolean {
  // A truncated or replaced file can also fail to gunzip or parse.
  return error instanceof ReleaseIntegrityError || error instanceof SyntaxError
    || (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
    || (error as NodeJS.ErrnoException | null)?.code === 'Z_BUF_ERROR'
    || (error as NodeJS.ErrnoException | null)?.code === 'Z_DATA_ERROR';
}

/**
 * Load a release into memory. With a release directory, the gzip snapshots are served
 * verbatim and checked against `manifest.v1.json`, all read from the generation that
 * `<releaseDir>/current` points at when present. A read that fails its checksum or parse, or
 * finds a file missing (`ENOENT`: a publisher replaced the release, or pruned the resolved
 * generation, mid-read), is attempted up to four times, 25 ms apart, resolving `current` again
 * each time, before the error is raised. A legacy read of the top-level files (no `current` when
 * the attempt began) is discarded and retried when `current` exists after it, because a first
 * publisher may have replaced files during the read. With only a database, the snapshots are
 * rebuilt from its tables. Either way all lookups run against the in-memory SDK; the database
 * (when present) also powers the FTS5 search engine.
 */
export function loadRelease(options: LoadReleaseOptions): LoadedRelease {
  if (!options.releaseDir) return loadReleaseOnce(options, null);
  for (let attempt = 1; ; attempt++) {
    try {
      const readDir = resolveReleaseDir(options.releaseDir);
      options.afterResolve?.(readDir.path, attempt);
      const loaded = loadReleaseOnce(options, readDir);
      if (!readDir.generation && currentExists(options.releaseDir)) {
        loaded.close();
        throw new ReleaseRaceError(`${CURRENT_LINK} appeared in ${options.releaseDir} during a legacy read`);
      }
      return loaded;
    } catch (error) {
      if (attempt >= LOAD_ATTEMPTS || !retryable(error)) throw error;
      sleepSync(LOAD_RETRY_MS);
    }
  }
}

function loadReleaseOnce(options: LoadReleaseOptions, readDir: ReadDir | null): LoadedRelease {
  const releaseDir = readDir?.path ?? null;
  if (readDir?.generation && releaseDir && !existsSync(releaseDir)) {
    throw Object.assign(new Error(`Release generation disappeared: ${releaseDir}`), { code: 'ENOENT' });
  }
  const strictGeneration = (readDir?.generation ?? false) && !basename(releaseDir ?? '').startsWith('legacy-');
  const present = (name: string): boolean => releaseDir !== null && (strictGeneration || existsSync(join(releaseDir, name)));
  const releaseDb = releaseDir && present(ARTIFACTS.sqlite) ? join(releaseDir, ARTIFACTS.sqlite) : null;
  const dbPath = options.dbPath || releaseDb;
  const hasSnapshots = present(ARTIFACTS.catalog);
  if (!hasSnapshots && !dbPath) {
    if (readDir?.generation) {
      throw new ReleaseRaceError(`Release generation pruned during load: ${releaseDir}`);
    }
    throw new Error(`No catalog found: set VESSEL_CATALOG_RELEASE_DIR to a directory containing ${ARTIFACTS.catalog}, VESSEL_CATALOG_DB to a ${ARTIFACTS.sqlite} file, or VESSEL_CATALOG_ORIGIN_URL to a CDN origin`);
  }
  if (dbPath && dbPath !== releaseDb && !existsSync(dbPath)) throw new Error(`Catalog database not found: ${dbPath}`);

  const dbBytes = dbPath ? readFileSync(dbPath) : null;

  if (hasSnapshots && releaseDir) {
    const catalogGz = readFileSync(join(releaseDir, ARTIFACTS.catalog));
    const catalogBrPath = join(releaseDir, 'catalog.v1.json.br');
    const catalogBr = existsSync(catalogBrPath) ? readFileSync(catalogBrPath) : null;
    const detailsBrPath = join(releaseDir, 'details.v1.json.br');
    const detailsBr = existsSync(detailsBrPath) ? readFileSync(detailsBrPath) : null;

    let detailsGz: Buffer;
    let detailsSynthesized = false;
    if (present(ARTIFACTS.details)) {
      detailsGz = readFileSync(join(releaseDir, ARTIFACTS.details));
    } else if (dbBytes) {
      const pinned = openPinnedDatabase(dbBytes);
      try {
        const contents = readCatalogDb(pinned.db);
        const projectedDetails = projectFromDb(contents).details;
        detailsGz = gzipSync(Buffer.from(JSON.stringify(projectedDetails)), { level: 9 });
        detailsSynthesized = true;
      } finally {
        pinned.dispose();
      }
    } else if (readDir?.generation) {
      throw new ReleaseRaceError(`${ARTIFACTS.details} disappeared from generation ${releaseDir}`);
    } else {
      throw new Error(`${ARTIFACTS.details} is missing from ${releaseDir}`);
    }

    const manifestPath = join(releaseDir, ARTIFACTS.manifest);
    const manifest: ManifestV1 | Record<string, unknown> = present(ARTIFACTS.manifest)
      ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as ManifestV1)
      : (() => {
          const catalogSnapshot = JSON.parse(gunzipSync(catalogGz).toString('utf8')) as CatalogSnapshotV1;
          return { format: 'vessel-catalog.manifest', version: 1, catalog_version: catalogSnapshot.catalog_version, generated_at: catalogSnapshot.generated_at, artifacts: {} };
        })();

    return buildLoadedReleaseFromBuffers({
      catalogGz,
      detailsGz,
      detailsSynthesized,
      catalogBr,
      detailsBr,
      sqliteBytes: dbBytes,
      manifest,
      source: { dbPath: dbPath ?? null, releaseDir: options.releaseDir || null, originUrl: null },
    });
  }

  // Database-only mode: project clean JSON snapshots from SQLite tables.
  const pinned = openPinnedDatabase(dbBytes!);
  try {
    const contents = readCatalogDb(pinned.db);
    const projection = projectFromDb(contents);
    const catalogJson = Buffer.from(JSON.stringify(projection.snapshot));
    const detailsJson = Buffer.from(JSON.stringify(projection.details));
    const catalogGz = gzipSync(catalogJson, { level: 9 });
    const detailsGz = gzipSync(detailsJson, { level: 9 });
    const manifest: Record<string, unknown> = {
      format: 'vessel-catalog.manifest',
      version: 1,
      catalog_version: projection.snapshot.catalog_version,
      generated_at: projection.snapshot.generated_at,
      note: 'Synthesised by the service from the database; manifest.v1.json was not loaded.',
      artifacts: {},
    };
    pinned.dispose();
    return buildLoadedReleaseFromBuffers({
      catalogGz,
      detailsGz,
      sqliteBytes: dbBytes,
      manifest,
      source: { dbPath: dbPath ?? null, releaseDir: null, originUrl: null },
    });
  } catch (error) {
    pinned.dispose();
    throw error;
  }
}
