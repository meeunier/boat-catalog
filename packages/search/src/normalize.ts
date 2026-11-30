/**
 * Retrieval normalisation shared by every runtime (browser, Node, Hermes). It deliberately
 * avoids Intl, Unicode property escapes and locale-sensitive comparison so results are
 * identical on every platform and match the golden fixtures.
 */

const LATIN_FOLD: Record<string, string> = {
  à: 'a', á: 'a', â: 'a', ã: 'a', ä: 'a', å: 'a', ā: 'a', ă: 'a', ą: 'a',
  ç: 'c', ć: 'c', č: 'c', ĉ: 'c', ċ: 'c',
  ď: 'd', đ: 'd', ð: 'd',
  è: 'e', é: 'e', ê: 'e', ë: 'e', ē: 'e', ė: 'e', ę: 'e', ě: 'e',
  ğ: 'g', ģ: 'g',
  ì: 'i', í: 'i', î: 'i', ï: 'i', ī: 'i', į: 'i', ı: 'i',
  ķ: 'k', ĺ: 'l', ļ: 'l', ľ: 'l', ł: 'l',
  ñ: 'n', ń: 'n', ņ: 'n', ň: 'n',
  ò: 'o', ó: 'o', ô: 'o', õ: 'o', ö: 'o', ø: 'o', ō: 'o', ő: 'o',
  ŕ: 'r', ř: 'r', ś: 's', ş: 's', š: 's', ș: 's', ť: 't', ţ: 't', ț: 't',
  ù: 'u', ú: 'u', û: 'u', ü: 'u', ū: 'u', ů: 'u', ű: 'u', ų: 'u',
  ý: 'y', ÿ: 'y', ź: 'z', ż: 'z', ž: 'z',
  æ: 'ae', œ: 'oe', ß: 'ss', þ: 'th',
};
const LATIN_FOLD_PATTERN = new RegExp(`[${Object.keys(LATIN_FOLD).join('')}]`, 'g');
const COMBINING_MARKS = /[̀-ͯ᪰-᫿᷀-᷿⃐-⃿︠-︯]/g;
const DECIMAL_MARK = '\u0001';

function canonicalCompose(text: string): string {
  try {
    return typeof text.normalize === 'function' ? text.normalize('NFKD') : text;
  } catch {
    return text;
  }
}

/** Lowercase and strip diacritics: `Bénéteau` -> `beneteau`. */
export function foldText(text: string): string {
  return canonicalCompose(text.toLowerCase())
    .replace(COMBINING_MARKS, '')
    .replace(LATIN_FOLD_PATTERN, (char) => LATIN_FOLD[char] ?? char);
}

/**
 * Split text into retrieval tokens. Punctuation and spacing separate tokens, a letter-digit
 * boundary separates tokens, and a decimal point between digits is kept so `40.1` stays a
 * single token distinct from `401`.
 *
 * `R-31 CB` and `R31cb` -> [r, 31, cb]; `45CC` -> [45, cc]; `Oceanis 40.1` -> [oceanis, 40.1].
 */
export function tokenize(text: string): string[] {
  const folded = foldText(text)
    .replace(/(\d)\.(?=\d)/g, `$1${DECIMAL_MARK}`)
    .replace(/[^a-z0-9\u0001]+/g, ' ')
    .replace(/([a-z])(?=\d)|(\d)(?=[a-z])/g, '$1$2 ');
  const tokens: string[] = [];
  for (const token of folded.split(' ')) {
    if (token) tokens.push(token.split(DECIMAL_MARK).join('.'));
  }
  return tokens;
}

/**
 * Spacing- and punctuation-free key: `C-Dory`, `Cdory` and `C Dory` -> `cdory`;
 * `Sea Ray` and `SeaRay` -> `searay`. Decimal points survive (`40.1` vs `401`).
 */
export function compactKey(text: string): string {
  return tokenize(text).join('');
}

/** Human-readable normalised form: tokens joined by single spaces. */
export function normalizeText(text: string): string {
  return tokenize(text).join(' ');
}

/** URL-safe slug, for example a family key: `Sundancer` -> `sundancer`. */
export function slugify(text: string): string {
  return tokenize(text).join('-').replace(/\./g, '-');
}

const CHUNK = /(\d+(?:\.\d+)?)|(\D+)/g;

/**
 * Locale-independent natural comparison: `Sundancer 260` < `Sundancer 320` < `Sundancer 3200`.
 * Compares folded text so diacritics do not change the order.
 */
export function naturalCompare(a: string, b: string): number {
  const left = foldText(a).match(CHUNK) ?? [];
  const right = foldText(b).match(CHUNK) ?? [];
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const x = left[index]!;
    const y = right[index]!;
    const xNumeric = x.charCodeAt(0) >= 48 && x.charCodeAt(0) <= 57;
    const yNumeric = y.charCodeAt(0) >= 48 && y.charCodeAt(0) <= 57;
    if (xNumeric && yNumeric) {
      const difference = Number(x) - Number(y);
      if (difference !== 0) return difference < 0 ? -1 : 1;
      if (x.length !== y.length) return x.length < y.length ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}
