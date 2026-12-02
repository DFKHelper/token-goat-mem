/** Gated status changes with their audit rows. storage.ts updateFact also calls setFactStatus directly. */
import { insertAuditLog } from "./db.js";
import { ELIGIBILITY_HELD_EVENT, eligibilityOf, holdAuditDetail, liveStatusFor } from "./eligibility.js";
import { UsageError } from "./cliRuntime.js";
import { detectContradictions, type FactStatusUpdate } from "./contradiction.js";
import { getFactById, listFacts, setFactStatus, type Db } from "./storage.js";
import type { FactStatus } from "./types.js";

/** Every audit event a status transition writes; `eligibility_held` records a requested live status that landed held instead. */
export type TransitionEvent =
  | "consolidate_duplicate"
  | "consolidate_graph_stale"
  | "consolidate_stale"
  | "capture_reaffirmed_pending_duplicate_superseded"
  | "capture_reaffirmed_pending_promoted"
  | "contradiction_resolved"
  | "edit_status_changed"
  | typeof ELIGIBILITY_HELD_EVENT
  | "forget"
  | "json_import_approved"
  | "narrowing_contested"
  | "narrowing_released"
  | "pin"
  | "review_promote"
  | "review_reject"
  | "review_undo";

/** What triggered a contradiction reconcile; recorded in the audit detail of each resolved row. */
export type ReconcileCause = "gc" | "forget" | "restore" | "review" | "undo";

/** `priorStatus` is set only by an undo, which restores the status a rejection recorded rather than the one it replaced; `heldBy` is set only by a narrowing hold. */
export interface TransitionOptions {
  readonly priorStatus?: FactStatus | null;
  readonly heldBy?: string | null;
}

/** Lands `requested` on fact `id` through the eligibility gate and writes its audit row, in one transaction. A held active or pinned request lands pending and writes `eligibility_held` naming the holds instead of `event`. Returns the status written. */
export function setStatusWithAudit(
  db: Db,
  id: string,
  requested: FactStatus,
  event: TransitionEvent,
  detail: string,
  options: TransitionOptions = {}
): FactStatus {
  const tx = db.transaction((): FactStatus => {
    const row = getFactById(db, id);
    if (row === undefined) {
      throw new UsageError(`no such fact: ${id}`);
    }
    const landed = liveStatusFor(row, requested);
    setFactStatus(db, id, landed, options);
    const eligibility = eligibilityOf(row);
    const holds = eligibility.live ? [] : eligibility.holds;
    // R11: a row that was in circulation and lands pending on a hold gets the hold row, whoever asked for pending.
    const heldFromCirculation = landed === "pending" && !eligibility.live && (row.status === "active" || row.status === "pinned" || row.status === "contested");
    // An eligibility_held event that lands on a circulating hold is written once, by the hold row below.
    if (landed === requested && (event !== ELIGIBILITY_HELD_EVENT || !heldFromCirculation)) {
      insertAuditLog(db, { event, factId: id, detail });
    }
    if (landed !== requested || heldFromCirculation) {
      insertAuditLog(db, { event: ELIGIBILITY_HELD_EVENT, factId: id, detail: holdAuditDetail(landed, requested, holds) });
    }
    return landed;
  });
  // BEGIN IMMEDIATE: the fresh read, the gate and the write must see one snapshot under WAL; see storage.insertFact.
  return tx.immediate();
}

/** Reconciles every keyed contradiction bucket in one `BEGIN IMMEDIATE`: the detection pool is read inside the transaction, and each update lands through `setStatusWithAudit` as `contradiction_resolved`. Releasing stale narrowing holds is the caller's job, in its own transaction, since src/narrowing.ts imports this module. */
export function reconcileContradictions(db: Db, cause: ReconcileCause): readonly FactStatusUpdate[] {
  const tx = db.transaction((): readonly FactStatusUpdate[] => {
    const { updates } = detectContradictions(listFacts(db, { status: ["active", "pinned", "contested"] }));
    for (const update of updates) {
      setStatusWithAudit(db, update.factId, update.nextStatus, "contradiction_resolved", `${update.reason} (cause: ${cause})`);
    }
    return updates;
  });
  return tx.immediate();
}
