/** Tests for src/narrowing.ts: the detector, the capture hold, the `mem consolidate --narrowing` dry run, and the contradiction.ts reinstatement guard. Every fixture sentence is HAND-DERIVED: written for this file, not copied from any store, and the expectations come from the rule in the module doc, not from running the matcher on its own output. Real store, temp dir, no counted ops. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";

import { captureExplicit } from "../src/capture.js";
import { topicKeys } from "../src/consolidate.js";
import { detectContradictions, getGroundTruthFacts, resolveContradictions } from "../src/contradiction.js";
import { listAuditLogForFact, resolveDbPath } from "../src/db.js";
import { evaluateNarrowing, findNarrowingPairs, narrowingCues, NARROWING_EVENT } from "../src/narrowing.js";
import { reconcileContradictions } from "../src/reviewActions.js";
import { getFactById, insertFact } from "../src/storage.js";
import type { Fact, FactKind } from "../src/types.js";
import { runCli } from "./support/cli.js";
import { copyTemplateStore, openTemplateStore } from "./support/templateStore.js";

const BROAD = "Run every task and subtask on the smallest model available.";
const NARROWER = "Run only lookups on the smallest model available, except writing and review tasks, which may use a larger model.";

let root: string;
let db: Database.Database;

function seed(text: string, capturedAt: string, options: { kind?: FactKind; status?: Fact["status"]; subject?: string; value?: string; scope?: Fact["scope"] } = {}): Fact {
  return insertFact(db, {
    text,
    kind: options.kind ?? "preference",
    scope: options.scope ?? "global",
    source_type: "user",
    captured_at: capturedAt,
    ...(options.status !== undefined ? { status: options.status } : {}),
    ...(options.subject !== undefined ? { subject: options.subject, value: options.value ?? "x" } : {}),
  });
}

function pairsFor(): string[] {
  return findNarrowingPairs(db).map((pair) => `${pair.older.id}>${pair.newer.id}`);
}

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
});

describe("findNarrowingPairs: must flip", () => {
  it("flags a broad older rule that a newer rule restricts to a subset with an exception", () => {
    const older = seed(BROAD, "2026-10-01T00:00:00.000Z");
    const newer = seed(NARROWER, "2026-11-01T00:00:00.000Z");
    expect(pairsFor()).toEqual([`${older.id}>${newer.id}`]);
  });

  it("names the cues and shared topics in the pair", () => {
    seed(BROAD, "2026-10-01T00:00:00.000Z");
    seed(NARROWER, "2026-11-01T00:00:00.000Z");
    const [pair] = findNarrowingPairs(db);
    expect(pair?.cues).toEqual(["only", "except"]);
    expect(pair?.sharedTopics.length).toBeGreaterThanOrEqual(2);
  });
});

describe("findNarrowingPairs: must not flip", () => {
  it("leaves two compatible same-topic preferences alone (commit subjects and commit bodies)", () => {
    seed("Keep commit subjects under fifty characters in the imperative mood.", "2026-10-01T00:00:00.000Z");
    seed("Wrap commit bodies at seventy two characters and explain why only, never how.", "2026-11-01T00:00:00.000Z");
    expect(pairsFor()).toEqual([]);
  });

  it("leaves two preferences that share words but not topic alone", () => {
    seed("Run the formatter before every commit.", "2026-10-01T00:00:00.000Z");
    seed("Use only the staging database when running migrations, except for read replicas.", "2026-11-01T00:00:00.000Z");
    expect(pairsFor()).toEqual([]);
  });

  it("leaves a newer preference that only restates the older one alone", () => {
    seed(BROAD, "2026-10-01T00:00:00.000Z");
    seed("Run every task and subtask on the smallest model available, only.", "2026-11-01T00:00:00.000Z");
    expect(pairsFor()).toEqual([]);
  });

  it("leaves a newer preference with no cue alone", () => {
    seed(BROAD, "2026-10-01T00:00:00.000Z");
    seed("Run read-only lookups on the smallest model available and use a larger model for writing and review.", "2026-11-01T00:00:00.000Z");
    expect(pairsFor()).toEqual([]);
  });

  it("never touches a pinned older fact", () => {
    seed(BROAD, "2026-10-01T00:00:00.000Z", { status: "pinned" });
    seed(NARROWER, "2026-11-01T00:00:00.000Z");
    expect(pairsFor()).toEqual([]);
  });

  it("ignores keyed facts, which belong to detectContradictions", () => {
    seed(BROAD, "2026-10-01T00:00:00.000Z", { subject: "model-tier" });
    seed(NARROWER, "2026-11-01T00:00:00.000Z");
    expect(pairsFor()).toEqual([]);
  });

  it("ignores other kinds and a different scope family", () => {
    seed(BROAD, "2026-10-01T00:00:00.000Z", { kind: "decision" });
    seed(NARROWER, "2026-11-01T00:00:00.000Z");
    expect(pairsFor()).toEqual([]);
    seed(BROAD, "2026-10-02T00:00:00.000Z", { scope: "project" });
    expect(pairsFor()).toEqual([]);
  });

  it("needs the narrower fact to be the newer one", () => {
    seed(NARROWER, "2026-10-01T00:00:00.000Z");
    seed(BROAD, "2026-11-01T00:00:00.000Z");
    expect(pairsFor()).toEqual([]);
  });

  it("drops a cue the older text already carries", () => {
    const older = seed("Run only the unit tests on the smallest model available for every task.", "2026-10-01T00:00:00.000Z");
    const newer = seed("Run only the unit tests on the smallest model available for every subtask and review.", "2026-11-01T00:00:00.000Z");
    expect(evaluateNarrowing(newer, older, topicKeys(db, newer.id), topicKeys(db, older.id))).toBeNull();
  });
});

describe("captureExplicit holds the narrowed fact", () => {
  it("marks the older fact contested with an audit row naming the newer one", () => {
    const older = seed(BROAD, "2026-10-01T00:00:00.000Z");
    const result = captureExplicit(db, { text: NARROWER, kind: "preference", root });
    expect(result.narrowedIds).toEqual([older.id]);
    const held = getFactById(db, older.id);
    expect(held?.status).toBe("contested");
    expect(held?.prior_status).toBe("contested");
    const audit = listAuditLogForFact(db, older.id).find((row) => row.event === NARROWING_EVENT);
    expect(audit?.detail).toContain(result.fact.id);
    expect(getFactById(db, result.fact.id)?.status).toBe("active");
  });

  it("holds nothing for a compatible capture, and reports no narrowedIds", () => {
    const older = seed("Keep commit subjects under fifty characters in the imperative mood.", "2026-10-01T00:00:00.000Z");
    const result = captureExplicit(db, { text: "Wrap commit bodies at seventy two characters and explain why only, never how.", kind: "preference", root });
    expect(result.narrowedIds).toBeUndefined();
    expect(getFactById(db, older.id)?.status).toBe("active");
  });

  it("holds nothing when the capture is a reaffirmation of the older fact", () => {
    const older = seed(BROAD, "2026-10-01T00:00:00.000Z");
    const result = captureExplicit(db, { text: BROAD, kind: "preference", root });
    expect(result.reaffirmed).toBe(true);
    expect(getFactById(db, older.id)?.status).toBe("active");
  });
});

describe("a narrowing hold survives contradiction reconciliation (assumption A5)", () => {
  function hold(): string {
    const older = seed(BROAD, "2026-10-01T00:00:00.000Z");
    captureExplicit(db, { text: NARROWER, kind: "preference", root });
    return older.id;
  }

  it("is not reinstated by reconcileContradictions", () => {
    const id = hold();
    const updates = reconcileContradictions(db, "epoch_contradiction");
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
    const stray = seed("A stranded contested note with no key.", "2026-10-01T00:00:00.000Z", { status: "contested" });
    expect(detectContradictions([stray]).updates.map((update) => update.nextStatus)).toEqual(["active"]);
  });

  function listAll(): Fact[] {
    return db.prepare<[], { id: string }>("SELECT id FROM facts").all().map((row) => getFactById(db, row.id) as Fact);
  }
});

describe("mem consolidate --narrowing", () => {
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

  it("lists the pair by id without fact text and changes nothing", async () => {
    const { openStorage } = await import("../src/storage.js");
    const store = openStorage(resolveDbPath());
    const older = insertFact(store, { text: BROAD, kind: "preference", scope: "global", source_type: "user", captured_at: "2026-10-01T00:00:00.000Z" });
    const newer = insertFact(store, { text: NARROWER, kind: "preference", scope: "global", source_type: "user", captured_at: "2026-11-01T00:00:00.000Z" });
    store.close();
    const result = await runCli(["consolidate", "--narrowing", "--dry-run"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`older ${older.id}  newer ${newer.id}`);
    expect(result.stdout).not.toContain("smallest model");
    const after = openStorage(resolveDbPath());
    expect(getFactById(after, older.id)?.status).toBe("active");
    after.close();
  });

  it("refuses --apply and --dry-run on the other passes", async () => {
    expect((await runCli(["consolidate", "--narrowing", "--apply"])).exitCode).not.toBe(0);
    expect((await runCli(["consolidate", "--dry-run"])).exitCode).not.toBe(0);
  });
});
