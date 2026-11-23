/** Checks and display rules for the free-text values a fact row stores beside its text (`held_by`, `codified_by`, `captured_*`), shared by `mem import --from-json`, the CLI flags that set them and the terminal views that print them. A stored value is printed back into `mem show` and `mem review`, and a JSON import is the one path where it arrives from a file nobody at this keyboard wrote, so each is checked at that boundary. */

import { TOOL_NAMES } from "./wiring.js";

/** Longest `--codified-by` reference accepted: a path or a rule name, never prose. */
export const MAX_CODIFIED_BY_LENGTH = 200;

/** Longest imported `captured_project`: a repository identity or a path, never prose. */
export const MAX_CAPTURED_PROJECT_LENGTH = 500;

/** Longest imported `captured_model`: a model id. */
export const MAX_CAPTURED_MODEL_LENGTH = 200;

/** Longest imported `held_by`: a fact id (a uuid is 36 characters). */
export const MAX_HELD_BY_LENGTH = 128;

const HELD_BY_PATTERN = /^[0-9a-fA-F-]+$/u;
const CONTROL_PATTERN = /\p{Cc}/u;

/** A checked value, or the reason it was refused. */
export type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

/** The trimmed `codified_by` reference, or null for an empty one. Refuses control characters and anything over {@link MAX_CODIFIED_BY_LENGTH}. */
export function checkCodifiedBy(raw: string): Checked<string | null> {
  const ref = raw.trim();
  if (ref.length === 0) {
    return { ok: true, value: null };
  }
  if (ref.length > MAX_CODIFIED_BY_LENGTH || CONTROL_PATTERN.test(ref)) {
    return { ok: false, reason: `a single-line reference of at most ${MAX_CODIFIED_BY_LENGTH} characters (a file path or rule name)` };
  }
  return { ok: true, value: ref };
}

/** A fact id in the shape mem generates (hex digits and dashes). */
export function checkHeldBy(raw: string): Checked<string> {
  return raw.length > 0 && raw.length <= MAX_HELD_BY_LENGTH && HELD_BY_PATTERN.test(raw)
    ? { ok: true, value: raw }
    : { ok: false, reason: `a fact id (hex digits and dashes, at most ${MAX_HELD_BY_LENGTH} characters)` };
}

/** A host name from the `TOOL_NAMES` list. */
export function checkCapturedHost(raw: string): Checked<string> {
  return (TOOL_NAMES as readonly string[]).includes(raw) ? { ok: true, value: raw } : { ok: false, reason: `one of ${TOOL_NAMES.join(", ")}` };
}

/** A single-line value of at most `max` characters, with no control characters. */
export function checkPlainText(raw: string, max: number): Checked<string> {
  return raw.length > 0 && raw.length <= max && !CONTROL_PATTERN.test(raw)
    ? { ok: true, value: raw }
    : { ok: false, reason: `a single-line value of at most ${max} characters with no control characters` };
}

/** The one hidden-code-point set; the terminal and JSON escapers and the injection screen all read it. */
// DEL and C1, U+061C, zero-width and bidi marks, separators, invisible operators, BOM and the tag block.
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

/** Zero-width space: `factTextToMarkdownBullet` in cli.ts writes it between backticks and tildes so a fence run cannot open a fence. */
export const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);

/** Soft hyphen, which the injection screen also drops. Kept out of the range list: lower code points have other callers. */
export const SOFT_HYPHEN_CODE_POINT = 0xad;

/** Byte order mark, which a Windows-written JSON file may start with; the JSONC reader in wiring.ts strips it before parsing. */
export const BYTE_ORDER_MARK = String.fromCodePoint(0xfeff);

/** Every code point in HIDDEN_CODE_POINT_RANGES, expanded. */
export const HIDDEN_CODE_POINTS: ReadonlySet<number> = new Set(
  HIDDEN_CODE_POINT_RANGES.flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, i) => from + i))
);

/** Backslash, built from its code point so no escape sequence has to be written in this file. */
const BACKSLASH = String.fromCharCode(92);

/** Matches any hidden code point as one character class built from the ranges, with braced escapes for all of them. */
const HIDDEN_CHARACTER_PATTERN = new RegExp(
  `[${HIDDEN_CODE_POINT_RANGES.map(([from, to]) => `${BACKSLASH}u{${from.toString(16)}}-${BACKSLASH}u{${to.toString(16)}}`).join("")}]`,
  "gu"
);

/** One code point as JSON unicode escapes; an astral code point becomes a UTF-16 surrogate pair, the only form JSON allows. */
function jsonEscape(code: number): string {
  const unit = (value: number): string => `${BACKSLASH}u${value.toString(16).padStart(4, "0")}`;
  if (code <= 0xffff) {
    return unit(code);
  }
  const offset = code - 0x10000;
  return unit(0xd800 + (offset >> 10)) + unit(0xdc00 + (offset & 0x3ff));
}

/** JSON text with each hidden code point written as a JSON unicode escape. JSON leaves them raw, and a terminal or a consumer that splits lines on U+2028 and U+2029 acts on them; every JSON reader decodes the escape to the same string. Text without them is returned unchanged. */
export function escapeJsonCodePoints(json: string): string {
  return json.replace(HIDDEN_CHARACTER_PATTERN, (char) => jsonEscape(char.codePointAt(0) ?? 0));
}

/** `text` with every control, separator and bidi character written as a visible escape (backslash-x and two hex digits, or backslash-u and four), so a stored value cannot move the cursor, recolor the screen, hide text or reorder it in a terminal. Text without such characters is returned unchanged. */
export function escapeForTerminal(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (!CONTROL_PATTERN.test(char) && !HIDDEN_CODE_POINTS.has(code)) {
      out += char;
    } else if (code <= 0xff) {
      out += `${BACKSLASH}x${code.toString(16).padStart(2, "0")}`;
    } else if (code <= 0xffff) {
      out += `${BACKSLASH}u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += `${BACKSLASH}u{${code.toString(16)}}`;
    }
  }
  return out;
}
