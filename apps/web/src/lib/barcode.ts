/**
 * Pure barcode encoders and SVG helpers.
 *
 * Why hand-written encoders rather than an npm package: a barcode on a shelf label must be
 * *correct*, and the two formats a pharmacy or mini-mart needs are small enough to implement and
 * test directly. Nothing here touches the DOM, so `tests/web-hardware.test.ts` can assert the exact
 * module patterns and check digits against published examples.
 *
 * EAN-13 / EAN-8 / UPC-A use the standard three parity sets (L, G, R). UPC-A is encoded as the
 * equivalent EAN-13 with a leading zero, which is what a reader reports anyway.
 */

export type EncodedBarcode = {
  /** One entry per module: true is a bar, false is a space. */
  modules: boolean[];
  /** Human-readable text printed under the symbol. */
  text: string;
  symbology: 'ean13' | 'ean8' | 'upca' | 'code128';
};

const L = [
  '0001101',
  '0011001',
  '0010011',
  '0111101',
  '0100011',
  '0110001',
  '0101111',
  '0111011',
  '0110111',
  '0001011',
];
const G = [
  '0100111',
  '0110011',
  '0011011',
  '0100001',
  '0011101',
  '0111001',
  '0000101',
  '0010001',
  '0001001',
  '0010111',
];
const R = [
  '1110010',
  '1100110',
  '1101100',
  '1000010',
  '1011100',
  '1001110',
  '1010000',
  '1000100',
  '1001000',
  '1110100',
];
/** First-digit parity pattern for EAN-13 (L and G interleaved across the six left digits). */
const PARITY = [
  'LLLLLL',
  'LLGLGG',
  'LLGGLG',
  'LLGGGL',
  'LGLLGG',
  'LGGLLG',
  'LGGGLL',
  'LGLGLG',
  'LGLGGL',
  'LGGLGL',
];
const GUARD = '101';
const MIDDLE = '01010';

const bits = (pattern: string): boolean[] => [...pattern].map((bit) => bit === '1');

/** The standard check digit for a body of digits (EAN-13 / UPC-A / EAN-8 all share the rule). */
export function eanCheckDigit(body: string): number {
  let sum = 0;
  for (let index = body.length - 1, weight = 3; index >= 0; index--, weight = 4 - weight)
    sum += Number(body[index]) * weight;
  return (10 - (sum % 10)) % 10;
}

function encodeEan13(digits13: string): boolean[] {
  if (!/^\d{13}$/.test(digits13)) throw new Error('EAN-13 needs exactly 13 digits.');
  const first = Number(digits13[0]);
  const parity = PARITY[first]!;
  const left = digits13.slice(1, 7);
  const right = digits13.slice(7);
  let pattern = GUARD;
  for (let index = 0; index < 6; index++)
    pattern += (parity[index] === 'L' ? L : G)[Number(left[index])];
  pattern += MIDDLE;
  for (const digit of right) pattern += R[Number(digit)];
  pattern += GUARD;
  return bits(pattern);
}

function encodeEan8(digits8: string): boolean[] {
  if (!/^\d{8}$/.test(digits8)) throw new Error('EAN-8 needs exactly 8 digits.');
  let pattern = GUARD;
  for (const digit of digits8.slice(0, 4)) pattern += L[Number(digit)];
  pattern += MIDDLE;
  for (const digit of digits8.slice(4)) pattern += R[Number(digit)];
  pattern += GUARD;
  return bits(pattern);
}

/**
 * Code 128 subset B, with automatic subset-C compression for runs of four or more digits so a long
 * numeric shelf code stays narrow enough to fit a 58 mm label.
 */
const C128_PATTERNS = [
  '11011001100',
  '11001101100',
  '11001100110',
  '10010011000',
  '10010001100',
  '10001001100',
  '10011001000',
  '10011000100',
  '10001100100',
  '11001001000',
  '11001000100',
  '11000100100',
  '10110011100',
  '10011011100',
  '10011001110',
  '10111001100',
  '10011101100',
  '10011100110',
  '11001110010',
  '11001011100',
  '11001001110',
  '11011100100',
  '11001110100',
  '11101101110',
  '11101001100',
  '11100101100',
  '11100100110',
  '11101100100',
  '11100110100',
  '11100110010',
  '11011011000',
  '11011000110',
  '11000110110',
  '10100011000',
  '10001011000',
  '10001000110',
  '10110001000',
  '10001101000',
  '10001100010',
  '11010001000',
  '11000101000',
  '11000100010',
  '10110111000',
  '10110001110',
  '10001101110',
  '10111011000',
  '10111000110',
  '10001110110',
  '11101110110',
  '11010001110',
  '11000101110',
  '11011101000',
  '11011100010',
  '11011101110',
  '11101011000',
  '11101000110',
  '11100010110',
  '11101101000',
  '11101100010',
  '11100011010',
  '11101111010',
  '11001000010',
  '11110001010',
  '10100110000',
  '10100001100',
  '10010110000',
  '10010000110',
  '10000101100',
  '10000100110',
  '10110010000',
  '10110000100',
  '10011010000',
  '10011000010',
  '10000110100',
  '10000110010',
  '11000010010',
  '11001010000',
  '11110111010',
  '11000010100',
  '10001111010',
  '10100111100',
  '10010111100',
  '10010011110',
  '10111100100',
  '10011110100',
  '10011110010',
  '11110100100',
  '11110010100',
  '11110010010',
  '11011011110',
  '11011110110',
  '11110110110',
  '10101111000',
  '10100011110',
  '10001011110',
  '10111101000',
  '10111100010',
  '11110101000',
  '11110100010',
  '10111011110',
  '10111101110',
  '11101011110',
  '11110101110',
  '11010000100',
  '11010010000',
  '11010011100',
  '1100011101011',
];
const C128_START_B = 104;
const C128_START_C = 105;
const C128_STOP = 106;

function encodeCode128(text: string): boolean[] {
  const codes: number[] = [];
  let start = C128_START_B;
  let position = 0;
  // Leading digit run of ≥4 (or the whole payload when numeric) is packed two digits at a time.
  const numericRun = /^\d+/.exec(text)?.[0].length ?? 0;
  if (numericRun >= 4 || (numericRun === text.length && numericRun >= 2)) {
    start = C128_START_C;
    while (position + 1 < text.length && /^\d{2}$/.test(text.slice(position, position + 2))) {
      codes.push(Number(text.slice(position, position + 2)));
      position += 2;
    }
    if (position < text.length) {
      codes.push(C128_START_B - 100); // CODE B switch
      start = C128_START_C;
    }
  }
  for (const character of text.slice(position)) codes.push(character.charCodeAt(0) - 32);

  const all = [start, ...codes];
  let checksum = start;
  for (let index = 1; index < all.length; index++) checksum += all[index]! * index;
  const pattern = [...all, checksum % 103, C128_STOP].map((code) => C128_PATTERNS[code]!).join('');
  return bits(pattern);
}

/** Encode a code, or return null when it is not one of the supported printable symbologies. */
export function encodeBarcode(raw: string): EncodedBarcode | null {
  const text = raw.trim();
  if (!text) return null;
  if (/^\d{13}$/.test(text) && eanCheckDigit(text.slice(0, 12)) === Number(text[12]))
    return { modules: encodeEan13(text), text, symbology: 'ean13' };
  if (/^\d{12}$/.test(text) && eanCheckDigit(text.slice(0, 11)) === Number(text[11]))
    return {
      modules: encodeEan13(`0${text}`),
      text,
      symbology: 'upca',
    };
  if (/^\d{8}$/.test(text) && eanCheckDigit(text.slice(0, 7)) === Number(text[7]))
    return { modules: encodeEan8(text), text, symbology: 'ean8' };
  /*
   * A numeric code of exactly 8, 12 or 13 digits was almost certainly meant to be an EAN-8, UPC-A or
   * EAN-13. If its check digit is wrong, printing it as Code 128 would produce a label that a retail
   * reader reports differently from what the shop intended, so it is refused instead of guessed at.
   * Anything else is a legitimate free-text shelf code and encodes as Code 128.
   */
  if (/^\d{8}$|^\d{12}$|^\d{13}$/.test(text)) return null;
  if (/^[\x20-\x7E]{1,48}$/.test(text))
    return { modules: encodeCode128(text), text, symbology: 'code128' };
  return null;
}

/**
 * An SVG path for a symbol, sized in millimetres so a printed label measures the same on any
 * printer. Each module is one unit wide and the whole symbol is `heightMm` tall.
 */
export function barcodeSvgGeometry(encoded: EncodedBarcode, heightMm = 14) {
  const moduleWidth = 0.33; // ~0.33 mm is the standard X-dimension for a retail EAN-13.
  const widthModules = encoded.modules.length;
  const bars: Array<{ x: number; width: number }> = [];
  let index = 0;
  while (index < widthModules) {
    if (!encoded.modules[index]) {
      index += 1;
      continue;
    }
    const start = index;
    while (index < widthModules && encoded.modules[index]) index += 1;
    bars.push({ x: start * moduleWidth, width: (index - start) * moduleWidth });
  }
  return {
    widthMm: widthModules * moduleWidth,
    heightMm,
    bars,
    viewBox: `0 0 ${widthModules * moduleWidth} ${heightMm}`,
  };
}

/**
 * The barcode a label will actually print, and whether the stored code can be printed at all.
 * A plain SKU is not a barcode: printing it as one would produce a symbol a scanner misreads, so
 * the label sheet refuses it with that reason instead.
 */
export function labelBarcode(raw: string | null) {
  if (!raw) return { ok: false as const, reason: 'This product has no barcode yet.' };
  const encoded = encodeBarcode(raw);
  if (!encoded)
    return {
      ok: false as const,
      reason: 'This code is not a standard barcode. Generate an EAN-13 shelf code first.',
    };
  return { ok: true as const, encoded };
}
