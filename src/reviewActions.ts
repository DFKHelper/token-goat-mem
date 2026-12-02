/** The status transitions a human drives through `mem review` (promote, reject, undo a rejection). Every status write goes through the transition gate in src/transitions.ts; this module adds the review decisions and the narrowing-hold release that `mem epoch --gc` and `mem forget` run before the contradiction reconcile. Kept out of cli.ts so the command layer only parses flags and prints. */
import type Database from "better-sqlite3";

import { resolveIdArgOrThrow, UsageError } from "./cliRuntime.js";
import { detectContradictions } from "./contradiction.js";
import { lastStateChangingAuditRow, SUPERSEDED_BY_FACT_PREFIX } from "./db.js";
import { eligibilityOf, isLagHeld } from "./eligibility.js";
import type { Hold } from "./eligibility.js";
import { releaseLapsedHolds } from "./narrowing.js";
import { wouldRecallSurface } from "./retrieval.js";
import { reconcileContradictions, setStatusWithAudit } from "./transitions.js";
import { approveFact, getFactById, listFacts, updateFact } from "./storage.js";
import type { Fact, FactStatus } from "./types.js";

/** Statuses `mem review --promote/--reject` can act on. Both are review-resolvable *withheld* states -- a fact recall refuses to surface until a human decides -- which is the whole population the review loop exists to drain. */
export const REVIEW_RESOLVABLE_STATUSES: readonly FactStatus[] = ["pending", "contested"];

/** Releases every stored narrowing hold whose holder no longer counts or no longer reverses the held rule (`releaseLapsedHolds`), judging the holder by the same recall rule the read path uses (`wouldRecallSurface`). Run by every writer that can change a holder -- forget, edit and edit-undo, consolidate --apply, and before every contradiction reconcile (so also review and `mem epoch --gc`). Returns the ids released. */
export function releaseStaleNarrowingHolds(db: Database.Database): string[] {
  return releaseLapsedHolds(db, (holder) => wouldRecallSurface(holder, holder.scopeRoot ?? process.cwd()));
}

/** The outcome of a promotion: the resolved id, the status the row landed in, the holds keeping it from going live, and a caveat when the promoted fact cannot be contradicted. */
export interface PromotionOutcome {
  readonly id: string;
  readonly landed: FactStatus;
  readonly holds: readonly Hold[];
  readonly note?: string;
}

/** The promoted row as the transaction leaves it: the status it holds and the holds keeping it from going live. */
function settledPromotion(db: Database.Database, fact: Fact, options: { readonly isContested: boolean }): { fact: Fact; isContested: boolean; landed: FactStatus; holds: readonly Hold[] } {
  const written = getFactById(db, fact.id);
  if (written === undefined) {
    throw new UsageError(`no such fact: ${fact.id}`);
  }
  const eligibility = eligibilityOf(written);
  return { fact, isContested: options.isContested, landed: written.status, holds: eligibility.live ? [] : eligibility.holds };
}

/** The contradiction key `mem review --promote --subject --value` gives a pending fact as it activates it; the caller has already validated and screened both fields. */
export interface PromotionKey {
  readonly subject: string;
  readonly value: string;
}

/** Contradiction resolution keys on `subject` + `value` (`detectContradictions` filters to facts that have one), so a fact promoted without a subject becomes ground truth nothing can ever supersede: a later fact stating the opposite accumulates beside it and both surface, with no loser. Derived candidates are the ones that land here, and they rarely carry a key -- `mem scan-session` and `mem import --from-md` extract text, not a subject -- so this is the ordinary promotion rather than an exotic one, and nothing in `promoted <id>` alone would reveal it. */
function unkeyedPromotionNote(id: string): string {
  return (
    `note: ${id} has no subject/value, so contradiction resolution can never supersede it -- ` +
    `key it with \`mem edit ${id} --subject <key> --value <value>\` if a later fact should be able to replace it.`
  );
}

/** Appends a reviewer's `--reason` to a transition's audit detail, so `mem log` shows why the call was made beside what it did. The caller has already validated and screened it (capture.ts's `screenReviewReasonOrThrow`). */
function withReason(detail: string, reason: string | undefined): string {
  return reason === undefined ? detail : `${detail}; reason: ${reason}`;
}

/** `mem review --promote <id>`: accept a withheld fact. For a `pending` fact that means activating it, keyed first when `key` is given. For a `contested` one it means declaring it the winner of its ambiguous contradiction, which requires superseding exactly its bucket rivals -- without that, the next detection pass would find the same tied precedence and re-contest the whole group, making the promotion silently self-undoing. The winner returns to `prior_status` where that was `pinned`, so resolving a contradiction never quietly discards a user's pin. */
export function promotePending(db: Database.Database, id: string, reason?: string, key?: PromotionKey): PromotionOutcome {
  // BEGIN IMMEDIATE: the pending or contested decision and every status write it gates commit together.
  const decision = db.transaction(() => {
    const fact = resolveIdArgOrThrow(db, id);
    // `detectContradictions` is run over the same pool `formatReview` derives its `contested` bucket from -- active/pinned/contested -- and read before any status is written below, for the same reason the old contested-only read had to come first: `fact` must still be part of the population its rivals are drawn from. A precedence tie that ties on `captured_at` and provenance is *shown* as contested by `formatReview` without ever persisting `contested` on either side (nothing between detection and display writes it), so gating this solely on `fact.status` left the exact facts `mem review` told the user to resolve unreachable by the command it told them to resolve them with. Deriving live, the way `formatReview` does, is the one-source-of-truth fix rather than a second definition of "contested" that could drift from it.
    const detectionPool = listFacts(db, { status: ["active", "pinned", "contested"] });
    const { groups } = detectContradictions(detectionPool);
    const liveContestedGroup = groups.find(
      (group) => group.resolution === "contested" && group.factIds.includes(fact.id)
    );
    const isContested = fact.status === "contested" || liveContestedGroup !== undefined;
    if (!REVIEW_RESOLVABLE_STATUSES.includes(fact.status) && !isContested && !isLagHeld(fact)) {
      throw new UsageError(
        `fact ${fact.id} is not pending or contested (status=${fact.status}) -- only withheld facts can be promoted`
      );
    }
    if (isContested && key !== undefined) {
      throw new UsageError(`fact ${fact.id} is contested, so it is already keyed -- use \`mem edit ${fact.id} --subject <key> --value <value>\` to change its key`);
    }
    if (isContested) {
      // A fact whose persisted status is still `contested` but which no longer sits in a live contested group (its rival was forgotten or edited away) has no rivals to supersede here -- that reinstatement is `reconcileContradictions`'s job, not this command's.
      const rivals =
        liveContestedGroup !== undefined
          ? detectionPool.filter((other) => other.id !== fact.id && liveContestedGroup.factIds.includes(other.id))
          : [];
      const restored: FactStatus = fact.prior_status === "pinned" ? "pinned" : "active";
      approveFact(db, fact.id, "review");
      setStatusWithAudit(
        db,
        fact.id,
        restored,
        "review_promote",
        withReason(`resolved contested contradiction in this fact's favor via explicit review (restored to ${restored})`, reason)
      );
      for (const rival of rivals) {
        setStatusWithAudit(
          db,
          rival.id,
          "superseded",
          "review_promote",
          withReason(
            `${SUPERSEDED_BY_FACT_PREFIX}${fact.id}: contested contradiction resolved in that fact's favor via explicit review.`,
            reason
          )
        );
      }
      return settledPromotion(db, fact, { isContested });
    }
    const promoted = fact.status === "pinned" ? "pinned" : "active";
    if (key === undefined) {
      approveFact(db, fact.id, "review");
      setStatusWithAudit(db, fact.id, promoted, "review_promote", withReason(`promoted pending fact to ${promoted} via explicit review`, reason));
    } else {
      // Keying, activation, and the contradiction pass the new key makes the fact eligible for commit together, so no reader sees it keyed but pending or active but unreconciled.
      const keyed = updateFact(db, fact.id, key);
      if (keyed === undefined) {
        throw new UsageError(`no such fact: ${fact.id}`);
      }
      approveFact(db, fact.id, "review");
      setStatusWithAudit(db, fact.id, promoted, "review_promote", withReason(`promoted pending fact to ${promoted} via explicit review; keyed ${keyed.subject ?? ""}=${keyed.value ?? ""}`, reason));
      releaseStaleNarrowingHolds(db);
      reconcileContradictions(db, "review");
    }
    return settledPromotion(db, fact, { isContested });
  }).immediate();
  const { fact, landed, holds } = decision;
  if (decision.isContested) {
    // A contested fact is keyed by construction -- it only reached a contradiction group by having a subject -- so the unkeyed caveat below cannot apply to this branch.
    return { id: fact.id, landed, holds };
  }
  const unkeyed = key === undefined && (fact.subject === null || fact.subject === undefined);
  return { id: fact.id, landed, holds, ...(unkeyed ? { note: unkeyedPromotionNote(fact.id) } : {}) };
}

/** `mem review --reject <id>`: discard a withheld fact (soft-delete, kept for audit). Rejecting one side of a contested group can leave the group unambiguous, so the reconciliation pass runs afterwards to reinstate any survivor that is no longer contested -- otherwise the survivor would stay withheld with nothing left to contest it until the next `mem epoch --gc`. */
export function rejectPending(db: Database.Database, id: string, reason?: string): string {
  const fact = resolveIdArgOrThrow(db, id);
  // Same live-derived definition of "contested" as `promotePending`, and for the same reason: a precedence tie `formatReview` already shows as contested may not have persisted that status yet.
  const detectionPool = listFacts(db, { status: ["active", "pinned", "contested"] });
  const { groups } = detectContradictions(detectionPool);
  const isContested =
    fact.status === "contested" ||
    groups.some((group) => group.resolution === "contested" && group.factIds.includes(fact.id));
  if (!REVIEW_RESOLVABLE_STATUSES.includes(fact.status) && !isContested && !isLagHeld(fact)) {
    throw new UsageError(
      `fact ${fact.id} is not pending or contested (status=${fact.status}) -- only withheld facts can be rejected`
    );
  }
  setStatusWithAudit(
    db,
    fact.id,
    "superseded",
    "review_reject",
    withReason(`rejected ${fact.status} fact (was status=${fact.status} prior_status=${fact.prior_status ?? "none"}) (superseded) via explicit review`, reason)
  );
  releaseStaleNarrowingHolds(db);
  if (isContested) {
    reconcileContradictions(db, "review");
  }
  return fact.id;
}

/** The audit event `rejectPending` writes. An undo is only offered for a rejection, so this is the marker that identifies one. */
const REVIEW_REJECT_EVENT = "review_reject";

/** The pre-reject `status` and `prior_status` that `rejectPending` records in its audit detail, so an undo restores the pair (a pinned-then-contested fact keeps its pin) rather than only `prior_status`. Rows written before this marker existed do not match and fall back to `prior_status`. */
const PRE_REJECT_STATE_PATTERN = /\(was status=(\w+) prior_status=(\w+)\)/u;

/** `mem review --undo <id>`: put a fact rejected through review back where it was. Review is a two-key decision made one key at a time, and `--reject` was the only irreversible one: it marks the fact `superseded`, and `--promote` refuses anything that is not `pending` or `contested`, so a mis-typed id or a rejection the user changed their mind about could not be walked back through the CLI at all -- only by hand-editing the database or round-tripping a `mem export`. A review queue whose reject key is unrecoverable is one users are right to hesitate over, which defeats the queue. Restores `prior_status` (`pending` when the column predates this fact), so a rejected `contested` fact returns to `contested` rather than being quietly upgraded to `pending` by the undo. Deliberately scoped to rejections, not a general un-forget: `mem forget` is a considered decision about a fact the user chose to keep, and reversing that is a different question from correcting a slip in a review queue. A superseded fact that got there any other way is refused by name, so the error says which mechanism claimed it rather than silently doing nothing. */
export function undoReject(db: Database.Database, id: string, reason?: string): string {
  const fact = resolveIdArgOrThrow(db, id);
  if (fact.status !== "superseded") {
    throw new UsageError(`fact ${fact.id} is not rejected (status=${fact.status}) -- there is nothing to undo`);
  }
  const last = lastStateChangingAuditRow(db, fact.id);
  if (last?.event !== REVIEW_REJECT_EVENT) {
    throw new UsageError(
      `fact ${fact.id} was not rejected through review (last recorded action: ${last?.event ?? "none"}) -- ` +
        `--undo reverses \`mem review --reject\` only`
    );
  }
  const recorded = PRE_REJECT_STATE_PATTERN.exec(last.detail ?? "");
  const restored = recorded !== null ? (recorded[1] as FactStatus) : (fact.prior_status ?? "pending");
  const restoredPrior = recorded !== null ? (recorded[2] === "none" ? null : (recorded[2] as FactStatus)) : undefined;
  setStatusWithAudit(
    db,
    fact.id,
    restored,
    "review_undo",
    withReason(`undid review rejection, restored to ${restored}`, reason),
    restoredPrior !== undefined ? { priorStatus: restoredPrior } : {}
  );
  if (restored === "contested") {
    releaseStaleNarrowingHolds(db);
    reconcileContradictions(db, "undo");
  }
  return fact.id;
}
