// HAND-DERIVED: every row and expected value below is worked out from the cut dates and the pair rules, not read off the eval code.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { formatPollutionText, PLANNING_PREFIXES, runPollutionEval, type PollutionReport, type SegmentMetrics } from "../eval/pollution.js";
import { BACKUP_DIR_ENV, openDb, openDbReadOnly } from "../src/db.js";
import { LATEST_SCHEMA_VERSION } from "../src/migrations.js";

const PREFIX_NULL_SUBJECT = "7808388b";
const PREFIX_NAMED_SUBJECT = "65584c34";
const NOW = new Date("2026-11-22T00:00:00.000Z");
const CUT_AC3E58F = "2026-10-11T00:00:00.000Z";
const CUT_BCFC665 = "2026-10-31T00:00:00.000Z";

let dir: string;
let fixturePath: string;
let outcomesDir: string;

function buildFixture(path: string, outcomes: string): void {
  const db = openDb(path);
  try {
    const insertFact = db.prepare(
      "INSERT INTO facts (id, text, kind, subject, value, scope, source_type, captured_at, anchor, status, status_changed_at) " +
        "VALUES (?, 'fixture text', ?, ?, ?, 'global', 'user', '2026-09-01T00:00:00.000Z', ?, ?, ?)"
    );
    const facts: [string, string, string | null, string | null, string | null, string, string | null][] = [
      ["fx-plain", "fact", null, null, "src/a.ts", "active", null],
      ["fx-wrong", "fact", null, null, "src/b.ts", "superseded", "2026-10-05T09:00:00.000Z"],
      ["fx-contested", "decision", null, null, "src/c.ts", "contested", "2026-10-20T00:00:00.000Z"],
      ["fx-pre", "fact", null, null, "src/d.ts", "superseded", "2026-10-03T00:00:00.000Z"],
      ["fx-outdated", "fact", null, null, "src/e.ts", "superseded", "2026-11-10T00:00:00.000Z"],
      ["fx-noreason", "fact", null, null, "src/f.ts", "superseded", "2026-11-14T00:00:00.000Z"],
      [`${PREFIX_NULL_SUBJECT}-pref`, "preference", null, "haiku", null, "active", null],
      [`${PREFIX_NAMED_SUBJECT}-pref`, "preference", "model-tier", "haiku-reads", null, "active", null],
      ["fx-pref-old", "preference", null, "old", "", "superseded", null],
      ["fx-pref-anchored", "preference", null, "anchored", "src/g.ts", "active", null],
    ];
    for (const [id, kind, subject, value, anchor, status, changed] of facts) {
      insertFact.run(id, kind, subject, value, anchor, status, changed);
    }
    const insertAudit = db.prepare("INSERT INTO audit_log (id, event, fact_id, detail, created_at) VALUES (?, 'forget', ?, ?, ?)");
    const audit: [string, string, string, string][] = [
      ["au-1", "fx-gone", "forgot fact (was active); reason=unwanted", "2026-09-30T00:00:00.000Z"],
      ["au-2", "fx-pre", "forgot fact (was active); reason=wrong", "2026-10-03T00:00:00.000Z"],
      ["au-3", "fx-wrong", "forgot fact (was active); reason=wrong", "2026-10-05T09:00:00.000Z"],
      ["au-4", "fx-outdated", "forgot fact (was active); reason=outdated", "2026-11-10T00:00:00.000Z"],
      ["au-5", "fx-noreason", "forgot fact (was active)", "2026-11-14T00:00:00.000Z"],
    ];
    for (const [id, factId, detail, createdAt] of audit) {
      insertAudit.run(id, factId, detail, createdAt);
    }
    const insertRecall = db.prepare("INSERT INTO recall_log (fact_id, session_id, surfaced_at, used_at) VALUES (?, ?, ?, ?)");
    const recall: [string, string, string, string | null][] = [
      ["fx-plain", "sess-a", "2026-10-02T10:00:00.000Z", null],
      ["fx-wrong", "sess-a", "2026-10-02T10:00:00.000Z", "2026-10-02T11:00:00.000Z"],
      ["fx-plain", "sess-b", "2026-10-15T08:00:00.000Z", null],
      ["fx-contested", "sess-b", "2026-10-16T08:00:00.000Z", "2026-10-16T09:00:00.000Z"],
      ["fx-pre", "sess-b", "2026-10-16T08:00:00.000Z", null],
      ["fx-plain", "sess-c", "2026-11-02T08:00:00.000Z", null],
      ["fx-plain", "sess-c", "2026-11-03T08:00:00.000Z", "2026-11-03T08:30:00.000Z"],
      ["fx-outdated", "sess-c", "2026-11-02T08:00:00.000Z", null],
      ["fx-noreason", "sess-d", "2026-11-12T08:00:00.000Z", null],
      ["fx-plain", "sess-d", "2026-11-20T08:00:00.000Z", null],
    ];
    for (const [factId, sessionId, surfacedAt, usedAt] of recall) {
      insertRecall.run(factId, sessionId, surfacedAt, usedAt);
    }
  } finally {
    db.close();
  }
  const record = (outcome: string, ms: number, cut: number): string =>
    JSON.stringify({ v: 1, at: "2026-11-20T00:00:00.000Z", hook: "prompt", outcome, ms, cut });
  writeFileSync(join(outcomes, "hook-outcomes.log"), [record("ok", 12, 0), record("out-of-time", 160, 2), "not a record", record("ok", 9, 0), record("store-unreadable", 3, 0), ""].join("\n"));
}

function fileSha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function userVersion(path: string): number {
  const db = openDbReadOnly(path);
  try {
    return Number(db.pragma("user_version", { simple: true }));
  } finally {
    db.close();
  }
}

function segment(report: PollutionReport, name: string): SegmentMetrics {
  const found = report.segments.find((entry) => entry.segment === name);
  if (found === undefined) {
    throw new Error(`no segment ${name}`);
  }
  return found;
}

function evalFixture(): Promise<PollutionReport> {
  return runPollutionEval({ dbPath: fixturePath, outcomesDir, now: () => NOW });
}

/** Runs SQL on a raw connection: no migration or snapshot, so a test can make a schema older or newer. */
function execRaw(path: string, sql: string): void {
  const db = new Database(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

/** HAND-DERIVED: drops the v7 columns of migrations.ts heldCodifiedCaptureUp, sets user_version to 6. */
const DOWNGRADE_TO_V6 =
  "ALTER TABLE facts DROP COLUMN held_by; ALTER TABLE facts DROP COLUMN codified_by; ALTER TABLE facts DROP COLUMN captured_host; " +
  "ALTER TABLE facts DROP COLUMN captured_model; ALTER TABLE facts DROP COLUMN captured_project; " +
  "ALTER TABLE recall_log DROP COLUMN model; PRAGMA user_version = 6;";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pollution-eval-"));
  fixturePath = join(dir, "mem.db");
  outcomesDir = join(dir, "outcomes");
  mkdirSync(outcomesDir);
  buildFixture(fixturePath, outcomesDir);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("runPollutionEval segment metrics", () => {
  it("splits the never-used, forgotten, contested and coverage shares at both commit cuts", async () => {
    expect(PLANNING_PREFIXES).toEqual([PREFIX_NULL_SUBJECT, PREFIX_NAMED_SUBJECT]);
    const report = await evalFixture();
    expect(report.cuts).toEqual({ ac3e58f: CUT_AC3E58F, bcfc665: CUT_BCFC665 });

    const all = segment(report, "all");
    expect([all.pairs, all.neverUsedPairs, all.forgottenPairs, all.contestedPairs, all.forgottenOrContestedPairs]).toEqual([9, 6, 3, 1, 4]);
    expect(all.neverUsedShare).toBeCloseTo(6 / 9, 10);
    expect(all.forgottenOrContestedShare).toBeCloseTo(4 / 9, 10);
    expect(all.forgetReasons).toEqual({ wrong: 1, outdated: 1, none: 1 });
    expect([all.sessions, all.sessionsWithMark]).toEqual([4, 3]);
    expect(all.markingCoverage).toBeCloseTo(3 / 4, 10);

    const before = segment(report, "before ac3e58f");
    expect([before.pairs, before.neverUsedPairs, before.forgottenOrContestedPairs, before.sessions, before.sessionsWithMark]).toEqual([2, 1, 1, 1, 1]);
    expect(before.forgetReasons).toEqual({ wrong: 1 });

    const middle = segment(report, "ac3e58f to bcfc665");
    expect([middle.pairs, middle.neverUsedPairs, middle.forgottenPairs, middle.contestedPairs, middle.forgottenOrContestedPairs]).toEqual([3, 2, 0, 1, 1]);
    expect([middle.sessions, middle.sessionsWithMark]).toEqual([1, 1]);

    const after = segment(report, "after bcfc665");
    expect([after.pairs, after.neverUsedPairs, after.forgottenPairs, after.forgottenOrContestedPairs]).toEqual([4, 3, 2, 2]);
    expect(after.forgetReasons).toEqual({ outdated: 1, none: 1 });
    expect([after.sessions, after.sessionsWithMark]).toEqual([2, 1]);
    expect(after.markingCoverage).toBeCloseTo(0.5, 10);

    const sinceAc = segment(report, "after ac3e58f");
    expect([sinceAc.pairs, sinceAc.neverUsedPairs, sinceAc.forgottenOrContestedPairs]).toEqual([7, 5, 3]);
    expect(sinceAc.neverUsedShare).toBeCloseTo(5 / 7, 10);
    expect([sinceAc.sessions, sinceAc.sessionsWithMark]).toEqual([3, 2]);
    expect(sinceAc.markingCoverage).toBeCloseTo(2 / 3, 10);
  });

  it("reports one row per session in first-surfacing order, and the aggregate budget rate", async () => {
    const report = await evalFixture();
    expect(report.sessions.map((session) => session.sessionId)).toEqual(["sess-a", "sess-b", "sess-c", "sess-d"]);
    const byId = new Map(report.sessions.map((session) => [session.sessionId, session]));
    expect(byId.get("sess-d")).toMatchObject({ pairs: 2, neverUsedPairs: 2, forgottenOrContestedPairs: 1, marked: false });
    expect(byId.get("sess-b")).toMatchObject({ pairs: 3, neverUsedPairs: 2, forgottenOrContestedPairs: 1, marked: true });
    expect(report.budgetExhaustion).toEqual({ label: "aggregate, no per-session id available", runs: 4, outOfTime: 1, rate: 0.25 });
  });

  it("reports the window, the rows still past the prune cutoff, and the planning section", async () => {
    const report = await evalFixture();
    expect(report.window).toMatchObject({
      firstSurfacedAt: "2026-10-02T10:00:00.000Z",
      lastSurfacedAt: "2026-11-20T08:00:00.000Z",
      recallRows: 10,
      unparsableRows: 0,
      rowsPastPruneWindow: 5,
      pruneWindowDays: 30,
      hardDeletedForgetFacts: 1,
    });
    expect(report.planning.anchorlessPrefs).toEqual({ total: 3, notSuperseded: 2 });
    const nullSubject = report.planning.a3Facts.find((fact) => fact.prefix === PREFIX_NULL_SUBJECT);
    expect(nullSubject).toMatchObject({ kind: "preference", subject: null, value: "haiku", scope: "global", status: "active", sourceType: "user" });
    const namedSubject = report.planning.a3Facts.find((fact) => fact.prefix === PREFIX_NAMED_SUBJECT);
    expect(namedSubject).toMatchObject({ subject: "model-tier", status: "active" });
    expect(report.planning.g1.injectedSessionsAfterAc3e58f).toBe(3);
    expect(report.planning.g1.coverageAfterAc3e58f).toBeCloseTo(2 / 3, 10);
    expect(report.planning.g1.modelColumns).toEqual(["recall_log.model", "facts.captured_model"]);
    expect(report.planning.g1.marksPerModelTier).toBe("model column present; tier split not computed");
  });

  it("counts a fact surfaced before and after the ac3e58f cut once, in each window it surfaced in", async () => {
    execRaw(
      fixturePath,
      "INSERT INTO recall_log (fact_id, session_id, surfaced_at, used_at) " +
        "VALUES ('fx-plain', 'sess-a', '2026-10-20T08:00:00.000Z', '2026-10-20T08:30:00.000Z');"
    );
    const report = await evalFixture();
    const before = segment(report, "before ac3e58f");
    expect([before.pairs, before.neverUsedPairs]).toEqual([2, 1]);
    const middle = segment(report, "ac3e58f to bcfc665");
    expect(middle.pairs).toBe(4);
    const sinceAc = segment(report, "after ac3e58f");
    expect([sinceAc.pairs, sinceAc.neverUsedPairs]).toEqual([8, 5]);
    expect([sinceAc.sessions, sinceAc.sessionsWithMark]).toEqual([4, 3]);
    expect(report.planning.g1.injectedSessionsAfterAc3e58f).toBe(4);
  });

  it("counts unparsable recall rows in the report and in the text output, not silently", async () => {
    execRaw(fixturePath, "INSERT INTO recall_log (fact_id, session_id, surfaced_at, used_at) VALUES ('fx-plain', 'sess-d', 'not a date', NULL);");
    const report = await evalFixture();
    expect(report.window).toMatchObject({ recallRows: 10, unparsableRows: 1 });
    expect(formatPollutionText(report)).toContain("10 recall rows, 1 unparsable");
  });
});

describe("runPollutionEval read-only contract", () => {
  it("leaves the fixture file byte-identical and its user_version unchanged", async () => {
    const shaBefore = fileSha256(fixturePath);
    const versionBefore = userVersion(fixturePath);
    expect(versionBefore).toBeGreaterThan(0);
    await evalFixture();
    expect(fileSha256(fixturePath)).toBe(shaBefore);
    expect(userVersion(fixturePath)).toBe(versionBefore);
  });

  it("reports the backup as taken, not a source row changed after the backup", async () => {
    const report = await runPollutionEval({
      dbPath: fixturePath,
      outcomesDir,
      now: () => {
        // runPollutionEval reads the clock after its backup and before analysis, so the live row changes in between.
        execRaw(fixturePath, "UPDATE recall_log SET used_at = NULL WHERE session_id = 'sess-b';");
        return NOW;
      },
    });
    const db = openDbReadOnly(fixturePath);
    try {
      expect(db.prepare("SELECT COUNT(*) AS n FROM recall_log WHERE session_id = 'sess-b' AND used_at IS NOT NULL").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
    expect(report.sessions.find((session) => session.sessionId === "sess-b")).toMatchObject({ marked: true });
    expect(segment(report, "all").sessionsWithMark).toBe(3);
  });

  it("migrates a version-6 backup on its scratch copy only, with snapshots off and the backup byte-identical", async () => {
    execRaw(fixturePath, DOWNGRADE_TO_V6);
    const shaBefore = fileSha256(fixturePath);
    const snapshots = join(dir, "snapshots");
    const previous = process.env[BACKUP_DIR_ENV];
    process.env[BACKUP_DIR_ENV] = snapshots;
    let report: PollutionReport;
    try {
      report = await evalFixture();
    } finally {
      if (previous === undefined) {
        delete process.env[BACKUP_DIR_ENV];
      } else {
        process.env[BACKUP_DIR_ENV] = previous;
      }
    }
    expect(segment(report, "all")).toMatchObject({ pairs: 9, neverUsedPairs: 6 });
    expect(report.planning.g1.modelColumns).toEqual(["recall_log.model", "facts.captured_model"]);
    expect(existsSync(snapshots)).toBe(false);
    expect(fileSha256(fixturePath)).toBe(shaBefore);
    expect(userVersion(fixturePath)).toBe(6);
  });

  it("refuses a backup written by a newer schema, naming both versions", async () => {
    const newer = LATEST_SCHEMA_VERSION + 1;
    execRaw(fixturePath, `PRAGMA user_version = ${String(newer)};`);
    await expect(evalFixture()).rejects.toThrow(new RegExp(`schema v${String(newer)}.*schema v${String(LATEST_SCHEMA_VERSION)}`));
    expect(userVersion(fixturePath)).toBe(newer);
  });

  it("refuses an absent store instead of creating or migrating one", async () => {
    const absent = join(dir, "absent.db");
    await expect(runPollutionEval({ dbPath: absent, outcomesDir, now: () => NOW })).rejects.toThrow();
    expect(existsSync(absent)).toBe(false);
  });
});
