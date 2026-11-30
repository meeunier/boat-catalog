#!/usr/bin/env node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishToR2, rollbackR2Release, type R2PublishConfig } from './publish-r2.js';
import { exportStaticRelease } from './static-export.js';

function readFlag(args: readonly string[], name: string): string | null {
  const idx = args.indexOf(name);
  if (idx === -1) return null;
  const value = args[idx + 1];
  if (!value || value.startsWith('--')) throw new Error(`Missing value for ${name}`);
  return value;
}

function r2ConfigFromEnv(args: readonly string[], requireCredentialsOnDryRun = false): R2PublishConfig {
  const accountId = process.env.R2_ACCOUNT_ID?.trim();
  const endpoint = process.env.R2_ENDPOINT?.trim() || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '');
  const bucket = process.env.R2_BUCKET?.trim() || '';
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim() || '';
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim() || '';
  const dryRun = args.includes('--dry-run');
  if ((!dryRun || requireCredentialsOnDryRun) && (!endpoint || !bucket || !accessKeyId || !secretAccessKey)) {
    throw new Error('Set R2_ACCOUNT_ID (or R2_ENDPOINT), R2_BUCKET, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY');
  }
  const concurrencyArg = readFlag(args, '--concurrency');
  const concurrency = concurrencyArg ? Number(concurrencyArg) : 32;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 128) {
    throw new Error('--concurrency must be an integer between 1 and 128');
  }
  return {
    endpoint: endpoint || 'https://dry-run.invalid',
    bucket: bucket || 'dry-run',
    accessKeyId: accessKeyId || 'dry-run',
    secretAccessKey: secretAccessKey || 'dry-run',
    concurrency,
    dryRun,
    force: args.includes('--force'),
  };
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write([
      'Usage:',
      '  boat-catalog-publish export --release-dir <dir> --out <dir> [--include-sqlite]',
      '  boat-catalog-publish r2 --release-dir <dir> [--out <dir>] [--include-sqlite] [--dry-run] [--force] [--concurrency 32]',
      '  boat-catalog-publish rollback --version <catalog_version> [--dry-run]',
      '',
    ].join('\n'));
    return;
  }

  if (command === 'export') {
    const releaseDir = readFlag(args, '--release-dir');
    const outDir = readFlag(args, '--out');
    if (!releaseDir || !outDir) throw new Error('export requires --release-dir <dir> and --out <dir>');
    const result = exportStaticRelease({
      releaseDir,
      outDir,
      includeSqlite: args.includes('--include-sqlite'),
    });
    process.stdout.write(`${JSON.stringify({ event: 'exported', ...result, objects: undefined })}\n`);
    return;
  }

  if (command === 'r2') {
    const releaseDir = readFlag(args, '--release-dir');
    if (!releaseDir) throw new Error('r2 requires --release-dir <dir>');
    // Fail fast on missing credentials or invalid flags before exporting thousands of files.
    const config = r2ConfigFromEnv(args);
    const customOut = readFlag(args, '--out');
    const tempOut = customOut ? null : mkdtempSync(join(tmpdir(), 'boat-catalog-r2-'));
    try {
      const exported = exportStaticRelease({
        releaseDir,
        outDir: customOut ?? tempOut!,
        includeSqlite: args.includes('--include-sqlite'),
      });
      const published = await publishToR2(exported.objects, config);
      process.stdout.write(`${JSON.stringify({
        event: published.dryRun ? 'dry_run' : 'published',
        catalogVersion: exported.catalogVersion,
        releasePath: exported.releasePath,
        counts: exported.counts,
        ...published,
      })}\n`);
    } finally {
      if (tempOut) rmSync(tempOut, { recursive: true, force: true });
    }
    return;
  }

  if (command === 'rollback') {
    const version = readFlag(args, '--version');
    if (!version) throw new Error('rollback requires --version <catalog_version>');
    const result = await rollbackR2Release(version, r2ConfigFromEnv(args, true));
    process.stdout.write(`${JSON.stringify({ event: 'rolled_back', ...result })}\n`);
    return;
  }

  throw new Error(`Unknown command "${command}". Run with --help for usage.`);
}

main().catch((error) => {
  process.stderr.write(`boat-catalog-publish: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
