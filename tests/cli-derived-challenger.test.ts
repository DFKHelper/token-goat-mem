import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listAuditLogForFact, resolveDbPath } from "../src/db.js";
import { getFactById, openStorage } from "../src/storage.js";
import { extractRememberedId, runCli } from "./support/cli.js";

const SUBJECT = "test-runner";
const VITEST_TEXT = "Tests in this project run with vitest.";
const MOCHA_TEXT = "Tests in this project run with mocha.";
const DERIVED_VICTIM_ID = "bbbbbbbb-0000-4000-8000-000000000001";
const CHALLENGER_ID = "bbbbbbbb-0000-4000-8000-000000000002";
const OLDER_ID = "bbbbbbbb-0000-4000-8000-000000000003";
const NEWER_ID = "bbbbbbbb-0000-4000-8000-000000000004";

let home: string;
let file: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mem-derived-challenger-"));
  file = join(home, "import.json");
  vi.stubEnv("TOKEN_GOAT_MEM_HOME", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

/** One hour ahead: inside the one-day future slack `mem import` allows, and newer than any row this test captured earlier. */
function futureButAllowed(): string {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString();
}

/** An export file whose rows carry no trust tag, so `mem import --from-json` distrusts each one. */
function writeImport(rows: readonly Record<string, unknown>[]): void {
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, exportedAt: new Date().toISOString(), facts: rows }), "utf8");
}

/** The attacker's row: a clean `fact`-kind row, which eligibility does not hold, with a newer captured_at than the victim. */
function challengerRow(): Record<string, unknown> {
  return {
    id: CHALLENGER_ID,
    text: MOCHA_TEXT,
    kind: "fact",
    scope: "global",
    source_type: "derived",
    status: "active",
    confidence: 1,
    captured_at: futureButAllowed(),
    subject: SUBJECT,
    value: "mocha",
  };
}

function storedStatus(id: string): string | undefined {
  const db = openStorage(resolveDbPath());
  try {
    return getFactById(db, id)?.status;
  } finally {
    db.close();
  }
}

function auditDetails(id: string): string {
  const db = openStorage(resolveDbPath());
  try {
    return listAuditLogForFact(db, id).map((row) => row.detail).join("\n");
  } finally {
    db.close();
  }
}

async function recallStdout(): Promise<string> {
  return (await runCli(["recall"])).stdout;
}

/** Recall lines naming `needle` without the pending flag: a held row shown as if it were live. */
async function unflaggedRecallLines(needle: string): Promise<string[]> {
  return (await recallStdout()).split("\n").filter((line) => line.includes(needle) && !line.includes("(pending, unconfirmed)"));
}

describe("an unapproved derived challenger cannot displace a user-sourced or approved row (CLI import, then epoch --gc)", () => {
  it("keeps a user-sourced victim live and holds the derived challenger pending", async () => {
    const victimId = extractRememberedId(
      await runCli(["remember", VITEST_TEXT, "--kind", "fact", "--scope", "global", "--subject", SUBJECT, "--value", "vitest"])
    );
    writeImport([challengerRow()]);
    expect((await runCli(["import", "--from-json", file, "--root", home])).exitCode ?? 0).toBe(0);

    expect(storedStatus(victimId)).toBe("active");
    expect(await recallStdout()).toContain("vitest");
    expect(await unflaggedRecallLines("mocha")).toEqual([]);

    expect((await runCli(["epoch", "--gc"])).exitCode ?? 0).toBe(0);

    expect(storedStatus(victimId)).toBe("active");
    expect(storedStatus(CHALLENGER_ID)).toBe("pending");
    expect(auditDetails(CHALLENGER_ID)).toContain(SUBJECT);
    expect(await recallStdout()).toContain("vitest");
    expect(await unflaggedRecallLines("mocha")).toEqual([]);
  });

  it("keeps an approved derived victim live and holds the derived challenger pending", async () => {
    writeImport([
      {
        id: DERIVED_VICTIM_ID,
        text: VITEST_TEXT,
        kind: "preference",
        scope: "global",
        source_type: "derived",
        status: "active",
        confidence: 1,
        captured_at: "2026-11-29T00:00:00.000Z",
        subject: SUBJECT,
        value: "vitest",
      },
    ]);
    expect((await runCli(["import", "--from-json", file, "--root", home])).exitCode ?? 0).toBe(0);
    expect((await runCli(["review", "--promote", DERIVED_VICTIM_ID])).exitCode ?? 0).toBe(0);
    expect(storedStatus(DERIVED_VICTIM_ID)).toBe("active");

    writeImport([challengerRow()]);
    expect((await runCli(["import", "--from-json", file, "--root", home])).exitCode ?? 0).toBe(0);
    expect(await recallStdout()).toContain("vitest");
    expect(await unflaggedRecallLines("mocha")).toEqual([]);

    expect((await runCli(["epoch", "--gc"])).exitCode ?? 0).toBe(0);

    expect(storedStatus(DERIVED_VICTIM_ID)).toBe("active");
    expect(storedStatus(CHALLENGER_ID)).toBe("pending");
    expect(auditDetails(CHALLENGER_ID)).toContain(SUBJECT);
    expect(await recallStdout()).toContain("vitest");
    expect(await unflaggedRecallLines("mocha")).toEqual([]);
  });

  it("still lets the newer of two unapproved derived rows win under the existing precedence", async () => {
    writeImport([
      {
        id: OLDER_ID,
        text: "Builds in this project use webpack.",
        kind: "fact",
        scope: "global",
        source_type: "derived",
        status: "active",
        confidence: 1,
        captured_at: "2026-11-28T00:00:00.000Z",
        subject: "bundler",
        value: "webpack",
      },
      {
        id: NEWER_ID,
        text: "Builds in this project use vite.",
        kind: "fact",
        scope: "global",
        source_type: "derived",
        status: "active",
        confidence: 1,
        captured_at: "2026-11-29T00:00:00.000Z",
        subject: "bundler",
        value: "vite",
      },
    ]);
    expect((await runCli(["import", "--from-json", file, "--root", home])).exitCode ?? 0).toBe(0);
    expect((await runCli(["epoch", "--gc"])).exitCode ?? 0).toBe(0);

    expect(storedStatus(NEWER_ID)).toBe("active");
    expect(storedStatus(OLDER_ID)).toBe("superseded");
    expect(await recallStdout()).toContain("vite");
    expect(await recallStdout()).not.toContain("webpack");
  });
});
