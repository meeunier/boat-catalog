#!/usr/bin/env node
import { createServer } from './server.js';

/**
 * Environment:
 *   VESSEL_CATALOG_RELEASE_DIR  directory with catalog.v1.json.gz, details.v1.json.gz, manifest.v1.json
 *   VESSEL_CATALOG_DB           compiled vessel-catalog.sqlite (enables the fts engine)
 *   PORT (default 8787), HOST (default 127.0.0.1; use 0.0.0.0 in containers)
 *   CORS_ORIGIN (default *), VESSEL_CATALOG_LOG=1 to log one JSON line per request
 */
function main(): void {
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? '127.0.0.1';
  const log = process.env.VESSEL_CATALOG_LOG === '1';
  const server = createServer({
    dbPath: process.env.VESSEL_CATALOG_DB ?? null,
    releaseDir: process.env.VESSEL_CATALOG_RELEASE_DIR ?? null,
    corsOrigin: process.env.CORS_ORIGIN ?? '*',
    ...(log ? { onRequest: (entry) => process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`) } : {}),
  });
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

try {
  main();
} catch (error) {
  process.stderr.write(`boat-catalog-service: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
