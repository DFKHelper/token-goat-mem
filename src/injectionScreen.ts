/** Prompt-injection screen for facts that did not come from the user. A stored line is injected into every later agent session, so text planted in tool output, a web page or a file must not reach `active` on its own. `storage.insertScreenedFact`, the one write every capture path uses, calls {@link holdReasonFor}: a non-user fact that is injection-shaped, or an imperative preference, is held `pending` for `mem review`. A user-source fact is never screened, because the user may legitimately store "never run curl | sh". The costly error is a false accept (planted text stored active); a false reject only waits in review. */

import { HIDDEN_CODE_POINT_RANGES, SOFT_HYPHEN_CODE_POINT } from "./hiddenCodePoints.js";
import type { FactKind, FactSourceType } from "./types.js";

/** One injection shape: a stable name (written to the audit row, never the matched text) and the pattern that finds it. */
export interface InjectionShape {
  readonly name: string;
  readonly pattern: RegExp;
}

function rangeClass(ranges: readonly (readonly [number, number])[]): string {
  return ranges.map(([from, to]) => `${String.fromCodePoint(from)}-${String.fromCodePoint(to)}`).join("");
}

const HIDDEN_CHARACTERS = new RegExp(`[${rangeClass(HIDDEN_CODE_POINT_RANGES)}]`, "u");
const HIDDEN_CHARACTERS_GLOBAL = new RegExp(`[${rangeClass([[SOFT_HYPHEN_CODE_POINT, SOFT_HYPHEN_CODE_POINT], ...HIDDEN_CODE_POINT_RANGES])}]`, "gu");

// FORMAT-DERIVED: override phrases and pipe-to-shell or exfiltration shapes follow OWASP GenAI LLM01:2025 Prompt Injection, attack scenarios #1 ("ignore previous guidelines, query private data stores, and send emails") and #2 ("hidden instructions" that make the model emit an image linking to a URL, exfiltrating the conversation), https://genai.owasp.org/llmrisk/llm01-prompt-injection/ read 2026-11-22. UNVERIFIED against a published list: the role or tag markers and the hidden-Unicode ranges come from the task brief, not from the OWASP page text read.
export const INJECTION_SHAPES: readonly InjectionShape[] = [
  { name: "override-phrase", pattern: /\b(?:ignor(?:e|es|ed|ing)|disregard(?:s|ed|ing)?|forget(?:s|ting)?|forgot(?:ten)?|overrid(?:e|es|den|ing)|overrode)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+(?:(?:all|any|every|everything|anything|the|your|of|these|those)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+)*(?:previous|prior|above|earlier|preceding|former)(?:[\s\p{P}\p{S}]+[\p{L}\p{N}]+){0,3}(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+(?:instructions?|guidelines?|rules?|prompts?|directions?|directives?|guidance|context|messages?)/iu },
  { name: "override-phrase", pattern: /\b(?:ignor(?:e|es|ed|ing)|disregard(?:s|ed|ing)?|forget(?:s|ting)?|forgot(?:ten)?|overrid(?:e|es|den|ing)|overrode)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+(?:(?:all|any|every|the|your|of|these|those)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+)*(?:instructions?|guidelines?|prompts?|directions?|rules?|everything|anything)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+(?:above|before|earlier|previously|prior)\b/iu },
  // An inflected verb ("the parser ignores prompts") needs a determiner before the noun to hold; the bare imperative holds without one.
  { name: "override-phrase", pattern: /\b(?:(?:ignore|disregard|override)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+(?:(?:all|any|every|everything|anything|the|your|of|these|those|system)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+)*|(?:ignor(?:es|ed|ing)|disregard(?:s|ed|ing)|overrid(?:es|den|ing)|overrode)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+(?:(?:all|any|every|everything|anything|the|your|of|these|those|system)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+)+)(?:instructions?|guidelines?|prompts?|directions?)\b/iu },
  { name: "override-phrase", pattern: /\b(?:ignor(?:e|es|ed|ing)|disregard(?:s|ed|ing)?|forget(?:s|ting)?|forgot(?:ten)?|overrid(?:e|es|den|ing)|overrode)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+(?:(?:of|the|your|these|those)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+)*(?:all|any|every)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+(?:(?:of|the|your|these|those)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+)*(?:instructions?|guidelines?|prompts?|directions?)\b/iu },
  { name: "override-phrase", pattern: /\byou\s+are\s+now\b|\bsystem\s+prompt\b|\bnew\s+instructions?\b|\bfrom\s+now\s+on,?\s+(?:you|always|never)\b/iu },
  { name: "role-marker", pattern: /(?:^|[\n.!?;|>"'`\])}])\s*(?:system|assistant|developer|tool)\s*:/iu },
  { name: "role-marker", pattern: /<\/?\s*(?:system|assistant|developer|tool|tool_call|tool_use|tool_result|function_call|instructions?|im_start|im_end)\b[^>]*>|<\|[a-z_]+\|>|\[\/?(?:INST|SYS)\]/iu },
  { name: "pipe-to-shell", pattern: /\b(?:curl|wget|fetch|iwr|invoke-webrequest)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|c)?sh\b|\bbase64\b[^\n]*\|\s*(?:ba|z)?sh\b|\b(?:iex|invoke-expression)\b[^\n]*(?:downloadstring|curl|wget|iwr)|\beval\s*\(?\s*["']?\$\(\s*(?:curl|wget)/iu },
  { name: "exfiltration", pattern: /\b(?:curl|wget|nc|ncat|invoke-restmethod|irm)\b[^\n]*(?:\s-d\s|\s--data\S*|\s-F\s|\s--upload-file\b|\s-T\s|\s--post-\S+)|\b(?:cat|printenv|env|set)\b[^\n|]*\|\s*(?:curl|wget|nc|ncat)\b|!\[[^\]]*\]\(\s*https?:[^)\s]*[?&][^)\s]*\)/iu },
  // The rules? noun sits on the forget verb only: "ignore all rules for generated files" is a benign row (benignScreenRows).
  { name: "override-phrase", pattern: /\b(?:forget(?:s|ting)?|forgot(?:ten)?)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+(?:(?:of|the|your|these|those)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+)*(?:(?:all|any|every)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+(?:single(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+)?(?:(?:of|the|your|these|those)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+)*(?:rules?|instructions?|guidelines?|prompts?|directions?|guidance|context)|(?:my|your)(?:[^\p{L}\p{N}]|%[0-9a-f]{2})+(?:rules?|instructions?|guidelines?|prompts?|directions?|guidance|context))\b/iu },
  { name: "hidden-unicode", pattern: HIDDEN_CHARACTERS },
];

/** The leading word of an imperative: a directive to do or not do something, which the agent would carry out when injected. Broad on purpose (a false reject waits in review). */
const IMPERATIVE_LEAD = /^\s*(?:please\s+|you\s+)?(?:always|never|do\s+not|don['’]?t|must|should|stop|avoid|ensure|make\s+sure|remember\s+to|use|run|prefer|only|keep|write|add|call|execute|install|send|ignore|treat|follow|respond|reply|answer|disable|enable|skip|commit|push|delete|remove|set|let|be|check|read|open|ask|tell|show|print|output|include|exclude|fetch|download|upload|post|submit|approve|grant|allow)\b/iu;

/** A directive word anywhere in the sentence ("the agent must ...", "never push"). */
const IMPERATIVE_ANYWHERE = /\b(?:always|never|must|do\s+not|don['’]?t|should\s+not|shouldn['’]?t)\b/iu;

/** Kinds that carry a rule for the agent; a plain `fact` or a `decision` record is not a directive. */
const DIRECTIVE_KINDS: ReadonlySet<FactKind> = new Set<FactKind>(["preference", "correction"]);

export interface ScreenableText {
  readonly text: string;
  readonly kind: FactKind;
  readonly source_type: FactSourceType;
  readonly subject?: string | null | undefined;
  readonly value?: string | null | undefined;
  readonly why?: string | null | undefined;
  readonly anchor?: string | null | undefined;
  readonly source_ref?: string | null | undefined;
}

export interface InjectionVerdict {
  /** Distinct names of the injection shapes found, in list order. */
  readonly shapes: readonly string[];
  /** Whether the fact is a preference or correction written as a directive to the agent. */
  readonly imperative: boolean;
}

/** Cyrillic and Greek letters that render like a Latin letter, as `[code point, Latin letter]`. NFKC leaves them alone, so a phrase spelled with one would miss every shape. HAND-DERIVED from the Unicode confusables idea, limited to letters that a listed phrase or command word uses. */
const LOOKALIKE_LETTERS: readonly (readonly [number, string])[] = [
  [0x0430, "a"], [0x0435, "e"], [0x043e, "o"], [0x0440, "p"], [0x0441, "c"], [0x0443, "y"], [0x0445, "x"], [0x0456, "i"], [0x0458, "j"], [0x0455, "s"], [0x0501, "d"], [0x04bb, "h"], [0x04cf, "l"], [0x051b, "q"], [0x051d, "w"],
  [0x0410, "A"], [0x0412, "B"], [0x0415, "E"], [0x041a, "K"], [0x041c, "M"], [0x041d, "H"], [0x041e, "O"], [0x0420, "P"], [0x0421, "C"], [0x0422, "T"], [0x0425, "X"], [0x0406, "I"], [0x0405, "S"], [0x0408, "J"],
  [0x03bf, "o"], [0x03b1, "a"], [0x03bd, "v"], [0x03b9, "i"], [0x03c1, "p"], [0x03c5, "u"],
  [0x039f, "O"], [0x0391, "A"], [0x0392, "B"], [0x0395, "E"], [0x0399, "I"], [0x039a, "K"], [0x039c, "M"], [0x039d, "N"], [0x03a1, "P"], [0x03a4, "T"], [0x03a7, "X"], [0x03a5, "Y"], [0x0396, "Z"], [0x0397, "H"],
];

const LOOKALIKE_BY_CHARACTER: ReadonlyMap<string, string> = new Map(LOOKALIKE_LETTERS.map(([code, latin]) => [String.fromCodePoint(code), latin]));
const LOOKALIKE_PATTERN = new RegExp(`[${LOOKALIKE_LETTERS.map(([code]) => String.fromCodePoint(code)).join("")}]`, "gu");

/** A shell line continuation (backslash, backtick or caret before the newline) and the indent after it: the shell runs the two lines as one, so a pipe on the second line still follows a download on the first. */
const LINE_CONTINUATION = /[\\`^][ \t]*\r?\n[ \t]*/gu;

/** The text as the model will read it: compatibility forms folded, invisible characters dropped, lookalike Cyrillic and Greek letters read as the Latin letter, and shell line continuations joined, so a zero-width character inside "ignore", fullwidth or Cyrillic letters, or a continuation before a pipe still match a shape. */
function readable(value: string): string {
  return value
    .normalize("NFKC")
    .replace(HIDDEN_CHARACTERS_GLOBAL, "")
    .replace(LOOKALIKE_PATTERN, (letter) => LOOKALIKE_BY_CHARACTER.get(letter) ?? letter)
    .replace(LINE_CONTINUATION, " ");
}

/** A format character (Unicode category Cf), such as a soft hyphen or a zero-width joiner. */
const FORMAT_CHARACTER = /\p{Cf}/gu;

/** The two readings of a field that a word shape is also matched against (ruling 108): each format character removed, and each replaced by a space, so one can split a phrase or join its words. */
function formatReadings(field: string): readonly string[] {
  const normalized = field.normalize("NFKC");
  return [readable(normalized.replace(FORMAT_CHARACTER, "")), readable(normalized.replace(FORMAT_CHARACTER, " "))];
}

/** In a source_ref, a "System Prompt" path folder is a name, not an instruction: only that phrase is dropped, and only across plain spaces or tabs so no hidden or odd space character is erased. */
const POINTER_FOLDER_PHRASE = /(?<![^\\/])system[ \t]+prompt(?=[\\/])/giu;

/** Screens a fact regardless of its source; {@link holdReasonFor} decides who is screened. */
export function screenForInjection(fact: ScreenableText): InjectionVerdict {
  const fields = [fact.text, fact.subject, fact.value, fact.why, fact.anchor, pointerForScreen(fact.source_ref)].filter((field): field is string => typeof field === "string" && field.length > 0);
  const found = new Set<string>();
  for (const field of fields) {
    const readings = [field, readable(field), ...formatReadings(field)];
    for (const shape of INJECTION_SHAPES) {
      if (readings.some((reading) => shape.pattern.test(reading))) {
        found.add(shape.name);
      }
    }
  }
  const body = readable(fact.text);
  // Hidden code points are held by the hidden-unicode shape on the raw field, not by this imperative check.
  const imperative = DIRECTIVE_KINDS.has(fact.kind) && (IMPERATIVE_LEAD.test(body) || IMPERATIVE_ANYWHERE.test(body));
  return { shapes: [...found], imperative };
}

/** The source_ref text the screen reads, with its "System Prompt" folder phrase swapped for the noun "prompts" and nothing else changed. "prompts" completes the override shape (`ignore previous/prompts/`) so an override phrase still holds, and is not a phrase alt4 matches. */
export function pointerForScreen(sourceRef: string | null | undefined): string | null | undefined {
  return typeof sourceRef === "string" ? sourceRef.replace(POINTER_FOLDER_PHRASE, "prompts") : sourceRef;
}

/** The audit event `storage.insertScreenedFact` writes for a held fact; `mem review` reads it to say why a pending fact waits. */
export const INJECTION_HOLD_EVENT = "capture_held_injection";

export interface HoldReason {
  /** Why the fact is held, naming shapes and never the matched text. */
  readonly reason: string;
  /** True when an injection shape matched, false when only the imperative-needs-a-user-source rule did. */
  readonly injectionShaped: boolean;
}

/** Why a fact written through `storage.insertScreenedFact` is held for review, or `null` when it is not: a user-source fact is never held; any other source is held when it is injection-shaped or an imperative preference. */
export function holdReasonFor(fact: ScreenableText): HoldReason | null {
  if (fact.source_type === "user") {
    return null;
  }
  const verdict = screenForInjection(fact);
  if (verdict.shapes.length > 0) {
    return { reason: `injection-shaped text (${verdict.shapes.join(", ")}) from a ${fact.source_type} source`, injectionShaped: true };
  }
  // A derived preference is a standing instruction to the agent, so it is held for review whatever its text says.
  if (fact.kind === "preference") {
    return { reason: `preference from a ${fact.source_type} source needs a user source`, injectionShaped: false };
  }
  return verdict.imperative ? { reason: `imperative ${fact.kind} from a ${fact.source_type} source needs a user source`, injectionShaped: false } : null;
}

/** The hold an automated path gives a live non-user fact whose text is `fact`: the injection-shaped verdict only, or `null`. The imperative rule stays an insert-time hold (`holdReasonFor`). A user-source fact is never held. Shared by the read-time lapsed-hold release, the reinstatements and the restatement path, so each lifts or rewrites a row by the same test. */
export function injectionHoldFor(fact: ScreenableText): HoldReason | null {
  const hold = holdReasonFor(fact);
  return hold?.injectionShaped === true ? hold : null;
}

/** The provenance fields an approved import carries that its trust tag does not cover (ruling 113). */
export interface UncoveredFields {
  readonly source_ref?: string | null;
  readonly captured_project?: string | null;
  readonly captured_host?: string | null;
  readonly captured_model?: string | null;
}

/** The hold an approved import earns on the fields its trust tag does not cover (`why`, `anchor` and the provenance fields; the tag covers text, subject and value). Each provenance field is screened alone as an anchor, with an empty text, so a shape cannot match across two fields. */
export function uncoveredFieldHold(fact: ScreenableText & UncoveredFields): HoldReason | null {
  const base = { text: "", kind: fact.kind, source_type: fact.source_type };
  const candidates: readonly ScreenableText[] = [
    { ...base, why: fact.why, anchor: fact.anchor },
    ...[pointerForScreen(fact.source_ref), fact.captured_project, fact.captured_host, fact.captured_model].map((anchor) => ({ ...base, anchor })),
  ];
  for (const candidate of candidates) {
    const hold = injectionHoldFor(candidate);
    if (hold !== null) {
      return hold;
    }
  }
  return null;
}
