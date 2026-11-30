import { checkPlausibility, feetToMm, mmToFeet, parseLength, parseLengthRange, parseMassKg, parseVolumeLitres, type CatalogSnapshotV1, type ModelRecord } from '@boat-catalog/schema';
import { applyCatalogDimensions, compactKey, createVesselCatalog, tokenize, type FieldStates, type VesselCatalog } from '@boat-catalog/search';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { golden, pick } from './helpers.js';

interface Expect { ids?: string[]; first?: string; includes?: string[]; excludes?: string[]; empty?: boolean }

function catalogFor(file: { snapshot: string }): VesselCatalog {
  return createVesselCatalog(golden<CatalogSnapshotV1>(file.snapshot));
}

describe('golden: normalization', () => {
  const file = golden<{ cases: { input: string; tokens: string[]; compact: string }[] }>('normalization.json');
  for (const item of file.cases) {
    test(JSON.stringify(item.input), () => {
      assert.deepEqual(tokenize(item.input), item.tokens);
      assert.equal(compactKey(item.input), item.compact);
    });
  }
});

describe('golden: search', () => {
  const file = golden<{ snapshot: string; cases: { name: string; call: string; args: unknown[]; expect: Expect }[] }>('search.json');
  const catalog = catalogFor(file);
  for (const item of file.cases) {
    test(item.name, () => {
      const fn = (catalog as unknown as Record<string, (...args: unknown[]) => { id?: string; family?: string }[]>)[item.call];
      assert.ok(fn, `unknown call ${item.call}`);
      const results = fn(...item.args);
      const ids = results.map((result) => result.id ?? result.family ?? '');
      const { expect } = item;
      if (expect.empty) assert.deepEqual(ids, []);
      if (expect.ids) assert.deepEqual(ids, expect.ids);
      if (expect.first) assert.equal(ids[0], expect.first);
      for (const id of expect.includes ?? []) assert.ok(ids.includes(id), `${id} missing from ${ids.join(', ')}`);
      for (const id of expect.excludes ?? []) assert.ok(!ids.includes(id), `${id} unexpectedly in ${ids.join(', ')}`);
    });
  }
});

describe('golden: dimensions', () => {
  const file = golden<{
    snapshot: string;
    resolve: { name: string; selection: { makeId?: string; modelId: string; variantId?: string }; expect: Record<string, unknown> | null }[];
    apply: { name: string; fields: FieldStates; suggestion: Record<string, unknown> | null; options?: { fields: string[] }; expect: Record<string, unknown> }[];
  }>('dimensions.json');
  const catalog = catalogFor(file);
  for (const item of file.resolve) {
    test(`resolve: ${item.name}`, () => {
      const result = catalog.resolveDimensions(item.selection);
      if (item.expect === null) assert.equal(result, null);
      else assert.deepEqual(pick(result, item.expect), item.expect);
    });
  }
  for (const item of file.apply) {
    test(`apply: ${item.name}`, () => {
      assert.deepEqual(applyCatalogDimensions(item.fields, item.suggestion, item.options ?? {}), item.expect);
    });
  }
});

describe('golden: redirects', () => {
  const file = golden<{ snapshot: string; cases: { id: string; entity: 'make' | 'model'; expect: Record<string, unknown> }[] }>('redirects.json');
  const catalog = catalogFor(file);
  for (const item of file.cases) {
    test(`${item.entity} ${item.id}`, () => {
      assert.deepEqual(pick(catalog.resolveId(item.id, item.entity), item.expect), item.expect);
    });
  }
});

describe('golden: HIN', () => {
  const file = golden<{ snapshot: string; currentYear: number; cases: { hin: string; expect: Record<string, unknown> }[] }>('hin.json');
  const catalog = catalogFor(file);
  for (const item of file.cases) {
    test(item.hin, () => {
      assert.deepEqual(pick(catalog.decodeHin(item.hin, { currentYear: file.currentYear }), item.expect), item.expect);
    });
  }
});

describe('golden: units', () => {
  const file = golden<{
    length: { input: string; mm: number | null; ft?: number }[];
    lengthRange: { input: string; min: number | null; max?: number }[];
    mass: { input: string; kg: number | null }[];
    volume: { input: string; l: number | null }[];
    feetToMm: { ft: number; mm: number }[];
    mmToFeet: { mm: number; ft: number }[];
  }>('units.json');
  for (const item of file.length) {
    test(`length ${JSON.stringify(item.input)}`, () => {
      const parsed = parseLength(item.input);
      if (item.mm === null) assert.equal(parsed, null);
      else assert.deepEqual(parsed, { mm: item.mm, ft: item.ft });
    });
  }
  for (const item of file.lengthRange) {
    test(`range ${JSON.stringify(item.input)}`, () => {
      const parsed = parseLengthRange(item.input);
      if (item.min === null) assert.equal(parsed, null);
      else assert.deepEqual([parsed?.min.mm, parsed?.max.mm], [item.min, item.max]);
    });
  }
  for (const item of file.mass) test(`mass ${JSON.stringify(item.input)}`, () => assert.equal(parseMassKg(item.input), item.kg));
  for (const item of file.volume) test(`volume ${JSON.stringify(item.input)}`, () => assert.equal(parseVolumeLitres(item.input), item.l));
  for (const item of file.feetToMm) test(`feetToMm ${item.ft}`, () => assert.equal(feetToMm(item.ft), item.mm));
  for (const item of file.mmToFeet) test(`mmToFeet ${item.mm}`, () => assert.equal(mmToFeet(item.mm), item.ft));
});

describe('golden: plausibility', () => {
  const file = golden<{ cases: { name: string; record: Partial<ModelRecord>; errors: string[]; warnings: string[] }[] }>('plausibility.json');
  for (const item of file.cases) {
    test(item.name, () => {
      const issues = checkPlausibility(item.record as ModelRecord, { maxYear: 2028 });
      const codes = (severity: string) => issues.filter((issue) => issue.severity === severity).map((issue) => issue.code).sort();
      assert.deepEqual(codes('error'), [...item.errors].sort());
      assert.deepEqual(codes('warning'), [...item.warnings].sort());
    });
  }
});
