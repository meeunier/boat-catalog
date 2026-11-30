#!/usr/bin/env node
import { loadRemoteRelease } from './remote.js';
import { createServer } from './server.js';

/**
 * Environment:
 *   VESSEL_CATALOG_ORIGIN_URL   CDN/R2 origin URL serving manifest.v1.json and release artifacts
 *   VESSEL_CATALOG_RELEASE_DIR  local directory with catalog.v1.json.gz, details.v1.json.gz, manifest.v1.json
 *   VESSEL_CATALOG_DB           local vessel-catalog.sqlite (enables the fts engine)
 *   VESSEL_CATALOG_SKIP_SQLITE  set to 1 to skip SQLite when loading from VESSEL_CATALOG_ORIGIN_URL
 *   PORT (default 8787), HOST (default 127.0.0.1; use 0.0.0.0 in containers)
 *   CORS_ORIGIN (default *), VESSEL_CATALOG_LOG=1 to log one JSON line per request
 */
async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? '127.0.0.1';
  const log = process.env.VESSEL_CATALOG_LOG === '1';
  const originUrl = process.env.VESSEL_CATALOG_ORIGIN_URL?.trim() || null;

  const release = originUrl
    ? await loadRemoteRelease({
        originUrl,
        includeSqlite: process.env.VESSEL_CATALOG_SKIP_SQLITE !== '1',
      })
    : undefined;

  const server = createServer({
    ...(release ? { release } : {
      dbPath: process.env.VESSEL_CATALOG_DB ?? null,
      releaseDir: process.env.VESSEL_CATALOG_RELEASE_DIR ?? null,
    }),
    corsOrigin: process.env.CORS_ORIGIN ?? '*',
    ...(log ? { onRequest: (entry) => process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`) } : {}),
  });
  if (release) server.on('close', () => release.close());

  server.listen(port, host, () => {
    const { catalog, source } = server.release;
    process.stdout.write(`${JSON.stringify({
      event: 'listening', host, port, catalogVersion: catalog.version, counts: catalog.counts, source,
    })}\n`);
  });
  const shutdown = (signal: string): void => {
    process.stdout.write(`${JSON.stringify({ event: 'shutdown', signal })}\n`);
    server.close(() => process.exit(0));
    server.closeAllConnections();
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  process.stderr.write(`boat-catalog-service: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
