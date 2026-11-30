export interface HinMakeMatch {
  id: string;
  name: string;
}

export interface HinDecodeResult {
  input: string;
  /** Upper-case 12-character HIN without separators or country prefix, when well formed. */
  normalized: string | null;
  valid: boolean;
  /**
   * `current`: the format in use since 1 August 1984 (month letter, production-year digit,
   * two-digit model year). `unsupported`: 12 characters that do not follow it, for example
   * pre-1984 formats, which this decoder does not interpret. `invalid`: not a 12-character HIN.
   */
  format: 'current' | 'unsupported' | 'invalid';
  countryPrefix: string | null;
  /** Manufacturer Identification Code (characters 1-3). */
  mic: string | null;
  /** Builder's hull serial (characters 4-8). */
  serial: string | null;
  productionMonth: number | null;
  productionYear: number | null;
  modelYear: number | null;
  /** Catalog builder whose `mic_codes` contain the MIC, when exactly one does. */
  make: HinMakeMatch | null;
  /** Every catalog builder listing this MIC (more than one means the code is ambiguous). */
  makeCandidates: HinMakeMatch[];
  errors: string[];
  warnings: string[];
}

export interface DecodeHinOptions {
  /** Reference year for plausibility (default: current UTC year). */
  currentYear?: number;
  lookupMic?: (mic: string) => HinMakeMatch[];
}

const MONTHS = 'ABCDEFGHIJKL';

/**
 * Decode a 12-character North American Hull Identification Number (33 CFR 181 Subpart C).
 * Spaces and hyphens are ignored, and an optional two-letter country prefix (`US-`) is removed.
 */
export function decodeHin(hin: string, options: DecodeHinOptions = {}): HinDecodeResult {
  const currentYear = options.currentYear ?? new Date().getUTCFullYear();
  const result: HinDecodeResult = {
    input: hin,
    normalized: null,
    valid: false,
    format: 'invalid',
    countryPrefix: null,
    mic: null,
    serial: null,
    productionMonth: null,
    productionYear: null,
    modelYear: null,
    make: null,
    makeCandidates: [],
    errors: [],
    warnings: [],
  };
  let text = String(hin ?? '').toUpperCase().replace(/[\s-]/g, '');
  if (text.length === 14 && /^[A-Z]{2}/.test(text)) {
    result.countryPrefix = text.slice(0, 2);
    text = text.slice(2);
  }
  if (text.length !== 12) {
    result.errors.push(`expected 12 characters, got ${text.length}`);
    return result;
  }
  if (!/^[A-Z0-9]{12}$/.test(text)) {
    result.errors.push('a HIN contains only letters and digits');
    return result;
  }
  result.normalized = text;
  result.mic = text.slice(0, 3);
  result.serial = text.slice(3, 8);
  if (!/^[A-Z][A-Z0-9]{2}$/.test(result.mic)) result.warnings.push('MIC usually starts with a letter');

  const lookup = options.lookupMic?.(result.mic) ?? [];
  result.makeCandidates = lookup;
  result.make = lookup.length === 1 ? lookup[0]! : null;
  if (lookup.length > 1) result.warnings.push(`MIC ${result.mic} is listed for ${lookup.length} catalog builders`);

  const monthLetter = text[8]!;
  const yearDigit = text[9]!;
  const modelYearDigits = text.slice(10, 12);
  const month = MONTHS.indexOf(monthLetter);
  if (month === -1 || !/^\d$/.test(yearDigit) || !/^\d\d$/.test(modelYearDigits)) {
    result.format = 'unsupported';
    result.errors.push('characters 9-12 do not follow the post-1984 format (month letter A-L, production-year digit, two-digit model year)');
    return result;
  }
  result.format = 'current';
  const yy = Number(modelYearDigits);
  // The current format started in August 1984, so 84-99 are 1900s model years.
  const modelYear = yy >= 84 ? 1900 + yy : 2000 + yy;
  const digit = Number(yearDigit);
  // The production-year digit is resolved within the ten years modelYear-8..modelYear+1,
  // which holds exactly one year per digit.
  let productionYear = modelYear + 1;
  while (productionYear % 10 !== digit) productionYear--;
  result.modelYear = modelYear;
  result.productionMonth = month + 1;
  result.productionYear = productionYear;
  if (modelYear > currentYear + 1) {
    result.errors.push(`model year ${modelYear} is later than ${currentYear + 1}`);
  }
  if (productionYear > modelYear) {
    result.warnings.push(`production year ${productionYear} is after model year ${modelYear}`);
  } else if (modelYear - productionYear > 1) {
    result.warnings.push(`production year ${productionYear} is more than one year before model year ${modelYear}`);
  }
  result.valid = result.errors.length === 0;
  return result;
}
