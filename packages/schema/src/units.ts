/**
 * Exact unit conversions. Lengths are stored as integer millimetres; the international inch
 * and foot are defined exactly in millimetres, so ft -> mm is a single rounding step.
 */

export const MM_PER_INCH = 25.4;
export const MM_PER_FOOT = 304.8;
export const KG_PER_POUND = 0.45359237;
export const LITRES_PER_US_GALLON = 3.785411784;
export const LITRES_PER_IMPERIAL_GALLON = 4.54609;
export const KG_PER_LONG_TON = 1016.0469088;

/** Round half away from zero after trimming binary floating-point noise. */
export function roundTo(value: number, decimals = 0): number {
  const factor = 10 ** decimals;
  const scaled = Number((Math.abs(value) * factor).toPrecision(15));
  return (Math.sign(value) * Math.round(scaled)) / factor;
}

export function feetToMm(feet: number): number {
  return roundTo(feet * MM_PER_FOOT);
}

export function inchesToMm(inches: number): number {
  return roundTo(inches * MM_PER_INCH);
}

export function feetInchesToMm(feet: number, inches = 0): number {
  return roundTo((feet * 12 + inches) * MM_PER_INCH);
}

/** Millimetres to decimal feet, rounded to `decimals` places (default 2). */
export function mmToFeet(mm: number, decimals = 2): number {
  return roundTo(mm / MM_PER_FOOT, decimals);
}

export function metresToMm(metres: number): number {
  return roundTo(metres * 1000);
}

export function poundsToKg(pounds: number): number {
  return roundTo(pounds * KG_PER_POUND);
}

export function usGallonsToLitres(gallons: number): number {
  return roundTo(gallons * LITRES_PER_US_GALLON);
}

export function imperialGallonsToLitres(gallons: number): number {
  return roundTo(gallons * LITRES_PER_IMPERIAL_GALLON);
}

export interface ParsedLength {
  mm: number;
  ft: number;
}

export interface ParsedLengthRange {
  min: ParsedLength;
  max: ParsedLength;
}

const NUMBER = String.raw`\d+(?:\.\d+)?`;
const FRACTION = String.raw`(?:\s*(\d+)\s*\/\s*(\d+))?`;
const FEET_UNIT = String.raw`(?:'|ft\.?|feet|foot)`;
const INCH_UNIT = String.raw`(?:"|in\.?|inch(?:es)?)`;
/** Metric length units, longest spelling first. */
const METRIC_UNIT = String.raw`(?:millimet(?:er|re)s?|mm|centimet(?:er|re)s?|cm|met(?:er|re)s?|m)`;

const FEET_INCHES = new RegExp(
  String.raw`^(${NUMBER})\s*${FEET_UNIT}\s*-?\s*(?:(${NUMBER})${FRACTION}\s*${INCH_UNIT}?)?$`,
);
const INCHES_ONLY = new RegExp(String.raw`^(${NUMBER})${FRACTION}\s*${INCH_UNIT}$`);
const METRIC = new RegExp(String.raw`^(${NUMBER})\s*(${METRIC_UNIT})$`);

/**
 * Units whose published vessel figures are small numbers (metres, feet, inches). For these a
 * single comma followed by one to three digits is a decimal comma: `10,620 m` is 10.62 m, since
 * no recreational vessel is ten kilometres long. Other units (`mm`, `cm`, `lbs`, `kg`, `gal`,
 * `L`) keep the thousands reading of `10,620`.
 */
const DECIMAL_COMMA_UNIT = /(?:^|[\d\s])(?:m|met(?:er|re)s?|ft\.?|feet|foot|'|"|in\.?|inch(?:es)?)$/;

/**
 * Normalise typography only: Unicode compatibility forms, case, curly quotes and primes,
 * parenthetical notes, a leading "approx." and whitespace. Numbers are left as written.
 */
function normalizeTypography(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’′´`]/g, "'")
    .replace(/[“”″]|''/g, '"')
    .replace(/\(.*?\)/g, ' ')
    .replace(/^(?:approx\.?|approximately|ca\.?|~)\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalise typography and number formatting: curly quotes and primes become ' and ",
 * thousands separators are dropped, and a decimal comma becomes a decimal point. Whether
 * `d,ddd` is a thousands separator or a decimal comma depends on the unit (see
 * `DECIMAL_COMMA_UNIT`); a number with several comma groups (`1,234,567`) is always thousands.
 */
export function normalizeMeasurementText(raw: string): string {
  const text = normalizeTypography(raw);
  const decimalComma = DECIMAL_COMMA_UNIT.test(text);
  return text
    // 1,234,567: several comma groups are always thousands separators.
    .replace(/(?<![\d,.])\d{1,3}(?:,\d{3}){2,}(?![\d,.])/g, (value) => value.replace(/,/g, ''))
    // 10,620: thousands for mm, cm, lbs, kg, gal and L; a decimal comma for m, ft and in.
    .replace(/(?<![\d,.])(\d+),(\d{3})(?![\d,.])/g, (_value, whole: string, rest: string) => (decimalComma ? `${whole}.${rest}` : `${whole}${rest}`))
    // 12,500.5: a comma before a decimal point is a thousands separator.
    .replace(/(\d),(\d{3})(?!\d)/g, '$1$2')
    // 10,62 and 3,45: one or two digits after a comma are decimals.
    .replace(/(\d),(\d)/g, '$1.$2');
}

function fraction(numerator: string | undefined, denominator: string | undefined): number {
  if (numerator === undefined || denominator === undefined) return 0;
  const d = Number(denominator);
  return d > 0 ? Number(numerator) / d : Number.NaN;
}

function lengthFromMm(mm: number): ParsedLength | null {
  if (!Number.isFinite(mm) || mm < 0) return null;
  const rounded = roundTo(mm);
  return { mm: rounded, ft: mmToFeet(rounded) };
}

/**
 * Parse a published length such as `34' 10"`, `34'10 1/2"`, `34 ft 10 in`, `34.83 ft`,
 * `10.62 m`, `1062 cm`, `10620 mm` or `30 in`. Returns integer millimetres and decimal feet.
 * A bare number has no unit and returns `null`.
 */
export function parseLength(raw: string | null | undefined): ParsedLength | null {
  if (typeof raw !== 'string') return null;
  const text = normalizeMeasurementText(raw);
  if (!text) return null;

  let match = FEET_INCHES.exec(text);
  if (match) {
    const feet = Number(match[1]);
    const inches = match[2] === undefined ? 0 : Number(match[2]) + fraction(match[3], match[4]);
    // 34' 14" is not a valid feet-and-inches expression.
    if (!Number.isFinite(inches) || inches >= 12) return null;
    return lengthFromMm((feet * 12 + inches) * MM_PER_INCH);
  }
  match = INCHES_ONLY.exec(text);
  if (match) {
    return lengthFromMm((Number(match[1]) + fraction(match[2], match[3])) * MM_PER_INCH);
  }
  match = METRIC.exec(text);
  if (match) {
    const value = Number(match[1]);
    const unit = match[2] ?? '';
    if (unit.startsWith('mm') || unit.startsWith('milli')) return lengthFromMm(value);
    if (unit.startsWith('c')) return lengthFromMm(value * 10);
    return lengthFromMm(value * 1000);
  }
  return null;
}

const RANGE_SEPARATOR = /\s*(?:–|—|\bto\b)\s*|\s+-\s+|\s+\/\s+/;
/**
 * The unit word that ends a range endpoint, from the same unit definitions `parseLength` reads.
 * The unit must start at a word boundary (after a digit, space or the start), so the `metres`
 * inside `millimetres` or `centimetres` is never taken for the unit; `1500mm` still reads `mm`.
 */
const TRAILING_UNIT = new RegExp(String.raw`(?:^|(?<=[\d\s]))(${METRIC_UNIT}|${FEET_UNIT}|${INCH_UNIT})$`);

/**
 * Parse a single length or a range (`3' 2" - 5' 11"`, `0.9 m to 1.8 m`, `1,500 mm to 6.5 ft`,
 * `4 - 6 ft`: separators are `to`, en and em dashes, and a spaced hyphen or slash). The text is
 * split into endpoints before numbers are normalised, so each endpoint reads its commas by its
 * own unit; an endpoint without a unit borrows the unit of the last endpoint.
 * A single value returns the same measurement as both `min` and `max`.
 */
export function parseLengthRange(raw: string | null | undefined): ParsedLengthRange | null {
  if (typeof raw !== 'string') return null;
  const text = normalizeTypography(raw);
  if (!text) return null;
  const parts = text.split(RANGE_SEPARATOR).map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0 || parts.length > 2) return null;
  const unit = TRAILING_UNIT.exec(parts[parts.length - 1] ?? '')?.[1] ?? '';
  const parsed = parts.map((part) => parseLength(/^\d[\d,]*(?:\.\d+)?$/.test(part) ? `${part} ${unit}` : part));
  if (parsed.some((value) => value === null)) return null;
  const values = parsed as ParsedLength[];
  const sorted = [...values].sort((a, b) => a.mm - b.mm);
  return { min: sorted[0]!, max: sorted[sorted.length - 1]! };
}

/**
 * Parse a published mass to whole kilograms: `12,500 lbs`, `12500 lb`, `5670 kg`, `5.67 t`,
 * `5.67 tonnes`, `5.6 long tons`. Plain "tons" is ambiguous (short or long) and returns null.
 */
export function parseMassKg(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const match = new RegExp(String.raw`^(${NUMBER})\s*(lbs?\.?|pounds?|#|kgs?|kilograms?|t|tonnes?|metric tons?|long tons?)$`)
    .exec(normalizeMeasurementText(raw));
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2] ?? '';
  if (unit.startsWith('lb') || unit.startsWith('pound') || unit === '#') return poundsToKg(value);
  if (unit.startsWith('k')) return roundTo(value);
  if (unit.startsWith('long')) return roundTo(value * KG_PER_LONG_TON);
  return roundTo(value * 1000);
}

/**
 * Parse a published volume to whole litres: `150 gal` (US gallons), `150 US gal`,
 * `125 imp gal`, `568 L`, `568 litres`.
 */
export function parseVolumeLitres(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const match = new RegExp(String.raw`^(${NUMBER})\s*(us gal(?:lons?)?|u\.s\. gal(?:lons?)?|imp\.? gal(?:lons?)?|imperial gal(?:lons?)?|uk gal(?:lons?)?|gal(?:lons?|s)?|l|ltrs?|lit(?:er|re)s?)$`)
    .exec(normalizeMeasurementText(raw));
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2] ?? '';
  if (/^(imp|uk)/.test(unit)) return imperialGallonsToLitres(value);
  if (unit.includes('gal')) return usGallonsToLitres(value);
  return roundTo(value);
}
