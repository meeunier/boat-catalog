#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { publishToR2, rollbackR2Release, type R2PublishConfig } from './publish-r2.js';
import type { CatalogChangelog, DatasetLicense } from './public-types.js';
import { exportStaticRelease } from './static-export.js';
import { readPublicExport, validateDisclosureTerms, verifyPublicExport, verifyPublicRelease } from './verify-public-release.js';


const commandOptions: Record<string, { flags: string[]; values: string[] }> = {
  export: {
    flags: [],
    values: ['--release-dir', '--out', '--changelog', '--license-id', '--license-url', '--license-file', '--notices-file', '--disclosure-rules'],
  },
  verify: { flags: [], values: ['--release-dir', '--disclosure-rules'] },
  r2: { flags: ['--dry-run'], values: ['--export-dir', '--disclosure-rules', '--concurrency'] },
  rollback: { flags: ['--dry-run'], values: ['--version'] },
};

function validateArgs(command: string, args: readonly string[]): void {
  if (!Object.hasOwn(commandOptions, command)) throw new Error(`Unknown command "${command}". Run with --help for usage.`);
  const { flags, values } = commandOptions[command]!;
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const name = args[index]!;
    if (seen.has(name)) throw new Error(`Repeated option ${name}`);
    seen.add(name);
    if (flags.includes(name)) continue;
    if (!values.includes(name)) throw new Error(`Unknown option ${name} for ${command}`);
    readFlag(args, name);
    index++;
  }
}

function readFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  const value = args[idx + 1];
  if (!value || value.startsWith('--')) throw new Error(`Missing value for ${name}`);
  return value;
}

function requireFlag(args: readonly string[], name: string): string {
  const value = readFlag(args, name);
  if (!value) throw new Error(`Expected ${name}`);
  return value;
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8')) as unknown;
}

function disclosureTerms(args: readonly string[], required = false): string[] {
  const file = required ? requireFlag(args, '--disclosure-rules') : readFlag(args, '--disclosure-rules');
  return file ? validateDisclosureTerms(readJson(file)) : [];
}

function datasetLicense(args: readonly string[]): DatasetLicense | undefined {
  const id = readFlag(args, '--license-id');
  const url = readFlag(args, '--license-url');
  const licenseFile = readFlag(args, '--license-file');
  const noticeFile = readFlag(args, '--notices-file');
  if (!id && !url && !licenseFile && !noticeFile) return undefined;
  if (!id || !url || !licenseFile) throw new Error('Dataset terms require --license-id, --license-url and --license-file together');
  return {
    id,
    url,
    text: readFileSync(licenseFile, 'utf8'),
    ...(noticeFile ? { notices: readFileSync(noticeFile, 'utf8') } : {}),
  };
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
  const concurrency = Number(readFlag(args, '--concurrency') ?? 32);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 128) {
    throw new Error('--concurrency must be an integer between 1 and 128');
  }
  return { endpoint, bucket, accessKeyId, secretAccessKey, concurrency, dryRun };
}

function report(result: unknown): void {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write([
      'Usage:',
      '  boat-catalog-publish export --release-dir <compiled> --out <new-dir> --changelog <json>',
      '    [--license-id <id> --license-url <url> --license-file <file> [--notices-file <file>]] [--disclosure-rules <json>]',
      '  boat-catalog-publish verify --release-dir <version-dir> [--disclosure-rules <json>]',
      '  boat-catalog-publish r2 --export-dir <export-root> --disclosure-rules <json> [--dry-run] [--concurrency 32]',
      '  boat-catalog-publish rollback --version <catalog_version> [--dry-run]',
      '',
    ].join('\n'));
    return;
  }
  if (args.includes('--include-sqlite') || args.includes('--force')) {
    throw new Error('Public exports exclude SQLite and immutable releases cannot be overwritten');
  }
  validateArgs(command, args);

  if (command === 'export') {
    const license = datasetLicense(args);
    const terms = disclosureTerms(args);
    const result = exportStaticRelease({
      releaseDir: requireFlag(args, '--release-dir'),
      outDir: requireFlag(args, '--out'),
      changelog: readJson(requireFlag(args, '--changelog')) as CatalogChangelog,
      ...(license ? { datasetLicense: license } : {}),
    });
    verifyPublicExport(result.objects, { disclosureTerms: terms });
    report({ event: 'export_verified', ...result, objects: undefined });
    return;
  }

  if (command === 'verify') {
    const manifest = verifyPublicRelease(requireFlag(args, '--release-dir'), {
      disclosureTerms: disclosureTerms(args),
    });
    report({ event: 'verified', catalogVersion: manifest.catalog_version, exportSha256: manifest.export_sha256, datasetLicense: manifest.dataset_license.id });
    return;
  }

  if (command === 'r2') {
    const objects = readPublicExport(requireFlag(args, '--export-dir'));
    const config = r2ConfigFromEnv(args);
    const result = await publishToR2(objects, { ...config, disclosureTerms: disclosureTerms(args, true) });
    report({ event: result.dryRun ? 'verified_dry_run' : 'published', ...result });
    return;
  }

  if (command === 'rollback') {
    const result = await rollbackR2Release(requireFlag(args, '--version'), r2ConfigFromEnv(args, true));
    report({ event: args.includes('--dry-run') ? 'verified_rollback_target' : 'rolled_back', ...result });
    return;
  }
}

main().catch((error) => {
  process.stderr.write(`boat-catalog-publish: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
