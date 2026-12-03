/** Guard that ARCHITECTURE.md's generated component table is in sync with `src/`, by calling `runSync` and `selfTest` from `scripts/sync-arch-docs.mjs` in-process -- the same engine `npm run arch:check` and `npm run arch:write` invoke, with no node spawn and so no per-test timeout override. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { END_MARKER, START_MARKER, runSync, selfTest } from "../../scripts/sync-arch-docs.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("architecture doc stays in sync with src/", () => {
  it("ARCHITECTURE.md's generated table matches the current src/ tree", () => {
    const result = runSync(REPO_ROOT, { mode: "check", format: "text", strictCurated: false });
    expect(
      result.exitCode,
      `Architecture doc drift. Run 'npm run arch:write'.\n${result.stderr.join("\n")}`,
    ).toBe(0);
  });

  it("the sync engine's own self-test passes", () => {
    const result = selfTest();
    expect(
      result.pass,
      `Architecture doc sync engine self-test failed.\n${result.summary}`,
    ).toBe(true);
  });

  it("the sync engine's own self-test starts no process: it passes with no git reachable on PATH", () => {
    // Every process start costs seconds on a loaded host and the self-test runs inside the 30 s test bound, so a case that reaches git is a timing dependence; with nothing on PATH such a case fails here, deterministically.
    const emptyBin = mkdtempSync(join(tmpdir(), "mem-no-git-"));
    try {
      vi.stubEnv("PATH", emptyBin);
      const result = selfTest();
      expect(result.pass, `The self-test needed a process it could not start.\n${result.summary}`).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      rmSync(emptyBin, { recursive: true, force: true });
    }
  });
});

describe("arch:write and arch:check on temp git repo fixtures", () => {
  const fixtureConfig = { doc: "ARCHITECTURE.md", patterns: ["src/*.ts"], layers: [["Core", ["src/a.ts", "src/b.ts"]]], exclude: [] };
  const fixtureDoc = `${START_MARKER}\n${END_MARKER}\n`;
  const roleA = "/** Alpha role. */\nexport const a = 1;\n";
  const roleB = "/** Beta role. */\nexport const b = 2;\n";

  function git(dir: string, args: string[]): void {
    const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    }
  }

  function fixtureRepo(dir: string, files: Record<string, string>): void {
    git(dir, ["init", "-q"]);
    git(dir, ["config", "gc.auto", "0"]);
    git(dir, ["config", "maintenance.auto", "false"]);
    const all = { ".arch-doc-sync.json": JSON.stringify(fixtureConfig), "ARCHITECTURE.md": fixtureDoc, ...files };
    for (const [path, text] of Object.entries(all)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text, "utf8");
    }
    git(dir, ["add", "-A"]);
  }

  it("arch:write exits 1 when a component matches no declared layer", () => {
    const dir = mkdtempSync(join(tmpdir(), "arch-docs-fixture-"));
    try {
      fixtureRepo(dir, { "src/a.ts": roleA, "src/b.ts": roleB, "src/c.ts": "export const c = 3;\n" });
      const result = runSync(dir, { mode: "write", format: "text", strictCurated: false });
      expect(result.stderr.join("\n")).toContain("error: src/c.ts");
      expect(result.exitCode).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("arch:check lists an untracked file git does not ignore, and skips an ignored one", () => {
    const dir = mkdtempSync(join(tmpdir(), "arch-docs-fixture-"));
    try {
      fixtureRepo(dir, { ".gitignore": "src/ignored.ts\n", "src/a.ts": roleA, "src/b.ts": roleB });
      expect(runSync(dir, { mode: "write", format: "text", strictCurated: false }).exitCode).toBe(0);
      writeFileSync(join(dir, "src/ignored.ts"), "export const i = 0;\n", "utf8");
      expect(runSync(dir, { mode: "check", format: "text", strictCurated: false }).exitCode).toBe(0);
      writeFileSync(join(dir, "src/c.ts"), "export const c = 3;\n", "utf8");
      expect(runSync(dir, { mode: "check", format: "text", strictCurated: false }).exitCode, "untracked src/c.ts is not listed").toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("arch:check fails a stub Role whose module doc gives a sentence, and names the fix", () => {
    const dir = mkdtempSync(join(tmpdir(), "arch-docs-fixture-"));
    try {
      fixtureRepo(dir, { "src/a.ts": roleA, "src/b.ts": roleB });
      expect(runSync(dir, { mode: "write", format: "text", strictCurated: false }).exitCode).toBe(0);
      const docPath = join(dir, "ARCHITECTURE.md");
      writeFileSync(docPath, readFileSync(docPath, "utf8").replace("| Alpha role |", "| Core module: a |"), "utf8");
      const result = runSync(dir, { mode: "check", format: "text", strictCurated: false });
      expect(result.exitCode, "a stub Role whose module has a doc sentence must fail the check").toBe(1);
      expect(result.stderr.join("\n")).toContain('src/a.ts: Role is the generator\'s fallback but the module doc gives "Alpha role"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("arch:check JSON status reports drift for a stub Role, as the exit code does", () => {
    const dir = mkdtempSync(join(tmpdir(), "arch-docs-fixture-"));
    try {
      fixtureRepo(dir, { "src/a.ts": roleA, "src/b.ts": roleB });
      expect(runSync(dir, { mode: "write", format: "text", strictCurated: false }).exitCode).toBe(0);
      const docPath = join(dir, "ARCHITECTURE.md");
      writeFileSync(docPath, readFileSync(docPath, "utf8").replace("| Alpha role |", "| Core module: a |"), "utf8");
      const result = runSync(dir, { mode: "check", format: "json", strictCurated: false });
      expect(result.exitCode, "a stub Role fails the JSON check").toBe(1);
      expect(result.jsonPayload?.status, "the JSON status agrees with the exit code").toBe("drift");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("arch:write JSON status reports drift when the table was out of date", () => {
    const dir = mkdtempSync(join(tmpdir(), "arch-docs-fixture-"));
    try {
      fixtureRepo(dir, { "src/a.ts": roleA });
      expect(runSync(dir, { mode: "write", format: "text", strictCurated: false }).exitCode).toBe(0);
      const docPath = join(dir, "ARCHITECTURE.md");
      const before = readFileSync(docPath, "utf8");
      writeFileSync(join(dir, "src/b.ts"), roleB, "utf8");
      const result = runSync(dir, { mode: "write", format: "json", strictCurated: false });
      expect(result.jsonPayload?.status, "write mode added the module missing from the table, so the JSON status is drift").toBe("drift");
      expect(readFileSync(docPath, "utf8"), "write mode rewrote the table, so its content changed").not.toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("arch:write JSON status reports ok when the table is already up to date", () => {
    const dir = mkdtempSync(join(tmpdir(), "arch-docs-fixture-"));
    try {
      fixtureRepo(dir, { "src/a.ts": roleA, "src/b.ts": roleB });
      expect(runSync(dir, { mode: "write", format: "text", strictCurated: false }).exitCode).toBe(0);
      const result = runSync(dir, { mode: "write", format: "json", strictCurated: false });
      expect(result.jsonPayload?.status, "write mode changed nothing, so the JSON status is ok").toBe("ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("arch:check passes a fallback Role whose module doc gives no sentence", () => {
    const dir = mkdtempSync(join(tmpdir(), "arch-docs-fixture-"));
    try {
      fixtureRepo(dir, { "src/a.ts": "export const a = 1;\n", "src/b.ts": roleB });
      expect(runSync(dir, { mode: "write", format: "text", strictCurated: false }).exitCode).toBe(0);
      expect(runSync(dir, { mode: "check", format: "text", strictCurated: false }).exitCode, "the fallback is the generator's own Role").toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("arch:check passes a hand-written Role that differs from the module doc", () => {
    const dir = mkdtempSync(join(tmpdir(), "arch-docs-fixture-"));
    try {
      fixtureRepo(dir, { "src/a.ts": roleA, "src/b.ts": roleB });
      expect(runSync(dir, { mode: "write", format: "text", strictCurated: false }).exitCode).toBe(0);
      const docPath = join(dir, "ARCHITECTURE.md");
      writeFileSync(docPath, readFileSync(docPath, "utf8").replace("| Alpha role |", "| Hand-written role |"), "utf8");
      expect(runSync(dir, { mode: "check", format: "text", strictCurated: false }).exitCode, "a curated Role is not a stub").toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a single-line doc header yields its text alone, without the closing marker or the code after it", () => {
    const dir = mkdtempSync(join(tmpdir(), "arch-docs-fixture-"));
    try {
      fixtureRepo(dir, { "src/a.ts": "/** Kills pid */\nexport const a = 1;\n/** later */\n", "src/b.ts": roleB });
      expect(runSync(dir, { mode: "write", format: "text", strictCurated: false }).exitCode).toBe(0);
      const doc = readFileSync(join(dir, "ARCHITECTURE.md"), "utf8");
      expect(doc, "the Role is the header text").toContain("| Core | Kills pid |");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("arch:check exits 1 on a curated Role that still holds a comment closer", () => {
    const dir = mkdtempSync(join(tmpdir(), "arch-docs-fixture-"));
    try {
      fixtureRepo(dir, { "src/a.ts": roleA, "src/b.ts": roleB });
      expect(runSync(dir, { mode: "write", format: "text", strictCurated: false }).exitCode).toBe(0);
      const docPath = join(dir, "ARCHITECTURE.md");
      writeFileSync(docPath, readFileSync(docPath, "utf8").replace("| Alpha role |", "| Alpha role */ export |"), "utf8");
      const result = runSync(dir, { mode: "check", format: "text", strictCurated: false });
      expect(result.stderr.join("\n"), "the module is named").toContain("error: src/a.ts");
      expect(result.exitCode, "a Role holding a comment closer fails the check").toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
