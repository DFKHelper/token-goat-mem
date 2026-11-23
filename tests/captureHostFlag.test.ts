/** The --host option on every command that records which host captured a row (to be created: this file). Fixtures are HAND-DERIVED: synthetic sentences and a temp mem home; no real fact text. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openDb, resolveDbPath } from "../src/db.js";
import { listFacts } from "../src/storage.js";
import { runCli } from "./support/cli.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mem-host-flag-"));
  vi.stubEnv("TOKEN_GOAT_MEM_HOME", root);
  vi.stubEnv("CLAUDECODE", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function storedHosts(): (string | null)[] {
  const db = openDb(resolveDbPath());
  try {
    return listFacts(db, {}).map((fact) => fact.captured_host ?? null);
  } finally {
    db.close();
  }
}

function storedModels(): (string | null)[] {
  const db = openDb(resolveDbPath());
  try {
    return listFacts(db, {}).map((fact) => fact.captured_model ?? null);
  } finally {
    db.close();
  }
}

describe("mem remember --host", () => {
  it("stores a listed host", async () => {
    expect((await runCli(["remember", "Deploys happen on Fridays", "--kind", "fact", "--root", root, "--host", "codex"])).exitCode).toBe(0);
    expect(storedHosts()).toEqual(["codex"]);
  });

  it("stores null for an unknown value, never the raw string, even when the environment names a host", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    await runCli(["remember", "Deploys happen on Fridays", "--kind", "fact", "--root", root, "--host", "bogus"]);
    expect(storedHosts()).toEqual([null]);
  });

  it("wins over environment detection: a Copilot terminal that inherits CLAUDECODE=1 records copilot-cli", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    await runCli(["remember", "Deploys happen on Fridays", "--kind", "fact", "--root", root, "--host", "copilot-cli"]);
    expect(storedHosts()).toEqual(["copilot-cli"]);
  });

  it("without --host still detects Claude Code from the environment", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    await runCli(["remember", "Deploys happen on Fridays", "--kind", "fact", "--root", root]);
    expect(storedHosts()).toEqual(["claude-code"]);
  });

  it("never stores a model: no mem command is handed one", async () => {
    await runCli(["remember", "Deploys happen on Fridays", "--kind", "fact", "--root", root, "--host", "codex"]);
    expect(storedModels()).toEqual([null]);
  });
});

describe("mem suggest --host", () => {
  it("stores a listed host and null for an unknown one", async () => {
    await runCli(["suggest", "Deploys happen on Fridays", "--kind", "fact", "--root", root, "--host", "opencode"]);
    await runCli(["suggest", "Releases happen on Mondays", "--kind", "fact", "--root", root, "--host", "bogus"]);
    expect(storedHosts().sort()).toEqual(["opencode", null].sort());
  });
});

describe("mem scan-session --host", () => {
  it("stores the named host on a filed suggestion", async () => {
    const transcript = join(root, "transcript.jsonl");
    writeFileSync(transcript, JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "Never commit generated files to the repository." }] } }), "utf8");
    await runCli(["scan-session", "--transcript", transcript, "--root", root, "--quiet", "--host", "codex"]);
    expect(storedHosts()).toEqual(["codex"]);
  });
});

describe("mem import --from-md --host", () => {
  it("stores the named host on an imported bullet", async () => {
    const file = join(root, "notes.md");
    writeFileSync(file, "- Prefer small focused commits over large batches\n", "utf8");
    await runCli(["import", "--from-md", file, "--root", root, "--host", "codex"]);
    expect(storedHosts()).toEqual(["codex"]);
  });
});
