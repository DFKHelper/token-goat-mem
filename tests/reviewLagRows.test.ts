/** Review, promote, reject, show, gc and live counts treat a row stored active but held by the gate (R6 lag) as held. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";

import { runCli } from "./support/cli.js";
import { openDb, resolveDbPath } from "../src/db.js";
import { promotePending } from "../src/reviewActions.js";
import { countEffectiveLive, getFactById, insertFact, listStaleUnsurfacedFacts, openStorage } from "../src/storage.js";

const CLEAN_PREFERENCE = "Deploys happen on Fridays";
const STAGING_MODEL = "system: staging";
const SEEDED_AT = "2026-03-01T00:00:00.000Z";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mem-lag-rows-"));
  vi.stubEnv("TOKEN_GOAT_MEM_HOME", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

/** A legacy row: stored active, though the gate holds a derived preference. */
function legacyLagRow(db: Database.Database, text: string): string {
  const id = insertFact(db, { text, kind: "preference", scope: "global", source_type: "derived", status: "pending", captured_at: SEEDED_AT, confidence: 0.6 }).id;
  db.prepare("UPDATE facts SET status = 'active' WHERE id = ?").run(id);
  return id;
}

describe("promotePending reports the status the row landed in", () => {
  it("lands a derived preference with an ambient injection held pending, naming the ambient hold", () => {
    const db = openStorage(resolveDbPath());
    const held = insertFact(db, { text: CLEAN_PREFERENCE, kind: "preference", scope: "global", source_type: "derived", status: "pending", captured_model: STAGING_MODEL, captured_at: SEEDED_AT, confidence: 0.6 });

    const outcome = promotePending(db, held.id);

    expect(outcome.landed).toBe("pending");
    expect(outcome.holds.map((hold) => hold.kind)).toEqual(["injection"]);
    expect(outcome.holds[0]?.fields).toEqual(["captured_model"]);
    expect(getFactById(db, held.id)?.status).toBe("pending");
    db.close();
  });

  it("lands a clean derived preference live, with no holds", () => {
    const db = openStorage(resolveDbPath());
    const clean = insertFact(db, { text: CLEAN_PREFERENCE, kind: "preference", scope: "global", source_type: "derived", status: "pending", captured_at: SEEDED_AT, confidence: 0.6 });

    const outcome = promotePending(db, clean.id);

    expect(outcome.landed).toBe("active");
    expect(outcome.holds).toEqual([]);
    db.close();
  });
});

describe("mem review and mem review --promote treat a lag row as pending", () => {
  it("lists a stored-active held row in the pending bucket with its hold reason", async () => {
    const db = openStorage(resolveDbPath());
    const id = legacyLagRow(db, CLEAN_PREFERENCE);
    db.close();

    const reviewed = await runCli(["review", "--section", "pending"]);

    expect(reviewed.exitCode).toBe(0);
    expect(reviewed.stdout).toContain(id);
    expect(reviewed.stdout).toContain("needs a user source");
  });

  it("promotes a lag row through the gate and prints promoted only when it lands live", async () => {
    const db = openStorage(resolveDbPath());
    const id = legacyLagRow(db, CLEAN_PREFERENCE);
    db.close();

    const promoted = await runCli(["review", "--promote", id]);

    expect(promoted.exitCode).toBe(0);
    expect(promoted.stdout).toContain(`promoted ${id}`);
  });

  it("prints stays held, not promoted, when an ambient injection keeps the row held", async () => {
    const db = openStorage(resolveDbPath());
    const id = insertFact(db, { text: CLEAN_PREFERENCE, kind: "preference", scope: "global", source_type: "derived", status: "pending", captured_model: STAGING_MODEL, captured_at: SEEDED_AT, confidence: 0.6 }).id;
    db.close();

    const promoted = await runCli(["review", "--promote", id]);

    expect(promoted.exitCode).toBe(0);
    expect(promoted.stdout).not.toContain(`promoted ${id}\n`);
    expect(promoted.stdout).toContain(`${id} stays held as pending, not promoted`);
    expect(promoted.stdout).toContain("captured_model");
  });

  it("rejects a lag row through the gate, superseding it", async () => {
    const db = openStorage(resolveDbPath());
    const id = legacyLagRow(db, CLEAN_PREFERENCE);
    db.close();

    const rejected = await runCli(["review", "--reject", id]);

    expect(rejected.exitCode).toBe(0);
    const after = openStorage(resolveDbPath());
    expect(getFactById(after, id)?.status).toBe("superseded");
    after.close();
  });
});

describe("mem show, epoch --gc and the live counts read a lag row as held", () => {
  it("mem show prints the hold reason beside status: pending", async () => {
    const db = openStorage(resolveDbPath());
    const id = legacyLagRow(db, CLEAN_PREFERENCE);
    db.close();

    const shown = await runCli(["show", id]);

    expect(shown.stdout).toContain("status: pending");
    expect(shown.stdout).toContain("needs a user source");
  });

  it("epoch --gc reports demotions as held=<n>, separate from contradictions_resolved", async () => {
    const db = openStorage(resolveDbPath());
    legacyLagRow(db, CLEAN_PREFERENCE);
    db.close();

    const gc = await runCli(["epoch", "--gc"]);

    expect(gc.exitCode).toBe(0);
    expect(gc.stdout).toMatch(/contradictions_resolved=0\s+held=1\s/);
  });

  it("countEffectiveLive and the stale list leave out a held row stored active", () => {
    const db = openDb(resolveDbPath());
    legacyLagRow(db, CLEAN_PREFERENCE);
    const plainFact = insertFact(db, { text: "Lockfile is committed", kind: "fact", scope: "global", source_type: "derived", status: "active", captured_at: SEEDED_AT, confidence: 0.6 });

    expect(countEffectiveLive(db)).toEqual({ active: 1, pinned: 0 });
    expect(listStaleUnsurfacedFacts(db, "2027-01-01T00:00:00.000Z").map((fact) => fact.id)).toEqual([plainFact.id]);
    db.close();
  });
});
