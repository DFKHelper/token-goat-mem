/** HAND-DERIVED fixture: extraction never emits a control character, so the ESC term is seeded by hand. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { extractRememberedId, runCli } from "./support/cli.js";
import { resolveDbPath } from "../src/db.js";
import { openStorage, replaceFactTerms } from "../src/storage.js";
import { CAPABLE_PROBE, installProbe, resetProbe } from "./support/fakeProbe.js";

// A `remember` run probes the `mem` on PATH; a scripted probe answers it, so no process starts.
vi.mock("../src/probeSpawn.js", async (importOriginal) => (await import("./support/fakeProbe.js")).withFakeProbe(await importOriginal<typeof import("../src/probeSpawn.js")>()));

let home: string;
let root: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mem-facets-escape-home-"));
  root = mkdtempSync(join(tmpdir(), "mem-facets-escape-root-"));
  vi.stubEnv("TOKEN_GOAT_MEM_HOME", home);
  installProbe(CAPABLE_PROBE);
});

afterEach(() => {
  resetProbe();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe("mem facets: derived terms are escaped before they are printed", () => {
  it("prints an ESC-bearing entity term as a visible escape in --fact and --list-entities", async () => {
    const remembered = await runCli(["remember", "the ranking pipeline lives in src/retrieval.ts\u001b[2J", "--kind", "fact", "--scope", "project", "--root", root]);
    expect(remembered.exitCode, remembered.stderr).toBe(0);
    const id = extractRememberedId(remembered);

    const db = openStorage(resolveDbPath());
    try {
      replaceFactTerms(db, id, { entities: ["src/retrieval.ts\u001b[2J"], topics: ["ranking"] });
    } finally {
      db.close();
    }

    const single = await runCli(["facets", "--fact", id]);
    expect(single.exitCode, single.stderr).toBe(0);
    expect(single.stdout).toContain("entities: src/retrieval.ts\\x1b[2J");
    expect(single.stdout).not.toContain("\u001b");

    const listed = await runCli(["facets", "--list-entities"]);
    expect(listed.exitCode, listed.stderr).toBe(0);
    expect(listed.stdout).toContain("src/retrieval.ts\\x1b[2J");
    expect(listed.stdout).not.toContain("\u001b");
  });
});
