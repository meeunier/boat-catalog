import type { CatalogSnapshotV1, SnapshotMake, SnapshotModel } from '@boat-catalog/schema';
import { createVesselCatalog, fuzzyDistance, intrinsicProminence, modelProminence, readQuery } from '@boat-catalog/search';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { golden, ROOT } from './helpers.js';

/**
 * Listing-style search: how owners and brokers type boats (`Sea Ray 320 DA`, `2006 Sea Ray 240
 * Sundancer`, `32' Grand Banks`, `KK 42`) and commonness ranking (`Beneteau 40` puts production
 * Oceanis/First 40s ahead of specialized trim variants such as `Oceanis 40(1.90)` or `405 SD`).
 */

const DIMS = { loa_ft: 40, beam_ft: 13 };

function model(id: string, makeId: string, name: string, extra: Partial<SnapshotModel> = {}): SnapshotModel {
  return { id, make_id: makeId, model: name, vessel_type: 'sail', dims: DIMS, ...extra };
}

const makes: SnapshotMake[] = [
  { id: 'beneteau', name: 'Beneteau', aliases: ['Chantiers Beneteau'] },
  { id: 'sea-ray', name: 'Sea Ray' },
  { id: 'grand-banks', name: 'Grand Banks' },
  { id: 'catalina', name: 'Catalina', aliases: ['Catalina Yachts'] },
  { id: 'catana', name: 'Catana' },
  { id: 'boston-whaler', name: 'Boston Whaler' },
  { id: 'kadey-krogen', name: 'Kadey-Krogen' },
  { id: 'ranger-tugs', name: 'Ranger Tugs', aliases: ['Ranger Tug'] },
  { id: 'carver', name: 'Carver' },
  { id: 'bayliner', name: 'Bayliner' },
  { id: 'tiny', name: 'Seatiny' },
  { id: 'seaward', name: 'Seaward' },
];

const models: SnapshotModel[] = [
  // Beneteau 40-footers: production models and specialized variants.
  model('beneteau-oceanis-40', 'beneteau', 'Oceanis 40', {
    family: 'Oceanis', first_year: 2007, last_year: 2011,
    variants: [{ id: 'deep', name: 'Deep keel', dims: {} }, { id: 'shoal', name: 'Shoal keel', dims: {} }],
  }),
  model('beneteau-first-40', 'beneteau', 'First 40', {
    family: 'First', first_year: 2007, last_year: 2011,
    variants: [{ id: 'race', name: 'Race', dims: {} }],
  }),
  model('beneteau-oceanis-40-1', 'beneteau', 'Oceanis 40.1', { family: 'Oceanis', first_year: 2020, last_year: 2024 }),
  model('beneteau-oceanis-401', 'beneteau', 'Oceanis 401', { family: 'Oceanis', first_year: 1996, last_year: 2000 }),
  model('beneteau-oceanis-40-gte', 'beneteau', 'Oceanis 40 GTE', { first_year: 2008, last_year: 2008 }),
  model('beneteau-oceanis-40-1-90', 'beneteau', 'Oceanis 40(1.90)', { first_year: 2007, last_year: 2007 }),
  model('beneteau-405-sd', 'beneteau', '405 SD', { dims: {} }),
  model('beneteau-40-7', 'beneteau', '40.7', { first_year: 1997, last_year: 1997 }),
  model('beneteau-benet-40-7', 'beneteau', 'Benet 40.7'),
  model('beneteau-figaro-beneteau', 'beneteau', 'Figaro Beneteau', { dims: {} }),
  // Sea Ray: listing names with model years and the `DA` (Sundancer) code.
  model('sea-ray-240-sundancer-2000', 'sea-ray', '240 Sundancer (2000–2004)', { vessel_type: 'express_cruiser', first_year: 2000, last_year: 2004, full_name: 'Sea Ray 240 Sundancer (2000–2004)' }),
  model('sea-ray-240-sundancer-2006', 'sea-ray', '240 Sundancer (2006–2013)', { vessel_type: 'express_cruiser', first_year: 2006, last_year: 2013, full_name: 'Sea Ray 240 Sundancer (2006–2013)' }),
  model('sea-ray-320-sundancer', 'sea-ray', '320 Sundancer (2003–2007)', { vessel_type: 'express_cruiser', first_year: 2003, last_year: 2007, full_name: 'Sea Ray 320 Sundancer (2003–2007)', aliases: ['Sea Ray 320'] }),
  model('sea-ray-sundancer-3200', 'sea-ray', 'Sundancer 3200', { vessel_type: 'express_cruiser' }),
  model('sea-ray-340-sundancer', 'sea-ray', '340 Sundancer (2003–2008)', { vessel_type: 'express_cruiser', first_year: 2003, last_year: 2008, family: 'Sundancer', dims: { loa_ft: 35.5, beam_ft: 11.5 } }),
  model('sea-ray-340-sedan-bridge', 'sea-ray', '340 Sedan Bridge (1983–1987)', { vessel_type: 'express_cruiser', first_year: 1983, last_year: 1987 }),
  // Grand Banks.
  model('grand-banks-32-sedan', 'grand-banks', '32 Sedan', { vessel_type: 'trawler', first_year: 1965, last_year: 1995 }),
  model('grand-banks-42-classic', 'grand-banks', '42 Classic', { vessel_type: 'trawler', family: '42', first_year: 1975, last_year: 2004 }),
  model('grand-banks-42-motor-yacht', 'grand-banks', '42 Motor Yacht', { vessel_type: 'trawler', family: '42', first_year: 1987, last_year: 2004 }),
  // Catalina, and a catamaran builder that must not be swallowed by the `Cat` nickname.
  model('catalina-30', 'catalina', '30', { first_year: 1972, last_year: 2008 }),
  model('catalina-30-wk', 'catalina', '30 WK'),
  model('catalina-42-mark-ii', 'catalina', '42 Mark II'),
  model('catana-42', 'catana', '42 Catamaran', { vessel_type: 'catamaran_sail' }),
  // Nicknames, reversed make order and listing shorthand.
  model('boston-whaler-montauk-17', 'boston-whaler', 'Montauk 17', { vessel_type: 'center_console', first_year: 1976, last_year: 2003 }),
  model('kadey-krogen-42', 'kadey-krogen', '42', { vessel_type: 'trawler', first_year: 1977, last_year: 1998 }),
  model('ranger-tugs-r-31-cb', 'ranger-tugs', 'R-31 CB', { vessel_type: 'power', first_year: 2015, aliases: ['R-31 Command Bridge'] }),
  model('ranger-tugs-r-31-s', 'ranger-tugs', 'R-31 S', { vessel_type: 'power', first_year: 2015 }),
  model('carver-366-motor-yacht', 'carver', '366 Motor Yacht (2002–2006)', { vessel_type: 'flybridge', first_year: 2002, last_year: 2006 }),
  model('bayliner-1950-capri', 'bayliner', '1950 Capri', { vessel_type: 'bowrider', first_year: 1991, last_year: 1995 }),
  model('bayliner-2855-ciera', 'bayliner', '2855 Ciera Sunbridge', { vessel_type: 'express_cruiser', first_year: 1984, last_year: 1989 }),
  // Tiny makes to exercise make tie-breaking.
  model('tiny-1', 'tiny', 'Dinghy 8', { vessel_type: 'power' }),
  model('seaward-1', 'seaward', '25', { vessel_type: 'sail' }),
  model('seaward-2', 'seaward', '32', { vessel_type: 'sail' }),
  model('seaward-3', 'seaward', '46', { vessel_type: 'sail' }),
];

function snapshot(list: SnapshotModel[] = models, makeList: SnapshotMake[] = makes): CatalogSnapshotV1 {
  return {
    format: 'vessel-catalog.snapshot', version: 1, catalog_version: 'test', generated_at: '2026-11-29T00:00:00Z',
    makes: makeList, models: list, redirects: [],
  };
}

const catalog = createVesselCatalog(snapshot());
const ids = (query: string, limit = 10): string[] => catalog.searchAll(query, { limit }).map((hit) => hit.id);
const rank = (list: string[], id: string): number => {
  const index = list.indexOf(id);
  return index === -1 ? Number.POSITIVE_INFINITY : index;
};

describe('commonness ranking', () => {
  test('`Beneteau 40` ranks production 40-footers ahead of specialized variants', () => {
    for (const query of ['Beneteau 40', 'bénéteau 40', 'BENETEAU 40']) {
      const hits = ids(query);
      const top = hits.slice(0, 3);
      for (const id of ['beneteau-oceanis-40', 'beneteau-first-40', 'beneteau-oceanis-40-1']) {
        assert.ok(top.includes(id), `${query}: ${id} not in top 3 of ${hits.join(', ')}`);
      }
      for (const obscure of ['beneteau-oceanis-40-gte', 'beneteau-oceanis-40-1-90', 'beneteau-405-sd', 'beneteau-40-7', 'beneteau-benet-40-7']) {
        assert.ok(rank(hits, obscure) > rank(hits, 'beneteau-oceanis-40-1'), `${query}: ${obscure} outranks Oceanis 40.1 in ${hits.join(', ')}`);
      }
    }
  });

  test('match quality still dominates: an exact designation comes first', () => {
    assert.equal(ids('beneteau oceanis 40 gte')[0], 'beneteau-oceanis-40-gte');
    assert.equal(ids('oceanis 40(1.90)')[0], 'beneteau-oceanis-40-1-90');
    assert.equal(ids('beneteau 405 sd')[0], 'beneteau-405-sd');
    assert.equal(ids('oceanis 40')[0], 'beneteau-oceanis-40');
  });

  test('40.1 and 401 still never match each other', () => {
    assert.deepEqual(ids('beneteau oceanis 40.1'), ['beneteau-oceanis-40-1']);
    assert.deepEqual(ids('oceanis 401 1998'), ['beneteau-oceanis-401']);
    assert.deepEqual(ids('oceanis 401'), ['beneteau-oceanis-401'], '401 never runs across 40(1.90)');
    assert.ok(!ids('oceanis 40.1 ft').includes('beneteau-oceanis-401'));
  });

  test('a builder-only query lists its line-up by commonness, not by label wording', () => {
    const hits = ids('beneteau', 20);
    assert.equal(hits[0], 'beneteau-oceanis-40');
    assert.ok(rank(hits, 'beneteau-figaro-beneteau') > rank(hits, 'beneteau-first-40'), hits.join(', '));
    const seaRay = ids('sea ray', 20);
    assert.equal(seaRay[0], 'sea-ray-340-sundancer', 'an alias that repeats the make (`Sea Ray 320`) does not lift its model');
  });

  test('precomputed prominence wins over the intrinsic estimate when present', () => {
    const boosted = models.map((item) => item.id === 'beneteau-oceanis-40-gte' ? { ...item, prominence: 100 } : item.id.startsWith('beneteau-') ? { ...item, prominence: 10 } : item);
    const hits = createVesselCatalog(snapshot(boosted)).searchAll('beneteau 40').map((hit) => hit.id);
    assert.ok(rank(hits, 'beneteau-oceanis-40-gte') < rank(hits, 'beneteau-oceanis-40'), hits.join(', '));
    const byId = new Map(boosted.map((item) => [item.id, item]));
    assert.equal(modelProminence(byId.get('beneteau-oceanis-40-gte')!), 100);
    assert.equal(modelProminence({ ...byId.get('beneteau-oceanis-40')!, prominence: Number.NaN }), intrinsicProminence(byId.get('beneteau-oceanis-40')!));
  });

  test('intrinsic prominence penalises specialized designations, stubs and truncated builder prefixes', () => {
    const byId = new Map(models.map((item) => [item.id, item]));
    const beneteau = makes[0]!;
    const score = (id: string): number => intrinsicProminence(byId.get(id)!, beneteau);
    assert.ok(score('beneteau-oceanis-40') > score('beneteau-oceanis-40-gte'));
    assert.ok(score('beneteau-first-40') > score('beneteau-oceanis-40-1-90'));
    assert.ok(score('beneteau-oceanis-40-1') > score('beneteau-405-sd'));
    assert.ok(score('beneteau-40-7') > score('beneteau-benet-40-7'));
    for (const item of models) {
      const value = intrinsicProminence(item);
      assert.ok(Number.isInteger(value) && value >= 0 && value <= 100, `${item.id}: ${value}`);
    }
  });

  test('empty-query make listings keep natural order (FTS parity)', () => {
    const listed = catalog.searchAll('', { makeId: 'grand-banks' }).map((hit) => hit.id);
    assert.deepEqual(listed, ['grand-banks-32-sedan', 'grand-banks-42-classic', 'grand-banks-42-motor-yacht']);
    assert.deepEqual(catalog.searchModels('beneteau', '').slice(0, 2).map((hit) => hit.name), ['40.7', '405 SD']);
  });

  test('searchMakes breaks equal-tier ties toward builders with more models', () => {
    const hits = catalog.searchMakes('sea').map((make) => make.id);
    assert.equal(hits[0], 'sea-ray');
    assert.ok(rank(hits, 'seaward') < rank(hits, 'tiny'), hits.join(', '));
  });
});

describe('listing shorthand and builder nicknames', () => {
  test('Sea Ray `DA` means Sundancer', () => {
    assert.deepEqual(ids('340 DA'), ['sea-ray-340-sundancer']);
    assert.equal(ids('Sea Ray 320 DA')[0], 'sea-ray-320-sundancer');
  });

  test('`MY`, `SB`, Mk/Mark spellings and relaxed model numbers', () => {
    assert.equal(ids('Grand Banks 42 MY')[0], 'grand-banks-42-motor-yacht');
    assert.equal(ids('grand banks 42 motor yacht')[0], 'grand-banks-42-motor-yacht');
    assert.equal(ids('Bayliner 2855 SB')[0], 'bayliner-2855-ciera');
    assert.equal(ids('Catalina 42 MkII')[0], 'catalina-42-mark-ii');
    assert.equal(ids('catalina 42 mk 2')[0], 'catalina-42-mark-ii');
    assert.deepEqual(ids('Carver 36 MY'), ['carver-366-motor-yacht'], 'no strict match: 36 relaxes to 366');
  });

  test('a literal designation beats its expansion', () => {
    assert.equal(ids('ranger r31 cb')[0], 'ranger-tugs-r-31-cb');
    assert.equal(ids('R-31 Command Bridge')[0], 'ranger-tugs-r-31-cb');
    assert.ok(!ids('ranger r31 cb').includes('ranger-tugs-r-31-s'));
  });

  test('builder nicknames', () => {
    assert.equal(ids('Whaler 17')[0], 'boston-whaler-montauk-17');
    assert.equal(ids('KK 42')[0], 'kadey-krogen-42');
    assert.equal(ids('Bene 40')[0], ids('Beneteau 40')[0]);
    assert.equal(ids('GB 42')[0], 'grand-banks-42-classic');
    assert.equal(catalog.searchMakes('kk')[0]?.id, 'kadey-krogen');
  });

  test('`Cat` is Catalina only next to a model number', () => {
    assert.equal(ids('Cat 30')[0], 'catalina-30');
    assert.ok(!catalog.searchMakes('cat').some((make) => make.matchedLabel === 'Cat'));
    assert.ok(!ids('catamaran').some((id) => id.startsWith('catalina-')));
    assert.ok(ids('cat 42').includes('catalina-42-mark-ii'));
  });
});

describe('units, years and word order', () => {
  test('length markers are noise: 40ft, 40 ft, 40\', 40-foot, 40 foot', () => {
    const expected = ids('beneteau 40').slice(0, 3);
    for (const query of ['Beneteau 40ft', 'beneteau 40 ft', "beneteau 40'", 'beneteau 40-foot', 'beneteau 40 foot', '40ft beneteau']) {
      assert.deepEqual(ids(query).slice(0, 3), expected, query);
    }
    assert.equal(ids("Sea Ray 34'")[0], 'sea-ray-340-sundancer');
    assert.deepEqual(ids("32' Grand Banks"), ['grand-banks-32-sedan']);
  });

  test('a model year never kills a match and favours models built that year', () => {
    assert.deepEqual(ids('2006 Sea Ray 240 Sundancer'), ['sea-ray-240-sundancer-2006', 'sea-ray-240-sundancer-2000']);
    assert.deepEqual(ids('2002 Sea Ray 240 Sundancer'), ['sea-ray-240-sundancer-2000', 'sea-ray-240-sundancer-2006']);
    assert.equal(ids('1988 Catalina 30')[0], 'catalina-30');
    assert.deepEqual(ids('Ranger R31 2022').slice(0, 2).sort(), ['ranger-tugs-r-31-cb', 'ranger-tugs-r-31-s']);
    assert.equal(ids('Bayliner 1950')[0], 'bayliner-1950-capri', 'a designation number in the year range still matches literally');
  });

  test('reversed word order: number before family or make', () => {
    assert.equal(ids('320 Sundancer')[0], 'sea-ray-320-sundancer');
    assert.equal(ids('Sundancer 320')[0], 'sea-ray-320-sundancer');
    assert.ok(rank(ids('sundancer 320'), 'sea-ray-320-sundancer') < rank(ids('sundancer 320'), 'sea-ray-sundancer-3200'));
    assert.deepEqual(ids('42 Grand Banks'), ['grand-banks-42-classic', 'grand-banks-42-motor-yacht']);
    assert.deepEqual(ids('31 Ranger Tug').sort(), ['ranger-tugs-r-31-cb', 'ranger-tugs-r-31-s']);
    assert.equal(ids('40 Oceanis')[0], 'beneteau-oceanis-40');
  });

  test('readQuery strips unit markers and splits off the model year', () => {
    assert.deepEqual(readQuery("Sea Ray 34'").map((reading) => reading.tokens), [['sea', 'ray', '34']]);
    const [literal, dated] = readQuery('2006 Sea Ray 240');
    assert.deepEqual(literal?.tokens, ['2006', 'sea', 'ray', '240']);
    assert.deepEqual([dated?.tokens, dated?.year], [['sea', 'ray', '240'], 2006]);
    assert.equal(readQuery('2006').length, 1, 'a lone year stays a literal query');
  });
});

describe('fat-thumb and typo-tolerant search', () => {
  test('`Gramnd bansdks` and common fat-thumb variants match Grand Banks', () => {
    for (const query of [
      'Gramnd bansdks',
      'Gramnd ban',
      'Gramndbansdks',
      'Gr and banks',
      'Hrand Banks',
      'Garnd Bakns',
      'Grnd Bnks',
    ]) {
      const hits = catalog.searchAll(query);
      assert.ok(hits.length > 0, `${query}: expected matches`);
      assert.ok(hits.every((hit) => hit.makeId === 'grand-banks'), `${query}: got ${hits.map((h) => h.id).join(', ')}`);
    }
    assert.deepEqual(ids('Gramnd bansdks 42'), ['grand-banks-42-classic', 'grand-banks-42-motor-yacht']);
    assert.deepEqual(ids('42 Gramnd bansdks'), ['grand-banks-42-classic', 'grand-banks-42-motor-yacht']);
    assert.equal(ids('Gramnd bansdks 42 MY')[0], 'grand-banks-42-motor-yacht');
  });

  test('combined typos with years, units, shorthand, nicknames and split words', () => {
    assert.deepEqual(ids('Benteau 40ft').slice(0, 3), ids('Beneteau 40').slice(0, 3));
    assert.equal(ids('Benetewau Ocaenis 40')[0], 'beneteau-oceanis-40');
    assert.deepEqual(ids('2006 Sae Ray 240 Sudnancer'), ['sea-ray-240-sundancer-2006', 'sea-ray-240-sundancer-2000']);
    assert.equal(ids('Sun dancr 320')[0], 'sea-ray-320-sundancer');
    assert.equal(ids('40 oce anis')[0], 'beneteau-oceanis-40');
    assert.equal(ids('Gr and bansdks 42')[0], 'grand-banks-42-classic');
    assert.equal(ids('Bostn Whalr')[0], 'boston-whaler-montauk-17');
    assert.equal(ids('Whalr 17')[0], 'boston-whaler-montauk-17');
    assert.equal(ids('Ragnre R31cb')[0], 'ranger-tugs-r-31-cb');
    assert.deepEqual(ids('Carvr 36 MY'), ['carver-366-motor-yacht']);
    assert.equal(ids('Benteau')[0], 'beneteau-oceanis-40', 'builder-only fuzzy query still orders by commonness');
  });

  test('make, family and model searches tolerate typing errors', () => {
    assert.equal(catalog.searchMakes('Gramnd bansdks')[0]?.id, 'grand-banks');
    assert.equal(catalog.searchMakes('Hrand Banks')[0]?.id, 'grand-banks');
    assert.equal(catalog.searchMakes('Gramndbansdks')[0]?.id, 'grand-banks');
    assert.equal(catalog.searchMakes('Benetewau')[0]?.id, 'beneteau');
    assert.equal(catalog.searchFamilies('beneteau', 'ocaenis')[0]?.family, 'Oceanis');
    assert.equal(catalog.searchModels('beneteau', 'ocaenis 40')[0]?.id, 'beneteau-oceanis-40');
    assert.equal(catalog.searchModels('sea-ray', 'sudnancer 320')[0]?.id, 'sea-ray-320-sundancer');
    assert.equal(catalog.searchModels('sea-ray', 'sun dancr 320')[0]?.id, 'sea-ray-320-sundancer');
    assert.equal(catalog.searchModels('grand-banks', '42 clssic')[0]?.id, 'grand-banks-42-classic');
  });

  test('digits are never fuzzed and gibberish stays empty', () => {
    assert.equal(fuzzyDistance('40', '41'), Number.POSITIVE_INFINITY);
    assert.equal(fuzzyDistance('oceanis40', 'oceanis41'), Number.POSITIVE_INFINITY);
    assert.equal(fuzzyDistance('401', '40.1'), Number.POSITIVE_INFINITY);
    assert.deepEqual(ids('zzqx'), []);
    assert.deepEqual(ids('asdfghjkl'), []);
    assert.deepEqual(ids('beneteau zzqx'), []);
    assert.deepEqual(catalog.searchMakes('zzqx'), []);
    assert.deepEqual(catalog.searchModels('beneteau', 'zzqx'), []);
    assert.deepEqual(catalog.searchModels('beneteau', 'oceanis 41'), []);
    assert.deepEqual(catalog.searchModels('sea-ray', 'R-31'), []);
  });

  test('whole-builder typos beat stray model words and trailing model words are never absorbed', () => {
    const competing = createVesselCatalog(snapshot([
      model('carver-366', 'carver', '366 Motor Yacht', { vessel_type: 'flybridge' }),
      model('californian-48', 'californian', '48 Motor Yacht', { vessel_type: 'flybridge' }),
      model('beneteau-farr-30', 'beneteau', 'Farr 30', { vessel_type: 'sail' }),
      model('bw-montauk-17', 'boston-whaler', 'Montauk 17', { vessel_type: 'center_console' }),
      model('kk-48-whaleback', 'kadey-krogen', '48 Whaleback', { vessel_type: 'trawler' }),
      model('mainship-30-pilot', 'mainship', '30 Pilot', { vessel_type: 'trawler' }),
      model('westbay-58-sonship', 'westbay', '58 SonShip Pilothouse', { vessel_type: 'pilothouse' }),
    ], [
      { id: 'carver', name: 'Carver', aliases: ['Carver Yachts'] },
      { id: 'californian', name: 'Californian', aliases: ['Carver Californian'] },
      { id: 'beneteau', name: 'Beneteau' },
      { id: 'boston-whaler', name: 'Boston Whaler' },
      { id: 'kadey-krogen', name: 'Kadey-Krogen' },
      { id: 'mainship', name: 'Mainship' },
      { id: 'westbay', name: 'Westbay', aliases: ['SonShip'] },
    ]));
    assert.equal(competing.searchAll('Carvr')[0]?.makeId, 'carver');
    assert.equal(competing.searchAll('Whalr')[0]?.makeId, 'boston-whaler');
    assert.equal(competing.searchAll('mainship pilt')[0]?.id, 'mainship-30-pilot');
    assert.equal(competing.searchAll('pilt mainship')[0]?.id, 'mainship-30-pilot');
    assert.equal(ids('Bayliner 28ft Ciera')[0], 'bayliner-2855-ciera');
    assert.equal(catalog.searchModels('bayliner', '28ft ciera')[0]?.id, 'bayliner-2855-ciera');
  });
});

describe('determinism and portability', () => {
  test('same input, same order', () => {
    const shuffled = createVesselCatalog(snapshot([...models].reverse(), [...makes].reverse()));
    for (const query of ['beneteau 40', 'sea ray', '42 grand banks', 'cat 30', '2006 sea ray 240 sundancer', 'Gramnd bansdks', 'Benetewau Ocaenis 40']) {
      assert.deepEqual(shuffled.searchAll(query).map((hit) => hit.id), ids(query), query);
    }
  });

  test('golden snapshot orderings are unchanged', () => {
    const goldenCatalog = createVesselCatalog(golden<CatalogSnapshotV1>('catalog.snapshot.json'));
    assert.deepEqual(goldenCatalog.searchAll('sundancer').map((hit) => hit.id), ['sea-ray-sundancer-260', 'sea-ray-sundancer-320', 'sea-ray-sundancer-350']);
    assert.deepEqual(goldenCatalog.searchModels('beneteau', 'oceanis 40').map((hit) => hit.id), ['beneteau-oceanis-40', 'beneteau-oceanis-401', 'beneteau-oceanis-40-1']);
  });

  test('compiled search package avoids Unicode property escapes and Intl', () => {
    const dist = join(ROOT, 'packages', 'search', 'dist');
    for (const name of readdirSync(dist).filter((file) => file.endsWith('.js'))) {
      const source = readFileSync(join(dist, name), 'utf8');
      assert.doesNotMatch(source, /\\p\{|\\P\{|\bIntl\.|\bprocess\.|\bBuffer\b/, name);
    }
  });
});
