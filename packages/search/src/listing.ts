/**
 * How boat owners and brokers actually type a boat: listing shorthand (`340 DA`, `Carver 36 MY`),
 * builder nicknames (`Whaler`, `KK`, `Cat 30`), unit noise (`40ft`, `34'`, `40-foot`) and
 * model years (`2006 Sea Ray 240 Sundancer`). Pure, deterministic, no Intl or Unicode property
 * escapes, so it behaves the same in browsers, Node and Hermes.
 */
import { foldText, tokenize } from './normalize.js';

/** One query word (or phrase) and the spellings it may match, the literal spelling first. */
export interface QueryGroup {
  alts: string[][];
  /** Optional fuzzy edit cost per entry in `alts` (0 or omitted for literal/shorthand). */
  costs?: number[];
  /** A number the query marks as a length (`40ft`, `34'`): may match `340` or `40.1`. */
  length: boolean;
}

/** A listing-style reading of the query. */
export interface QueryReading {
  tokens: string[];
  /** Model year the query names (`2006 Sea Ray 240`), removed from `tokens`. */
  year: number | null;
  /** Numbers the query marks as lengths. */
  lengths: Set<string>;
}

/**
 * Listing shorthand. Each entry is one meaning: its abbreviations and its spelled-out forms.
 * An abbreviation in the query also matches every form of every meaning it has; a spelled-out
 * form also matches the abbreviations and the other spellings of its own meaning.
 */
const SHORTHAND: readonly { abbr: readonly string[]; forms: readonly string[] }[] = [
  { abbr: ['da'], forms: ['sundancer'] },
  { abbr: ['my'], forms: ['motor yacht', 'motoryacht'] },
  { abbr: ['sb'], forms: ['sedan bridge'] },
  { abbr: ['sb'], forms: ['sunbridge', 'sun bridge'] },
  { abbr: ['fb'], forms: ['flybridge', 'fly bridge', 'fly'] },
  { abbr: ['ph'], forms: ['pilothouse', 'pilot house'] },
  { abbr: ['cc'], forms: ['center console', 'centre console'] },
  { abbr: ['cc'], forms: ['center cockpit', 'centre cockpit'] },
  { abbr: ['cb'], forms: ['command bridge'] },
  { abbr: ['cb'], forms: ['centerboard', 'centreboard'] },
  { abbr: ['ec'], forms: ['express cruiser'] },
  { abbr: ['ex', 'exp'], forms: ['express'] },
  { abbr: ['sd'], forms: ['shoal draft'] },
  { abbr: ['sd'], forms: ['sundeck', 'sun deck'] },
  { abbr: ['dk'], forms: ['deep keel'] },
  { abbr: ['ob'], forms: ['outboard'] },
  { abbr: ['ib'], forms: ['inboard'] },
  { abbr: ['sf'], forms: ['sportfish', 'sport fish', 'sportfisherman', 'sport fisherman'] },
  { abbr: ['sf'], forms: ['sun fast'] },
  { abbr: ['dc'], forms: ['dual console'] },
  { abbr: ['wa'], forms: ['walkaround', 'walk around'] },
  { abbr: ['br'], forms: ['bowrider'] },
  { abbr: ['so'], forms: ['sun odyssey'] },
  { abbr: ['ac'], forms: ['aft cabin'] },
  { abbr: ['ht'], forms: ['hardtop', 'hard top'] },
  { abbr: ['lrc'], forms: ['long range cruiser'] },
  { abbr: ['conv'], forms: ['convertible'] },
  { abbr: ['sdn'], forms: ['sedan'] },
];

interface ShorthandIndex {
  /** abbreviation -> alternative token sequences */
  byAbbr: Map<string, string[][]>;
  /** first token of a spelled-out form -> [form tokens, alternatives] (longest first) */
  byForm: Map<string, { form: string[]; alts: string[][] }[]>;
}

function key(tokens: readonly string[]): string {
  return tokens.join(' ');
}

function pushUnique(list: string[][], seen: Set<string>, tokens: string[]): void {
  const k = key(tokens);
  if (seen.has(k)) return;
  seen.add(k);
  list.push(tokens);
}

const SHORTHAND_INDEX: ShorthandIndex = (() => {
  const byAbbr = new Map<string, string[][]>();
  const abbrSeen = new Map<string, Set<string>>();
  const byForm = new Map<string, { form: string[]; alts: string[][] }[]>();
  for (const meaning of SHORTHAND) {
    const forms = meaning.forms.map((form) => form.split(' '));
    for (const abbr of meaning.abbr) {
      const list = byAbbr.get(abbr) ?? [[abbr]];
      const seen = abbrSeen.get(abbr) ?? new Set([abbr]);
      for (const form of forms) pushUnique(list, seen, form);
      byAbbr.set(abbr, list);
      abbrSeen.set(abbr, seen);
    }
    for (const form of forms) {
      const alts: string[][] = [];
      const seen = new Set<string>();
      pushUnique(alts, seen, form);
      for (const other of forms) pushUnique(alts, seen, other);
      for (const abbr of meaning.abbr) pushUnique(alts, seen, [abbr]);
      const entries = byForm.get(form[0]!) ?? [];
      entries.push({ form, alts });
      entries.sort((a, b) => b.form.length - a.form.length);
      byForm.set(form[0]!, entries);
    }
  }
  return { byAbbr, byForm };
})();

const ROMAN: Readonly<Record<string, string>> = { i: '1', ii: '2', iii: '3', iv: '4', v: '5', vi: '6' };
const DIGIT_ROMAN: Readonly<Record<string, string>> = { 1: 'i', 2: 'ii', 3: 'iii', 4: 'iv', 5: 'v', 6: 'vi' };
const MK_JOINED = /^mk(i{1,3}|iv|vi?)$/;

/** `Mk II`, `MkII`, `Mk 2`, `Mark II` all spell the same mark. */
function markAlts(literal: string[], mark: string): string[][] {
  const roman = ROMAN[mark] ? mark : DIGIT_ROMAN[mark];
  const digit = ROMAN[mark] ?? (DIGIT_ROMAN[mark] ? mark : undefined);
  if (!roman || !digit) return [literal];
  const alts: string[][] = [];
  const seen = new Set<string>();
  for (const tokens of [literal, ['mk', roman], [`mk${roman}`], ['mk', digit], ['mark', roman], ['mark', digit]]) {
    pushUnique(alts, seen, tokens);
  }
  return alts;
}

/**
 * Group query tokens with the spellings each may match. The literal spelling always comes
 * first so an exact designation (`R-31 CB`, `405 SD`) still wins over an expansion.
 */
export function queryGroups(tokens: readonly string[], lengths: ReadonlySet<string> = new Set()): QueryGroup[] {
  const groups: QueryGroup[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    const next = tokens[index + 1];
    if ((token === 'mk' || token === 'mark') && next !== undefined && (ROMAN[next] || DIGIT_ROMAN[next])) {
      groups.push({ alts: markAlts([token, next], next), length: false });
      index++;
      continue;
    }
    const joined = MK_JOINED.exec(token);
    if (joined) {
      groups.push({ alts: markAlts([token], joined[1]!), length: false });
      continue;
    }
    const phrase = SHORTHAND_INDEX.byForm.get(token)?.find(({ form }) => form.every((part, offset) => tokens[index + offset] === part));
    if (phrase) {
      groups.push({ alts: phrase.alts, length: false });
      index += phrase.form.length - 1;
      continue;
    }
    const expansions = SHORTHAND_INDEX.byAbbr.get(token);
    groups.push({ alts: expansions ?? [[token]], length: lengths.has(token) });
  }
  return groups;
}

const UNIT = /(\d+(?:\.\d+)?)\s*(?:'|’|′|-?\s*(?:footer|feet|foot|ft)(?![a-z]))\.?/g;
const YEAR = /^(?:19[5-9]\d|20[0-2]\d|2030)$/;

/** A four-digit model year between 1950 and 2030. */
export function isYearToken(token: string): boolean {
  return YEAR.test(token);
}

/**
 * Listing readings of a query, the literal one first. Unit markers (`40ft`, `34'`, `40-foot`)
 * are dropped and their number remembered as a length. When the query names a model year next
 * to other words (`1988 Catalina 30`, `Ranger R31 2022`), a second reading without the year is
 * added; the literal reading stays so a designation such as `Bayliner 1950` still matches.
 */
export function readQuery(query: string): QueryReading[] {
  const lengths = new Set<string>();
  const cleaned = foldText(query).replace(UNIT, (_match, number: string) => {
    lengths.add(number);
    return ` ${number} `;
  });
  const tokens = tokenize(cleaned);
  const readings: QueryReading[] = [{ tokens, year: null, lengths }];
  const yearIndexes: number[] = [];
  tokens.forEach((token, index) => {
    if (isYearToken(token)) yearIndexes.push(index);
  });
  if (yearIndexes.length > 0 && tokens.length > 1) {
    // Remove one candidate year at a time so queries with a year and a four-digit model
    // designation (`1998 Bayliner 1950`) preserve the designation token.
    for (const index of yearIndexes) {
      const without = tokens.filter((_, i) => i !== index);
      if (without.length > 0) readings.push({ tokens: without, year: Number(tokens[index]), lengths });
    }
  }
  return readings;
}

/**
 * Builder nicknames heard on the docks and in listings, keyed by the builder's compact name.
 * `context` nicknames only apply next to a model number (`Cat 30` is a Catalina, `cat` alone
 * stays a catamaran search).
 */
export const MAKE_NICKNAMES: Readonly<Record<string, { aliases?: readonly string[]; context?: readonly string[] }>> = {
  beneteau: { aliases: ['Bene'] },
  bostonwhaler: { aliases: ['Whaler', 'BW'] },
  gradywhite: { aliases: ['Grady'] },
  grandbanks: { aliases: ['GB'] },
  oceanalexander: { aliases: ['OA'] },
  hallbergrassy: { aliases: ['HR', 'Hallberg'] },
  tollycraft: { aliases: ['Tolly'] },
  searay: { aliases: ['SR'] },
  kadeykrogen: { aliases: ['KK', 'Krogen'] },
  catalina: { context: ['Cat'] },
  rangertugs: { aliases: ['Ranger'] },
  rangeryachts: { aliases: ['Ranger'] },
  islandpacket: { aliases: ['IP'] },
  fountainepajot: { aliases: ['FP'] },
  pacificseacraft: { aliases: ['PSC'] },
  fourwinns: { aliases: ['4 Winns'] },
  cc: { aliases: ['C and C', 'C & C'] },
  cantieredelpardo: { aliases: ['Grand Soleil', 'Del Pardo'] },
  nautorswan: { aliases: ['Swan'] },
  jboats: { aliases: ['J Boats'] },
  chriscraft: { aliases: ['Chris Craft'] },
};
