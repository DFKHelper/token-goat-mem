/** End-to-end: `mem epoch --gc` counts a live preference past the decay floor, never a held one. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./support/cli.js";
import { resolveDbPath } from "../src/db.js";
import { insertFact, openStorage } from "../src/storage.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mem-decay-cli-test-"));
  vi.stubEnv("TOKEN_GOAT_MEM_HOME", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

// 400 days at a 180-day half-life leaves a confidence-1 preference near 0.21, under the 0.5 floor.
const CAPTURED_PAST_THE_FLOOR = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString();

describe("mem epoch --gc: preferences_decayed_below_floor", () => {
  it("counts a live preference past the floor and not a held one that was stored active", async () => {
    const db = openStorage(resolveDbPath());
    try {
      insertFact(db, {
        text: "prefers two-space indentation",
        kind: "preference",
        scope: "global",
        source_type: "user",
        captured_at: CAPTURED_PAST_THE_FLOOR,
      });
      const held = insertFact(db, {
        text: "always squash merges",
        kind: "preference",
        scope: "global",
        source_type: "derived",
        captured_at: CAPTURED_PAST_THE_FLOOR,
      });
      // insertFact lands a derived preference pending, so store it active the way a pre-gate row was.
      db.prepare("UPDATE facts SET status = 'active' WHERE id = ?").run(held.id);
    } finally {
      db.close();
    }

    const gc = await runCli(["epoch", "--gc"]);
    expect(gc.exitCode).toBe(0);
    expect(gc.stdout).toMatch(/held=1\b/u);
    expect(gc.stdout).toMatch(/preferences_decayed_below_floor=1\b/u);
  });
});
