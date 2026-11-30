import type { CatalogDetailsV1, CatalogSnapshotV1, ManifestV1 } from '@boat-catalog/schema';
import { createVesselCatalog, type VesselCatalog } from '@boat-catalog/search';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  ARTIFACTS, CURRENT_LINK, openDatabase, projectFromDb, readCatalogDb, sanitizeDetailModel, sanitizeManifest,
  sha256, sleepSync, type Database,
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
  /** For gzip artifacts: the decompressed JSON, served when a client cannot accept gzip. */
  decoded?: Buffer;
  /** SHA-256 of `decoded`, the identity representation's ETag. */
  decodedSha256?: string;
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
  source: { dbPath: string | null; releaseDir: string | null };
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

function gzipArtifact(name: string, gz: Buffer, decoded: Buffer): Artifact {
  return { name, contentType: 'application/gzip', sha256: sha256(gz), bytes: gz.length, body: gz, decoded, decodedSha256: sha256(decoded) };
}

/**
 * Open the pinned SQLite bytes from a private copy, so the FTS engine reads exactly the
 * database that is served and checked against the manifest, whatever later happens to the
 * original file. The copy is removed on close.
 */
function openPinnedDatabase(bytes: Buffer): { db: Database; dispose: () => void } {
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
 * publisher may have replaced files during the read. With only a database, the snapshots are rebuilt from its
 * tables. Either way all lookups run against the in-memory SDK; the database (when present)
 * also powers the FTS5 search engine.
 */
export function loadRelease(options: LoadReleaseOptions): LoadedRelease {
  if (!options.releaseDir) return loadReleaseOnce(options, null);
  for (let attempt = 1; ; attempt++) {
    try {
      const readDir = resolveReleaseDir(options.releaseDir);
      options.afterResolve?.(readDir.path, attempt);
      const loaded = loadReleaseOnce(options, readDir);
      if (!readDir.generation && currentExists(options.releaseDir)) {
        // A publisher created `current` while the top-level files were read: reload through it.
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
  // A non-legacy generation holds every artifact, so each is read directly: a generation pruned
  // mid-load raises ENOENT (retried) instead of falling back to another source. A `legacy-`
  // generation may omit manifest.v1.json when snapshotting a manifest-less legacy directory.
  const strictGeneration = (readDir?.generation ?? false) && !basename(releaseDir ?? '').startsWith('legacy-');
  const present = (name: string): boolean => releaseDir !== null && (strictGeneration || existsSync(join(releaseDir, name)));
  const releaseDb = releaseDir && present(ARTIFACTS.sqlite) ? join(releaseDir, ARTIFACTS.sqlite) : null;
  const dbPath = options.dbPath || releaseDb;
  const hasSnapshots = present(ARTIFACTS.catalog);
  if (!hasSnapshots && !dbPath) {
    if (readDir?.generation) {
      throw new ReleaseRaceError(`Release generation pruned during load: ${releaseDir}`);
    }
    throw new Error(`No catalog found: set VESSEL_CATALOG_RELEASE_DIR to a directory containing ${ARTIFACTS.catalog} or VESSEL_CATALOG_DB to a compiled ${ARTIFACTS.sqlite}`);
  }
  if (dbPath && dbPath !== releaseDb && !existsSync(dbPath)) throw new Error(`Catalog database not found: ${dbPath}`);

  // Read the database once; that buffer is what is verified, queried and served.
  const dbBytes = dbPath ? readFileSync(dbPath) : null;
  const pinned = dbBytes ? openPinnedDatabase(dbBytes) : null;
  const db = pinned?.db ?? null;
  try {
    const artifacts = new Map<string, Artifact>();
    let snapshot: CatalogSnapshotV1;
    let details: CatalogDetailsV1;
    let manifest: ManifestV1 | Record<string, unknown>;

    if (hasSnapshots && releaseDir) {
      const catalogGz = readFileSync(join(releaseDir, ARTIFACTS.catalog));
      const catalogJson = gunzipSync(catalogGz);
      snapshot = JSON.parse(catalogJson.toString('utf8')) as CatalogSnapshotV1;
      artifacts.set(ARTIFACTS.catalog, gzipArtifact(ARTIFACTS.catalog, catalogGz, catalogJson));
      const detailsPath = join(releaseDir, ARTIFACTS.details);
      if (present(ARTIFACTS.details)) {
        const detailsGz = readFileSync(detailsPath);
        const detailsJson = gunzipSync(detailsGz);
        details = JSON.parse(detailsJson.toString('utf8')) as CatalogDetailsV1;
        artifacts.set(ARTIFACTS.details, gzipArtifact(ARTIFACTS.details, detailsGz, detailsJson));
      } else if (db) {
        const contents = readCatalogDb(db);
        details = projectFromDb(contents).details;
      } else if (readDir?.generation) {
        throw new ReleaseRaceError(`${ARTIFACTS.details} disappeared from generation ${releaseDir}`);
      } else {
        throw new Error(`${ARTIFACTS.details} is missing from ${releaseDir}`);
      }
      const manifestPath = join(releaseDir, ARTIFACTS.manifest);
      manifest = present(ARTIFACTS.manifest)
        ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as ManifestV1)
        : { format: 'vessel-catalog.manifest', version: 1, catalog_version: snapshot.catalog_version, generated_at: snapshot.generated_at, artifacts: {} };
    } else {
      const contents = readCatalogDb(db!);
      const projection = projectFromDb(contents);
      snapshot = projection.snapshot;
      details = projection.details;
      const catalogJson = Buffer.from(JSON.stringify(snapshot));
      const detailsJson = Buffer.from(JSON.stringify(details));
      artifacts.set(ARTIFACTS.catalog, gzipArtifact(ARTIFACTS.catalog, gzipSync(catalogJson, { level: 9 }), catalogJson));
      artifacts.set(ARTIFACTS.details, gzipArtifact(ARTIFACTS.details, gzipSync(detailsJson, { level: 9 }), detailsJson));
      manifest = {
        format: 'vessel-catalog.manifest',
        version: 1,
        catalog_version: snapshot.catalog_version,
        generated_at: snapshot.generated_at,
        note: 'Synthesised by the service from the database; manifest.v1.json was not loaded.',
        artifacts: {},
      };
    }
    if (dbBytes) {
      artifacts.set(ARTIFACTS.sqlite, {
        name: ARTIFACTS.sqlite,
        contentType: 'application/vnd.sqlite3',
        sha256: sha256(dbBytes),
        bytes: dbBytes.length,
        body: dbBytes,
      });
    }

    // Artifacts named in a compiled manifest must match it byte for byte.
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

    // Strip any non-public fields from in-memory details and manifest before serving.
    const cleanModels: CatalogDetailsV1['models'] = {};
    for (const [id, model] of Object.entries(details.models)) {
      cleanModels[id] = sanitizeDetailModel(model);
    }
    const cleanDetails: CatalogDetailsV1 = { ...details, models: cleanModels };
    const cleanManifest = sanitizeManifest(manifest);

    const catalog = createVesselCatalog(snapshot);
    return {
      catalog,
      snapshot,
      details: cleanDetails,
      manifest: cleanManifest,
      artifacts,
      db,
      loadedAt: new Date(),
      source: { dbPath: dbPath ?? null, releaseDir: options.releaseDir || null },
      close: () => pinned?.dispose(),
    };
  } catch (error) {
    pinned?.dispose();
    throw error;
  }
}
