/**
 * Exact-trim bypass for `simplify`, shared by the memory engine and the SQLite FTS engine so
 * both keep the same group members apart. Pure and portable (no Intl or Node globals).
 */
import { compactKey, tokenize } from './normalize.js';

/** A matching member of one floorplan/series group, by its canonical names only (never aliases). */
export interface GroupMemberNames {
  model: string;
  fullName?: string | null;
}

/**
 * Which members of one group (all of one make) the query names exactly, aligned with
 * `members`. A member is named exactly when the query is its designation, make and
 * designation, or full name (`22 LFB`, `Bennington 22 LFB`), or when the query holds every
 * token of its designation and one that neither the group label nor any sibling's designation
 * carries. Aliases never count, so a sibling whose alias is `22 LFB` cannot hide the member
 * whose designation is `22 LFB`.
 */
export function exactTrimFlags(
  query: string,
  makeNames: string | readonly string[],
  groupLabel: string | null,
  members: readonly GroupMemberNames[],
): boolean[] {
  const queryKey = compactKey(query);
  const queryTokens = new Set(tokenize(query));
  const labelTokens = tokenize(groupLabel ?? '');
  const labelTokenSet = new Set(labelTokens);
  const makeList = typeof makeNames === 'string' ? [makeNames] : makeNames;
  const own = members.map((member) => tokenize(member.model));
  const ownSets = own.map((tokens) => new Set(tokens));
  return members.map((member, index) => {
    const tokens = own[index]!;
    if (tokens.length === 0 || !queryKey) return false;
    // A designation names a distinguishing trim when one of its tokens is missing from the
    // group label (`lfb` against `Bennington 22 L Line`, even beside sibling `22 LFB 2`) or
    // from a sibling's designation. A base designation whose every token is in the label and
    // in every sibling (`380` in `Lagoon 380 / 380 S2`, `30` in `Catalina 30 / MkII / MkIII`)
    // names the group itself.
    const distinguishes = tokens.some((token) => (labelTokenSet.size > 0 && !labelTokenSet.has(token))
      || ownSets.some((other, otherIndex) => otherIndex !== index && !other.has(token)));
    if (!distinguishes) return false;
    const names = [member.model, member.fullName ?? '', ...makeList.map((label) => `${label} ${member.model}`)];
    if (names.some((name) => name && compactKey(name) === queryKey)) return true;
    if (!tokens.every((token) => queryTokens.has(token))) return false;
    const shared = new Set(labelTokenSet);
    own.forEach((other, otherIndex) => {
      if (otherIndex !== index) for (const token of other) shared.add(token);
    });
    return tokens.some((token) => !shared.has(token));
  });
}
