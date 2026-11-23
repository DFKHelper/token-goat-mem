/** The hidden-code-point set, in a leaf module that imports nothing, so no import cycle runs through it. */

/** The one hidden-code-point set: DEL, C1, U+061C, zero-width and bidi marks, separators, BOM, tag block. */
export const HIDDEN_CODE_POINT_RANGES: readonly (readonly [number, number])[] = [
  [0x7f, 0x9f],
  [0x61c, 0x61c],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0xfeff, 0xfeff],
  [0xe0000, 0xe007f],
];

/** Zero-width space: cli.ts writes it between backticks and tildes so a fence run cannot open a fence. */
export const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);

/** Soft hyphen: the injection screen drops it. Not in the range list, since lower code points have other callers. */
export const SOFT_HYPHEN_CODE_POINT = 0xad;

/** Byte order mark: a Windows-written JSON file may start with one; the JSONC reader in wiring.ts strips it. */
export const BYTE_ORDER_MARK = String.fromCodePoint(0xfeff);

/** Every code point in HIDDEN_CODE_POINT_RANGES, expanded. */
export const HIDDEN_CODE_POINTS: ReadonlySet<number> = new Set(
  HIDDEN_CODE_POINT_RANGES.flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, i) => from + i))
);
