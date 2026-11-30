/** Deterministic extraction of durable-preference candidates from a session transcript. The `Stop` hook is the only place mem sees what was actually said: `SessionStart` and `UserPromptSubmit` are recall paths, so until this existed nothing captured unless the agent obeyed the CLAUDE.md instruction block or the user typed `mem remember` themselves. That made capture the weakest link in a tool whose whole job is not forgetting. Two rules constrain everything here, and both are load-bearing rather than stylistic: 1. **No model, no judgement.** Candidates are matched by sentence shape against a fixed trigger table. The same transcript always yields the same candidates, which is what makes the result reviewable -- a user resolving a queue needs to know the queue was not invented. 2. **Only the human speaks.** A transcript stores far more than user speech under the user role, because that is how the protocol carries it: tool results, `<system-reminder>` injections, slash-command payloads, and compaction summaries of the assistant's own prior output all arrive as user-role entries, and three of those four are plain `text` blocks rather than `tool_result` blocks. All of it is untrusted: a file, a web page, an instruction file, or the assistant's own summarized words containing "always use X" must never become a stored preference. {@link userTurnText} rejects each of those channels, which together are the security boundary of this module. Measured against a real 33 MB transcript, dropping only `tool_result` left 28 candidates of which the large majority came from the other three channels -- the boundary is not theoretical. Everything captured from here lands `pending` via `captureSuggested` and waits for `mem review`. Nothing in this file can produce an active fact. */

import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

import { normalizeFactText } from "./storage.js";
import { parseStrictIsoTimestamp } from "./timeUtils.js";
import type { FactKind } from "./types.js";

/** A sentence shape that marks a durable statement, and the kind it implies. Anchored at the start of a sentence on purpose. "never" mid-sentence is usually narration ("it should never have shipped"); "Never commit secrets" as an opener is an instruction. Anchoring trades recall for precision, which is the right trade when every hit costs a human a review decision and the cost of a miss is that the user types `mem remember` as they always have. */
interface Trigger {
  readonly pattern: RegExp;
  readonly kind: FactKind;
}

const TRIGGERS: readonly Trigger[] = [
  // The kinds mirror CLAUDE.md's own guidance for what these phrasings mean.
  { pattern: /^remember that\b/i, kind: "fact" },
  { pattern: /^(?:from now on|going forward)\b/i, kind: "preference" },
  { pattern: /^(?:always|never)\b/i, kind: "preference" },
  { pattern: /^(?:don't|do not|dont)\b/i, kind: "preference" },
  { pattern: /^we(?:'ve| have)? decided\b/i, kind: "decision" },
  { pattern: /^(?:we should|let's|lets) (?:always|never)\b/i, kind: "preference" },
  { pattern: /^decision:\s*/i, kind: "decision" },
  { pattern: /^rule:\s*/i, kind: "decision" },
  { pattern: /^correction:\s*/i, kind: "correction" },
  { pattern: /^that(?:'s| is) (?:wrong|outdated|no longer (?:true|the case|right))\b/i, kind: "correction" },
];

/** Discourse openers skipped when looking for a trigger, so the anchors stay anchored. Measured against seven ordinary phrasings of a durable preference, the `^` anchors matched one. Every miss was a sentence that opens with a filler word and then says exactly what the anchored form says ("Please always run the linter"). Relaxing the anchor to a substring search would fix those and reintroduce the false positives the anchor exists to stop ("I never got that to work"), so this is a closed list instead: the trigger still has to be the very next thing said, and only these specific words may precede it. Skipping is for *matching* only -- the stored text is the whole sentence, because a fact whose text was quietly edited is a fact the user never said. */
const DISCOURSE_PREFIX = /^(?:(?:please|also|so|ok|okay|note(?: that)?)[,:]?\s+)+/iu;

/** Upper bound on user turns examined, counted from the end of the transcript. The Stop hook fires at the end of every assistant turn, so a long session re-scans the same history repeatedly. Duplicate candidates are already discarded by the caller, so this bound caps how many turns are extracted and screened, not how much is read. A caller that passes a {@link TranscriptCursor} reads only the bytes appended since its last read; a caller that does not reads the whole file, streamed in chunks. */
export const MAX_SCANNED_TURNS = 200;

/** Longest candidate kept. A fact that does not fit here is prose, not a durable statement. */
export const MAX_CANDIDATE_LENGTH = 300;

/** Shortest candidate kept, past the trigger word -- guards against a bare "never." as a candidate. */
const MIN_CANDIDATE_LENGTH = 12;

export interface Candidate {
  /** The matched sentence, whitespace-collapsed and trimmed. */
  readonly text: string;
  /** The kind implied by the trigger that matched. */
  readonly kind: FactKind;
  /** Zero-based index of the user turn it came from, for `source_ref`. */
  readonly turnIndex: number;
  /** The whole user turn the candidate sentence was pulled from, whitespace-collapsed the same way `sentences()` collapses each candidate line. The raw material for this candidate's `sources` excerpt (cli.ts's scan-session handler) -- deliberately larger than `text`, since a source row that only ever echoed the fact back would carry no provenance beyond it. */
  readonly context: string;
  /** ISO 8601 timestamp when the user turn was made, extracted from the transcript entry. Absent, malformed, or rejected falls back to undefined and is treated as "now" by the capture logic. */
  readonly capturedAt?: string;
}

/** Entry flags that mark a user-role entry as something other than the user talking. `isCompactSummary` is the costly one: a compaction summary is the *assistant's* account of the conversation, stored as a user-role text block. Scanning one turns every rule the assistant restated ("Never spawn more than one agent") into a candidate the user never typed. */
const REJECTED_ENTRY_FLAGS: readonly string[] = ["isMeta", "isCompactSummary", "isVisibleInTranscriptOnly"];

/** Text wrappers whose presence means the block is machinery rather than speech: a slash command's expansion and its stdout. The whole block is dropped -- these carry no user prose worth keeping, and their payload is exactly the untrusted content this module exists to exclude. */
const WRAPPER_MARKERS: readonly string[] = [
  "<command-name>",
  "<command-message>",
  "<local-command-stdout>",
  // Claude Code's `!cmd` bash mode: user-role entries with no isMeta/origin, so the command and its output would otherwise be filed as user speech.
  "<bash-input>",
  "<bash-stdout>",
  "<bash-stderr>",
  // A subagent's report, relayed to the session under the user role. The sharpest case of all: without this, anything a spawned agent writes is indistinguishable from something the user said.
  "<task-notification>",
];

/** A `<system-reminder>` span, stripped rather than dropping the whole block: the host appends these to real user turns, so the turn around one is genuine speech. Their content is injected instruction text (often a verbatim CLAUDE.md), which is precisely what must not become a fact. */
const SYSTEM_REMINDER_SPAN = /<system-reminder>[\s\S]*?<\/system-reminder>/gu;

/** The speech left in one piece of user-role text, or `undefined` when none of it is speech. Both content shapes go through here. `content` is sometimes a bare string instead of an array of blocks, and routing the string shape straight out -- as an earlier version of this did -- silently exempted it from every filter below, which is how a `<local-command-stdout>` dump was still producing candidates after the block path had been hardened. */
function humanText(text: unknown): string | undefined {
  if (typeof text !== "string" || WRAPPER_MARKERS.some((marker) => text.includes(marker))) {
    return undefined;
  }
  const stripped = text.replace(SYSTEM_REMINDER_SPAN, " ").trim();
  return stripped.length > 0 ? stripped : undefined;
}

/** The human-authored text of one transcript entry, or `undefined` when the entry is not a user turn. `content` is either a bare string or an array of typed blocks. Only `text` blocks count: a `tool_result` block is stored under the user role but was written by a tool, and treating it as user speech would let any file mem reads dictate what mem remembers. See the module doc. */
export function userTurnText(entry: unknown): string | undefined {
  if (typeof entry !== "object" || entry === null) {
    return undefined;
  }
  const record = entry as Record<string, unknown>;
  if (record["type"] !== "user") {
    return undefined;
  }
  if (REJECTED_ENTRY_FLAGS.some((flag) => record[flag] === true)) {
    return undefined;
  }
  // A tool-result envelope, identified by the entry key rather than by its block type. Belt and braces with the block-level check below, since the two are set independently.
  if (record["toolUseResult"] !== undefined) {
    return undefined;
  }
  // When the host says where an entry came from, believe it -- but only in the rejecting direction. Claude Code tags a typed prompt `{kind: "human"}` and a relayed subagent report `{kind: "task-notification"}`. Requiring the field would make every host that omits it scan nothing; rejecting on a non-human value costs nothing and is exact where it is present.
  const origin = record["origin"];
  if (typeof origin === "object" && origin !== null) {
    const kind = (origin as Record<string, unknown>)["kind"];
    if (typeof kind === "string" && kind !== "human") {
      return undefined;
    }
  }
  const message = record["message"];
  if (typeof message !== "object" || message === null) {
    return undefined;
  }
  const content = (message as Record<string, unknown>)["content"];
  if (typeof content === "string") {
    return humanText(content);
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) {
      continue;
    }
    const typed = block as Record<string, unknown>;
    if (typed["type"] !== "text") {
      continue;
    }
    const human = humanText(typed["text"]);
    if (human !== undefined) {
      parts.push(human);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/** Splits a turn into candidate sentences. Newlines split as hard as sentence enders because instructions arrive as bullet lists at least as often as prose, and a bullet is a sentence whether or not it was punctuated. Leading list markers are stripped so `- never commit secrets` matches the same trigger as `Never commit secrets`. */
function sentences(turn: string): string[] {
  return turn
    .split(/\r?\n|(?<=[.!?])\s+/)
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0);
}

/** Whether the turn is a slash command invocation rather than something the user said in prose. */
function isSlashCommand(turn: string): boolean {
  return /^\s*\//.test(turn);
}

/** Extracts candidates from already-isolated user turns, newest-last. Exported separately from {@link scanTranscript} so the matching rules can be tested without a transcript file, which is where the interesting cases live. */
export function extractCandidates(turns: readonly string[], capturedAts?: readonly (string | undefined)[]): Candidate[] {
  const found: Candidate[] = [];
  const seen = new Set<string>();
  turns.forEach((turn, turnIndex) => {
    if (isSlashCommand(turn)) {
      return;
    }
    // Same collapse `sentences()` applies per line, run once over the whole turn -- so a multi-line turn's excerpt reads as one normalized block rather than carrying its original newlines into `sources.excerpt`.
    const context = turn.replace(/\s+/gu, " ").trim();
    for (const sentence of sentences(turn)) {
      const claim = sentence.replace(DISCOURSE_PREFIX, "");
      let trigger: Trigger | undefined;
      let triggerMatch: RegExpExecArray | null = null;
      for (const candidate of TRIGGERS) {
        const match = candidate.pattern.exec(claim);
        if (match !== null) {
          trigger = candidate;
          triggerMatch = match;
          break;
        }
      }
      if (trigger === undefined || triggerMatch === null) {
        continue;
      }
      // Measured past the matched trigger, not the raw sentence -- "Remember that." and "We have decided." both clear a floor measured against the whole sentence while carrying zero claim content past the trigger word, which is exactly what this floor exists to reject.
      const residualLength = claim.length - triggerMatch[0].length;
      if (residualLength < MIN_CANDIDATE_LENGTH || sentence.length > MAX_CANDIDATE_LENGTH) {
        continue;
      }
      // Within one scan the same sentence repeated across turns is one candidate. Cross-scan duplicates are the caller's problem, since only the caller can see the store. Normalized via the same function `storage.ts`'s cross-scan check now uses -- they used to be two hand-maintained rules (this one Unicode-aware, the store's SQL-`LOWER()`-based) that silently disagreed on any sentence containing an uppercase non-ASCII letter.
      const key = normalizeFactText(sentence);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      // Preserve the timestamp from the turn, if available. The capturedAts array mirrors the turns array, so we can index it the same way.
      const capturedAt = capturedAts !== undefined ? capturedAts[turnIndex] : undefined;
      found.push({ text: sentence, kind: trigger.kind, turnIndex, context, ...(capturedAt !== undefined ? { capturedAt } : {}) });
    }
  });
  return found;
}

/** Extracts the timestamp from a transcript entry, if present. Returns the ISO 8601 timestamp string if found and readable, or undefined if absent, malformed, or invalid. Invalid timestamps are silently skipped (not thrown) since transcript data is from outside this tool. */
function extractTimestampFromEntry(entry: unknown): string | undefined {
  if (typeof entry !== "object" || entry === null) {
    return undefined;
  }
  const record = entry as Record<string, unknown>;
  const timestamp = record["timestamp"];
  if (typeof timestamp !== "string") {
    return undefined;
  }
  // Validate the timestamp by parsing it. A future-dated, malformed, or otherwise invalid timestamp falls back to undefined (treat it as "now" in the capture logic).
  try {
    const parsedMs = parseStrictIsoTimestamp(timestamp);
    if (parsedMs === null) {
      return undefined;
    }
    // Reject future-dated entries silently (treat as malformed for this purpose).
    if (parsedMs > Date.now()) {
      return undefined;
    }
    return new Date(parsedMs).toISOString();
  } catch {
    return undefined;
  }
}

/** Bytes of a transcript's head hashed to recognise the same file on a later read. */
const HEAD_FINGERPRINT_BYTES = 4096;

/** Bytes just before a cursor's offset hashed: a file truncated and regrown past it is not resumed. */
const TAIL_FINGERPRINT_BYTES = 4096;

/** Bytes read between checkpoints of a first pass, so a killed pass resumes from its last one. */
const CHECKPOINT_BYTES = 64 * 1024 * 1024;

/** limit: window text over 8 MiB skips that checkpoint. revisit-when: a real run logs skipped checkpoints. */
const CHECKPOINT_WINDOW_TEXT_BYTES = 8 * 1024 * 1024;

/** Bytes every user turn's line holds: `type` is written as `"user"` (userTurnText checks it). Other lines are not parsed. */
const USER_TYPE_BYTES = Buffer.from('"user"');

/** Bytes requested per `readSync` while a transcript is streamed. */
const READ_CHUNK_BYTES = 1024 * 1024;

const LINE_FEED = 0x0a;

/** Longest line parsed. A longer line is skipped as it streams, so it is never held whole in memory. */
export const MAX_LINE_BYTES = 64 * 1024 * 1024;

/** Where a previous read of one transcript stopped: `offset` is the byte just past its last consumed line. */
export interface TranscriptCursor {
  readonly offset: number;
  readonly userTurns: number;
  readonly head: string;
  readonly headLength: number;
  readonly tail: string;
  readonly tailLength: number;
  /** The window a checkpoint saw in its pass, so a resumed pass files the same turns. Absent on a completed pass. */
  readonly window?: readonly TranscriptWindowTurn[];
}

/** One user turn in the window a read returns. `turnIndex` is its position in the whole transcript, so the same turn carries the same provenance pointer on every run. */
export interface TranscriptWindowTurn {
  readonly text: string;
  readonly capturedAt: string | undefined;
  readonly turnIndex: number;
}

export interface TranscriptRead {
  /** The last {@link MAX_SCANNED_TURNS} user turns this read saw, oldest first. */
  readonly window: readonly TranscriptWindowTurn[];
  /** The cursor to hand the next read of this transcript. */
  readonly next: TranscriptCursor;
  /** Bytes this call read from the file. */
  readonly bytesRead: number;
}

/** Checkpointing options for the first pass of a transcript. */
export interface TranscriptReadOptions {
  /** Bytes between checkpoints. Defaults to 64 MiB. */
  readonly checkpointEvery?: number | undefined;
  /** Receives the cursor at each checkpoint. A throw ends the read and is not retried as a rescan. */
  readonly onCheckpoint?: ((cursor: TranscriptCursor) => void) | undefined;
}

/** Set when a checkpoint callback throws, so the resumed-read fallback never hides that failure. */
interface CheckpointFlag {
  failed: boolean;
}

/** Hashes `length` bytes from `position`; a short read throws, so a file that shrank is never trusted. */
function fingerprintRange(fd: number, position: number, length: number): string {
  const bytes = Buffer.alloc(length);
  if (readSync(fd, bytes, 0, length, position) !== length) {
    throw new Error("short read while fingerprinting a transcript");
  }
  return createHash("sha256").update(bytes).digest("hex");
}

/** Parses one JSONL line; `undefined` for a blank, malformed, unreadable or non-user line (no USER_TYPE_BYTES). */
function parseLine(line: Buffer): unknown {
  if (!line.includes(USER_TYPE_BYTES)) {
    return undefined;
  }
  try {
    const text = line.toString("utf8").trim();
    return text.length === 0 ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Whether a cursor holds usable values: non-negative integers, fingerprints within their caps, a tail within its offset. */
function isUsableCursor(cursor: TranscriptCursor): boolean {
  const counts = [cursor.offset, cursor.userTurns, cursor.headLength, cursor.tailLength];
  return (
    counts.every((count) => Number.isSafeInteger(count) && count >= 0) &&
    cursor.tailLength <= cursor.offset &&
    cursor.headLength <= HEAD_FINGERPRINT_BYTES &&
    cursor.tailLength <= TAIL_FINGERPRINT_BYTES &&
    typeof cursor.head === "string" &&
    typeof cursor.tail === "string"
  );
}

/** The cursor if the file still holds the bytes it held at that read, else `undefined`. */
function resumableCursor(
  fd: number,
  size: number,
  cursor: TranscriptCursor | undefined,
): TranscriptCursor | undefined {
  if (cursor === undefined || !isUsableCursor(cursor) || cursor.offset > size || cursor.headLength > size) {
    return undefined;
  }
  try {
    const headMatches = fingerprintRange(fd, 0, cursor.headLength) === cursor.head;
    const tailStart = cursor.offset - cursor.tailLength;
    const tailMatches = fingerprintRange(fd, tailStart, cursor.tailLength) === cursor.tail;
    return headMatches && tailMatches ? cursor : undefined;
  } catch {
    // A check that cannot read proves nothing, so the file is read from the start rather than skipped.
    return undefined;
  }
}

/** Reads user turns past `cursor` in chunks; a stale cursor restarts from byte 0. Throws if unopenable. */
export function readTranscriptFrom(
  transcriptPath: string,
  cursor: TranscriptCursor | undefined,
  options: TranscriptReadOptions = {},
): TranscriptRead {
  const flag: CheckpointFlag = { failed: false };
  try {
    return scanBytes(transcriptPath, cursor, options, flag);
  } catch (error) {
    // A resumed read that fails is rescanned from byte 0: the cursor proves nothing, a full scan does.
    if (cursor === undefined || flag.failed) {
      throw error;
    }
    return scanBytes(transcriptPath, undefined, options, flag);
  }
}

function scanBytes(
  transcriptPath: string,
  cursor: TranscriptCursor | undefined,
  options: TranscriptReadOptions,
  flag: CheckpointFlag,
): TranscriptRead {
  const fd = openSync(transcriptPath, "r");
  try {
    const size = fstatSync(fd).size;
    const resume = resumableCursor(fd, size, cursor);
    let userTurns = resume?.userTurns ?? 0;
    let consumed = resume?.offset ?? 0;
    const headLength = Math.min(HEAD_FINGERPRINT_BYTES, size);
    const head = fingerprintRange(fd, 0, headLength);

    const window: TranscriptWindowTurn[] = [...(resume?.window ?? [])];
    const onCheckpoint = options.onCheckpoint;
    const checkpointEvery = options.checkpointEvery ?? CHECKPOINT_BYTES;
    let lastCheckpoint = consumed;
    // Writes the cursor at the current line boundary with its window, so a resumed pass files the same turns.
    const checkpointHere = (): void => {
      const windowTextBytes = window.reduce((sum, turn) => sum + Buffer.byteLength(turn.text), 0);
      if (onCheckpoint === undefined || windowTextBytes > CHECKPOINT_WINDOW_TEXT_BYTES) {
        return;
      }
      const tailLength = Math.min(TAIL_FINGERPRINT_BYTES, consumed);
      const state: TranscriptCursor = {
        offset: consumed,
        userTurns,
        head,
        headLength,
        tail: fingerprintRange(fd, consumed - tailLength, tailLength),
        tailLength,
        window: [...window],
      };
      try {
        onCheckpoint(state);
      } catch (error) {
        flag.failed = true;
        throw error;
      }
    };
    const consumeEntry = (entry: unknown): void => {
      const text = userTurnText(entry);
      if (text !== undefined && text.trim().length > 0) {
        // The timestamp comes from the same parsed entry. A missing, malformed, or invalid one falls back to undefined, which the capture logic treats as "now"; `stored_at` (the moment of the scan) is a separate column.
        window.push({ text, capturedAt: extractTimestampFromEntry(entry), turnIndex: userTurns });
        if (window.length > MAX_SCANNED_TURNS) {
          window.shift();
        }
        userTurns += 1;
      }
    };

    // Chunks of a line are held until its newline arrives: each byte is searched once, each line joined once.
    const chunk = Buffer.alloc(READ_CHUNK_BYTES);
    let parts: Buffer[] = [];
    let lineLength = 0;
    let bytesRead = 0;
    let readAt = consumed;
    while (readAt < size) {
      const read = readSync(fd, chunk, 0, Math.min(READ_CHUNK_BYTES, size - readAt), readAt);
      if (read === 0) {
        break;
      }
      bytesRead += read;
      readAt += read;
      const data = chunk.subarray(0, read);
      let from = 0;
      let newline = data.indexOf(LINE_FEED, from);
      while (newline !== -1) {
        lineLength += newline - from;
        // A line over the cap was discarded as it streamed, so it is consumed here without being parsed.
        if (lineLength <= MAX_LINE_BYTES) {
          const piece = data.subarray(from, newline);
          const entry = parseLine(parts.length === 0 ? piece : Buffer.concat([...parts, piece]));
          if (entry !== undefined) {
            consumeEntry(entry);
          }
        }
        consumed += lineLength + 1;
        parts = [];
        lineLength = 0;
        from = newline + 1;
        if (consumed - lastCheckpoint >= checkpointEvery) {
          lastCheckpoint = consumed;
          checkpointHere();
        }
        newline = data.indexOf(LINE_FEED, from);
      }
      // The unterminated rest is copied, because the chunk buffer is reused by the next read.
      lineLength += data.length - from;
      if (lineLength > MAX_LINE_BYTES) {
        parts = [];
      } else if (from < data.length) {
        parts.push(Buffer.from(data.subarray(from)));
      }
    }
    // An unterminated last line is consumed once it parses: a file still being written is not half-read.
    if (lineLength > 0 && lineLength <= MAX_LINE_BYTES) {
      const entry = parseLine(Buffer.concat(parts));
      if (entry !== undefined) {
        consumeEntry(entry);
        consumed += lineLength;
      }
    }
    const tailLength = Math.min(TAIL_FINGERPRINT_BYTES, consumed);
    const tail = fingerprintRange(fd, consumed - tailLength, tailLength);
    return { window, next: { offset: consumed, userTurns, head, headLength, tail, tailLength }, bytesRead };
  } finally {
    closeSync(fd);
  }
}

/** The candidates in a window of user turns, numbered by their position in the whole transcript. */
export function candidatesFromWindow(window: readonly TranscriptWindowTurn[]): Candidate[] {
  const candidates = extractCandidates(
    window.map((turn) => turn.text),
    window.map((turn) => turn.capturedAt)
  );
  // `turnIndex` leaves this module as `<transcript>#turn<n>` in a suggestion's `source_ref`, so it has to mean a position in the transcript rather than in the window. Numbering from the slice made the pointer slide: the same sentence reported a different turn on every scan as the transcript grew past the cap, so provenance neither located the sentence nor stayed put.
  return candidates.map((candidate) => ({ ...candidate, turnIndex: window[candidate.turnIndex]?.turnIndex ?? candidate.turnIndex }));
}

/** Reads a JSONL transcript and returns its candidates. Never throws: an unreadable, missing, or malformed transcript yields no candidates. A Stop hook that fails is a hook that interrupts the user's session for a background convenience, which is the opposite of the fail-open contract the rest of the seam keeps. Malformed *lines* are skipped individually rather than abandoning the file, because a transcript being appended to as we read can legitimately end mid-line. */
export function scanTranscript(transcriptPath: string): Candidate[] {
  try {
    return candidatesFromWindow(readTranscriptFrom(transcriptPath, undefined).window);
  } catch {
    return [];
  }
}
