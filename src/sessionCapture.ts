/** Files a session transcript's durable-statement candidates as pending suggestions -- the store side of `mem scan-session`, shared with `mem reflect`'s Stop hook so both file a transcript by exactly the same rules. {@link scanTranscript} decides what counts as a candidate (sessionScan.ts); this module decides what a candidate does to the store. */

import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

import { buildScreenedExcerpt, captureSuggested, CaptureValidationError, recordSighting, SecretDetectedError, TRANSCRIPT_TURN_MARKER } from "./capture.js";
import { isBoundToRoot } from "./projectIdentity.js";
import { candidatesFromWindow, readTranscriptFrom, type TranscriptCursor, type TranscriptRead, type TranscriptWindowTurn } from "./sessionScan.js";
import { factsByTextHash } from "./storage.js";
import type { FactScope } from "./types.js";

/** The `source_ref` prefix every suggestion filed from `transcriptPath` carries (`<path>#turn<n>`), so "which pending facts came from this transcript" is a prefix test against the same string the filer wrote rather than a second copy of its format. Resolved to an absolute path first: the Stop hook files under the absolute path, so a caller that names the same transcript relatively must still match what was stored. */
export function transcriptSourceRefPrefix(transcriptPath: string): string {
  return `${resolve(transcriptPath)}${TRANSCRIPT_TURN_MARKER}`;
}

export interface FileTranscriptOptions {
  readonly transcriptPath: string;
  /** Project root the captured facts bind to. */
  readonly root: string;
  /** `path` is refused by the callers: a transcript sentence names no single file to bind to. */
  readonly scope: Exclude<FactScope, "path">;
  /** The host the caller named (`--host`); omitted means detect from the environment. Validated by `resolveCaptureContext`. */
  readonly capturedHost?: string;
  /** Read only the bytes appended since the last read, and store the stop point. Stop and PreCompact set it. */
  readonly incremental?: boolean;
  /** Bytes between first-pass checkpoints of an incremental read. Defaults to 64 MiB. */
  readonly checkpointEvery?: number;
}

/** Scans `transcriptPath` and files every candidate not already in the store as a `pending` suggestion, returning the ids of the facts it created (restatements create none). An unreadable transcript yields no candidates rather than an error -- the hook path must fail open; a caller that named the file explicitly checks readability itself first. */
export function fileTranscriptSuggestions(db: Database.Database, options: FileTranscriptOptions): string[] {
  const { transcriptPath, root, scope } = options;
  const kept: string[] = [];
  const key = transcriptCursorKey(transcriptPath);
  let read: TranscriptRead;
  try {
    read = readTranscriptFrom(transcriptPath, options.incremental === true ? readTranscriptCursor(db, key) : undefined, {
      checkpointEvery: options.checkpointEvery,
      onCheckpoint: options.incremental === true ? (state) => writeTranscriptCursor(db, key, state) : undefined,
    });
  } catch {
    // An unreadable transcript yields nothing rather than an error: the hook path must fail open, as `scanTranscript` does.
    return kept;
  }
  for (const candidate of candidatesFromWindow(read.window)) {
    // One indexed lookup per candidate (`idx_facts_text_hash`) rather than a whole-table scan built once up front: a session's candidate count is typically far smaller than the store's total fact count, so this reads only the rows that could possibly match instead of the whole facts table (embedding blobs included) on every hook run. Scoped to this project (or globally, for a global-scope match) via `isBoundToRoot` -- the same rule `retrieval.ts` uses to decide what recall may surface -- rather than a second copy of "does this apply here" re-implemented against `scope_root` directly. A text match with an unrelated project's `scope_root` does not count: that project's suggestion (or rejection) must not suppress this one's.
    const boundMatches = factsByTextHash(db, candidate.text).filter((fact) => isBoundToRoot(fact, root));
    if (boundMatches.length > 0) {
      // A restatement of a `pending` suggestion is evidence for `mem review`'s human reader (`recordSighting`'s own doc comment covers the screening/dedup/no-promotion contract) -- a match against anything else (active, superseded, ...) has no pending row to record a sighting against, and this candidate is simply already known, exactly as before.
      for (const fact of boundMatches) {
        if (fact.status === "pending") {
          recordSighting(db, fact.id, candidate.context, root, candidate.text);
        }
      }
      continue;
    }
    // The whole turn is genuinely larger than the sentence captured as the fact, which is exactly the provenance gap `sources` exists to close -- screened separately because a turn can carry a secret the extracted sentence did not (see buildScreenedExcerpt doc). `null` (screened positive) means no source row, never a blocked capture.
    const sourceExcerpt = buildScreenedExcerpt(candidate.context, root, candidate.text);
    try {
      const { fact } = captureSuggested(db, {
        text: candidate.text,
        kind: candidate.kind,
        scope,
        root,
        sourceRef: `${transcriptSourceRefPrefix(transcriptPath)}${candidate.turnIndex}`,
        screenContext: candidate.context,
        stampedSourceRef: true,
        ...(sourceExcerpt !== null ? { sourceExcerpt } : {}),
        ...(candidate.capturedAt !== undefined ? { capturedAt: candidate.capturedAt } : {}),
        ...(options.capturedHost !== undefined ? { capturedHost: options.capturedHost } : {}),
      });
      kept.push(fact.id);
    } catch (error) {
      // One rejected candidate must not abandon the rest. `captureSuggested` throws for secret screening and for validation, and a transcript is exactly where a pasted credential shows up -- that rejection is the screening working, not a scan failure. Any other error (SqliteError, disk full, readonly store) is a real failure and must not be silently swallowed.
      if (error instanceof CaptureValidationError || error instanceof SecretDetectedError) {
        continue;
      }
      throw error;
    }
  }
  // Stored only after every candidate has been filed: a run that throws part-way leaves the cursor behind, and the next run re-reads the same bytes. Re-filing is idempotent because a text already in the store is a restatement, not a new fact.
  if (options.incremental === true) {
    writeTranscriptCursor(db, key, read.next);
  }
  return kept;
}

/** The `meta` key a transcript's read cursor is stored under: a hash of its resolved path, so the key has a fixed length whatever the path. */
function transcriptCursorKey(transcriptPath: string): string {
  return `transcript_cursor:${createHash("sha256").update(resolve(transcriptPath)).digest("hex")}`;
}

/** The cursor a previous incremental read stored, or `undefined` when there is none or it does not parse. An unusable cursor costs one full read, never a wrong one. */
function readTranscriptCursor(db: Database.Database, key: string): TranscriptCursor | undefined {
  try {
    const row = db.prepare<[string], { value: string }>("SELECT value FROM meta WHERE key = ?").get(key);
    if (row === undefined) {
      return undefined;
    }
    const parsed: unknown = JSON.parse(row.value);
    if (typeof parsed !== "object" || parsed === null) {
      return undefined;
    }
    const stored = parsed as Partial<Record<keyof TranscriptCursor, unknown>>;
    const { offset, userTurns, head, headLength, tail, tailLength, window } = stored;
    if (typeof offset === "number" && typeof userTurns === "number" && typeof headLength === "number") {
      if (typeof head === "string" && typeof tail === "string" && typeof tailLength === "number") {
        const turns = window === undefined ? undefined : readWindow(window);
        if (window === undefined || turns !== undefined) {
          return { offset, userTurns, head, headLength, tail, tailLength, ...(turns !== undefined ? { window: turns } : {}) };
        }
      }
    }
    return undefined;
  } catch {
    // An unreadable cursor store costs one full read, never a skipped range of the transcript.
    return undefined;
  }
}

/** The checkpointed window, or `undefined` when any turn is malformed: a bad window costs one full read, never a wrong one. */
function readWindow(value: unknown): TranscriptWindowTurn[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const turns: TranscriptWindowTurn[] = [];
  for (const item of value as unknown[]) {
    if (typeof item !== "object" || item === null) {
      return undefined;
    }
    const { text, capturedAt, turnIndex } = item as Partial<Record<keyof TranscriptWindowTurn, unknown>>;
    if (typeof text !== "string" || typeof turnIndex !== "number") {
      return undefined;
    }
    if (capturedAt !== undefined && typeof capturedAt !== "string") {
      return undefined;
    }
    turns.push({ text, capturedAt: typeof capturedAt === "string" ? capturedAt : undefined, turnIndex });
  }
  return turns;
}

function writeTranscriptCursor(db: Database.Database, key: string, cursor: TranscriptCursor): void {
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, JSON.stringify(cursor));
}
