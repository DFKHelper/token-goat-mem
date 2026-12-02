import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as budgetClock from "../../src/budgetClock.js";
import { openDb } from "../../src/db.js";
import { markRecallUsed, openStorage, setEmbeddingMeta, updateFact } from "../../src/storage.js";
import { EMBED_MODEL_ENV, EMBED_URL_ENV } from "../../src/embeddings.js";
import { startStubEmbeddingServer, type StubEmbeddingServer } from "../support/embedding-server.js";
import { makeFact } from "../support/fact.js";
import { openTemplateStore } from "../support/templateStore.js";
import { AGGRESSIVE_RECALL_BOOST, retrieve, STOPWORDS } from "../../src/retrieval.js";
import {
  anchorBudgetFor,
  buildHintFormat,
  BUDGET_EXHAUSTED_FOOTER_LINE,
  BUDGET_EXHAUSTED_PINNED_FOOTER_LINE,
  HINT_LINE_CEILING,
  INTERNAL_ERROR_FOOTER_LINE,
  MIN_POST_ANCHOR_TAIL_MS,
  POST_ANCHOR_RESERVE_MS,
  STORE_UNREADABLE_FOOTER_LINE,
  TGMEM_FOOTER_LINE,
  TGMEM_HEADER,
} from "../../src/integration-seam.js";
import type { Fact } from "../../src/types.js";
import type { HintFormatOptions, HintFormatResult } from "../../src/integration-seam.js";

/** A deterministic handle on the "some other step in retrieval threw" branch of `buildHintFormat`, distinct from the "store could not even be opened" branch already covered by the broken-db-file test below. `getUsefulnessCounts` runs on the connection `openStorage` already opened successfully, so overriding it reaches the generic catch without touching `StorageUnreadableError` at all. Mirrors the `node:fs` override pattern in tests/anchors-branches.test.ts: the ESM module namespace is not configurable, so `vi.spyOn` cannot patch a named export directly, and this slot defaults to passing through to the real implementation for every test that does not set it. */
type StorageOverride = ((real: (...args: unknown[]) => unknown, ...args: unknown[]) => unknown) | null;
const storageOverrides = vi.hoisted(() => ({
  getUsefulnessCounts: null as StorageOverride,
  openStorageOptions: [] as unknown[],
  afterOpenStorage: null as (() => void) | null,
}));

vi.mock("../../src/storage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/storage.js")>();
  return {
    ...actual,
    getUsefulnessCounts: (...args: unknown[]) =>
      storageOverrides.getUsefulnessCounts
        ? storageOverrides.getUsefulnessCounts(actual.getUsefulnessCounts as (...a: unknown[]) => unknown, ...args)
        : (actual.getUsefulnessCounts as (...a: unknown[]) => unknown)(...args),
    openStorage: (...args: Parameters<typeof actual.openStorage>) => {
      storageOverrides.openStorageOptions.push(args[1]);
      const opened = actual.openStorage(...args);
      storageOverrides.afterOpenStorage?.();
      return opened;
    },
  };
});

/** A soft budget no test machine can exceed. */
const NO_TRUNCATION_BUDGET_MS = 3_600_000;

/** `buildHintFormat` with truncation taken out of the picture, and the only entry point this file should use. The seam returns an *empty* hint set when retrieval overruns its 150ms soft budget, because TGMEM/2 has no way to say "this is partial" and a reduced response is byte-indistinguishable from a complete one. That is correct, deliberate behaviour -- but it means every assertion about *which* facts come back is silently also an assertion about how fast the runner is. On the first two CI runs that turned three selection tests red on Windows and green on Linux, for no reason connected to what they test. Pinning per-test only fixes the tests that happened to go red, so the next slow runner finds the next one. Defaulting it here means a new test cannot acquire the flake by omission; the spread puts `options` last so the tests that *are* about exhaustion can still force the budget to 0. */
async function buildHint(options: HintFormatOptions): Promise<HintFormatResult> {
  return buildHintFormat({ retrievalBudgetMs: NO_TRUNCATION_BUDGET_MS, ...options });
}

/** TGMEM/2's fact-lines, with the trailing footer-line (if any) stripped -- for assertions about the fact caps/ordering that predate the footer line. Matches on the `footer` tag rather than on `TGMEM_FOOTER_LINE`'s exact bytes: the footer carries counts now, so an equality filter silently stops stripping the moment a test's store has anything withheld or capped, and every caps/ordering assertion downstream would then be counting a footer as a fact. */
function factLines(result: HintFormatResult): readonly string[] {
  return result.lines.filter((line) => !line.startsWith("footer  "));
}

interface FactSeed {
  readonly id: string;
  readonly text: string;
  readonly kind: Fact["kind"];
  readonly subject?: string | null;
  readonly value?: string | null;
  readonly scope: Fact["scope"];
  readonly scopeRoot?: string | null;
  readonly source_type: Fact["source_type"];
  readonly captured_at: string;
  readonly anchor?: string | null;
  readonly status: Fact["status"];
  readonly confidence?: number;
}

function seedFacts(dbPath: string, seeds: readonly FactSeed[]): void {
  const db = existsSync(dbPath) ? openDb(dbPath) : openTemplateStore(dbPath);
  const insert = db.prepare(
    `INSERT INTO facts (id, text, kind, subject, value, scope, scope_root, source_type, source_ref, captured_at, anchor, status, confidence)
     VALUES (@id, @text, @kind, @subject, @value, @scope, @scopeRoot, @source_type, @source_ref, @captured_at, @anchor, @status, @confidence)`
  );
  // One transaction, not one implicit transaction per row. An unwrapped insert commits on its own, so seeding 500 facts costs 500 durability syncs -- 73ms on a local NVMe and over the 5s vitest default on a cold windows-latest runner, which is what turned `emits exactly the cap-limited set` red on the v0.4.0 release. Retrieval itself was never the cost: a query-less buildHintFormat over 500 facts returns inside the 150ms budget. `.immediate()` follows the convention tests/guards/transactions.test.ts pins for src.
  const insertAll = db.transaction((rows: readonly FactSeed[]) => {
    for (const seed of rows) {
      insert.run({
        id: seed.id,
        text: seed.text,
        kind: seed.kind,
        subject: seed.subject ?? null,
        value: seed.value ?? null,
        scope: seed.scope,
        scopeRoot: seed.scopeRoot ?? null,
        source_type: seed.source_type,
        source_ref: null,
        captured_at: seed.captured_at,
        anchor: seed.anchor ?? null,
        status: seed.status,
        confidence: seed.confidence ?? 1,
      });
    }
  });
  insertAll.immediate(seeds);
  db.close();
}

describe("buildHintFormat", () => {
  let workDir: string;
  let root: string;
  let dbPath: string;
  let priorEmbedEnv: Record<string, string | undefined> = {};
  const openServers: StubEmbeddingServer[] = [];

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "mem-seam-test-"));
    root = join(workDir, "project");
    mkdirSync(root, { recursive: true });
    dbPath = join(workDir, "mem.db");
    priorEmbedEnv = { [EMBED_URL_ENV]: process.env[EMBED_URL_ENV], [EMBED_MODEL_ENV]: process.env[EMBED_MODEL_ENV] };
  });

  afterEach(async () => {
    // Record/set/restore rather than delete, matching tests/setup/isolate-home.ts: an embedding variable left set here would silently turn ranking on for every later test in this worker.
    for (const key of [EMBED_URL_ENV, EMBED_MODEL_ENV] as const) {
      const prior = priorEmbedEnv[key];
      if (prior === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prior;
      }
    }
    while (openServers.length > 0) {
      await openServers.pop()?.close();
    }
    storageOverrides.getUsefulnessCounts = null;
    storageOverrides.openStorageOptions = [];
    storageOverrides.afterOpenStorage = null;
    rmSync(workDir, { recursive: true, force: true });
  });

  // ── Scale invariant ────────────────────────────────────────────────────────────────────────── The seam has exactly two legal shapes on the wire, and the gap between them is the whole point of returning empty rather than a smaller slice when the budget blows (see RETRIEVAL_BUDGET_MS in src/integration-seam.ts). Nothing in the suite exercised that at a store size where the caps actually bind, which is why a silent 40,000-fact degradation to 2 lines was found by hand-run benchmarking rather than by CI. Deliberately an invariant guard, not a latency budget: recall is linear in store size, and a wall-clock assertion on a shared CI runner is precisely the flake this file already carries a wrapper to prevent. The assertions below hold whether the runner is fast or slow.
  describe("at a store size where the emission caps bind", () => {
    const AGGRESSIVE_CAP = 8;
    const PRECISION_CAP = 4;
    const FULL_EMISSION = AGGRESSIVE_CAP + PRECISION_CAP;

    /** Seeds `preferences` aggressive-kind and `decisions` precision-kind facts, all in scope and all active. */
    function seedAtScale(preferences: number, decisions: number): void {
      const seeds: FactSeed[] = [];
      for (let i = 0; i < preferences; i += 1) {
        seeds.push({
          id: `scale-pref-${String(i).padStart(4, "0")}`,
          text: `scale preference number ${i}`,
          kind: "preference",
          scope: "global",
          source_type: "user",
          captured_at: "2026-07-01T00:00:00.000Z",
          status: "active",
        });
      }
      for (let i = 0; i < decisions; i += 1) {
        seeds.push({
          id: `scale-dec-${String(i).padStart(4, "0")}`,
          text: `scale decision number ${i}`,
          kind: "decision",
          scope: "global",
          source_type: "user",
          captured_at: "2026-07-01T00:00:00.000Z",
          status: "active",
        });
      }
      seedFacts(dbPath, seeds);
    }

    it("emits exactly the cap-limited set, not everything eligible, when the budget is ample", async () => {
      seedAtScale(300, 200);
      const result = await buildHint({ root, dbPath });
      const lines = factLines(result);
      expect(result.truncated).toBe(false);
      // 500 eligible facts, 12 emitted. The caps are the *designed* bound on a hint set and are not the defect -- withholding *below* them without saying so was.
      expect(lines).toHaveLength(FULL_EMISSION);
      expect(lines.filter((line) => line.startsWith("pref"))).toHaveLength(AGGRESSIVE_CAP);
      expect(lines.filter((line) => line.startsWith("dec"))).toHaveLength(PRECISION_CAP);
    });

    it("emits nothing at all, rather than a reduced slice, when the budget is exhausted at scale", async () => {
      seedAtScale(300, 200);
      const result = await buildHint({ root, dbPath, retrievalBudgetMs: 0 });
      expect(result.truncated).toBe(true);
      // The regression this pins: the deleted TRUNCATED_AGGRESSIVE_CAP/TRUNCATED_PRECISION_CAP pair returned 2 + 1 = 3 lines here, in a payload a consumer could not tell from a complete one. Any reintroduction of a reduced-cap path makes this a non-zero count.
      expect(factLines(result)).toEqual([]);
      expect(result.lines).toEqual([BUDGET_EXHAUSTED_FOOTER_LINE]);
    });

    it("never emits a third size: at scale the fact-line count is the full cap set or zero", async () => {
      seedAtScale(300, 200);
      // The real invariant, run against the *default* 150ms budget at a scale where blowing it is plausible on a loaded runner. Whichever way it lands is legal; landing between them is not. This is the one assertion here that would catch a future third emission path, whatever mechanism introduced it.
      const result = await buildHintFormat({ root, dbPath });
      const count = factLines(result).length;
      expect([0, FULL_EMISSION]).toContain(count);
      // ...and the two shapes stay distinguishable on the wire: a complete set carries the footer, an empty one carries nothing at all.
      expect(result.lines).toHaveLength(count === 0 ? 0 : count + 1);
    });
  });

  it("returns just the header with no lines when the store is empty", async () => {
    // Budget pinned high: `truncated` is wall-clock-driven, and a cold CI runner can spend more than the 150ms default just opening the database -- which reported truncation on an empty store.
    const result = await buildHint({ root, dbPath });
    expect(result.header).toBe(TGMEM_HEADER);
    expect(result.lines).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  it("fails open (never throws) when the db cannot be opened, but says so instead of looking like an empty store", async () => {
    const brokenDbPath = join(workDir, "not-a-sqlite-file");
    mkdirSync(brokenDbPath); // a directory, not a valid sqlite file -- new Database() on this must throw
    const result = await buildHint({ root, dbPath: brokenDbPath });
    const emptyStore = await buildHint({ root, dbPath });

    expect(result.header).toBe(TGMEM_HEADER);
    // An unreadable store still carries no fact-lines -- there is nothing to read them from -- but it must not be byte-identical to a project with genuinely no memory yet (see the empty-store assertion just above): that collision is exactly the gap this footer line closes.
    expect(result.lines).toEqual([STORE_UNREADABLE_FOOTER_LINE]);
    expect(result.lines).not.toEqual(emptyStore.lines);
  });

  it("TGMEM/1: an unreadable store carries no footer at all, same as an empty one", async () => {
    // TGMEM/1 has no footer-line grammar at all (see the wire-format doc comment in src/integration-seam.ts), so this collision is an accepted limitation of that version, not a gap this fix closes -- the fix is scoped to TGMEM/2, which is the only version with a footer to distinguish with.
    const brokenDbPath = join(workDir, "not-a-sqlite-file-v1");
    mkdirSync(brokenDbPath);
    const result = await buildHint({ root, dbPath: brokenDbPath, protocolVersion: 1 });
    expect(result.header).toBe("TGMEM/1");
    expect(result.lines).toEqual([]);
  });

  it("fails open (never throws) on an internal retrieval error, but says so instead of looking like an empty store", async () => {
    // Distinguished from the broken-db-file test above: the store opens fine here, and something downstream of that throws instead -- the branch `buildHintFormat`'s catch reaches when the error is not a `StorageUnreadableError`.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    storageOverrides.getUsefulnessCounts = () => {
      throw new Error("simulated internal failure downstream of a successful store open");
    };
    const result = await buildHint({ root, dbPath });
    storageOverrides.getUsefulnessCounts = null;
    const emptyStore = await buildHint({ root, dbPath: join(workDir, "another-empty.db") });
    warnSpy.mockRestore();

    expect(result.header).toBe(TGMEM_HEADER);
    expect(result.lines).toEqual([INTERNAL_ERROR_FOOTER_LINE]);
    expect(result.lines).not.toEqual(emptyStore.lines);
    expect(result.outcome).toBe("internal-error");
    expect(result.anchorBudgetHits).toBe(0);
    expect(emptyStore.outcome).toBe("ok");
  });

  it("reports every exit's outcome: ok, store-unreadable, and out-of-time", async () => {
    expect((await buildHint({ root, dbPath })).outcome).toBe("ok");

    const brokenDbPath = join(workDir, "not-a-sqlite-file-outcome");
    mkdirSync(brokenDbPath);
    expect((await buildHint({ root, dbPath: brokenDbPath })).outcome).toBe("store-unreadable");

    const exhausted = await buildHint({ root, dbPath, retrievalBudgetMs: 0 });
    expect(exhausted.truncated).toBe(true);
    expect(exhausted.outcome).toBe("out-of-time");
  });

  it("reports elapsedMs from the budget clock", async () => {
    // The run reads the clock once to start and sees 1000; everything after sees 1250.
    let reads = 0;
    const clock = vi.spyOn(budgetClock, "budgetNow").mockImplementation(() => (++reads <= 1 ? 1000 : 1250));
    try {
      const result = await buildHint({ root, dbPath });
      expect(result.outcome).toBe("ok");
      expect(result.elapsedMs).toBe(250);
    } finally {
      clock.mockRestore();
    }
  });

  it("reports how many anchor checks the retrieval budget cut short", async () => {
    seedFacts(dbPath, [
      {
        id: "dec-cut",
        text: "chose Postgres over Mongo",
        kind: "decision",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
        anchor: "file-exists schema.sql",
      },
    ]);
    // A clock that advances a second per read: the anchor deadline `retrieve` builds is already behind the clock when the fact is checked.
    let ticks = 0;
    const clock = vi.spyOn(budgetClock, "budgetNow").mockImplementation(() => ++ticks * 1000);
    try {
      const result = await buildHint({ root, dbPath, retrievalBudgetMs: 0 });
      expect(result.outcome).toBe("out-of-time");
      expect(result.anchorBudgetHits).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("TGMEM/1: an internal retrieval error carries no footer at all, same as an empty one", async () => {
    storageOverrides.getUsefulnessCounts = () => {
      throw new Error("simulated internal failure downstream of a successful store open");
    };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const result = await buildHint({ root, dbPath, protocolVersion: 1 });
    warnSpy.mockRestore();

    expect(result.header).toBe("TGMEM/1");
    expect(result.lines).toEqual([]);
  });

  it("fails open when root does not resolve to anything usable", async () => {
    // No facts seeded at all; this mainly asserts the function still resolves cleanly end to end.
    const result = await buildHint({ root: join(root, "deeply", "nested", "missing"), dbPath });
    expect(result.header).toBe(TGMEM_HEADER);
    expect(result.lines).toEqual([]);
  });

  it("surfaces a global preference with a verify caveat even when unverified (no anchor)", async () => {
    seedFacts(dbPath, [
      {
        id: "pref-1",
        text: "uses pnpm not npm",
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
      },
    ]);

    const result = await buildHint({ root, dbPath, protocolVersion: 1 });
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toContain("pref  fresh=unverified  id=pref-1");
    expect(result.lines[0]).toContain("verify");
  });

  it("surfaces a decision without a forced caveat once its anchor is affirmed", async () => {
    writeFileSync(join(root, "schema.sql"), "-- postgres schema");
    seedFacts(dbPath, [
      {
        id: "dec-1",
        text: "chose Postgres over Mongo",
        kind: "decision",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
        anchor: "file-exists schema.sql",
      },
    ]);

    const result = await buildHint({ root, dbPath });
    expect(factLines(result)).toHaveLength(1);
    expect(result.lines[0]).toContain("dec  fresh=affirmed  id=dec-1");
    expect(result.lines[0]).not.toContain("(verify)");
    expect(result.lines[result.lines.length - 1]).toBe(TGMEM_FOOTER_LINE);
  });

  it("excludes a fact whose anchor is contradicted", async () => {
    seedFacts(dbPath, [
      {
        id: "dec-2",
        text: "uses the old auth service",
        kind: "decision",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
        anchor: "file-exists definitely-missing-file.txt",
      },
    ]);

    const result = await buildHint({ root, dbPath });
    // Excluded from the payload, and now *disclosed* as excluded: the fact-lines stay empty, while the footer says something is being held back. Both halves matter -- a silent exclusion is byte-indistinguishable from a project with no memory at all.
    expect(factLines(result)).toEqual([]);
    expect(result.lines).toEqual([expect.stringContaining("withheld; mem review")]);
  });

  it("excludes pending facts", async () => {
    seedFacts(dbPath, [
      {
        id: "pend-1",
        text: "candidate fact",
        kind: "fact",
        scope: "global",
        source_type: "derived",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "pending",
      },
    ]);
    const result = await buildHint({ root, dbPath });
    // Excluded from the payload, and now *disclosed* as excluded: the fact-lines stay empty, while the footer says something is being held back. Both halves matter -- a silent exclusion is byte-indistinguishable from a project with no memory at all.
    expect(factLines(result)).toEqual([]);
    expect(result.lines).toEqual([expect.stringContaining("withheld; mem review")]);
  });

  it("excludes contested facts (ambiguous same-subject contradiction, tied precedence)", async () => {
    seedFacts(dbPath, [
      {
        id: "tie-1",
        text: "uses npm",
        kind: "preference",
        subject: "package-manager",
        value: "npm",
        scope: "project",
        scopeRoot: root,
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
      },
      {
        id: "tie-2",
        text: "uses pnpm",
        kind: "preference",
        subject: "package-manager",
        value: "pnpm",
        scope: "project",
        scopeRoot: root,
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
      },
    ]);
    const result = await buildHint({ root, dbPath });
    // Excluded from the payload, and now *disclosed* as excluded: the fact-lines stay empty, while the footer says something is being held back. Both halves matter -- a silent exclusion is byte-indistinguishable from a project with no memory at all.
    expect(factLines(result)).toEqual([]);
    expect(result.lines).toEqual([expect.stringContaining("withheld; mem review")]);
  });

  it("includes a project-scoped fact only when --root matches its bound project root", async () => {
    const otherRoot = join(workDir, "other-project");
    mkdirSync(otherRoot, { recursive: true });
    seedFacts(dbPath, [
      {
        id: "proj-1",
        text: "staging db is prod-staging-db-1",
        kind: "fact",
        scope: "project",
        scopeRoot: otherRoot,
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
      },
    ]);

    const resultForRoot = await buildHint({ root, dbPath });
    expect(resultForRoot.lines).toEqual([]);

    const resultForOtherRoot = await buildHint({ root: otherRoot, dbPath });
    expect(factLines(resultForOtherRoot)).toHaveLength(1);
  });

  it("excludes a project-scoped fact with an empty-string scopeRoot from every root, including one equal to cwd", async () => {
    // Regression: isInScope only excluded `null`, so `scopeRoot: ""` fell through to resolvePath(""), which resolves to process.cwd() -- putting an unbound project fact in scope for any caller whose --root happens to equal the cwd, which is the normal case. Must exclude it the same way isBoundToRoot (retrieval.ts) already does.
    seedFacts(dbPath, [
      {
        id: "proj-empty-scoperoot",
        text: "an unbound project fact from a hand-edited export",
        kind: "fact",
        scope: "project",
        scopeRoot: "",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
      },
    ]);

    const result = await buildHint({ root: process.cwd(), dbPath });
    expect(factLines(result)).toHaveLength(0);
  });

  it("falls back to root-containment when no --context-files are passed, and narrows to a matching entry once they are", async () => {
    const filePath = join(root, "src", "auth.ts");
    seedFacts(dbPath, [
      {
        id: "path-1",
        text: "auth.ts owns migrations",
        kind: "fact",
        scope: "path",
        scopeRoot: filePath,
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
      },
    ]);

    // No caller has ever passed --context-files here: every hook/command `mem init` installs calls `mem recall --hint-format --root <dir>` alone, so a path fact excluded in this branch was structurally undeliverable to the one consumer that exists. Falls back to isBoundToRoot's rule (retrieval.ts): in scope when the fact's file sits at or under the caller's root.
    const withoutContext = await buildHint({ root, dbPath });
    expect(factLines(withoutContext)).toHaveLength(1);

    // A caller that does pass context files gets the narrower, more precise match: it told mem what it is looking at, so an unrelated file in the same project must not pull the fact in.
    const withNonMatchingContext = await buildHint({ root, dbPath, contextFiles: ["src/other.ts"] });
    expect(withNonMatchingContext.lines).toEqual([]);

    const withContext = await buildHint({ root, dbPath, contextFiles: ["src/auth.ts"] });
    expect(factLines(withContext)).toHaveLength(1);
  });

  it("caps aggressively-recalled kinds (preference/correction) at 8", async () => {
    const seeds: FactSeed[] = [];
    for (let i = 0; i < 12; i += 1) {
      seeds.push({
        id: `pref-cap-${i}`,
        text: `preference number ${i}`,
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
        status: "active",
      });
    }
    seedFacts(dbPath, seeds);

    const result = await buildHint({ root, dbPath });
    expect(factLines(result)).toHaveLength(8);
  });

  it("caps precision-recalled kinds (decision/fact) at 4", async () => {
    const seeds: FactSeed[] = [];
    for (let i = 0; i < 6; i += 1) {
      seeds.push({
        id: `fact-cap-${i}`,
        text: `fact number ${i}`,
        kind: "fact",
        scope: "global",
        source_type: "user",
        captured_at: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
        status: "active",
      });
    }
    seedFacts(dbPath, seeds);

    const result = await buildHint({ root, dbPath });
    expect(factLines(result)).toHaveLength(4);
  });

  // ── The pinned reserve ───────────────────────────────────────── `PINNED_RESERVE` exists for one shape: a pinned fact that shares no terms with the current prompt, behind a full cap's worth of facts that do. Before the reserve, `mem pin` bought nothing on this surface once a query carried any signal at all -- retrieval sorts pins first only in the zero-signal case, deliberately, so with a real query a pin ranked on relevance like anything else and a standing constraint fell off the payload. Every test below is keyed on the *aggressive* kinds, because that is the only pool where the failure reproduces: a pinned decision would land inside the precision cap's spare room on its own.
  it("emits a pinned fact that matches nothing, behind a full cap of facts that match the query", async () => {
    const seeds: FactSeed[] = [];
    for (let i = 0; i < 12; i += 1) {
      seeds.push({
        id: `matching-pref-${i}`,
        text: `always run pnpm install before the build step ${i}`,
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
        status: "active",
      });
    }
    seeds.push({
      id: "pinned-unrelated",
      text: "deployments require a signed changelog entry",
      kind: "preference",
      scope: "global",
      source_type: "user",
      captured_at: "2026-01-01T00:00:00.000Z",
      status: "pinned",
    });
    seedFacts(dbPath, seeds);

    const result = await buildHint({ root, dbPath, query: "pnpm install build step" });
    const lines = factLines(result);
    expect(lines.some((line) => line.includes("id=pinned-unrelated"))).toBe(true);
    // The reserve is additive, so the twelve matching preferences still fill their own cap of 8.
    expect(lines).toHaveLength(9);
  });

  it("non-firing: the same store without the pin emits only the capped set, so the reserve is what added the line", async () => {
    // The control for the test above. Without it, a store that emitted 9 lines for an unrelated reason would read as the reserve working.
    const seeds: FactSeed[] = [];
    for (let i = 0; i < 12; i += 1) {
      seeds.push({
        id: `matching-pref-${i}`,
        text: `always run pnpm install before the build step ${i}`,
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
        status: "active",
      });
    }
    seeds.push({
      id: "active-unrelated",
      text: "deployments require a signed changelog entry",
      kind: "preference",
      scope: "global",
      source_type: "user",
      captured_at: "2026-01-01T00:00:00.000Z",
      status: "active",
    });
    seedFacts(dbPath, seeds);

    const result = await buildHint({ root, dbPath, query: "pnpm install build step" });
    const lines = factLines(result);
    expect(lines).toHaveLength(8);
    expect(lines.some((line) => line.includes("id=active-unrelated"))).toBe(false);
  });

  it("reserves at most PINNED_RESERVE slots: extra pins compete on relevance like any other fact", async () => {
    const seeds: FactSeed[] = [];
    for (let i = 0; i < 12; i += 1) {
      seeds.push({
        id: `matching-pref-${i}`,
        text: `always run pnpm install before the build step ${i}`,
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
        status: "active",
      });
    }
    for (let i = 0; i < 5; i += 1) {
      seeds.push({
        id: `pinned-unrelated-${i}`,
        text: `deployments require a signed changelog entry ${i}`,
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: `2026-02-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
        status: "pinned",
      });
    }
    seedFacts(dbPath, seeds);

    const result = await buildHint({ root, dbPath, query: "pnpm install build step" });
    const pinnedLines = factLines(result).filter((line) => line.includes("id=pinned-unrelated-"));
    // Five pins, two reserved slots. The other three are not hidden -- they rank against the matching preferences and lose, which is the caps working, not the reserve failing.
    expect(pinnedLines).toHaveLength(2);
    expect(factLines(result)).toHaveLength(10);
  });

  it("does not spend an aggressive slot on a reserved fact: a store of pinned preferences emits 2 + 8, not 8", async () => {
    // This is what "reserved" has to mean. If the reserve merely re-ordered the aggressive pool, a pinned preference would consume one of its own eight slots and the guarantee would be indistinguishable from the pre-reserve behaviour at this store shape.
    const seeds: FactSeed[] = [];
    for (let i = 0; i < 12; i += 1) {
      seeds.push({
        id: `pinned-pref-${i}`,
        text: `pinned preference number ${i}`,
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
        status: "pinned",
      });
    }
    seedFacts(dbPath, seeds);

    const result = await buildHint({ root, dbPath });
    expect(factLines(result)).toHaveLength(10);
  });

  it("counts pins the caps could not send in the footer, like any other shortfall", async () => {
    const seeds: FactSeed[] = [];
    for (let i = 0; i < 12; i += 1) {
      seeds.push({
        id: `pinned-pref-${i}`,
        text: `pinned preference number ${i}`,
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
        status: "pinned",
      });
    }
    seedFacts(dbPath, seeds);

    const result = await buildHint({ root, dbPath });
    // 12 eligible, 10 emitted (2 reserved + 8 capped), so the footer must disclose the 2 it dropped.
    expect(result.lines.at(-1)).toContain("2 more in scope, not sent");
  });

  it("emits a well-formed TGMEM/1 line whose display field is valid JSON", async () => {
    seedFacts(dbPath, [
      {
        id: "pref-json",
        text: 'has "quotes" and — a dash',
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
      },
    ]);

    const result = await buildHint({ root, dbPath, protocolVersion: 1 });
    expect(result.lines).toHaveLength(1);
    const line = result.lines[0];
    expect(line).toBeDefined();
    const match = /^pref {2}fresh=\w+ {2}id=pref-json {2}display=(.+)$/.exec(line ?? "");
    expect(match).not.toBeNull();
    const displayJson = match?.[1] ?? "";
    expect(() => JSON.parse(displayJson)).not.toThrow();
  });

  it("emits every line conforming to the normative TGMEM/1 grammar (integration-seam.ts doc comment)", async () => {
    seedFacts(dbPath, [
      {
        id: "g-pref",
        text: 'pref with "quotes" and — a dash',
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
      },
      {
        id: "g-corr",
        text: "never run npm install here",
        kind: "correction",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-02T00:00:00.000Z",
        status: "active",
      },
      {
        id: "g-dec",
        text: "chose Postgres over Mongo",
        kind: "decision",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-03T00:00:00.000Z",
        status: "active",
      },
      {
        id: "g-fact",
        text: "staging DB host is db.internal",
        kind: "fact",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-04T00:00:00.000Z",
        status: "pinned",
      },
    ]);

    const result = await buildHint({ root, dbPath, protocolVersion: 1 });
    expect(result.header).toBe("TGMEM/1");
    expect(result.lines).toHaveLength(4);

    // The exact consumer-side regex the grammar doc comment publishes. Every produced line must match it, and the final capture must JSON.parse to a non-empty display string -- if this test breaks, either fix the producer or bump TGMEM_PROTOCOL_VERSION and the grammar together.
    const grammar = /^(pref|dec|fact|corr) {2}fresh=(affirmed|unverified|contradicted) {2}id=(\S+) {2}display=(".*")$/u;
    for (const line of result.lines) {
      const match = grammar.exec(line);
      expect(match, `line does not match TGMEM/1 grammar: ${line}`).not.toBeNull();
      expect(line).not.toContain("\n");
      const display: unknown = JSON.parse(match?.[4] ?? "null");
      expect(typeof display).toBe("string");
      expect((display as string).length).toBeGreaterThan(0);
    }
  });

  it("TGMEM/2 (default): strips the per-line CTA and appends one shared footer line", async () => {
    seedFacts(dbPath, [
      {
        id: "dec-cta",
        text: "chose Postgres over Mongo",
        kind: "decision",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
        anchor: "file-exists schema.sql",
      },
    ]);
    writeFileSync(join(root, "schema.sql"), "-- postgres schema");

    const result = await buildHint({ root, dbPath });
    expect(result.header).toBe("TGMEM/2");
    expect(result.lines).toHaveLength(2);
    expect(result.lines[0]).toBe('dec  fresh=affirmed  id=dec-cta  display="decision: chose Postgres over Mongo"');
    expect(result.lines[1]).toBe(TGMEM_FOOTER_LINE);
  });

  it("TGMEM/2: omits the footer line when there is nothing at all to follow up on", async () => {
    // Titled for the empty *store*, not for "no fact-lines": those stopped being the same thing once a withheld fact started producing a footer with no fact-line to attach it to.
    const result = await buildHint({ root, dbPath });
    expect(result.header).toBe("TGMEM/2");
    expect(result.lines).toEqual([]);
  });

  it("TGMEM/1 (explicit protocolVersion: 1): no footer line, per-line CTA preserved", async () => {
    seedFacts(dbPath, [
      {
        id: "dec-v1",
        text: "chose Postgres over Mongo",
        kind: "decision",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
        anchor: "file-exists schema.sql",
      },
    ]);
    writeFileSync(join(root, "schema.sql"), "-- postgres schema");

    const result = await buildHint({ root, dbPath, protocolVersion: 1 });
    expect(result.header).toBe("TGMEM/1");
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toBe('dec  fresh=affirmed  id=dec-v1  display="decision: chose Postgres over Mongo — mem show dec-v1"');
  });

  it("--stable orders ids by code unit, not by locale", async () => {
    seedFacts(dbPath, [
      { id: "a-lower", text: "lowercase id", kind: "fact", scope: "global", source_type: "user", captured_at: "2026-01-01T00:00:00.000Z", status: "active" },
      { id: "B-upper", text: "uppercase id", kind: "fact", scope: "global", source_type: "user", captured_at: "2026-01-02T00:00:00.000Z", status: "active" },
    ]);
    const stableOrder = await buildHint({ root, dbPath, stable: true });
    expect(factLines(stableOrder).map((line) => line.split("  ")[2])).toEqual(["id=B-upper", "id=a-lower"]);
  });

  it("--stable sorts fact-lines by id ascending, independent of relevance/recency order", async () => {
    seedFacts(dbPath, [
      {
        id: "z-newest",
        text: "captured most recently",
        kind: "fact",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-03T00:00:00.000Z",
        status: "active",
      },
      {
        id: "a-oldest",
        text: "captured earliest",
        kind: "fact",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
      },
      {
        id: "m-middle",
        text: "captured in between",
        kind: "fact",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-02T00:00:00.000Z",
        status: "active",
      },
    ]);

    // Budget pinned high: this asserts an *ordering*, and blowing the soft budget drops the caps to 2/1, which turns the assertion into a question of how busy the machine was.
    const defaultOrder = await buildHint({ root, dbPath });
    expect(factLines(defaultOrder).map((line) => line.split("  ")[2])).toEqual(["id=z-newest", "id=m-middle", "id=a-oldest"]);

    const stableOrder = await buildHint({ root, dbPath, stable: true });
    expect(factLines(stableOrder).map((line) => line.split("  ")[2])).toEqual(["id=a-oldest", "id=m-middle", "id=z-newest"]);
  });

  // ── HintFormatOptions.query (item 1) ─────────────────────────────────────────────────────────

  it("a query reorders fact-lines by BM25 relevance instead of falling through to recency", async () => {
    seedFacts(dbPath, [
      {
        id: "newer-oranges",
        text: "unrelated newer fact about oranges",
        kind: "fact",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-02T00:00:00.000Z",
        status: "active",
      },
      {
        id: "older-giraffe",
        text: "older fact about a distinctive giraffe topic",
        kind: "fact",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
      },
    ]);

    // No query: BM25 ties both at 0, so the sort falls through to captured_at descending -- newer first.
    const noQuery = await buildHint({ root, dbPath });
    expect(factLines(noQuery).map((line) => line.split("  ")[2])).toEqual(["id=newer-oranges", "id=older-giraffe"]);

    // Querying "giraffe" (only in the older fact) reorders: the matching, older fact now leads.
    const withQuery = await buildHint({ root, dbPath, query: "giraffe" });
    expect(factLines(withQuery).map((line) => line.split("  ")[2])).toEqual(["id=older-giraffe", "id=newer-oranges"]);
  });

  it("an absent query and an empty-string query produce byte-identical results (today's recency-only path is unchanged)", async () => {
    seedFacts(dbPath, [
      {
        id: "newer-oranges",
        text: "unrelated newer fact about oranges",
        kind: "fact",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-02T00:00:00.000Z",
        status: "active",
      },
      {
        id: "older-giraffe",
        text: "older fact about a distinctive giraffe topic",
        kind: "fact",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
      },
    ]);

    const absent = await buildHint({ root, dbPath });
    const empty = await buildHint({ root, dbPath, query: "" });
    expect(empty).toEqual(absent);
  });

  it("a query matching no fact text ranks (ties at 0), never filters out a candidate", async () => {
    seedFacts(dbPath, [
      {
        id: "apples",
        text: "fact about apples",
        kind: "fact",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
      },
      {
        id: "bananas",
        text: "fact about bananas",
        kind: "fact",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-02T00:00:00.000Z",
        status: "active",
      },
    ]);

    const noQuery = await buildHint({ root, dbPath });
    const noMatch = await buildHint({ root, dbPath, query: "zzzz nonexistent xyzzy" });
    expect([...factLines(noMatch)].sort()).toEqual([...factLines(noQuery)].sort());
  });

  /** The truncated path had no deterministic coverage at all: it was only ever reached by a machine slow enough to blow the 150ms soft budget, which is how it turned up -- as two unrelated tests failing on the first Windows CI run this project ever did. Forcing the budget to 0 exercises it on purpose, so the degradation contract is pinned rather than inferred from a flake. */
  it("returns an empty hint set, not a smaller one, when the soft budget is exceeded", async () => {
    seedFacts(dbPath, [
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `pref-${i}`,
        text: `preference number ${i}`,
        kind: "preference" as const,
        scope: "global" as const,
        source_type: "user" as const,
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active" as const,
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `dec-${i}`,
        text: `decision number ${i}`,
        kind: "decision" as const,
        scope: "global" as const,
        source_type: "user" as const,
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active" as const,
      })),
    ]);

    const full = await buildHint({ root, dbPath });
    expect(full.truncated).toBe(false);

    expect(factLines(full).length).toBeGreaterThan(0);

    const exhausted = await buildHint({ root, dbPath, retrievalBudgetMs: 0 });
    expect(exhausted.truncated).toBe(true);

    // The invariant, and the whole point of the fix: a budget-exhausted response must not be a *subset* of a healthy one. It used to emit 3 of 12 facts (caps dropped to 2 aggressive + 1 precision) in a payload byte-indistinguishable from a complete response -- same TGMEM/2 header, same line grammar, same footer -- so a consumer surfacing `display` verbatim presented a quarter of what was found as though it were all of it. TGMEM/2's grammar is closed, so there is no in-band way to say "partial"; the only honest options are complete or empty. Asserting emptiness rather than `< full` is deliberate: `< full` would pass again the moment someone reintroduces a reduced cap, which is the bug. The lone footer below is not a fact-line, so it does not reopen that gap -- it is what tells an agent the emptiness is a budget cutoff, not a project with nothing to say.
    expect(exhausted.lines).toEqual([BUDGET_EXHAUSTED_FOOTER_LINE]);
    expect(factLines(exhausted)).toEqual([]);
  });

  it("TGMEM/1: a budget-exhausted response carries no footer at all, same as an empty one", async () => {
    seedFacts(dbPath, [
      { id: "pref-v1", text: "preference for v1", kind: "preference", scope: "global", source_type: "user", captured_at: "2026-01-01T00:00:00.000Z", status: "active" },
    ]);
    const exhausted = await buildHint({ root, dbPath, retrievalBudgetMs: 0, protocolVersion: 1 });
    expect(exhausted.truncated).toBe(true);
    expect(exhausted.header).toBe("TGMEM/1");
    expect(exhausted.lines).toEqual([]);
  });

  /** The test above forces exhaustion by passing a zero budget, and that only worked by accident: `truncated` was `elapsed > budgetMs`, so a zero budget reported *not* exhausted whenever the whole retrieval landed inside one millisecond. A 10-fact anchor-free store on a fast runner does exactly that, which made the assertion a coin flip decided by the clock -- it passed on Windows, failed on ubuntu-latest, then passed again on the next commit with the test code untouched. Freezing `Date.now` pins `elapsed` to exactly 0 on every platform, so this is the boundary case itself rather than a race that happens to land on it: with a zero budget, consuming zero time must still count as exhausted, because zero time is all there was. */
  it("treats a fully-consumed budget as exhausted, not as headroom", async () => {
    seedFacts(dbPath, [
      {
        id: "pref-boundary",
        text: "preference at the budget boundary",
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active",
      },
    ]);

    const frozen = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(frozen);
    try {
      const exhausted = await buildHint({ root, dbPath, retrievalBudgetMs: 0 });
      // elapsed === 0 and budget === 0: the strict `>` reported this as a healthy response.
      expect(exhausted.truncated).toBe(true);
      expect(factLines(exhausted)).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  /** The wire-level half of the assertion above, at the boundary the consumer actually sees. `buildHintFormat`'s return value is in-process; what token-goat parses is stdout. A response that withholds facts has to be distinguishable *there* -- and the distinguishing signal is a lone footer carrying no fact-lines, not a flag, because `HintFormatResult.truncated` never reaches the wire and cannot be made to without a version bump that fails un-upgraded consumers open to nothing. A lone footer is not off-grammar: `STORE_UNREADABLE_FOOTER_LINE` already ships that exact shape on TGMEM/2 today, so this response reuses the same shape rather than inventing one. Without it, a healthy but empty store and a budget cutoff on a full store both produce the bare header, and the caller cannot tell "nothing to say" from "ran out of time to say it". */
  it("emits no fact-lines but a distinguishing footer on the wire when the budget is exhausted", async () => {
    seedFacts(dbPath, [
      {
        id: "pref-wire",
        text: "uses pnpm not npm",
        kind: "preference" as const,
        scope: "global" as const,
        source_type: "user" as const,
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "active" as const,
      },
    ]);

    const healthy = await buildHint({ root, dbPath });
    expect(healthy.lines).toContain(TGMEM_FOOTER_LINE);

    const exhausted = await buildHint({ root, dbPath, retrievalBudgetMs: 0 });
    // A different footer than the healthy response's, not the same TGMEM_FOOTER_LINE: this footer must not claim there is nothing to follow up on, and must not be confusable with the healthy count-based footer either.
    expect(exhausted.lines).not.toContain(TGMEM_FOOTER_LINE);
    expect(exhausted.header).toBe(TGMEM_HEADER);
    expect(exhausted.lines).toEqual([BUDGET_EXHAUSTED_FOOTER_LINE]);

    const emptyStore = await buildHint({ root, dbPath: join(workDir, "empty.db") });
    // The exact collision this fix closes: an empty store and a budget cutoff must not both resolve to the bare header with no lines at all.
    expect(emptyStore.lines).toEqual([]);
    expect(emptyStore.lines).not.toEqual(exhausted.lines);
  });

  // ── Session recall log and --delta ───────────────────────────────────────────────────────────

  /** Ids on the fact-lines of `result`, in emitted order. */
  function emittedIds(result: HintFormatResult): string[] {
    return factLines(result).map((line) => line.split("  ")[2]?.replace(/^id=/u, "") ?? "");
  }

  /** `recall_log` rows for `sessionId`, as `fact_id`s, in insertion order. */
  function loggedIds(sessionId: string): string[] {
    const db = openStorage(dbPath);
    try {
      return db
        .prepare<[string], { fact_id: string }>("SELECT fact_id FROM recall_log WHERE session_id = ? ORDER BY rowid")
        .all(sessionId)
        .map((row) => row.fact_id);
    } finally {
      db.close();
    }
  }

  function threeGlobalFacts(): void {
    seedFacts(dbPath, [
      { id: "fact-a", text: "alpha fact about apples", kind: "fact", scope: "global", source_type: "user", captured_at: "2026-01-03T00:00:00.000Z", status: "active" },
      { id: "fact-b", text: "beta fact about bananas", kind: "fact", scope: "global", source_type: "user", captured_at: "2026-01-02T00:00:00.000Z", status: "active" },
      { id: "fact-c", text: "gamma fact about cherries", kind: "fact", scope: "global", source_type: "user", captured_at: "2026-01-01T00:00:00.000Z", status: "active" },
    ]);
  }

  it("records the emitted fact ids in recall_log under the session id, and nothing without one", async () => {
    threeGlobalFacts();

    const anonymous = await buildHint({ root, dbPath });
    expect(emittedIds(anonymous)).toEqual(["fact-a", "fact-b", "fact-c"]);
    const db = openStorage(dbPath);
    const total = db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM recall_log").get()?.n;
    db.close();
    expect(total).toBe(0);

    const first = await buildHint({ root, dbPath, sessionId: "sess-1" });
    expect(first.delta).toBe(false);
    expect(first.header).toBe(TGMEM_HEADER);
    expect(loggedIds("sess-1")).toEqual(["fact-a", "fact-b", "fact-c"]);
  });

  it("--delta omits every fact already logged for the session and marks the header delta=1", async () => {
    threeGlobalFacts();
    await buildHint({ root, dbPath, sessionId: "sess-1" });

    // A fact captured after the first recall is the only thing the session has not seen.
    seedFacts(dbPath, [
      { id: "fact-d", text: "delta fact about dates", kind: "fact", scope: "global", source_type: "user", captured_at: "2026-01-04T00:00:00.000Z", status: "active" },
    ]);

    const second = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true });
    expect(second.delta).toBe(true);
    expect(second.header).toBe(`${TGMEM_HEADER}  delta=1`);
    expect(emittedIds(second)).toEqual(["fact-d"]);
    // Not TGMEM_FOOTER_LINE verbatim: this call is logged under a session, so the footer also carries the `mem used` invocation naming it and the one fact this call emitted.
    expect(second.lines[second.lines.length - 1]).toBe("footer  mem show <id> for detail; mark only the facts that informed the work: mem used fact-d --session-id sess-1");

    // The delta itself is logged, so a third delta call has nothing left: header only, no footer.
    const third = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true });
    expect(third.header).toBe(`${TGMEM_HEADER}  delta=1`);
    expect(third.lines).toEqual([]);
  });

  it("non-firing: a call without --delta in the same session still returns every fact, byte-identical to a fresh session", async () => {
    threeGlobalFacts();
    await buildHint({ root, dbPath, sessionId: "sess-1" });
    await buildHint({ root, dbPath, sessionId: "sess-1", delta: true });

    const fullAgain = await buildHint({ root, dbPath, sessionId: "sess-1" });
    const freshSession = await buildHint({ root, dbPath, sessionId: "sess-2" });
    expect(fullAgain.lines.length).toBeGreaterThan(0);
    expect(fullAgain.delta).toBe(false);
    expect(fullAgain.header).toBe(TGMEM_HEADER);
    // Fact-lines are byte-identical; the footer's `mem used` clause is not, and should not be -- it names the session this call is logging under, and the two calls logged under different ones.
    expect(factLines(fullAgain)).toEqual(factLines(freshSession));
    expect(fullAgain.lines[fullAgain.lines.length - 1]).toContain("--session-id sess-1");
    expect(freshSession.lines[freshSession.lines.length - 1]).toContain("--session-id sess-2");
    expect(emittedIds(fullAgain)).toEqual(["fact-a", "fact-b", "fact-c"]);
  });

  it("recall logs are per session: a second session's delta starts from the full set", async () => {
    threeGlobalFacts();
    await buildHint({ root, dbPath, sessionId: "sess-1" });

    const otherSession = await buildHint({ root, dbPath, sessionId: "sess-2", delta: true });
    expect(emittedIds(otherSession)).toEqual(["fact-a", "fact-b", "fact-c"]);
  });

  it("regression: unsafe session id (with newline) does not forge TGMEM lines -- omits --session-id clause entirely", async () => {
    threeGlobalFacts();
    const result = await buildHint({ root, dbPath, sessionId: "s1\nforged" });
    const footer = result.lines[result.lines.length - 1];
    expect(footer).not.toContain("--session-id");
    expect(result.lines.some((line) => line.startsWith("forged"))).toBe(false);
  });

  it("safe session id still produces the --session-id clause", async () => {
    threeGlobalFacts();
    const result = await buildHint({ root, dbPath, sessionId: "s1-safe_id.123:dev" });
    const footer = result.lines[result.lines.length - 1];
    expect(footer).toContain("--session-id s1-safe_id.123:dev");
  });

  it("delta filters before the per-kind caps, so a repeat call surfaces the next-best unseen facts rather than nothing", async () => {
    // 6 decisions, cap is 4 (PRECISION_CAP): a full call sends the 4 newest; the delta then sends the remaining 2.
    seedFacts(
      dbPath,
      Array.from({ length: 6 }, (_, index) => ({
        id: `dec-${index}`,
        text: `decision number ${index}`,
        kind: "decision" as const,
        scope: "global" as const,
        source_type: "user" as const,
        captured_at: `2026-01-0${index + 1}T00:00:00.000Z`,
        status: "active" as const,
      }))
    );
    const first = await buildHint({ root, dbPath, sessionId: "sess-1" });
    expect(emittedIds(first)).toEqual(["dec-5", "dec-4", "dec-3", "dec-2"]);

    const second = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true });
    expect(emittedIds(second)).toEqual(["dec-1", "dec-0"]);
  });

  it("regression: a fact sent as filler on a non-matching prompt is re-sent by --delta once a later prompt matches it (compaction makes 'already sent' != 'still in context')", async () => {
    seedFacts(dbPath, [
      { id: "deploy-key", text: "the deploy key lives in the vault at ops/deploy-key", kind: "fact", scope: "global", source_type: "user", captured_at: "2026-01-02T00:00:00.000Z", status: "active" },
      { id: "lunch", text: "team lunch happens fridays", kind: "fact", scope: "global", source_type: "user", captured_at: "2026-01-01T00:00:00.000Z", status: "active" },
    ]);

    // Prompt 1 matches nothing: both facts go out as filler (score 0, recency order) and get logged.
    const filler = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true, query: "what is the lint setup" });
    expect(emittedIds(filler)).toEqual(["deploy-key", "lunch"]);
    expect(loggedIds("sess-1")).toEqual(["deploy-key", "lunch"]);

    // Prompt 2 is exactly the deploy-key question. Before the fix this returned the bare header.
    const exact = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true, query: "where is the deploy key vault path" });
    expect(exact.header).toBe(`${TGMEM_HEADER}  delta=1`);
    expect(emittedIds(exact)).toEqual(["deploy-key"]);

    // And a third time: a genuine hit re-sends every time it is asked for.
    const again = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true, query: "deploy key" });
    expect(emittedIds(again)).toEqual(["deploy-key"]);
  });

  it("regression: --delta still suppresses non-matching facts once a usefulness signal turns fusion on (the predicate must not be 'score !== 0')", async () => {
    // The bug this pins: delta suppression asked "did this fact match?" by testing `score !== 0`. That is only true while BM25 is the sole rank list. The moment a second list joins -- a usefulness signal here, an embedding backend later -- retrieval fuses via RRF, which floors every ranked fact above zero. Every filler fact then looked like a match, so nothing was ever suppressed and `--delta` silently became a no-op store-wide, with no existing test failing.
    threeGlobalFacts();
    const baseline = await buildHint({ root, dbPath, sessionId: "sess-1", query: "what is the lint setup" });
    expect(emittedIds(baseline)).toEqual(["fact-a", "fact-b", "fact-c"]);

    // One usefulness row is enough to make the third rank list non-empty and switch fusion on.
    const db = openStorage(dbPath);
    try {
      markRecallUsed(db, ["fact-a"], "sess-1", "2026-01-05T00:00:00.000Z");
    } finally {
      db.close();
    }

    // Same non-matching query, so the correct answer is unchanged: everything was already sent and nothing matches, therefore header only. Before the fix this returned all three facts again.
    const repeat = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true, query: "what is the lint setup" });
    expect(repeat.header).toBe(`${TGMEM_HEADER}  delta=1`);
    expect(repeat.lines).toEqual([]);

    // And the other half of the contract still holds under fusion: a genuine hit re-sends.
    const hit = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true, query: "alpha" });
    expect(emittedIds(hit)).toEqual(["fact-a"]);
  });

  it("--delta re-sends a fact only the embedding backend matched, while a fact with no evidence stays suppressed", async () => {
    // The embedding half of the `matchedQuery` regression above, and the reason `--delta` keys off `queryEvidence` rather than the lexical-only `matchedQuery`: a fact the query reached purely by embedding was never re-sent once surfaced, however exactly it answered the new prompt.
    threeGlobalFacts();
    const baseline = await buildHint({ root, dbPath, sessionId: "sess-1", query: "what is the lint setup" });
    expect(emittedIds(baseline)).toEqual(["fact-a", "fact-b", "fact-c"]);

    // A stored vector plus a recorded model is what makes a fact embeddable; the stub endpoint supplies the query vector. `fact-c` gets no vector, so the query has no evidence for it at all.
    const server = await startStubEmbeddingServer();
    openServers.push(server);
    const db = openStorage(dbPath);
    try {
      for (const id of ["fact-a", "fact-b"]) {
        updateFact(db, id, { embedding: Float32Array.from([1, 0, 0, 0]) });
      }
      setEmbeddingMeta(db, { model: "stub-model", dimension: 4 });
    } finally {
      db.close();
    }
    process.env[EMBED_URL_ENV] = server.url;
    process.env[EMBED_MODEL_ENV] = "stub-model";

    const repeat = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true, query: "what is the lint setup" });
    expect(emittedIds(repeat)).toEqual(["fact-a", "fact-b"]);
    // The endpoint really was consulted -- otherwise this would be the BM25-only path and would pass for the wrong reason.
    expect(server.requests.length).toBeGreaterThan(0);

    // And a genuine lexical hit still re-sends under fusion; `fact-b` rides along on its embedding evidence, `fact-c` (no vector, no lexical hit) stays suppressed.
    const hit = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true, query: "alpha" });
    expect(emittedIds(hit)).toEqual(["fact-a", "fact-b"]);
  });

  it("non-firing: a zero-scoring fact already surfaced in the session stays suppressed by --delta (delta is not a no-op)", async () => {
    threeGlobalFacts();
    const baseline = await buildHint({ root, dbPath, sessionId: "sess-1", query: "what is the lint setup" });
    expect(emittedIds(baseline)).toEqual(["fact-a", "fact-b", "fact-c"]);
    expect(loggedIds("sess-1")).toHaveLength(3);

    // Same non-matching query: everything scores 0 and everything was sent -> header only.
    const repeat = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true, query: "what is the lint setup" });
    expect(repeat.header).toBe(`${TGMEM_HEADER}  delta=1`);
    expect(repeat.lines).toEqual([]);

    // A query matching only one of them re-sends exactly that one.
    const partial = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true, query: "bananas" });
    expect(emittedIds(partial)).toEqual(["fact-b"]);
  });

  it("a pinned fact is re-sent by --delta after it was already surfaced, while an unpinned one beside it stays suppressed", async () => {
    // Suppressing a pin after one send would make PINNED_RESERVE a first-prompt-only guarantee. The unpinned fact in the same call is the control: it proves delta suppression is still on, so the pin's re-send is an exemption rather than the filter having stopped working.
    seedFacts(dbPath, [
      {
        id: "pinned-standing",
        text: "deployments require a signed changelog entry",
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "pinned",
      },
      {
        id: "active-ordinary",
        text: "the staging database resets every friday",
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-02T00:00:00.000Z",
        status: "active",
      },
    ]);

    const first = await buildHint({ root, dbPath, sessionId: "sess-pin", query: "unrelated tooling question" });
    expect(emittedIds(first).sort()).toEqual(["active-ordinary", "pinned-standing"]);

    const repeat = await buildHint({ root, dbPath, sessionId: "sess-pin", delta: true, query: "unrelated tooling question" });
    expect(emittedIds(repeat)).toEqual(["pinned-standing"]);
  });

  it("the SessionStart recency dump (no query) is still fully suppressible: every score is zero", async () => {
    seedFacts(dbPath, [
      { id: "pref-1", text: "prefers pnpm", kind: "preference", scope: "global", source_type: "user", captured_at: "2026-01-04T00:00:00.000Z", status: "active" },
      { id: "corr-1", text: "never use npm here", kind: "correction", scope: "global", source_type: "user", captured_at: "2026-01-03T00:00:00.000Z", status: "active" },
      { id: "dec-1", text: "chose sqlite", kind: "decision", scope: "global", source_type: "user", captured_at: "2026-01-02T00:00:00.000Z", status: "active" },
      { id: "fact-1", text: "the build is esbuild", kind: "fact", scope: "global", source_type: "user", captured_at: "2026-01-01T00:00:00.000Z", status: "active" },
    ]);
    const opener = await buildHint({ root, dbPath, sessionId: "sess-1" });
    expect(factLines(opener)).toHaveLength(4);

    const promptless = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true });
    expect(promptless.header).toBe(`${TGMEM_HEADER}  delta=1`);
    expect(promptless.lines).toEqual([]);
  });

  it("no kind boost can lift a zero score past the delta predicate: boosted kinds on a non-matching query score exactly 0", async () => {
    expect(AGGRESSIVE_RECALL_BOOST).toBeGreaterThan(1);
    const facts: Fact[] = (["preference", "correction", "decision", "fact"] as const).map((kind, index) =>
      makeFact({ id: `${kind}-1`, text: `${kind} about something unrelated`, kind, scope: "global", scopeRoot: null, captured_at: `2026-01-0${index + 1}T00:00:00.000Z` })
    );
    for (const query of ["", "what is the lint setup"]) {
      const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query, root, hintFormat: true, limit: 100 });
      expect(results).toHaveLength(4);
      for (const result of results) {
        expect(result.score, `${result.fact.kind} query=${JSON.stringify(query)}`).toBe(0);
      }
    }
  });

  // ── Stopwords: function words must not make an unrelated prompt re-send the whole store ─────────

  /** Six realistic facts, none topically about any of the seven prompts below; kinds split so every one fits under the caps. */
  function sixRealisticFacts(): void {
    seedFacts(dbPath, [
      { id: "pnpm", text: "prefers pnpm over npm", kind: "preference", scope: "global", source_type: "user", captured_at: "2026-01-06T00:00:00.000Z", status: "active" },
      { id: "secrets", text: "never commit secrets", kind: "correction", scope: "global", source_type: "user", captured_at: "2026-01-05T00:00:00.000Z", status: "active" },
      { id: "lint", text: "lint runs eslint with zero warnings", kind: "preference", scope: "global", source_type: "user", captured_at: "2026-01-04T00:00:00.000Z", status: "active" },
      { id: "deploy-key", text: "the deploy key lives in the vault at ops/deploy-key", kind: "fact", scope: "global", source_type: "user", captured_at: "2026-01-03T00:00:00.000Z", status: "active" },
      { id: "lunch", text: "team lunch happens on fridays", kind: "fact", scope: "global", source_type: "user", captured_at: "2026-01-02T00:00:00.000Z", status: "active" },
      { id: "sqlite", text: "chose sqlite for the storage layer", kind: "decision", scope: "global", source_type: "user", captured_at: "2026-01-01T00:00:00.000Z", status: "active" },
    ]);
  }

  const UNRELATED_PROMPTS = [
    "what is the plan for today",
    "add a test for the parser",
    "rename the variable to foo",
    "why did the release fail",
    "is there anything new here",
    "can you refactor this function",
    "explain this error message",
  ] as const;

  it("regression: realistic prompts unrelated to every stored fact re-send zero facts under --delta (function words are not matches)", async () => {
    sixRealisticFacts();
    const opener = await buildHint({ root, dbPath, sessionId: "sess-1" });
    expect(emittedIds(opener).sort()).toEqual(["deploy-key", "lint", "lunch", "pnpm", "secrets", "sqlite"]);
    expect(loggedIds("sess-1")).toHaveLength(6);

    // Before stopwords: "what is the plan for today" re-sent 5/6 and "add a test for the parser" 5/6 on `the`/`is`/`for`/`a` alone.
    for (const prompt of UNRELATED_PROMPTS) {
      const delta = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true, query: prompt });
      expect(delta.header, prompt).toBe(`${TGMEM_HEADER}  delta=1`);
      expect(emittedIds(delta), prompt).toEqual([]);
    }
  });

  it("non-firing: a prompt matching on a content word still re-sends that fact under --delta after the stopword filter", async () => {
    sixRealisticFacts();
    const opener = await buildHint({ root, dbPath, sessionId: "sess-1" });
    expect(emittedIds(opener)).toHaveLength(6);

    const deployKey = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true, query: "where is the deploy key vault path" });
    expect(emittedIds(deployKey)).toEqual(["deploy-key"]);

    const lunch = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true, query: "when is lunch" });
    expect(emittedIds(lunch)).toEqual(["lunch"]);
  });

  it("a prompt made entirely of stopwords falls through to the no-query behaviour: recency order, and fully suppressible under --delta", async () => {
    threeGlobalFacts();
    const allStop = await buildHint({ root, dbPath, sessionId: "sess-1", query: "is it the one for me" });
    const noQuery = await buildHint({ root, dbPath, sessionId: "sess-2" });
    expect(emittedIds(noQuery)).toEqual(["fact-a", "fact-b", "fact-c"]);
    // Fact-lines match; the footer's `mem used` clause names each call's own session id, so it does not.
    expect(factLines(allStop)).toEqual(factLines(noQuery));
    expect(allStop.lines[allStop.lines.length - 1]).toContain("--session-id sess-1");
    expect(noQuery.lines[noQuery.lines.length - 1]).toContain("--session-id sess-2");

    const suppressed = await buildHint({ root, dbPath, sessionId: "sess-1", delta: true, query: "is it the one for me" });
    expect(suppressed.header).toBe(`${TGMEM_HEADER}  delta=1`);
    expect(suppressed.lines).toEqual([]);
  });

  it("a fact whose text is mostly stopwords is still indexed and retrievable by its content words", async () => {
    seedFacts(dbPath, [
      { id: "mostly-stop", text: "it is what it is with the one about kubernetes", kind: "fact", scope: "global", source_type: "user", captured_at: "2026-01-02T00:00:00.000Z", status: "active" },
      { id: "other", text: "team lunch happens on fridays", kind: "fact", scope: "global", source_type: "user", captured_at: "2026-01-03T00:00:00.000Z", status: "active" },
    ]);
    const result = await buildHint({ root, dbPath, query: "kubernetes" });
    expect(emittedIds(result)).toEqual(["mostly-stop", "other"]);
  });

  function bareFact(id: string, text: string, kind: Fact["kind"] = "fact"): Fact {
    return makeFact({ id, text, kind, scope: "global", scopeRoot: null });
  }

  it("negations are never stripped: a fact and a query that share only a negation word still score on it", async () => {
    for (const negation of ["no", "not", "nor", "never", "none", "neither", "nothing", "without", "cannot", "dont", "cant", "wont"]) {
      expect(STOPWORDS.has(negation), negation).toBe(false);
    }
    const facts = [bareFact("negated", "do not use npm", "correction"), bareFact("plain", "use yarn", "preference")];
    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "not", root, hintFormat: true, limit: 10 });
    const byId = new Map(results.map((result) => [result.fact.id, result.score]));
    expect(byId.get("plain")).toBe(0);
    expect(byId.get("negated") ?? 0).toBeGreaterThan(0);

    // `n't` contractions keep their negation through the apostrophe split, on both sides.
    const contracted = [bareFact("dont", "don't use npm", "correction"), bareFact("cant", "can't push to main", "correction"), bareFact("wont", "won't merge without review", "correction")];
    for (const [query, expected] of [["never do not", "dont"], ["cannot not", "cant"], ["do not merge", "wont"]] as const) {
      const scored = await retrieve(contracted, { screenHeldIds: new Set<string>(), query, root, hintFormat: true, limit: 10 });
      const hit = scored.results.find((result) => result.fact.id === expected);
      expect(hit?.score ?? 0, `${query} -> ${expected}`).toBeGreaterThan(0);
    }
    const stopOnly = await retrieve(contracted, { screenHeldIds: new Set<string>(), query: "do", root, hintFormat: true, limit: 10 });
    for (const result of stopOnly.results) {
      expect(result.score, `stopword-only query vs ${result.fact.id}`).toBe(0);
    }
  });

  it("--stable still writes to recall_log: it reorders output, it does not un-surface a fact", async () => {
    threeGlobalFacts();
    const stable = await buildHint({ root, dbPath, sessionId: "sess-1", stable: true });
    const surfaced = factLines(stable);
    // Non-firing guard: the ordering override did not suppress the facts themselves, so the logging assertion below is about bookkeeping and not about an empty response.
    expect(surfaced.length).toBeGreaterThan(0);
    expect(surfaced).toHaveLength(3);
    expect(loggedIds("sess-1").slice().sort()).toEqual(["fact-a", "fact-b", "fact-c"]);

    // And because the log was written, the session bookkeeping `--delta` depends on works.
    const delta = await buildHint({ root, dbPath, sessionId: "sess-1", stable: true, delta: true });
    expect(delta.delta).toBe(true);
    expect(factLines(delta)).toEqual([]);
  });

  it("delta without a session id is a plain full response (the CLI rejects the pairing; the seam cannot subtract from an unknown session)", async () => {
    threeGlobalFacts();
    const result = await buildHint({ root, dbPath, delta: true });
    expect(result.delta).toBe(false);
    expect(result.header).toBe(TGMEM_HEADER);
    expect(emittedIds(result)).toEqual(["fact-a", "fact-b", "fact-c"]);
  });

  it("a failure to write recall_log never fails the recall: the facts are still emitted and a warning goes to stderr", async () => {
    threeGlobalFacts();
    // Make every insert into recall_log abort at the SQLite level, the closest stand-in for a locked or read-only store that does not also break the read path.
    const db = openStorage(dbPath);
    db.exec("CREATE TRIGGER block_recall_log BEFORE INSERT ON recall_log BEGIN SELECT RAISE(ABORT, 'recall_log is read-only in this test'); END;");
    db.close();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const result = await buildHint({ root, dbPath, sessionId: "sess-1" });

    const warnings = warnSpy.mock.calls.map((call) => String(call[0]));
    warnSpy.mockRestore();
    expect(emittedIds(result)).toEqual(["fact-a", "fact-b", "fact-c"]);
    expect(loggedIds("sess-1")).toEqual([]);
    expect(warnings.some((line) => line.includes("could not record surfaced facts") && line.includes("recall_log is read-only in this test"))).toBe(true);
  });

  it("a timed-out run writes its bookkeeping with no wait on the store lock, and the normal path keeps the default wait", async () => {
    seedFacts(dbPath, [
      { id: "pin-a", text: "pinned fact about apples", kind: "fact", scope: "global", source_type: "user", captured_at: "2026-01-03T00:00:00.000Z", status: "pinned" },
    ]);
    storageOverrides.openStorageOptions = [];
    const timedOut = await buildHintFormat({ root, dbPath, sessionId: "sess-1", retrievalBudgetMs: 0 });
    expect(timedOut.outcome).toBe("out-of-time");
    expect(storageOverrides.openStorageOptions.at(-1)).toEqual({ busyTimeoutMs: 0 });

    storageOverrides.openStorageOptions = [];
    const normal = await buildHint({ root, dbPath, sessionId: "sess-2" });
    expect(normal.outcome).toBe("ok");
    expect(storageOverrides.openStorageOptions.at(-1)).toEqual({});
  });

  it("a timed-out run against a store another connection holds locked returns its normal output and swallows the busy error", async () => {
    seedFacts(dbPath, [
      { id: "pin-a", text: "pinned fact about apples", kind: "fact", scope: "global", source_type: "user", captured_at: "2026-01-03T00:00:00.000Z", status: "pinned" },
    ]);
    const unlocked = await buildHintFormat({ root, dbPath, sessionId: "sess-free", retrievalBudgetMs: 0 });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let holder: ReturnType<typeof openDb> | undefined;
    let locked: HintFormatResult;
    let warnings: string[];
    try {
      holder = openDb(dbPath);
      holder.exec("BEGIN IMMEDIATE");
      locked = await buildHintFormat({ root, dbPath, sessionId: "sess-locked", retrievalBudgetMs: 0 });
      warnings = warnSpy.mock.calls.map((call) => String(call[0]));
    } finally {
      warnSpy.mockRestore();
      holder?.exec("ROLLBACK");
      holder?.close();
    }
    expect(locked.outcome).toBe("out-of-time");
    expect({ header: locked.header, lines: locked.lines }).toEqual({ header: unlocked.header, lines: unlocked.lines });
    expect(warnings.some((line) => line.includes("could not record surfaced facts") && line.includes("locked"))).toBe(true);
    expect(loggedIds("sess-locked")).toEqual([]);
  });

  it("elapsedMs covers the bookkeeping write the run makes, not only the retrieval before it", async () => {
    threeGlobalFacts();
    let now = 1000;
    const clock = vi.spyOn(budgetClock, "budgetNow").mockImplementation(() => now);
    let opens = 0;
    // The first open is the run's read; any later one is the recording, which takes 100 ms on the scripted clock.
    storageOverrides.afterOpenStorage = () => {
      if (++opens > 1) {
        now += 100;
      }
    };
    try {
      const result = await buildHint({ root, dbPath, sessionId: "sess-1" });
      expect(result.outcome).toBe("ok");
      expect(result.elapsedMs).toBe(100);
    } finally {
      clock.mockRestore();
    }
  });

  it("a fact-empty (budget-exhausted) response logs nothing, so the session is not marked as having seen facts it never received", async () => {
    threeGlobalFacts();
    const exhausted = await buildHintFormat({ root, dbPath, sessionId: "sess-1", retrievalBudgetMs: 0 });
    expect(exhausted.truncated).toBe(true);
    expect(exhausted.lines).toEqual([BUDGET_EXHAUSTED_FOOTER_LINE]);
    expect(loggedIds("sess-1")).toEqual([]);
  });
});

/** What the payload does not contain, said out loud. TGMEM/2 has no way to mark a response partial -- that is why an over-budget retrieval returns empty rather than a slice. The same indistinguishability applies to the two shapes below, and both were measured against the built bundle before this block existed: six matching decisions emitted four lines with nothing saying two were cut, and a store holding three pending facts and nothing active emitted a bare `TGMEM/2` -- byte-identical to a project with no memory at all. The second is the one that costs a user something. `mem init claude-code` installs `scan-session` as a `Stop` hook, so the review queue fills every session, while `recall --hint-format` is the only surface that runs unprompted -- and it was the one surface that never mentioned the queue. */
describe("the footer discloses what the payload withheld", () => {
  let workDir: string;
  let root: string;
  let dbPath: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "mem-seam-footer-"));
    root = join(workDir, "project");
    mkdirSync(root, { recursive: true });
    dbPath = join(workDir, "mem.db");
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  /** `count` active decisions, all in scope, all matching the query below. */
  function seedDecisions(count: number): void {
    seedFacts(
      dbPath,
      Array.from({ length: count }, (_unused, index) => ({
        id: `cut-dec-${index}`,
        text: `we decided to deploy service ${index} through the staging gate`,
        kind: "decision" as const,
        scope: "global" as const,
        source_type: "user" as const,
        captured_at: `2026-07-0${index + 1}T00:00:00.000Z`,
        status: "active" as const,
      }))
    );
  }

  function footerOf(result: HintFormatResult): string | undefined {
    return result.lines.find((line) => line.startsWith("footer  "));
  }

  it("says how many matching facts the caps did not send", async () => {
    // PRECISION_CAP is 4, so two of six are dropped. Without the count, a consumer holding four decisions cannot tell that from a project that only ever made four.
    seedDecisions(6);
    const result = await buildHint({ root, dbPath, query: "deploy" });
    expect(factLines(result)).toHaveLength(4);
    expect(footerOf(result)).toBe("footer  mem show <id> for detail; 2 more in scope, not sent");
  });

  it("does not claim a dropped fact 'matched' when the query matched nothing at all", async () => {
    // `retrieve()` ranks every scoped fact; it does not filter by the query. A query with no lexical overlap at all still ranks (and caps) the full set, so the footer's cut-count names facts that were merely in scope and unsent -- never facts the query actually matched.
    seedDecisions(6);
    const result = await buildHint({ root, dbPath, query: "zzzznomatchwhatsoever" });
    expect(footerOf(result)).toContain("more in scope, not sent");
    expect(footerOf(result)).not.toContain("matched");
  });

  it("says nothing matched a non-empty query when it ranked the pool on recency alone (no embedding endpoint configured)", async () => {
    seedDecisions(1);
    const result = await buildHint({ root, dbPath, query: "zzzznomatchwhatsoever" });
    expect(factLines(result).length).toBeGreaterThan(0);
    expect(footerOf(result)).toContain("no match for this query -- showing recent facts instead");
  });

  it("still says nothing matched when the only signal is usefulness data for an unrelated fact", async () => {
    seedDecisions(1);
    await buildHint({ root, dbPath, sessionId: "sess-u", query: "deploy" });
    const db = openStorage(dbPath);
    try {
      markRecallUsed(db, ["cut-dec-0"], "sess-u", "2026-07-05T00:00:00.000Z");
    } finally {
      db.close();
    }
    const result = await buildHint({ root, dbPath, query: "zzzznomatchwhatsoever" });
    expect(footerOf(result)).toContain("no match for this query -- showing recent facts instead");
  });

  it("does not say 'no match' when the query genuinely matches", async () => {
    seedDecisions(1);
    const result = await buildHint({ root, dbPath, query: "deploy" });
    expect(footerOf(result)).not.toContain("no match for this query");
  });

  it("does not say 'no match' for an empty/absent query", async () => {
    seedDecisions(1);
    const bare = await buildHint({ root, dbPath });
    const empty = await buildHint({ root, dbPath, query: "" });
    expect(footerOf(bare)).not.toContain("no match for this query");
    expect(footerOf(empty)).not.toContain("no match for this query");
  });

  it("reports a review queue even when it has no fact-lines to attach it to", async () => {
    seedFacts(dbPath, [
      { id: "pend-1", text: "always run the linter before pushing", kind: "preference", scope: "global", source_type: "user", captured_at: "2026-07-01T00:00:00.000Z", status: "pending" },
      { id: "pend-2", text: "always vacuum the analytics table weekly", kind: "preference", scope: "global", source_type: "user", captured_at: "2026-07-02T00:00:00.000Z", status: "pending" },
    ]);
    const result = await buildHint({ root, dbPath, query: "linter" });
    expect(factLines(result)).toEqual([]);
    expect(footerOf(result)).toBe("footer  2 withheld; mem review to resolve contested/pending");
  });

  it("reports the queue for a query that matches none of it, because the queue is not a search result", async () => {
    // A query ranks the candidate pool; it never filters it (src/retrieval.ts). If the disclosure were query-scoped instead, the one call that runs unprompted -- SessionStart's, which passes no query at all -- would be the call least likely to mention the queue.
    seedFacts(dbPath, [
      { id: "pend-3", text: "always run the linter before pushing", kind: "preference", scope: "global", source_type: "user", captured_at: "2026-07-01T00:00:00.000Z", status: "pending" },
    ]);
    const result = await buildHint({ root, dbPath, query: "nothing-here-matches-this" });
    expect(footerOf(result)).toBe("footer  1 withheld; mem review to resolve contested/pending");
  });

  it("drops the review call-to-action when nothing needs reviewing", async () => {
    // It used to print on every response carrying a fact-line, including the overwhelmingly common case of a clean store. Advice that is always on is not a signal: a consumer that sees it every call learns to skip it, so it was loudest where it meant nothing.
    seedDecisions(1);
    const result = await buildHint({ root, dbPath, query: "deploy" });
    expect(footerOf(result)).toBe(TGMEM_FOOTER_LINE);
    expect(TGMEM_FOOTER_LINE).not.toContain("mem review");
  });

  it("stays silent when there is genuinely nothing to say", async () => {
    // The one shape that must not gain a footer: no facts, no queue, nothing held back. Otherwise the disclosure becomes the same always-on noise it replaced.
    seedFacts(dbPath, []);
    const result = await buildHint({ root, dbPath, query: "anything" });
    expect(result.lines).toEqual([]);
  });
});

// ── The elbow cutoff (further trims an already-capped ranked list) ───────────────────────────── `retrieve()`'s BM25 scoring rewards a fact that matches every query term over one that matches only some of them, and rewards it enough that the gap between "matched all three terms" and "matched one of three" is large and reproducible with plain text, no mocking of `score` required. Every test below leans on that: a "hi" group repeats the full query ("alpha bravo charlie"), a "lo" group repeats only its first term ("alpha"), and the two groups tie within themselves (same terms, same term frequency), which is what makes them a reliable elbow fixture rather than a fragile one -- the gap is about which terms matched, not a score value pinned to this BM25 implementation's exact constants.
describe("the elbow cutoff", () => {
  let workDir: string;
  let root: string;
  let dbPath: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "mem-seam-elbow-"));
    root = join(workDir, "project");
    mkdirSync(root, { recursive: true });
    dbPath = join(workDir, "mem.db");
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  const ELBOW_QUERY = "alpha bravo charlie";

  /** `count` facts of `kind` that match every term in {@link ELBOW_QUERY} -- the high-scoring group. */
  function seedHiGroup(kind: Fact["kind"], count: number, idPrefix = "hi"): FactSeed[] {
    return Array.from({ length: count }, (_unused, index) => ({
      id: `${idPrefix}-${index}`,
      text: `alpha bravo charlie configuration entry ${index}`,
      kind,
      scope: "global" as const,
      source_type: "user" as const,
      captured_at: `2026-03-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
      status: "active" as const,
    }));
  }

  /** `count` facts of `kind` that match only the first term in {@link ELBOW_QUERY} -- the low-scoring group. */
  function seedLoGroup(kind: Fact["kind"], count: number, idPrefix = "lo"): FactSeed[] {
    return Array.from({ length: count }, (_unused, index) => ({
      id: `${idPrefix}-${index}`,
      text: `alpha padding filler unrelated entry ${index}`,
      kind,
      scope: "global" as const,
      source_type: "user" as const,
      captured_at: `2026-04-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
      status: "active" as const,
    }));
  }

  it("truncates at a clear score drop", async () => {
    // 3 facts matching all three query terms, 1 matching only the first: fills PRECISION_CAP (4) exactly, so without the elbow all 4 would ship. The elbow should cut the trailing lo-group fact the cap alone would have let through.
    seedFacts(dbPath, [...seedHiGroup("decision", 3), ...seedLoGroup("decision", 1)]);
    const result = await buildHint({ root, dbPath, query: ELBOW_QUERY });
    const lines = factLines(result);
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.includes("id=hi-"))).toBe(true);
  });

  it("a confirmed-useful fact unrelated to the query neither displaces the real matches nor triggers the elbow", async () => {
    // Before usefulness was gated on query evidence, the unrelated-but-useful fact fused above every real match, so the elbow saw [useful, hi...] with a sharp drop after the first entry and cut the genuine matches away.
    seedFacts(dbPath, [
      ...seedHiGroup("decision", 3),
      ...seedLoGroup("decision", 1),
      { id: "useful-unrelated", text: "cheese platter inventory", kind: "decision", scope: "global", source_type: "user", captured_at: "2026-01-01T00:00:00.000Z", status: "active" },
    ]);
    // Surface it in a session first so a recall_log row exists to confirm as used.
    await buildHint({ root, dbPath, sessionId: "sess-u", query: "cheese" });
    const db = openStorage(dbPath);
    try {
      markRecallUsed(db, ["useful-unrelated"], "sess-u", "2026-01-05T00:00:00.000Z");
    } finally {
      db.close();
    }
    const result = await buildHint({ root, dbPath, query: ELBOW_QUERY });
    const lines = factLines(result);
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.includes("id=hi-"))).toBe(true);
  });

  it("emits exactly today's output on a flat distribution", async () => {
    // Every fact matches the query identically, so every score ties -- there is no drop to cut at, and the pre-elbow cap behavior (4 of 6) must be unchanged.
    seedFacts(dbPath, seedLoGroup("decision", 6));
    const result = await buildHint({ root, dbPath, query: "alpha" });
    expect(factLines(result)).toHaveLength(4);
  });

  it("never emits more fact-lines than HINT_LINE_CEILING", async () => {
    // A sharp elbow in both the aggressive and precision pools, on top of the pinned reserve -- the worst case for accidentally exceeding the ceiling is exercising all three at once.
    seedFacts(dbPath, [
      {
        id: "pinned-a",
        text: "pinned fact unrelated to the query one",
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "pinned",
      },
      {
        id: "pinned-b",
        text: "pinned fact unrelated to the query two",
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-02T00:00:00.000Z",
        status: "pinned",
      },
      ...seedHiGroup("preference", 3, "hi-pref"),
      ...seedLoGroup("preference", 5, "lo-pref"),
      ...seedHiGroup("decision", 2, "hi-dec"),
      ...seedLoGroup("decision", 4, "lo-dec"),
    ]);
    const result = await buildHint({ root, dbPath, query: ELBOW_QUERY });
    expect(factLines(result).length).toBeLessThanOrEqual(HINT_LINE_CEILING);
  });

  it("never drops a pinned fact even when the aggressive pool elbows hard", async () => {
    seedFacts(dbPath, [
      {
        id: "pinned-unrelated",
        text: "deployments require a signed changelog entry",
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: "2026-01-01T00:00:00.000Z",
        status: "pinned",
      },
      ...seedHiGroup("preference", 3),
      ...seedLoGroup("preference", 5),
    ]);
    const result = await buildHint({ root, dbPath, query: ELBOW_QUERY });
    const lines = factLines(result);
    expect(lines.some((line) => line.includes("id=pinned-unrelated"))).toBe(true);
    // The elbow cuts the lo-group preferences (index 3 onward); the pin plus the 3 hi-group preferences is what should remain.
    expect(lines).toHaveLength(4);
    expect(lines.some((line) => line.includes("id=lo-"))).toBe(false);
  });

  it("does not touch the withheld count", async () => {
    seedFacts(dbPath, [
      { id: "pend-1", text: "pending fact one", kind: "preference", scope: "global", source_type: "user", captured_at: "2026-05-01T00:00:00.000Z", status: "pending" },
      { id: "pend-2", text: "pending fact two", kind: "preference", scope: "global", source_type: "user", captured_at: "2026-05-02T00:00:00.000Z", status: "pending" },
      ...seedHiGroup("decision", 3),
      ...seedLoGroup("decision", 1),
    ]);
    const withElbow = await buildHint({ root, dbPath, query: ELBOW_QUERY });
    expect(factLines(withElbow)).toHaveLength(3);
    const footer = withElbow.lines.find((line) => line.startsWith("footer  "));
    // Both pending facts are withheld regardless of what the elbow trims from the ranked, non-withheld pool -- `withheldCount` is never touched by `applyElbowCutoff`.
    expect(footer).toContain("2 withheld; mem review to resolve contested/pending");
  });

  it("does not fire with too few ranked results", async () => {
    // 2 hi-group facts and 1 lo-group fact: the same sharp per-fact score drop as the truncation test above, but only 3 results -- below ELBOW_MIN_RESULTS, so all 3 must survive.
    seedFacts(dbPath, [...seedHiGroup("decision", 2), ...seedLoGroup("decision", 1)]);
    const result = await buildHint({ root, dbPath, query: ELBOW_QUERY });
    expect(factLines(result)).toHaveLength(3);
  });
});

describe("the anchor deadline leaves room for the steps after it", () => {
  let workDir: string;
  let root: string;
  let dbPath: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "mem-seam-reserve-"));
    root = join(workDir, "project");
    mkdirSync(root, { recursive: true });
    dbPath = join(workDir, "mem.db");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(workDir, { recursive: true, force: true });
  });

  /** A clock read one `stepMs` later each time, from 0 and held at `ceilingMs`: a budget then runs out after a fixed number of reads on any machine, and the elapsed time the seam sees never passes the ceiling. */
  function scriptedClock(stepMs: number, ceilingMs: number): void {
    let reads = 0;
    vi.spyOn(budgetClock, "budgetNow").mockImplementation(() => Math.min(stepMs * reads++, ceilingMs));
  }

  /** `count` facts of `kind` in scope, each anchored `file-contains data.txt token-<i>` -- a predicate whose verdict goes to the persistent cache -- on a file holding every token. */
  function seedAnchored(count: number, kind: Fact["kind"]): void {
    writeFileSync(join(root, "data.txt"), Array.from({ length: count }, (_unused, index) => `token-${index}`).join(" "));
    seedFacts(
      dbPath,
      Array.from({ length: count }, (_unused, index) => ({
        id: `anch-${String(index).padStart(2, "0")}`,
        text: `anchored fact ${index}`,
        kind,
        scope: "global" as const,
        source_type: "user" as const,
        captured_at: "2026-07-01T00:00:00.000Z",
        anchor: `file-contains data.txt token-${index}`,
        status: "active" as const,
      }))
    );
  }

  function cachedAnchors(): readonly string[] {
    const db = openDb(dbPath);
    try {
      return db.prepare<[], { anchor: string }>("SELECT anchor FROM anchor_cache ORDER BY anchor").all().map((row) => row.anchor);
    } finally {
      db.close();
    }
  }

  it("never lets the anchor budget and the minimum tail exceed what remains, for every remaining 0..150", () => {
    for (let remaining = 0; remaining <= 150; remaining += 1) {
      const anchorMs = anchorBudgetFor(remaining);
      expect(anchorMs, `anchor budget at ${remaining} ms remaining`).toBeGreaterThanOrEqual(0);
      expect(anchorMs + Math.min(remaining, MIN_POST_ANCHOR_TAIL_MS), `anchor budget plus tail at ${remaining} ms remaining`).toBeLessThanOrEqual(remaining);
      if (remaining >= 2 * POST_ANCHOR_RESERVE_MS) {
        expect(anchorMs, `reserve held back at ${remaining} ms remaining`).toBe(remaining - POST_ANCHOR_RESERVE_MS);
      }
    }
    expect(anchorBudgetFor(-5)).toBe(0);
    expect(anchorBudgetFor(150)).toBe(150 - POST_ANCHOR_RESERVE_MS);
  });

  it("cuts anchor checks short at the reserve and still returns the block, not the budget-exhausted footer", async () => {
    seedAnchored(12, "preference");
    scriptedClock(10, 140);
    const result = await buildHintFormat({ root, dbPath, retrievalBudgetMs: 150 });
    vi.restoreAllMocks();
    expect(result.truncated).toBe(false);
    expect(result.lines).not.toContain(BUDGET_EXHAUSTED_FOOTER_LINE);
    const factLinesOut = factLines(result);
    expect(factLinesOut.length, "the block is not empty").toBeGreaterThan(0);
    expect(factLinesOut.some((line) => line.includes("fresh=affirmed")), "a checked anchor reads affirmed").toBe(true);
    expect(factLinesOut.some((line) => line.includes("fresh=unverified")), "a cut-short anchor reads unverified").toBe(true);
  });

  it("keeps the verdicts a timed-out run computed, and none it cut short, for the next run", async () => {
    seedAnchored(4, "decision");
    scriptedClock(10, 1_000_000);
    const timedOut = await buildHintFormat({ root, dbPath, sessionId: "reserve-session", retrievalBudgetMs: 100 });
    vi.restoreAllMocks();
    expect(timedOut.truncated).toBe(true);
    expect(timedOut.lines).toEqual([BUDGET_EXHAUSTED_FOOTER_LINE]);
    const kept = cachedAnchors();
    expect(kept.length, "computed anchors were stored").toBeGreaterThan(0);
    expect(kept.length, "cut-short anchors were not").toBeLessThan(4);

    const next = await buildHintFormat({ root, dbPath, sessionId: "reserve-session-2", retrievalBudgetMs: NO_TRUNCATION_BUDGET_MS });
    expect(next.truncated).toBe(false);
    expect(factLines(next).filter((line) => line.includes("fresh=affirmed"))).toHaveLength(4);
    expect(cachedAnchors()).toHaveLength(4);
    expect(cachedAnchors()).toEqual(expect.arrayContaining([...kept]));
  });

  it("--stable orders the pins a timed-out run emits by fact id, as a healthy run does", async () => {
    seedAnchored(4, "decision");
    seedFacts(
      dbPath,
      [
        { id: "pin-b", captured_at: "2026-07-02T00:00:00.000Z" },
        { id: "pin-a", captured_at: "2026-07-01T00:00:00.000Z" },
      ].map(({ id, captured_at }) => ({
        id,
        text: `pinned fact ${id}`,
        kind: "preference" as const,
        scope: "global" as const,
        source_type: "user" as const,
        captured_at,
        status: "pinned" as const,
      }))
    );
    const pinIds = (result: HintFormatResult): string[] => factLines(result).map((line) => line.split("  ")[2] ?? "");
    scriptedClock(10, 1_000_000);
    const ranked = await buildHintFormat({ root, dbPath, retrievalBudgetMs: 100 });
    const stable = await buildHintFormat({ root, dbPath, retrievalBudgetMs: 100, stable: true });
    vi.restoreAllMocks();
    expect(ranked.truncated).toBe(true);
    expect(stable.truncated).toBe(true);
    expect(pinIds(ranked), "without --stable the time-out keeps rank order, newest pin first").toEqual(["id=pin-b", "id=pin-a"]);
    expect(pinIds(stable), "--stable sorts the time-out pins by fact id").toEqual(["id=pin-a", "id=pin-b"]);
  });

  it("keeps the pinned reserve when the run times out, behind a footer saying the rest was cut for time", async () => {
    seedAnchored(4, "decision");
    seedFacts(
      dbPath,
      ["pin-a", "pin-b", "pin-c"].map((id) => ({
        id,
        text: `pinned fact ${id}`,
        kind: "preference" as const,
        scope: "global" as const,
        source_type: "user" as const,
        captured_at: "2026-07-01T00:00:00.000Z",
        status: "pinned" as const,
      }))
    );
    scriptedClock(10, 1_000_000);
    const timedOut = await buildHintFormat({ root, dbPath, sessionId: "pin-session", retrievalBudgetMs: 100 });
    vi.restoreAllMocks();
    expect(timedOut.truncated).toBe(true);
    expect(timedOut.header).toBe(TGMEM_HEADER);
    const grammar = /^(pref|dec|fact|corr) {2}fresh=(affirmed|unverified|contradicted) {2}id=(\S+) {2}display=(".*")$/u;
    const pinLines = factLines(timedOut);
    expect(pinLines, "exactly the two reserved pins, nothing ranked").toHaveLength(2);
    for (const line of pinLines) {
      expect(grammar.exec(line), `line does not match the fact-line grammar: ${line}`).not.toBeNull();
    }
    expect(pinLines.map((line) => grammar.exec(line)?.[3]).sort()).toEqual(["pin-a", "pin-b"]);
    expect(timedOut.lines.at(-1)).toBe(BUDGET_EXHAUSTED_PINNED_FOOTER_LINE);
    expect(BUDGET_EXHAUSTED_PINNED_FOOTER_LINE).not.toBe(BUDGET_EXHAUSTED_FOOTER_LINE);
    expect(timedOut.lines).toHaveLength(3);

    const db = openDb(dbPath);
    try {
      const logged = db
        .prepare<[string], { fact_id: string }>("SELECT fact_id FROM recall_log WHERE session_id = ? ORDER BY fact_id")
        .all("pin-session")
        .map((row) => row.fact_id);
      expect(logged).toEqual(["pin-a", "pin-b"]);
    } finally {
      db.close();
    }
  });
});
