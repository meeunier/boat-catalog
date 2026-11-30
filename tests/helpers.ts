import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root (tests compile to dist-tests/, one level below the root). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const GOLDEN = join(ROOT, 'tests', 'golden');

export function readJsonFile<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export function golden<T>(name: string): T {
  return readJsonFile<T>(join(GOLDEN, name));
}

/** A temporary directory removed when the returned disposer runs. */
export function tempDir(prefix = 'vessel-catalog-test-'): { path: string; dispose: () => void } {
  const path = mkdtempSync(join(tmpdir(), prefix));
  return { path, dispose: () => rmSync(path, { recursive: true, force: true }) };
}

/** Deep subset check: every key in `expected` must equal the same key in `actual`. */
export function pick(actual: unknown, expected: unknown): unknown {
  if (expected === null || typeof expected !== 'object' || Array.isArray(expected)) return actual;
  if (actual === null || typeof actual !== 'object') return actual;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(expected)) {
    out[key] = pick((actual as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key]);
  }
  return out;
}
