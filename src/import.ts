/** `mem import --from-md <path>` -- the mem-side half of the "advisory CLAUDE.md->mem migration probe" (the other half, `token-goat baseline --suggest-mem`, lives in the token-goat repo and is not this module's concern; this module only needs to be a well-behaved producer of `pending` facts through the existing trust path). Parses a markdown file (CLAUDE.md-style) for bullet-list lines that look like preference/ decision-shaped statements, and hands each qualifying bullet to `capture.ts`'s `captureSuggested` -- the exact same `pending`, never-auto-promoted trust path any other suggested/derived fact goes through (S9). There is deliberately no code path here that can write `status: "active"`; this module does not call `captureExplicit` or `setFactStatus` at all. Promotion is exclusively `mem review --promote`, already wired in cli.ts -- this module does not add a second one. The heuristic for "looks like a preference/decision statement" is intentionally shallow (a classifier is out of scope): a single-line `-`/`*` bullet, outside a fenced code block, that is not a *nested* sub-bullet under an obviously structural/non-preference heading (e.g. "Architecture", "File Structure"). Ambiguous cases are imported rather than filtered out -- the safety property comes from every candidate landing as `pending` (human confirmation required via `mem review --promote`), not from pre-filtering cleverness. */

import { relative, resolve } from "node:path";
import type Database from "better-sqlite3";

import {
  buildScreenedExcerpt,
  CaptureValidationError,
  SecretDetectedError,
  captureSuggested,
  recordSighting,
  type CaptureSuggestedInput,
} from "./capture.js";
import { MAX_IMPORT_FILE_SIZE_BYTES } from "./exportImport.js";
import { readFileWithErrorMapping, statFileWithErrorMapping } from "./fileUtils.js";
import { isBoundToRoot } from "./projectIdentity.js";
import { factsByTextHash, listFacts } from "./storage.js";
import type { Fact, FactKind, FactScope, FactStatus } from "./types.js";
import { endMarkerForBlockStart } from "./wiring.js";

/** Thrown for a file-read problem (missing file, permission denied, etc.) -- distinct from per-bullet candidate problems which are reported as `skipped_error` outcomes instead. Registered in `cli.ts`'s `exitCodeForError` as a user error (exit 1): a missing `--from-md` file is bad input, not an internal bug. */
export class MarkdownImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MarkdownImportError";
  }
}

// ─────────────────────────────────────────────────────────────────────────── Markdown bullet extraction ───────────────────────────────────────────────────────────────────────────

export interface MarkdownBullet {
  /** Bullet text with the leading `-`/`*` marker and surrounding whitespace stripped. */
  readonly text: string;
  /** 1-based line number within the source file, for provenance (`source_ref`). */
  readonly line: number;
  /** The untouched first source line, marker and whitespace intact, followed by each continuation line trimmed and joined with a single space -- the raw material for this bullet's `sources` excerpt. */
  readonly rawLine: string;
}

const HEADING_RE = /^(#{1,6})\s+(.*)$/u;
/** A heading indented 0-3 spaces: ends the open bullet instead of being glued onto it as a continuation line. */
const INDENTED_HEADING_RE = /^ {0,3}#{1,6}(\s|$)/u;
const BULLET_RE = /^(\s*)[-*]\s+(.+)$/u;
const FENCE_RE = /^\s*(```|~~~)/u;
/** An indented numbered-list item, which starts a new list entry rather than continuing a bullet. */
const NUMBERED_ITEM_RE = /^\s+\d+[.)]\s/u;

/** Headings whose *nested* bullets describe file/directory layout or system structure rather than a preference or decision a human stated -- not a general topic blocklist, and only excludes nested (indented) bullets under one of these headings. Top-level bullets and bullets under any other heading are still candidates; per this module's doc comment, the review gate (not this list) is the actual safety boundary. */
const NON_PREFERENCE_HEADING_RE = /\b(architecture|file structure|file organization|directory structure)\b/iu;

/** True when a fence line using `marker` appears at or after line index `from` -- a fence opener with no such close later is ordinary text, so an unclosed fence never swallows the rest of the file; only the marker character is compared, so the closing fence's length, indent and trailing text do not matter. */
function fenceClosesLater(lines: readonly string[], from: number, marker: string): boolean {
  for (let j = from; j < lines.length; j++) {
    const fence = FENCE_RE.exec(lines[j] ?? "");
    if (fence !== null && (fence[1] ?? "").charAt(0) === marker) {
      return true;
    }
  }
  return false;
}

/** The fence character open after line index `index`, given the one open before it: a fence line opens a fence only when `fenceClosesLater` finds its close, closes the open fence only on the same marker, and any other line leaves the state unchanged. */
function fenceStateAfter(lines: readonly string[], index: number, openFence: string | null): string | null {
  const fence = FENCE_RE.exec(lines[index] ?? "");
  if (fence === null) {
    return openFence;
  }
  const marker = (fence[1] ?? "").charAt(0);
  if (openFence === null) {
    return fenceClosesLater(lines, index + 1, marker) ? marker : null;
  }
  return marker === openFence ? null : openFence;
}

/** True when `endMarker` appears at or after line index `from`, outside a fenced code block, before any other block start marker -- the reader's mirror of the writer treating a start with no end of its own as not a block, so an orphan start never swallows the rest of the file. */
function blockClosesLater(lines: readonly string[], from: number, endMarker: string): boolean {
  let fenceChar: string | null = null;
  for (let j = from; j < lines.length; j++) {
    const line = lines[j] ?? "";
    const fenceAfter = fenceStateAfter(lines, j, fenceChar);
    if (fenceAfter !== fenceChar) {
      fenceChar = fenceAfter;
      continue;
    }
    if (fenceChar !== null) {
      continue;
    }
    if (line.includes(endMarker)) {
      return true;
    }
    if (endMarkerForBlockStart(line) !== null) {
      return false;
    }
  }
  return false;
}

/** Extracts candidate bullets from raw markdown text. Pure and file-IO-free so it can be unit-tested against synthetic fixtures without touching disk. */
export function extractMarkdownBullets(markdown: string): MarkdownBullet[] {
  const lines = markdown.split(/\r?\n/u);
  const bullets: { text: string; line: number; rawLine: string }[] = [];
  /** The fence character (`` ` `` or `~`) that opened the current fence, or `null` when not inside one. Per CommonMark/GFM, a backtick fence can only be closed by a backtick fence and a tilde fence only by a tilde fence -- the two marker types don't close each other. */
  let fenceChar: string | null = null;
  let currentHeading = "";
  /** The end marker that closes the mem integration block being skipped, or `null` when not inside one. */
  let skipUntil: string | null = null;
  /** The fence character of a fence opened inside the skipped block, or `null`; an end marker inside such a fence is fence content, not the block's end. */
  let skipFenceChar: string | null = null;
  /** The bullet the next indented prose line continues, or `null` when no bullet is open. */
  let open: { text: string; line: number; rawLine: string } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";

    if (skipUntil !== null) {
      const skipFenceAfter = fenceStateAfter(lines, i, skipFenceChar);
      if (skipFenceAfter !== skipFenceChar) {
        skipFenceChar = skipFenceAfter;
      } else if (skipFenceChar === null && line.includes(skipUntil)) {
        skipUntil = null;
      }
      continue;
    }

    if (FENCE_RE.test(line)) {
      fenceChar = fenceStateAfter(lines, i, fenceChar);
      // A fence line using the non-matching marker while already inside a fence is just ordinary content of that fence (e.g. a `~~~` line inside a ``` block) -- it neither closes nor reopens the fence, and the line is consumed here.
      open = null;
      continue;
    }
    if (fenceChar !== null) {
      continue;
    }

    const blockEnd = endMarkerForBlockStart(line);
    if (blockEnd !== null) {
      open = null;
      if (!line.includes(blockEnd) && blockClosesLater(lines, i + 1, blockEnd)) {
        skipUntil = blockEnd;
        skipFenceChar = null;
      }
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading !== null) {
      currentHeading = (heading[2] ?? "").trim();
      open = null;
      continue;
    }
    if (INDENTED_HEADING_RE.test(line)) {
      open = null;
      continue;
    }

    const bullet = BULLET_RE.exec(line);
    if (bullet === null) {
      if (open !== null && /^\s+\S/u.test(line) && !NUMBERED_ITEM_RE.test(line)) {
        open.text = `${open.text} ${line.trim()}`;
        open.rawLine = `${open.rawLine} ${line.trim()}`;
      } else {
        open = null;
      }
      continue;
    }
    open = null;
    const indent = (bullet[1] ?? "").length;
    const text = (bullet[2] ?? "").trim();
    if (text.length === 0) {
      continue;
    }
    if (indent > 0 && NON_PREFERENCE_HEADING_RE.test(currentHeading)) {
      continue;
    }
    open = { text, line: i + 1, rawLine: line };
    bullets.push(open);
  }

  return bullets;
}

// ─────────────────────────────────────────────────────────────────────────── Import orchestration ───────────────────────────────────────────────────────────────────────────

/** Every imported fact defaults to this kind: CLAUDE.md-style bullets are, per the feature spec, "preference/decision-shaped statements", and `preference` is the broader/safer of the two default `FactKind`s for free-text, unverified candidates. */
const IMPORT_KIND: FactKind = "preference";
/** CLAUDE.md-style files are almost always project-specific instructions; `project` (bound to `root`) is the more accurate default than `global`. Callers can still override via `ImportFromMarkdownOptions.scope`. */
const IMPORT_SCOPE_DEFAULT: FactScope = "project";

export interface ImportFromMarkdownOptions {
  /** Path to the markdown file to import. Resolved to an absolute path before reading/hashing for dedup. */
  readonly path: string;
  /** Project root, forwarded to `captureSuggested` for `.mem/allowlist` resolution and (for non-global scope) `scopeRoot` binding. */
  readonly root: string;
  readonly scope?: FactScope;
  readonly kind?: FactKind;
  /** File or directory each imported fact is bound to when `scope === "path"`, forwarded verbatim to `captureSuggested`'s `path` field (resolved against `root`, never against ambient `process.cwd()`). Named distinctly from `path` (the markdown file being imported) to avoid confusing the two. */
  readonly boundPath?: string;
  /** ISO 8601 timestamp recorded as every imported fact's `captured_at`, instead of the moment of the import. A CLAUDE.md's rules are usually older than the store reading them, and stamping them `now` tells time-decay and contradiction precedence the opposite. No automatic default: there is no reliable machine-readable age for a markdown file. `mtime` is reset to checkout time by `git clone` (so it reads as "today" on precisely the fresh checkout where an import is most likely) and restored backups can carry arbitrary ones, while the real answer -- the file's last commit date -- needs git history this codebase deliberately does not shell out for. So the caller supplies it, and `mem import --help` shows the one-liner that produces the commit date. */
  readonly capturedAt?: string;
  /** The host the caller named (`--host`), forwarded to `captureSuggested`; omitted means detect from the environment. */
  readonly capturedHost?: string;
  /** When true, extracts and reports candidates but writes nothing (`captureSuggested` is never called). */
  readonly dryRun?: boolean;
}

export interface ImportCandidate {
  readonly text: string;
  readonly line: number;
  /** `<resolved file path>:<line>` -- stored verbatim as the imported fact's `source_ref` for provenance. */
  readonly sourceRef: string;
  /** The untouched source line this candidate was extracted from -- the raw material for this candidate's `sources` excerpt. Optional because `ImportCandidate` is shared with `exportImport.ts`'s `--from-json` path, which has no markdown line to point at. */
  readonly rawLine?: string;
  /** The heading chain above the bullet, every line of its section, and the file's base name: read for credential keywords only (never scanned or stored), so a bullet under `## Prod DB password` is screened as the fact it reads as. Absent for the `--from-json` path. */
  readonly screenContext?: string;
}

export type ImportOutcome =
  | {
      readonly status: "imported";
      readonly candidate: ImportCandidate;
      readonly fact: Fact;
      readonly droppedHeldBy?: string;
      /** Set only by a JSON restore that did not trust the row's labels (no verifying tag, no `--trust`): the trust fields the file named and this restore did not keep, and the status the file asked for. */
      readonly untrusted?: { readonly dropped: readonly string[]; readonly requestedStatus: FactStatus | null };
    }
  | { readonly status: "skipped_duplicate"; readonly candidate: ImportCandidate }
  | { readonly status: "skipped_known"; readonly candidate: ImportCandidate }
  | { readonly status: "skipped_error"; readonly candidate: ImportCandidate; readonly reason: string }
  | {
      readonly status: "dry_run";
      readonly candidate: ImportCandidate;
      /** Set only by a JSON dry run: what the real import would do to the row's labels and status. `dropped` is the trust fields it would not keep (no verifying tag, no `--trust`); `heldReason` is the screen's reason when it would store the row `pending` instead of the status the file asked for. */
      readonly forecast?: { readonly dropped: readonly string[]; readonly heldReason: string | null; readonly untagged: boolean };
    };

export interface ImportResult {
  readonly filePath: string;
  readonly candidates: readonly ImportCandidate[];
  readonly outcomes: readonly ImportOutcome[];
}

/** Dedup key: same source location *and* same text. A file edited between imports (bullet text changed at that line, or line numbers shifted) is treated as a new candidate rather than silently dropped -- only an exact re-import of unchanged content is a duplicate. Answers a different question than the `factsByTextHash` check below: this catches "this exact line was already imported"; that one catches "this text is already known to the store", e.g. as a fact the user captured themselves via `mem remember`. */
function dedupKey(sourceRef: string, text: string): string {
  return `${sourceRef}::${text}`;
}

/** Reuses the same in-memory-filter pattern cli.ts's own `recall`/`review` commands already use for `listFacts(db, {})` -- there is no `source_ref`/`source_type` column in `FactFilter` (storage.ts), so filtering after a full list is the existing convention here, not a new mechanism invented for this command. */
function existingImportKeys(db: Database.Database): Set<string> {
  const keys = new Set<string>();
  for (const fact of listFacts(db, {})) {
    if (fact.source_type === "derived" && fact.source_ref !== null) {
      keys.add(dedupKey(fact.source_ref, fact.text));
    }
  }
  return keys;
}

/** The text a bullet at 1-based line `bulletLine` is read in for credential keywords: its enclosing headings (each shallower heading above it), every line between the nearest heading and the next one (so sibling bullets count); the file path is deliberately not read, since a directory named `api key/` would make every UUID in it look credential-adjacent. Headings are found by a plain line test that ignores code fences, which can only add context, never drop it. */
function sectionScreenContext(lines: readonly string[], bulletLine: number): string {
  const isHeading = (line: string): boolean => INDENTED_HEADING_RE.test(line);
  const at = bulletLine - 1;
  let start = at;
  while (start > 0 && !isHeading(lines[start] ?? "")) {
    start -= 1;
  }
  let end = at + 1;
  while (end < lines.length && !isHeading(lines[end] ?? "")) {
    end += 1;
  }
  const chain: string[] = [];
  let level = Number.POSITIVE_INFINITY;
  for (let i = start; i >= 0; i--) {
    const heading = /^ {0,3}(#{1,6})(?:\s|$)/u.exec(lines[i] ?? "");
    if (heading !== null && (heading[1] ?? "").length < level) {
      level = (heading[1] ?? "").length;
      chain.push(lines[i] ?? "");
    }
  }
  return [...chain, ...lines.slice(start, end)].join("\n");
}

/** Reads and parses `options.path` into import candidates and their `dry_run` outcomes *without opening a database*. This is the entire body of a `--dry-run` import, factored out so the CLI can preview an import without side effects: opening mem's SQLite store (`openDb`) does `mkdirSync` + creates the db file, WAL sidecars, and schema on disk, which would contradict `--dry-run`'s documented "nothing written" contract for a project that has no store yet. */
export function planImportFromMarkdown(options: Pick<ImportFromMarkdownOptions, "path"> & Partial<Pick<ImportFromMarkdownOptions, "root">>): ImportResult {
  const filePath = resolve(options.path);

  // Wrap file stat and read to reclassify filesystem errors (ENOENT, EACCES, etc.) as user errors rather than internal errors: a missing or unreadable file is a user error (bad input path), not a bug.
  const stat = statFileWithErrorMapping(filePath, MarkdownImportError);

  if (stat.size > MAX_IMPORT_FILE_SIZE_BYTES) {
    throw new MarkdownImportError(
      `${filePath} is too large (${stat.size} bytes, max ${MAX_IMPORT_FILE_SIZE_BYTES} bytes)`
    );
  }

  const markdown = readFileWithErrorMapping(filePath, MarkdownImportError);

  const lines = markdown.split(/\r?\n/u);
  const candidates: ImportCandidate[] = extractMarkdownBullets(markdown).map((bullet) => ({
    text: bullet.text,
    line: bullet.line,
    sourceRef: `${filePath}:${bullet.line}`,
    rawLine: bullet.rawLine,
    screenContext: sectionScreenContext(lines, bullet.line),
  }));
  return { filePath, candidates, outcomes: candidates.map((candidate) => ({ status: "dry_run", candidate })) };
}

/** Parses `options.path` for qualifying bullets and, unless `options.dryRun`, imports each non-duplicate candidate as a `pending`, `source_type: "derived"` fact via `captureSuggested` -- the identical trust path every other suggested/derived fact goes through. A candidate that fails capture-time validation (e.g. text too long) or secret screening is skipped and reported, not fatal to the rest of the import; any other error propagates. */
export function importFromMarkdown(db: Database.Database, options: ImportFromMarkdownOptions): ImportResult {
  const plan = planImportFromMarkdown(options);
  if (options.dryRun === true) {
    return plan;
  }
  const { filePath, candidates } = plan;

  const seen = existingImportKeys(db);
  const kind = options.kind ?? IMPORT_KIND;
  const scope = options.scope ?? IMPORT_SCOPE_DEFAULT;
  // Relative to root, not the resolved absolute path in candidate.sourceRef -- an excerpt is audit-facing text a human reads, and an absolute path is noise a fact's own scopeRoot already carries.
  const relativePath = relative(options.root, filePath);
  const outcomes: ImportOutcome[] = [];
  for (const candidate of candidates) {
    const key = dedupKey(candidate.sourceRef, candidate.text);
    if (seen.has(key)) {
      outcomes.push({ status: "skipped_duplicate", candidate });
      continue;
    }
    // One indexed lookup per candidate (`idx_facts_text_hash`), same rationale as `scan-session`'s own per-candidate lookup: a file's bullet count is typically far smaller than the store's total fact count, so this avoids reading the whole facts table once per bullet. Same rule `scan-session` and `retrieval.ts` use for what recall may surface: a text match bound to an unrelated project's scope_root must not suppress this candidate, so `isBoundToRoot` gates it rather than a bare text-index hit.
    const boundMatches = factsByTextHash(db, candidate.text).filter((fact) => isBoundToRoot(fact, options.root));
    if (boundMatches.length > 0) {
      outcomes.push({ status: "skipped_known", candidate });
      // A restatement of a `pending` suggestion, re-imported from a later revision of the same file, is evidence for `mem review`'s human reader (`recordSighting`'s own doc comment); a match against anything else has no pending row to record a sighting against.
      for (const fact of boundMatches) {
        if (fact.status === "pending") {
          recordSighting(db, fact.id, `${relativePath}:${candidate.line}: ${candidate.rawLine}`, options.root, candidate.text, candidate.screenContext);
        }
      }
      continue;
    }

    // Screened separately from candidate.text: a bullet's own line can carry a secret the heuristic-trimmed candidate text did not (e.g. a trailing inline token past where the bullet parser stopped). `null` (screened positive) means no source row, never a blocked import.
    const sourceExcerpt = buildScreenedExcerpt(`${relativePath}:${candidate.line}: ${candidate.rawLine}`, options.root, candidate.text, candidate.screenContext);
    const input: CaptureSuggestedInput = {
      text: candidate.text,
      kind,
      scope,
      sourceRef: candidate.sourceRef,
      stampedSourceRef: true,
      sourceType: "derived",
      root: options.root,
      ...(options.boundPath !== undefined ? { path: options.boundPath } : {}),
      ...(options.capturedAt !== undefined ? { capturedAt: options.capturedAt } : {}),
      ...(options.capturedHost !== undefined ? { capturedHost: options.capturedHost } : {}),
      ...(sourceExcerpt !== null ? { sourceExcerpt } : {}),
      ...(candidate.screenContext !== undefined ? { screenContext: candidate.screenContext } : {}),
    };
    try {
      const { fact } = captureSuggested(db, input);
      seen.add(key);
      outcomes.push({ status: "imported", candidate, fact });
    } catch (error) {
      if (error instanceof CaptureValidationError || error instanceof SecretDetectedError) {
        outcomes.push({ status: "skipped_error", candidate, reason: error.message });
        continue;
      }
      throw error;
    }
  }

  return { filePath, candidates, outcomes };
}
