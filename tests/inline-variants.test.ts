import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createVesselCatalog, type CatalogSnapshotV1 } from '@boat-catalog/search';

const snapshot: CatalogSnapshotV1 = {
  format: 'vessel-catalog.snapshot',
  version: 1,
  catalog_version: 'inline-example',
  generated_at: '2026-11-30T00:00:00Z',
  redirects: [],
  makes: [{ id: 'example', name: 'Example' }, { id: 'other', name: 'Other' }],
  models: [
    {
      id: 'example-30',
      make_id: 'example',
      family: 'Coastal',
      model: '30',
      group_id: 'example-30-series',
      group_label: 'Example 30',
      vessel_type: 'sail',
      prefill_holds: ['beam'],
      dims: { loa_ft: 30, beam_ft: 10, draft_max_ft: 5.25 },
      variants: [
        { id: 'twin', name: 'Twin-keel', dims: { draft_max_ft: 3.5 } },
        { id: 'shoal', name: 'Example 30 Shoal draft', dims: { loa_ft: 31, draft_max_ft: 4.3 } },
        { id: 'rig', name: '30 Tall rig', dims: {} },
      ],
    },
    {
      id: 'example-30-mk-ii',
      make_id: 'example',
      family: 'Ocean',
      model: '30 Mk II',
      group_id: 'example-30-series',
      group_label: 'Example 30',
      vessel_type: 'sail',
      dims: { loa_ft: 30 },
      variants: [{ id: 'shoal', name: 'Shoal draft', dims: { draft_max_ft: 4.1 } }],
    },
    {
      id: 'other-30',
      make_id: 'other',
      model: '30',
      vessel_type: 'power',
      dims: { loa_ft: 30 },
      variants: [{ id: 'outboard', name: '30 hp outboard', dims: {} }],
    },
  ],
};

describe('Inline variant search', () => {
  const catalog = createVesselCatalog(snapshot);
  const inline = { variants: 'inline' } as const;

  test('returns the base and its individually selectable configurations', () => {
    const all = catalog.searchAll('Example 30', inline).filter((row) => row.id === 'example-30');
    assert.equal(all[0]?.displayName, 'Example 30');
    assert.equal(all[0]?.variantId, undefined);
    assert.deepEqual(new Set(all.slice(1).map((row) => row.displayName)), new Set([
      'Example 30 Twin-keel', 'Example 30 Shoal draft', 'Example 30 Tall rig',
    ]));
    const scoped = catalog.searchModels('example', '30', { ...inline, family: 'Coastal' });
    assert.deepEqual(new Set(scoped.map((row) => row.variantId)), new Set([undefined, 'shoal', 'twin', 'rig']));
    assert.deepEqual(catalog.searchAll('Example 30', { ...inline, limit: 2 }), catalog.searchAll('Example 30', inline).slice(0, 2));
  });

  test('finds a named configuration directly and resolves its eligible dimensions', () => {
    const [shoal] = catalog.searchAll('Example 30 shoal draft', inline);
    assert.equal(shoal?.id, 'example-30');
    assert.equal(shoal.variantId, 'shoal');
    assert.equal(shoal.variantName, 'Example 30 Shoal draft');
    assert.equal(shoal.loaFt, 31);
    assert.equal(shoal.beamFt, null);
    assert.equal(shoal.draftFt, 4.3);
    const dims = catalog.resolveDimensions({ modelId: shoal.id, variantId: shoal.variantId });
    assert.equal(dims?.draftFt, shoal.draftFt);
    assert.equal(dims?.variantRequired, false);
    assert.equal(catalog.searchModels('example', '30 twin keel', inline)[0]?.variantId, 'twin');
    assert.equal(catalog.searchAll('Example 30 shol draft', inline)[0]?.variantId, 'shoal');
    assert.equal(catalog.searchAll('Other 30 hp outboard', inline)[0]?.displayName, 'Other 30 30 hp outboard');
  });

  test('keeps make-only searches and empty make listings focused on base models', () => {
    for (const query of ['Example', 'Exam', 'Exampel']) {
      assert.deepEqual(catalog.searchAll(query, inline), catalog.searchAll(query), query);
    }
    assert.deepEqual(catalog.searchAll('', { ...inline, makeId: 'example' }), catalog.searchAll('', { makeId: 'example' }));
    assert.deepEqual(catalog.searchModels('example', '', inline), catalog.searchModels('example'));
  });

  test('uses each row’s effective length and inherited make and vessel type', () => {
    const rows = catalog.searchAll('30', { ...inline, makeId: 'example', vesselType: 'sail', minLoaFt: 31 });
    assert.deepEqual(rows.map((row) => [row.id, row.variantId]), [['example-30', 'shoal']]);
    assert.equal(catalog.searchAll('30', { ...inline, makeId: 'example', vesselType: 'power' }).length, 0);
    assert.equal(catalog.searchAll('30', { makeId: 'example', minLoaFt: 31 })[0]?.id, 'example-30');
  });

  test('keeps model grouping and defaults independent of inline rows', () => {
    const defaults = catalog.searchAll('Example 30', { simplify: true, makeId: 'example' });
    assert.deepEqual(defaults, catalog.searchAll('Example 30', { simplify: true, makeId: 'example', variants: 'none' }));
    assert.equal(defaults[0]?.groupedCount, 2);
    assert.ok(defaults.every((row) => !Object.hasOwn(row, 'variantId') && !Object.hasOwn(row, 'variantName')));

    const grouped = catalog.searchAll('Example 30', { ...inline, simplify: true, makeId: 'example' });
    assert.deepEqual(grouped.filter((row) => row.variantId === undefined), defaults);
    const shoals = grouped.filter((row) => row.variantId === 'shoal');
    assert.deepEqual(shoals.map((row) => row.id), ['example-30', 'example-30-mk-ii']);
    assert.ok(shoals.every((row) => row.groupMembers === undefined));
  });
});
