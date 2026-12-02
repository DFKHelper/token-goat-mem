/** Tests for facts.codified_by (a fact written into a rule file is never injected, and clearing the ref restores it) and for the held_by import check. Every fixture is HAND-DERIVED: ids, texts and refs are invented for this file. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { importFromJson } from "../src/exportImport.js";
import { isCodified, retrieve } from "../src/retrieval.js";
import { getFactById, insertFact, listFacts, openStorage } from "../src/storage.js";
import { resolveDbPath } from "../src/db.js";
import { extractRememberedId, runCli } from "./support/cli.js";

const TEXT = "Invented note: label every demo branch with the word marmot.";
const REF = "demo/RULES.md";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mem-codified-"));
  vi.stubEnv("TOKEN_GOAT_MEM_HOME", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function injectedIds(): Promise<string[]> {
  const db = openStorage(resolveDbPath());
  try {
    const outcome = await retrieve(listFacts(db, { status: ["active", "pinned"] }), { screenHeldIds: new Set<string>(), query: "marmot", root: home });
    return outcome.results.map((result) => result.fact.id);
  } finally {
    db.close();
  }
}

describe("a codified fact", () => {
  it("is excluded from injection once codified_by is set, and restored when it is cleared", async () => {
    const remembered = await runCli(["remember", TEXT, "--kind", "fact", "--root", home]);
    expect(remembered.exitCode ?? 0).toBe(0);
    const id = extractRememberedId(remembered);
    expect(await injectedIds()).toContain(id);

    const codify = await runCli(["edit", id, "--codified-by", REF, "--root", home]);
    expect(codify.exitCode ?? 0).toBe(0);
    expect(await injectedIds()).not.toContain(id);

    const shown = await runCli(["show", id]);
    expect(shown.stdout).toContain(`codified_by: ${REF}`);
    const review = await runCli(["review", "--root", home]);
    expect(review.stdout).toContain("codified (already in a rule file");
    expect(review.stdout).toContain(id);
    expect((await runCli(["review", "--summary", "--root", home])).stdout).not.toContain("codified");

    const clear = await runCli(["edit", id, "--codified-by", "", "--root", home]);
    expect(clear.exitCode ?? 0).toBe(0);
    expect(await injectedIds()).toContain(id);
    expect((await runCli(["show", id])).stdout).not.toContain("withheld from recall");
    expect((await runCli(["review", "--root", home])).stdout).not.toContain("codified (already");
  });

  it("is restored by mem edit --undo of the codifying edit", async () => {
    const id = extractRememberedId(await runCli(["remember", TEXT, "--kind", "fact", "--root", home]));
    await runCli(["edit", id, "--codified-by", REF, "--root", home]);
    expect(await injectedIds()).not.toContain(id);
    const undone = await runCli(["edit", id, "--undo", "--root", home]);
    expect(undone.exitCode ?? 0).toBe(0);
    expect(await injectedIds()).toContain(id);
  });

  it("never withholds on a blank or whitespace ref", () => {
    const db = openStorage(resolveDbPath());
    try {
      const fact = insertFact(db, { text: TEXT, kind: "fact", scope: "global", source_type: "user", codified_by: "   " });
      expect(isCodified(fact)).toBe(false);
      expect(isCodified({ ...fact, codified_by: REF })).toBe(true);
      expect(isCodified({ ...fact, codified_by: null })).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("importing held_by", () => {
  const OLDER = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
  const NEWER = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
  const MISSING = "cccccccc-3333-4333-8333-cccccccccccc";

  function heldRow(id: string, heldBy: string): Record<string, unknown> {
    return {
      id,
      text: `Invented held preference ${id.slice(0, 4)}`,
      kind: "preference",
      subject: null,
      value: null,
      scope: "global",
      scopeRoot: null,
      source_type: "user",
      source_ref: null,
      captured_at: "2026-01-01T00:00:00.000Z",
      anchor: null,
      status: "contested",
      prior_status: "active",
      confidence: 1,
      embedding: null,
      held_by: heldBy,
    };
  }

  function writeEnvelope(rows: readonly Record<string, unknown>[]): string {
    const path = join(home, "export.json");
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, exportedAt: "2026-01-02T00:00:00.000Z", facts: rows }), "utf8");
    return path;
  }

  it("drops a held_by naming an id the target store lacks, and says so", () => {
    const db = openStorage(resolveDbPath());
    try {
      const result = importFromJson(db, { path: writeEnvelope([heldRow(OLDER, MISSING)]), root: home, trust: "trust-file" });
      const outcome = result.outcomes[0];
      expect(outcome?.status === "imported" ? outcome.droppedHeldBy : undefined).toBe(MISSING);
      expect(getFactById(db, OLDER)?.held_by ?? null).toBeNull();
    } finally {
      db.close();
    }
  });

  it("keeps a held_by whose newer fact arrives in the same file", () => {
    const db = openStorage(resolveDbPath());
    try {
      const newer = { ...heldRow(NEWER, OLDER), status: "active", prior_status: null, held_by: null };
      const result = importFromJson(db, { path: writeEnvelope([heldRow(OLDER, NEWER), newer]), root: home, trust: "trust-file" });
      expect(result.outcomes.every((outcome) => outcome.status === "imported" && outcome.droppedHeldBy === undefined)).toBe(true);
      expect(getFactById(db, OLDER)?.held_by).toBe(NEWER);
    } finally {
      db.close();
    }
  });

  it("refuses a held_by that is neither a string nor null", () => {
    const db = openStorage(resolveDbPath());
    try {
      const result = importFromJson(db, { path: writeEnvelope([{ ...heldRow(OLDER, NEWER), held_by: 7 }]), root: home });
      expect(result.outcomes[0]?.status).toBe("skipped_error");
      expect(getFactById(db, OLDER)).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
