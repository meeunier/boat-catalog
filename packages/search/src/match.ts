import type { QueryGroup } from './listing.js';
import { tokenize } from './normalize.js';

export interface PreparedText {
  text: string;
  tokens: string[];
  compact: string;
  /** Character offsets in `compact` where each token ends. */
  boundaries: Set<number>;
}

/** A query ready for scoring: its literal form plus the spellings each word may match. */
export interface PreparedQuery extends PreparedText {
  groups: QueryGroup[];
  /** Let every number match as a prefix (`36` -> `366`), not only the last word. */
  relaxed: boolean;
}

export function prepare(text: string): PreparedText {
  return prepareTokens(tokenize(text), text);
}

export function prepareTokens(tokens: string[], text = tokens.join(' ')): PreparedText {
  const boundaries = new Set<number>();
  let offset = 0;
  for (const token of tokens) {
    offset += token.length;
    boundaries.add(offset);
  }
  return { text, tokens, compact: tokens.join(''), boundaries };
}

/** The literal query: every token matches only its own spelling. */
export function literalQuery(prepared: PreparedText): PreparedQuery {
  return { ...prepared, groups: prepared.tokens.map((token) => ({ alts: [[token]], length: false })), relaxed: false };
}

/**
 * Match tiers. Higher is better; a score is its tier plus a closeness bonus.
 *
 * - EXACT (1049): same compact key (`R31cb` = `R-31 CB`, `Cdory` = `C-Dory`).
 * - REORDERED (926-930): every label word matched exactly, in another order or through
 *   listing shorthand (`320 Sundancer` for `Sundancer 320`, `340 DA` for `340 Sundancer`).
 *   Model years in the label (`(2003–2007)`) do not count as words.
 * - PREFIX_ALIGNED (900-948): the label starts with the query and the query ends on a token
 *   boundary (`oceanis 40` -> `Oceanis 40 CC`, `r31` -> `R-31 CB`). A bare number (`44`) is
 *   scored by word match instead, so `44 SUN Magic` does not outrank `Sun Odyssey 44 DS`.
 * - TOKENS_EXACT (820-849): every query word matches a whole label word, in any order, with
 *   label words left over (`first 40` style hits for `40`: `First 40`, `Oceanis 40 GTE`).
 * - PREFIX (800-849): the label starts with the query mid-token (`oceanis 40` -> `Oceanis 401`).
 * - NUMBER_PREFIX (800-843): every query word matches a label word, the last number as an
 *   unfinished designation (`40` -> `Oceanis 40.1`, `sundancer 3` -> `320 Sundancer`).
 * - TOKENS (700-740): every query word matches a label word, some words as unfinished
 *   prefixes (`pac` -> `Island Packet`, `sund 320` -> `320 Sundancer`).
 * - SUBSTRING (300-349): the compact label contains the compact query (needs a letter and 3+ chars).
 * - FUZZY (200): fallback typo-tolerant base tier (never displaces exact/prefix/substring hits).
 *
 * TOKENS_EXACT, PREFIX and NUMBER_PREFIX share a band on purpose: within it, commonness (prominence)
 * decides between `Oceanis 40.1`, `Oceanis 40 GTE` and `405 SD` for `Beneteau 40`.
 * Decimal tokens never match their undotted spelling: `401` does not match `40.1`.
 */
export const MatchTier = {
  EXACT: 1000,
  REORDERED: 930,
  PREFIX_ALIGNED: 900,
  TOKENS_EXACT: 820,
  PREFIX: 800,
  NUMBER_PREFIX: 800,
  TOKENS: 700,
  SUBSTRING: 300,
  FUZZY: 200,
} as const;

const NUMERIC = /^\d/;
/** Label words that do not count against a match: model years and `present`. */
const LABEL_NOISE = /^(?:1[89]\d\d|20[0-3]\d|present)$/;

/** `34` (a length) matches `340`, `345` or `34.5`, but not `3400`. */
function lengthCoded(candidate: string, token: string): boolean {
  if (candidate.length === token.length + 1) return /\d/.test(candidate.charAt(token.length));
  return candidate.charAt(token.length) === '.';
}

function tokensScore(query: PreparedQuery, label: PreparedText): number {
  const labelTokens = label.tokens;
  const used = new Array<boolean>(labelTokens.length).fill(false);
  const groups = query.groups;
  const lastGroup = groups.length - 1;
  let partial = 0;
  let wordPartial = 0;
  let decimal = 0;
  let expanded = 0;
  let fuzzyCost = 0;
  let inOrder = true;
  let previous = -1;
  const picks: number[] = [];
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g]!;
    let matched = false;
    for (let a = 0; a < group.alts.length && !matched; a++) {
      const alt = group.alts[a]!;
      const literal = a === 0;
      const altFuzzyCost = group.costs?.[a] ?? 0;
      picks.length = 0;
      let altPartial = 0;
      let altWordPartial = 0;
      let altDecimal = 0;
      for (let t = 0; t < alt.length; t++) {
        const token = alt[t]!;
        const numeric = NUMERIC.test(token);
        const lastWord = g === lastGroup && t === alt.length - 1;
        const allowPrefix = literal && (!numeric || lastWord || query.relaxed || group.length);
        const lengthOnly = numeric && group.length && !lastWord && !query.relaxed;
        let found = -1;
        let exact = false;
        for (let l = 0; l < labelTokens.length; l++) {
          if (used[l] || picks.includes(l)) continue;
          const candidate = labelTokens[l]!;
          if (candidate === token) {
            found = l;
            exact = true;
            break;
          }
          if (found === -1 && allowPrefix && candidate.startsWith(token) && (!lengthOnly || lengthCoded(candidate, token))) found = l;
        }
        if (found === -1) {
          picks.length = 0;
          break;
        }
        picks.push(found);
        if (!exact) {
          altPartial++;
          if (!numeric) altWordPartial++;
          else if (labelTokens[found]!.charAt(token.length) === '.') altDecimal++;
        }
      }
      if (picks.length !== alt.length) continue;
      matched = true;
      for (const pick of picks) used[pick] = true;
      if (picks[0]! < previous) inOrder = false;
      previous = picks[picks.length - 1]!;
      if (!literal && altFuzzyCost === 0) expanded++;
      fuzzyCost += altFuzzyCost;
      partial += altPartial;
      wordPartial += altWordPartial;
      decimal += altDecimal;
    }
    if (!matched) return 0;
  }
  let unmatched = 0;
  for (let l = 0; l < labelTokens.length; l++) if (!used[l] && !LABEL_NOISE.test(labelTokens[l]!)) unmatched++;
  let base: number;
  if (partial > 0) {
    const closeness = Math.max(0, Math.min(40, 49 - (label.compact.length - query.compact.length)));
    // An unfinished word (`pac` -> `Island Packet`) is a weaker hint than an unfinished model
    // number (`40` -> `Oceanis 40.1`, `3` -> `Sundancer 320`), which competes with PREFIX.
    if (wordPartial > 0) base = MatchTier.TOKENS + Math.max(0, closeness - 2 * expanded);
    // `40` -> `40.1` keeps the whole designation number; `40` -> `405` changes it.
    else base = MatchTier.NUMBER_PREFIX + Math.max(0, closeness - 2 * expanded + (decimal === partial ? 3 : 0));
  } else if (unmatched === 0) {
    base = MatchTier.REORDERED - 2 * Math.min(2, expanded);
  } else {
    base = MatchTier.TOKENS_EXACT + Math.max(0, 29 - 4 * unmatched - 2 * expanded - (inOrder ? 0 : 2));
  }
  if (fuzzyCost > 0) {
    return Math.max(1, Math.min(MatchTier.SUBSTRING - 1, Math.round((MatchTier.FUZZY + (base - MatchTier.TOKENS) * 0.25 - fuzzyCost * 30) * 100) / 100));
  }
  return base;
}

/**
 * A query ending in a number only prefix-matches when that number is the start of a single label
 * word: `oceanis 401` must not run across `Oceanis 40(1.90)` (compact `oceanis401.90`).
 */
function numberAligned(query: PreparedText, label: PreparedText): boolean {
  const last = query.tokens[query.tokens.length - 1];
  if (last === undefined || !NUMERIC.test(last)) return true;
  const start = query.compact.length - last.length;
  let offset = 0;
  for (const token of label.tokens) {
    if (offset === start) return token.startsWith(last);
    offset += token.length;
    if (offset > start) return false;
  }
  return false;
}

/** Score a prepared query (with listing spellings) against one label; 0 means no match. */
export function scoreQuery(query: PreparedQuery, label: PreparedText): number {
  if (!query.compact || !label.compact) return 0;
  if (label.compact === query.compact) return MatchTier.EXACT + 49;
  const closeness = Math.max(0, 49 - (label.compact.length - query.compact.length));
  let best = 0;
  if (label.compact.startsWith(query.compact) && numberAligned(query, label)) {
    // A bare model number (`44` after `Jeanneau`) carries no word order: `44 SUN Magic` is no
    // better a match than `Sun Odyssey 44 DS`, so it is scored as a word match below.
    const bareNumber = query.tokens.length === 1 && NUMERIC.test(query.compact);
    if (label.boundaries.has(query.compact.length) && !bareNumber) return MatchTier.PREFIX_ALIGNED + closeness;
    if (!bareNumber) best = MatchTier.PREFIX + closeness;
  }
  const tokens = tokensScore(query, label);
  if (tokens > best) best = tokens;
  if (best) return best;
  if (query.compact.length >= 3 && /[a-z]/.test(query.compact)) {
    const at = label.compact.indexOf(query.compact);
    // A trailing number must end a label word (`oceanis 401` is not inside `oceanis401.90`).
    const numberEnds = !NUMERIC.test(query.tokens[query.tokens.length - 1] ?? '') || label.boundaries.has(at + query.compact.length);
    if (at !== -1 && numberEnds) return MatchTier.SUBSTRING + closeness;
  }
  return 0;
}

/** Score `query` against one label, literally; 0 means no match. */
export function scoreText(query: PreparedText, label: PreparedText): number {
  return scoreQuery('groups' in query ? query as PreparedQuery : literalQuery(query), label);
}

export interface BestMatch {
  score: number;
  label: string;
}

export function bestMatch(query: PreparedText, labels: readonly PreparedText[]): BestMatch | null {
  const prepared = 'groups' in query ? query as PreparedQuery : literalQuery(query);
  let best: BestMatch | null = null;
  for (const label of labels) {
    const score = scoreQuery(prepared, label);
    if (score > 0 && (best === null || score > best.score)) best = { score, label: label.text };
  }
  return best;
}

/** Concatenated keys used as a cheap `includes` prefilter before full scoring. */
export function haystackOf(labels: readonly PreparedText[]): string {
  return labels.map((label) => `${label.compact} ${label.tokens.join(' ')}`).join('|');
}

export function mayMatch(query: PreparedText, haystack: string): boolean {
  if (haystack.includes(query.compact)) return true;
  const groups = 'groups' in query ? (query as PreparedQuery).groups : null;
  if (!groups) {
    for (const token of query.tokens) if (!haystack.includes(token)) return false;
    return true;
  }
  for (const group of groups) {
    if (!group.alts.some((alt) => alt.every((token) => haystack.includes(token)))) return false;
  }
  return true;
}
