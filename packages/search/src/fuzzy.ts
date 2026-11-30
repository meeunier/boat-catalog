/**
 * Fat-thumb-tolerant fuzzy matching for vessel makes, families and models. Pure, deterministic
 * and zero-dependency (no Intl, Unicode property escapes or Node globals) so browsers, Node and
 * Hermes produce identical results.
 *
 * Uses a 26-bit character mask prefilter followed by QWERTY keyboard-weighted Optimal String
 * Alignment (Damerau-Levenshtein) with optional prefix matching. Digits are never fuzzed so
 * model numbers (`40` vs `41`, `40.1` vs `401`, `367` vs `36.7`) stay strict.
 */
import type { PreparedText } from './match.js';

export interface VocabEntry {
  word: string;
  mask: number;
  len: number;
}

export interface FuzzyVocab {
  entries: readonly VocabEntry[];
  exact: ReadonlySet<string>;
}

export interface FuzzyCandidate {
  word: string;
  cost: number;
}

export interface FuzzyLabelMatch {
  cost: number;
  label: string;
  /** True when every label word was covered (not a leading-word prefix of a multi-word make). */
  whole: boolean;
}

const KEY_POS: Readonly<Record<string, readonly [number, number]>> = {
  q: [0, 0], w: [0, 1], e: [0, 2], r: [0, 3], t: [0, 4], y: [0, 5], u: [0, 6], i: [0, 7], o: [0, 8], p: [0, 9],
  a: [1, 0.25], s: [1, 1.25], d: [1, 2.25], f: [1, 3.25], g: [1, 4.25], h: [1, 5.25], j: [1, 6.25], k: [1, 7.25], l: [1, 8.25],
  z: [2, 0.75], x: [2, 1.75], c: [2, 2.75], v: [2, 3.75], b: [2, 4.75], n: [2, 5.75], m: [2, 6.75],
};

/** 26x26 flat adjacency matrix: 1 if keys are equal or immediate QWERTY neighbors (distance <= 1.35). */
const ADJACENT = new Uint8Array(26 * 26);
(() => {
  const letters = Object.keys(KEY_POS);
  for (const a of letters) {
    const ai = a.charCodeAt(0) - 97;
    const [ar, ac] = KEY_POS[a]!;
    for (const b of letters) {
      const bi = b.charCodeAt(0) - 97;
      const [br, bc] = KEY_POS[b]!;
      const dr = ar - br;
      const dc = ac - bc;
      if (dr * dr + dc * dc <= 1.35 * 1.35) ADJACENT[ai * 26 + bi] = 1;
    }
  }
})();

const ALPHA_WORD = /^[a-z]{3,}$/;
const PURE_ALPHA = /^[a-z]+$/;
const MIN_OP_COST = 0.45;
const ADJ_INSERT_COST = 0.45;
const INSERT_COST = 0.85;
const DOUBLE_DELETE_COST = 0.45;
const DELETE_COST = 0.75;
const ADJ_SUB_COST = 0.55;
const SUB_COST = 1.0;
const TRANSPOSE_COST = 0.5;
const EXACT_PREFIX_PENALTY = 0.15;
const FUZZY_PREFIX_PENALTY = 0.65;
const MAX_PREFIX_COST = 1.2;

/** Reusable DP scratch rows (synchronous single-threaded execution, grown on demand). */
let dpRowA = new Float64Array(64);
let dpRowB = new Float64Array(64);
let dpRowC = new Float64Array(64);

function ensureDpCapacity(size: number): void {
  if (dpRowA.length >= size) return;
  let next = dpRowA.length;
  while (next < size) next *= 2;
  dpRowA = new Float64Array(next);
  dpRowB = new Float64Array(next);
  dpRowC = new Float64Array(next);
}

function isLetterCode(code: number): boolean {
  return code >= 97 && code <= 122;
}

function isAdjacentCode(a: number, b: number): boolean {
  if (!isLetterCode(a) || !isLetterCode(b)) return false;
  return ADJACENT[(a - 97) * 26 + (b - 97)] === 1;
}

/** 26-bit lowercase ASCII letter presence mask. */
export function charMask(text: string): number {
  let mask = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i) - 97;
    if (code >= 0 && code < 26) mask |= 1 << code;
  }
  return mask;
}

function popcount32(x: number): number {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** Whether a token is eligible for fuzzy expansion (3+ pure ASCII letters, no digits). */
export function isFuzzableToken(token: string): boolean {
  return ALPHA_WORD.test(token);
}

/** Maximum allowed weighted edit cost for comparing strings of length `queryLen` and `targetLen`. */
export function fuzzyBudget(queryLen: number, targetLen: number): number {
  if (Math.min(queryLen, targetLen) < 3) return -1;
  const maxLen = Math.max(queryLen, targetLen);
  if (maxLen <= 3) return 0.6;
  if (maxLen === 4) return 1.0;
  if (maxLen <= 6) return 1.5;
  return Math.min(2.6, Math.max(2.0, maxLen * 0.28));
}

function withinRelativeCost(cost: number, queryLen: number, targetLen: number): boolean {
  const maxLen = Math.max(queryLen, targetLen);
  return cost <= maxLen * 0.30 + 1e-9 && cost <= targetLen * 0.40 + 1e-9;
}

interface DistanceResult {
  cost: number;
  whole: boolean;
}

const NO_MATCH: DistanceResult = { cost: Infinity, whole: false };

function fuzzyDistanceDetail(query: string, target: string, allowPrefix: boolean): DistanceResult {
  const m = query.length;
  const n = target.length;
  if (m === 0 || n === 0) return NO_MATCH;
  if (query === target) return { cost: 0, whole: true };
  if (allowPrefix && target.startsWith(query)) return { cost: EXACT_PREFIX_PENALTY, whole: false };

  const fullMax = fuzzyBudget(m, n);
  const canPrefix = allowPrefix && m >= 4 && n > m - 2;
  const maxCost = canPrefix ? Math.max(fullMax, MAX_PREFIX_COST) : fullMax;
  if (maxCost < 0) return NO_MATCH;

  const maxEditsByLen = Math.floor(maxCost / MIN_OP_COST + 1e-9);
  if (m - n > maxEditsByLen) return NO_MATCH;
  if (!canPrefix && n - m > maxEditsByLen) return NO_MATCH;

  ensureDpCapacity(n + 1);
  let prev2 = dpRowA;
  let prev = dpRowB;
  let curr = dpRowC;

  prev[0] = 0;
  for (let j = 1; j <= n; j++) {
    const tc = target.charCodeAt(j - 1);
    if (!isLetterCode(tc)) {
      prev[j] = Infinity;
    } else {
      const delCost = j >= 2 && tc === target.charCodeAt(j - 2) ? DOUBLE_DELETE_COST : DELETE_COST;
      prev[j] = prev[j - 1]! + delCost;
    }
  }

  for (let i = 1; i <= m; i++) {
    const qc = query.charCodeAt(i - 1);
    const qLetter = isLetterCode(qc);
    const insAt0 = !qLetter
      ? Infinity
      : isAdjacentCode(qc, target.charCodeAt(0)) ? ADJ_INSERT_COST : INSERT_COST;
    curr[0] = prev[0]! + insAt0;
    let rowMin = curr[0]!;

    for (let j = 1; j <= n; j++) {
      const tc = target.charCodeAt(j - 1);
      let best = Infinity;

      if (qc === tc) {
        best = prev[j - 1]!;
      } else if (qLetter && isLetterCode(tc)) {
        const sub = prev[j - 1]! + (isAdjacentCode(qc, tc) ? ADJ_SUB_COST : SUB_COST);
        if (sub < best) best = sub;
      }

      if (qLetter) {
        const adjPrev = isAdjacentCode(qc, tc);
        const adjNext = j < n && isAdjacentCode(qc, target.charCodeAt(j));
        const ins = prev[j]! + (adjPrev || adjNext ? ADJ_INSERT_COST : INSERT_COST);
        if (ins < best) best = ins;
      }

      if (isLetterCode(tc)) {
        const delCost = j >= 2 && tc === target.charCodeAt(j - 2) ? DOUBLE_DELETE_COST : DELETE_COST;
        const del = curr[j - 1]! + delCost;
        if (del < best) best = del;
      }

      if (
        i >= 2 && j >= 2
        && qLetter && isLetterCode(tc)
        && qc === target.charCodeAt(j - 2)
        && query.charCodeAt(i - 2) === tc
      ) {
        const trans = prev2[j - 2]! + TRANSPOSE_COST;
        if (trans < best) best = trans;
      }

      curr[j] = best;
      if (best < rowMin) rowMin = best;
    }

    if (rowMin > maxCost + 1e-9) return NO_MATCH;
    const tmp = prev2;
    prev2 = prev;
    prev = curr;
    curr = tmp;
  }

  let bestCost = Infinity;
  let bestWhole = false;
  const fullCost = prev[n]!;
  if (fullMax >= 0 && fullCost <= fullMax + 1e-9 && withinRelativeCost(fullCost, m, n)) {
    bestCost = fullCost;
    bestWhole = true;
  }

  // Only fall back to prefix-clipped matching when no full-word alignment fits the budget,
  // so a one-letter typo of a whole builder name (`carvr` -> `carver`) stays a whole match.
  if (!bestWhole && canPrefix) {
    const jStart = Math.max(4, m - 2);
    const jEnd = Math.min(n - 1, m + 2);
    for (let j = jStart; j <= jEnd; j++) {
      const pCost = prev[j]!;
      const pBudget = Math.min(MAX_PREFIX_COST, fuzzyBudget(m, j));
      if (pBudget >= 0 && pCost <= pBudget + 1e-9 && withinRelativeCost(pCost, m, j)) {
        const penalized = pCost + (pCost === 0 ? EXACT_PREFIX_PENALTY : FUZZY_PREFIX_PENALTY);
        if (penalized < bestCost) {
          bestCost = penalized;
          bestWhole = false;
        }
      }
    }
  }

  return Number.isFinite(bestCost) ? { cost: bestCost, whole: bestWhole } : NO_MATCH;
}

/**
 * Keyboard-weighted Optimal String Alignment distance from `query` to `target`.
 * Returns `Infinity` when no alignment satisfies the edit budget and relative-cost guards.
 * Non-letter characters (digits, decimal points) must match identically and are never fuzzed.
 */
export function fuzzyDistance(query: string, target: string, allowPrefix = false): number {
  return fuzzyDistanceDetail(query, target, allowPrefix).cost;
}

/** Build a deterministic sorted vocabulary of unique 3+ letter alphabetic tokens. */
export function buildVocab(words: Iterable<string>): FuzzyVocab {
  const exact = new Set<string>();
  for (const word of words) {
    if (ALPHA_WORD.test(word)) exact.add(word);
  }
  const sorted = [...exact].sort();
  const entries: VocabEntry[] = sorted.map((word) => ({ word, mask: charMask(word), len: word.length }));
  return { entries, exact };
}

/** Sound lower bound on edit cost from `extra` query letters absent from the target mask. */
function maskCostLowerBound(extra: number, lenExcess: number): number {
  const pureIns = extra < lenExcess ? extra : lenExcess;
  return pureIns * ADJ_INSERT_COST + (extra - pureIns) * ADJ_SUB_COST;
}

/** Sound upper bound on allowed cost combining `fuzzyBudget` and `withinRelativeCost`. */
function effectiveFullMax(queryLen: number, targetLen: number): number {
  const budget = fuzzyBudget(queryLen, targetLen);
  if (budget < 0) return -1;
  const maxLen = Math.max(queryLen, targetLen);
  return Math.min(budget, maxLen * 0.30, targetLen * 0.40);
}

/** Resolve one alphabetic token against a vocabulary, returning top matches sorted by cost. */
export function resolveVocabToken(
  token: string,
  vocab: FuzzyVocab,
  options: { allowPrefix?: boolean; limit?: number } = {},
): FuzzyCandidate[] {
  if (!isFuzzableToken(token)) return [];
  const allowPrefix = options.allowPrefix ?? false;
  const limit = options.limit ?? 5;
  const qLen = token.length;
  const qMask = charMask(token);
  const hits: FuzzyCandidate[] = [];

  for (const entry of vocab.entries) {
    const wLen = entry.len;
    const fullMax = effectiveFullMax(qLen, wLen);
    const canPrefix = allowPrefix && qLen >= 4 && wLen > qLen - 2;
    const prefixMax = canPrefix ? Math.min(MAX_PREFIX_COST, (qLen + 2) * 0.30) : -1;
    const maxCost = fullMax > prefixMax ? fullMax : prefixMax;
    if (maxCost < 0) continue;

    const maxOps = Math.floor(maxCost / MIN_OP_COST + 1e-9);
    if (qLen - wLen > maxOps) continue;
    if (!canPrefix && wLen - qLen > maxOps) continue;

    const extraInQuery = popcount32(qMask & ~entry.mask);
    const lenExcess = canPrefix ? Math.min(2, Math.max(0, qLen - 4)) : Math.max(0, qLen - wLen);
    if (maskCostLowerBound(extraInQuery, lenExcess) > maxCost + 1e-9) continue;
    if (!canPrefix) {
      const missingInQuery = popcount32(entry.mask & ~qMask);
      if (maskCostLowerBound(missingInQuery, Math.max(0, wLen - qLen)) > maxCost + 1e-9) continue;
    }

    const cost = fuzzyDistanceDetail(token, entry.word, allowPrefix).cost;
    if (Number.isFinite(cost)) hits.push({ word: entry.word, cost });
  }

  hits.sort((a, b) => a.cost - b.cost || (a.word < b.word ? -1 : a.word > b.word ? 1 : 0));
  return hits.slice(0, limit);
}

/**
 * Score a prepared query against one label using both compact-string fuzzy alignment (catches
 * missing/extra spaces like `gramndbansdks` or `gr and banks`) and token-by-token fuzzy alignment
 * (catches multi-word fat-thumb typos like `gramnd bansdks` and mid-word prefixes like `gramnd ban`).
 */
export function fuzzyLabelCost(
  query: PreparedText,
  label: PreparedText,
  allowPrefix = true,
  queryCompactMask = charMask(query.compact),
  labelCompactMask = charMask(label.compact),
): { cost: number; whole: boolean } | null {
  if (!query.compact || !label.compact) return null;

  let bestCost = Infinity;
  let bestWhole = false;

  // 1. Compact-key fuzzy match (handles missing/extra spaces and single-word typos).
  // When the query has more tokens than the label (`mainship pilt` vs `mainship`), only allow
  // compact matching for a split word (`ben eteau` vs `beneteau`), never absorbing a trailing
  // model word as cheap insertions past the end of the builder name.
  const qLen = query.compact.length;
  const lLen = label.compact.length;
  const allowCompact = query.tokens.length <= label.tokens.length
    || (qLen <= lLen + 1 && query.tokens[0] !== label.tokens[0]);
  if (allowCompact && qLen >= 3 && lLen >= 3) {
    const fullMax = effectiveFullMax(qLen, lLen);
    const canPrefix = allowPrefix && qLen >= 4 && lLen > qLen - 2;
    const prefixMax = canPrefix ? Math.min(MAX_PREFIX_COST, (qLen + 2) * 0.30) : -1;
    const maxCost = fullMax > prefixMax ? fullMax : prefixMax;
    if (maxCost >= 0) {
      const maxOps = Math.floor(maxCost / MIN_OP_COST + 1e-9);
      const extraBits = popcount32(queryCompactMask & ~labelCompactMask);
      const lenExcess = canPrefix ? Math.min(2, Math.max(0, qLen - 4)) : Math.max(0, qLen - lLen);
      if (
        qLen - lLen <= maxOps
        && maskCostLowerBound(extraBits, lenExcess) <= maxCost + 1e-9
        && (canPrefix || (
          lLen - qLen <= maxOps
          && maskCostLowerBound(popcount32(labelCompactMask & ~queryCompactMask), Math.max(0, lLen - qLen)) <= maxCost + 1e-9
        ))
      ) {
        const compact = fuzzyDistanceDetail(query.compact, label.compact, allowPrefix);
        if (Number.isFinite(compact.cost)) {
          bestCost = compact.cost;
          bestWhole = compact.whole;
        }
      }
    }
  }

  // 2. Token-by-token fuzzy match (handles per-word typos like `gramnd bansdks` and `gramnd ban`).
  const qTokens = query.tokens;
  const lTokens = label.tokens;
  if (qTokens.length > 0 && qTokens.length <= lTokens.length) {
    // Cheap mask check across full query vs label before per-token DP.
    const maxTotalOps = qTokens.length * 4;
    if (popcount32(queryCompactMask & ~labelCompactMask) <= maxTotalOps) {
      const used = new Array<boolean>(lTokens.length).fill(false);
      let total = 0;
      let inOrder = true;
      let previous = -1;
      let matchedAll = true;

      for (let qi = 0; qi < qTokens.length; qi++) {
        const qTok = qTokens[qi]!;
        const isLast = qi === qTokens.length - 1;
        let bestTokIdx = -1;
        let bestTokCost = Infinity;

        for (let li = 0; li < lTokens.length; li++) {
          if (used[li]) continue;
          const lTok = lTokens[li]!;
          let tokCost = Infinity;
          if (lTok === qTok) {
            tokCost = 0;
          } else if (
            (allowPrefix || isLast)
            && PURE_ALPHA.test(qTok)
            && (qTokens.length >= 2 || qTok.length >= 3)
            && lTok.startsWith(qTok)
          ) {
            tokCost = isLast ? 0.1 : 0.2;
          } else if (isFuzzableToken(qTok) && isFuzzableToken(lTok)) {
            const qTokLen = qTok.length;
            const lTokLen = lTok.length;
            const tokPrefix = allowPrefix && isLast;
            const tokFullMax = effectiveFullMax(qTokLen, lTokLen);
            const tokCanPrefix = tokPrefix && qTokLen >= 4 && lTokLen > qTokLen - 2;
            const tokPrefixMax = tokCanPrefix ? Math.min(MAX_PREFIX_COST, (qTokLen + 2) * 0.30) : -1;
            const tokMaxCost = tokFullMax > tokPrefixMax ? tokFullMax : tokPrefixMax;
            if (tokMaxCost >= 0) {
              const tokMaxOps = Math.floor(tokMaxCost / MIN_OP_COST + 1e-9);
              if (qTokLen - lTokLen <= tokMaxOps && (tokCanPrefix || lTokLen - qTokLen <= tokMaxOps)) {
                const qtMask = charMask(qTok);
                const ltMask = charMask(lTok);
                const tokLenExcess = tokCanPrefix ? Math.min(2, Math.max(0, qTokLen - 4)) : Math.max(0, qTokLen - lTokLen);
                if (
                  maskCostLowerBound(popcount32(qtMask & ~ltMask), tokLenExcess) <= tokMaxCost + 1e-9
                  && (tokCanPrefix || maskCostLowerBound(popcount32(ltMask & ~qtMask), Math.max(0, lTokLen - qTokLen)) <= tokMaxCost + 1e-9)
                ) {
                  tokCost = fuzzyDistanceDetail(qTok, lTok, tokPrefix).cost;
                }
              }
            }
          }
          if (tokCost < bestTokCost) {
            bestTokCost = tokCost;
            bestTokIdx = li;
            if (tokCost === 0) break;
          }
        }

        if (bestTokIdx === -1 || !Number.isFinite(bestTokCost)) {
          matchedAll = false;
          break;
        }
        used[bestTokIdx] = true;
        if (bestTokIdx < previous) inOrder = false;
        previous = bestTokIdx;
        total += bestTokCost;
      }

      if (matchedAll) {
        const unmatched = lTokens.length - qTokens.length;
        const whole = unmatched === 0;
        const adjustedCost = total + unmatched * 0.25 + (inOrder ? 0 : 0.15);
        // Average per-token cost guard so multi-word gibberish cannot stack weak matches.
        if (total / qTokens.length <= 1.85 && adjustedCost < bestCost) {
          bestCost = adjustedCost;
          bestWhole = whole;
        }
      }
    }
  }

  return Number.isFinite(bestCost) ? { cost: bestCost, whole: bestWhole } : null;
}

/** Find the lowest-cost fuzzy match across a make/family's labels. */
export function bestFuzzyLabel(
  query: PreparedText,
  labels: readonly PreparedText[],
  allowPrefix = true,
  labelMasks?: readonly number[],
): FuzzyLabelMatch | null {
  const queryMask = charMask(query.compact);
  let best: FuzzyLabelMatch | null = null;
  for (let i = 0; i < labels.length; i++) {
    const label = labels[i]!;
    const match = fuzzyLabelCost(query, label, allowPrefix, queryMask, labelMasks ? labelMasks[i]! : charMask(label.compact));
    if (!match) continue;
    if (best === null || match.cost < best.cost || (match.cost === best.cost && match.whole && !best.whole)) {
      best = { cost: match.cost, label: label.text, whole: match.whole };
    }
  }
  return best;
}

/**
 * Generate space-repaired token readings for accidental extra spaces inside an alphabetic word
 * (`ben eteau 40` -> `beneteau 40`, `sun dancr 320` -> `sundancr 320`, `gr and banks` -> `grand banks`).
 * Merges adjacent alphabetic tokens when the joined form is in `vocab.exact`, or when at least one
 * half is not itself a vocabulary word and the joined form fuzzy-matches a vocabulary word.
 */
export function mergeSplitAlphaTokens(
  tokens: readonly string[],
  vocab: FuzzyVocab,
  joinCache?: Map<string, boolean>,
): string[][] {
  if (tokens.length < 2) return [];
  const results: string[][] = [];
  const seen = new Set<string>();

  for (let i = 0; i < tokens.length - 1; i++) {
    const a = tokens[i]!;
    const b = tokens[i + 1]!;
    if (!PURE_ALPHA.test(a) || !PURE_ALPHA.test(b)) continue;
    const joined = a + b;
    let ok = joinCache?.get(joined);
    if (ok === undefined) {
      ok = vocab.exact.has(joined)
        || ((!vocab.exact.has(a) || !vocab.exact.has(b))
          && isFuzzableToken(joined)
          && resolveVocabToken(joined, vocab, { allowPrefix: false, limit: 1 }).length > 0);
      joinCache?.set(joined, ok);
    }
    if (!ok) continue;
    const merged = [...tokens.slice(0, i), joined, ...tokens.slice(i + 2)];
    const key = merged.join(' ');
    if (!seen.has(key)) {
      seen.add(key);
      results.push(merged);
    }
  }

  return results;
}
