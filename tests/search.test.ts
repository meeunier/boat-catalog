import type { CatalogSnapshotV1, SnapshotModel } from '@boat-catalog/schema';
import { applyCatalogDimensions, createVesselCatalog, decodeHin, naturalCompare } from '@boat-catalog/search';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { golden, ROOT } from './helpers.js';

function snapshot(partial: Partial<CatalogSnapshotV1>): CatalogSnapshotV1 {
  return {
    format: 'vessel-catalog.snapshot', version: 1, catalog_version: 'test', generated_at: '2026-11-28T00:00:00Z',
    makes: [], models: [], redirects: [], ...partial,
  };
}

const formSnapshot = snapshot({
  makes: [
    { id: 'make-a', name: 'Bélanger Boats', aliases: ['BB'] },
    { id: 'make-b', name: 'Example Boats' },
  ],
  models: [
    { id: 'model-401', make_id: 'make-a', model: 'Cruiser 40.1', vessel_type: 'power', dims: { loa_ft: 40, beam_ft: 12 },
      variants: [
        { id: 'deep', name: 'Deep keel', dims: {} },
        { id: 'shoal', name: 'Shoal keel', dims: { draft_max_ft: 4 } },
      ] },
    { id: 'model-40', make_id: 'make-a', model: 'Cruiser 40', vessel_type: 'power', dims: { loa_ft: 40, beam_ft: 12, draft_max_ft: 5 } },
    { id: 'model-50', make_id: 'make-a', model: 'Cruiser 50', vessel_type: 'power', dims: {} },
    { id: 'other-40', make_id: 'make-b', model: 'Cruiser 40', vessel_type: 'power', dims: {} },
  ],
});

describe('Boat form search and prefill', () => {
  const catalog = createVesselCatalog(formSnapshot);
  const selection = { makeId: 'make-a', modelId: 'model-40' };

  test('make selection limits suggestions and exact model numbers rank first', () => {
    assert.deepEqual(catalog.searchMakes('  Belanger ').map(({ id, name }) => ({ id, name })), [{ id: 'make-a', name: 'Bélanger Boats' }]);
    assert.deepEqual(catalog.searchMakes('bb').map((make) => make.id), catalog.searchMakes('Belanger').map((make) => make.id));
    assert.deepEqual(catalog.searchModels('make-a', 'cruiser 40').map((model) => model.id), ['model-40', 'model-401']);
    assert.deepEqual(catalog.searchModels('make-a', 'cruiser 401'), []);
    assert.deepEqual(catalog.searchModels('unknown', 'cruiser 40'), []);
  });

  test('only a compatible selection resolves', () => {
    assert.equal(catalog.resolveDimensions(selection)?.loaFt, 40);
    assert.equal(catalog.resolveDimensions({ ...selection, makeId: 'make-b' }), null);
    assert.equal(catalog.resolveDimensions({ ...selection, variantId: 'shoal' }), null);
    assert.equal(catalog.resolveDimensions({ ...selection, modelId: 'unlisted' }), null);
  });

  test('an unresolved variant leaves variant-dependent fields for direct entry', () => {
    const unresolved = catalog.resolveDimensions({ ...selection, modelId: 'model-401' });
    assert.equal(unresolved?.variantRequired, true);
    assert.deepEqual(unresolved?.unresolvedFields, ['draft']);
    assert.equal(unresolved?.draftFt, null);
    assert.equal(unresolved?.loaFt, 40);
    assert.equal(catalog.resolveDimensions({ ...selection, modelId: 'model-401', variantId: 'shoal' })?.draftFt, 4);
    const partial = catalog.resolveDimensions({ ...selection, modelId: 'model-401', variantId: 'deep' });
    assert.deepEqual(applyCatalogDimensions({}, partial).draftFt, { value: null, source: 'empty' });
  });

  test('changing a suggestion clears stale values and preserves typed values', () => {
    const initial = applyCatalogDimensions({}, catalog.resolveDimensions(selection));
    initial.loaFt = { value: 43, source: 'entered' };
    const next = catalog.resolveDimensions({ ...selection, modelId: 'model-401', variantId: 'shoal' });
    assert.deepEqual(applyCatalogDimensions(initial, next), {
      loaFt: { value: 43, source: 'entered' },
      beamFt: { value: 12, source: 'catalog' },
      draftFt: { value: 4, source: 'catalog' },
    });
  });
});

describe('createVesselCatalog validation', () => {
  test('rejects malformed snapshots', () => {
    assert.throws(() => createVesselCatalog({ format: 'other' } as unknown as CatalogSnapshotV1), /Unsupported catalog snapshot/);
    assert.throws(() => createVesselCatalog(snapshot({ makes: [{ id: 'a', name: 'A' }, { id: 'a', name: 'B' }] })), /Duplicate make ID/);
    assert.throws(() => createVesselCatalog(snapshot({ models: [{ id: 'm', make_id: 'missing', model: 'M', vessel_type: 'power', dims: {} }] })), /Unknown make/);
    assert.throws(() => createVesselCatalog(snapshot({
      makes: [{ id: 'a', name: 'A' }],
      models: [{ id: 'm', make_id: 'a', model: 'M', vessel_type: 'power', dims: {}, variants: [{ id: 'v', name: 'V', dims: {} }, { id: 'v', name: 'W', dims: {} }] }],
    })), /Duplicate variant ID/);
  });

  test('limits are clamped to 1..100', () => {
    const catalog = createVesselCatalog(golden<CatalogSnapshotV1>('catalog.snapshot.json'));
    assert.equal(catalog.searchAll('sundancer', { limit: 0 }).length, 1);
    assert.equal(catalog.searchAll('sundancer', { limit: 1e9 }).length, 3);
  });
});

describe('portability', () => {
  test('compiled search package has no runtime imports outside itself', () => {
    const dist = join(ROOT, 'packages', 'search', 'dist');
    for (const name of readdirSync(dist).filter((file) => file.endsWith('.js'))) {
      const source = readFileSync(join(dist, name), 'utf8');
      const specifiers = [...source.matchAll(/(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)]
        .map((match) => match[1] ?? match[2] ?? '');
      for (const specifier of specifiers) assert.ok(specifier.startsWith('./'), `${name} imports ${specifier}`);
      assert.doesNotMatch(source, /\brequire\(|\bprocess\.|\bBuffer\b|\bIntl\./, `${name} uses a Node or Intl global`);
    }
    const manifest = JSON.parse(readFileSync(join(ROOT, 'packages', 'search', 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    assert.deepEqual(Object.keys(manifest.dependencies ?? {}), ['@boat-catalog/schema'], 'only the type-only schema package');
  });

  test('natural ordering is locale independent', () => {
    const names = ['Sundancer 3200', 'Sundancer 320', 'sundancer 260', 'Bénéteau 40', 'Beneteau 4'];
    assert.deepEqual([...names].sort(naturalCompare), ['Beneteau 4', 'Bénéteau 40', 'sundancer 260', 'Sundancer 320', 'Sundancer 3200']);
  });

  test('decodeHin works without a catalog', () => {
    const result = decodeHin('ABC12345D404', { currentYear: 2026 });
    assert.equal(result.valid, true);
    assert.equal(result.make, null);
  });
});

describe('scale', () => {
  test('5,000-model catalog answers global queries quickly', () => {
    const makes = Array.from({ length: 125 }, (_, index) => ({ id: `make-${index}`, name: `Builder ${index} Yachts` }));
    const models: SnapshotModel[] = [];
    for (let index = 0; index < 5000; index++) {
      models.push({ id: `model-${index}`, make_id: `make-${index % 125}`, family: `Series ${index % 17}`, model: `Series ${index % 17} ${20 + (index % 40)}.${index % 3}`, vessel_type: 'power', dims: { loa_ft: 20 + (index % 40) } });
    }
    const catalog = createVesselCatalog(snapshot({ makes, models }));
    const queries = ['builder 7 series 3 2', 'series 12 45', 'yachts', '45.1', 'builder 99'];
    const started = performance.now();
    for (let round = 0; round < 20; round++) for (const query of queries) catalog.searchAll(query);
    const perQuery = (performance.now() - started) / (20 * queries.length);
    assert.ok(perQuery < 50, `average ${perQuery.toFixed(2)} ms per query`);
    const hits = catalog.searchAll('builder 7 series 3');
    const exact = hits.filter((hit) => hit.makeId === 'make-7' && hit.family === 'Series 3');
    assert.ok(exact.length > 0);
    assert.deepEqual(hits.slice(0, exact.length), exact, 'make- and family-qualified matches rank first');
  });
});
