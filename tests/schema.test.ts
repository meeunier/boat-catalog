import {
  BUILDER_FIELDS, MODEL_FIELDS, VARIANT_FIELDS, checkPlausibility, draftExceedsBeam,
  mergeVariantOverModel, validateBuilderFile, type ModelRecord,
} from '@boat-catalog/schema';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

describe('schema definitions', () => {
  test('public field tables cover builder, model, and variant records', () => {
    assert.ok('id' in BUILDER_FIELDS && 'name' in BUILDER_FIELDS);
    assert.ok('id' in MODEL_FIELDS && 'model' in MODEL_FIELDS && 'vessel_type' in MODEL_FIELDS);
    assert.ok('id' in VARIANT_FIELDS && 'name' in VARIANT_FIELDS);
    assert.ok(!('internal_meta' in MODEL_FIELDS));
  });
});

describe('validateBuilderFile', () => {
  test('accepts a valid builder file', () => {
    const issues = validateBuilderFile({
      schema_version: '2.0',
      builder: { id: 'ranger-tugs', name: 'Ranger Tugs', status: 'active', mic_codes: ['ZRT'] },
      models: [
        {
          id: 'ranger-tugs-r-31-cb',
          family: 'R-31',
          model: 'R-31 CB',
          vessel_type: 'power',
          loa_ft: 33.5,
          loa_mm: 10211,
          beam_ft: 10,
          beam_mm: 3048,
          draft_max_ft: 2.5,
          draft_max_mm: 762,
          variants: [{ id: 'standard', name: 'Standard' }],
        },
      ],
    });
    assert.deepEqual(issues, []);
  });

  test('reports type, enum, pattern, required and duplicate variant errors with locations', () => {
    const issues = validateBuilderFile({
      schema_version: '2.0',
      builder: { id: 'Bad ID', name: 'X', status: 'sunk' },
      models: [
        { id: 'm-1', model: 'M', vessel_type: 'hovercraft', loa_ft: '30', cabins: 1.5, variants: [{ id: 'a', name: 'A' }, { id: 'a', name: 'B' }] },
        { id: 'm-2', vessel_type: 'power', typo_field: 1 },
      ],
    });
    const summary = issues.map((issue) => `${issue.severity}:${issue.code}:${issue.path}`);
    assert.deepEqual(summary.sort(), [
      'error:duplicate_variant_id:/models/0/variants/1',
      'error:enum:/builder/status',
      'error:enum:/models/0/vessel_type',
      'error:pattern:/builder/id',
      'error:required:/models/1',
      'error:type:/models/0/cabins',
      'error:type:/models/0/loa_ft',
      'warning:unknown_property:/models/1/typo_field',
    ].sort());
    assert.equal(issues.find((issue) => issue.path === '/models/0/loa_ft')?.model_id, 'm-1');
  });

  test('rejects a wrong schema_version and non-objects', () => {
    assert.equal(validateBuilderFile({ schema_version: '1.0', builder: { id: 'a', name: 'A' }, models: [] })[0]?.code, 'schema_version');
    assert.equal(validateBuilderFile([])[0]?.code, 'type');
  });
});

describe('mergeVariantOverModel', () => {
  test('variant values override; a one-unit override drops the parent other unit', () => {
    const model = { id: 'm', model: 'M', vessel_type: 'sail', draft_max_ft: 6, draft_max_mm: 1829, beam_ft: 12 } as ModelRecord;
    const merged = mergeVariantOverModel(model, { id: 'shoal', name: 'Shoal', draft_max_ft: 4.5, notes: 'variant note' });
    assert.equal(merged.draft_max_ft, 4.5);
    assert.equal(merged.draft_max_mm, undefined);
    assert.equal(merged.beam_ft, 12);
    assert.equal(merged.notes, undefined);
  });

  test('a variant that overrides only draft_max does not inherit a deeper parent draft_min', () => {
    const model = {
      id: 'kadey-krogen-52', model: '52', vessel_type: 'trawler', loa_ft: 52, beam_ft: 17.5,
      draft_min_ft: 5.417, draft_min_mm: 1651, draft_max_ft: 5.417, draft_max_mm: 1651, draft_basis: 'single engine',
    } as ModelRecord;
    const twin = { id: 'kadey-krogen-52-twin', name: '52 twin engines', draft_max_ft: 4.5, draft_max_mm: 1372 };
    const merged = mergeVariantOverModel(model, twin);
    assert.deepEqual([merged.draft_min_ft, merged.draft_min_mm, merged.draft_max_ft, merged.draft_basis], [undefined, undefined, 4.5, undefined]);
    assert.deepEqual(checkPlausibility(merged).filter((issue) => issue.severity === 'error'), []);
    assert.equal(merged.beam_ft, 17.5, 'groups the variant does not touch are inherited');
  });

  test('a variant LOA replaces the parent LOA group, raw text and basis included', () => {
    const model = { id: 'm', model: 'M', vessel_type: 'power', loa_ft: 40, loa_mm: 12192, loa_raw: `40'`, loa_basis: 'hull' } as ModelRecord;
    const merged = mergeVariantOverModel(model, { id: 'pulpit', name: 'With pulpit', loa_ft: 42 });
    assert.deepEqual([merged.loa_ft, merged.loa_mm, merged.loa_raw, merged.loa_basis], [42, undefined, undefined, undefined]);
  });
});

describe('draftExceedsBeam', () => {
  test('draft at or above beam is implausible except for deep-keel sailboats up to beam x 1.1', () => {
    assert.equal(draftExceedsBeam(17.33, 8, { vessel_type: 'sail' }), true);
    assert.equal(draftExceedsBeam(7.9, 8, { vessel_type: 'power' }), false);
    assert.equal(draftExceedsBeam(8.5, 8, { vessel_type: 'sail', keel_type: 'fin' }), false);
    assert.equal(draftExceedsBeam(8.9, 8, { vessel_type: 'sail', keel_type: 'bulb' }), true);
    assert.equal(draftExceedsBeam(8.5, 8, { vessel_type: 'power', keel_type: 'fin' }), true);
  });
});
