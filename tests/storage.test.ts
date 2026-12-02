import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import {
  clearAnchorCacheStore,
  createAnchorCacheStore,
  createBufferedAnchorCacheStore,
  ensureStorageSchema,
  openStorage,
  normalizeSubject,
  factsByTextHash,
  insertFact,
  approveFact,
  reaffirmFact,
  getFactById,
  listFacts,
  countFacts,
  updateFact,
  setFactStatus,
  deleteFact,
  insertSource,
  listSourcesForFact,
  deleteSource,
  deleteSourcesForFact,
  deleteSourcesOlderThan,
  upsertFactLink,
  listFactLinks,
  findReaffirmableFact,
  getEpoch,
  getUsefulnessCounts,
  insertRecallLog,
  listFactsNeedingEmbedding,
  markRecallUsed,
  persistAnchorVerdicts,
  prefetchAnchorCache,
  replaceFactTerms,
  resolveFactIdOrPrefix,
} from "../src/storage.js";
import {
  findSupersedingFactId,
  insertAuditLog,
  lastStateChangingAuditRow,
  listAuditLog,
  listAuditLogForFact,
  openDb,
  SUPERSEDED_BY_FACT_PREFIX,
} from "../src/db.js";
import { hashFactText } from "../src/factText.js";
import { addColumn } from "../src/migrations.js";
import type { NewFact } from "../src/types.js";
import { openTemplateStore } from "./support/templateStore.js";

let root: string;
let db: Database.Database;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mem-storage-test-"));
  db = openTemplateStore(join(root, "mem.db"));
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function baseFact(overrides: Partial<NewFact> = {}): NewFact {
  return {
    text: "uses pnpm not npm",
    kind: "preference",
    scope: "global",
    source_type: "user",
    ...overrides,
  };
}

describe("openStorage / ensureStorageSchema", () => {
  it("creates sources and meta tables with epoch seeded to 0", () => {
    expect(getEpoch(db)).toBe(0);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];
    const names = tables.map((t) => t.name);
    expect(names).toContain("sources");
    expect(names).toContain("meta");
    expect(names).toContain("facts");
  });

  it("is idempotent across repeated calls on the same connection", () => {
    ensureStorageSchema(db);
    ensureStorageSchema(db);
    expect(getEpoch(db)).toBe(0);
  });

  it("enables foreign key enforcement so sources cascade-deletes on fact delete", () => {
    const fkPragma = db.pragma("foreign_keys") as { foreign_keys: number }[];
    expect(fkPragma[0]?.foreign_keys).toBe(1);

    const fact = insertFact(db, baseFact());
    insertSource(db, { factId: fact.id, excerpt: "some raw excerpt" });
    expect(listSourcesForFact(db, fact.id)).toHaveLength(1);

    deleteFact(db, fact.id);
    expect(listSourcesForFact(db, fact.id)).toHaveLength(0);
  });
});

describe("facts.epoch migration (ensureStorageSchema, pre-migration database)", () => {
  it("backfills epoch=0 on pre-existing rows without touching their other columns, and is a no-op re-applied", () => {
    // Simulate a database written by a pre-migration build: open via db.ts's bare openDb() (which now runs every migration itself, `epoch` included, since db.ts owns the whole-database `PRAGMA user_version` counter) and then undo exactly what this test needs absent -- drop the `epoch` column and reset `user_version` to `0`, the same technique tests/unit/schema-migration.test.ts uses to manufacture "a database that predates this column" without hand-writing a stale schema. Insert directly with raw SQL that matches that old shape exactly, bypassing storage.ts's insertFact entirely (insertFact now requires the epoch column and would fail against this schema, which is the point). Uses its own file, separate from the `db`/`root` opened in `beforeEach`.
    const preMigrationPath = join(root, "pre-migration.db");
    const preMigrationDb = openDb(preMigrationPath);
    preMigrationDb.exec("ALTER TABLE facts DROP COLUMN epoch");
    preMigrationDb.pragma("user_version = 0");
    const columnsBefore = preMigrationDb
      .prepare("PRAGMA table_info(facts)")
      .all() as { name: string }[];
    expect(columnsBefore.map((c) => c.name)).not.toContain("epoch");

    preMigrationDb
      .prepare(
        `INSERT INTO facts (id, text, kind, subject, value, scope, scope_root, source_type, source_ref, captured_at, anchor, status, confidence)
         VALUES (@id, @text, @kind, @subject, @value, @scope, @scopeRoot, @source_type, @source_ref, @captured_at, @anchor, @status, @confidence)`
      )
      .run({
        id: "pre-migration-fact",
        text: "uses npm not pnpm",
        kind: "preference",
        subject: "package-manager",
        value: "npm",
        scope: "global",
        scopeRoot: null,
        source_type: "user",
        source_ref: null,
        captured_at: "2025-01-01T00:00:00.000Z",
        anchor: null,
        status: "active",
        confidence: 1,
      });
    preMigrationDb.close();

    // Re-open through storage.ts's real entry point -- this is what runs the migration in production (cli.ts's withDb -> openStorage -> ensureStorageSchema).
    const migrated = openStorage(preMigrationPath);
    try {
      const columnsAfter = migrated.prepare("PRAGMA table_info(facts)").all() as { name: string }[];
      expect(columnsAfter.map((c) => c.name)).toContain("epoch");

      const preExisting = getFactById(migrated, "pre-migration-fact");
      expect(preExisting).toBeDefined();
      expect(preExisting?.text).toBe("uses npm not pnpm");
      expect(preExisting?.subject).toBe("package-manager");
      expect(preExisting?.status).toBe("active");
      expect(preExisting?.captured_at).toBe("2025-01-01T00:00:00.000Z");
      expect(preExisting?.epoch).toBe(0); // pre-migration sentinel, never a real write's epoch

      // Idempotent: re-running the migration against an already-migrated database is a no-op, not a "duplicate column" crash, and does not disturb the backfilled row.
      expect(() => ensureStorageSchema(migrated)).not.toThrow();
      expect(getFactById(migrated, "pre-migration-fact")?.epoch).toBe(0);

      // A real write against the migrated database stamps a genuine (non-zero) epoch, always strictly greater than the pre-migration sentinel -- so `--since-epoch 0` can distinguish "written before the epoch column existed" from "written since".
      const fresh = insertFact(migrated, baseFact({ text: "fresh fact after migration" }));
      expect(fresh.epoch).toBeGreaterThan(0);
      expect(listFacts(migrated, { epochAfter: 0 }).map((f) => f.id)).toEqual([fresh.id]);
    } finally {
      migrated.close();
    }
  });
});

describe("addColumn (migrations.ts)", () => {
  it("no-ops on repeated application instead of failing on a duplicate column", () => {
    addColumn(db, "sources", "note", "TEXT");
    expect(() => addColumn(db, "sources", "note", "TEXT")).not.toThrow();
  });

  it("propagates a genuine ALTER failure", () => {
    expect(() => addColumn(db, "not_a_real_table", "x", "TEXT")).toThrow();
  });
});

describe("normalizeSubject", () => {
  it("trims and lowercases", () => {
    expect(normalizeSubject("  Package-Manager  ")).toBe("package-manager");
    expect(normalizeSubject("package-manager")).toBe("package-manager");
  });
});

describe("insertFact / getFactById", () => {
  it("inserts a fact with defaults applied and bumps the epoch", () => {
    const fact = insertFact(db, baseFact());
    expect(fact.id).toBeTruthy();
    expect(fact.status).toBe("active");
    expect(fact.confidence).toBe(1.0);
    expect(fact.embedding).toBeNull();
    expect(fact.subject).toBeNull();
    expect(fact.value).toBeNull();
    expect(getEpoch(db)).toBe(1);

    const reread = getFactById(db, fact.id);
    expect(reread).toEqual(fact);
  });

  it("normalizes subject on insert", () => {
    const fact = insertFact(db, baseFact({ subject: "  Package Manager  ", value: "pnpm" }));
    expect(fact.subject).toBe("package manager");
    expect(fact.value).toBe("pnpm");
  });

  it("round-trips an embedding through pack/unpack without precision loss beyond float32", () => {
    const vec = new Float32Array([0.5, -1.25, 3.75, 0]);
    const fact = insertFact(db, baseFact({ embedding: vec }));
    expect(fact.embedding).not.toBeNull();
    expect(Array.from(fact.embedding as Float32Array)).toEqual(Array.from(vec));

    const reread = getFactById(db, fact.id);
    expect(Array.from(reread?.embedding as Float32Array)).toEqual(Array.from(vec));
  });

  it("returns undefined for a nonexistent id", () => {
    expect(getFactById(db, "does-not-exist")).toBeUndefined();
  });
});

describe("factsByTextHash", () => {
  it("finds a fresh insert by its hash", () => {
    const fact = insertFact(db, baseFact({ text: "uses pnpm not npm" }));
    expect(factsByTextHash(db, "uses pnpm not npm").map((f) => f.id)).toEqual([fact.id]);
  });

  it("finds a pre-existing row backfilled by the v4 migration -- the regression test for the silent-miss trap", () => {
    // Simulates a row written before facts.text_hash existed: inserted with the column NULL, exactly what the v4 backfill (migrations.test.ts) exists to fix. A hash-keyed lookup against an un-backfilled row silently misses it and reports "no duplicate" with total confidence -- this pins that `factsByTextHash` only works once the row is actually backfilled.
    db.prepare(
      `INSERT INTO facts (id, text, kind, scope, source_type, captured_at, status, confidence)
       VALUES ('pre-hash-fact', 'uses pnpm not npm', 'preference', 'global', 'user', '2025-01-01T00:00:00.000Z', 'active', 1)`
    ).run();

    expect(factsByTextHash(db, "uses pnpm not npm")).toEqual([]);

    // Backfill it the same way migrations.ts's v4 step does, then confirm the lookup finds it.
    db.prepare("UPDATE facts SET text_hash = ? WHERE id = ?").run(hashFactText("uses pnpm not npm"), "pre-hash-fact");

    expect(factsByTextHash(db, "uses pnpm not npm").map((f) => f.id)).toEqual(["pre-hash-fact"]);
  });

  it("collides whitespace/case/trailing-period variants into the same bucket as the full scan would", () => {
    const fact = insertFact(db, baseFact({ text: "Uses PNPM  not npm." }));
    expect(factsByTextHash(db, "uses pnpm not npm").map((f) => f.id)).toEqual([fact.id]);
    expect(factsByTextHash(db, "  USES pnpm not npm  ").map((f) => f.id)).toEqual([fact.id]);
  });

  it("a text update refreshes the hash so the old text no longer resolves and the new text does", () => {
    const fact = insertFact(db, baseFact({ text: "uses npm" }));
    updateFact(db, fact.id, { text: "uses pnpm" });
    expect(factsByTextHash(db, "uses npm")).toEqual([]);
    expect(factsByTextHash(db, "uses pnpm").map((f) => f.id)).toEqual([fact.id]);
  });

  it("does not merge two distinct texts even if they shared a hash (equality, not just the hash, decides)", () => {
    // Not a real collision (sha256 is not going to collide in a test) -- this instead pins that the lookup filters by normalizeFactText equality on the hash-narrowed candidate set, rather than trusting the index match alone, by planting a row whose stored hash matches a text it does not actually normalize to.
    db.prepare(
      `INSERT INTO facts (id, text, kind, scope, source_type, captured_at, status, confidence, text_hash)
       VALUES ('fake-collision', 'an unrelated statement', 'preference', 'global', 'user', '2025-01-01T00:00:00.000Z', 'active', 1, ?)`
    ).run(hashFactText("uses pnpm not npm"));

    expect(factsByTextHash(db, "uses pnpm not npm")).toEqual([]);
  });
});

describe("listFacts / countFacts", () => {
  it("filters by kind, subject, scope, status, and captured_at bounds (AND-ed)", () => {
    insertFact(db, baseFact({ text: "a", kind: "preference", subject: "x", value: "1", captured_at: "2026-01-01T00:00:00.000Z" }));
    insertFact(db, baseFact({ text: "b", kind: "fact", subject: "x", value: "2", captured_at: "2026-02-01T00:00:00.000Z" }));
    insertFact(db, baseFact({ text: "c", kind: "preference", scope: "project", captured_at: "2026-03-01T00:00:00.000Z" }));

    expect(listFacts(db, { kind: "preference" })).toHaveLength(2);
    expect(listFacts(db, { subject: "X" })).toHaveLength(2); // subject filter is normalized too
    expect(listFacts(db, { scope: "project" })).toHaveLength(1);
    expect(listFacts(db, { capturedAfter: "2026-01-15T00:00:00.000Z", capturedBefore: "2026-02-15T00:00:00.000Z" })).toHaveLength(1);
  });

  it("orders results newest captured_at first", () => {
    const older = insertFact(db, baseFact({ text: "older", captured_at: "2026-01-01T00:00:00.000Z" }));
    const newer = insertFact(db, baseFact({ text: "newer", captured_at: "2026-06-01T00:00:00.000Z" }));
    const rows = listFacts(db);
    expect(rows.map((f) => f.id)).toEqual([newer.id, older.id]);
  });

  it("respects limit", () => {
    insertFact(db, baseFact({ text: "a" }));
    insertFact(db, baseFact({ text: "b" }));
    insertFact(db, baseFact({ text: "c" }));
    expect(listFacts(db, { limit: 2 })).toHaveLength(2);
  });

  it("short-circuits to empty/zero for an empty status array instead of running status IN ()", () => {
    insertFact(db, baseFact());
    expect(listFacts(db, { status: [] })).toEqual([]);
    expect(countFacts(db, { status: [] })).toBe(0);
  });

  it("accepts a single status or an array of statuses", () => {
    const active = insertFact(db, baseFact({ text: "active one" }));
    const pending = insertFact(db, baseFact({ text: "pending one", status: "pending" }));
    expect(listFacts(db, { status: "active" }).map((f) => f.id)).toEqual([active.id]);
    const both = listFacts(db, { status: ["active", "pending"] }).map((f) => f.id).sort();
    expect(both).toEqual([active.id, pending.id].sort());
  });

  it("countFacts matches listFacts length for the same filter, ignoring limit", () => {
    insertFact(db, baseFact({ text: "a" }));
    insertFact(db, baseFact({ text: "b" }));
    expect(countFacts(db, { limit: 1 })).toBe(2);
    expect(listFacts(db, { limit: 1 })).toHaveLength(1);
  });

  it("epochAfter filters to facts written strictly after a given epoch (mem review --since-epoch)", () => {
    const first = insertFact(db, baseFact({ text: "first" })); // epoch 1
    const epochAfterFirst = first.epoch ?? 0;
    const second = insertFact(db, baseFact({ text: "second" })); // epoch 2
    expect(listFacts(db, { epochAfter: epochAfterFirst }).map((f) => f.id)).toEqual([second.id]);
    expect(countFacts(db, { epochAfter: epochAfterFirst })).toBe(1);
    expect(listFacts(db, { epochAfter: second.epoch ?? 0 })).toEqual([]);
  });
});

describe("listFactsNeedingEmbedding", () => {
  it("filters out superseded facts from both default and --all queries", () => {
    const active = insertFact(db, baseFact({ text: "active fact" }));
    const superseded = insertFact(db, baseFact({ text: "superseded fact" }));

    // Mark the second one as superseded
    setFactStatus(db, superseded.id, "superseded");

    // Default query (embedding IS NULL): should only return active
    const defaultResults = listFactsNeedingEmbedding(db);
    expect(defaultResults.map((f) => f.id)).toEqual([active.id]);

    // --all query: should also only return active, not superseded
    const allResults = listFactsNeedingEmbedding(db, { all: true });
    expect(allResults.map((f) => f.id)).toEqual([active.id]);
  });
});

describe("updateFact", () => {
  it("applies only the provided fields and bumps the epoch", () => {
    const fact = insertFact(db, baseFact());
    const epochBefore = getEpoch(db);
    const updated = updateFact(db, fact.id, { text: "uses yarn now" });
    expect(updated?.text).toBe("uses yarn now");
    expect(updated?.kind).toBe(fact.kind);
    expect(getEpoch(db)).toBe(epochBefore + 1);
  });

  it("normalizes subject when updated, and clears a nullable field when explicitly set to null", () => {
    const fact = insertFact(db, baseFact({ subject: "package manager", value: "pnpm" }));
    const updated = updateFact(db, fact.id, { subject: "  New Subject  " });
    expect(updated?.subject).toBe("new subject");

    const cleared = updateFact(db, fact.id, { value: null });
    expect(cleared?.value).toBeNull();
  });

  it("is a no-op read (no epoch bump) when patch has no recognized fields", () => {
    const fact = insertFact(db, baseFact());
    const epochBefore = getEpoch(db);
    const result = updateFact(db, fact.id, {});
    expect(result).toEqual(fact);
    expect(getEpoch(db)).toBe(epochBefore);
  });

  it("returns undefined and does not bump epoch for a nonexistent id", () => {
    const epochBefore = getEpoch(db);
    expect(updateFact(db, "does-not-exist", { text: "x" })).toBeUndefined();
    expect(getEpoch(db)).toBe(epochBefore);
  });
});

describe("setFactStatus", () => {
  it("sets status and bumps the epoch", () => {
    const fact = insertFact(db, baseFact());
    const epochBefore = getEpoch(db);
    const updated = setFactStatus(db, fact.id, "superseded");
    expect(updated?.status).toBe("superseded");
    expect(getEpoch(db)).toBe(epochBefore + 1);
  });

  it("supports transitioning a fact to contested (contradiction-resolution outcome)", () => {
    const fact = insertFact(db, baseFact({ subject: "package-manager", value: "pnpm" }));
    const updated = setFactStatus(db, fact.id, "contested");
    expect(updated?.status).toBe("contested");
  });

  it("returns undefined and does not bump epoch for a nonexistent id", () => {
    const epochBefore = getEpoch(db);
    expect(setFactStatus(db, "does-not-exist", "pinned")).toBeUndefined();
    expect(getEpoch(db)).toBe(epochBefore);
  });
});

describe("deleteFact", () => {
  it("hard-deletes the fact, returns true, and bumps the epoch", () => {
    const fact = insertFact(db, baseFact());
    const epochBefore = getEpoch(db);
    expect(deleteFact(db, fact.id)).toBe(true);
    expect(getFactById(db, fact.id)).toBeUndefined();
    expect(getEpoch(db)).toBe(epochBefore + 1);
  });

  it("returns false and does not bump the epoch when the id does not exist", () => {
    const epochBefore = getEpoch(db);
    expect(deleteFact(db, "does-not-exist")).toBe(false);
    expect(getEpoch(db)).toBe(epochBefore);
  });
});

describe("sources CRUD", () => {
  it("inserts, lists (newest first), and does not bump the write epoch", () => {
    const fact = insertFact(db, baseFact());
    const epochBefore = getEpoch(db);

    const older = insertSource(db, { factId: fact.id, excerpt: "first excerpt", storedAt: "2026-01-01T00:00:00.000Z" });
    const newer = insertSource(db, { factId: fact.id, excerpt: "second excerpt", storedAt: "2026-02-01T00:00:00.000Z" });

    expect(getEpoch(db)).toBe(epochBefore); // sources writes do not touch the epoch

    const sources = listSourcesForFact(db, fact.id);
    expect(sources.map((s) => s.id)).toEqual([newer.id, older.id]);
  });

  it("deleteSource removes one row and reports whether a row was deleted", () => {
    const fact = insertFact(db, baseFact());
    const source = insertSource(db, { factId: fact.id, excerpt: "excerpt" });
    expect(deleteSource(db, source.id)).toBe(true);
    expect(deleteSource(db, source.id)).toBe(false);
    expect(listSourcesForFact(db, fact.id)).toHaveLength(0);
  });

  it("deleteSourcesForFact removes every source row for a fact and returns the count", () => {
    const fact = insertFact(db, baseFact());
    insertSource(db, { factId: fact.id, excerpt: "one" });
    insertSource(db, { factId: fact.id, excerpt: "two" });
    expect(deleteSourcesForFact(db, fact.id)).toBe(2);
    expect(listSourcesForFact(db, fact.id)).toHaveLength(0);
  });

  it("deleteSourcesOlderThan deletes only rows stored before the cutoff", () => {
    const fact = insertFact(db, baseFact());
    insertSource(db, { factId: fact.id, excerpt: "old", storedAt: "2026-01-01T00:00:00.000Z" });
    insertSource(db, { factId: fact.id, excerpt: "new", storedAt: "2026-06-01T00:00:00.000Z" });
    const deleted = deleteSourcesOlderThan(db, "2026-03-01T00:00:00.000Z");
    expect(deleted).toBe(1);
    const remaining = listSourcesForFact(db, fact.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.excerpt).toBe("new");
  });
});

describe("fact_links CRUD", () => {
  it("canonicalizes the pair order regardless of which side is passed first, and does not bump the write epoch", () => {
    const a = insertFact(db, baseFact({ text: "fact a" }));
    const b = insertFact(db, baseFact({ text: "fact b" }));
    const [lower, higher] = a.id <= b.id ? [a, b] : [b, a];
    const epochBefore = getEpoch(db);

    const link = upsertFactLink(db, higher.id, lower.id, 0.3, "2026-01-01T00:00:00.000Z");
    expect(link.factIdA).toBe(lower.id);
    expect(link.factIdB).toBe(higher.id);
    expect(getEpoch(db)).toBe(epochBefore); // fact_links writes do not touch the epoch, same as sources

    const links = listFactLinks(db);
    expect(links).toHaveLength(1);
    expect(links[0]?.factIdA).toBe(lower.id);
    expect(links[0]?.factIdB).toBe(higher.id);
  });

  it("stores one row per pair no matter which order is offered, across repeated calls", () => {
    const a = insertFact(db, baseFact({ text: "fact a" }));
    const b = insertFact(db, baseFact({ text: "fact b" }));

    upsertFactLink(db, a.id, b.id, 0.2, "2026-01-01T00:00:00.000Z");
    upsertFactLink(db, b.id, a.id, 0.4, "2026-02-01T00:00:00.000Z"); // reversed order, refreshed similarity

    const links = listFactLinks(db);
    expect(links).toHaveLength(1);
    expect(links[0]?.similarity).toBe(0.4);
    expect(links[0]?.discoveredAt).toBe("2026-02-01T00:00:00.000Z");
  });

  it("rejects an out-of-order insert at the schema level", () => {
    const a = insertFact(db, baseFact({ text: "fact a" }));
    const b = insertFact(db, baseFact({ text: "fact b" }));
    const [lower, higher] = a.id <= b.id ? [a, b] : [b, a];
    expect(() =>
      db
        .prepare("INSERT INTO fact_links (fact_id_a, fact_id_b, similarity, discovered_at) VALUES (?, ?, ?, ?)")
        .run(higher.id, lower.id, 0.3, "2026-01-01T00:00:00.000Z")
    ).toThrow(/CHECK constraint failed/i);
  });

  it("cascades away with the fact it links, on both sides", () => {
    const a = insertFact(db, baseFact({ text: "fact a" }));
    const b = insertFact(db, baseFact({ text: "fact b" }));
    upsertFactLink(db, a.id, b.id, 0.3, "2026-01-01T00:00:00.000Z");
    deleteFact(db, a.id);
    expect(listFactLinks(db)).toHaveLength(0);
  });
});

describe("getEpoch", () => {
  it("increments by exactly 1 per fact-table write, across insert/update/setStatus/delete", () => {
    expect(getEpoch(db)).toBe(0);
    const fact = insertFact(db, baseFact());
    expect(getEpoch(db)).toBe(1);
    updateFact(db, fact.id, { text: "changed" });
    expect(getEpoch(db)).toBe(2);
    setFactStatus(db, fact.id, "pinned");
    expect(getEpoch(db)).toBe(3);
    deleteFact(db, fact.id);
    expect(getEpoch(db)).toBe(4);
  });
});

describe("resolveFactIdOrPrefix", () => {
  it("resolves an exact full id via the fast path, without a prefix scan", () => {
    const fact = insertFact(db, baseFact());
    const resolution = resolveFactIdOrPrefix(db, fact.id);
    expect(resolution.kind).toBe("found");
    expect(resolution.kind === "found" && resolution.fact.id).toBe(fact.id);
  });

  it("resolves a unique short prefix (at least MIN_ID_PREFIX_LEN characters)", () => {
    const fact = insertFact(db, { ...baseFact(), id: "abcd1234-0000-0000-0000-000000000001" });
    const resolution = resolveFactIdOrPrefix(db, "abcd1234");
    expect(resolution.kind).toBe("found");
    expect(resolution.kind === "found" && resolution.fact.id).toBe(fact.id);
  });

  it("treats a prefix shorter than MIN_ID_PREFIX_LEN as not-found, without scanning", () => {
    insertFact(db, { ...baseFact(), id: "abcd1234-0000-0000-0000-000000000001" });
    const resolution = resolveFactIdOrPrefix(db, "abc");
    expect(resolution.kind).toBe("not-found");
  });

  it("reports ambiguous when a prefix matches 2+ facts, listing every match", () => {
    const a = insertFact(db, { ...baseFact(), id: "abcd1111-0000-0000-0000-000000000001" });
    const b = insertFact(db, { ...baseFact(), id: "abcd2222-0000-0000-0000-000000000002" });
    const resolution = resolveFactIdOrPrefix(db, "abcd");
    expect(resolution.kind).toBe("ambiguous");
    if (resolution.kind === "ambiguous") {
      expect(resolution.matches.map((fact) => fact.id).sort()).toEqual([a.id, b.id].sort());
    }
  });

  it("treats a prefix containing non-hex/dash characters as not-found, without scanning", () => {
    insertFact(db, baseFact());
    const resolution = resolveFactIdOrPrefix(db, "not an id!");
    expect(resolution.kind).toBe("not-found");
  });

  it("does not let a prefix's SQL wildcard characters match unintended rows", () => {
    insertFact(db, { ...baseFact(), id: "abcd1234-0000-0000-0000-000000000001" });
    const resolution = resolveFactIdOrPrefix(db, "abcd%");
    expect(resolution.kind).toBe("not-found");
  });
});

// ─────────────────────────────────────────────────────────────────────────── status_changed_at / prior_status ───────────────────────────────────────────────────────────────────────────

describe("status bookkeeping (status_changed_at / prior_status)", () => {
  function seed(overrides: Partial<NewFact> = {}): string {
    return insertFact(db, { text: "a fact", kind: "fact", scope: "global", source_type: "user", ...overrides }).id;
  }

  it("stamps status_changed_at at insert time and leaves prior_status null", () => {
    const id = seed({ captured_at: "2020-01-01T00:00:00.000Z" });
    const fact = getFactById(db, id);
    expect(fact?.status_changed_at).toBe("2020-01-01T00:00:00.000Z");
    expect(fact?.prior_status).toBeNull();
  });

  it("advances status_changed_at and records the outgoing status on a real transition", () => {
    const id = seed({ captured_at: "2020-01-01T00:00:00.000Z" });
    setFactStatus(db, id, "pinned");

    const fact = getFactById(db, id);
    expect(fact?.status).toBe("pinned");
    expect(fact?.prior_status).toBe("active");
    expect(fact?.status_changed_at).not.toBe("2020-01-01T00:00:00.000Z");
    expect(Date.parse(fact?.status_changed_at ?? "")).toBeGreaterThan(Date.parse("2020-01-01T00:00:00.000Z"));
  });

  it("preserves prior_status when a status is re-written to the value it already holds", () => {
    const id = seed();
    setFactStatus(db, id, "pinned");
    setFactStatus(db, id, "pinned");

    // Re-pinning is how a user clears the re-confirmation nudge. Overwriting prior_status here would erase the fact that it used to be `active`, which is the value a later contradiction reinstatement needs to avoid inventing a pin the user never made.
    expect(getFactById(db, id)?.prior_status).toBe("active");
  });

  it("still moves the clock on a same-value re-write, since that is the re-confirmation act", () => {
    const id = seed();
    setFactStatus(db, id, "pinned");
    const first = getFactById(db, id)?.status_changed_at ?? "";
    db.prepare("UPDATE facts SET status_changed_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", id);
    setFactStatus(db, id, "pinned");

    const second = getFactById(db, id)?.status_changed_at ?? "";
    expect(Date.parse(second)).toBeGreaterThan(Date.parse("2020-01-01T00:00:00.000Z"));
    expect(second).not.toBe("");
    expect(first).not.toBe("");
  });

  it("applies the same bookkeeping when the status is changed through updateFact", () => {
    const id = seed({ captured_at: "2020-01-01T00:00:00.000Z" });
    updateFact(db, id, { status: "contested" });

    const fact = getFactById(db, id);
    expect(fact?.status).toBe("contested");
    expect(fact?.prior_status).toBe("active");
    expect(fact?.status_changed_at).not.toBe("2020-01-01T00:00:00.000Z");
  });

  it("leaves the status clock alone when updateFact touches only non-status fields", () => {
    const id = seed({ captured_at: "2020-01-01T00:00:00.000Z" });
    updateFact(db, id, { text: "an edited fact" });

    const fact = getFactById(db, id);
    expect(fact?.text).toBe("an edited fact");
    expect(fact?.status_changed_at).toBe("2020-01-01T00:00:00.000Z");
    expect(fact?.prior_status).toBeNull();
  });

  it("reads back null for a row written before the columns existed, so callers fall back to captured_at", () => {
    const id = seed();
    db.prepare("UPDATE facts SET status_changed_at = NULL, prior_status = NULL WHERE id = ?").run(id);

    const fact = getFactById(db, id);
    expect(fact?.status_changed_at).toBeNull();
    expect(fact?.prior_status).toBeNull();
  });
});

describe("regression: updateFact trims the same fields insertFact trims", () => {
  it("strips surrounding whitespace from an edited text and value", () => {
    const fact = insertFact(db, baseFact({ subject: "package manager", value: "pnpm" }));
    const updated = updateFact(db, fact.id, { text: "   uses yarn now   ", value: "  yarn  " });

    // `insertFact` normalizes on the way in and `updateFact` did not, so the same content arrived trimmed or untrimmed depending on which door it came through. That is not cosmetic: `value` is half the contradiction key, so " yarn " and "yarn" are two different values to the detector, and an edit that should have superseded a rival silently failed to match it.
    expect(updated?.text).toBe("uses yarn now");
    expect(updated?.value).toBe("yarn");
  });
});

describe("recall_log.used_at migration (ensureStorageSchema, pre-column database)", () => {
  it("adds used_at to a recall_log written before the column existed, without disturbing its rows", () => {
    // Simulate a database written by a build that had `recall_log` but not `used_at`. `openDb` now creates `recall_log` complete (it runs every baseline migration step itself), so build the old shape by dropping that table and recreating it without `used_at`, then resetting `user_version` to `0` -- the same technique tests/unit/schema-migration.test.ts uses to manufacture "a database that predates this column". `CREATE TABLE IF NOT EXISTS` is a no-op against a table that already exists, so the ALTER inside `runMigrations`' baseline step is the only thing that can migrate this database -- which is exactly what this pins.
    const preColumnPath = join(root, "pre-used-at.db");
    const preColumnDb = openDb(preColumnPath);
    preColumnDb.exec("DROP TABLE recall_log");
    preColumnDb.exec(
      `CREATE TABLE recall_log (
         fact_id TEXT NOT NULL REFERENCES facts(id) ON DELETE CASCADE,
         session_id TEXT NOT NULL,
         surfaced_at TEXT NOT NULL
       )`
    );
    preColumnDb.pragma("user_version = 0");
    preColumnDb
      .prepare(
        `INSERT INTO facts (id, text, kind, subject, value, scope, scope_root, source_type, source_ref, captured_at, anchor, status, confidence)
         VALUES ('old-fact', 'uses npm not pnpm', 'preference', NULL, NULL, 'global', NULL, 'user', NULL, '2025-01-01T00:00:00.000Z', NULL, 'active', 1)`
      )
      .run();
    preColumnDb.prepare("INSERT INTO recall_log (fact_id, session_id, surfaced_at) VALUES (?, ?, ?)").run("old-fact", "old-session", "2025-01-02T00:00:00.000Z");
    expect((preColumnDb.prepare("PRAGMA table_info(recall_log)").all() as { name: string }[]).map((c) => c.name)).not.toContain("used_at");
    preColumnDb.close();

    const migrated = openStorage(preColumnPath);
    try {
      const columns = (migrated.prepare("PRAGMA table_info(recall_log)").all() as { name: string }[]).map((c) => c.name);
      expect(columns).toContain("used_at");

      // The pre-existing row survives intact, with NULL -- "nobody ever said", not a backfilled claim that an unreviewed recall was useful.
      const row = migrated
        .prepare<[], { fact_id: string; surfaced_at: string; used_at: string | null }>("SELECT fact_id, surfaced_at, used_at FROM recall_log")
        .get();
      expect(row?.fact_id).toBe("old-fact");
      expect(row?.surfaced_at).toBe("2025-01-02T00:00:00.000Z");
      expect(row?.used_at).toBeNull();
      expect(getUsefulnessCounts(migrated).get("old-fact")).toEqual({ surfaced: 1, used: 0 });

      // Re-running the migration is a no-op, not a "duplicate column" crash.
      expect(() => ensureStorageSchema(migrated)).not.toThrow();
      expect(markRecallUsed(migrated, ["old-fact"], "old-session", "2025-01-03T00:00:00.000Z")).toBe(1);
    } finally {
      migrated.close();
    }
  });
});

describe("markRecallUsed / getUsefulnessCounts", () => {
  it("marks only the named session's rows and is idempotent, so a repeat cannot inflate the used count", () => {
    const fact = insertFact(db, baseFact());
    insertRecallLog(db, "session-1", [fact.id], "2026-01-01T00:00:00.000Z");
    insertRecallLog(db, "session-2", [fact.id], "2026-01-02T00:00:00.000Z");

    expect(markRecallUsed(db, [fact.id], "session-1", "2026-01-03T00:00:00.000Z")).toBe(1);
    expect(getUsefulnessCounts(db).get(fact.id)).toEqual({ surfaced: 2, used: 1 });

    // Second call updates nothing: `used_at IS NULL` guards it. Without that guard the used count would climb past the surfaced count and rank this fact above one genuinely used every time.
    expect(markRecallUsed(db, [fact.id], "session-1", "2026-01-04T00:00:00.000Z")).toBe(0);
    expect(getUsefulnessCounts(db).get(fact.id)).toEqual({ surfaced: 2, used: 1 });

    // And the first confirmation's timestamp is what is kept.
    const stamps = db
      .prepare<[], { session_id: string; used_at: string | null }>("SELECT session_id, used_at FROM recall_log ORDER BY session_id")
      .all();
    expect(stamps).toEqual([
      { session_id: "session-1", used_at: "2026-01-03T00:00:00.000Z" },
      { session_id: "session-2", used_at: null },
    ]);
  });

  it("returns 0 for a fact never surfaced in the given session, rather than inventing a row", () => {
    const fact = insertFact(db, baseFact());
    insertRecallLog(db, "session-1", [fact.id], "2026-01-01T00:00:00.000Z");

    expect(markRecallUsed(db, [fact.id], "some-other-session", "2026-01-03T00:00:00.000Z")).toBe(0);
    expect(getUsefulnessCounts(db).get(fact.id)).toEqual({ surfaced: 1, used: 0 });
  });

  it("groups per fact across sessions in one pass, and omits facts with no recall_log row entirely", () => {
    const used = insertFact(db, baseFact({ text: "the useful one" }));
    const surfacedOnly = insertFact(db, baseFact({ text: "surfaced but never confirmed" }));
    const neverSurfaced = insertFact(db, baseFact({ text: "never surfaced at all" }));

    insertRecallLog(db, "s1", [used.id, surfacedOnly.id], "2026-01-01T00:00:00.000Z");
    insertRecallLog(db, "s2", [used.id, surfacedOnly.id], "2026-01-02T00:00:00.000Z");
    insertRecallLog(db, "s3", [used.id], "2026-01-03T00:00:00.000Z");
    markRecallUsed(db, [used.id], "s1", "2026-01-04T00:00:00.000Z");
    markRecallUsed(db, [used.id], "s3", "2026-01-05T00:00:00.000Z");

    const counts = getUsefulnessCounts(db);
    expect(counts.get(used.id)).toEqual({ surfaced: 3, used: 2 });
    expect(counts.get(surfacedOnly.id)).toEqual({ surfaced: 2, used: 0 });
    // Absent, not `{ surfaced: 0, used: 0 }` -- "never shown to anyone" and "shown and never confirmed" are different claims, and only the second belongs in a usefulness ranking.
    expect(counts.has(neverSurfaced.id)).toBe(false);
  });

  it("no-ops on an empty id list rather than issuing a statement", () => {
    expect(markRecallUsed(db, [], "session-1", "2026-01-03T00:00:00.000Z")).toBe(0);
  });

  it("bumps the write epoch when it stamps a row, so a cache keyed on the epoch cannot serve pre-stamp recall order", () => {
    const fact = insertFact(db, baseFact());
    insertRecallLog(db, "session-1", [fact.id], "2026-01-01T00:00:00.000Z");
    const epochBefore = getEpoch(db);

    expect(markRecallUsed(db, [fact.id], "session-1", "2026-01-03T00:00:00.000Z")).toBe(1);
    expect(getEpoch(db)).toBeGreaterThan(epochBefore);

    // Non-firing guard: a call that stamps nothing must not move the epoch either -- the bump tracks an actual change, it is not an unconditional side effect of calling the function.
    const epochAfterFirst = getEpoch(db);
    const noOpCalls: readonly (readonly [readonly string[], string])[] = [
      [[fact.id], "session-1"], // already stamped
      [[fact.id], "unknown-session"], // no row for that session
      [[], "session-1"], // nothing asked for
    ];
    expect(noOpCalls.length).toBeGreaterThan(0);
    for (const [ids, sessionId] of noOpCalls) {
      expect(markRecallUsed(db, ids, sessionId, "2026-01-04T00:00:00.000Z")).toBe(0);
    }
    expect(getEpoch(db)).toBe(epochAfterFirst);
  });
});

describe("replaceFactTerms epoch accounting", () => {
  it("bumps the write epoch on a standalone term write, because terms decide which recalls reach the fact", () => {
    const fact = insertFact(db, baseFact());
    const epochBefore = getEpoch(db);

    replaceFactTerms(db, fact.id, { entities: ["pnpm"], topics: ["packaging"] });
    expect(getEpoch(db)).toBeGreaterThan(epochBefore);

    // Non-firing guard: the write itself still landed, so the epoch assertion above is about a real term replacement and not an empty transaction.
    const terms = db.prepare<[string], { term: string }>("SELECT term FROM fact_terms WHERE fact_id = ?").all(fact.id);
    expect(terms.length).toBeGreaterThan(0);
    for (const row of terms) {
      expect(typeof row.term).toBe("string");
    }
    expect(terms.map((row) => row.term).sort()).toEqual(["packaging", "pnpm"]);
  });

  it("does not double-bump when insertFact re-extracts terms inside its own transaction", () => {
    const epochBefore = getEpoch(db);
    insertFact(db, baseFact());
    expect(getEpoch(db)).toBe(epochBefore + 1);
  });
});

describe("createAnchorCacheStore", () => {
  it("returns undefined for a verdict never written", () => {
    const store = createAnchorCacheStore(db);
    expect(store.get("/repo", "file-exists a.txt")).toBeUndefined();
  });

  it("round-trips a written verdict and witness", () => {
    const store = createAnchorCacheStore(db);
    store.set("/repo", "file-exists a.txt", "affirmed", "f:123:4");
    expect(store.get("/repo", "file-exists a.txt")).toEqual({ verdict: "affirmed", witness: "f:123:4" });
  });

  it("keys on (root, anchor) -- a different root or anchor text misses", () => {
    const store = createAnchorCacheStore(db);
    store.set("/repo", "file-exists a.txt", "affirmed", "f:1:1");
    expect(store.get("/other-repo", "file-exists a.txt")).toBeUndefined();
    expect(store.get("/repo", "file-exists b.txt")).toBeUndefined();
  });

  it("a second set for the same (root, anchor) overwrites rather than erroring", () => {
    const store = createAnchorCacheStore(db);
    store.set("/repo", "file-exists a.txt", "affirmed", "f:1:1");
    store.set("/repo", "file-exists a.txt", "contradicted", "f:2:2");
    expect(store.get("/repo", "file-exists a.txt")).toEqual({ verdict: "contradicted", witness: "f:2:2" });
  });

  it("clearAnchorCacheStore removes every row, so cases sharing one db don't leak state", () => {
    const store = createAnchorCacheStore(db);
    store.set("/repo", "file-exists a.txt", "affirmed", "f:1:1");
    clearAnchorCacheStore(db);
    expect(store.get("/repo", "file-exists a.txt")).toBeUndefined();
  });
});

describe("prefetchAnchorCache / createBufferedAnchorCacheStore / persistAnchorVerdicts (disconnected-from-storage anchor cache)", () => {
  it("prefetchAnchorCache scopes to one root -- a different root's rows are not returned", () => {
    createAnchorCacheStore(db).set("/repo", "file-exists a.txt", "affirmed", "f:1:1");
    createAnchorCacheStore(db).set("/other-repo", "file-exists a.txt", "contradicted", "f:9:9");
    const snapshot = prefetchAnchorCache(db, "/repo");
    expect(createBufferedAnchorCacheStore(snapshot).get("/repo", "file-exists a.txt")).toEqual({
      verdict: "affirmed",
      witness: "f:1:1",
    });
    expect(createBufferedAnchorCacheStore(snapshot).get("/other-repo", "file-exists a.txt")).toBeUndefined();
  });

  it("prefetches every evaluation root, not just the query root -- the monorepo path-scope case", () => {
    // Regression guard. `anchorRootFor` evaluates a `path` fact against its own `captureRoot` whenever the query root is an ancestor of it, and leaves a `project` fact bound elsewhere on its `scopeRoot` on any recall that is not `restrictToRoot`. Prefetching on the query root alone meant those facts missed the cache on every single recall and wrote their verdict back under a key the next prefetch would never load -- invisibly, because the recomputed verdict is still correct. Only the wasted filesystem work gave it away, and nothing measured that.
    const store = createAnchorCacheStore(db);
    store.set("/repo/packages/api", "file-exists a.txt", "affirmed", "f:1:1");
    store.set("/elsewhere", "file-exists a.txt", "contradicted", "f:2:2");
    const snapshot = createBufferedAnchorCacheStore(
      prefetchAnchorCache(db, ["/repo", "/repo/packages/api", "/elsewhere"])
    );
    expect(snapshot.get("/repo/packages/api", "file-exists a.txt")).toEqual({ verdict: "affirmed", witness: "f:1:1" });
    expect(snapshot.get("/elsewhere", "file-exists a.txt")).toEqual({ verdict: "contradicted", witness: "f:2:2" });
    // Verdicts stay keyed per root: the ancestor must not inherit a descendant's answer.
    expect(snapshot.get("/repo", "file-exists a.txt")).toBeUndefined();
  });

  it("an empty root list reads nothing rather than every row in the table", () => {
    createAnchorCacheStore(db).set("/repo", "file-exists a.txt", "affirmed", "f:1:1");
    expect(prefetchAnchorCache(db, []).size).toBe(0);
  });

  it("createBufferedAnchorCacheStore.get reads the prefetched snapshot -- the round trip a real prefetch depends on", () => {
    createAnchorCacheStore(db).set("/repo", "file-exists a.txt", "affirmed", "f:1:1");
    const store = createBufferedAnchorCacheStore(prefetchAnchorCache(db, "/repo"));
    expect(store.get("/repo", "file-exists a.txt")).toEqual({ verdict: "affirmed", witness: "f:1:1" });
    expect(store.get("/repo", "file-exists b.txt")).toBeUndefined();
  });

  it("set() buffers in memory and never touches the db -- a fresh prefetch does not see it", () => {
    const store = createBufferedAnchorCacheStore(new Map());
    store.set("/repo", "file-exists a.txt", "affirmed", "f:1:1");
    expect(store.get("/repo", "file-exists a.txt")).toEqual({ verdict: "affirmed", witness: "f:1:1" });
    expect(store.buffer.size).toBe(1);
    expect(prefetchAnchorCache(db, "/repo").size).toBe(0);
  });

  it("get() prefers a buffered write over the prefetched snapshot for the same key", () => {
    createAnchorCacheStore(db).set("/repo", "file-exists a.txt", "affirmed", "f:1:1");
    const store = createBufferedAnchorCacheStore(prefetchAnchorCache(db, "/repo"));
    store.set("/repo", "file-exists a.txt", "contradicted", "f:2:2");
    expect(store.get("/repo", "file-exists a.txt")).toEqual({ verdict: "contradicted", witness: "f:2:2" });
  });

  it("persistAnchorVerdicts flushes the buffer to anchor_cache, readable by a fresh open (the cross-process win)", () => {
    const store = createBufferedAnchorCacheStore(new Map());
    store.set("/repo", "file-exists a.txt", "affirmed", "f:1:1");
    persistAnchorVerdicts(db, store.buffer);

    db.close();
    db = openStorage(join(root, "mem.db"));
    expect(createAnchorCacheStore(db).get("/repo", "file-exists a.txt")).toEqual({
      verdict: "affirmed",
      witness: "f:1:1",
    });
  });

  it("persistAnchorVerdicts batches every entry into one transaction, not one per verdict", () => {
    const store = createBufferedAnchorCacheStore(new Map());
    store.set("/repo", "a", "affirmed", "f:1:1");
    store.set("/repo", "b", "contradicted", "f:2:2");
    const transactionSpy = vi.spyOn(db, "transaction");
    persistAnchorVerdicts(db, store.buffer);
    expect(transactionSpy).toHaveBeenCalledTimes(1);
    expect(createAnchorCacheStore(db).get("/repo", "a")).toEqual({ verdict: "affirmed", witness: "f:1:1" });
    expect(createAnchorCacheStore(db).get("/repo", "b")).toEqual({ verdict: "contradicted", witness: "f:2:2" });
  });

  it("persistAnchorVerdicts is a no-op on an empty buffer -- no statement prepared, no transaction opened", () => {
    const prepareSpy = vi.spyOn(db, "prepare");
    persistAnchorVerdicts(db, new Map());
    expect(prepareSpy).not.toHaveBeenCalled();
  });
});

describe("updateFact reads the row under the write lock", () => {
  it("lands a status pending when another connection holds the fact before this write takes the lock", () => {
    const id = insertFact(db, baseFact()).id;
    const other = openDb(join(root, "mem.db"), { autoSnapshot: false });
    const beginImmediate = db.transaction.bind(db);
    // Another mem process: its hold commits after a pre-lock read would run, before BEGIN IMMEDIATE.
    const race = vi.spyOn(db, "transaction").mockImplementationOnce((fn) => {
      other.prepare("UPDATE facts SET source_type = 'derived' WHERE id = ?").run(id);
      return beginImmediate(fn);
    });
    try {
      updateFact(db, id, { status: "active" });
      expect(race).toHaveBeenCalled();
      expect(getFactById(db, id)?.status).toBe("pending");
    } finally {
      race.mockRestore();
      other.close();
    }
  });
});

describe("audit order (insertAuditLog stamps wall time; every audit walk orders by rowid)", () => {
  let auditDb: Database.Database;
  const TIED_AT = "2030-01-01T00:00:00.000Z";

  beforeEach(() => {
    auditDb = openDb(join(root, "audit.db"));
  });

  afterEach(() => {
    vi.useRealTimers();
    auditDb.close();
  });

  function rawAudit(event: string, factId: string, detail: string, createdAt: string): void {
    auditDb
      .prepare("INSERT INTO audit_log (id, event, fact_id, detail, prior_json, created_at) VALUES (?, ?, ?, ?, NULL, ?)")
      .run(`${event}-${detail}`, event, factId, detail, createdAt);
  }

  it("a clock stepped back an hour stamps the real time and still reads the later insert as newest", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2031-06-01T12:00:00.000Z"));
    insertAuditLog(auditDb, { event: "capture", factId: "f1", detail: "first" });
    vi.setSystemTime(new Date("2031-06-01T11:00:00.000Z"));
    insertAuditLog(auditDb, { event: "pin", factId: "f1", detail: "second" });
    const stamps = (auditDb.prepare("SELECT created_at FROM audit_log ORDER BY rowid").all() as { created_at: string }[]).map((r) => r.created_at);
    expect(stamps).toEqual(["2031-06-01T12:00:00.000Z", "2031-06-01T11:00:00.000Z"]);
    expect(listAuditLog(auditDb, { factId: "f1" }, { newestFirst: true })[0]?.detail).toBe("second");
    expect(listAuditLog(auditDb, { factId: "f1" }).at(-1)?.detail).toBe("second");
  });

  it("rows written after a forward clock jump carry their own wall time, so an age cutoff can reach them", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2099-01-01T00:00:00.000Z"));
    insertAuditLog(auditDb, { event: "capture", factId: "f1", detail: "jumped" });
    vi.setSystemTime(new Date("2031-06-01T12:00:00.000Z"));
    insertAuditLog(auditDb, { event: "pin", factId: "f1", detail: "normal-a" });
    insertAuditLog(auditDb, { event: "pin", factId: "f1", detail: "normal-b" });
    const rows = auditDb.prepare("SELECT detail, created_at FROM audit_log ORDER BY rowid").all() as { detail: string; created_at: string }[];
    expect(rows.map((r) => r.created_at)).toEqual(["2099-01-01T00:00:00.000Z", "2031-06-01T12:00:00.000Z", "2031-06-01T12:00:00.000Z"]);
    expect(listAuditLog(auditDb, { factId: "f1" }, { newestFirst: true })[0]?.detail).toBe("normal-b");
    const pruned = auditDb.prepare("DELETE FROM audit_log WHERE created_at < ?").run("2032-01-01T00:00:00.000Z").changes;
    expect(pruned).toBe(2);
  });

  it("a later wall clock still stamps the real time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2031-06-01T12:00:00.000Z"));
    insertAuditLog(auditDb, { event: "capture", factId: "f1", detail: "first" });
    vi.setSystemTime(new Date("2031-06-01T13:00:00.000Z"));
    insertAuditLog(auditDb, { event: "pin", factId: "f1", detail: "second" });
    expect(listAuditLog(auditDb, { factId: "f1" }, { newestFirst: true })[0]?.createdAt).toBe("2031-06-01T13:00:00.000Z");
  });

  it("an empty audit log stamps the wall clock", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2031-06-01T12:00:00.000Z"));
    insertAuditLog(auditDb, { event: "capture", factId: "f1", detail: "only" });
    expect(listAuditLog(auditDb)[0]?.createdAt).toBe("2031-06-01T12:00:00.000Z");
  });

  const tiedWalks: ReadonlyArray<readonly [string, () => string | undefined]> = [
    ["listAuditLog newestFirst", () => listAuditLog(auditDb, { factId: "f1" }, { newestFirst: true })[0]?.detail],
    ["listAuditLog newestFirst with a limit", () => listAuditLog(auditDb, { factId: "f1" }, { newestFirst: true, limit: 1 })[0]?.detail],
    ["listAuditLog oldest first (last row)", () => listAuditLog(auditDb, { factId: "f1" }).at(-1)?.detail],
    ["listAuditLogForFact (last row)", () => listAuditLogForFact(auditDb, "f1").at(-1)?.detail],
    ["lastStateChangingAuditRow", () => lastStateChangingAuditRow(auditDb, "f1")?.detail],
    ["findSupersedingFactId", () => findSupersedingFactId(auditDb, "f1") ?? undefined],
  ];

  it.each(tiedWalks)("%s returns the later-inserted row even when its created_at is earlier", (_name, walk) => {
    rawAudit("superseded", "f1", `${SUPERSEDED_BY_FACT_PREFIX}aaaaaaaa-0000-0000-0000-000000000001`, "2031-06-01T12:00:00.000Z");
    rawAudit("superseded", "f1", `${SUPERSEDED_BY_FACT_PREFIX}bbbbbbbb-0000-0000-0000-000000000002`, "2031-06-01T11:00:00.000Z");
    expect(walk()?.includes("bbbbbbbb")).toBe(true);
  });

  it.each(tiedWalks)("%s returns the later-inserted row on a created_at tie", (_name, walk) => {
    rawAudit("superseded", "f1", `${SUPERSEDED_BY_FACT_PREFIX}aaaaaaaa-0000-0000-0000-000000000001`, TIED_AT);
    rawAudit("superseded", "f1", `${SUPERSEDED_BY_FACT_PREFIX}bbbbbbbb-0000-0000-0000-000000000002`, TIED_AT);
    const result = walk();
    expect(result?.includes("bbbbbbbb")).toBe(true);
  });
});

describe("facts.approval: approveFact and the content clears (R1, R2)", () => {
  it("approveFact records the scope, bumps the epoch and returns the fresh row", () => {
    const fact = insertFact(db, baseFact());
    const before = getEpoch(db);
    const approved = approveFact(db, fact.id, "review");
    expect(approved?.approval).toBe("review");
    expect(approved?.epoch).toBe(before + 1);
    expect(getEpoch(db)).toBe(before + 1);
  });

  it("approveFact on a missing id returns undefined and leaves the epoch alone", () => {
    const before = getEpoch(db);
    expect(approveFact(db, "does-not-exist", "import")).toBeUndefined();
    expect(getEpoch(db)).toBe(before);
  });

  it("insertFact leaves approval NULL, whatever the source", () => {
    expect(insertFact(db, baseFact({ source_type: "derived" })).approval).toBeNull();
  });

  it("the CHECK constraint rejects an approval scope other than review or import", () => {
    const fact = insertFact(db, baseFact());
    expect(() => db.prepare("UPDATE facts SET approval = ? WHERE id = ?").run("admin", fact.id)).toThrow(/CHECK constraint failed/);
  });

  it("a text edit clears approval in the same write", () => {
    const fact = insertFact(db, baseFact());
    approveFact(db, fact.id, "review");
    expect(updateFact(db, fact.id, { text: "uses yarn now" })?.approval).toBeNull();
  });

  it("re-saving the same text keeps approval, because nothing changed", () => {
    const fact = insertFact(db, baseFact());
    approveFact(db, fact.id, "review");
    expect(updateFact(db, fact.id, { text: "uses pnpm not npm" })?.approval).toBe("review");
  });

  it("a why or anchor edit keeps approval, since neither is approval-bearing", () => {
    const fact = insertFact(db, baseFact());
    approveFact(db, fact.id, "import");
    expect(updateFact(db, fact.id, { why: "the lockfile is the source of truth" })?.approval).toBe("import");
    expect(updateFact(db, fact.id, { anchor: "file-exists pnpm-lock.yaml" })?.approval).toBe("import");
  });

  it("a subject or value change clears approval", () => {
    const fact = insertFact(db, baseFact({ subject: "package manager", value: "pnpm" }));
    approveFact(db, fact.id, "review");
    expect(updateFact(db, fact.id, { subject: "tooling" })?.approval).toBeNull();
    approveFact(db, fact.id, "review");
    expect(updateFact(db, fact.id, { value: "yarn" })?.approval).toBeNull();
  });

  it("editing text then restoring the old text leaves approval NULL, so undo cannot revive it (R1)", () => {
    const fact = insertFact(db, baseFact());
    approveFact(db, fact.id, "review");
    updateFact(db, fact.id, { text: "uses yarn now" });
    expect(updateFact(db, fact.id, { text: "uses pnpm not npm" })?.approval).toBeNull();
  });

  it("reaffirming a derived fact as user clears approval, since source_type is approval-bearing", () => {
    const fact = insertFact(db, baseFact({ source_type: "derived" }));
    approveFact(db, fact.id, "review");
    expect(reaffirmFact(db, fact.id, new Date(), { sourceType: "user" })?.approval).toBeNull();
  });

  it("reaffirming with the same source_type keeps approval", () => {
    const fact = insertFact(db, baseFact({ source_type: "derived" }));
    approveFact(db, fact.id, "review");
    expect(reaffirmFact(db, fact.id, new Date(), { why: "restated" })?.approval).toBe("review");
  });
});

describe("findReaffirmableFact restatement identity", () => {
  it("returns a held matching row as the restatement-dedupe target, so no duplicate is inserted", () => {
    const held = insertFact(db, baseFact({ subject: "package manager", value: "pnpm" }));
    expect(held.status).toBe("active");
    db.prepare("UPDATE facts SET source_type = ? WHERE id = ?").run("derived", held.id);
    expect(findReaffirmableFact(db, baseFact({ subject: "package manager", value: "pnpm" }))?.id).toBe(held.id);
  });

  it("still reaffirms an unheld active row with the same subject and value", () => {
    const free = insertFact(db, baseFact({ subject: "package manager", value: "pnpm" }));
    expect(findReaffirmableFact(db, baseFact({ subject: "package manager", value: "pnpm" }))?.id).toBe(free.id);
  });
});
