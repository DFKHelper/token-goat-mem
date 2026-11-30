import type Database from "better-sqlite3";
import { mkdtempSync, rmSync, appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fileTranscriptSuggestions } from "../../src/sessionCapture.js";
import { openStorage } from "../../src/storage.js";

// Counts the bytes the process reads from disk while `armed`. The assertion is on work done (bytes read per Stop), never on elapsed time, so it holds on a loaded or slow machine.
const io = vi.hoisted(() => ({ armed: false, bytes: 0 }));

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

describe("Stop-hook transcript filing reads only what is new", () => {
  let dir: string;
  let db: Database.Database;
  let transcript: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mem-stop-incremental-"));
    transcript = join(dir, "session.jsonl");
    db = openStorage(join(dir, "mem.db"));
    io.armed = false;
    io.bytes = 0;
  });

  afterEach(() => {
    db.close();
    io.armed = false;
    rmSync(dir, { recursive: true, force: true });
  });

  it("a second Stop over a 4 MB transcript reads about the appended turn, not the whole file", () => {
    const parts: string[] = [userLine("Always run the linter before committing.", "2026-11-01T08:00:00.000Z")];
    for (let i = 0; i < 4000; i++) {
      parts.push(bulkLine(i, 1000));
    }
    writeFileSync(transcript, parts.join(""));

    const first = fileTranscriptSuggestions(db, { transcriptPath: transcript, root: dir, scope: "project", incremental: true });
    expect(first.length).toBe(1);

    appendFileSync(transcript, userLine("Never push directly to the main branch without a reviewed pull request.", "2026-11-01T09:30:00.000Z"));
    io.armed = true;
    io.bytes = 0;
    const second = fileTranscriptSuggestions(db, { transcriptPath: transcript, root: dir, scope: "project", incremental: true });
    io.armed = false;

    expect(second.length).toBe(1);
    // The file is about 4 MB; the new turn is about 100 bytes. A budget of 64 KB covers the new bytes plus the head fingerprint.
    expect(io.bytes).toBeLessThan(64 * 1024);
  });

  it("a transcript rewritten shorter restarts the scan instead of trusting a stale offset", () => {
    writeFileSync(transcript, userLine("Always keep diffs small and focused.", "2026-11-01T08:00:00.000Z") + bulkLine(0, 2000));
    expect(fileTranscriptSuggestions(db, { transcriptPath: transcript, root: dir, scope: "project", incremental: true }).length).toBe(1);

    writeFileSync(transcript, userLine("Never commit generated lock files by hand.", "2026-11-01T10:00:00.000Z"));
    const rewritten = fileTranscriptSuggestions(db, { transcriptPath: transcript, root: dir, scope: "project", incremental: true });
    expect(rewritten.length).toBe(1);
  });
});
