import { describe, it, expect, beforeEach, afterEach, onTestFinished } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { insertFact } from "../src/storage.js";
import { openTemplateStore } from "./support/templateStore.js";
import {
  captureExplicit,
  captureSuggested,
  screenForSecrets,
  loadAllowlist,
  SecretDetectedError,
  InvalidAnchorError,
  CaptureValidationError,
} from "../src/capture.js";

let root: string;
let db: Database.Database;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mem-capture-test-"));
  // storage.ts's insertFact (which capture.ts writes through) needs the full storage schema (facts.epoch, added by ensureStorageSchema's migration) -- openStorage() is what every real `mem` invocation actually opens with (cli.ts's withDb), so tests exercising capture.ts should too, not the narrower db.ts-only openDb().
  db = openTemplateStore(join(root, "mem.db"));
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function factRow(id: string): { status: string; source_type: string; confidence: number } {
  return db.prepare("SELECT status, source_type, confidence FROM facts WHERE id = ?").get(id) as {
    status: string;
    source_type: string;
    confidence: number;
  };
}

function auditEvents(factId: string): string[] {
  return (db.prepare("SELECT event FROM audit_log WHERE fact_id = ?").all(factId) as { event: string }[]).map(
    (row) => row.event
  );
}

describe("captureExplicit (happy path)", () => {
  it("stores an active, fully-trusted, user-sourced fact and audits it", () => {
    const { fact } = captureExplicit(db, {
      text: "uses pnpm not npm",
      kind: "preference",
      root,
    });

    expect(fact.status).toBe("active");
    expect(fact.source_type).toBe("user");
    expect(fact.confidence).toBe(1);
    expect(fact.kind).toBe("preference");

    const row = factRow(fact.id);
    expect(row.status).toBe("active");
    expect(row.source_type).toBe("user");
    expect(auditEvents(fact.id)).toEqual(["capture_explicit"]);
  });

  it("pairs subject+value and rejects a lone key", () => {
    const { fact } = captureExplicit(db, {
      text: "uses pnpm",
      kind: "preference",
      subject: "Package Manager",
      value: "pnpm",
      root,
    });
    expect(fact.subject).toBe("package manager");
    expect(fact.value).toBe("pnpm");

    // Both orphans trip the same pairing guard, but CaptureValidationError covers 19 distinct messages -- without pinning one, either assertion would be satisfied by any other guard in the function, including the length cap the very next test exists to check.
    expect(() => captureExplicit(db, { text: "orphan subject", kind: "fact", subject: "x", root })).toThrow(
      CaptureValidationError
    );
    expect(() => captureExplicit(db, { text: "orphan subject", kind: "fact", subject: "x", root })).toThrow(
      /subject and value must be provided together or not at all/u
    );
    expect(() => captureExplicit(db, { text: "orphan value", kind: "fact", value: "x", root })).toThrow(
      CaptureValidationError
    );
    expect(() => captureExplicit(db, { text: "orphan value", kind: "fact", value: "x", root })).toThrow(
      /subject and value must be provided together or not at all/u
    );
  });

  it("rejects text over the length cap and an unknown kind", () => {
    expect(() => captureExplicit(db, { text: "x".repeat(501), kind: "fact", root })).toThrow(
      CaptureValidationError
    );
    // Both halves of this test raise the same class for different reasons, so the class alone lets either one pass on the other's guard. The messages are what keep them separate assertions.
    expect(() => captureExplicit(db, { text: "x".repeat(501), kind: "fact", root })).toThrow(/fact text exceeds \d+ characters/u);
    expect(() =>
      // @ts-expect-error -- intentionally invalid kind to exercise runtime validation
      captureExplicit(db, { text: "bad kind", kind: "opinion", root })
    ).toThrow(CaptureValidationError);
    expect(() =>
      // @ts-expect-error -- intentionally invalid kind to exercise runtime validation
      captureExplicit(db, { text: "bad kind", kind: "opinion", root })
    ).toThrow(/invalid kind "opinion"/u);
  });

  it("accepts a syntactically valid anchor and rejects an unknown/malformed one", () => {
    const { fact } = captureExplicit(db, {
      text: "uses pnpm lockfile",
      kind: "fact",
      anchor: "file-newer-than pnpm-lock.yaml package-lock.json",
      root,
    });
    expect(fact.anchor).toBe("file-newer-than pnpm-lock.yaml package-lock.json");

    expect(() =>
      captureExplicit(db, { text: "bad anchor", kind: "fact", anchor: "rm -rf /", root })
    ).toThrow(InvalidAnchorError);
    // "unknown predicate" and "wrong arity" are different guards behind one class; pin which fired.
    expect(() =>
      captureExplicit(db, { text: "bad anchor", kind: "fact", anchor: "rm -rf /", root })
    ).toThrow(/unknown predicate "rm"/u);
    expect(() =>
      captureExplicit(db, { text: "bad arity", kind: "fact", anchor: "file-exists a b", root })
    ).toThrow(InvalidAnchorError);
    expect(() =>
      captureExplicit(db, { text: "bad arity", kind: "fact", anchor: "file-exists a b", root })
    ).toThrow(/"file-exists" expects 1 argument\(s\), got 2/u);
  });

  it("accepts every predicate anchors.ts documents, not just the four ANCHOR_ARITY originally listed", () => {
    // Regression test: ANCHOR_ARITY (capture.ts's syntax gate for mem remember/mem edit --anchor) had drifted out of sync with anchors.ts's actual predicate set, silently rejecting six of the ten documented predicates -- including package-version, the predicate this session just added -- as "unknown predicate" even though anchors.ts fully evaluates them. Each of these must validate.
    const wellFormedAnchors = [
      "file-contains README.md hello",
      "file-not-contains README.md nope",
      "newest-of pnpm-lock.yaml package-lock.json yarn.lock",
      "glob-exists src/**/*.ts",
      "git-branch-is master",
      "package-version package.json better-sqlite3@11",
    ];
    for (const anchor of wellFormedAnchors) {
      const { fact } = captureExplicit(db, { text: `anchored: ${anchor}`, kind: "fact", anchor, root });
      expect(fact.anchor).toBe(anchor);
    }

    // newest-of's variable arity: the minimum (expected + one candidate) must still validate.
    const { fact: minimalNewestOf } = captureExplicit(db, {
      text: "minimal newest-of",
      kind: "fact",
      anchor: "newest-of pnpm-lock.yaml package-lock.json",
      root,
    });
    expect(minimalNewestOf.anchor).toBe("newest-of pnpm-lock.yaml package-lock.json");

    // ...but still enforces its own arity floor (at least 2 args: expected + >=1 candidate).
    expect(() =>
      captureExplicit(db, { text: "bad newest-of arity", kind: "fact", anchor: "newest-of pnpm-lock.yaml", root })
    ).toThrow(InvalidAnchorError);
    // Specifically the arity floor, not "unknown predicate" -- newest-of must still be recognised.
    expect(() =>
      captureExplicit(db, { text: "bad newest-of arity", kind: "fact", anchor: "newest-of pnpm-lock.yaml", root })
    ).toThrow(/"newest-of" expects/u);
  });

  it("does not false-positive the generic-high-entropy-token secret heuristic on a plausible long nested-path anchor argument", () => {
    // A perfectly ordinary file-exists anchor over a deeply nested path has no secret in it, but its path argument alone is a >=32-char mixed-case/slash/dash token whose entropy clears the generic heuristic's threshold -- this must not block the capture (same false-positive mechanism, and same slash-scoped fix, as the sourceRef tests below).
    const { fact } = captureExplicit(db, {
      text: "uses this component",
      kind: "fact",
      anchor: "file-exists src/components/very-long-nested-directory-name/AnotherComponent.tsx",
      root,
    });
    expect(fact.anchor).toBe("file-exists src/components/very-long-nested-directory-name/AnotherComponent.tsx");
  });

  it("does not false-positive the generic-high-entropy-token secret heuristic on a plausible long path:line sourceRef", () => {
    // A programmatically-constructed "<path>:<line>" provenance pointer has no secret in it, but a deeply nested path argument alone is a >=32-char mixed-case/slash/dash token whose entropy clears the generic heuristic's threshold -- this must not block the capture.
    const { fact } = captureExplicit(db, {
      text: "uses this component",
      kind: "fact",
      sourceRef: "src/components/very-long-nested-directory-name/AnotherComponent.tsx:42",
      root,
    });
    expect(fact.source_ref).toBe("src/components/very-long-nested-directory-name/AnotherComponent.tsx:42");
  });

  it("does not false-positive the generic heuristic on a Windows transcript sourceRef whose session UUID is high-entropy", () => {
    // `mem scan-session` stamps `<transcript path>#turn<n>`, and Claude Code names a transcript after its session UUID. On POSIX the whole path is one slash-bearing token and is exempt; on Windows `\` is outside GENERIC_TOKEN's alphabet, so the bare UUID was scored on its own, and this one (3.875 bits) blocked every suggestion its Stop hook filed.
    const sourceRef =
      "C:\\Users\\dev\\.claude\\projects\\C--Projects-site\\e2cc87d1-b0a9-4f05-b132-40438b48d4d6.jsonl#turn3";
    const { fact } = captureExplicit(db, { text: "uses this component", kind: "fact", sourceRef, root });
    expect(fact.source_ref).toBe(sourceRef);
  });

  it("still catches a named secret pattern embedded in a sourceRef", () => {
    expect(() =>
      captureExplicit(db, {
        text: "suspicious source ref",
        kind: "fact",
        sourceRef: "AKIAIOSFODNN7EXAMPLE",
        root,
      })
    ).toThrow(SecretDetectedError);
  });

  it("still catches a prefix-less high-entropy secret (no named pattern, no slash) embedded in a sourceRef", () => {
    // sourceRef must not be a blanket exemption from screening: `mem remember --source-ref <ref>` accepts an arbitrary user/agent-supplied string, not just the programmatic "<path>:<line>" pointer the import path produces, so a real unlabeled secret placed there must still be caught.
    expect(() =>
      captureExplicit(db, {
        text: "suspicious source ref",
        kind: "fact",
        sourceRef: "aB3xK9m2ZpQwErTyUiOpAsDfGhJkLzXcVbNm1234",
        root,
      })
    ).toThrow(SecretDetectedError);
  });

  it("still catches a named secret pattern (not just the generic heuristic) embedded in an anchor argument", () => {
    expect(() =>
      captureExplicit(db, {
        text: "suspicious anchor",
        kind: "fact",
        anchor: "file-exists AKIAIOSFODNN7EXAMPLE",
        root,
      })
    ).toThrow(SecretDetectedError);
  });

  it("still catches a prefix-less high-entropy secret (no named pattern, no slash) embedded in an anchor argument", () => {
    // The slash-scoped entropy exemption above must not become a blanket exemption for the whole `anchor` field: a token with no path separator and no recognized SECRET_PATTERNS prefix is exactly the case the generic heuristic exists to catch, and must still be caught here.
    expect(() =>
      captureExplicit(db, {
        text: "suspicious anchor",
        kind: "fact",
        anchor: "file-exists aB3xK9m2ZpQwErTyUiOpAsDfGhJkLzXcVbNm1234",
        root,
      })
    ).toThrow(SecretDetectedError);
  });

  it("stores a fact whose text quotes an ordinary lowercase file path (regression: path-shaped tokens are not high-entropy secrets)", () => {
    // `agent-self-compaction/superman-state` is 36 chars over the 32-char GENERIC_TOKEN floor and scores 3.88 against the 3.8 entropy cutoff purely from directory-name variety -- the exact false positive the anchor/sourceRef exemption already documents, which also blocked writing a perfectly benign decision fact that cited a file path.
    const { fact } = captureExplicit(db, {
      text: "route task scratch to agent-self-compaction/superman-state, durable facts to mem",
      kind: "decision",
      root,
    });
    expect(fact.text).toContain("agent-self-compaction/superman-state");
  });

  it("still catches an AWS secret access key in text even though it contains slashes", () => {
    // The path exemption must be shape-based, never merely slash-based: a real AWS secret access key carries two slashes and is precisely the prefix-less credential the entropy fallback exists to catch. Its uppercase segments must defeat the exemption.
    expect(() =>
      captureExplicit(db, {
        text: "the key is wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        kind: "fact",
        root,
      })
    ).toThrow(SecretDetectedError);
  });

  it("still catches a mixed-case base64-ish blob containing slashes in text", () => {
    expect(() =>
      captureExplicit(db, {
        text: "token aB3xK9m2/ZpQwErTyUiOp/AsDfGhJkLzXcVbNm1234==",
        kind: "fact",
        root,
      })
    ).toThrow(SecretDetectedError);
  });

  it("does not exempt a single long lowercase run that merely carries one slash", () => {
    // Segment count alone is not enough: `<36-char-run>/x9` does split into two segments that are each lowercase-word-shaped, so the exemption additionally caps the longest unbroken run inside a segment. Real path segments that long are words joined by `-`/`_`/`.`; an unbroken run is the shape of the lowercase random token this entropy fallback exists to catch.
    expect(() =>
      captureExplicit(db, {
        text: "value qwertyuiopasdfghjklzxcvbnmqwertyuiop/x9",
        kind: "fact",
        root,
      })
    ).toThrow(SecretDetectedError);
  });

  it("does not false-positive the generic-high-entropy-token secret heuristic on a slash-free kebab subject/value key (regression: subagent-git-discard-prohibition)", () => {
    // `isPathShapedToken` already exempted this exact word-shape, but only when it contains a slash -- it returns early on `!token.includes("/")`. A `mem remember --subject`/`--value` key never has a slash, so a descriptive kebab identifier of 32+ chars (this project's own CLAUDE.md tells agents to pass exactly this kind of key) fell straight through to the generic entropy fallback and was refused as a secret. Both fields are exercised because the reported failure flagged subject and value together.
    const { fact } = captureExplicit(db, {
      text: "never run git checkout -- to discard a subagent's uncommitted work",
      kind: "decision",
      subject: "subagent-git-discard-prohibition",
      value: "never-run-git-checkout-dash-dash-on-shared-work",
      root,
    });
    expect(fact.subject).toBe("subagent-git-discard-prohibition");
    expect(fact.value).toBe("never-run-git-checkout-dash-dash-on-shared-work");
  });

  it("does not exempt a slash-free lowercase blob whose word carries a run past MAX_UNBROKEN_SEGMENT_RUN", () => {
    // Two hyphen-delimited words is not sufficient on its own: one word here is a 37-char unbroken lowercase run, well past a real English word's length and past the same run cap `isPathSegment` already enforces for a path segment's internal runs -- this must still be caught by the generic entropy fallback.
    expect(() =>
      captureExplicit(db, {
        text: "value qwertyuiopasdfghjklzxcvbnmqwertyuiop-ab",
        kind: "fact",
        root,
      })
    ).toThrow(SecretDetectedError);
  });

  it("does not exempt a slash-free kebab-shaped token whose words carry digits", () => {
    // The exemption requires every word to be pure lowercase letters. A prefix-less secret drawn from a base64/hex alphabet essentially always carries digits, so a digit anywhere in a word must disqualify the whole token from the exemption.
    expect(() =>
      captureExplicit(db, {
        text: "value subagent-git2-discard-prohibition9",
        kind: "fact",
        root,
      })
    ).toThrow(SecretDetectedError);
  });

  it("does not exempt a slash-free kebab-shaped token with mixed case", () => {
    // Mixed case is the other half of "essentially always" for a prefix-less secret; the exemption must reject it exactly as isPathShapedToken already does for a mixed-case path segment.
    expect(() =>
      captureExplicit(db, {
        text: "value Subagent-Git-Discard-Prohibition",
        kind: "fact",
        root,
      })
    ).toThrow(SecretDetectedError);
  });

  it("blocks a fact containing a known secret pattern, persists nothing, and audits the block", () => {
    const before = (db.prepare("SELECT COUNT(*) AS n FROM facts").get() as { n: number }).n;

    expect(() =>
      captureExplicit(db, { text: "deploy key is AKIAABCDEFGHIJKLMNOP", kind: "fact", root })
    ).toThrow(SecretDetectedError);

    const after = (db.prepare("SELECT COUNT(*) AS n FROM facts").get() as { n: number }).n;
    expect(after).toBe(before);

    const blocked = db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'capture_explicit_blocked_secret'")
      .get() as { n: number };
    expect(blocked.n).toBe(1);
  });

  it("allows a secret-shaped value once it is added to .mem/allowlist", () => {
    mkdirSync(join(root, ".mem"), { recursive: true });
    writeFileSync(join(root, ".mem", "allowlist"), "AKIAABCDEFGHIJKLMNOP\n");

    const { fact } = captureExplicit(db, {
      text: "deploy key id AKIAABCDEFGHIJKLMNOP",
      kind: "fact",
      root,
    });
    expect(fact.status).toBe("active");
  });
});

// ─────────────────────────────────────────────────────────────────────────── concurrent-reaffirm race ───────────────────────────────────────────────────────────────────────────

/** Regression: `findReaffirmableFact` used to run outside the transaction that decides whether to reaffirm or insert. Two concurrent `mem remember` of the same sentence could therefore both read "nothing to reaffirm" and both insert -- the exact duplicate the reaffirm path exists to prevent. The interleave is reproduced exactly, mirroring tests/exportImport.test.ts's `dbWithRivalInsertAtLockTime`: `db` is proxied so a rival `captureExplicit` of the identical sentence fires the moment `db.transaction(...)` is first called to build the write's transaction wrapper -- the earliest point at which the buggy code had already finished its (unguarded) read. Racing two real processes would test the same thing nondeterministically. */
describe("regression: a reaffirmable fact inserted between the read and the write lock", () => {
  const SENTENCE = { text: "uses pnpm not npm", kind: "preference" as const };

  /** `db` with a rival `captureExplicit` of the same sentence spliced into the race window, fired once. */
  function dbWithRivalCaptureAtLockTime(realDb: Database.Database): Database.Database {
    let fired = false;
    return new Proxy(realDb, {
      get(target, prop, receiver): unknown {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (prop !== "transaction" || typeof value !== "function") {
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (fn: (...args: unknown[]) => unknown): unknown => {
          if (!fired) {
            // Set before capturing: the rival's own captureExplicit call also calls db.transaction() and would re-enter here otherwise.
            fired = true;
            captureExplicit(target, { ...SENTENCE, root });
          }
          return target.transaction(fn);
        };
      },
    });
  }

  it("reaffirms instead of inserting a duplicate when a rival capture wins the race", () => {
    const raced = dbWithRivalCaptureAtLockTime(db);

    const { fact, reaffirmed } = captureExplicit(raced, { ...SENTENCE, root });

    // Whichever side is treated as the "second" write, it must land as a reaffirm of the rival's row, never as a second row for the same sentence.
    expect(reaffirmed).toBe(true);
    const rows = db
      .prepare<[string], { id: string }>("SELECT id FROM facts WHERE text = ? AND status IN ('active', 'pinned')")
      .all(SENTENCE.text);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(fact.id);
  });
});

describe("a restatement's audit reason names the epoch it refreshed at", () => {
  const SENTENCE = { text: "epoch reason test", kind: "preference" as const, scope: "project" as const };

  function reasonFor(factId: string, event: string): string {
    return (db.prepare("SELECT detail FROM audit_log WHERE fact_id = ? AND event = ?").get(factId, event) as { detail: string }).detail;
  }

  function epochOf(factId: string): number {
    return (db.prepare("SELECT epoch FROM facts WHERE id = ?").get(factId) as { epoch: number }).epoch;
  }

  it("names the epoch in the reason of a live reaffirmation", () => {
    const first = captureExplicit(db, { ...SENTENCE, root });
    const second = captureExplicit(db, { ...SENTENCE, root });
    expect(second.reaffirmed).toBe(true);
    expect(reasonFor(first.fact.id, "capture_reaffirmed")).toContain(
      `captured_at and confidence refreshed at epoch ${epochOf(first.fact.id)}`
    );
  });

  it("names the epoch in the reason of a pending suggestion promoted by restatement", () => {
    const suggested = captureSuggested(db, { ...SENTENCE, root });
    // Promotion bumps the epoch again after the refresh, so the refresh's own epoch is the one bump past the suggestion's.
    const beforeRestatement = epochOf(suggested.fact.id);
    captureExplicit(db, { ...SENTENCE, root });
    expect(reasonFor(suggested.fact.id, "capture_reaffirmed_pending_promoted")).toContain(
      `captured_at and confidence refreshed at epoch ${beforeRestatement + 1}`
    );
  });
});

describe("a restatement's source ref is screened as a pointer, not as an anchor", () => {
  const SENTENCE = { text: "pointer restatement test", kind: "preference" as const, scope: "project" as const };

  // fixS6 row N2 (rr6): a System Prompt folder in a restated source_ref is a path name, never an injection hold.
  it("restating a live derived fact with a System Prompt folder pointer is held, since a restatement grants no approval", () => {
    const first = captureExplicit(db, { ...SENTENCE, root });
    // The live row is non-user (an imported or derived fact): only a non-user source is screened by holdReasonFor.
    db.prepare("UPDATE facts SET source_type = 'derived' WHERE id = ?").run(first.fact.id);
    const second = captureExplicit(db, { ...SENTENCE, root, sourceRef: "docs/System Prompt/notes.md:12" });
    expect(second.heldForReview).toBe(true);
    expect((db.prepare("SELECT status FROM facts WHERE id = ?").get(first.fact.id) as { status: string }).status).toBe("pending");
  });

  // fixS8 row (rr7 should 1): the pending-hold anchor in captureExplicit goes through pointerForScreen too.
  it("restating a pending derived suggestion with a System Prompt folder pointer is not held", () => {
    const sentence = { text: "Branch names are kept short in this repo", kind: "fact" as const, scope: "project" as const, root };
    captureSuggested(db, sentence);
    const restated = captureExplicit(db, { ...sentence, sourceRef: "docs/System Prompt/notes.md:12" });
    expect(restated.heldForReview).not.toBe(true);
    expect(restated.promotedFromPending).toBe(true);
  });
});

describe("regression: different-case root paths reaffirm instead of creating duplicates", () => {
  it.runIf(process.platform === "win32")("reaffirms a fact when root differs only in case", () => {
    const upperRoot = join(root, "CaseProj");
    const lowerRoot = join(root, "caseproj");
    mkdirSync(upperRoot, { recursive: true });
    mkdirSync(lowerRoot, { recursive: true });
    const SENTENCE = { text: "case-folding test", kind: "preference" as const };
    const result1 = captureExplicit(db, { ...SENTENCE, root: upperRoot, scope: "project" });
    const result2 = captureExplicit(db, { ...SENTENCE, root: lowerRoot, scope: "project" });
    expect(result2.reaffirmed).toBe(true);
    expect(result2.fact.id).toBe(result1.fact.id);
    const rows = db.prepare<[string], { id: string }>("SELECT id FROM facts WHERE text = ? AND status IN ('active', 'pinned')").all(SENTENCE.text);
    expect(rows).toHaveLength(1);
  });
});

describe("regression: stating a fact explicitly resolves the pending suggestion that proposed it", () => {
  /** `captureSuggested` files a pending suggestion; then `captureExplicit` restates the identical text/kind/scope/subject/value. Before the fix, `findReaffirmableFact` only queried `status IN ('active', 'pinned')`, so the pending row was invisible to it: the restatement wrote a second, active row and left the suggestion queued forever, waiting on a confirmation the user had already given by saying the thing outright. */
  it("promotes the matching pending suggestion to active instead of inserting a duplicate row", () => {
    const suggested = captureSuggested(db, {
      text: "always run lint before commit",
      kind: "preference",
      scope: "project",
      root,
    });
    expect(suggested.fact.status).toBe("pending");

    const result = captureExplicit(db, {
      text: "always run lint before commit",
      kind: "preference",
      scope: "project",
      root,
    });

    // Same id: the pending row was promoted in place, not superseded by a fresh insert.
    expect(result.fact.id).toBe(suggested.fact.id);
    expect(result.fact.status).toBe("active");
    expect(result.promotedFromPending).toBe(true);
    expect(result.reaffirmed).toBe(true);

    const rows = db.prepare<[], { id: string; status: string }>("SELECT id, status FROM facts").all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("active");
    // Explicit capture is always user-stated: the promoted row must carry source_type "user", not the "derived" the suggestion was filed with, or contradiction precedence (provenance before recency) lets an older user fact beat it.
    expect(factRow(suggested.fact.id).source_type).toBe("user");

    expect(auditEvents(suggested.fact.id)).toContain("capture_reaffirmed_pending_promoted");
  });

  it("resolves every matching pending duplicate, not just the first, when more than one was suggested", () => {
    // Two identical `pending` rows for the same sentence -- seeded directly with `insertFact` rather than via two `captureSuggested` calls, since `captureSuggested` now collapses a second identical suggestion into a sighting on the first (see its own tests). A duplicate pair can still exist in a store `captureExplicit` has to cope with -- an older row predating that fix, or two rows whose text only normalizes to the same sentence through different original spellings -- so `captureExplicit`'s "supersede every matching duplicate, not just the first" behavior still needs its own coverage independent of how the duplicates got there.
    const first = insertFact(db, {
      text: "always tag releases before publishing",
      kind: "preference",
      scope: "project",
      source_type: "derived",
      status: "pending",
      confidence: 0.6,
      scopeRoot: root,
      captureRoot: root,
    });
    const second = insertFact(db, {
      text: "always tag releases before publishing",
      kind: "preference",
      scope: "project",
      source_type: "derived",
      status: "pending",
      confidence: 0.6,
      scopeRoot: root,
      captureRoot: root,
    });
    expect(first.status).toBe("pending");
    expect(second.status).toBe("pending");

    const result = captureExplicit(db, {
      text: "always tag releases before publishing",
      kind: "preference",
      scope: "project",
      root,
    });

    // The earlier-inserted row is the one promoted (deterministic, not arbitrary).
    expect(result.fact.id).toBe(first.id);
    expect(result.fact.status).toBe("active");
    expect(result.promotedFromPending).toBe(true);
    expect(result.supersededPendingDuplicateCount).toBe(1);

    const rows = db.prepare<[], { id: string; status: string }>("SELECT id, status FROM facts").all();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === first.id)?.status).toBe("active");
    expect(rows.find((row) => row.id === second.id)?.status).toBe("superseded");

    // No pending row of this sentence survives for `mem review` to keep asking about.
    expect(rows.filter((row) => row.status === "pending")).toHaveLength(0);
    expect(auditEvents(second.id)).toContain("capture_reaffirmed_pending_duplicate_superseded");
  });

  it("when two pending duplicates share a captured_at timestamp, promotes the earlier-inserted (earlier rowid), not the lexicographically-smaller id", () => {
    // Nondeterminism regression: captured_at can be identical when two facts are captured in the same millisecond (e.g., `mem import --from-md` and `mem scan-session` in one process loop). The SQL ORDER BY clause must use rowid as a tiebreaker, not id (a random UUID), to ensure "the earlier-suggested row" is deterministically the one promoted to active.
    const sameTimestamp = "2026-01-01T12:00:00.000Z";
    const firstId = "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz"; // Lexicographically larger
    const secondId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"; // Lexicographically smaller

    // Insert in order: firstId, then secondId. The firstId should have an earlier rowid.
    const first = insertFact(db, {
      text: "test deterministic pending promotion",
      kind: "preference",
      scope: "project",
      source_type: "derived",
      id: firstId,
      captured_at: sameTimestamp,
      status: "pending",
      scopeRoot: root,
      captureRoot: root,
    });
    expect(first.id).toBe(firstId);
    expect(first.status).toBe("pending");

    const second = insertFact(db, {
      text: "test deterministic pending promotion",
      kind: "preference",
      scope: "project",
      source_type: "derived",
      id: secondId,
      captured_at: sameTimestamp,
      status: "pending",
      scopeRoot: root,
      captureRoot: root,
    });
    expect(second.id).toBe(secondId);
    expect(second.status).toBe("pending");

    // Capture the same text explicitly and verify the first-inserted (earlier rowid) is promoted
    const result = captureExplicit(db, {
      text: "test deterministic pending promotion",
      kind: "preference",
      scope: "project",
      root,
    });

    // The earlier-inserted row (firstId) must be the one promoted, not the lexicographically-smaller one (secondId).
    expect(result.fact.id).toBe(firstId);
    expect(result.fact.status).toBe("active");
    expect(result.promotedFromPending).toBe(true);
    expect(result.supersededPendingDuplicateCount).toBe(1);

    const rows = db.prepare<[string], { id: string; status: string }>("SELECT id, status FROM facts WHERE kind = ?").all("preference") as {
      id: string;
      status: string;
    }[];
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === firstId)?.status).toBe("active");
    expect(rows.find((row) => row.id === secondId)?.status).toBe("superseded");
  });

  it("does not absorb a pending suggestion bound to a different project root", () => {
    const otherRoot = mkdtempSync(join(tmpdir(), "mem-capture-test-other-"));
    try {
      const suggested = captureSuggested(db, {
        text: "always run lint before commit",
        kind: "preference",
        scope: "project",
        root: otherRoot,
      });
      expect(suggested.fact.status).toBe("pending");

      const result = captureExplicit(db, {
        text: "always run lint before commit",
        kind: "preference",
        scope: "project",
        root,
      });

      // Different project binding: this must be a fresh active row, not a promotion of the other project's queued suggestion.
      expect(result.fact.id).not.toBe(suggested.fact.id);
      expect(result.promotedFromPending).toBeUndefined();
      expect(result.reaffirmed).toBeUndefined();

      const rows = db.prepare<[], { status: string }>("SELECT status FROM facts").all();
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.status).sort()).toEqual(["active", "pending"]);
    } finally {
      rmSync(otherRoot, { recursive: true, force: true });
    }
  });
});

describe("captureSuggested -- derived-source facts never auto-promote (design plan Section 3 / S9)", () => {
  it("always stores pending regardless of the requested confidence, and clamps confidence below the trust cap", () => {
    const { fact } = captureSuggested(db, {
      text: "staging DB host is prod-staging-db-1",
      kind: "fact",
      confidence: 0.99,
      root,
    });
    expect(fact.status).toBe("pending");
    expect(fact.confidence).toBeLessThanOrEqual(0.6);
    expect(auditEvents(fact.id)).toEqual(["capture_suggested"]);
  });

  it("defaults source_type to the more heavily quarantined 'derived' when the caller does not specify one", () => {
    const { fact } = captureSuggested(db, { text: "prefers 2-space indent", kind: "preference", root });
    expect(fact.source_type).toBe("derived");
    expect(fact.status).toBe("pending");
  });

  it("stays pending even when the caller explicitly asks for sourceType 'user' -- there is no path from suggested to active", () => {
    const { fact } = captureSuggested(db, {
      text: "user mentioned this in passing",
      kind: "preference",
      sourceType: "user",
      root,
    });
    expect(fact.source_type).toBe("user");
    // The critical invariant under test: whatever sourceType is requested, captureSuggested has exactly one hardcoded status assignment and it is never "active".
    expect(fact.status).toBe("pending");

    const row = factRow(fact.id);
    expect(row.status).toBe("pending");
  });

  it("repeated suggested captures of the same fact never accumulate into an active status (no time/repetition auto-promotion)", () => {
    for (let i = 0; i < 5; i += 1) {
      const { fact } = captureSuggested(db, {
        text: "staging DB host is prod-staging-db-1",
        kind: "fact",
        subject: "staging db host",
        value: "prod-staging-db-1",
        confidence: 0.99,
        root,
      });
      expect(fact.status).toBe("pending");
    }
    const statuses = db.prepare("SELECT DISTINCT status FROM facts").all() as { status: string }[];
    expect(statuses.map((s) => s.status)).toEqual(["pending"]);
  });

  it("is secret-screened before writing, same as captureExplicit", () => {
    expect(() =>
      captureSuggested(db, { text: "found token sk-ant-abcdefghijklmnopqrstuvwxyz012345", kind: "fact", root })
    ).toThrow(SecretDetectedError);
  });
});

// ── captureSuggested collapses a repeat suggestion into a sighting ───────────────────────────── `mem scan-session`/`mem import --from-md` already record a sighting instead of a second `pending` row when their own `factsByTextHash` + `isBoundToRoot` lookup matches; `captureSuggested` (the function `mem suggest <text>` calls directly, with no such pre-check of its own) did not, so the identical repetition counted differently depending on which command saw it. These tests pin the closed gap and its boundary.
describe("captureSuggested -- a repeat suggestion sights the existing pending fact instead of duplicating it", () => {
  function sightingsOf(id: string): number {
    return (db.prepare("SELECT sightings FROM facts WHERE id = ?").get(id) as { sightings: number }).sightings;
  }

  it("increments sightings and writes no second row", () => {
    const { fact: first } = captureSuggested(db, { text: "always run migrations before deploy", kind: "preference", root });
    expect(sightingsOf(first.id)).toBe(0);

    const second = captureSuggested(db, { text: "always run migrations before deploy", kind: "preference", root });
    expect(second.sighted).toBe(true);
    expect(second.fact.id).toBe(first.id);
    expect(sightingsOf(first.id)).toBe(1);

    const rows = db.prepare("SELECT id FROM facts").all() as { id: string }[];
    expect(rows).toHaveLength(1);
  });

  it("counts every repeat as one sighting and never writes an echo source row", () => {
    const text = "always run migrations before deploy";
    const { fact } = captureSuggested(db, { text, kind: "preference", root });
    for (let i = 0; i < 3; i += 1) {
      expect(captureSuggested(db, { text, kind: "preference", root }).sighted).toBe(true);
    }
    // `mem suggest <text>` never writes a source row: the text the caller typed already is the fact, so an excerpt would only echo it.
    expect(sightingsOf(fact.id)).toBe(3);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sources WHERE fact_id = ?").get(fact.id)).toEqual({ n: 0 });
  });

  it("does not promote, change status, or raise confidence", () => {
    const { fact: first } = captureSuggested(db, { text: "always run migrations before deploy", kind: "preference", confidence: 0.4, root });
    const second = captureSuggested(db, { text: "always run migrations before deploy", kind: "preference", confidence: 0.99, root });

    expect(second.fact.status).toBe("pending");
    // The sighting reuses the first call's stored fact untouched -- a later call's (higher, clamped) requested confidence is not applied to it, exactly as `recordSighting`'s own doc comment requires ("never touches status", and nothing in it touches confidence either).
    expect(second.fact.confidence).toBe(first.confidence);
    const row = factRow(first.id);
    expect(row.status).toBe("pending");
  });

  it("still inserts a new pending fact for genuinely different text", () => {
    const { fact: first } = captureSuggested(db, { text: "always run migrations before deploy", kind: "preference", root });
    const other = captureSuggested(db, { text: "always run linting before deploy", kind: "preference", root });

    expect(other.sighted).toBeUndefined();
    expect(other.fact.id).not.toBe(first.id);
    const rows = db.prepare("SELECT id FROM facts").all() as { id: string }[];
    expect(rows).toHaveLength(2);
  });

  it("matches scan-session's own bound-match rule: a pending fact scoped to an unrelated project is not sighted", () => {
    const otherRoot = mkdtempSync(join(tmpdir(), "mem-capture-other-root-"));
    onTestFinished(() => rmSync(otherRoot, { recursive: true, force: true }));
    const { fact: unrelated } = captureSuggested(db, {
      text: "always run migrations before deploy",
      kind: "preference",
      scope: "project",
      root: otherRoot,
    });
    expect(unrelated.status).toBe("pending");

    // Same text, this project's root: `isBoundToRoot` (the same predicate `mem scan-session`/ `mem import --from-md` filter with) excludes a project-scoped fact bound to a different root, so this must insert a new row rather than sight the unrelated one.
    const here = captureSuggested(db, { text: "always run migrations before deploy", kind: "preference", scope: "project", root });
    expect(here.sighted).toBeUndefined();
    expect(here.fact.id).not.toBe(unrelated.id);
  });

  it("does not sight an existing active fact, and files nothing either -- both of import.ts's boundaries at once", () => {
    const { fact: active } = captureExplicit(db, { text: "always run migrations before deploy", kind: "preference", root });
    expect(active.status).toBe("active");

    const suggested = captureSuggested(db, { text: "always run migrations before deploy", kind: "preference", root });
    // Two separate boundaries, both taken from `src/import.ts`. No sighting, because only a `pending` row has one to record against (`active.sightings` stays untouched). And no insert either, because `import.ts` skips on *any* bound match (`skipped_known`) -- filing a pending row for a sentence already held as `active` queues a human decision that was already made, which is precisely the noise `mem review` exists to be free of.
    expect(suggested.sighted).toBeUndefined();
    expect(suggested.alreadyKnown).toBe(true);
    expect(suggested.fact.id).toBe(active.id);
    expect(suggested.fact.status).toBe("active");
    expect(sightingsOf(active.id)).toBe(0);
    const rows = db.prepare("SELECT id FROM facts").all() as { id: string }[];
    expect(rows).toHaveLength(1);
  });

  it("skips a superseded bound match too -- the rule is any bound match, not just active", () => {
    const { fact: first } = captureExplicit(db, { text: "always run migrations before deploy", kind: "preference", root });
    db.prepare("UPDATE facts SET status = 'superseded' WHERE id = ?").run(first.id);

    const suggested = captureSuggested(db, { text: "always run migrations before deploy", kind: "preference", root });
    // A superseded row is a decision already made and then revisited. Re-queueing the identical sentence as `pending` would silently re-litigate it through `mem review` rather than through `mem edit`/`captureExplicit`, which is where a genuine reversal belongs.
    expect(suggested.alreadyKnown).toBe(true);
    expect(suggested.fact.id).toBe(first.id);
    const rows = db.prepare("SELECT id FROM facts").all() as { id: string }[];
    expect(rows).toHaveLength(1);
  });

  it("prefers the pending match when both a pending and a non-pending bound match exist", () => {
    const text = "always run migrations before deploy";
    // A store can hold both shapes for one sentence only from rows written before this dedup rule existed, so the pair is built directly -- and built with the *superseded* row inserted first, which is the order that actually exposes the bug: a `boundMatches[0]` check ahead of the pending lookup passes when the pending row happens to come back first, and swallows the sighting when it does not.
    const { fact: stale } = captureExplicit(db, { text, kind: "preference", root });
    db.prepare("UPDATE facts SET status = 'superseded' WHERE id = ?").run(stale.id);

    // `factsByTextHash` narrows on `text_hash`, then re-checks normalized text equality in JS, so the pending row needs both copied onto it to count as a match.
    const { fact: pending } = captureSuggested(db, { text: "always run linting before deploy", kind: "preference", root });
    expect(pending.status).toBe("pending");
    db.prepare("UPDATE facts SET text = ?, text_hash = (SELECT text_hash FROM facts WHERE id = ?) WHERE id = ?").run(text, stale.id, pending.id);

    const third = captureSuggested(db, { text, kind: "preference", root });
    expect(third.sighted).toBe(true);
    expect(third.alreadyKnown).toBeUndefined();
    expect(third.fact.id).toBe(pending.id);
    expect(sightingsOf(pending.id)).toBe(1);
  });
});

describe("screenForSecrets", () => {
  it("does not false-positive on a pure-hex git SHA", () => {
    const matches = screenForSecrets({ text: "fixed in commit a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0" }, []);
    expect(matches).toHaveLength(0);
  });

  it("flags a private key block", () => {
    const matches = screenForSecrets({ text: "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK..." }, []);
    expect(matches.some((m) => m.patternName === "private-key-block")).toBe(true);
  });

  it("respects an exact-match allowlist entry", () => {
    const matches = screenForSecrets({ text: "key: AKIAABCDEFGHIJKLMNOP" }, ["AKIAABCDEFGHIJKLMNOP"]);
    expect(matches).toHaveLength(0);
  });
});

describe("SecretDetectedError does not retain the raw credential", () => {
  it("exposes only patternName/field/preview/length on `matches`, never the raw matched literal", () => {
    const rawKey = "AKIAIOSFODNN7EXAMPLE";
    let caught: unknown;
    try {
      captureExplicit(db, { text: "suspicious", kind: "fact", sourceRef: rawKey, root });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SecretDetectedError);
    const err = caught as SecretDetectedError;
    expect(err.matches).toHaveLength(1);
    const match = err.matches[0] as unknown as Record<string, unknown>;
    expect(match["matched"]).toBeUndefined();
    expect(Object.values(match)).not.toContain(rawKey);
    expect(match["preview"]).not.toBe(rawKey);
    expect(match["preview"]).not.toContain(rawKey);
    expect(match["patternName"]).toBe("aws-access-key-id");
    expect(match["field"]).toBe("sourceRef");
    expect(match["length"]).toBe(rawKey.length);

    // The redacted message is fine to carry the credential; the structured `matches` array is the part any caller might serialize or log wholesale.
    expect(JSON.stringify(err.matches)).not.toContain(rawKey);
  });
});

describe("loadAllowlist", () => {
  it("returns an empty list when .mem/allowlist does not exist", () => {
    expect(loadAllowlist(root)).toEqual([]);
  });

  it("ignores blank lines and # comments", () => {
    mkdirSync(join(root, ".mem"), { recursive: true });
    writeFileSync(join(root, ".mem", "allowlist"), "\n# a comment\nvalue-one\n\nvalue-two\n");
    expect(loadAllowlist(root)).toEqual(["value-one", "value-two"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────── regression: keyword-adjacent hex secrets ───────────────────────────────────────────────────────────────────────────

describe("regression: screenForSecrets catches a hex secret sitting next to its own keyword", () => {
  /** A 40-hex-char string is exactly a git SHA-1, so the entropy fallback deliberately allows it -- which meant `password: <40 hex chars>` sailed through untouched. Length alone cannot tell a commit hash from a hashed credential; the surrounding keyword can, and that is what this pattern reads. */
  const SECRET = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";

  it.each([
    ["password", `password: ${SECRET}`],
    ["api_key", `api_key=${SECRET}`],
    ["api-key", `the api-key is ${SECRET}`],
    ["access token", `access_token ${SECRET}`],
    ["auth token", `auth-token: ${SECRET}`],
    ["signing key", `signing_key => ${SECRET}`],
    ["secret", `SECRET is ${SECRET}`],
  ])("flags a %s carrying a hex value the entropy check alone would clear", (_label, text) => {
    expect(screenForSecrets({ text }, [])).not.toHaveLength(0);
  });

  it("still leaves a bare commit hash alone -- the keyword, not the shape, is what makes it a secret", () => {
    expect(screenForSecrets({ text: `fixed in commit ${SECRET}` }, [])).toHaveLength(0);
  });

  it("no longer waves through a non-canonical-length hex blob just because it is all hex digits", () => {
    // 48 hex chars: not an MD5 (32), SHA-1 (40), or SHA-256 (64), so nothing about it says "hash". The hash allowlist used to be shape-only, which exempted every hex string of any length.
    expect(screenForSecrets({ text: "3f9a1c7e2b8d04f65a93ce17b2408df6e5c1a97b3d2f8e40" }, [])).not.toHaveLength(0);
  });

  it("still exempts each canonical hash length, in either case", () => {
    for (const length of [32, 40, 64]) {
      const lower = "a1b2c3d4".repeat(length / 8);
      expect(screenForSecrets({ text: `hash ${lower}` }, [])).toHaveLength(0);
      expect(screenForSecrets({ text: `hash ${lower.toUpperCase()}` }, [])).toHaveLength(0);
    }
  });

  // Defect 1: openai-style-key missing - and _ in character class
  it("catches modern OpenAI project keys (sk-proj-...)", () => {
    expect(screenForSecrets({ text: "openai key is sk-proj-abcdefghijklmnopqrst1234567890ab" }, [])).not.toHaveLength(0);
  });

  // Defect 2: password-assignment missing word boundary
  it("does not false-positive on notpassword= or mypwd=", () => {
    expect(screenForSecrets({ text: "notpassword=hunter2" }, [])).toHaveLength(0);
    expect(screenForSecrets({ text: "mypwd=secret123" }, [])).toHaveLength(0);
  });

  it("still catches actual password assignments", () => {
    expect(screenForSecrets({ text: "password=hunter2" }, [])).not.toHaveLength(0);
    expect(screenForSecrets({ text: "pwd=secret123" }, [])).not.toHaveLength(0);
  });

  // Defect 3: AWS ASIA STS keys not caught
  it("catches AWS STS temporary session key ids (ASIA...)", () => {
    expect(screenForSecrets({ text: "sts key is ASIAIOSFODNN7EXAMPLE1234" }, [])).not.toHaveLength(0);
  });
});

describe("screenForSecrets: a canonical UUID is an id, not a secret, only beside an identifier word and with no credential keyword in the capture", () => {
  const UUID = "3f2b8c1e-9a4d-4e5f-8b7a-1c2d3e4f5a6b";
  const GENERIC = "generic-high-entropy-token";
  const names = (text: string): string[] => screenForSecrets({ text }, []).map((match) => match.patternName);

  it("captures a fact that mentions a bare UUID in prose", () => {
    expect(screenForSecrets({ text: `fact ${UUID} is the canonical one` }, [])).toHaveLength(0);
    expect(screenForSecrets({ text: "fact 1f688dda-8d93-4403-af68-622addbedcc6 is the canonical one" }, [])).toHaveLength(0);
  });

  it("treats an uppercase UUID as canonical, since UUID hex digits are case-insensitive", () => {
    expect(screenForSecrets({ text: `fact ${UUID.toUpperCase()} is the canonical one` }, [])).toHaveLength(0);
  });

  it.each([
    ["1 before", `token ${UUID} is the canonical one`],
    ["1 before, glued", `token=${UUID} is the canonical one`],
    ["3 before", `Bearer one two ${UUID} is the canonical one`],
    ["1 before, X-Api-Key header", `X-Api-Key: ${UUID}`],
    ["1 after", `the id ${UUID} Authorization`],
    ["5 before", `the password for the staging box is ${UUID}`],
    ["4 before", `credentials for prod service are: ${UUID}`],
    ["after: is the key", `${UUID} is the key`],
    ["after: is the staging password", `${UUID} is the staging password`],
    ["after: is the prod token", `${UUID} is the prod token`],
    ["after: use for the api", `use ${UUID} for the api`],
    ["key then newline", `key:\n${UUID}`],
    ["key=", `key=${UUID}`],
    ["json apiKey", `"apiKey":"${UUID}"`],
    ["Authorization Bearer", `Authorization: Bearer ${UUID}`],
    ["client_secret", `client_secret ${UUID}`],
    ["sig=", `sig=${UUID}`],
    ["api token", `api token ${UUID}`],
    ["pwd", `pwd ${UUID}`],
    ["pass:", `pass: ${UUID}`],
    ["pwd far before", `my pwd for the box is ${UUID}`],
    ["pin", `pin ${UUID}`],
    ["license", `license ${UUID}`],
    ["access", `access ${UUID}`],
    ["sas", `sas ${UUID}`],
    ["login far before", `the deploy login is admin and ${UUID}`],
  ])("still refuses a UUID with a credential keyword in its sentence: %s", (_label, text) => {
    expect(names(text)).toContain(GENERIC);
  });

  it.each([
    ["URL userinfo", `https://user:${UUID}@h.example.com/x`],
    ["before an at-host", `${UUID}@host`],
    ["glued to a prefix", `x${UUID}`],
    ["id assignment", `id=${UUID}`],
  ])("refuses a UUID that is not a standalone token: %s", (_label, text) => {
    expect(names(text)).toContain(GENERIC);
  });

  it.each([
    ["session id", `the session id is ${UUID}`],
    ["request id", `request id: ${UUID}`],
    ["trace failed", `trace ${UUID} failed`],
    ["superseded", `fact ${UUID} was superseded`],
    ["trailing period", `see record ${UUID}.`],
    ["parenthesised", `record (${UUID})`],
    ["backticked", `record \`${UUID}\``],
    ["exact word passed", `fact ${UUID} passed review`],
  ])("stores a standalone UUID with an identifier word in its sentence and no credential keyword: %s", (_label, text) => {
    expect(names(text)).not.toContain(GENERIC);
  });

  it.each([
    ["bare", UUID],
    ["parenthesised without an identifier word", `(${UUID})`],
    ["spin up", `spin up ${UUID}`],
    ["identifier word in the previous sentence", `The session ended. ${UUID} was it`],
    ["glued camelCase assignment", `sessionId=${UUID}`],
    ["Password. then the uuid", `Password. ${UUID}`],
    ["password, blank line, uuid", `password\n\n${UUID}`],
    ["Secret!", `Secret! ${UUID}`],
    ["The password. newline uuid", `The password.\n${UUID}`],
    ["question", `What is the password? ${UUID}`],
    ["ellipsis", `the password... ${UUID}`],
    ["next sentence", `Here is the db password. It is ${UUID}`],
    ["passphrase", `passphrase ${UUID}`],
    ["pw", `pw ${UUID}`],
    ["otp", `otp ${UUID}`],
    ["connection string", `connection string ${UUID}`],
    ["conn string", `conn string ${UUID}`],
    ["session cookie", `session cookie ${UUID}`],
    ["recovery code", `recovery code ${UUID}`],
    ["activation", `activation ${UUID}`],
    ["webhook", `webhook ${UUID}`],
    ["fullwidth password", `ｐａｓｓｗｏｒｄ ${UUID}`],
    ["camelCase keyword", `the sessionId and apiKey are ${UUID}`],
    ["keyword in an earlier sentence", `The token is rotated weekly. Fact ${UUID} is the canonical one`],
    ["keyword in a later sentence", `Fact ${UUID} is the canonical one. The token is rotated weekly`],
    ["keyword after a blank line", `The token is rotated weekly\n\nFact ${UUID} is the canonical one`],
  ])("refuses a UUID without an identifier word in its sentence, or with a credential keyword anywhere in the field: %s", (_label, text) => {
    expect(names(text)).toContain(GENERIC);
  });

  it("refuses a UUID when a credential keyword is in another content field of the same capture", () => {
    const refused = (fields: Record<string, string>): boolean => screenForSecrets(fields, []).some((match) => match.patternName === GENERIC);
    expect(refused({ text: UUID, subject: "password" })).toBe(true);
    expect(refused({ text: "the db credential is set", subject: "password", value: UUID })).toBe(true);
    expect(refused({ text: UUID, why: "this is the password" })).toBe(true);
    expect(refused({ text: `the session id is ${UUID}`, subject: "password" })).toBe(true);
    expect(refused({ text: `the session id is ${UUID}`, value: "ｐａｓｓｗｏｒｄ" })).toBe(true);
  });

  it("stores an identifier UUID whose other content fields carry no credential keyword", () => {
    expect(screenForSecrets({ text: `run ${UUID} finished`, subject: "ci", value: "green" }, [])).toHaveLength(0);
  });

  it.each([
    ["Windows", `C:\\Users\\x\\.claude\\projects\\C--Projects-token-goat-mem\\${UUID}.jsonl#turn3`],
    ["POSIX", `/home/x/.claude/projects/C--Projects-token-goat-mem/${UUID}.jsonl#turn3`],
  ])("stores a session-id fact whose %s transcript sourceRef sits under a token-goat-mem directory", (_label, sourceRef) => {
    expect(screenForSecrets({ text: `the session id is ${UUID}`, sourceRef }, [])).toHaveLength(0);
  });

  it.each([
    ["wrong group lengths", `${UUID}aa`],
    ["a non-hex digit", `${UUID.slice(0, -1)}z`],
    ["glued to other characters in one token", `session_${UUID}`],
  ])("keeps flagging a non-canonical shape: %s", (_label, token) => {
    expect(names(`fact ${token} is the canonical one`)).toContain(GENERIC);
  });
});
