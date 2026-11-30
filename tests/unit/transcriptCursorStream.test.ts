import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fileTranscriptSuggestions } from "../../src/sessionCapture.js";
import {
  MAX_LINE_BYTES,
  readTranscriptFrom,
  type TranscriptCursor,
  type TranscriptRead,
} from "../../src/sessionScan.js";
import { openStorage } from "../../src/storage.js";

// PROVENANCE FORMAT-DERIVED: Claude Code's JSON.stringify JSONL shape, as in stopHookIncremental.test.ts.

// Offsets come from the lengths the test wrote, never from the reader under test.

const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");
const ONE_MIB = 1024 * 1024;

function userLine(text: string): string {
  const message = { role: "user", content: text };
  return `${JSON.stringify({ type: "user", timestamp: "2026-11-01T08:00:00.000Z", message })}\n`;
}

// One assistant line of about `size` bytes: the bulk a long session is made of, never a user statement.
function bulkLine(index: number, size: number): string {
  const message = { role: "assistant", content: [{ type: "text", text: `step ${index} ${"y".repeat(size)}` }] };
  return `${JSON.stringify({ type: "assistant", timestamp: "2026-11-01T09:00:00.000Z", message })}\n`;
}

// A user turn followed by seven bulk lines: the shape the truncate tests cut into.
function headedLines(): string[] {
  const head = userLine("Always keep diffs small and focused.");
  return [head, ...Array.from({ length: 7 }, (_, i) => bulkLine(i, 1000))];
}

function texts(read: TranscriptRead): string[] {
  return read.window.map((turn) => turn.text);
}

describe("streamed transcript reads", () => {
  let dir: string;
  let transcript: string;
  let db: Database.Database;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mem-transcript-stream-"));
    transcript = join(dir, "session.jsonl");
    db = openStorage(join(dir, "mem.db"));
  });

  afterEach(() => {
    db.close();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("accepts an escaped-type user line whose role is plain (the prefilter is a superset)", () => {
    // The bare-bytes prefilter is a superset; JSON.parse decodes the escaped type. HAND-DERIVED.
    const escapedType = '{"type":"\\u0075ser",' + '"timestamp":"2026-11-01T08:00:00.000Z",' +
      '"message":{"role":"user","content":"Always keep diffs small and focused."}}\n';
    writeFileSync(transcript, escapedType + userLine("Never commit generated lock files by hand."));
    const turns = texts(readTranscriptFrom(transcript, undefined));
    expect(turns).toEqual(["Always keep diffs small and focused.", "Never commit generated lock files by hand."]);
  });

  it("skips a user line with every user byte escaped (known limit of the bare-bytes prefilter)", () => {
    // Known limit: bare "user" prefilter skips a line with every user byte escaped. HAND-DERIVED.
    const escapedAll = '{"type":"\\u0075ser",' + '"timestamp":"2026-11-01T08:00:00.000Z",' +
      '"message":{"role":"\\u0075ser","content":"Always keep diffs small and focused."}}\n';
    writeFileSync(transcript, escapedAll + userLine("Never commit generated lock files by hand."));
    const turns = texts(readTranscriptFrom(transcript, undefined));
    expect(turns).toEqual(["Never commit generated lock files by hand."]);
  });

  it("joins a line that spans many chunks in work linear in the file size", () => {
    const long = userLine(`Always keep diffs small. ${"z".repeat(8 * ONE_MIB)}`);
    writeFileSync(transcript, long + userLine("Never commit generated lock files by hand."));
    const concat = vi.spyOn(Buffer, "concat");
    const read = readTranscriptFrom(transcript, undefined);
    const joinedBytes = concat.mock.results.reduce((sum, result) => sum + (result.value as Buffer).length, 0);
    // Joining each chunk onto the pending remainder copies an 8 MiB line about 36 MiB; linear is one copy.
    expect(joinedBytes).toBeLessThanOrEqual(2 * statSync(transcript).size);
    expect(texts(read)).toContain("Never commit generated lock files by hand.");
  });

  it("skips a line over the cap without parsing it and reads on past it", () => {
    const oversize = userLine(`Always keep diffs small. ${"q".repeat(MAX_LINE_BYTES)}`);
    writeFileSync(transcript, oversize + userLine("Never commit generated lock files by hand."));
    const read = readTranscriptFrom(transcript, undefined);
    expect(texts(read)).toEqual(["Never commit generated lock files by hand."]);
    expect(read.next.offset).toBe(statSync(transcript).size);
    const next = readTranscriptFrom(transcript, read.next);
    expect(next.bytesRead).toBe(0);
  });

  it.each([-1, 1.5, Number.NaN, "7"])("treats the cursor offset %s as no cursor", (offset) => {
    writeFileSync(transcript, userLine("Always keep diffs small.") + userLine("Never push to main."));
    const cursor = {
      offset,
      userTurns: 1,
      head: EMPTY_SHA256,
      headLength: 0,
      tail: EMPTY_SHA256,
      tailLength: 0,
    } as unknown as TranscriptCursor;
    const read = readTranscriptFrom(transcript, cursor);
    expect(read.window.map((turn) => turn.turnIndex)).toEqual([0, 1]);
  });

  it.each(["headLength", "tailLength"] as const)("treats a %s over the 4 KB fingerprint as no cursor", (field) => {
    const original = headedLines().join("");
    writeFileSync(transcript, original);
    const first = readTranscriptFrom(transcript, undefined);
    // A forged fingerprint over 4 KB that the file still matches: accepting it would resume with 0 bytes read.
    const length = 5000;
    const forged =
      field === "headLength"
        ? { headLength: length, head: createHash("sha256").update(original.slice(0, length)).digest("hex") }
        : {
            tailLength: length,
            tail: createHash("sha256")
              .update(original.slice(first.next.offset - length, first.next.offset))
              .digest("hex"),
          };
    const read = readTranscriptFrom(transcript, { ...first.next, ...forged });
    expect(read.bytesRead).toBe(original.length);
  });

  it("rescans from the start when a truncated file regrows past the stored offset", () => {
    const lines = headedLines();
    const original = lines.join("");
    writeFileSync(transcript, original);
    const first = readTranscriptFrom(transcript, undefined);
    // Five whole lines: past the 4 KB head, on a line boundary, short of the stored offset.
    const keep = lines.slice(0, 5).join("").length;
    writeFileSync(transcript, original.slice(0, keep));
    const bulk = Array.from({ length: 6 }, (_, i) => bulkLine(90 + i, 1000)).join("");
    appendFileSync(transcript, userLine("Never commit generated lock files by hand.") + bulk);
    expect(statSync(transcript).size).toBeGreaterThan(first.next.offset);
    const second = readTranscriptFrom(transcript, first.next);
    expect(texts(second)).toContain("Never commit generated lock files by hand.");
  });

  it("reads the whole file when it was truncated to a shorter length with the same head", () => {
    const lines = headedLines();
    const original = lines.join("");
    writeFileSync(transcript, original);
    const first = readTranscriptFrom(transcript, undefined);
    const keep = lines.slice(0, 5).join("").length;
    writeFileSync(transcript, original.slice(0, keep));
    const second = readTranscriptFrom(transcript, first.next);
    expect(second.bytesRead).toBe(keep);
    expect(texts(second)).toEqual(["Always keep diffs small and focused."]);
  });

  it("resumes at the stored offset when a truncate regrows the identical bytes", () => {
    const lines = headedLines();
    const original = lines.join("");
    writeFileSync(transcript, original);
    const first = readTranscriptFrom(transcript, undefined);
    const keep = lines.slice(0, 5).join("").length;
    writeFileSync(transcript, original.slice(0, keep));
    const newTurn = userLine("Never push to main.");
    appendFileSync(transcript, original.slice(keep) + newTurn);
    const second = readTranscriptFrom(transcript, first.next);
    expect(texts(second)).toEqual(["Never push to main."]);
    expect(second.bytesRead).toBe(newTurn.length);
  });

  it("consumes a partial last line only once it is complete", () => {
    const complete = userLine("Never push directly to the main branch without a reviewed pull request.");
    const cut = Math.floor(complete.length / 2);
    const head = userLine("Always keep diffs small.");
    writeFileSync(transcript, head + complete.slice(0, cut));
    const first = readTranscriptFrom(transcript, undefined);
    expect(texts(first)).toEqual(["Always keep diffs small."]);
    expect(first.next.offset).toBe(head.length);
    appendFileSync(transcript, complete.slice(cut));
    const second = readTranscriptFrom(transcript, first.next);
    expect(texts(second)).toEqual(["Never push directly to the main branch without a reviewed pull request."]);
  });

  it("decodes a two-byte character that straddles the 1 MiB read boundary", () => {
    const prefix = `{"type":"user","pad":"`;
    const middle =
      `","timestamp":"2026-11-01T08:00:00.000Z",` +
      `"message":{"role":"user","content":"Always keep diffs `;
    // The e-acute's first byte is the last byte of the first 1 MiB chunk; its second byte opens the next.
    const padding = "a".repeat(ONE_MIB - 1 - prefix.length - middle.length);
    writeFileSync(transcript, `${prefix}${padding}${middle}é small."}}\n`);
    const bytes = readFileSync(transcript);
    expect(bytes[ONE_MIB - 1]).toBe(0xc3);
    expect(bytes[ONE_MIB]).toBe(0xa9);
    expect(texts(readTranscriptFrom(transcript, undefined))).toEqual(["Always keep diffs é small."]);
  });

  it("files nothing twice when a run dies before its cursor is written", () => {
    writeFileSync(transcript, userLine("Always keep diffs small and focused."));
    const run = (): string[] =>
      fileTranscriptSuggestions(db, {
        transcriptPath: transcript,
        root: dir,
        scope: "project",
        incremental: true,
      });
    expect(run().length).toBe(1);
    const cursorRow = db
      .prepare("SELECT value FROM meta WHERE key LIKE 'transcript_cursor:%'")
      .get() as { value: string };
    const secondTurn = "Never push directly to the main branch without a reviewed pull request.";
    appendFileSync(transcript, userLine(secondTurn));
    expect(run().length).toBe(1);
    // A crash after filing and before the cursor write leaves the earlier cursor in place.
    db.prepare("UPDATE meta SET value = ? WHERE key LIKE 'transcript_cursor:%'").run(cursorRow.value);
    expect(run()).toEqual([]);
    expect((db.prepare("SELECT COUNT(*) AS n FROM facts").get() as { n: number }).n).toBe(2);
  });
});
