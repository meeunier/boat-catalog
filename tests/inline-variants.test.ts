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
    {
      id: 'rival-example-30',
      make_id: 'other',
      model: 'Example 30',
      vessel_type: 'power',
      dims: { loa_ft: 30 },
    },
  ],
};

describe('Inline variant search', () => {
  const catalog = createVesselCatalog(snapshot);
  const inline = { variants: 'inline' } as const;

  test('returns the base and its individually selectable configurations clustered together', () => {
    const all = catalog.searchAll('Example 30', inline);
    assert.equal(all[0]?.id, 'example-30');
    assert.equal(all[0]?.variantId, undefined);
    // Variants of `example-30` cluster directly below it instead of being split by `rival-example-30`.
    assert.deepEqual(all.slice(0, 4).map((row) => row.id), ['example-30', 'example-30', 'example-30', 'example-30']);
    assert.deepEqual(new Set(all.slice(1, 4).map((row) => row.displayName)), new Set([
      'Example 30 Twin-keel', 'Example 30 Shoal draft', 'Example 30 Tall rig',
    ]));
    assert.equal(all[4]?.id, 'rival-example-30');
    const scoped = catalog.searchModels('example', '30', { ...inline, family: 'Coastal' });
    assert.deepEqual(new Set(scoped.map((row) => row.variantId)), new Set([undefined, 'shoal', 'twin', 'rig']));
    assert.deepEqual(catalog.searchAll('Example 30', { ...inline, limit: 2 }), all.slice(0, 2));
    assert.deepEqual(catalog.searchAll('Example 30', { ...inline, limit: 5 }), all.slice(0, 5));
  });

  test('supports explicit mode option and rejects invalid or conflicting options', () => {
    assert.deepEqual(catalog.searchAll('Example 30', { mode: 'models', makeId: 'example' }), catalog.searchAll('Example 30', { makeId: 'example' }));
    assert.deepEqual(catalog.searchAll('Example 30', { mode: 'grouped', makeId: 'example' }), catalog.searchAll('Example 30', { simplify: true, makeId: 'example' }));
    assert.deepEqual(catalog.searchAll('Example 30', { mode: 'variants', makeId: 'example' }), catalog.searchAll('Example 30', { variants: 'inline', makeId: 'example' }));
    assert.deepEqual(catalog.searchModels('example', '30', { mode: 'grouped' }), catalog.searchModels('example', '30', { simplify: true }));
    assert.deepEqual(catalog.searchModels('example', '30', { mode: 'variants' }), catalog.searchModels('example', '30', { variants: 'inline' }));
    assert.deepEqual(
      catalog.searchAll('30', { mode: 'variants', makeId: 'example', minLoaFt: 31 }).map((row) => [row.id, row.variantId]),
      [['example-30', 'shoal']],
    );
    // Agreeing combinations are accepted.
    assert.deepEqual(catalog.searchAll('Example 30', { mode: 'grouped', simplify: true, variants: 'none', makeId: 'example' }), catalog.searchAll('Example 30', { mode: 'grouped', makeId: 'example' }));
    assert.deepEqual(catalog.searchAll('Example 30', { mode: 'variants', simplify: false, variants: 'inline', makeId: 'example' }), catalog.searchAll('Example 30', { mode: 'variants', makeId: 'example' }));
    // Conflicting or unknown options throw TypeError.
    for (const bad of [
      { mode: 'grouped', variants: 'inline' },
      { mode: 'grouped', simplify: false },
      { mode: 'variants', simplify: true },
      { mode: 'variants', variants: 'none' },
      { mode: 'models', simplify: true },
      { mode: 'models', variants: 'inline' },
      { mode: 'unknown' as never },
      { variants: 'expanded' as never },
    ] as const) {
      assert.throws(() => catalog.searchAll('Example 30', bad), TypeError);
      assert.throws(() => catalog.searchModels('example', '30', bad), TypeError);
    }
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

  test('suppresses collapsed siblings’ variants while keeping direct variant searches intact', () => {
    const defaults = catalog.searchAll('Example 30', { simplify: true, makeId: 'example' });
    assert.deepEqual(defaults, catalog.searchAll('Example 30', { simplify: true, makeId: 'example', variants: 'none' }));
    assert.equal(defaults[0]?.groupedCount, 2);
    assert.ok(defaults.every((row) => !Object.hasOwn(row, 'variantId') && !Object.hasOwn(row, 'variantName')));

    // Combining simplify + inline keeps the surviving group head's variants and drops collapsed sibling variants.
    const grouped = catalog.searchAll('Example 30', { ...inline, simplify: true, makeId: 'example' });
    assert.deepEqual(grouped.filter((row) => row.variantId === undefined), defaults);
    assert.deepEqual(
      grouped.filter((row) => row.variantId !== undefined).map((row) => row.id),
      ['example-30', 'example-30', 'example-30'],
    );
    assert.ok(grouped.every((row) => row.id === 'example-30'));
    assert.ok(grouped.filter((row) => row.variantId !== undefined).every((row) => row.groupMembers === undefined));

    // A query naming the configuration directly still surfaces both models' matching variants.
    const directShoal = catalog.searchAll('Example 30 shoal', { ...inline, simplify: true, makeId: 'example' });
    assert.deepEqual(directShoal.map((row) => [row.id, row.variantId]), [['example-30', 'shoal'], ['example-30-mk-ii', 'shoal']]);
  });

  test('exposes pre-split primaryLabel, secondaryLabel and round-trip displayName across variant patterns', () => {
    const labelSnapshot: CatalogSnapshotV1 = {
      format: 'vessel-catalog.snapshot',
      version: 1,
      catalog_version: 'labels-example',
      generated_at: '2026-12-05T00:00:00Z',
      redirects: [],
      makes: [
        { id: 'moody', name: 'Moody' },
        { id: 'catalina', name: 'Catalina' },
        { id: 'axopar', name: 'Axopar' },
        { id: 'albemarle', name: 'Albemarle' },
        { id: 'targa', name: 'Targa' },
        { id: 'trifecta', name: 'Trifecta' },
        { id: 'monark', name: 'MonArk Boat Company' },
        { id: 'hallberg-rassy', name: 'Hallberg-Rassy' },
        { id: 'bayliner', name: 'Bayliner' },
        { id: 'eaglecraft', name: 'EagleCraft' },
        { id: 'acme', name: 'Acme' },
        { id: 'override-make', name: 'Override Yachts' },
      ],
      models: [
        {
          id: 'moody-45-ds',
          make_id: 'moody',
          model: '45 DS',
          full_name: 'Moody 45 DS',
          vessel_type: 'sail',
          dims: { loa_ft: 45 },
          variants: [
            { id: 'deep-draft', name: 'Deep draft', dims: { draft_max_ft: 6.5 } },
            { id: 'shoal-draft', name: 'Shoal draft', dims: { draft_max_ft: 5.4 } },
          ],
        },
        {
          id: 'catalina-36',
          make_id: 'catalina',
          model: '36',
          full_name: 'Catalina 36 MK II',
          vessel_type: 'sail',
          dims: { loa_ft: 36 },
          variants: [
            { id: 'fin-keel', name: 'Fin keel', dims: {} },
            { id: 'loa-1-36-fin-keel', name: '36, fin keel', dims: {} },
          ],
        },
        {
          id: 'axopar-22',
          make_id: 'axopar',
          model: '22',
          full_name: 'Axopar 22',
          vessel_type: 'power',
          dims: { loa_ft: 23.6 },
          variants: [
            { id: 'spyder', name: '22 Spyder', dims: {} },
            { id: 'ax-e-22', name: 'AX/E 22 (electric)', dims: {} },
          ],
        },
        {
          id: 'albemarle-280',
          make_id: 'albemarle',
          model: '280 Express Fisherman',
          full_name: 'Albemarle 280 Express Fisherman',
          vessel_type: 'power',
          dims: { loa_ft: 28 },
          variants: [
            { id: '282-single', name: '282 Express Fisherman - single Jackshaft', dims: {} },
          ],
        },
        {
          id: 'targa-35',
          make_id: 'targa',
          model: '35',
          full_name: 'Targa 35',
          vessel_type: 'power',
          dims: { loa_ft: 35 },
          variants: [
            { id: 'plus', name: '35+', dims: {} },
          ],
        },
        {
          id: 'trifecta-23rf',
          make_id: 'trifecta',
          model: '23RF',
          full_name: 'Trifecta 23RF',
          vessel_type: 'power',
          dims: { loa_ft: 23 },
          variants: [
            { id: 'tube-275', name: '23-2.75 (2018)', dims: {} },
            { id: 'tube-25x25', name: '25x25-2.75 (2026)', dims: {} },
            { id: 'tube-925s', name: '925S-3.0+ (2018)', dims: {} },
          ],
        },
        {
          id: 'trifecta-27cud-ss',
          make_id: 'trifecta',
          model: '27CUD SS',
          full_name: 'Trifecta 27CUD SS',
          vessel_type: 'power',
          dims: { loa_ft: 27 },
          variants: [
            { id: 'tube-27ud', name: '27UD-3.0+ (2018)', dims: {} },
            { id: 'tube-twin', name: '25x925S-Twin-3.0+ (2025)', dims: {} },
          ],
        },
        {
          id: 'bayliner-3488',
          make_id: 'bayliner',
          model: '3488 Avanti Command Bridge',
          full_name: 'Bayliner 3488 Avanti Command Bridge (1996–1999)',
          vessel_type: 'power',
          dims: { loa_ft: 34 },
          variants: [
            { id: 'era-1996', name: 'Avanti Command Bridge 1996–1999', dims: {} },
          ],
        },
        {
          id: 'eaglecraft-57',
          make_id: 'eaglecraft',
          model: '57 Pilothouse',
          full_name: 'EagleCraft 57 Pilothouse',
          vessel_type: 'power',
          dims: { loa_ft: 57 },
          variants: [
            { id: 'len-57', name: '57 ft length', dims: {} },
          ],
        },
        {
          id: 'acme-35',
          make_id: 'acme',
          model: '35',
          full_name: 'Acme 35',
          vessel_type: 'power',
          dims: { loa_ft: 35 },
          variants: [
            { id: 'mpi-30', name: '35 3.0L MPI', dims: {} },
            { id: 'v6-43', name: '35 4.3 V6', dims: {} },
          ],
        },
        {
          id: 'monark-fantasy-180',
          make_id: 'monark',
          model: 'Fantasy 180',
          full_name: 'MonArk Boat Company Fantasy 180',
          vessel_type: 'power',
          dims: { loa_ft: 18 },
          variants: [
            { id: 're-fish', name: 'Fantasy 180 — Fantasy 180 RE Fish (2006)', dims: {} },
          ],
        },
        {
          id: 'hr-43',
          make_id: 'hallberg-rassy',
          model: '43',
          full_name: 'Hallberg-Rassy Hallberg-Rassy 43',
          vessel_type: 'sail',
          dims: { loa_ft: 44.5 },
        },
        {
          id: 'override-40',
          make_id: 'override-make',
          model: '40',
          full_name: 'Override Yachts 40',
          vessel_type: 'sail',
          dims: { loa_ft: 40 },
          variants: [
            { id: 'primary-only', name: '40 Special', display_primary: 'Override 40X', dims: {} },
            {
              id: 'primary-and-secondary',
              name: '42 Custom - Shoal',
              display_primary: 'Override 42 Custom',
              display_secondary: 'Shoal Draft',
              dims: {},
            },
            { id: 'secondary-only', name: 'deep', display_secondary: 'Deep Draft', dims: {} },
          ],
        },
      ],
    };

    const labelCatalog = createVesselCatalog(labelSnapshot);
    const findRow = (query: string, id: string, variantId?: string) => {
      const hit = labelCatalog.searchAll(query, { mode: 'variants', limit: 20 })
        .find((row) => row.id === id && row.variantId === variantId);
      assert.ok(hit, `Expected row (${id}, ${String(variantId)}) for query "${query}"`);
      const expectedDisplay = hit.secondaryLabel ? `${hit.primaryLabel} ${hit.secondaryLabel}` : hit.primaryLabel;
      assert.equal(hit.displayName, expectedDisplay);
      return hit;
    };

    // Standard suffix & base row
    const moodyBase = findRow('Moody 45 DS', 'moody-45-ds', undefined);
    assert.deepEqual([moodyBase.primaryLabel, moodyBase.secondaryLabel, moodyBase.displayName], ['Moody 45 DS', null, 'Moody 45 DS']);
    const moodyDeep = findRow('Moody 45 DS', 'moody-45-ds', 'deep-draft');
    assert.deepEqual([moodyDeep.primaryLabel, moodyDeep.secondaryLabel, moodyDeep.displayName], ['Moody 45 DS', 'Deep draft', 'Moody 45 DS Deep draft']);

    // fullName vs name mismatch + comma-separated prefix
    const catFin = findRow('Catalina 36', 'catalina-36', 'fin-keel');
    assert.deepEqual([catFin.primaryLabel, catFin.secondaryLabel], ['Catalina 36 MK II', 'Fin keel']);
    const catLoaFin = findRow('Catalina 36', 'catalina-36', 'loa-1-36-fin-keel');
    assert.deepEqual([catLoaFin.primaryLabel, catLoaFin.secondaryLabel, catLoaFin.displayName], ['Catalina 36', 'fin keel', 'Catalina 36 fin keel']);

    // Model-prefix strip vs non-splittable full rewrite
    const axSpyder = findRow('Axopar 22', 'axopar-22', 'spyder');
    assert.deepEqual([axSpyder.primaryLabel, axSpyder.secondaryLabel, axSpyder.displayName], ['Axopar 22', 'Spyder', 'Axopar 22 Spyder']);
    const axElectric = findRow('Axopar AX/E 22', 'axopar-22', 'ax-e-22');
    assert.deepEqual([axElectric.primaryLabel, axElectric.secondaryLabel, axElectric.displayName], ['Axopar AX/E 22 (electric)', null, 'Axopar AX/E 22 (electric)']);

    // Model-number rewrite with separator is searchable by both 280 and 282
    const alb282From282 = findRow('Albemarle 282', 'albemarle-280', '282-single');
    assert.deepEqual([alb282From282.primaryLabel, alb282From282.secondaryLabel], ['Albemarle 282 Express Fisherman', 'single Jackshaft']);
    const alb282From280 = findRow('Albemarle 280', 'albemarle-280', '282-single');
    assert.equal(alb282From280.displayName, 'Albemarle 282 Express Fisherman single Jackshaft');

    // Attached suffix stays non-splittable
    const targaPlus = findRow('Targa 35', 'targa-35', 'plus');
    assert.deepEqual([targaPlus.primaryLabel, targaPlus.secondaryLabel, targaPlus.displayName], ['Targa 35+', null, 'Targa 35+']);

    // Trifecta pontoon tube-package codes stay clean suffixes (never misclassified as model rewrites)
    for (const [variantId, expectedSecondary] of [
      ['tube-275', '23-2.75 (2018)'],
      ['tube-25x25', '25x25-2.75 (2026)'],
      ['tube-925s', '925S-3.0+ (2018)'],
    ] as const) {
      const row = findRow('Trifecta 23RF', 'trifecta-23rf', variantId);
      assert.deepEqual([row.primaryLabel, row.secondaryLabel], ['Trifecta 23RF', expectedSecondary]);
    }
    for (const [variantId, expectedSecondary] of [
      ['tube-27ud', '27UD-3.0+ (2018)'],
      ['tube-twin', '25x925S-Twin-3.0+ (2025)'],
    ] as const) {
      const row = findRow('Trifecta 27CUD SS', 'trifecta-27cud-ss', variantId);
      assert.deepEqual([row.primaryLabel, row.secondaryLabel], ['Trifecta 27CUD SS', expectedSecondary]);
    }

    // Year tokens in variant names never trigger a model-number rewrite
    const bayliner = findRow('Bayliner 3488', 'bayliner-3488', 'era-1996');
    assert.deepEqual(
      [bayliner.primaryLabel, bayliner.secondaryLabel],
      ['Bayliner 3488 Avanti Command Bridge (1996–1999)', 'Avanti Command Bridge 1996–1999'],
    );

    // Leading measurement-unit qualifiers on multi-token numeric models never replace the model name
    const eagle = findRow('EagleCraft 57 Pilothouse', 'eaglecraft-57', 'len-57');
    assert.deepEqual([eagle.primaryLabel, eagle.secondaryLabel], ['EagleCraft 57 Pilothouse', '57 ft length']);

    // Decimal engine sizes after a numeric model prefix still strip the repeated model number cleanly
    const acmeMpi = findRow('Acme 35 3.0L MPI', 'acme-35', 'mpi-30');
    assert.deepEqual([acmeMpi.primaryLabel, acmeMpi.secondaryLabel, acmeMpi.displayName], ['Acme 35', '3.0L MPI', 'Acme 35 3.0L MPI']);
    const acmeV6 = findRow('Acme 35 4.3 V6', 'acme-35', 'v6-43');
    assert.deepEqual([acmeV6.primaryLabel, acmeV6.secondaryLabel, acmeV6.displayName], ['Acme 35', '4.3 V6', 'Acme 35 4.3 V6']);

    // Doubled model inside raw variant name collapses cleanly
    const monark = findRow('MonArk Fantasy 180', 'monark-fantasy-180', 're-fish');
    assert.deepEqual([monark.primaryLabel, monark.secondaryLabel], ['MonArk Boat Company Fantasy 180', 'RE Fish (2006)']);

    // Doubled leading builder on base model collapses cleanly
    const hr = findRow('Hallberg-Rassy 43', 'hr-43', undefined);
    assert.deepEqual([hr.primaryLabel, hr.secondaryLabel, hr.displayName], ['Hallberg-Rassy 43', null, 'Hallberg-Rassy 43']);

    // Numeric+unit guard on fixture snapshot
    const outboard = catalog.searchAll('Other 30 hp outboard', inline)[0]!;
    assert.deepEqual([outboard.primaryLabel, outboard.secondaryLabel, outboard.displayName], ['Other 30', '30 hp outboard', 'Other 30 30 hp outboard']);

    // Explicit snapshot display_primary / display_secondary overrides take precedence and remain searchable
    const pOnly = findRow('Override 40X', 'override-40', 'primary-only');
    assert.deepEqual([pOnly.primaryLabel, pOnly.secondaryLabel, pOnly.displayName], ['Override 40X', null, 'Override 40X']);
    const pAndS = findRow('Override 42 Custom', 'override-40', 'primary-and-secondary');
    assert.deepEqual([pAndS.primaryLabel, pAndS.secondaryLabel, pAndS.displayName], ['Override 42 Custom', 'Shoal Draft', 'Override 42 Custom Shoal Draft']);
    const sOnly = findRow('Override 40 Deep Draft', 'override-40', 'secondary-only');
    assert.deepEqual([sOnly.primaryLabel, sOnly.secondaryLabel, sOnly.displayName], ['Override Yachts 40', 'Deep Draft', 'Override Yachts 40 Deep Draft']);
  });
});
