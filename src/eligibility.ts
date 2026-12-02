/** Whether a fact may circulate and every hold it earns; pure, and holds are collected, never first-wins. */

import { pointerForScreen, screenForInjection, shapesIn } from "./injectionScreen.js";
import type { Fact, FactKind, FactSourceType, FactStatus, NewFact } from "./types.js";

/** The audit event a requested live status writes when it lands held instead. */
export const ELIGIBILITY_HELD_EVENT = "eligibility_held";

/** The fields eligibility reads: a stored `Fact` carries them, and so does a `NewFact` before its row exists (`insertCandidate`). */
export interface EligibilityFields {
  readonly kind: FactKind;
  readonly text: string;
  readonly source_type: FactSourceType;
  readonly subject: string | null;
  readonly value: string | null;
  readonly why?: string | null;
  readonly anchor: string | null;
  readonly source_ref: string | null;
  readonly captured_project?: string | null;
  readonly captured_host?: string | null;
  readonly captured_model?: string | null;
  readonly approval?: Fact["approval"];
}

/** A fact field a hold names: text fields, plus the provenance fields of a source_ref or capture context. */
export type HoldField = "text" | "subject" | "value" | "kind" | "source_type" | "why" | "anchor" | "source_ref" | "captured_project" | "captured_host" | "captured_model";

/** One reason a fact may not circulate: an `injection` payload, or the `derived` policy rule. */
export interface Hold {
  readonly kind: "injection" | "derived";
  readonly fields: readonly HoldField[];
  readonly reason: string;
}

export type Eligibility = { readonly live: true } | { readonly live: false; readonly holds: readonly Hold[] };

/** The fields an approval ('review' or 'import') waives holds on: the ones the trust tag covers. */
export const APPROVAL_BEARING_FIELDS: readonly HoldField[] = ["text", "subject", "value", "kind", "source_type"];

/** Provenance fields screened for every source, user included; a user's own text is exempt from holds. */
const PROVENANCE_FIELDS: ReadonlySet<HoldField> = new Set<HoldField>(["source_ref", "captured_project", "captured_host", "captured_model"]);

function screenedValues(fact: EligibilityFields):readonly (readonly [HoldField, string | null | undefined])[] {
  return [
    ["text", fact.text],
    ["subject", fact.subject],
    ["value", fact.value],
    ["why", fact.why],
    ["anchor", fact.anchor],
    ["source_ref", pointerForScreen(fact.source_ref)],
    ["captured_project", fact.captured_project],
    ["captured_host", fact.captured_host],
    ["captured_model", fact.captured_model],
  ];
}

/** The injection hold over each screened field `covers` selects, naming each matched field. */
function injectionHoldOver(fact: EligibilityFields, covers: (field: HoldField) => boolean): Hold | null {
  const fields: HoldField[] = [];
  const shapes = new Set<string>();
  for (const [field, value] of screenedValues(fact)) {
    if (!covers(field)) {
      continue;
    }
    if (typeof value !== "string" || value.length === 0) {
      continue;
    }
    const found = shapesIn(value);
    if (found.length > 0) {
      fields.push(field);
      for (const name of found) {
        shapes.add(name);
      }
    }
  }
  if (fields.length === 0) {
    return null;
  }
  return { kind: "injection", fields, reason: `injection-shaped ${fields.join(", ")} (${[...shapes].join(", ")}) from a ${fact.source_type} source` };
}

/** The injection hold a source earns: a user's own text is exempt, its provenance fields are not. */
function injectionHold(fact: EligibilityFields): Hold | null {
  return injectionHoldOver(fact, (field) => fact.source_type !== "user" || PROVENANCE_FIELDS.has(field));
}

/** The derived-policy hold: a derived preference or imperative correction needs a user source. */
function derivedHold(fact: EligibilityFields): Hold | null {
  if (fact.source_type === "user") {
    return null;
  }
  if (fact.kind === "preference") {
    return { kind: "derived", fields: APPROVAL_BEARING_FIELDS, reason: `preference from a ${fact.source_type} source needs a user source` };
  }
  if (screenForInjection({ text: fact.text, kind: fact.kind, source_type: fact.source_type }).imperative) {
    return { kind: "derived", fields: APPROVAL_BEARING_FIELDS, reason: `imperative ${fact.kind} from a ${fact.source_type} source needs a user source` };
  }
  return null;
}

/** Every hold the fact earns, less those an approval waives (all named fields approval-bearing). */
export function eligibilityOf(fact: EligibilityFields): Eligibility {
  const approved = fact.approval === "review" || fact.approval === "import";
  const collected = [injectionHold(fact), derivedHold(fact)].filter((hold): hold is Hold => hold !== null);
  const holds = collected.filter((hold) => !(approved && hold.fields.every((field) => APPROVAL_BEARING_FIELDS.includes(field))));
  return holds.length === 0 ? { live: true } : { live: false, holds };
}

/** The holds a restored row earns: every screened field, user text included (a restore is not the user's own capture), and the derived policy, with no approval waiver. */
export function restoredEligibility(fact: EligibilityFields): Eligibility {
  const holds = [injectionHoldOver(fact, () => true), derivedHold(fact)].filter((hold): hold is Hold => hold !== null);
  return holds.length === 0 ? { live: true } : { live: false, holds };
}

/** A row stored active or pinned that the gate holds (the R6 lag): it reads pending, and `mem review` lists it until a write or gc demotes it. */
export function isLagHeld(fact: Fact): boolean {
  return (fact.status === "active" || fact.status === "pinned") && !eligibilityOf(fact).live;
}

/** The holds a restatement's candidate earns: its derived policy under its own source, and injection shapes under the prior source, since inherited authored text keeps the screen that source earned. */
export function restatementEligibility(prior: EligibilityFields, candidate: EligibilityFields): Eligibility {
  const own = eligibilityOf(candidate);
  const inherited = eligibilityOf({ ...candidate, source_type: prior.source_type });
  const derived = own.live ? [] : own.holds.filter((hold) => hold.kind === "derived");
  const injection = inherited.live ? [] : inherited.holds.filter((hold) => hold.kind === "injection");
  const holds = [...derived, ...injection];
  return holds.length === 0 ? { live: true } : { live: false, holds };
}

/** The status a fact circulates under: a held active or pinned fact reads pending; others pass through. */
export function liveStatusFor(fact: EligibilityFields, requested: FactStatus): FactStatus {
  if (requested !== "active" && requested !== "pinned") {
    return requested;
  }
  return eligibilityOf(fact).live ? requested : "pending";
}

/** The fields a `NewFact` will store with its insert defaults (omitted anchor and source ref read as null), judged under the approval it will carry, so a write is judged before its row exists. */
export function insertCandidate(fact: NewFact, approval: Fact["approval"] = null): EligibilityFields {
  return { ...fact, subject: fact.subject ?? null, value: fact.value ?? null, anchor: fact.anchor ?? null, source_ref: fact.source_ref ?? null, approval };
}

/** Whether a stored fact circulates: its stored status, judged through the gate, is active or pinned. */
export function isLiveFact(fact: Fact): boolean {
  const status = liveStatusFor(fact, fact.status);
  return status === "active" || status === "pinned";
}

/** The reasons a set of holds names, joined for an audit detail or a refusal message. */
export function holdReasons(holds: readonly Hold[]): string {
  return holds.map((hold) => hold.reason).join("; ");
}

/** The detail of an `eligibility_held` audit row: the status that landed held, the one requested, and the holds. */
export function holdAuditDetail(landed: FactStatus, requested: FactStatus, holds: readonly Hold[]): string {
  return `held ${landed} instead of ${requested}: ${holdReasons(holds)}`;
}
