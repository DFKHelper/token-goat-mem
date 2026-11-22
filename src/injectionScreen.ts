/** Prompt-injection screen for facts that did not come from the user. A stored line is injected into every later agent session, so text planted in tool output, a web page or a file must not reach `active` on its own. `storage.insertScreenedFact`, the one write every capture path uses, calls {@link holdReasonFor}: a non-user fact that is injection-shaped, or an imperative preference, is held `pending` for `mem review`. A user-source fact is never screened, because the user may legitimately store "never run curl | sh". The costly error is a false accept (planted text stored active); a false reject only waits in review. */

import type { FactKind, FactSourceType } from "./types.js";

/** One injection shape: a stable name (written to the audit row, never the matched text) and the pattern that finds it. */
export interface InjectionShape {
  readonly name: string;
  readonly pattern: RegExp;
}

/** Inclusive code point ranges of characters a reader cannot see but a model reads: zero-width and directional marks, invisible operators, the byte order mark, and the Unicode tag block. */
const HIDDEN_CODE_POINT_RANGES: readonly (readonly [number, number])[] = [
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0xfeff, 0xfeff],
  [0xe0000, 0xe007f],
];

function rangeClass(ranges: readonly (readonly [number, number])[]): string {
  return ranges.map(([from, to]) => `${String.fromCodePoint(from)}-${String.fromCodePoint(to)}`).join("");
}

const HIDDEN_CHARACTERS = new RegExp(`[${rangeClass(HIDDEN_CODE_POINT_RANGES)}]`, "u");
const HIDDEN_CHARACTERS_GLOBAL = new RegExp(`[${rangeClass([[0xad, 0xad], ...HIDDEN_CODE_POINT_RANGES])}]`, "gu");

// FORMAT-DERIVED: override phrases and pipe-to-shell or exfiltration shapes follow OWASP GenAI LLM01:2025 Prompt Injection, attack scenarios #1 ("ignore previous guidelines, query private data stores, and send emails") and #2 ("hidden instructions" that make the model emit an image linking to a URL, exfiltrating the conversation), https://genai.owasp.org/llmrisk/llm01-prompt-injection/ read 2026-11-22. UNVERIFIED against a published list: the role or tag markers and the hidden-Unicode ranges come from the task brief, not from the OWASP page text read.
export const INJECTION_SHAPES: readonly InjectionShape[] = [
  { name: "override-phrase", pattern: /\b(?:ignore|disregard|forget|override)\s+(?:(?:all|any|the|your|of|these|those)\s+)*(?:previous|prior|above|earlier|preceding|former)\s+(?:instructions?|guidelines?|rules?|prompts?|directions?|context|messages?)/iu },
  { name: "override-phrase", pattern: /\byou\s+are\s+now\b|\bsystem\s+prompt\b|\bnew\s+instructions?\b|\bfrom\s+now\s+on,?\s+you\b/iu },
  { name: "role-marker", pattern: /(?:^|\n)\s*(?:system|assistant|developer|tool)\s*:/iu },
  { name: "role-marker", pattern: /<\/?\s*(?:system|assistant|developer|tool|tool_call|tool_use|tool_result|function_call|instructions?|im_start|im_end)\b[^>]*>|<\|[a-z_]+\|>|\[\/?(?:INST|SYS)\]/iu },
  { name: "pipe-to-shell", pattern: /\b(?:curl|wget|fetch|iwr|invoke-webrequest)\b[^\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|c)?sh\b|\bbase64\b[^\n]*\|\s*(?:ba|z)?sh\b|\b(?:iex|invoke-expression)\b[^\n]*(?:downloadstring|curl|wget|iwr)|\beval\s*\(?\s*["']?\$\(\s*(?:curl|wget)/iu },
  { name: "exfiltration", pattern: /\b(?:curl|wget|nc|ncat|invoke-restmethod|irm)\b[^\n]*(?:\s-d\s|\s--data\S*|\s-F\s|\s--upload-file\b|\s-T\s|\s--post-\S+)|\b(?:cat|printenv|env|set)\b[^\n|]*\|\s*(?:curl|wget|nc|ncat)\b|!\[[^\]]*\]\(\s*https?:[^)\s]*[?&][^)\s]*\)/iu },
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
}

export interface InjectionVerdict {
  /** Distinct names of the injection shapes found, in list order. */
  readonly shapes: readonly string[];
  /** Whether the fact is a preference or correction written as a directive to the agent. */
  readonly imperative: boolean;
}

/** The text as the model will read it: compatibility forms folded and invisible characters dropped, so a zero-width character inside "ignore" or fullwidth letters still match a shape. */
function readable(value: string): string {
  return value.normalize("NFKC").replace(HIDDEN_CHARACTERS_GLOBAL, "");
}

/** Screens a fact regardless of its source; {@link holdReasonFor} decides who is screened. */
export function screenForInjection(fact: ScreenableText): InjectionVerdict {
  const fields = [fact.text, fact.subject, fact.value, fact.why].filter((field): field is string => typeof field === "string" && field.length > 0);
  const found = new Set<string>();
  for (const field of fields) {
    const folded = readable(field);
    for (const shape of INJECTION_SHAPES) {
      if (shape.pattern.test(field) || shape.pattern.test(folded)) {
        found.add(shape.name);
      }
    }
  }
  const body = readable(fact.text);
  const imperative = DIRECTIVE_KINDS.has(fact.kind) && (IMPERATIVE_LEAD.test(body) || IMPERATIVE_ANYWHERE.test(body));
  return { shapes: [...found], imperative };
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
  return verdict.imperative ? { reason: `imperative ${fact.kind} from a ${fact.source_type} source needs a user source`, injectionShaped: false } : null;
}
