/**
 * How many terminal columns a character takes: what wrapping a line and
 * erasing a typed character need to know. An approximation of East Asian
 * Width and the emoji ranges, not a table of Unicode: a terminal that
 * disagrees draws a line a column off, nothing worse.
 *
 * No local imports.
 */

/** Marks that sit on the character before them. */
const MARK = /^[\p{Mn}\p{Me}]$/u;

/** A mark, a zero-width space or joiner, or a variation selector. */
function zeroWidth(ch: string, cp: number): boolean {
  return (
    MARK.test(ch) ||
    (cp >= 0x200b && cp <= 0x200d) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

/** [first, last] code points drawn two columns wide. */
const WIDE: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f], // Hangul Jamo
  [0x2e80, 0x303e], // CJK radicals, Kangxi, CJK symbols
  [0x3041, 0x33ff], // Hiragana, Katakana, Bopomofo, CJK compatibility
  [0x3400, 0x4dbf], // CJK extension A
  [0x4e00, 0x9fff], // CJK unified
  [0xa000, 0xa4cf], // Yi
  [0xac00, 0xd7a3], // Hangul syllables
  [0xf900, 0xfaff], // CJK compatibility ideographs
  [0xfe30, 0xfe4f], // CJK compatibility forms
  [0xff00, 0xff60], // fullwidth forms
  [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f], // pictographs, emoticons
  [0x1f680, 0x1f6ff], // transport
  [0x1f900, 0x1f9ff], // supplemental pictographs
  [0x1fa70, 0x1faff],
  [0x20000, 0x3fffd], // CJK extensions B and on
];

/** Columns of one code point: 0, 1 or 2. */
export function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (zeroWidth(ch, cp)) return 0;
  if (cp < 0x1100) return 1;
  for (const [first, last] of WIDE) if (cp >= first && cp <= last) return 2;
  return 1;
}

/** Columns of a string. */
export function textWidth(text: string): number {
  let n = 0;
  for (const ch of text) n += charWidth(ch);
  return n;
}
