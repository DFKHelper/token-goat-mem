/** HAND-DERIVED fixture: the ESC is written by hand; the expected escape follows escapeForTerminal's rule. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { extractRememberedId, runCli } from "./support/cli.js";

let home: string;
let root: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mem-reflect-escape-home-"));
  root = mkdtempSync(join(tmpdir(), "mem-reflect-escape-root-"));
  vi.stubEnv("TOKEN_GOAT_MEM_HOME", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe("mem reflect: stored fact text is escaped before it is printed", () => {
  it("prints a related live fact's ESC sequence as a visible escape, never as the raw byte", async () => {
    const remembered = await runCli([
      "remember",
      "generated files are built by CI and never committed\u001b[2J",
      "--kind",
      "decision",
      "--scope",
      "project",
      "--root",
      root,
    ]);
    expect(remembered.exitCode, remembered.stderr).toBe(0);
    const liveId = extractRememberedId(remembered);

    const transcript = join(root, "session.jsonl");
    writeFileSync(
      transcript,
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "Never commit generated files to the repository." }] } }),
      "utf8"
    );
    const result = await runCli(["reflect", "--transcript", transcript, "--root", root]);
    expect(result.exitCode, result.stderr).toBe(0);

    expect(result.stdout).toContain(`related ${liveId.slice(0, 8)} [decision] generated files are built by CI and never committed\\x1b[2J`);
    expect(result.stdout).not.toContain("\u001b");
  });
});
