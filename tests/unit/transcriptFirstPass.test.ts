import type Database from "better-sqlite3";
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { assertTranscriptReadable } from "../../src/cliRuntime.js";
import { fileTranscriptSuggestions } from "../../src/sessionCapture.js";
import { readTranscriptFrom, type TranscriptCursor, type TranscriptRead } from "../../src/sessionScan.js";
import { openStorage } from "../../src/storage.js";

// PROVENANCE HAND-DERIVED: JSON.stringify lines; type "user" per userTurnText (src/sessionScan.ts:84-133).

const ONE_MIB = 1024 * 1024;
const FINGERPRINT_BYTES = 4096;
const SECOND_USER_TURN = "Never push directly to the main branch without a reviewed pull request.";

// Counts reads while `armed`. `failRead` throws on the first readSync it matches, then clears; `failFstatOnce` throws on the next fstat.
const io = vi.hoisted(() => ({
  armed: false,
  bytes: 0,
  wholeFileReads: 0,
  failFstatOnce: false,
  failRead: undefined as ((position: number, length: number) => boolean) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      if (io.armed) {
        io.wholeFileReads += 1;
      }
      return actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
    fstatSync: ((...args: Parameters<typeof actual.fstatSync>) => {
      if (io.failFstatOnce) {
        io.failFstatOnce = false;
        throw new Error("injected fstat failure");
      }
      return actual.fstatSync(...args);
    }) as typeof actual.fstatSync,
    readSync: ((fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number | null) => {
      if (io.failRead !== undefined && io.failRead(Number(position), length)) {
        io.failRead = undefined;
        throw new Error("injected read failure");
      }
      const n = actual.readSync(fd, buffer, offset, length, position);
      if (io.armed) {
        io.bytes += n;
      }
      return n;
    }) as typeof actual.readSync,
  };
});

function userLine(text: string): string {
  const message = { role: "user", content: text };
  return `${JSON.stringify({ type: "user", timestamp: "2026-11-01T08:00:00.000Z", message })}\n`;
}

// One assistant line of about 1000 bytes: the bulk a long session is made of, never a user statement.
function bulkLine(index: number): string {
  const message = { role: "assistant", content: [{ type: "text", text: `step ${index} ${"y".repeat(900)}` }] };
  return `${JSON.stringify({ type: "assistant", timestamp: "2026-11-01T09:00:00.000Z", message })}\n`;
}

function bulk(count: number): string {
  return Array.from({ length: count }, (_, i) => bulkLine(i)).join("");
}

function texts(read: TranscriptRead): string[] {
  return read.window.map((turn) => turn.text);
}

describe("manual transcript paths stream", () => {
  let dir: string;
  let transcript: string;
  let db: Database.Database;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mem-transcript-first-pass-"));
    transcript = join(dir, "session.jsonl");
    db = openStorage(join(dir, "mem.db"));
  });

  afterEach(() => {
    db.close();
    io.armed = false;
    io.bytes = 0;
    io.wholeFileReads = 0;
    io.failFstatOnce = false;
    io.failRead = undefined;
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("checks a named transcript and files it without reading the whole file", () => {
    writeFileSync(transcript, userLine("Always keep diffs small and focused.") + bulk(20) + userLine(SECOND_USER_TURN));
    io.armed = true;
    assertTranscriptReadable("reflect", transcript);
    const kept = fileTranscriptSuggestions(db, { transcriptPath: transcript, root: dir, scope: "project" });
    io.armed = false;
    expect(io.wholeFileReads).toBe(0);
    expect(kept.length).toBe(2);
  });

  it("still names the transcript it cannot open", () => {
    expect(() => assertTranscriptReadable("reflect", join(dir, "missing.jsonl"))).toThrow(
      /reflect: cannot read transcript/,
    );
  });
});

describe("first pass parses only lines that can be user turns", () => {
  let dir: string;
  let transcript: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mem-transcript-marker-"));
    transcript = join(dir, "session.jsonl");
  });

  afterEach(() => {
    io.failRead = undefined;
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("JSON-parses only the lines that carry the user marker", () => {
    writeFileSync(transcript, userLine("Always keep diffs small and focused.") + bulk(50) + userLine(SECOND_USER_TURN));
    const parse = vi.spyOn(JSON, "parse");
    const read = readTranscriptFrom(transcript, undefined);
    expect(parse).toHaveBeenCalledTimes(2);
    expect(texts(read)).toEqual(["Always keep diffs small and focused.", SECOND_USER_TURN]);
  });
});

describe("first pass checkpoints its cursor and a killed pass resumes there", () => {
  let dir: string;
  let transcript: string;
  let db: Database.Database;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mem-transcript-checkpoint-"));
    transcript = join(dir, "session.jsonl");
    db = openStorage(join(dir, "mem.db"));
  });

  afterEach(() => {
    db.close();
    io.armed = false;
    io.bytes = 0;
    io.failRead = undefined;
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("a pass killed after its second checkpoint resumes there and keeps the window", () => {
    writeFileSync(
      transcript,
      userLine("Always keep diffs small and focused.") + bulk(120) + userLine("Never commit generated lock files by hand.") + bulk(120),
    );
    const saved: TranscriptCursor[] = [];
    expect(() =>
      readTranscriptFrom(transcript, undefined, {
        checkpointEvery: 8 * 1024,
        onCheckpoint: (state) => {
          saved.push(state);
          if (saved.length === 2) {
            throw new Error("killed");
          }
        },
      }),
    ).toThrow("killed");
    expect(saved.length).toBeGreaterThanOrEqual(2);
    const size = statSync(transcript).size;
    const resumed = readTranscriptFrom(transcript, saved[1]);
    expect(resumed.bytesRead).toBe(size - (saved[1]?.offset ?? 0));
    expect(texts(resumed)).toEqual(texts(readTranscriptFrom(transcript, undefined)));
  });

  it("a capture pass killed mid-file resumes from its stored checkpoint and files each fact once", () => {
    writeFileSync(
      transcript,
      userLine("Always keep diffs small and focused.") +
        bulk(1100) +
        userLine("Never commit generated lock files by hand.") +
        bulk(1000) +
        userLine(SECOND_USER_TURN),
    );
    const size = statSync(transcript).size;
    const run = (): string[] =>
      fileTranscriptSuggestions(db, {
        transcriptPath: transcript,
        root: dir,
        scope: "project",
        incremental: true,
        checkpointEvery: 64 * 1024,
      });
    // The second read chunk starts at 1 MiB: the kill lands after the first chunk's checkpoints were written.
    io.failRead = (position) => position === ONE_MIB;
    // The read error is swallowed as a fail-open skip, so the pass returns; the kill is confirmed by the consumed injection.
    run();
    expect(io.failRead).toBeUndefined();
    const row = db.prepare("SELECT value FROM meta WHERE key LIKE 'transcript_cursor:%'").get();
    expect(row).toBeDefined();
    io.armed = true;
    io.bytes = 0;
    run();
    io.armed = false;
    expect(io.bytes).toBeLessThan(size);
    expect((db.prepare("SELECT COUNT(*) AS n FROM facts").get() as { n: number }).n).toBe(3);
  });
});

describe("a resumed read that fails falls back to a full scan from byte 0", () => {
  let dir: string;
  let transcript: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mem-transcript-fallback-"));
    transcript = join(dir, "session.jsonl");
  });

  afterEach(() => {
    io.failFstatOnce = false;
    io.failRead = undefined;
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  // A prior full read, then one appended user turn: the resumed read has bytes to stream.
  function primeAndAppend(): { cursor: TranscriptCursor; expected: string[] } {
    writeFileSync(transcript, userLine("Always keep diffs small and focused.") + bulk(8));
    const first = readTranscriptFrom(transcript, undefined);
    appendFileSync(transcript, userLine(SECOND_USER_TURN));
    return { cursor: first.next, expected: texts(readTranscriptFrom(transcript, undefined)) };
  }

  it("an fstat that fails on the resumed read rescans from byte 0", () => {
    const { cursor, expected } = primeAndAppend();
    io.failFstatOnce = true;
    expect(texts(readTranscriptFrom(transcript, cursor))).toEqual(expected);
  });

  it("a head fingerprint that fails after resume rescans from byte 0", () => {
    const { cursor, expected } = primeAndAppend();
    // The resume check reads the head first (the 1st 4 KB read at 0); the head read after resume is the 2nd.
    let headReads = 0;
    io.failRead = (position, length) => {
      if (position !== 0 || length !== FINGERPRINT_BYTES) {
        return false;
      }
      headReads += 1;
      return headReads === 2;
    };
    expect(texts(readTranscriptFrom(transcript, cursor))).toEqual(expected);
  });

  it("a tail fingerprint that fails after resume rescans from byte 0", () => {
    const { cursor, expected } = primeAndAppend();
    const tailStart = statSync(transcript).size - FINGERPRINT_BYTES;
    io.failRead = (position, length) => length === FINGERPRINT_BYTES && position === tailStart;
    expect(texts(readTranscriptFrom(transcript, cursor))).toEqual(expected);
  });
});
