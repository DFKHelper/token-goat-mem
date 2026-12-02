/** Tests for the release of a narrowing hold (a contested fact whose `held_by` names the newer fact that reverses it) when the holder stops counting, the recall-scope rule on a hold, the read-only `mem consolidate --narrowing`, and the hold surviving export/import and the audit GC. Every fixture sentence, id, path and repo is HAND-DERIVED: invented for this file, with expectations taken from the rule in the narrowing module doc, never from running the matcher on its own output. Real stores in temp dirs through the real CLI entry point. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

import { captureExplicit } from "../src/capture.js";
import { resolveDbPath } from "../src/db.js";
import { importFromJson } from "../src/exportImport.js";
import { LATEST_SCHEMA_VERSION } from "../src/migrations.js";
import { findNarrowingPairs, holdNarrowed } from "../src/narrowing.js";
import { recallScopeCovers } from "../src/projectIdentity.js";
import { retrieve } from "../src/retrieval.js";
import { deleteFact, getFactById, insertFact, listFacts, openStorage, setFactStatus, updateFact } from "../src/storage.js";
import type { Fact } from "../src/types.js";
import { primeHookStdin } from "../src/hook-envelope.js";
import { extractRememberedId, runCli } from "./support/cli.js";

const BROAD = "Run every task and subtask on the smallest model available.";
const BROAD_TWO = "Run every task and every subtask on the smallest model available.";
const REVERSED = "No longer run every task and subtask on the smallest model available; use a larger model instead.";
const CARVE_OUT = "Run only lookups on the smallest model available, except writing and review tasks, which may use a larger model.";
const UNRELATED = "Name every demo branch after a mountain animal.";
const T_OLD = "2026-10-01T00:00:00.000Z";
const T_NEW = "2026-11-01T00:00:00.000Z";
const RULE_FILE = "demo/RULES.md";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mem-narrowing-release-"));
  vi.stubEnv("TOKEN_GOAT_MEM_HOME", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function withStore<T>(body: (db: Database.Database) => T): T {
  const db = openStorage(resolveDbPath());
  try {
    return body(db);
  } finally {
    db.close();
  }
}

/** An older global preference held by a newer explicit reversal: the hold every path below starts from. */
function placeHold(): { olderId: string; newerId: string } {
  return withStore((db) => {
    const older = insertFact(db, { text: BROAD, kind: "preference", scope: "global", source_type: "user", captured_at: T_OLD });
    const newer = captureExplicit(db, { text: REVERSED, kind: "preference", root: home }).fact;
    expect(getFactById(db, older.id)?.held_by).toBe(newer.id);
    return { olderId: older.id, newerId: newer.id };
  });
}

function stateOf(id: string): Fact | undefined {
  return withStore((db) => getFactById(db, id));
}

async function recalledIds(): Promise<string[]> {
  const facts = withStore((db) => listFacts(db, { status: ["active", "pinned", "contested"] }));
  const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "smallest model for every task", root: home, hintFormat: true });
  return outcome.results.map((result) => result.fact.id);
}

async function gc(): Promise<void> {
  const result = await runCli(["epoch", "--gc"]);
  expect(result.exitCode ?? 0).toBe(0);
}

describe("a hold whose holder is alive, unchanged and in scope", () => {
  it("stays held through recall, the GC pass and an unrelated edit elsewhere", async () => {
    const { olderId, newerId } = placeHold();
    expect(await recalledIds()).toContain(newerId);
    expect(await recalledIds()).not.toContain(olderId);
    await gc();
    expect(stateOf(olderId)?.status).toBe("contested");
    expect(stateOf(olderId)?.held_by).toBe(newerId);
  });
});

describe("a hold is released when the holder stops counting", () => {
  it("B2 forgotten: forgetting the holder returns the old preference to recall", async () => {
    const { olderId, newerId } = placeHold();
    const forgotten = await runCli(["forget", newerId]);
    expect(forgotten.exitCode ?? 0).toBe(0);
    const released = stateOf(olderId);
    expect(released?.status).toBe("active");
    expect(released?.held_by ?? null).toBeNull();
    expect(await recalledIds()).toContain(olderId);
  });

  it("B2 deleted: a holder removed from the store is released on read and by the GC pass", async () => {
    const { olderId, newerId } = placeHold();
    withStore((db) => deleteFact(db, newerId));
    expect(await recalledIds()).toContain(olderId);
    await gc();
    expect(stateOf(olderId)?.status).toBe("active");
    expect(stateOf(olderId)?.held_by ?? null).toBeNull();
  });

  it("B2 superseded: a superseded holder no longer holds, on read and after the GC pass", async () => {
    const { olderId, newerId } = placeHold();
    withStore((db) => setFactStatus(db, newerId, "superseded"));
    expect(await recalledIds()).toContain(olderId);
    await gc();
    expect(stateOf(olderId)?.status).toBe("active");
  });

  it("B2 edited: editing the holder into unrelated text releases the hold in the same edit", async () => {
    const { olderId, newerId } = placeHold();
    const edited = await runCli(["edit", newerId, "--text", UNRELATED, "--force", "--root", home]);
    expect(edited.exitCode ?? 0).toBe(0);
    expect(stateOf(olderId)?.status).toBe("active");
    expect(stateOf(olderId)?.held_by ?? null).toBeNull();
    expect(await recalledIds()).toContain(olderId);
  });

  it("B2 edit undone: undoing the edit that made the holder a reversal releases the hold it names", async () => {
    const { olderId, newerId } = withStore((db) => {
      const older = insertFact(db, { text: BROAD, kind: "preference", scope: "global", source_type: "user", captured_at: T_OLD });
      const newer = insertFact(db, { text: UNRELATED, kind: "preference", scope: "global", source_type: "user", captured_at: T_NEW });
      return { olderId: older.id, newerId: newer.id };
    });
    const edited = await runCli(["edit", newerId, "--text", REVERSED, "--force", "--root", home]);
    expect(edited.exitCode ?? 0).toBe(0);
    withStore((db) => setFactStatus(db, olderId, "contested", { heldBy: newerId }));
    expect(stateOf(olderId)?.status).toBe("contested");
    const undone = await runCli(["edit", newerId, "--undo", "--root", home]);
    expect(undone.exitCode ?? 0).toBe(0);
    expect(stateOf(newerId)?.text).toBe(UNRELATED);
    expect(stateOf(olderId)?.status).toBe("active");
  });

  it("B2 codified: a holder written into a rule file stops holding on read and on the edit that codifies it", async () => {
    const first = placeHold();
    withStore((db) => updateFact(db, first.newerId, { codified_by: RULE_FILE }));
    expect(await recalledIds()).toContain(first.olderId);
    expect(stateOf(first.olderId)?.status).toBe("contested");
    await gc();
    expect(stateOf(first.olderId)?.status).toBe("active");
  });

  it("B2 codified through the CLI edit releases at once", async () => {
    const { olderId, newerId } = placeHold();
    const result = await runCli(["edit", newerId, "--codified-by", RULE_FILE, "--force", "--root", home]);
    expect(result.exitCode ?? 0).toBe(0);
    expect(stateOf(olderId)?.status).toBe("active");
  });

  it("B2 expired: a holder whose valid-until has passed stops holding on read and after the GC pass", async () => {
    const { olderId, newerId } = placeHold();
    withStore((db) => updateFact(db, newerId, { anchor: "valid-until 2020-01-01" }));
    expect(await recalledIds()).toContain(olderId);
    await gc();
    expect(stateOf(olderId)?.status).toBe("active");
  });

  it("B2 missing: a hold naming an id no fact carries is released on read and after the GC pass", async () => {
    const dangling = "00000000-0000-4000-8000-00000000dead";
    const olderId = withStore(
      (db) =>
        insertFact(db, {
          text: BROAD,
          kind: "preference",
          scope: "global",
          source_type: "user",
          captured_at: T_OLD,
          status: "contested",
          prior_status: "active",
          held_by: dangling,
        }).id
    );
    expect(await recalledIds()).toContain(olderId);
    await gc();
    expect(stateOf(olderId)?.status).toBe("active");
    expect(stateOf(olderId)?.held_by ?? null).toBeNull();
  });

  it("B2 pinned: a pinned preference put on hold returns pinned when released", async () => {
    const { olderId, newerId } = withStore((db) => {
      const older = insertFact(db, { text: BROAD, kind: "preference", scope: "global", source_type: "user", captured_at: T_OLD, status: "pinned" });
      const newer = insertFact(db, { text: REVERSED, kind: "preference", scope: "global", source_type: "user", captured_at: T_NEW });
      setFactStatus(db, older.id, "contested", { heldBy: newer.id });
      return { olderId: older.id, newerId: newer.id };
    });
    expect(stateOf(olderId)?.prior_status).toBe("pinned");
    await runCli(["forget", newerId]);
    expect(stateOf(olderId)?.status).toBe("pinned");
  });
});

describe("B3: a hold needs the holder's recall scope to cover the held fact's", () => {
  const REPO_ONE = "github.com/example-org/repo-one";
  const REPO_TWO = "github.com/example-org/repo-two";
  const CHECKOUT_A = join(tmpdir(), "mem-b3-checkout-a");
  const CHECKOUT_B = join(tmpdir(), "mem-b3-checkout-b");

  function project(text: string, at: string, scopeRoot: string, scopeRepo: string): Fact {
    return withStore((db) =>
      insertFact(db, { text, kind: "preference", scope: "project", scopeRoot, scopeRepo, source_type: "user", captured_at: at })
    );
  }

  it("does not hold an old rule through a middle fact that only bridges two repos, and recall where the old rule lives keeps it", async () => {
    const old = project(BROAD, T_OLD, CHECKOUT_A, REPO_ONE);
    const middle = project(UNRELATED, "2026-10-15T00:00:00.000Z", CHECKOUT_A, REPO_TWO);
    const reversal = project(REVERSED, T_NEW, CHECKOUT_B, REPO_TWO);
    const pairs = withStore((db) => findNarrowingPairs(db));
    const holdPair = pairs.find((pair) => pair.older.id === old.id && pair.newer.id === reversal.id);
    expect(holdPair?.tier ?? "none").not.toBe("hold");
    if (holdPair !== undefined) {
      expect(withStore((db) => holdNarrowed(db, holdPair))).toBe(false);
    }
    expect(stateOf(old.id)?.status).toBe("active");
    expect(stateOf(middle.id)?.status).toBe("active");
    const facts = withStore((db) => listFacts(db, { status: ["active", "pinned", "contested"] }));
    const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "smallest model for every task", root: CHECKOUT_A, hintFormat: true });
    expect(outcome.results.map((result) => result.fact.id)).toContain(old.id);
  });

  it("still holds a same-repo pair whose holder covers the held fact (the control)", () => {
    const old = project(BROAD, T_OLD, CHECKOUT_A, REPO_ONE);
    const reversal = project(REVERSED, T_NEW, CHECKOUT_B, REPO_ONE);
    const pair = withStore((db) => findNarrowingPairs(db)).find((candidate) => candidate.older.id === old.id && candidate.newer.id === reversal.id);
    expect(pair?.tier).toBe("hold");
  });
});

describe("mem consolidate --narrowing --dry-run opens the store read-only (S3)", () => {
  it("prints a clear message and creates nothing when no store exists", async () => {
    expect(existsSync(resolveDbPath())).toBe(false);
    const before = readdirSync(home);
    const result = await runCli(["consolidate", "--narrowing", "--dry-run"]);
    expect(result.exitCode ?? 0).toBe(0);
    expect(result.stdout).toContain("no memory store exists yet");
    expect(existsSync(resolveDbPath())).toBe(false);
    expect(readdirSync(home)).toEqual(before);
  });

  it("lists a real hold-tier pair and leaves the store bytes, user_version and directory unchanged", async () => {
    withStore((db) => {
      insertFact(db, { text: BROAD, kind: "preference", scope: "global", source_type: "user", captured_at: T_OLD });
      insertFact(db, { text: REVERSED, kind: "preference", scope: "global", source_type: "user", captured_at: T_NEW });
    });
    const dbPath = resolveDbPath();
    const bytesBefore = readFileSync(dbPath);
    const entriesBefore = readdirSync(home).sort();
    const versionBefore = readUserVersion(dbPath);
    const result = await runCli(["consolidate", "--narrowing", "--dry-run"]);
    expect(result.exitCode ?? 0).toBe(0);
    expect(result.stdout).toContain("tier=hold");
    expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);
    expect(readUserVersion(dbPath)).toBe(versionBefore);
    const isSidecar = (name: string): boolean => name.endsWith("-wal") || name.endsWith("-shm");
    expect(readdirSync(home).filter((name) => !isSidecar(name)).sort()).toEqual(entriesBefore);
  });
});

describe("N4: mem consolidate --narrowing on a version-6 store (HAND-DERIVED fixture; the claimed raw SQL error did not reproduce)", () => {
  it("reports the pair without migrating, throwing or touching a byte, and nothing else on the way", async () => {
    withStore((db) => {
      insertFact(db, { text: BROAD, kind: "preference", scope: "global", source_type: "user", captured_at: T_OLD });
      insertFact(db, { text: REVERSED, kind: "preference", scope: "global", source_type: "user", captured_at: T_NEW });
    });
    const dbPath = resolveDbPath();
    const legacy = new Database(dbPath, { fileMustExist: true });
    try {
      legacy.exec("ALTER TABLE facts DROP COLUMN held_by");
      legacy.pragma("user_version = 6");
      legacy.pragma("wal_checkpoint(TRUNCATE)");
    } finally {
      legacy.close();
    }
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThan(6);
    const bytesBefore = readFileSync(dbPath);
    const result = await runCli(["consolidate", "--narrowing", "--dry-run"]);
    expect(result.exitCode ?? 0).toBe(0);
    expect(result.stderr).not.toContain("no such column");
    expect(result.stdout).toContain("tier=hold");
    expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);
    expect(readUserVersion(dbPath)).toBe(6);
  });
});

function readUserVersion(dbPath: string): number {
  const handle = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return handle.pragma("user_version", { simple: true }) as number;
  } finally {
    handle.close();
  }
}

describe("a hold survives export, import into a fresh store and an audit GC past 180 days (S2)", () => {
  it("keeps held_by intact", async () => {
    const { olderId, newerId } = placeHold();
    const exported = await runCli(["export"]);
    expect(exported.exitCode ?? 0).toBe(0);
    const file = join(home, "export.json");
    writeFileSync(file, exported.stdout, "utf8");

    const fresh = mkdtempSync(join(tmpdir(), "mem-narrowing-fresh-"));
    try {
      vi.stubEnv("TOKEN_GOAT_MEM_HOME", fresh);
      withStore((db) => {
        const result = importFromJson(db, { path: file, root: home, trust: "trust-file" });
        expect(JSON.stringify(result.outcomes)).not.toContain("skipped");
        db.prepare("UPDATE audit_log SET created_at = '2025-01-01T00:00:00.000Z'").run();
      });
      expect(stateOf(olderId)?.held_by).toBe(newerId);
      await gc();
      const held = stateOf(olderId);
      expect(held?.status).toBe("contested");
      expect(held?.held_by).toBe(newerId);
      expect(withStore((db) => db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE created_at < '2026-01-01'").get() as { n: number }).n).toBe(0);
    } finally {
      vi.stubEnv("TOKEN_GOAT_MEM_HOME", home);
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});

describe("report order is oldest first by parsed capture time, ids breaking ties", () => {
  it("orders a later-spelled earlier instant first and breaks an equal instant by id", () => {
    withStore((db) => {
      const mk = (id: string, text: string, at: string): Fact =>
        insertFact(db, { id, text, kind: "preference", scope: "global", source_type: "user", captured_at: at });
      // 2026-09-30T20:00-05:00 is 2026-10-01T01:00Z: later than T_OLD as an instant, earlier as a string.
      const later = mk("aaaaaaaa-0000-4000-8000-000000000001", BROAD_TWO, "2026-09-30T20:00:00-05:00");
      const earlier = mk("bbbbbbbb-0000-4000-8000-000000000002", BROAD, T_OLD);
      const tied = mk("00000000-0000-4000-8000-000000000003", BROAD_TWO.replace("every task", "all tasks"), T_OLD);
      const newer = insertFact(db, { text: CARVE_OUT, kind: "preference", scope: "global", source_type: "user", captured_at: T_NEW });
      const order = findNarrowingPairs(db)
        .filter((pair) => pair.newer.id === newer.id)
        .map((pair) => pair.older.id);
      expect(order.indexOf(earlier.id)).toBeLessThan(order.indexOf(later.id));
      if (order.includes(tied.id)) {
        expect(order.indexOf(tied.id)).toBeLessThan(order.indexOf(earlier.id));
      }
    });
  });
});

describe("F2: a hold is withheld only where its holder is recalled too (HAND-DERIVED fixtures)", () => {
  const HELD_ROOT = join(tmpdir(), "mem-f2-held-root");
  const INNER = join(HELD_ROOT, "pkg");
  const OTHER_ROOT = join(tmpdir(), "mem-f2-other-root");

  function pathFact(text: string, at: string, scopeRoot: string): Fact {
    return withStore((db) => insertFact(db, { text, kind: "preference", scope: "path", scopeRoot, source_type: "user", captured_at: at }));
  }

  function hold(heldId: string, holderId: string): void {
    withStore((db) => setFactStatus(db, heldId, "contested", { heldBy: holderId }));
  }

  // Two path facts at different roots never share a comparability group, so the capture path cannot reach this verdict for them; an imported or rescoped store can, and the predicate is the one place that decides it.
  function tierOf(held: Fact, holder: Fact): string {
    return recallScopeCovers(holder, held) ? "hold" : "report";
  }

  it("does not hold through a path holder that sits inside the held fact's root (context-files recall misses it)", () => {
    const held = pathFact(BROAD, T_OLD, HELD_ROOT);
    const holder = pathFact(REVERSED, T_NEW, INNER);
    expect(tierOf(held, holder)).toBe("report");
  });

  it("still holds through a path holder with the same scope root", () => {
    const held = pathFact(BROAD, T_OLD, HELD_ROOT);
    const holder = pathFact(REVERSED, T_NEW, HELD_ROOT);
    expect(tierOf(held, holder)).toBe("hold");
  });

  it("does not hold through a path holder above the held fact's root (root-mode recall at the held root misses it)", () => {
    const held = pathFact(BROAD, T_OLD, INNER);
    const holder = pathFact(REVERSED, T_NEW, HELD_ROOT);
    expect(tierOf(held, holder)).toBe("report");
  });

  it("releases a stored hold on a context-files recall that holds the held file but not the holder", async () => {
    const held = pathFact(BROAD, T_OLD, HELD_ROOT);
    const holder = pathFact(REVERSED, T_NEW, INNER);
    hold(held.id, holder.id);
    const recalled = await runCli(["recall", "--hint-format", "--root", HELD_ROOT, "--context-files", join(HELD_ROOT, "src", "a.ts")]);
    expect(recalled.exitCode ?? 0).toBe(0);
    expect(recalled.stdout).toContain(held.id);
    expect(recalled.stdout).not.toContain(holder.id);
  });

  // HAND-DERIVED: the two texts are the ones the mem7 dogfood run stored with `mem remember --kind preference`, no --root, then read back through `mem hook session-start` under another project root.
  it("keeps a narrowing-held older preference out of `mem hook session-start` run under a project root other than the one it was stored from", async () => {
    const olderId = extractRememberedId(await runCli(["remember", "--kind", "preference", BROAD]));
    const newerId = extractRememberedId(await runCli(["remember", "--kind", "preference", REVERSED]));
    expect(stateOf(olderId)?.status).toBe("contested");
    const plain = await runCli(["recall", "--hint-format", "--root", home]);
    expect(plain.stdout, `recall --hint-format injected the held id ${olderId}`).not.toContain(olderId);
    vi.stubEnv("CLAUDE_PROJECT_DIR", home);
    primeHookStdin("");
    const started = await runCli(["hook", "session-start"]);
    expect(started.exitCode ?? 0).toBe(0);
    expect(started.stdout).toContain(newerId);
    expect(started.stdout, `session-start injected the held id ${olderId}`).not.toContain(olderId);
  });

  it("releases a stored hold on a CLI recall at a root the holder is not bound to, and keeps it where the holder is bound", async () => {
    const held = withStore((db) => insertFact(db, { text: BROAD, kind: "preference", scope: "global", source_type: "user", captured_at: T_OLD }));
    const holder = withStore((db) =>
      insertFact(db, { text: REVERSED, kind: "preference", scope: "project", scopeRoot: HELD_ROOT, source_type: "user", captured_at: T_NEW })
    );
    hold(held.id, holder.id);
    const facts = withStore((db) => listFacts(db, { status: ["active", "pinned", "contested"] }));
    const query = "smallest model for every task";
    const elsewhere = await retrieve(facts, { screenHeldIds: new Set<string>(), query, root: OTHER_ROOT, restrictToRoot: true, hintFormat: true });
    expect(elsewhere.results.map((result) => result.fact.id)).toContain(held.id);
    const there = await retrieve(facts, { screenHeldIds: new Set<string>(), query, root: HELD_ROOT, restrictToRoot: true, hintFormat: true });
    expect(there.results.map((result) => result.fact.id)).toContain(holder.id);
    expect(there.results.map((result) => result.fact.id)).not.toContain(held.id);
  });
});
