/** Provenance: HAND-DERIVED. The bidi character is U+202E, built from its code point. The expected visible form is backslash-u and four hex digits, the escape src/storedValues.ts escapeForTerminal defines. The round trip is checked against the text import --from-md reads back. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./support/cli.js";

const BACKSLASH = String.fromCharCode(92);
const RLO = String.fromCodePoint(0x202e);
const STORED = `Prefer short${RLO}names.`;
const VISIBLE_RLO = `${BACKSLASH}u202e`;

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mem-bidi-routes-"));
  vi.stubEnv("TOKEN_GOAT_MEM_HOME", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("plain recall writes bidi controls as visible escapes", () => {
  it("recall output carries no raw U+202E and shows the escape instead", async () => {
    await runCli(["remember", STORED, "--kind", "fact"]);
    const result = await runCli(["recall"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain(RLO);
    expect(result.stdout).toContain(VISIBLE_RLO);
  });
});

describe("export --format md keeps bidi raw so import reads back the stored text", () => {
  it("round-trips the stored text unchanged", async () => {
    await runCli(["remember", STORED, "--kind", "fact"]);
    const exported = await runCli(["export", "--format", "md"]);
    expect(exported.exitCode).toBe(0);
    expect(exported.stdout).toContain(RLO);
    const path = join(home, "exported.md");
    writeFileSync(path, exported.stdout, "utf8");
    const target = mkdtempSync(join(tmpdir(), "mem-bidi-import-"));
    try {
      vi.stubEnv("TOKEN_GOAT_MEM_HOME", target);
      const imported = await runCli(["import", "--from-md", path, "--root", target]);
      expect(imported.exitCode).toBe(0);
      expect(imported.stdout).toContain("imported 1 of 1");
      const listed = await runCli(["list", "--status", "pending", "--json"]);
      const envelope = JSON.parse(listed.stdout) as { facts: { text: string }[] };
      expect(envelope.facts.map((fact) => fact.text)).toContain(STORED);
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });
});
