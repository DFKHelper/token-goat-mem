import type Database from "better-sqlite3";
import { mkdtempSync, rmSync, appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../support/cli.js";
import { primeHookStdin } from "../../src/hook-envelope.js";
import { fileTranscriptSuggestions } from "../../src/sessionCapture.js";
import { openStorage } from "../../src/storage.js";

// PROVENANCE HAND-DERIVED: JSON.stringify line shapes that userTurnText reads (src/sessionScan.ts:84-133).

// Counts disk bytes read while `armed`: work done, not elapsed time. `failNextRead` fails the next read.
const io = vi.hoisted(() => ({ armed: false, bytes: 0, failNextRead: false }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      const out = actual.readFileSync(...args);
      if (io.armed) {
        io.bytes += typeof out === "string" ? Buffer.byteLength(out) : out.length;
      }
      return out;
    }) as typeof actual.readFileSync,
    readSync: ((...args: Parameters<typeof actual.readSync>) => {
      if (io.failNextRead) {
        io.failNextRead = false;
        throw new Error("injected read failure");
      }
      const n = actual.readSync(...args);
      if (io.armed) {
        io.bytes += n;
      }
      return n;
    }) as typeof actual.readSync,
  };
});

/** One assistant line of roughly `size` bytes: bulk a long session is made of, never a user statement. */
function bulkLine(index: number, size: number): string {
  return `${JSON.stringify({ type: "assistant", timestamp: "2026-11-01T09:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text: `step ${index} ${"y".repeat(size)}` }] } })}\n`;
}

function userLine(text: string, timestamp: string): string {
  return `${JSON.stringify({ type: "user", timestamp, message: { role: "user", content: text } })}\n`;
}

/** Files `transcript` incrementally, as the Stop hook does, and returns the ids it created. */
function fileIncrementally(db: Database.Database, transcript: string, root: string): string[] {
  return fileTranscriptSuggestions(db, {
    transcriptPath: transcript,
    root,
    scope: "project",
    incremental: true,
  });
}

const FIRST_STATEMENT = "Always run the linter before committing.";
const SECOND_STATEMENT = "Never push directly to the main branch without a reviewed pull request.";

describe("Stop-hook transcript filing reads only what is new", () => {
  let dir: string;
  let db: Database.Database;
  let transcript: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mem-stop-incremental-"));
    transcript = join(dir, "session.jsonl");
    // The CLI runs in-process against this home, so its store is the one `db` opens.
    vi.stubEnv("TOKEN_GOAT_MEM_HOME", dir);
    db = openStorage(join(dir, "mem.db"));
    io.armed = false;
    io.bytes = 0;
    io.failNextRead = false;
  });

  afterEach(() => {
    db.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    io.armed = false;
    rmSync(dir, { recursive: true, force: true });
  });

  it("a second Stop over a 4 MB transcript reads about the appended turn, not the whole file", () => {
    const parts: string[] = [userLine("Always run the linter before committing.", "2026-11-01T08:00:00.000Z")];
    for (let i = 0; i < 4000; i++) {
      parts.push(bulkLine(i, 1000));
    }
    writeFileSync(transcript, parts.join(""));

    const first = fileIncrementally(db, transcript, dir);
    expect(first.length).toBe(1);

    appendFileSync(transcript, userLine("Never push directly to the main branch without a reviewed pull request.", "2026-11-01T09:30:00.000Z"));
    io.armed = true;
    io.bytes = 0;
    const second = fileIncrementally(db, transcript, dir);
    io.armed = false;

    expect(second.length).toBe(1);
    // The file is about 4 MB; the new turn is about 100 bytes. A budget of 64 KB covers the new bytes plus the head fingerprint.
    expect(io.bytes).toBeLessThan(64 * 1024);
  });

  it("a transcript rewritten shorter restarts the scan instead of trusting a stale offset", () => {
    writeFileSync(transcript, userLine("Always keep diffs small and focused.", "2026-11-01T08:00:00.000Z") + bulkLine(0, 2000));
    expect(fileIncrementally(db, transcript, dir).length).toBe(1);

    writeFileSync(transcript, userLine("Never commit generated lock files by hand.", "2026-11-01T10:00:00.000Z"));
    const rewritten = fileIncrementally(db, transcript, dir);
    expect(rewritten.length).toBe(1);
  });
});

describe("the Stop and PreCompact hook commands read only what is new", () => {
  let dir: string;
  let db: Database.Database;
  let transcript: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mem-hook-incremental-"));
    transcript = join(dir, "session.jsonl");
    vi.stubEnv("TOKEN_GOAT_MEM_HOME", dir);
    db = openStorage(join(dir, "mem.db"));
    io.armed = false;
    io.bytes = 0;
    io.failNextRead = false;
  });

  afterEach(() => {
    db.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    io.armed = false;
    rmSync(dir, { recursive: true, force: true });
  });

  /** A 4 MB transcript with one statement at its head, filed once so a cursor is stored for it. */
  async function seedAndFileOnce(command: readonly string[]): Promise<void> {
    const parts: string[] = [userLine(FIRST_STATEMENT, "2026-11-01T08:00:00.000Z")];
    for (let i = 0; i < 4000; i++) {
      parts.push(bulkLine(i, 1000));
    }
    writeFileSync(transcript, parts.join(""));
    primeHookStdin(JSON.stringify({ transcript_path: transcript }));
    await runCli([...command]);
  }

  it("the Stop hook (reflect) reads only the bytes appended since its last run", async () => {
    const command = ["reflect", "--hook-stdin", "--root", dir];
    await seedAndFileOnce(command);
    appendFileSync(transcript, userLine(SECOND_STATEMENT, "2026-11-01T09:30:00.000Z"));

    io.armed = true;
    io.bytes = 0;
    primeHookStdin(JSON.stringify({ transcript_path: transcript }));
    const result = await runCli(command);
    io.armed = false;

    expect(result.stdout).toContain("filed 1 pending suggestion");
    expect(io.bytes).toBeLessThan(64 * 1024);
  });

  it("the PreCompact hook (scan-session) reads only the bytes appended since its last run", async () => {
    const command = ["scan-session", "--hook-stdin", "--quiet", "--root", dir];
    await seedAndFileOnce(command);
    appendFileSync(transcript, userLine(SECOND_STATEMENT, "2026-11-01T09:30:00.000Z"));

    io.armed = true;
    io.bytes = 0;
    primeHookStdin(JSON.stringify({ transcript_path: transcript }));
    await runCli(command);
    io.armed = false;

    expect((db.prepare("SELECT COUNT(*) AS n FROM facts").get() as { n: number }).n).toBe(2);
    expect(io.bytes).toBeLessThan(64 * 1024);
  });

  it("a failed fingerprint read falls back to a full, correct scan instead of filing nothing", () => {
    writeFileSync(transcript, userLine(FIRST_STATEMENT, "2026-11-01T08:00:00.000Z") + bulkLine(0, 2000));
    expect(fileIncrementally(db, transcript, dir).length).toBe(1);

    appendFileSync(transcript, userLine(SECOND_STATEMENT, "2026-11-01T09:30:00.000Z"));
    io.failNextRead = true;
    const filed = fileIncrementally(db, transcript, dir);
    expect(filed.length).toBe(1);
  });

  it("an unreadable cursor store falls back to a full, correct scan instead of filing nothing", () => {
    writeFileSync(transcript, userLine(FIRST_STATEMENT, "2026-11-01T08:00:00.000Z") + bulkLine(0, 2000));
    expect(fileIncrementally(db, transcript, dir).length).toBe(1);

    appendFileSync(transcript, userLine(SECOND_STATEMENT, "2026-11-01T09:30:00.000Z"));
    const prepare = db.prepare.bind(db);
    // Only the cursor's own read fails; other meta reads (sightings) still work.
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      const statement = prepare(sql);
      if (!sql.startsWith("SELECT value FROM meta")) {
        return statement;
      }
      return {
        get: (...args: unknown[]) => {
          const key = args[0];
          if (typeof key === "string" && key.startsWith("transcript_cursor:")) {
            throw new Error("injected cursor read failure");
          }
          return (statement.get as (...params: unknown[]) => unknown)(...args);
        },
      };
    }) as unknown as typeof db.prepare);
    const filed = fileIncrementally(db, transcript, dir);
    expect(filed.length).toBe(1);
  });
});
