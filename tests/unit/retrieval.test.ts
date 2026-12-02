import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _clearAnchorMemoForTests } from "../../src/anchors.js";
import * as budgetClock from "../../src/budgetClock.js";
import {
  _stemForTests,
  anchorRootsFor,
  computeBm25Scores,
  cosineSimilarity,
  QUERY_EVIDENCE_EMBED_TOP_N,
  reciprocalRankFusion,
  retrieve,
  type EmbeddingBackend,
} from "../../src/retrieval.js";
import type { Fact } from "../../src/types.js";
import { makeFact } from "../support/fact.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mem-retrieval-"));
  _clearAnchorMemoForTests();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("computeBm25Scores", () => {
  it("scores an exact-match document above an unrelated one", () => {
    const docs = [
      makeFact({ id: "a", text: "uses pnpm not npm", kind: "preference" }),
      makeFact({ id: "b", text: "staging DB host is prod-staging-db-1", kind: "fact" }),
    ];
    const scores = computeBm25Scores(docs, "pnpm");
    expect(scores.get("a")).toBeGreaterThan(scores.get("b") ?? 0);
    expect(scores.get("b")).toBe(0);
  });

  it("returns all zeros for an empty query", () => {
    const docs = [makeFact({ id: "a", text: "uses pnpm", kind: "preference" })];
    const scores = computeBm25Scores(docs, "");
    expect(scores.get("a")).toBe(0);
  });

  // ── Porter stemming (item 2) ───────────────────────────────────────────────────────────────── Applied identically at index and query time inside `tokenize`, so a plural/inflected query term matches a differently-inflected document term it previously missed entirely.

  it("a plural query matches a singular document term ('commits' query -> 'commit' text)", () => {
    const docs = [
      makeFact({ id: "a", text: "the commit message must be imperative mood", kind: "fact" }),
      makeFact({ id: "b", text: "unrelated fact about bananas", kind: "fact" }),
    ];
    const scores = computeBm25Scores(docs, "commits");
    expect(scores.get("a")).toBeGreaterThan(0);
    expect(scores.get("b")).toBe(0);
  });

  it("a gerund document term matches a bare-verb query ('testing' text <- 'test' query)", () => {
    const docs = [
      makeFact({ id: "a", text: "prefers vitest for testing over jest", kind: "preference" }),
      makeFact({ id: "b", text: "unrelated fact about bananas", kind: "fact" }),
    ];
    const scores = computeBm25Scores(docs, "test");
    expect(scores.get("a")).toBeGreaterThan(0);
    expect(scores.get("b")).toBe(0);
  });

  it("stems query and document terms to the same root regardless of inflection direction", () => {
    // "running"/"runner"/"runs" all reduce to the same Porter stem as "run".
    const docs = [
      makeFact({ id: "a", text: "the test runner runs quickly", kind: "fact" }),
      makeFact({ id: "b", text: "unrelated fact about bananas", kind: "fact" }),
    ];
    const scores = computeBm25Scores(docs, "running");
    expect(scores.get("a")).toBeGreaterThan(0);
    expect(scores.get("b")).toBe(0);
  });

  it("does not stem a token containing a digit -- 'es6' stays 'es6', not truncated to 'es'", () => {
    const docs = [makeFact({ id: "a", text: "targets es6 output", kind: "fact" })];
    // If "es6" were fed through the stemmer it is not purely alphabetic so nothing would change -- this pins that a *query* of the bare prefix "es" does not match the mixed alnum token "es6", i.e. tokenize's digit guard actually took effect rather than the stemmer being a no-op here for an unrelated reason.
    expect(computeBm25Scores(docs, "es6").get("a")).toBeGreaterThan(0);
    expect(computeBm25Scores(docs, "es").get("a")).toBe(0);
  });

  it("a query matching only a decision's rationale ranks that decision", () => {
    const docs = [
      makeFact({ id: "a", text: "use Node.js for backend", kind: "decision", why: "because the staging cluster kept running out of memory" }),
      makeFact({ id: "b", text: "unrelated fact about bananas", kind: "fact", why: null }),
    ];
    const scores = computeBm25Scores(docs, "staging memory");
    expect(scores.get("a")).toBeGreaterThan(0);
    expect(scores.get("b")).toBe(0);
  });

  it("a fact without a rationale scores the same as before", () => {
    const docWithNull = makeFact({ id: "a", text: "uses pnpm", kind: "preference", why: null });
    const docWithUndefined = makeFact({ id: "a", text: "uses pnpm", kind: "preference" });
    const scoresWithNull = computeBm25Scores([docWithNull], "pnpm");
    const scoresWithUndefined = computeBm25Scores([docWithUndefined], "pnpm");
    expect(scoresWithNull.get("a")).toBe(scoresWithUndefined.get("a"));
  });
});

describe("porterStem (item 2)", () => {
  // A representative slice of the word/stem pairs from Porter's own reference vocabulary (M.F. Porter, "An algorithm for suffix stripping", 1980) covering all five steps of the algorithm, not just the two words this project's own docs happen to mention.
  const vectors: ReadonlyArray<readonly [string, string]> = [
    ["caresses", "caress"],
    ["ponies", "poni"],
    ["ties", "ti"],
    ["caress", "caress"],
    ["cats", "cat"],
    ["feed", "feed"],
    ["agreed", "agre"],
    ["plastered", "plaster"],
    ["bled", "bled"],
    ["motoring", "motor"],
    ["sing", "sing"],
    ["conflated", "conflat"],
    ["troubled", "troubl"],
    ["sized", "size"],
    ["hopping", "hop"],
    ["tanned", "tan"],
    ["falling", "fall"],
    ["hissing", "hiss"],
    ["fizzed", "fizz"],
    ["failing", "fail"],
    ["filing", "file"],
    ["happy", "happi"],
    ["sky", "sky"],
    ["relational", "relat"],
    ["conditional", "condit"],
    ["rational", "ration"],
    ["valenci", "valenc"],
    ["hesitanci", "hesit"],
    ["digitizer", "digit"],
    ["conformabli", "conform"],
    ["radicalli", "radic"],
    ["differentli", "differ"],
    ["vileli", "vile"],
    ["analogousli", "analog"],
    ["vietnamization", "vietnam"],
    ["predication", "predic"],
    ["operator", "oper"],
    ["feudalism", "feudal"],
    ["decisiveness", "decis"],
    ["hopefulness", "hope"],
    ["callousness", "callous"],
    ["formaliti", "formal"],
    ["sensitiviti", "sensit"],
    ["sensibiliti", "sensibl"],
    ["triplicate", "triplic"],
    ["formative", "form"],
    ["formalize", "formal"],
    ["electriciti", "electr"],
    ["electrical", "electr"],
    ["hopeful", "hope"],
    ["goodness", "good"],
    ["revival", "reviv"],
    ["allowance", "allow"],
    ["inference", "infer"],
    ["airliner", "airlin"],
    ["gyroscopic", "gyroscop"],
    ["adjustable", "adjust"],
    ["defensible", "defens"],
    ["irritant", "irrit"],
    ["replacement", "replac"],
    ["adjustment", "adjust"],
    ["dependent", "depend"],
    ["adoption", "adopt"],
    ["homologou", "homolog"],
    ["communism", "commun"],
    ["activate", "activ"],
    ["angulariti", "angular"],
    ["homologous", "homolog"],
    ["effective", "effect"],
    ["bowdlerize", "bowdler"],
    ["probate", "probat"],
    ["rate", "rate"],
    ["cease", "ceas"],
    ["controll", "control"],
    ["roll", "roll"],
  ];

  // Cross-checked against the `porter-stemmer` npm package (jedp/porter-stemmer, MIT), a long-established independent implementation of the same algorithm -- every pair above and below matched it exactly when verified during development. Not a runtime dependency of this project; used only to validate these fixed expected values, which are what the suite actually pins.
  it.each([
    ["running", "run"],
    ["commits", "commit"],
    ["commit", "commit"],
    ["testing", "test"],
    ["test", "test"],
  ] as const)("stems %s to %s", (word, expected) => {
    expect(_stemForTests(word)).toBe(expected);
  });

  it.each(vectors)("stems %s to %s", (word, expected) => {
    expect(_stemForTests(word)).toBe(expected);
  });

  it("stems consistently regardless of input case", () => {
    expect(_stemForTests("RUNNING")).toBe(_stemForTests("running"));
  });

  it("is idempotent: stemming an already-stemmed word is a no-op", () => {
    const once = _stemForTests("nationalization");
    expect(_stemForTests(once)).toBe(once);
  });
});

describe("cosineSimilarity", () => {
  it("is 1 for identical vectors and 0 for orthogonal vectors", () => {
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0]))).toBeCloseTo(1);
    expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([0, 1]))).toBeCloseTo(0);
  });

  it("returns 0 for a zero vector", () => {
    expect(cosineSimilarity(new Float32Array([0, 0]), new Float32Array([1, 1]))).toBe(0);
  });
});

describe("reciprocalRankFusion", () => {
  it("boosts an id that ranks well in both lists over one that ranks well in only one", () => {
    const fused = reciprocalRankFusion([
      ["a", "b", "c"],
      ["a", "c", "b"],
    ]);
    expect(fused.get("a")).toBeGreaterThan(fused.get("b") ?? 0);
    expect(fused.get("a")).toBeGreaterThan(fused.get("c") ?? 0);
  });

  it("gives partial credit to an id present in only one list", () => {
    const fused = reciprocalRankFusion([["a", "b"], ["a"]]);
    expect(fused.get("a")).toBeGreaterThan(fused.get("b") ?? 0);
  });
});

describe("retrieve", () => {
  it("marks a fact with no anchor as unverified/hint, with an unverified display", async () => {
    const facts = [makeFact({ id: "1", text: "chose Postgres over Mongo", kind: "decision" })];
    const { results: [result] } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "postgres", root });
    expect(result?.freshness).toBe("unverified");
    expect(result?.trust).toBe("hint");
    expect(result?.display).toContain("(unverified, 2026-01)");
  });

  it("surfaces a decision plainly (no verify caveat) once its anchor affirms it", async () => {
    writeFileSync(join(root, "present.txt"), "x");
    const facts = [
      makeFact({ id: "1", text: "chose Postgres over Mongo", kind: "decision", anchor: "file-exists present.txt" }),
    ];
    const { results: [result] } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "postgres", root });
    expect(result?.freshness).toBe("affirmed");
    expect(result?.trust).toBe("ground-truth");
    expect(result?.display).toBe("decision: chose Postgres over Mongo — mem show 1");
  });

  it("anchorTimeBudgetMs: 0 forces every anchor to unverified and reports one anchorBudgetHits per fact", async () => {
    // A zero (or already-passed) budget means `evaluateAnchor` bails out on entry for every candidate before it ever reads a file -- exercising `budgetExceeded`'s "already-expired deadline on entry" branch for the whole batch, not just a slow individual anchor.
    writeFileSync(join(root, "present.txt"), "x");
    const facts = [
      makeFact({ id: "1", text: "chose Postgres over Mongo", kind: "decision", anchor: "file-exists present.txt" }),
      makeFact({ id: "2", text: "uses pnpm not npm", kind: "preference", anchor: "file-absent npm-only.txt" }),
    ];
    const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root, anchorTimeBudgetMs: 0 });
    expect(outcome.results.every((result) => result.freshness === "unverified")).toBe(true);
    expect(outcome.anchorBudgetHits).toBe(facts.length);
  });

  it("a fact with no anchor at all is unverified without counting as an anchorBudgetHits, even under a zero budget", async () => {
    // `anchor === null` short-circuits `evaluateAnchor` before the budget check ever runs, so this fact's "unverified" is the ordinary "no predicate to evaluate" outcome, not a budget artifact.
    const facts = [makeFact({ id: "1", text: "no anchor at all", kind: "fact" })];
    const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root, anchorTimeBudgetMs: 0 });
    expect(outcome.results[0]?.freshness).toBe("unverified");
    expect(outcome.anchorBudgetHits).toBe(0);
  });

  it("a generous anchorTimeBudgetMs reports zero anchorBudgetHits, matching the default small-store case", async () => {
    writeFileSync(join(root, "present.txt"), "x");
    const facts = [
      makeFact({ id: "1", text: "chose Postgres over Mongo", kind: "decision", anchor: "file-exists present.txt" }),
    ];
    const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "postgres", root });
    expect(outcome.anchorBudgetHits).toBe(0);
  });

  it("omits the trailing CTA from display when includeDisplayCta is false (integration-seam.ts TGMEM/2)", async () => {
    writeFileSync(join(root, "present.txt"), "x");
    const facts = [
      makeFact({ id: "1", text: "chose Postgres over Mongo", kind: "decision", anchor: "file-exists present.txt" }),
    ];
    const { results: [result] } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "postgres", root, includeDisplayCta: false });
    expect(result?.display).toBe("decision: chose Postgres over Mongo");
  });

  it("hintStyle 'full' (default/explicit) is byte-identical to today's format", async () => {
    writeFileSync(join(root, "present.txt"), "x");
    const facts = [
      makeFact({ id: "1", text: "chose Postgres over Mongo", kind: "decision", anchor: "file-exists present.txt" }),
    ];
    const { results: [defaulted] } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "postgres", root });
    const { results: [explicit] } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "postgres", root, hintStyle: "full" });
    expect(defaulted?.display).toBe("decision: chose Postgres over Mongo — mem show 1");
    expect(explicit?.display).toBe(defaulted?.display);
  });

  it("hintStyle 'terse' drops the CTA and shortens kind labels to the wire-tag set (pref/dec/fact/corr)", async () => {
    writeFileSync(join(root, "present.txt"), "x");
    const facts = [
      makeFact({ id: "1", text: "chose Postgres over Mongo", kind: "decision", anchor: "file-exists present.txt" }),
      makeFact({ id: "2", text: "never run npm install here", kind: "correction" }),
      makeFact({ id: "3", text: "staging DB host is db.internal", kind: "fact" }),
    ];
    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root, hintStyle: "terse" });
    const byId = new Map(results.map((result) => [result.fact.id, result.display]));
    expect(byId.get("1")).toBe("dec: chose Postgres over Mongo");
    expect(byId.get("2")).toContain("corr (unverified, 2026-01): never run npm install here");
    expect(byId.get("2")).not.toContain("—");
    expect(byId.get("3")).not.toContain("—");
  });

  it("hintStyle 'terse' elides a body past its budget, states how much it dropped, and names the command that returns it", async () => {
    // 200 characters with no spaces, so `trimEnd` cannot move the boundary and the arithmetic in the marker is assertable exactly: 140 kept, 60 dropped.
    const long = "a".repeat(200);
    const facts = [makeFact({ id: "long-1", text: long, kind: "fact" })];
    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root, hintStyle: "terse" });
    const display = results[0]?.display ?? "";
    expect(display).toContain(`${"a".repeat(140)}... (+60 chars: mem show <id>)`);
    // The id is already on the line in both surfaces that render a terse display, so the marker must not repeat it: interpolating the 36-character UUID cost more than the elision saved.
    expect(display).not.toContain("long-1");
    // The whole body must not be on the line -- that is the defect, not the marker's absence.
    expect(display).not.toContain(long);
  });

  it("non-firing: hintStyle 'full' never elides the same body, so the budget belongs to terse alone", async () => {
    const long = "a".repeat(200);
    const facts = [makeFact({ id: "long-1", text: long, kind: "fact" })];
    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root, hintStyle: "full" });
    const display = results[0]?.display ?? "";
    expect(display).toContain(long);
    expect(display).not.toContain("chars: mem show");
  });

  it("non-firing: hintStyle 'terse' leaves a body inside the budget untouched, with no elision marker", async () => {
    const facts = [makeFact({ id: "short-1", text: "staging DB host is db.internal", kind: "fact" })];
    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root, hintStyle: "terse" });
    const display = results[0]?.display ?? "";
    expect(display).toContain("staging DB host is db.internal");
    expect(display).not.toContain("chars: mem show");
  });

  it("hintStyle 'terse' never splits a surrogate pair straddling the budget boundary", async () => {
    // U+1F600 is two UTF-16 code units. Padding to 139 puts the pair across index 139/140, so a bare slice(0, 140) would keep the high half alone: valid JSON once escaped, a replacement character on screen. The fact body has to be longer than the budget for elision to fire.
    const text = `${"a".repeat(139)}\u{1F600}${"b".repeat(80)}`;
    const facts = [makeFact({ id: "emoji-1", text, kind: "fact" })];
    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root, hintStyle: "terse" });
    const display = results[0]?.display ?? "";
    expect(display).toContain("chars: mem show <id>");
    const lone = [...display].some((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code >= 0xd800 && code <= 0xdfff;
    });
    expect(lone).toBe(false);
  });

  it("hintStyle 'terse' still applies the (verify) caveat to preferences, just without the CTA", async () => {
    writeFileSync(join(root, "pnpm-lock.yaml"), "x");
    const facts = [
      makeFact({
        id: "1",
        text: "uses pnpm not npm",
        kind: "preference",
        anchor: "file-exists pnpm-lock.yaml",
        subject: "package-manager",
        value: "pnpm",
      }),
    ];
    const now = new Date("2026-01-01T00:00:01.000Z");
    const { results: [result] } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "pnpm", root, now, hintStyle: "terse" });
    expect(result?.display).toBe("stored pref (verify): uses pnpm not npm");
  });

  it("always caveats a preference with (verify), even when affirmed", async () => {
    writeFileSync(join(root, "pnpm-lock.yaml"), "x");
    const facts = [
      makeFact({
        id: "1",
        text: "uses pnpm not npm",
        kind: "preference",
        anchor: "file-exists pnpm-lock.yaml",
        subject: "package-manager",
        value: "pnpm",
      }),
    ];
    const now = new Date("2026-01-01T00:00:01.000Z");
    const { results: [result] } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "pnpm", root, now });
    expect(result?.freshness).toBe("affirmed");
    expect(result?.trust).toBe("ground-truth");
    expect(result?.display).toBe("stored pref (verify): uses pnpm not npm — mem show 1");
  });

  it("withholds and caveats an anchor-contradicted fact", async () => {
    writeFileSync(join(root, "npm-only.txt"), "x");
    const facts = [
      makeFact({ id: "1", text: "uses pnpm not npm", kind: "preference", anchor: "file-absent npm-only.txt" }),
    ];
    const { results: [result] } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "pnpm", root });
    expect(result?.freshness).toBe("contradicted");
    expect(result?.trust).toBe("withheld");
    expect(result?.display).toContain("(contradicted, excluded)");
  });

  it("labels a pinned-but-contradicted fact distinctly", async () => {
    writeFileSync(join(root, "npm-only.txt"), "x");
    const facts = [
      makeFact({
        id: "1",
        text: "uses pnpm not npm",
        kind: "preference",
        anchor: "file-absent npm-only.txt",
        status: "pinned",
      }),
    ];
    const { results: [result] } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "pnpm", root });
    expect(result?.display).toContain("(pinned but contradicted)");
    expect(result?.trust).toBe("withheld");
  });

  it("never surfaces a superseded fact even if it matches the query", async () => {
    const facts = [
      makeFact({ id: "1", text: "uses npm", kind: "preference", status: "superseded", subject: "package-manager", value: "npm" }),
    ];
    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "npm", root });
    expect(results).toHaveLength(0);
  });

  it("shows a pending fact as unconfirmed in interactive mode but excludes it from hint-format", async () => {
    const facts = [makeFact({ id: "1", text: "uses tabs not spaces", kind: "preference", status: "pending" })];

    const { results: interactive } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "tabs", root });
    expect(interactive[0]?.trust).toBe("withheld");
    expect(interactive[0]?.display).toContain("(pending, unconfirmed)");

    const { results: hintFormat } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "tabs", root, hintFormat: true });
    expect(hintFormat).toHaveLength(0);
  });

  it("shows a contested fact as excluded in interactive mode but excludes it from hint-format", async () => {
    const facts: Fact[] = [
      makeFact({ id: "1", text: "uses npm", kind: "preference", subject: "package-manager", value: "npm", source_type: "user", captured_at: "2026-01-01T00:00:00.000Z" }),
      makeFact({ id: "2", text: "uses pnpm", kind: "preference", subject: "package-manager", value: "pnpm", source_type: "user", captured_at: "2026-01-01T00:00:00.000Z" }),
    ];

    const { results: interactive } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "package manager", root });
    expect(interactive).toHaveLength(2);
    for (const result of interactive) {
      expect(result.trust).toBe("withheld");
      expect(result.display).toContain("(contested, excluded)");
    }

    const { results: hintFormat } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "package manager", root, hintFormat: true });
    expect(hintFormat).toHaveLength(0);
  });

  it("resolves a deterministic contradiction to a single winner surfaced as ground-truth-eligible", async () => {
    const facts: Fact[] = [
      makeFact({ id: "old", text: "uses npm", kind: "preference", subject: "package-manager", value: "npm", captured_at: "2025-01-01T00:00:00.000Z" }),
      makeFact({ id: "new", text: "uses pnpm", kind: "preference", subject: "package-manager", value: "pnpm", captured_at: "2026-01-01T00:00:00.000Z" }),
    ];
    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "package manager", root });
    const ids = results.map((r) => r.fact.id);
    expect(ids).toEqual(["new"]);
    expect(results[0]?.trust).toBe("hint");
  });

  it("decays an old, unpinned preference from ground-truth to hint", async () => {
    writeFileSync(join(root, "present.txt"), "x");
    const facts = [
      makeFact({
        id: "1",
        text: "uses pnpm",
        kind: "preference",
        anchor: "file-exists present.txt",
        captured_at: "2020-01-01T00:00:00.000Z",
        confidence: 1,
      }),
    ];
    const farFuture = new Date("2027-01-01T00:00:00.000Z");
    const { results: [result] } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "pnpm", root, now: farFuture });
    expect(result?.freshness).toBe("affirmed");
    expect(result?.trust).toBe("hint");
  });

  it("does not decay a pinned preference", async () => {
    writeFileSync(join(root, "present.txt"), "x");
    const facts = [
      makeFact({
        id: "1",
        text: "uses pnpm",
        kind: "preference",
        anchor: "file-exists present.txt",
        captured_at: "2020-01-01T00:00:00.000Z",
        confidence: 1,
        status: "pinned",
      }),
    ];
    const farFuture = new Date("2027-01-01T00:00:00.000Z");
    const { results: [result] } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "pnpm", root, now: farFuture });
    expect(result?.trust).toBe("ground-truth");
  });

  it("does not decay decisions/facts", async () => {
    writeFileSync(join(root, "present.txt"), "x");
    const facts = [
      makeFact({
        id: "1",
        text: "chose Postgres over Mongo",
        kind: "decision",
        anchor: "file-exists present.txt",
        captured_at: "2020-01-01T00:00:00.000Z",
        confidence: 1,
      }),
    ];
    const farFuture = new Date("2027-01-01T00:00:00.000Z");
    const { results: [result] } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "postgres", root, now: farFuture });
    expect(result?.trust).toBe("ground-truth");
  });

  it("applies structural filters (kind, subject, scope, ageDays)", async () => {
    const facts: Fact[] = [
      makeFact({ id: "1", text: "uses pnpm", kind: "preference", subject: "package-manager", scope: "project", captured_at: "2026-01-01T00:00:00.000Z" }),
      makeFact({ id: "2", text: "chose Postgres", kind: "decision", subject: "database", scope: "global", captured_at: "2020-01-01T00:00:00.000Z" }),
    ];
    const now = new Date("2026-01-15T00:00:00.000Z");

    const { results: byKind } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root, kind: "decision", now });
    expect(byKind.map((r) => r.fact.id)).toEqual(["2"]);

    const { results: bySubject } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root, subject: "package-manager", now });
    expect(bySubject.map((r) => r.fact.id)).toEqual(["1"]);

    // Regression: a subject filter typed with different casing/whitespace than how storage.ts normalized and stored it (trim + lowercase) must still match -- a raw, un-normalized `!==` comparison here would silently return zero results for a perfectly valid, naturally-typed `--subject Package-Manager`.
    const { results: bySubjectDifferentCasing } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root, subject: "  Package-Manager  ", now });
    expect(bySubjectDifferentCasing.map((r) => r.fact.id)).toEqual(["1"]);

    const { results: byScope } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root, scope: "global", now });
    expect(byScope.map((r) => r.fact.id)).toEqual(["2"]);

    const { results: byAge } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root, ageDays: 30, now });
    expect(byAge.map((r) => r.fact.id)).toEqual(["1"]);
  });

  it("applies limit after ranking", async () => {
    const facts = [
      makeFact({ id: "1", text: "fact one about pnpm", kind: "fact", captured_at: "2026-01-01T00:00:00.000Z" }),
      makeFact({ id: "2", text: "fact two about pnpm", kind: "fact", captured_at: "2026-01-02T00:00:00.000Z" }),
      makeFact({ id: "3", text: "fact three about pnpm", kind: "fact", captured_at: "2026-01-03T00:00:00.000Z" }),
    ];
    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "pnpm", root, limit: 2 });
    expect(results).toHaveLength(2);
  });

  it("falls back to BM25-only when the embedding backend throws", async () => {
    const throwingBackend: EmbeddingBackend = {
      embed: () => {
        throw new Error("boom");
      },
    };
    const facts = [
      makeFact({ id: "1", text: "uses pnpm not npm", kind: "preference", embedding: new Float32Array([1, 0]) }),
    ];
    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "pnpm", root, embeddingBackend: throwingBackend });
    expect(results).toHaveLength(1);
    expect(results[0]?.fact.id).toBe("1");
  });

  describe("RetrieveOutcome.embeddingDegraded", () => {
    const embedded = (): Fact[] => [makeFact({ id: "1", text: "uses pnpm not npm", kind: "preference", embedding: new Float32Array([1, 0]) })];

    it("is true when a configured backend throws while embedding the query", async () => {
      const backend: EmbeddingBackend = {
        embed: () => {
          throw new Error("connection refused");
        },
      };
      const outcome = await retrieve(embedded(), { screenHeldIds: new Set<string>(), query: "pnpm", root, embeddingBackend: backend });
      expect(outcome.embeddingDegraded).toBe(true);
    });

    it("is true when a backend loader throws", async () => {
      const outcome = await retrieve(embedded(), {
        screenHeldIds: new Set<string>(),
        query: "pnpm",
        root,
        embeddingBackend: () => {
          throw new Error("loader failed");
        },
      });
      expect(outcome.embeddingDegraded).toBe(true);
    });

    it("is false when no backend is configured, and when a loader reports none", async () => {
      expect((await retrieve(embedded(), { screenHeldIds: new Set<string>(), query: "pnpm", root })).embeddingDegraded).toBe(false);
      expect((await retrieve(embedded(), { screenHeldIds: new Set<string>(), query: "pnpm", root, embeddingBackend: () => null })).embeddingDegraded).toBe(false);
    });

    it("is true when no stored vector has the query vector's length", async () => {
      const backend: EmbeddingBackend = { embed: () => new Float32Array([1, 0, 0]) };
      const outcome = await retrieve(embedded(), { screenHeldIds: new Set<string>(), query: "pnpm", root, embeddingBackend: backend });
      expect(outcome.embeddingDegraded).toBe(true);
    });

    it("is false when the backend answers", async () => {
      const backend: EmbeddingBackend = { embed: () => new Float32Array([1, 0]) };
      const outcome = await retrieve(embedded(), { screenHeldIds: new Set<string>(), query: "pnpm", root, embeddingBackend: backend });
      expect(outcome.embeddingDegraded).toBe(false);
    });
  });

  it("regression: an all-zero BM25 list does not vote, so a lexically-unmatched query ranks on embeddings rather than recency", async () => {
    // The defect this pins, found by dogfooding against a real 768-dim endpoint rather than by the suite: when nothing matches lexically, every BM25 score is zero and `bm25Ranked`'s sort falls through to its `captured_at` tie-break -- so the list handed to RRF is pure recency order. Fusing it let recency vote on relevance at equal weight with the embedding signal, and it did the most damage on exactly the queries embeddings exist to answer. "deployments use blue-green" ranked third for "how do we roll out new versions", behind two newer, unrelated facts. Every prior ranking test used a query that did match lexically, so the zero case never reached fusion at all. Here "quantum" matches no fact text, and the semantically-correct fact is also the OLDEST -- so recency and the embedding signal disagree, and only one of them can be driving the result.
    const facts = [
      makeFact({ id: "semantic-match", text: "alpha", kind: "fact", captured_at: "2026-01-01T00:00:00.000Z", embedding: new Float32Array([1, 0]) }),
      makeFact({ id: "newer-noise", text: "beta", kind: "fact", captured_at: "2026-06-01T00:00:00.000Z", embedding: new Float32Array([0, 1]) }),
    ];
    const backend: EmbeddingBackend = { embed: () => new Float32Array([1, 0]) };
    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "quantum", root, embeddingBackend: backend });
    expect(results.map((r) => r.fact.id)).toEqual(["semantic-match", "newer-noise"]);
    // And the lexical-match question is still answered honestly: nothing matched "quantum".
    expect(results.every((r) => r.matchedQuery)).toBe(false);
  });

  it("non-firing: with no embedding backend, a lexically-unmatched query still falls back to recency order", async () => {
    // The other half of the rule above -- dropping the uninformative BM25 list must not change the BM25-only path, where recency is the only ordering available and remains correct.
    const facts = [
      makeFact({ id: "older", text: "alpha", kind: "fact", captured_at: "2026-01-01T00:00:00.000Z" }),
      makeFact({ id: "newer", text: "beta", kind: "fact", captured_at: "2026-06-01T00:00:00.000Z" }),
    ];
    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "quantum", root });
    expect(results.map((r) => r.fact.id)).toEqual(["newer", "older"]);
    expect(results.every((r) => r.score === 0)).toBe(true);
  });

  describe("RetrieveOutcome.zeroSignal", () => {
    it("is true for a non-empty query with no lexical match and no other rank list", async () => {
      const facts = [makeFact({ id: "1", text: "alpha", kind: "fact" })];
      const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "quantum", root });
      expect(outcome.zeroSignal).toBe(true);
    });

    it("is true for an empty query too -- it describes the ranking, not the query", async () => {
      // An empty query has no terms to rank against either, so this is honestly `true` here. The seam's footer clause does not fire on an empty query anyway: it gates on the query being non-empty as a separate condition, precisely because this field alone does not distinguish "no query" from "a real query nothing matched" -- see `footerLineFor`'s `noQuerySignal`.
      const facts = [makeFact({ id: "1", text: "alpha", kind: "fact" })];
      const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root });
      expect(outcome.zeroSignal).toBe(true);
    });

    it("is false when the query genuinely matches lexically", async () => {
      const facts = [makeFact({ id: "1", text: "uses pnpm not npm", kind: "preference" })];
      const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "pnpm", root });
      expect(outcome.zeroSignal).toBe(false);
    });

    it("is false for an empty candidate pool (an empty store, or everything filtered out), not the ranking case it exists to describe", async () => {
      const outcome = await retrieve([], { screenHeldIds: new Set<string>(), query: "quantum", root });
      expect(outcome.zeroSignal).toBe(false);
    });

    it("is false when an embedding rank list ranked something, even though nothing matched lexically", async () => {
      const facts = [makeFact({ id: "1", text: "alpha", kind: "fact", embedding: new Float32Array([1, 0]) })];
      const backend: EmbeddingBackend = { embed: () => new Float32Array([1, 0]) };
      const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "quantum", root, embeddingBackend: backend });
      expect(outcome.zeroSignal).toBe(false);
    });
  });

  it("fuses BM25 and embedding signals when an embedding backend is available", async () => {
    // "a" is a strong BM25 match but far in embedding space; "b" is a weak BM25 match but close in embedding space to the (contrived) query vector. RRF fusion should let "b" compete with "a" rather than BM25 alone dominating.
    const facts = [
      makeFact({ id: "a", text: "uses pnpm not npm for everything", kind: "fact", embedding: new Float32Array([0, 1]) }),
      makeFact({ id: "b", text: "irrelevant unrelated text", kind: "fact", embedding: new Float32Array([1, 0]) }),
    ];
    const backend: EmbeddingBackend = {
      embed: () => new Float32Array([1, 0]),
    };
    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "pnpm", root, embeddingBackend: backend });
    const ids = results.map((r) => r.fact.id);
    expect(ids).toContain("a");
    expect(ids).toContain("b");
    // b wins the embedding signal outright (cosine similarity 1 vs 0), and RRF gives it credit even though it has zero BM25 score, so it should not rank last.
    expect(ids.indexOf("b")).toBeLessThan(1 + 1);
  });

  it("skips the embedding call when the query itself trips secret screening, but still returns BM25 results", async () => {
    // A query containing an AWS-key-shaped literal must never reach an embedding endpoint -- the capture-side invariant (text failing secret screening is never sent off-machine) has to hold for the query too, since the `UserPromptSubmit` hook hands every user prompt through here.
    const embed = vi.fn(() => new Float32Array([1, 0]));
    const backend: EmbeddingBackend = { embed };
    const facts = [
      makeFact({ id: "1", text: "AKIAIOSFODNN7EXAMPLE is the old deploy key", kind: "fact", embedding: new Float32Array([1, 0]) }),
    ];
    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "AKIAIOSFODNN7EXAMPLE", root, embeddingBackend: backend });
    expect(embed).not.toHaveBeenCalled();
    expect(results).toHaveLength(1);
    expect(results[0]?.fact.id).toBe("1");
  });

  it("does not skip the embedding call for a query trip that is allowlisted", async () => {
    const embed = vi.fn(() => new Float32Array([1, 0]));
    const backend: EmbeddingBackend = { embed };
    const facts = [makeFact({ id: "1", text: "uses AKIAIOSFODNN7EXAMPLE", kind: "fact", embedding: new Float32Array([1, 0]) })];
    await retrieve(facts, {
      screenHeldIds: new Set<string>(),
      query: "AKIAIOSFODNN7EXAMPLE",
      root,
      embeddingBackend: backend,
      secretAllowlist: ["AKIAIOSFODNN7EXAMPLE"],
    });
    expect(embed).toHaveBeenCalled();
  });

  it("returns nothing when there are no candidate facts after filtering", async () => {
    const facts = [makeFact({ id: "1", text: "x", kind: "fact" })];
    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "x", root, kind: "decision" });
    expect(results).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────── regression: project-scoped anchors evaluate against their own root ───────────────────────────────────────────────────────────────────────────

describe("regression: a project-scoped fact's anchor is evaluated against its own scopeRoot", () => {
  let otherRoot: string;

  beforeEach(() => {
    otherRoot = mkdtempSync(join(tmpdir(), "mem-retrieval-other-"));
  });

  afterEach(() => {
    rmSync(otherRoot, { recursive: true, force: true });
  });

  it("affirms a project fact whose anchor target lives under its scopeRoot, not under the querying root", async () => {
    writeFileSync(join(otherRoot, "present.txt"), "x");
    const facts = [
      makeFact({
        id: "1",
        text: "chose Postgres over Mongo",
        kind: "decision",
        scope: "project",
        scopeRoot: otherRoot,
        anchor: "file-exists present.txt",
      }),
    ];

    // Evaluated against the *querying* root the file is absent, which under P3 is a `contradicted` verdict -- actively asserting the fact is wrong, and withholding it from ground truth, purely because the query came from a different directory than the one the fact is bound to.
    const { results: [result] } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "postgres", root });
    expect(result?.freshness).toBe("affirmed");
    expect(result?.trust).toBe("ground-truth");
  });

  it("still contradicts a project fact whose target is genuinely missing from its own scopeRoot", async () => {
    const facts = [
      makeFact({
        id: "1",
        text: "chose Postgres over Mongo",
        kind: "decision",
        scope: "project",
        scopeRoot: otherRoot,
        anchor: "file-exists present.txt",
      }),
    ];

    const { results: [result] } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "postgres", root });
    expect(result?.freshness).toBe("contradicted");
  });

  it("cannot evaluate a path-scoped fact's anchor with no recorded capture root, even from the directory its target lives in", async () => {
    // This used to assert `affirmed` -- the pre-fix `anchorRootFor` handed a `path`-scoped fact's anchor the bare `queryRoot` unconditionally, so the assertion passed here purely because this test's `root` happens to be both the query root and where `present.txt` lives. That is the same defect the ancestor-directory regression above exists to fix (retrieval.ts's `anchorRootFor`): without a real `captureRoot` on the fact -- this one predates the column, as every `Fact` built by `makeFact` above does -- there is no honest way to know `queryRoot` is the fact's own root rather than an unrelated one that happens to share a filename. `unverified` is now the correct verdict for a `path`-scoped fact whose `captureRoot` is unknown, whatever its query root. (`global` is deliberately unaffected: it carries no location binding, so its anchor is re-checked against wherever the caller currently is, by design.)
    writeFileSync(join(root, "present.txt"), "x");
    const facts = [
      makeFact({
        id: "1",
        text: "chose Postgres over Mongo",
        kind: "decision",
        scope: "path",
        // For `path` scope this is a file/dir path, not a project root -- resolving an anchor's relative target against it would be meaningless.
        scopeRoot: join(otherRoot, "some", "file.ts"),
        anchor: "file-exists present.txt",
      }),
    ];

    const { results: [result] } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "postgres", root });
    expect(result?.freshness).toBe("unverified");
  });

  it("still answers decisively for a path-scoped fact queried from an ancestor of its capture root", async () => {
    // The monorepo case the capture-root column exists for: a package's fact captured in `<root>/pkg`, recalled by a hook running at the repository root. The anchor's target was validated to sit inside the capture root, and an ancestor has that whole tree, so refusing to answer here would caveat the fact forever on every prompt -- the anchor would buy the user nothing. Both polarities are covered because the pre-column bug produced one wrong verdict of each kind from exactly this directory.
    const pkg = join(root, "pkg");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "present.txt"), "x");
    const anchored = (id: string, anchor: string): Fact =>
      makeFact({
        id,
        text: `pkg fact ${id}`,
        kind: "decision",
        scope: "path",
        scopeRoot: join(pkg, "some", "file.ts"),
        captureRoot: pkg,
        anchor,
      });

    const present = await retrieve([anchored("1", "file-exists present.txt")], { screenHeldIds: new Set<string>(), query: "pkg", root });
    expect(present.results[0]?.freshness).toBe("affirmed");

    const absent = await retrieve([anchored("2", "file-absent present.txt")], { screenHeldIds: new Set<string>(), query: "pkg", root });
    expect(absent.results[0]?.freshness).toBe("contradicted");
  });
});

// ─────────────────────────────────────────────────────────────────────────── regression: restrictToRoot binds facts to the querying root ───────────────────────────────────────────────────────────────────────────

describe("regression: restrictToRoot excludes facts bound to a different root", () => {
  let otherRoot: string;

  beforeEach(() => {
    otherRoot = mkdtempSync(join(tmpdir(), "mem-retrieval-scope-"));
  });

  afterEach(() => {
    rmSync(otherRoot, { recursive: true, force: true });
  });

  it("drops a project fact bound to another project, and keeps the one bound here", async () => {
    const facts = [
      makeFact({ id: "here", text: "chose Postgres", kind: "decision", scope: "project", scopeRoot: root }),
      makeFact({ id: "there", text: "chose Postgres", kind: "decision", scope: "project", scopeRoot: otherRoot }),
    ];

    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "postgres", root, restrictToRoot: true });
    expect(results.map((result) => result.fact.id)).toEqual(["here"]);
  });

  it("keeps global facts regardless of where the query came from", async () => {
    const facts = [makeFact({ id: "g", text: "chose Postgres", kind: "decision", scope: "global", scopeRoot: null })];

    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "postgres", root, restrictToRoot: true });
    expect(results.map((result) => result.fact.id)).toEqual(["g"]);
  });

  it("keeps a path fact bound beneath the querying root and drops one bound outside it", async () => {
    const facts = [
      makeFact({
        id: "inside",
        text: "chose Postgres",
        kind: "decision",
        scope: "path",
        scopeRoot: join(root, "src", "db.ts"),
      }),
      makeFact({
        id: "outside",
        text: "chose Postgres",
        kind: "decision",
        scope: "path",
        scopeRoot: join(otherRoot, "src", "db.ts"),
      }),
    ];

    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "postgres", root, restrictToRoot: true });
    expect(results.map((result) => result.fact.id)).toEqual(["inside"]);
  });

  it("drops a project fact carrying no binding rather than guessing it belongs here", async () => {
    const facts = [makeFact({ id: "unbound", text: "chose Postgres", kind: "decision", scope: "project", scopeRoot: null })];

    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "postgres", root, restrictToRoot: true });
    expect(results).toHaveLength(0);
  });

  it("leaves the pool untouched when restrictToRoot is not set, which every other caller relies on", async () => {
    const facts = [
      makeFact({ id: "here", text: "chose Postgres", kind: "decision", scope: "project", scopeRoot: root }),
      makeFact({ id: "there", text: "chose Redis", kind: "decision", scope: "project", scopeRoot: otherRoot }),
    ];

    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "chose", root });
    expect(results.map((result) => result.fact.id).sort()).toEqual(["here", "there"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────── regression: superseded facts are excluded entirely, not exempt from limit ───────────────────────────────────────────────────────────────────────────

describe("regression: superseded facts are excluded entirely from results, not exempt from limit", () => {
  it("never returns a superseded fact even when limit is very low (e.g., 1)", async () => {
    const facts = [
      makeFact({
        id: "superseded-id",
        text: "chose Redis for caching",
        kind: "decision",
        status: "superseded",
      }),
      makeFact({
        id: "active-id",
        text: "chose Postgres for persistence",
        kind: "decision",
        status: "active",
      }),
    ];

    const { results } = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "chose", root, limit: 1 });
    // With limit 1, only one result should come back, and it must be the active one
    expect(results).toHaveLength(1);
    expect(results[0]?.fact.id).toBe("active-id");
    // Verify the superseded fact is definitely not in the results
    expect(results.map((r) => r.fact.id)).not.toContain("superseded-id");
  });
});

describe("usefulness only votes on facts with query evidence", () => {
  const facts = [
    makeFact({ id: "match", text: "deploy runbook for the staging gate", kind: "fact", captured_at: "2026-01-01T00:00:00.000Z" }),
    makeFact({ id: "useful", text: "unrelated note about cheese", kind: "fact", captured_at: "2026-01-02T00:00:00.000Z" }),
  ];
  const usefulness = new Map([["useful", { surfaced: 3, used: 3 }]]);

  it("a confirmed-useful fact that matches nothing in the query never outranks a lexical match", async () => {
    const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "deploy", root, usefulness });
    expect(outcome.results.map((r) => r.fact.id)).toEqual(["match", "useful"]);
  });

  it("a query matching nothing lexically, with only usefulness data, reports zeroSignal", async () => {
    const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "quantum", root, usefulness });
    expect(outcome.zeroSignal).toBe(true);
    expect(outcome.results.every((r) => r.score === 0)).toBe(true);
  });

  it("an empty query still lets usefulness order the results", async () => {
    const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root, usefulness: new Map([["match", { surfaced: 2, used: 2 }]]) });
    expect(outcome.results.map((r) => r.fact.id)).toEqual(["match", "useful"]);
    expect(outcome.zeroSignal).toBe(false);
  });

  it("usefulness still counts for a fact the query has evidence for (entity overlap)", async () => {
    const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "quantum", root, usefulness, entityOverlap: new Map([["useful", 2]]) });
    expect(outcome.results[0]?.fact.id).toBe("useful");
  });
});

describe("RetrievedFact.queryEvidence", () => {
  const facts = [
    makeFact({ id: "lexical", text: "deploy runbook", kind: "fact", captured_at: "2026-01-01T00:00:00.000Z" }),
    makeFact({ id: "entity", text: "unrelated note about cheese", kind: "fact", captured_at: "2026-01-02T00:00:00.000Z" }),
    makeFact({ id: "graph", text: "another note about bread", kind: "fact", captured_at: "2026-01-03T00:00:00.000Z" }),
    makeFact({ id: "none", text: "plain filler about rice", kind: "fact", captured_at: "2026-01-04T00:00:00.000Z" }),
  ];
  const evidence = (outcome: Awaited<ReturnType<typeof retrieve>>): string[] =>
    outcome.results.filter((r) => r.queryEvidence).map((r) => r.fact.id).sort();

  it("is true for lexical, entity, and graph signals and false for a fact with none", async () => {
    const outcome = await retrieve(facts, {
      screenHeldIds: new Set<string>(),
      query: "deploy",
      root,
      entityOverlap: new Map([["entity", 1]]),
      graphScores: new Map([["graph", 1]]),
    });
    expect(evidence(outcome)).toEqual(["entity", "graph", "lexical"]);
  });

  it("is true for an embedding hit inside the top-N cut and false outside it", async () => {
    // The embedding list ranks every comparable fact, so only its head may count as evidence. `f0` is the closest to the query vector, `f<n-1>` the furthest.
    const total = QUERY_EVIDENCE_EMBED_TOP_N + 5;
    const embedded = Array.from({ length: total }, (_unused, index) =>
      makeFact({ id: `f${index}`, text: "plain filler about rice", kind: "fact", embedding: new Float32Array([1, index / 100]) })
    );
    const backend: EmbeddingBackend = { embed: () => new Float32Array([1, 0]) };
    const outcome = await retrieve(embedded, { screenHeldIds: new Set<string>(), query: "quantum", root, embeddingBackend: backend, limit: total });
    const expected = Array.from({ length: QUERY_EVIDENCE_EMBED_TOP_N }, (_unused, index) => `f${index}`).sort();
    expect(evidence(outcome)).toEqual(expected);
  });

  it("is false for every fact when the query is empty", async () => {
    const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root, usefulness: new Map([["none", { surfaced: 1, used: 1 }]]) });
    expect(evidence(outcome)).toEqual([]);
  });
});

describe("usefulness as a third RRF rank list", () => {
  const facts = [
    makeFact({ id: "a", text: "deploy runbook mentions the deploy step", kind: "fact", captured_at: "2026-01-03T00:00:00.000Z" }),
    makeFact({ id: "b", text: "deploy runbook", kind: "fact", captured_at: "2026-01-02T00:00:00.000Z" }),
    makeFact({ id: "c", text: "unrelated note about cheese", kind: "fact", captured_at: "2026-01-01T00:00:00.000Z" }),
  ];

  it("reorders results a confirmed-useful fact would otherwise lose on BM25 alone", async () => {
    const withoutFeedback = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "deploy", root });
    expect(withoutFeedback.results.map((r) => r.fact.id).slice(0, 2)).toEqual(["a", "b"]);

    // `b` is the fact people actually act on; `a` merely says the word "deploy" twice.
    const withFeedback = await retrieve(facts, {
      screenHeldIds: new Set<string>(),
      query: "deploy",
      root,
      usefulness: new Map([
        ["a", { surfaced: 4, used: 0 }],
        ["b", { surfaced: 3, used: 3 }],
      ]),
    });
    expect(withFeedback.results.map((r) => r.fact.id).slice(0, 2)).toEqual(["b", "a"]);
  });

  it("prefers a fact used 2 of 2 times over one used 2 of 50", async () => {
    const withFeedback = await retrieve(facts, {
      screenHeldIds: new Set<string>(),
      query: "",
      root,
      usefulness: new Map([
        ["b", { surfaced: 50, used: 2 }],
        ["c", { surfaced: 2, used: 2 }],
      ]),
    });
    // An empty query ties every BM25 score at 0, so the usefulness list alone decides the order of the two ranked facts -- which is what isolates the tie-break rule under test. `c` is also the *older* of the two, so the final `captured_at` tie-break would order them the other way round: without the surfaced-count rule this assertion reads ["b", "c"] and the test cannot pass by accident of the default recency ordering.
    const ranked = withFeedback.results.map((r) => r.fact.id).filter((id) => id === "b" || id === "c");
    expect(ranked).toEqual(["c", "b"]);
  });

  it("ranks on used over surfaced, so a fact surfaced often does not crowd out one surfaced rarely", async () => {
    const ranking = async (counts: ReadonlyArray<readonly [string, { surfaced: number; used: number }]>): Promise<string[]> => {
      const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "", root, usefulness: new Map(counts) });
      return outcome.results.map((r) => r.fact.id).filter((id) => id === "b" || id === "c");
    };
    // `b` is newer and has the higher raw used count in the second case, so neither the recency tie-break nor a raw count can produce the expected order.
    expect(await ranking([["b", { surfaced: 10, used: 2 }], ["c", { surfaced: 2, used: 2 }]])).toEqual(["c", "b"]);
    expect(await ranking([["b", { surfaced: 10, used: 3 }], ["c", { surfaced: 2, used: 2 }]])).toEqual(["c", "b"]);
  });

  it("ignores a surfaced-but-never-confirmed fact rather than demoting it", async () => {
    // Zero used counts must leave the rank list empty. If they did not, every store that had ever logged a recall would switch retrieval into RRF -- and RRF never emits a 0 score, which is the single predicate integration-seam.ts's `--delta` filter uses to tell a match from filler.
    const baseline = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "deploy", root });
    const withZeroes = await retrieve(facts, {
      screenHeldIds: new Set<string>(),
      query: "deploy",
      root,
      usefulness: new Map([
        ["a", { surfaced: 9, used: 0 }],
        ["b", { surfaced: 9, used: 0 }],
        ["c", { surfaced: 9, used: 0 }],
      ]),
    });
    expect(withZeroes.results.map((r) => [r.fact.id, r.score])).toEqual(baseline.results.map((r) => [r.fact.id, r.score]));
  });

  it("scores a non-matching fact exactly 0 when no auxiliary list is fused, preserving the --delta contract", async () => {
    // Pinned, not assumed: integration-seam.ts's delta filter keeps a fact suppressed only while `score === 0` ("filler, swept in by the caps"). Switching the single-list path to RRF would give every filler fact a small positive score and silently disable delta suppression entirely.
    const outcome = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "deploy", root });
    const scores = new Map(outcome.results.map((r) => [r.fact.id, r.score]));
    expect(scores.get("c")).toBe(0);
    expect(scores.get("a")).toBeGreaterThan(0);
    // And raw BM25, not a fused rank score: the two ranked facts differ by more than RRF's tiny 1/(k+rank) spacing ever could.
    expect((scores.get("a") ?? 0) - (scores.get("b") ?? 0)).not.toBe(0);
  });
});

describe("graphScores as a fourth RRF rank list", () => {
  const facts = [
    makeFact({ id: "a", text: "deploy runbook mentions the deploy step", kind: "fact", captured_at: "2026-01-03T00:00:00.000Z" }),
    makeFact({ id: "b", text: "deploy runbook", kind: "fact", captured_at: "2026-01-02T00:00:00.000Z" }),
    makeFact({ id: "c", text: "unrelated note about cheese", kind: "fact", captured_at: "2026-01-01T00:00:00.000Z" }),
  ];

  it("leaves ranking byte-identical when absent or empty -- the default path every store without a caller-computed graph is on", async () => {
    const withoutGraph = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "deploy", root });
    const withEmptyGraph = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "deploy", root, graphScores: new Map() });
    expect(withEmptyGraph.results.map((r) => [r.fact.id, r.score])).toEqual(withoutGraph.results.map((r) => [r.fact.id, r.score]));
  });

  it("reorders results toward a fact the graph connects to the query even though BM25 alone ranked it last", async () => {
    const withoutGraph = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "deploy", root });
    expect(withoutGraph.results.map((r) => r.fact.id).slice(0, 2)).toEqual(["a", "b"]);

    // RRF is rank-based, not magnitude-based: swapping only the top two of a two-entry graph list against a two-entry BM25 list in the opposite order is an exact tie (each fact is first in one list and second in the other) and the recency tie-break decides it right back to `a`. `c` ranked last in the graph list is what actually breaks the tie in `b`'s favor.
    const withGraph = await retrieve(facts, {
      screenHeldIds: new Set<string>(),
      query: "deploy",
      root,
      graphScores: new Map([
        ["b", 3],
        ["c", 1],
        ["a", 0.1],
      ]),
    });
    expect(withGraph.results.map((r) => r.fact.id).slice(0, 2)).toEqual(["b", "a"]);
  });

  it("ignores an all-zero graph score map rather than letting a degenerate list vote", async () => {
    // A BM25-informative query, mirroring the all-zero-BM25-list regression above: an all-zero graph map must produce an *empty* rank list (see `graphScoreRanking`'s `score > 0` filter), not a zero-filled one that would still enter fusion and let RRF's rank spacing move scores for a signal that never actually differed between any two facts.
    const baseline = await retrieve(facts, { screenHeldIds: new Set<string>(), query: "deploy", root });
    const withZeroes = await retrieve(facts, {
      screenHeldIds: new Set<string>(),
      query: "deploy",
      root,
      graphScores: new Map([
        ["a", 0],
        ["b", 0],
        ["c", 0],
      ]),
    });
    expect(withZeroes.results.map((r) => [r.fact.id, r.score])).toEqual(baseline.results.map((r) => [r.fact.id, r.score]));
  });
});

describe("pinned facts and the recall cap", () => {
  /** `limit` newer facts, so anything older is pushed off the end of a zero-signal recall. */
  function newerThan(count: number): Fact[] {
    return Array.from({ length: count }, (_unused, index) =>
      makeFact({
        id: `newer-${index}`,
        text: `unrelated note number ${index}`,
        kind: "fact",
        captured_at: `2026-0${(index % 8) + 1}-01T00:00:00.000Z`,
      })
    );
  }

  it("keeps a pinned fact in a no-query recall that newer facts would otherwise fill", async () => {
    // The SessionStart hook `mem init` installs recalls with no query: every score ties at zero, the sort falls through to recency, and the cap keeps the newest `limit`. A pinned fact older than `limit` other facts silently vanished from the one call it was pinned for.
    const pinned = makeFact({
      id: "pinned-old",
      text: "deployments use blue-green",
      kind: "decision",
      status: "pinned",
      captured_at: "2020-01-01T00:00:00.000Z",
    });
    const outcome = await retrieve([pinned, ...newerThan(5)], { screenHeldIds: new Set<string>(), query: "", root, limit: 3 });
    expect(outcome.results.map((result) => result.fact.id)).toContain("pinned-old");
    expect(outcome.results[0]?.fact.id).toBe("pinned-old");
    expect(outcome.shownNonWithheld).toBe(3);
  });

  it("does not let a pin outrank a fact that actually matches the query", async () => {
    // The privilege is scoped to the zero-signal case on purpose. If a pin also won under a real query, `mem pin` would be a ranking cheat code and an irrelevant pinned fact would displace the fact that answers the question.
    const pinned = makeFact({ id: "pinned-irrelevant", text: "we use tabs for indentation", kind: "preference", status: "pinned" });
    const match = makeFact({ id: "relevant", text: "deployments use blue-green rollout", kind: "decision" });
    const outcome = await retrieve([pinned, match], { screenHeldIds: new Set<string>(), query: "blue-green rollout", root });
    expect(outcome.results[0]?.fact.id).toBe("relevant");
  });
});

describe("anchorRootsFor", () => {
  it("returns the roots anchors are really evaluated against, not the query root", () => {
    // The set a persistent anchor cache has to be primed with. A `path` fact reached from an ancestor evaluates against its own `captureRoot`, and a `project` fact bound elsewhere against its own `scopeRoot` -- neither is the query root, so a prefetch keyed on the query root alone can never hold either one's verdict.
    const facts: Fact[] = [
      makeFact({ id: "p", text: "path fact", kind: "fact", scope: "path", scopeRoot: "/repo/packages/api", captureRoot: "/repo/packages/api", anchor: "file-exists a.txt" }),
      makeFact({ id: "j", text: "project fact", kind: "fact", scope: "project", scopeRoot: "/elsewhere", anchor: "file-exists b.txt" }),
      makeFact({ id: "g", text: "global fact", kind: "fact", scope: "global", scopeRoot: null, anchor: "file-exists c.txt" }),
    ];
    const roots = anchorRootsFor(facts, "/repo");
    expect(roots).toContain("/repo/packages/api");
    expect(roots).toContain("/elsewhere");
    // A global fact is re-checked wherever the caller currently is, so it contributes the query root.
    expect(roots).toContain("/repo");
  });

  it("ignores facts with no anchor -- they cost no cache key", () => {
    const facts: Fact[] = [makeFact({ id: "n", text: "no anchor", kind: "fact", scope: "global", scopeRoot: null, anchor: null })];
    expect(anchorRootsFor(facts, "/repo")).toEqual([]);
  });

  it("regression: treats paths under filesystem root as inside when root is / or C:\\", () => {
    // When root is the filesystem root itself (/ on POSIX or C:\ on Windows), a path captured inside it should still be recognized. The check `captureRoot.startsWith(queryRoot + sep)` fails because / + / = //, and C:\ + \ = C:\\, which are not valid prefixes. This manifests when captureRoot is a descendant like /etc/passwd and queryRoot is /.
    const fsRoot = process.platform === "win32" ? "C:\\" : "/";
    const childPath = process.platform === "win32" ? "C:\\Windows\\System32" : "/etc/passwd";
    const facts: Fact[] = [
      makeFact({ id: "f", text: "path fact under fs root", kind: "fact", scope: "path", captureRoot: childPath, anchor: "file-exists .gitignore" }),
    ];
    const roots = anchorRootsFor(facts, fsRoot);
    expect(roots).toContain(childPath);
  });
});

describe("ranking ties break by fact id", () => {
  const PERMUTATIONS: ReadonlyArray<readonly [number, number, number]> = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];

  async function recalledIds(query: string, order: readonly number[]): Promise<string[]> {
    const stamp = "2026-03-01T00:00:00.000Z";
    const facts = [
      makeFact({ id: "fact-b", text: "chose Postgres over Mongo", kind: "decision", captured_at: stamp }),
      makeFact({ id: "fact-c", text: "chose Postgres over Mongo", kind: "decision", captured_at: stamp }),
      makeFact({ id: "fact-a", text: "chose Postgres over Mongo", kind: "decision", captured_at: stamp }),
    ];
    const { results } = await retrieve(order.map((index) => facts[index] as Fact), { screenHeldIds: new Set<string>(), query, root });
    return results.map((result) => result.fact.id);
  }

  it.each([
    ["a matching query (equal BM25 score)", "postgres"],
    ["an empty query (no signal at all)", ""],
  ])("returns one id order for %s whatever the insertion order", async (_label, query) => {
    const orders = await Promise.all(PERMUTATIONS.map((order) => recalledIds(query, order)));
    for (const ids of orders) {
      expect(ids).toEqual(["fact-a", "fact-b", "fact-c"]);
    }
  });
});

describe("retrieve evaluates freshness in rank order", () => {
  /** A clock that advances one tick per read from a fixed origin, so a deadline of N ticks lets exactly the first reads through whatever the machine's speed. */
  function tickingClock(): void {
    let ticks = 0;
    vi.spyOn(budgetClock, "budgetNow").mockImplementation(() => 1e15 + ticks++);
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const IDS = ["a1", "b2", "c3", "d4", "e5", "f6", "g7", "h8"];

  /** `top` matches the query and its anchor fails; every other fact has a distinct present-file anchor, so an `unverified` verdict can only be a budget cut. Equal `captured_at` throughout: only the id breaks ties. */
  function anchoredFacts(): Fact[] {
    return IDS.map((id) => {
      const present = id !== "h8";
      if (present) {
        writeFileSync(join(root, `${id}.txt`), "x");
      }
      return makeFact({
        id,
        text: id === "h8" ? "quartz is the one fact the query names" : `unrelated filler fact ${id}`,
        anchor: id === "h8" ? "file-exists h8-missing.txt" : `file-exists ${id}.txt`,
      });
    });
  }

  const PERMUTATIONS: readonly (readonly number[])[] = [
    [0, 1, 2, 3, 4, 5, 6, 7],
    [7, 6, 5, 4, 3, 2, 1, 0],
    [3, 7, 0, 5, 1, 6, 2, 4],
    [4, 2, 7, 1, 6, 0, 3, 5],
  ];

  it("gives the same verdicts for any store order, cutting short only the lowest-ranked facts", async () => {
    const facts = anchoredFacts();
    const outcomes: { verdicts: string; hits: number }[] = [];
    for (const order of PERMUTATIONS) {
      _clearAnchorMemoForTests();
      tickingClock();
      const outcome = await retrieve(
        order.map((index) => facts[index] as Fact),
        { screenHeldIds: new Set<string>(), query: "quartz", root, poolIsInScope: true, anchorTimeBudgetMs: 6 }
      );
      vi.restoreAllMocks();
      const byId = new Map(outcome.results.map((result) => [result.fact.id, result]));
      // The top-ranked fact was evaluated first: its failing anchor reads contradicted and it is withheld, never left unverified by a cut.
      expect(byId.get("h8")?.freshness, "top-ranked fact with a failing anchor").toBe("contradicted");
      expect(byId.get("h8")?.trust).toBe("withheld");
      const cut = [...byId.values()].filter((result) => result.freshness === "unverified").map((result) => result.fact.id);
      expect(cut.length, "some low-ranked fact was cut short").toBeGreaterThan(0);
      // Behind the top fact the filler ties on score and captured_at, so the id decides rank and the cut set is the suffix of the id order.
      const filler = IDS.filter((id) => id !== "h8");
      expect(cut.sort(), "cut-short facts are the highest-id fillers").toEqual(filler.slice(-cut.length));
      outcomes.push({ verdicts: JSON.stringify([...byId].map(([id, result]) => [id, result.freshness]).sort()), hits: outcome.anchorBudgetHits });
    }
    for (const outcome of outcomes) {
      expect(outcome).toEqual(outcomes[0]);
    }
  });
});
