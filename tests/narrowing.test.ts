/** Tests for src/narrowing.ts: the two-tier detector, the capture hold, the `mem consolidate --narrowing` dry run, the review listing, and the contradiction.ts reinstatement guard. Every fixture sentence and topic set is HAND-DERIVED: written for this file, mirroring no stored preference, with expectations taken from the rule in the module doc and never from running the matcher on its own output. Real store, temp dir, no counted ops. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";

import { captureExplicit, captureSuggested } from "../src/capture.js";
import { topicKeys } from "../src/consolidate.js";
import { detectContradictions, getGroundTruthFacts, isNarrowingHold, resolveContradictions } from "../src/contradiction.js";
import { listAuditLogForFact, resolveDbPath } from "../src/db.js";
import {
  evaluateNarrowing,
  findNarrowingPairs,
  hasKeepClause,
  HOLD_COVERAGE,
  holdNarrowed,
  MIN_SHARED_TOPICS,
  narrowingCues,
  NARROWING_EVENT,
  REVERSAL_CUES,
  type NarrowingPair,
} from "../src/narrowing.js";
import { promotePending, rejectPending, undoReject } from "../src/reviewActions.js";
import { reconcileContradictions } from "../src/transitions.js";
import { getFactById, insertFact } from "../src/storage.js";
import type { Fact, FactKind, FactSourceType } from "../src/types.js";
import { runCli } from "./support/cli.js";
import { copyTemplateStore, openTemplateStore } from "./support/templateStore.js";

const BROAD = "Run every task and subtask on the smallest model available.";
const REVERSED = "No longer run every task and subtask on the smallest model available; use a larger model instead.";
const CARVE_OUT = "Run only lookups on the smallest model available, except writing and review tasks, which may use a larger model.";
const KEEPING = "No longer run every task and subtask on the smallest model available, but keep it for lookups.";

const T_OLD = "2026-10-01T00:00:00.000Z";
const T_NEW = "2026-11-01T00:00:00.000Z";

let root: string;
let db: Database.Database;

interface SeedOptions {
  kind?: FactKind;
  status?: Fact["status"];
  subject?: string;
  value?: string;
  scope?: Fact["scope"];
  source?: FactSourceType;
}

function seed(text: string, capturedAt: string, options: SeedOptions = {}): Fact {
  return insertFact(db, {
    text,
    kind: options.kind ?? "preference",
    scope: options.scope ?? "global",
    source_type: options.source ?? "user",
    captured_at: capturedAt,
    ...(options.status !== undefined ? { status: options.status } : {}),
    ...(options.subject !== undefined ? { subject: options.subject, value: options.value ?? "x" } : {}),
  });
}

describe("a lag-held older preference is not a live narrowing target", () => {
  it("leaves a lag-held older derived preference active when a newer user reversal arrives", () => {
    const older = insertFact(db, {
      text: BROAD,
      kind: "preference",
      scope: "global",
      source_type: "derived",
      status: "pending",
      captured_at: T_OLD,
      confidence: 0.6,
    });
    db.prepare("UPDATE facts SET status = 'active' WHERE id = ?").run(older.id);

    captureExplicit(db, { text: REVERSED, kind: "preference", root });

    expect(getFactById(db, older.id)?.status).toBe("active");
  });
});

/** Ids of every pair the store-wide dry run lists, optionally only those of one tier. */
function pairsFor(tier?: NarrowingPair["tier"]): string[] {
  return findNarrowingPairs(db)
    .filter((pair) => tier === undefined || pair.tier === tier)
    .map((pair) => `${pair.older.id}>${pair.newer.id}`);
}

/** `count` distinct topic terms sharing `prefix`, so two sets built with the same prefix overlap by their lower indexes. */
function terms(prefix: string, count: number): ReadonlySet<string> {
  return new Set(Array.from({ length: count }, (_, index) => `${prefix}${index}`));
}

/** `terms(prefix, count)` plus three terms only the newer fact has, so a full-coverage set is not a near-restatement. */
function wide(prefix: string, count: number): ReadonlySet<string> {
  return new Set([...terms(prefix, count), "x0", "x1", "x2"]);
}

/** Runs the evaluator on two fresh facts with hand-set topic sets, so a threshold is tested alone. */
function evaluate(
  newerText: string,
  olderText: string,
  newerTopics: ReadonlySet<string>,
  olderTopics: ReadonlySet<string>,
  options: { newerSource?: FactSourceType; newerAt?: string; olderAt?: string } = {}
): NarrowingPair | null {
  const older = seed(olderText, options.olderAt ?? T_OLD);
  const newer = seed(newerText, options.newerAt ?? T_NEW, { source: options.newerSource ?? "user" });
  return evaluateNarrowing(newer, older, newerTopics, olderTopics);
}

const REVERSAL_TEXT = "No longer use npm for installs.";
const CARVE_TEXT = "Use pnpm except in the docs folder.";
const OLDER_TEXT = "Use npm for installs.";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mem-narrowing-"));
  db = openTemplateStore(join(root, "mem.db"));
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("narrowingCues", () => {
  it("finds single-token and two-token cues and nothing in plain statements", () => {
    expect(narrowingCues("Use pnpm only, except in the docs folder")).toEqual(["only", "except"]);
    expect(narrowingCues("We no longer run it, use pnpm rather than npm")).toEqual(["no longer", "rather than"]);
    expect(narrowingCues("Always run the linter before pushing")).toEqual([]);
  });

  it("does not read a read-only or write-only compound as the cue", () => {
    expect(narrowingCues("Run read-only lookups and write-only jobs on the smallest model")).toEqual([]);
    expect(narrowingCues("Run read-only lookups only on the smallest model")).toEqual(["only"]);
  });

  it("matches whole tokens, never substrings", () => {
    expect(narrowingCues("Lonely onlyness and exceptional sloths")).toEqual([]);
  });

  it("treats exactly the reversal cues as reversals and every carve-out cue as not", () => {
    expect([...REVERSAL_CUES].sort()).toEqual(["anymore", "instead", "no longer", "no more", "rather than"]);
    for (const carveOut of ["only", "except", "unless", "excluding", "exception", "other than", "but not"]) {
      expect(REVERSAL_CUES.has(carveOut)).toBe(false);
    }
  });

  it("finds a keep or still clause as whole tokens", () => {
    expect(hasKeepClause("Keep the old rule for lookups")).toBe(true);
    expect(hasKeepClause("It is still required")).toBe(true);
    expect(hasKeepClause("Run the bookkeeping job and the stillness check")).toBe(false);
  });
});

describe("findNarrowingPairs: must flip", () => {
  it("holds a broad older rule that a newer user rule reverses", () => {
    const older = seed(BROAD, T_OLD);
    const newer = seed(REVERSED, T_NEW);
    expect(pairsFor("hold")).toEqual([`${older.id}>${newer.id}`]);
  });

  it("lists a carve-out in the report tier only", () => {
    const older = seed(BROAD, T_OLD);
    const newer = seed(CARVE_OUT, T_NEW);
    expect(pairsFor("report")).toEqual([`${older.id}>${newer.id}`]);
    expect(pairsFor("hold")).toEqual([]);
  });

  it("names the tier, cues and shared topics in the pair", () => {
    seed(BROAD, T_OLD);
    seed(REVERSED, T_NEW);
    const [pair] = findNarrowingPairs(db);
    expect(pair?.tier).toBe("hold");
    expect(pair?.cues).toEqual(["instead", "no longer"]);
    expect(pair?.sharedTopics.length).toBeGreaterThanOrEqual(2);
  });
});

describe("findNarrowingPairs: must not hold", () => {
  it("leaves two compatible same-topic preferences alone (commit subjects and commit bodies)", () => {
    seed("Keep commit subjects under fifty characters in the imperative mood.", T_OLD);
    seed("Wrap commit bodies at seventy two characters and explain why only, never how.", T_NEW);
    expect(pairsFor()).toEqual([]);
  });

  it("leaves two preferences that share words but not topic alone", () => {
    seed("Run the formatter before every commit.", T_OLD);
    seed("Use only the staging database when running migrations, except for read replicas.", T_NEW);
    expect(pairsFor()).toEqual([]);
  });

  it("leaves a newer preference that only restates the older one alone", () => {
    seed(BROAD, T_OLD);
    seed("Run every task and subtask on the smallest model available, only.", T_NEW);
    expect(pairsFor()).toEqual([]);
  });

  it("leaves a newer preference with no cue alone", () => {
    seed(BROAD, T_OLD);
    seed("Run read-only lookups on the smallest model available and use a larger model for writing and review.", T_NEW);
    expect(pairsFor()).toEqual([]);
  });

  it("never touches a pinned older fact", () => {
    seed(BROAD, T_OLD, { status: "pinned" });
    seed(REVERSED, T_NEW);
    expect(pairsFor()).toEqual([]);
  });

  it("ignores keyed facts, which belong to detectContradictions", () => {
    seed(BROAD, T_OLD, { subject: "model-tier" });
    seed(REVERSED, T_NEW);
    expect(pairsFor()).toEqual([]);
  });

  it("ignores other kinds and a different scope family", () => {
    seed(BROAD, T_OLD, { kind: "decision" });
    seed(REVERSED, T_NEW);
    expect(pairsFor()).toEqual([]);
    seed(BROAD, "2026-10-02T00:00:00.000Z", { scope: "project" });
    expect(pairsFor()).toEqual([]);
  });

  it("drops a cue the older text already carries", () => {
    const older = seed("Run only the unit tests on the smallest model available for every task.", T_OLD);
    const newer = seed("Run only the unit tests on the smallest model available for every subtask and review.", T_NEW);
    expect(evaluateNarrowing(newer, older, topicKeys(db, newer.id), topicKeys(db, older.id))).toBeNull();
  });

  it("does not hold a carve-out, even one that shares every topic term", () => {
    seed(BROAD, T_OLD);
    seed(CARVE_OUT, T_NEW);
    const result = captureExplicit(db, { text: "Run only lookups on the smallest model available, except for review work.", kind: "preference", root });
    expect(result.narrowedIds).toBeUndefined();
    expect(pairsFor("hold")).toEqual([]);
  });

  it("does not hold on a newer fact that says keep, though it carries a reversal cue", () => {
    const older = seed(BROAD, T_OLD);
    const newer = seed(KEEPING, T_NEW);
    expect(narrowingCues(KEEPING)).toContain("no longer");
    expect(pairsFor("hold")).toEqual([]);
    expect(pairsFor("report")).toEqual([`${older.id}>${newer.id}`]);
  });

  it("does not hold on a newer fact that did not come from the user", () => {
    const older = seed(BROAD, T_OLD);
    const newer = seed(REVERSED, T_NEW, { source: "derived" });
    // A derived preference lands pending; promotePending approves it, so it is the live newer fact.
    promotePending(db, newer.id);
    expect(pairsFor("hold")).toEqual([]);
    expect(pairsFor("report")).toEqual([`${older.id}>${newer.id}`]);
  });
});

describe("a reversal cue holds only through a clause that covers the older rule (HAND-DERIVED fixtures)", () => {
  const NPM_RULE = "Use npm for package installs.";

  function neverHolds(newerText: string): void {
    const older = seed(NPM_RULE, T_OLD);
    seed(newerText, T_NEW);
    expect(pairsFor("hold")).toEqual([]);
    const result = captureExplicit(db, { text: newerText, kind: "preference", root });
    expect(result.narrowedIds).toBeUndefined();
    expect(getFactById(db, older.id)?.status).toBe("active");
  }

  it("sends a reversal that carries a carve-out word to report (B1 verbatim, carve-out)", () => {
    neverHolds("No longer use npm for package installs except in legacy projects.");
    expect(pairsFor("report")).toHaveLength(1);
  });

  it("sends a reversal clause about another topic to report (B1 verbatim, unrelated clause)", () => {
    neverHolds("Use npm for package installs. No longer run lint before commits.");
    expect(pairsFor("report")).toHaveLength(1);
  });

  it("does not read a cue in a clause joined by and, but or a comma as covering the older rule", () => {
    neverHolds("Use npm for package installs and no longer run lint before commits.");
  });

  it.each([
    ["no longer than", "Print npm package install logs no longer than ten lines."],
    ["no more than", "Allow npm package installs no more than twice a day."],
  ])("never reads the comparative %s as a reversal cue (N1)", (_phrase, newerText) => {
    expect(narrowingCues(newerText)).toEqual([]);
    seed(NPM_RULE, T_OLD);
    seed(newerText, T_NEW);
    expect(pairsFor()).toEqual([]);
  });

  it("never reads instead of as a reversal cue, only as a carve-out (N1)", () => {
    expect(narrowingCues("Use pnpm in CI instead of npm.")).toEqual(["instead of"]);
    expect(narrowingCues("Use pnpm; use a cache instead.")).toEqual(["instead"]);
    neverHolds("Use pnpm for package installs in CI instead of npm.");
    expect(pairsFor("report")).toHaveLength(1);
  });

  it("still holds a plain reversal whose own clause covers the older rule", () => {
    const older = seed(NPM_RULE, T_OLD);
    const newer = seed("No longer use npm for package installs.", T_NEW);
    expect(pairsFor("hold")).toEqual([`${older.id}>${newer.id}`]);
  });

  // HAND-DERIVED (F1, Ruling 67): the older rule has three clauses and the reversal reaches two of them, so the third must stay recalled.
  it("reports, never holds, an older rule whose reversal leaves one of its clauses uncovered (F1)", () => {
    const older = seed("Run lint, run tests, use pnpm for installs.", T_OLD);
    const newer = seed("No longer run lint and tests.", T_NEW);
    expect(pairsFor("hold")).toEqual([]);
    expect(pairsFor("report")).toEqual([`${older.id}>${newer.id}`]);
    const result = captureExplicit(db, { text: "No longer run lint and tests.", kind: "preference", root });
    expect(result.narrowedIds).toBeUndefined();
    expect(getFactById(db, older.id)?.status).toBe("active");
  });

  it("still holds a one-clause older rule that the reversal fully covers (F1 near miss)", () => {
    const older = seed("Run lint and tests.", T_OLD);
    const newer = seed("No longer run lint and tests.", T_NEW);
    expect(pairsFor("hold")).toEqual([`${older.id}>${newer.id}`]);
  });
});

describe("evaluateNarrowing: each rule alone", () => {
  it("needs the newer fact to be newer, by parsed time", () => {
    expect(evaluate(REVERSAL_TEXT, OLDER_TEXT, wide("t", 4), terms("t", 4), { newerAt: T_OLD, olderAt: T_NEW })).toBeNull();
    expect(evaluate("Use pnpm instead of npm for every install.", OLDER_TEXT, wide("t", 4), terms("t", 4))).not.toBeNull();
  });

  it("orders mixed UTC offsets by the instant, not the string", () => {
    // 00:30 at +02:00 is 22:30Z the day before, so it is the EARLIER instant although its string sorts later.
    const earlierInstant = "2026-10-01T00:30:00.000+02:00";
    const laterInstant = "2026-10-01T00:00:00.000Z";
    const forward = evaluate(REVERSAL_TEXT, OLDER_TEXT, terms("t", 4), terms("t", 3), { olderAt: earlierInstant, newerAt: laterInstant });
    expect(forward?.tier).toBe("hold");
    expect(evaluate("Use pnpm instead of npm for each install.", "Use npm for each install.", terms("t", 4), terms("t", 3), { olderAt: laterInstant, newerAt: earlierInstant })).toBeNull();
  });

  it("refuses a pair when a timestamp does not parse", () => {
    expect(evaluate(REVERSAL_TEXT, OLDER_TEXT, wide("t", 4), terms("t", 4), { newerAt: "not a time" })).toBeNull();
  });

  it("needs MIN_SHARED_TOPICS shared terms, even at full coverage", () => {
    expect(evaluate(REVERSAL_TEXT, OLDER_TEXT, wide("t", 1), terms("t", 1))).toBeNull();
    expect(evaluate("Use pnpm instead of npm everywhere.", OLDER_TEXT, wide("t", 2), terms("t", 2))).not.toBeNull();
  });

  it("holds at the hold coverage and reports just under it", () => {
    expect(evaluate(REVERSAL_TEXT, OLDER_TEXT, terms("t", 2), terms("t", 4))?.tier).toBe("hold");
    expect(evaluate("Use pnpm instead of npm in CI.", "Use npm in CI.", terms("t", 2), terms("t", 5))?.tier).toBe("report");
  });

  it("divides by the older topic set, so a short newer fact cannot hold a long older one", () => {
    const pair = evaluate("Use pnpm instead of npm in scripts.", "Use npm in scripts.", terms("t", 2), terms("t", 6));
    expect(pair?.tier).toBe("report");
    expect(pair?.coverage).toBeCloseTo(2 / 6, 5);
  });

  it("lists at the report floor and drops just under it", () => {
    expect(evaluate("Use pnpm instead of npm in builds.", "Use npm in builds.", terms("t", 3), terms("t", 10))?.tier).toBe("report");
    expect(evaluate("Use pnpm instead of npm in images.", "Use npm in images.", terms("t", 2), terms("t", 7))).toBeNull();
  });

  it("treats a near-restatement as the duplicate pass's case", () => {
    const olderTopics = terms("t", 5);
    expect(evaluate("Use pnpm instead of npm for tools.", "Use npm for tools.", new Set([...olderTopics, "extra0"]), olderTopics)).toBeNull();
    expect(evaluate("Use pnpm instead of npm for hooks.", "Use npm for hooks.", new Set([...olderTopics, "extra0", "extra1"]), olderTopics)).not.toBeNull();
  });

  it("holds only for a reversal cue, and reports a carve-out cue at the same coverage", () => {
    expect(evaluate(REVERSAL_TEXT, OLDER_TEXT, wide("t", 4), terms("t", 4))?.tier).toBe("hold");
    expect(evaluate(CARVE_TEXT, "Use npm for the docs folder.", wide("t", 4), terms("t", 4))?.tier).toBe("report");
  });

  it("holds only a user-sourced newer fact", () => {
    expect(evaluate(REVERSAL_TEXT, OLDER_TEXT, wide("t", 4), terms("t", 4), { newerSource: "user" })?.tier).toBe("hold");
    const older = seed("Use npm for docs.", T_OLD);
    const newer = seed("Use pnpm instead of npm for docs.", T_NEW, { source: "derived" });
    // A derived preference lands pending; promotePending approves it, so the newer fact is live and reports.
    promotePending(db, newer.id);
    const live = getFactById(db, newer.id);
    expect(live?.status).toBe("active");
    expect(live && evaluateNarrowing(live, older, wide("t", 4), terms("t", 4))?.tier).toBe("report");
  });

  it("does not hold when the newer text says keep or still", () => {
    expect(evaluate("Use pnpm instead of npm, but keep npm for the docs.", "Use npm for the docs.", wide("t", 4), terms("t", 4))?.tier).toBe("report");
    expect(evaluate("Use pnpm instead of npm; npm is still fine for scripts.", "Use npm for scripts.", wide("t", 4), terms("t", 4))?.tier).toBe("report");
  });
});

describe("captureExplicit holds only the hold tier", () => {
  it("marks the older fact contested with an audit row naming the newer one", () => {
    const older = seed(BROAD, T_OLD);
    const result = captureExplicit(db, { text: REVERSED, kind: "preference", root });
    expect(result.narrowedIds).toEqual([older.id]);
    const held = getFactById(db, older.id);
    expect(held?.status).toBe("contested");
    expect(held?.held_by).toBe(result.fact.id);
    expect(held?.prior_status).toBe("active");
    const audit = listAuditLogForFact(db, older.id).find((row) => row.event === NARROWING_EVENT);
    expect(audit?.detail).toContain(result.fact.id);
    expect(getFactById(db, result.fact.id)?.status).toBe("active");
  });

  it("leaves the older fact active for a carve-out capture, and reports no narrowedIds", () => {
    const older = seed(BROAD, T_OLD);
    const result = captureExplicit(db, { text: CARVE_OUT, kind: "preference", root });
    expect(result.narrowedIds).toBeUndefined();
    expect(getFactById(db, older.id)?.status).toBe("active");
  });

  it("holds nothing for a compatible capture that clears both overlap gates and has a reversal cue in an unrelated clause", () => {
    const older = seed("Keep commit subjects under fifty characters in the imperative mood.", T_OLD);
    const text = "Write commit subjects in the imperative mood under fifty characters. No longer run the linter before pushing.";
    const result = captureExplicit(db, { text, kind: "preference", root });
    const pair = findNarrowingPairs(db).find((candidate) => candidate.older.id === older.id);
    expect(pair?.tier).toBe("report");
    expect(pair?.sharedTopics.length).toBeGreaterThanOrEqual(MIN_SHARED_TOPICS);
    expect(pair?.coverage).toBeGreaterThanOrEqual(HOLD_COVERAGE);
    expect(result.narrowedIds).toBeUndefined();
    expect(getFactById(db, older.id)?.status).toBe("active");
  });

  it("narrows when a pending suggestion of the reversal is promoted by remembering it (S1)", () => {
    const older = seed(BROAD, T_OLD);
    const suggested = captureSuggested(db, { text: REVERSED, kind: "preference", root });
    expect(suggested.fact.status).toBe("pending");
    const result = captureExplicit(db, { text: REVERSED, kind: "preference", root });
    expect(result.promotedFromPending).toBe(true);
    expect(result.narrowedIds).toEqual([older.id]);
    const held = getFactById(db, older.id);
    expect(held?.status).toBe("contested");
    expect(held?.held_by).toBe(result.fact.id);
  });

  it("holds nothing when the capture is a reaffirmation of the older fact", () => {
    const older = seed(BROAD, T_OLD);
    const result = captureExplicit(db, { text: BROAD, kind: "preference", root });
    expect(result.reaffirmed).toBe(true);
    expect(getFactById(db, older.id)?.status).toBe("active");
  });

  it("refuses to hold a report-tier pair even when handed one directly", () => {
    const older = seed(BROAD, T_OLD);
    const newer = seed(CARVE_OUT, T_NEW);
    const [pair] = findNarrowingPairs(db);
    expect(pair?.tier).toBe("report");
    expect(holdNarrowed(db, pair as NarrowingPair)).toBe(false);
    expect(getFactById(db, older.id)?.status).toBe("active");
    expect(listAuditLogForFact(db, older.id).some((row) => row.event === NARROWING_EVENT)).toBe(false);
    expect(newer.id).not.toBe(older.id);
  });
});

describe("holdNarrowed skips an older row the gate holds (stored active, not live)", () => {
  it("returns false and leaves a stored-active derived preference the gate holds unheld", () => {
    const older = insertFact(db, { text: "Prefer short branch names over long ones.", kind: "preference", scope: "global", source_type: "derived", status: "active" });
    const newer = insertFact(db, { text: "Use long branch names now, no longer short ones.", kind: "preference", scope: "global", source_type: "user", status: "active" });
    db.prepare("UPDATE facts SET status = 'active' WHERE id = ?").run(older.id);
    expect(getFactById(db, older.id)?.status).toBe("active");
    const pair: NarrowingPair = { older, newer, tier: "hold", sharedTopics: ["branch", "names"], coverage: 1, cues: ["no longer"] };
    expect(holdNarrowed(db, pair)).toBe(false);
    expect(getFactById(db, older.id)?.status).toBe("active");
  });
});

describe("a narrowing hold survives contradiction reconciliation (assumption A5)", () => {
  function hold(): string {
    const older = seed(BROAD, T_OLD);
    captureExplicit(db, { text: REVERSED, kind: "preference", root });
    return older.id;
  }

  it("is not reinstated by reconcileContradictions", () => {
    const id = hold();
    const updates = reconcileContradictions(db, "gc");
    expect(updates.map((update) => update.factId)).not.toContain(id);
    expect(getFactById(db, id)?.status).toBe("contested");
  });

  it("is not reinstated by the in-memory resolution recall runs, and stays out of ground truth", () => {
    const id = hold();
    const pool = [...listAll()];
    const { facts } = resolveContradictions(pool);
    expect(facts.find((fact) => fact.id === id)?.status).toBe("contested");
    expect(getGroundTruthFacts(facts).map((fact) => fact.id)).not.toContain(id);
  });

  it("is still reinstated when the contested status came from an ordinary unkeyed fact with no hold sentinel", () => {
    const stray = seed("A stranded contested note with no key.", T_OLD, { status: "contested" });
    expect(detectContradictions([stray]).updates.map((update) => update.nextStatus)).toEqual(["active"]);
  });

  function listAll(): Fact[] {
    return db.prepare<[], { id: string }>("SELECT id FROM facts").all().map((row) => getFactById(db, row.id) as Fact);
  }
});

describe("resolving a narrowing hold through review", () => {
  let newerId = "";
  function hold(): string {
    const older = seed(BROAD, T_OLD);
    newerId = captureExplicit(db, { text: REVERSED, kind: "preference", root }).fact.id;
    return older.id;
  }

  it("promote returns the older fact to active and clears held_by", () => {
    const id = hold();
    expect(getFactById(db, id)?.held_by).toBe(newerId);
    promotePending(db, id);
    const promoted = getFactById(db, id) as Fact;
    expect(promoted.status).toBe("active");
    expect(promoted.held_by ?? null).toBeNull();
    expect(isNarrowingHold(promoted)).toBe(false);
    expect(reconcileContradictions(db, "gc").map((update) => update.factId)).not.toContain(id);
  });

  it("reject drops the older fact and keeps held_by", () => {
    const id = hold();
    rejectPending(db, id);
    const rejected = getFactById(db, id) as Fact;
    expect(rejected.status).toBe("superseded");
    expect(rejected.held_by).toBe(newerId);
  });

  it("undo of a reject puts the hold back, and reconciliation still leaves it held", () => {
    const id = hold();
    rejectPending(db, id);
    undoReject(db, id);
    const restored = getFactById(db, id) as Fact;
    expect(restored.status).toBe("contested");
    expect(restored.held_by).toBe(newerId);
    expect(isNarrowingHold(restored)).toBe(true);
    reconcileContradictions(db, "gc");
    expect(getFactById(db, id)?.status).toBe("contested");
  });
});

describe("mem consolidate --narrowing and mem review", () => {
  let home: string;

  beforeEach(() => {
    db.close();
    home = mkdtempSync(join(tmpdir(), "mem-narrowing-cli-"));
    vi.stubEnv("TOKEN_GOAT_MEM_HOME", home);
    copyTemplateStore(resolveDbPath());
    db = openTemplateStore(join(root, "unused.db"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("lists each pair with its tier and cue, without fact text, and changes nothing", async () => {
    const { openStorage } = await import("../src/storage.js");
    const store = openStorage(resolveDbPath());
    const older = insertFact(store, { text: BROAD, kind: "preference", scope: "global", source_type: "user", captured_at: T_OLD });
    const carve = insertFact(store, { text: CARVE_OUT, kind: "preference", scope: "global", source_type: "user", captured_at: T_NEW });
    store.close();
    const result = await runCli(["consolidate", "--narrowing", "--dry-run"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`tier=report  older ${older.id}  newer ${carve.id}`);
    expect(result.stdout).toContain("cues=only,except");
    expect(result.stdout).not.toContain("smallest model");
    const after = openStorage(resolveDbPath());
    expect(getFactById(after, older.id)?.status).toBe("active");
    after.close();
  });

  it("names the newer fact beside a held preference in mem review", async () => {
    const { openStorage } = await import("../src/storage.js");
    const store = openStorage(resolveDbPath());
    const older = insertFact(store, { text: BROAD, kind: "preference", scope: "global", source_type: "user", captured_at: T_OLD });
    const result = captureExplicit(store, { text: REVERSED, kind: "preference", root });
    store.close();
    const review = await runCli(["review", "--section", "contested"]);
    expect(review.exitCode).toBe(0);
    expect(review.stdout).toContain(older.id);
    expect(review.stdout).toContain(`newer preference ${result.fact.id} reverses it`);
    expect(review.stdout).toContain(`mem review --promote ${older.id}`);
  });

  it("refuses --apply and --dry-run on the other passes", async () => {
    expect((await runCli(["consolidate", "--narrowing", "--apply"])).exitCode).not.toBe(0);
    expect((await runCli(["consolidate", "--dry-run"])).exitCode).not.toBe(0);
  });
});
