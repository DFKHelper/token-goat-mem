/** Capture context (host, model, project) on every capture path, and the "held in N projects / M hosts" display. Every fixture is HAND-DERIVED (synthetic sentences, example.invalid remotes) except the SessionStart payload shape, which is FORMAT-DERIVED from Claude Code's hooks reference (https://code.claude.com/docs/en/hooks.md, "SessionStart input", read 2026-11-22; `model` is optional there and exists on that event only). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";

import { captureExplicit, captureSuggested } from "../src/capture.js";
import { CLAUDE_CODE_HOST, detectCaptureHost } from "../src/captureContext.js";
import { openDb } from "../src/db.js";
import { parseHookEnvelope } from "../src/hook-envelope.js";
import { buildHintFormat, type HintFormatOptions, type HintFormatResult } from "../src/integration-seam.js";
import { resolveProjectIdentity } from "../src/projectIdentity.js";
import { fileTranscriptSuggestions } from "../src/sessionCapture.js";
import { getFactById, insertFact } from "../src/storage.js";
import { TOOL_NAMES } from "../src/wiring.js";
import { writeCheckout } from "./support/gitCheckout.js";
import { openTemplateStore } from "./support/templateStore.js";

const PREF = "Prefer small focused commits over large batches.";
/** Far above any runner's wall time, so the soft retrieval budget never truncates a result under test. */
const NO_TRUNCATION_BUDGET_MS = 3_600_000;

function hint(options: HintFormatOptions): Promise<HintFormatResult> {
  return buildHintFormat({ retrievalBudgetMs: NO_TRUNCATION_BUDGET_MS, ...options });
}

let base: string;
let dbPath: string;
let db: Database.Database;

/** A checkout under `base` whose remote is a synthetic host, so `resolveProjectIdentity` yields a real identity for it. */
function checkout(name: string): string {
  return writeCheckout(join(base, name), { remotes: { origin: `https://git.example.invalid/team/${name}.git` } });
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "mem-capture-context-"));
  dbPath = join(base, "mem.db");
  db = openTemplateStore(dbPath);
  vi.stubEnv("CLAUDECODE", "1");
});

afterEach(() => {
  vi.unstubAllEnvs();
  db.close();
  rmSync(base, { recursive: true, force: true });
});

describe("detectCaptureHost", () => {
  it("names Claude Code only when CLAUDECODE is 1, and the name is a wired tool", () => {
    expect(detectCaptureHost({ CLAUDECODE: "1" })).toBe(CLAUDE_CODE_HOST);
    expect(TOOL_NAMES as readonly string[]).toContain(CLAUDE_CODE_HOST);
    expect(detectCaptureHost({})).toBeNull();
    expect(detectCaptureHost({ CLAUDECODE: "" })).toBeNull();
    expect(detectCaptureHost({ CLAUDECODE: "true" })).toBeNull();
  });
});

describe("every capture path stores host and project", () => {
  it("captureExplicit (mem remember)", () => {
    const root = checkout("alpha");
    const fact = captureExplicit(db, { text: PREF, kind: "preference", scope: "project", root }).fact;
    const stored = getFactById(db, fact.id);
    expect(stored?.captured_host).toBe(CLAUDE_CODE_HOST);
    expect(stored?.captured_project).toBe(resolveProjectIdentity(root));
    expect(stored?.captured_project).not.toBeNull();
    expect(stored?.captured_model).toBeNull();
  });

  it("captureExplicit with global scope still records the project it was captured in", () => {
    const root = checkout("alpha");
    const stored = getFactById(db, captureExplicit(db, { text: PREF, kind: "preference", root }).fact.id);
    expect(stored?.scope).toBe("global");
    expect(stored?.captured_project).toBe(resolveProjectIdentity(root));
  });

  it("captureSuggested (mem suggest, mem import --from-md)", () => {
    const root = checkout("alpha");
    const fact = captureSuggested(db, { text: PREF, kind: "preference", scope: "project", root }).fact;
    const stored = getFactById(db, fact.id);
    expect(stored?.status).toBe("pending");
    expect(stored?.captured_host).toBe(CLAUDE_CODE_HOST);
    expect(stored?.captured_project).toBe(resolveProjectIdentity(root));
  });

  it("the hook-derived transcript scan (mem scan-session, mem reflect)", () => {
    const root = checkout("alpha");
    const transcriptPath = join(root, "transcript.jsonl");
    writeFileSync(
      transcriptPath,
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "Never commit generated files to the repository." }] } }),
      "utf8"
    );
    const ids = fileTranscriptSuggestions(db, { transcriptPath, root, scope: "project" });
    expect(ids).toHaveLength(1);
    const stored = getFactById(db, ids[0] as string);
    expect(stored?.captured_host).toBe(CLAUDE_CODE_HOST);
    expect(stored?.captured_project).toBe(resolveProjectIdentity(root));
  });

  it("a promoted suggestion keeps the context it was suggested under", () => {
    const root = checkout("alpha");
    const suggested = captureSuggested(db, { text: PREF, kind: "preference", scope: "project", root }).fact;
    vi.stubEnv("CLAUDECODE", "");
    const promoted = captureExplicit(db, { text: PREF, kind: "preference", scope: "project", root });
    expect(promoted.promotedFromPending).toBe(true);
    expect(promoted.fact.id).toBe(suggested.id);
    const stored = getFactById(db, suggested.id);
    expect(stored?.captured_host).toBe(CLAUDE_CODE_HOST);
    expect(stored?.captured_project).toBe(resolveProjectIdentity(root));
  });

  it("a root with no repository identity falls back to its resolved path, and an unknown host is null", () => {
    const root = join(base, "plain");
    mkdirSync(root);
    vi.stubEnv("CLAUDECODE", "");
    const stored = getFactById(db, captureExplicit(db, { text: PREF, kind: "preference", root }).fact.id);
    expect(resolveProjectIdentity(root)).toBeNull();
    expect(stored?.captured_project).toBe(root);
    expect(stored?.captured_host).toBeNull();
  });

  it("stores a model only when the caller read one from a payload, never from the environment", () => {
    const root = checkout("alpha");
    vi.stubEnv("ANTHROPIC_MODEL", "should-never-be-read");
    const without = getFactById(db, captureExplicit(db, { text: PREF, kind: "preference", root }).fact.id);
    expect(without?.captured_model).toBeNull();
    const withModel = getFactById(db, captureExplicit(db, { text: "Keep functions short.", kind: "preference", root, capturedModel: "model-x" }).fact.id);
    expect(withModel?.captured_model).toBe("model-x");
  });
});

describe("the model field of a hook payload", () => {
  it("is read from a SessionStart payload", () => {
    const payload = JSON.stringify({ session_id: "s1", cwd: base, hook_event_name: "SessionStart", source: "startup", model: "model-x" });
    expect(parseHookEnvelope(payload).model).toBe("model-x");
  });

  it("is absent when SessionStart omits it, and ignored on every other event", () => {
    expect(parseHookEnvelope(JSON.stringify({ hook_event_name: "SessionStart", source: "clear" })).model).toBeUndefined();
    expect(parseHookEnvelope(JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "hi", model: "model-x" })).model).toBeUndefined();
    expect(parseHookEnvelope(JSON.stringify({ hook_event_name: "Stop", model: "model-x" })).model).toBeUndefined();
    expect(parseHookEnvelope(JSON.stringify({ hook_event_name: "SessionStart", model: "  " })).model).toBeUndefined();
  });

  it("lands in recall_log.model for the rows a SessionStart recall logs, and null otherwise", async () => {
    const root = checkout("alpha");
    const fact = captureExplicit(db, { text: PREF, kind: "preference", root }).fact;
    db.close();
    await hint({ root, dbPath, protocolVersion: 2, sessionId: "s-with", model: "model-x" });
    await hint({ root, dbPath, protocolVersion: 2, sessionId: "s-without" });
    db = openDb(dbPath);
    const rows = db.prepare<[string], { session_id: string; model: string | null }>("SELECT session_id, model FROM recall_log WHERE fact_id = ? ORDER BY session_id").all(fact.id);
    expect(rows).toEqual([
      { session_id: "s-with", model: "model-x" },
      { session_id: "s-without", model: null },
    ]);
  });
});

/** The hint line for `id`, recalled from `root`. */
async function lineFor(root: string, id: string): Promise<string> {
  db.close();
  const result = await hint({ root, dbPath, protocolVersion: 2 });
  db = openDb(dbPath);
  const line = result.lines.find((candidate) => candidate.includes(`id=${id} `));
  expect(line, `no line for ${id}: ${result.lines.join(" | ")}`).toBeDefined();
  return line as string;
}

describe("held in N projects / M hosts", () => {
  it("counts a statement captured in two projects as held in 2 projects and 1 host", async () => {
    const alpha = checkout("alpha");
    const beta = checkout("beta");
    const inAlpha = captureExplicit(db, { text: PREF, kind: "preference", scope: "project", root: alpha }).fact;
    captureExplicit(db, { text: PREF, kind: "preference", scope: "project", root: beta });
    const line = await lineFor(alpha, inAlpha.id);
    expect(line).toContain("held in 2 projects / 1 host)");
  });

  it("counts two hosts, and says nothing about a dimension it does not know", async () => {
    const alpha = checkout("alpha");
    const a = captureExplicit(db, { text: PREF, kind: "preference", scope: "project", root: alpha, capturedHost: "codex" }).fact;
    vi.stubEnv("CLAUDECODE", "1");
    const other = join(base, "plain");
    mkdirSync(other);
    insertFact(db, { text: PREF, kind: "preference", scope: "project", scopeRoot: other, source_type: "user", captured_host: CLAUDE_CODE_HOST });
    const line = await lineFor(alpha, a.id);
    expect(line).toContain("held in 1 project / 2 hosts)");
    db.prepare("UPDATE facts SET captured_project = NULL").run();
    expect(await lineFor(alpha, a.id)).toContain("held in 2 hosts)");
  });

  it("omits the suffix when no capture context is known, byte for byte as before", async () => {
    const root = checkout("alpha");
    const seeded = insertFact(db, { text: PREF, kind: "preference", scope: "global", source_type: "user", captured_at: "2026-01-01T00:00:00.000Z" });
    expect(await lineFor(root, seeded.id)).toBe(`pref  fresh=unverified  id=${seeded.id}  display="stored pref (unverified, 2026-01): ${PREF}"`);
  });

  it("is not shown for a preference that has an anchor, nor for another kind", async () => {
    const root = checkout("alpha");
    const anchored = captureExplicit(db, { text: PREF, kind: "preference", root, anchor: "file-absent definitely-missing.txt" }).fact;
    const decision = captureExplicit(db, { text: "Chose small commits.", kind: "decision", root }).fact;
    expect(await lineFor(root, anchored.id)).not.toContain("held in");
    expect(await lineFor(root, decision.id)).not.toContain("held in");
  });

  it("keeps every injected line inside the TGMEM/2 grammar", async () => {
    const alpha = checkout("alpha");
    const beta = checkout("beta");
    captureExplicit(db, { text: PREF, kind: "preference", scope: "project", root: alpha });
    captureExplicit(db, { text: PREF, kind: "preference", scope: "project", root: beta });
    db.close();
    const result = await hint({ root: alpha, dbPath, protocolVersion: 2 });
    db = openDb(dbPath);
    const grammar = /^(pref|dec|fact|corr) {2}fresh=(affirmed|unverified|contradicted) {2}id=(\S+) {2}display=(".*")$/u;
    const factLines = result.lines.filter((line) => !line.startsWith("footer  "));
    expect(factLines.some((line) => line.includes("held in 2 projects"))).toBe(true);
    for (const line of factLines) {
      const match = grammar.exec(line);
      expect(match, `line outside the grammar: ${line}`).not.toBeNull();
      expect(typeof JSON.parse(match?.[4] ?? "null")).toBe("string");
    }
  });
});
