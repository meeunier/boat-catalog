/**
 * Commonness of a model, used to rank popular production boats ahead of custom or one-off
 * entries when match quality is close. A precomputed `prominence` (0-100) wins when the
 * snapshot carries one; otherwise an intrinsic estimate is derived from the snapshot fields
 * every model already has.
 */
import type { SnapshotMake, SnapshotModel } from '@boat-catalog/schema';
import { compactKey, tokenize } from './normalize.js';

/** Largest ranking bonus prominence adds to a match score (prominence 100). */
export const MAX_PROMINENCE_BONUS = 40;

/** Trim, racing, and one-off suffix tokens (`40 GTE`, `33 WK`, `FIRST 40 SK Rac Al`, `One-Off`). */
const SPECIALIZED_TOKENS = new Set([
  'gte', 'pte', 'mod', 'wk', 'dk', 'sk', 'fr', 'mh', 'od', 'cr', 'spec', 'cust', 'proto', 'prototype', 'rfm',
  'ik', 'lk', 'kb', 'bk', 'ck', 'fk', 'rac', 'alu', 'al', 'racing', 'draft', 'keel', 'bs', 'grunn',
]);
/** A metric draft embedded in a model designation: `40(1.90)`, `40.7x1.90`, `First 40 2.48`. */
const DRAFT_DECIMAL = /^[0-3]\.\d+$/;
const SHOUTED = /(?:^|[^A-Za-z])[A-Z]{3,}(?![A-Za-z])/;
const LOWER_WORD = /(?:^|[^A-Za-z])[A-Z]?[a-z]{2,}/;

function clamp(value: number): number {
  return Math.max(0, Math.min(100, value));
}

/** Penalty for specialized trim, draft-annotated, or one-off designations in the model name. */
function specializedDesignationPenalty(tokens: readonly string[]): number {
  let specialized = false;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (SPECIALIZED_TOKENS.has(token)) specialized = true;
    else if (index > 0 && DRAFT_DECIMAL.test(token)) specialized = true;
    else if (token === 'one' && tokens[index + 1] === 'off') specialized = true;
  }
  return specialized ? 14 : 0;
}

/**
 * Intrinsic prominence (0-100) from snapshot fields: family, variants, aliases, dimension
 * completeness, production span, minus penalties for specialized suffixes, single-year entries,
 * truncated builder prefixes (`Benet 40.7`) and LOA-less stubs.
 */
export function intrinsicProminence(model: SnapshotModel, make?: SnapshotMake): number {
  let score = 40;
  if (model.family) score += 8;
  score += Math.min(9, 3 * (model.variants?.length ?? 0));
  if ((model.aliases?.length ?? 0) > 0) score += 3;
  if (model.full_name) score += 2;
  score += typeof model.dims.loa_ft === 'number' ? 6 : -15;
  if (typeof model.dims.beam_ft === 'number') score += 2;
  const first = model.first_year;
  const last = model.last_year;
  if (typeof first === 'number' && typeof last === 'number') {
    if (last > first) score += 6;
    else if (last === first) score -= 6;
  }
  // Recent designs are what most people look up and list.
  if (Math.max(first ?? 0, last ?? 0) >= 2012) score += 4;
  const tokens = tokenize(model.model);
  score -= specializedDesignationPenalty(tokens);
  if (SHOUTED.test(model.model) && LOWER_WORD.test(model.model)) score -= 3;
  if (make && tokens.length > 1) {
    const makeKey = compactKey(make.name);
    const lead = tokens[0]!;
    if (lead.length >= 3 && lead.length < makeKey.length && makeKey.startsWith(lead) && /^[a-z]+$/.test(lead)) score -= 8;
    else if (compactKey(model.model).startsWith(makeKey)) score -= 5;
  }
  return clamp(Math.round(score));
}

/** Precomputed prominence when present and valid, otherwise the intrinsic estimate. */
export function modelProminence(model: SnapshotModel, make?: SnapshotMake): number {
  const precomputed = model.prominence;
  if (typeof precomputed === 'number' && Number.isFinite(precomputed)) return clamp(precomputed);
  return intrinsicProminence(model, make);
}

/** Ranking bonus (0..MAX_PROMINENCE_BONUS) for a prominence score. */
export function prominenceBonus(prominence: number): number {
  return Math.round(clamp(prominence) * MAX_PROMINENCE_BONUS) / 100;
}

/** Make weight (0..20): larger builders break ties over tiny ones within a match tier. */
export function makeWeight(modelCount: number): number {
  if (modelCount <= 0) return 0;
  return Math.round(Math.min(20, 4 * Math.log2(1 + modelCount)) * 10) / 10;
}
