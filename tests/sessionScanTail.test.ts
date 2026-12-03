/** Bounded tail read of a transcript (memtail ruling 185). `scanTranscript` reads at most TRANSCRIPT_TAIL_BYTES from the end, so a Stop hook on a multi-gigabyte transcript never reads the whole file. Rows (a)-(d) call `scanTranscript`; row (e) runs the built bundle's `reflect --hook-stdin`, the path Claude Code's Stop hook takes. */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readTranscriptFrom, scanTranscript, TRANSCRIPT_TAIL_BYTES } from "../src/sessionScan.js";
import { countFactsWithStatus, runBundleSync } from "./support/bundle.js";

const TAIL_SENTENCE = "never commit the lockfile by hand";
const EARLY_SENTENCE = "always pin the toolchain version in CI";

function userLine(text: string): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
}

const ASSISTANT_LINE = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(1000) }] } });

/** Assistant lines are not user turns, so they fill bytes without taking a slot in the MAX_SCANNED_TURNS window. */
function fillerExceedingTail(): string {
  const count = Math.floor(TRANSCRIPT_TAIL_BYTES / (ASSISTANT_LINE.length + 1)) + 1;
  return Array.from({ length: count }, () => ASSISTANT_LINE).join("\n");
}

describe("the tail cap on a first or cursor-less transcript scan", () => {
  it("(a) returns the candidate in the tail of a transcript over the cap", () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-scan-tail-"));
    try {
      const path = join(dir, "transcript.jsonl");
      writeFileSync(path, [fillerExceedingTail(), userLine(TAIL_SENTENCE)].join("\n"), "utf8");
      expect(scanTranscript(path).map((candidate) => candidate.text)).toEqual([TAIL_SENTENCE]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(b) does not return a candidate that sits before the tail window", () => {
    // Red on a whole-file read: the early candidate is in the file but outside the window.
    const dir = mkdtempSync(join(tmpdir(), "mem-scan-tail-"));
    try {
      const path = join(dir, "transcript.jsonl");
      writeFileSync(path, [userLine(EARLY_SENTENCE), fillerExceedingTail(), userLine(TAIL_SENTENCE)].join("\n"), "utf8");
      expect(scanTranscript(path).map((candidate) => candidate.text)).toEqual([TAIL_SENTENCE]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(c) drops a line cut inside a multi-byte character without throwing or inventing a candidate", () => {
    // 40 euro signs, a non-JSON line, the tail: the window starts inside the 21st euro sign.
    const dir = mkdtempSync(join(tmpdir(), "mem-scan-tail-"));
    try {
      const euros = "€".repeat(40);
      const tailLine = userLine(TAIL_SENTENCE);
      const post = `${"a".repeat(TRANSCRIPT_TAIL_BYTES - 60 - Buffer.byteLength(tailLine) - 1)}\n${tailLine}`;
      const bytes = Buffer.concat([Buffer.from(`${euros}\n`, "utf8"), Buffer.from(post, "utf8")]);
      const cut = bytes.length - TRANSCRIPT_TAIL_BYTES;
      expect((bytes[cut] ?? 0) & 0xc0).toBe(0x80);
      const path = join(dir, "transcript.jsonl");
      writeFileSync(path, bytes);
      expect(scanTranscript(path).map((candidate) => candidate.text)).toEqual([TAIL_SENTENCE]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(d) returns the same candidates as before for a transcript under the cap", () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-scan-tail-"));
    try {
      const path = join(dir, "transcript.jsonl");
      writeFileSync(path, [userLine(EARLY_SENTENCE), userLine(TAIL_SENTENCE)].join("\n"), "utf8");
      expect(scanTranscript(path).map((candidate) => candidate.text)).toEqual([EARLY_SENTENCE, TAIL_SENTENCE]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(f) returns the complete first line of the window when the byte before it is a newline", () => {
    // Red on the current code: the complete first line of the window is dropped with the partial bytes.
    const dir = mkdtempSync(join(tmpdir(), "mem-scan-tail-"));
    try {
      const tailLine = userLine(TAIL_SENTENCE);
      const post = `${tailLine}\n${"a".repeat(TRANSCRIPT_TAIL_BYTES - Buffer.byteLength(tailLine) - 1)}`;
      const bytes = Buffer.concat([Buffer.from(`${userLine(EARLY_SENTENCE)}\n`, "utf8"), Buffer.from(post, "utf8")]);
      expect(bytes[bytes.length - TRANSCRIPT_TAIL_BYTES - 1]).toBe(0x0a);
      const path = join(dir, "transcript.jsonl");
      writeFileSync(path, bytes);
      expect(scanTranscript(path).map((candidate) => candidate.text)).toEqual([TAIL_SENTENCE]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(g) returns the same candidates as a whole read for a transcript of exactly TRANSCRIPT_TAIL_BYTES bytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-scan-tail-"));
    try {
      const head = [userLine(EARLY_SENTENCE), userLine(TAIL_SENTENCE)].join("\n");
      const content = `${head}\n${"a".repeat(TRANSCRIPT_TAIL_BYTES - Buffer.byteLength(head) - 1)}`;
      expect(Buffer.byteLength(content)).toBe(TRANSCRIPT_TAIL_BYTES);
      const path = join(dir, "transcript.jsonl");
      writeFileSync(path, content, "utf8");
      expect(scanTranscript(path).map((candidate) => candidate.text)).toEqual([EARLY_SENTENCE, TAIL_SENTENCE]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(h) returns no candidates and does not throw for an empty transcript", () => {
    const dir = mkdtempSync(join(tmpdir(), "mem-scan-tail-"));
    try {
      const path = join(dir, "transcript.jsonl");
      writeFileSync(path, "", "utf8");
      expect(scanTranscript(path)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("(i) reads only the tail of a transcript over the cap when the cursor is stale", () => {
    // Red on a read from byte 0: the early turn is in the file but outside the tail window.
    const dir = mkdtempSync(join(tmpdir(), "mem-scan-tail-"));
    try {
      const path = join(dir, "transcript.jsonl");
      writeFileSync(path, [userLine(EARLY_SENTENCE), fillerExceedingTail(), userLine(TAIL_SENTENCE)].join("\n"), "utf8");
      const stale = readTranscriptFrom(path, undefined).next;
      const edited = userLine(`${EARLY_SENTENCE}, edited`);
      writeFileSync(path, [edited, fillerExceedingTail(), userLine(TAIL_SENTENCE)].join("\n"), "utf8");
      const turns = readTranscriptFrom(path, stale).window.map((turn) => [turn.text, turn.turnIndex]);
      expect(turns).toEqual([[TAIL_SENTENCE, 0]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("mem reflect --hook-stdin on a transcript over the cap (built bundle)", () => {
  it("(e) files the tail candidate through the real Stop-hook path", () => {
    const home = mkdtempSync(join(tmpdir(), "mem-scan-tail-home-"));
    const root = mkdtempSync(join(tmpdir(), "mem-scan-tail-root-"));
    try {
      const transcript = join(root, "transcript.jsonl");
      writeFileSync(transcript, [fillerExceedingTail(), userLine(TAIL_SENTENCE)].join("\n"), "utf8");
      const envelope = JSON.stringify({
        session_id: "s-tail-probe",
        transcript_path: transcript,
        cwd: root,
        permission_mode: "default",
        hook_event_name: "Stop",
        stop_hook_active: false,
      });
      const result = runBundleSync(["reflect", "--hook-stdin", "--root", root], { home, stdin: envelope });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain(TAIL_SENTENCE);
      expect(countFactsWithStatus(home, "pending")).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
});
