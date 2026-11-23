/** Automates what docs/integrations/*.md currently ask a human to hand-copy: `install()` writes exactly the config snippets those guides document (Claude Code's `settings.json` hook + `CLAUDE.md` instructions, Codex/Copilot CLI/opencode's `AGENTS.md` instructions (opencode's also at user level, in `~/.config/opencode/AGENTS.md`), Copilot VS Code's `.vscode/tasks.json` + user `keybindings.json` + `AGENTS.md`, Visual Studio/JetBrains Copilot's `.github/copilot-instructions.md`); `uninstall()` reverses exactly what `install()` wrote, and only that. Two idempotency/authorship mechanisms, chosen per file format: - **Markdown, single-owner file** (`CLAUDE.md`, written only by `claude-code`): the inserted block is wrapped in a per-tool marker pair, `<!-- token-goat-mem:<tool>:start -->` / `<!-- token-goat-mem:<tool>:end -->` (see `upsertMarkedBlock`/`stripMarkedBlock`). Install replaces everything between an existing pair (upgrade in place) or appends a new marked block at end of file; uninstall strips the marked block plus the one separator newline install adds, leaving everything else untouched. - **Markdown, shared file** (`AGENTS.md` for `codex`, `copilot-cli`, `copilot-vscode`, and `opencode`; `.github/copilot-instructions.md` for `copilot-visual-studio` and `copilot-jetbrains` -- neither reads `AGENTS.md`, so they share a block in their own file instead of joining the `AGENTS.md` one): tools sharing a file want the same "## Memory" prose in it, so instead of near-duplicate per-tool blocks they share one reference-counted block, `<!-- token-goat-mem:start tools=<sorted,deduped,csv> -->` / `<!-- token-goat-mem:end -->` (see `upsertSharedMarkedBlock`/`stripSharedMarkedBlock`). Install creates the block on the first tool to install and adds each subsequent tool's name to the `tools=` list, regenerating the whole block as it goes -- the body comes from one constant shared by every tool that writes here, so a later tool's install is also what upgrades a body left behind by an older mem. Uninstall drops a tool from the `tools=` list (rewriting only the marker line) while any other tool remains listed, and only removes the whole block once the last listed tool uninstalls. A project installing both an `AGENTS.md` tool and a `copilot-instructions.md` tool gets the block in both files, which VS Code and Copilot CLI both read -- harmless, just redundant tokens. - **JSON/JSONC** (`settings.json` hooks, VS Code `tasks.json`/`keybindings.json`): every object mem writes is stamped with an inert sentinel key, `__token_goat_mem: true`. Install upgrades/skips only stamped entries and aborts with `WiringConflictError` if an *unstamped* entry already occupies the same identity (hook `command`, task `label`, keybinding `key`) rather than duplicating or silently overwriting hand-written config. Uninstall removes only stamped entries, so it survives content drift across mem versions (unlike deep-equality matching against a remembered snapshot). Every write goes through `writeManagedFile`: atomic (temp file + rename), takes a `.bak` snapshot of the pre-existing file on its first-ever write (never overwritten by a later re-init), removes that snapshot once an uninstall deletes the file or fully strips mem's content back out (so a stale snapshot from an earlier install/uninstall era can't outlive the content it recorded and mislead a later cycle), and re-reads + recomputes once if the file changed underneath the read used to compute the new content. */

import { chmodSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { processIsAlive } from "./processAlive.js";
import { isSafeProbeToken, PROBE_REFUSED_ERROR_CODE, probeSkipKey, spawnProbe, type ProbeSpawnResult } from "./probeSpawn.js";
import { BYTE_ORDER_MARK } from "./hiddenCodePoints.js";
import { applyEdits, findNodeAtLocation, modify, parse as parseJsonc, parseTree, type JSONPath, type ModificationOptions, type Node } from "jsonc-parser";

// ─────────────────────────────────────────────────────────────────────────── Public types ───────────────────────────────────────────────────────────────────────────

export interface WiringOpts {
  /** Project root for project-level config (settings.json, tasks.json, AGENTS.md/CLAUDE.md). Default: `process.cwd()`. */
  readonly root?: string;
  /** Write to the tool's user-level config instead of project-level, where the tool has both (currently only Claude Code's `settings.json`). */
  readonly user?: boolean;
  /** Home directory user-level config resolves under. Default: `os.homedir()`; dependency-injected so tests never touch the real home. */
  readonly homeDir?: string;
  /** Platform whose hook shape a Claude Code `--user` install writes. Default: `process.platform`; injected so the Windows direct-node shape is testable on any OS. */
  readonly platform?: NodeJS.Platform;
  /** Absolute path of the bundle a Windows `--user` hook launches directly. Default: this running bundle; injected so tests supply a temp path. */
  readonly bundlePath?: string;
}

export type WiringFileAction = "create" | "update" | "remove" | "delete" | "noop";

export interface WiringChange {
  readonly path: string;
  readonly action: WiringFileAction;
  readonly detail: string;
}

export interface WiringResult {
  readonly changes: readonly WiringChange[];
}

export interface WiringPlanEntry {
  readonly path: string;
  readonly installAction: "create" | "update" | "delete" | "noop";
  readonly uninstallAction: "remove" | "noop";
  readonly detail: string;
}

export interface WiringPlan {
  readonly entries: readonly WiringPlanEntry[];
}

export interface ToolWiring {
  install(opts?: WiringOpts): WiringResult;
  uninstall(opts?: WiringOpts): WiringResult;
  describe(opts?: WiringOpts): WiringPlan;
}

/** Thrown when an unstamped, hand-written entry already occupies the identity mem's install would write (same hook command / task label / keybinding key). Install refuses to duplicate or overwrite it. */
export class WiringConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WiringConflictError";
  }
}

/** Thrown when `--user` is passed to a tool with no user-level config target -- writing project-level config anyway would silently ignore the flag instead of telling the caller it did nothing. */
export class WiringUserUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WiringUserUnsupportedError";
  }
}

// ─────────────────────────────────────────────────────────────────────────── Atomic file write + backup ───────────────────────────────────────────────────────────────────────────

/** A pure content transform for one managed file: given current content (`undefined` if the file doesn't exist), returns the next content, or the same value / `undefined` to mean "nothing to do". May throw `WiringConflictError`. */
type FileTransform = (current: string | undefined) => string | undefined;

interface FileOp {
  readonly path: string;
  readonly transform: FileTransform;
}

/** The permission bits of an existing file, or `null` on Windows or if it cannot be stat'd. A temp-file-plus-rename write does not update a file in place -- it replaces the inode -- so without this the new file carries whatever the umask gave it. For a managed file the user deliberately restricted (a `~/.claude/settings.json` at 0600, say), that silently *widens* the permissions of a file mem was only asked to add a block to. Windows is excluded for the same reason as in `db.ts`: `chmod` there carries no read permission meaning. */
function existingMode(filePath: string): number | null {
  if (process.platform === "win32") {
    return null;
  }
  try {
    return statSync(filePath).mode & 0o777;
  } catch {
    return null;
  }
}

function backupIfNeeded(filePath: string): void {
  const bakPath = `${filePath}.token-goat-mem.bak`;
  if (!existsSync(bakPath)) {
    copyFileSync(filePath, bakPath);
  }
}

/** True when `content` holds nothing a user could have written: the empty string, or a JSON document whose root is an empty object or empty array. Uninstall transforms prune mem's own entries out of a shared container (`hooks`, `tasks`, `inputs`, a keybindings array) but stop short of deleting the file, so a file whose *entire* content was mem's collapses to one of these shapes. Deliberately stricter than `isBlank`: a markdown/text file that strips down to whitespace (say a lone "\r\n") is not treated as empty here, because those bytes were the user's before mem ever touched the file and `stripBlockSeparators` hands them straight back unmodified -- collapsing that to "delete" would erase pre-existing (if blank-looking) content. The JSON managed files never hit this function in that state at all: `isBlank(current)` short-circuits their uninstall transform to `undefined` (a no-op, file untouched) before any pruning happens, so an empty *object or array* seen here can only mean every key/entry mem's pruning left behind is gone -- i.e. nothing outside mem's own stamped content survived. */
function isEmptyManagedContent(content: string): boolean {
  if (content === "") {
    return true;
  }
  try {
    const parsed: unknown = JSON.parse(content);
    if (isPlainObject(parsed)) {
      return Object.keys(parsed).length === 0;
    }
    if (Array.isArray(parsed)) {
      return parsed.length === 0;
    }
  } catch {
    // Not JSON (or not valid JSON) -- not empty by this function's definition.
  }
  return false;
}

/** Whether `content` carries nothing but mem's own marker: the `<!-- token-goat-mem:` comment on markdown files (per-tool or shared), or the `__token_goat_mem` JSON stamp key on structured ones. Used only to read a `.bak` snapshot, not live content -- see its call site in `writeManagedFile`. A shared file (`AGENTS.md`) can pick up a `.bak` from a *second* tool's install finding the file already there with the *first* tool's own block already in it; that `.bak` is not evidence of real pre-existing content, it is mem's own writing caught mid-sequence. This check tells the two apart without needing to know which of the several marker formats produced it. */
function looksMemAuthored(content: string): boolean {
  return content.includes("<!-- token-goat-mem:") || content.includes(`"${STAMP_KEY}"`);
}

/** Thrown when another mem process held a managed file's lock for the whole wait, so the write was not made. Names the lock file, which is safe to delete only when no mem is running. */
export class WiringLockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WiringLockError";
  }
}

/** How a write waits for another process's lock on the same file: `waitMs` is the budget (default `DEFAULT_LOCK_WAIT_MS`), `pause` the wait between attempts (default a blocking sleep). The budget counts the pauses taken, not the clock, so a replaced `pause` makes a test deterministic. */
interface ManagedFileLockOptions {
  readonly waitMs?: number;
  readonly pause?: (ms: number) => void;
  /** Runs once a lock is judged stale and just before it is taken over, so a test can place a second taker in that window. */
  readonly beforeTakeover?: () => void;
  /** Runs the moment a lock file appears at its path, so a test can read what a rival would find there. */
  readonly afterCreate?: () => void;
}

interface WriteManagedFileOptions {
  readonly backup?: boolean;
  readonly deleteIfEmpty?: boolean;
  readonly detailFor?: (before: string, after: string) => string | undefined;
  readonly lock?: ManagedFileLockOptions;
}

const MANAGED_FILE_LOCK_SUFFIX = ".token-goat-mem.lock";

/** A held lock covers one read, transform and rename, which takes milliseconds; ten seconds covers a process that is slow to be scheduled on a loaded machine. */
const DEFAULT_LOCK_WAIT_MS = 10_000;

const LOCK_POLL_MS = 25;

/** How old a lock file with no readable pid must be before it counts as abandoned (only an older mem's wx-then-write lock can be pidless now): the gap between creating the file and writing its pid is microseconds, so half the wait bound allows for a creator that was descheduled there on a loaded machine. */
const PIDLESS_LOCK_STALE_MS = 5_000;

/** Dead-holder locks one acquire removes before giving up, so a lock that cannot be removed never loops forever. */
const MAX_STALE_LOCK_REMOVALS = 5;

function pauseSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The pid a lock file records, or `undefined` when the file is gone or does not hold a pid (a lock another process created a moment ago and has not written to yet). */
function readLockPid(lockPath: string): number | undefined {
  try {
    const pid = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** Creates the lock file at `lockPath` holding this process's pid, throwing EEXIST when it exists. The pid is written to a private file first and `linkSync` publishes it, so the lock never exists without its content. A filesystem that cannot hard-link falls back to creating the lock in place, as before. */
function createLockFile(lockPath: string, afterCreate: (() => void) | undefined): void {
  const pending = `${lockPath}.pending-${process.pid}-${randomUUID()}`;
  try {
    writeFileSync(pending, String(process.pid), { flag: "wx" });
    try {
      linkSync(pending, lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw error;
      }
      createLockFileInPlace(lockPath, afterCreate);
      return;
    }
    afterCreate?.();
  } finally {
    try {
      rmSync(pending, { force: true });
    } catch {
      // A leftover private file is harmless; it is never the lock.
    }
  }
}

function createLockFileInPlace(lockPath: string, afterCreate: (() => void) | undefined): void {
  const handle = openSync(lockPath, "wx");
  try {
    afterCreate?.();
    writeSync(handle, String(process.pid));
  } catch (error) {
    // Closed before removed (Windows cannot remove an open file), so a lock that never got its pid does not stay behind as one no process will ever release.
    closeSync(handle);
    rmSync(lockPath, { force: true });
    throw error;
  }
  closeSync(handle);
}

/** Whether the lock at `lockPath`, recorded as held by `holder`, was abandoned: its pid is held by no process, or it records no pid and has not been touched for `PIDLESS_LOCK_STALE_MS`. */
function lockIsStale(lockPath: string, holder: number | undefined): boolean {
  if (holder !== undefined) {
    return !processIsAlive(holder);
  }
  try {
    return Date.now() - statSync(lockPath).mtimeMs > PIDLESS_LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/** Creates the takeover lock at `takeoverPath` and returns true, or returns false when a live taker holds it. A takeover lock whose holder is gone is cleared once and the create tried again, so a taker killed mid-takeover never wedges every later writer. */
function acquireTakeoverLock(takeoverPath: string): boolean {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      createLockFile(takeoverPath, undefined);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
    if (!clearStaleTakeoverLock(takeoverPath)) {
      return false;
    }
  }
  return false;
}

/** Removes the takeover lock at `takeoverPath` if its holder is gone, by renaming it to a unique name and judging the renamed file again, and returns whether it was removed. */
function clearStaleTakeoverLock(takeoverPath: string): boolean {
  if (!lockIsStale(takeoverPath, readLockPid(takeoverPath))) {
    return false;
  }
  const aside = `${takeoverPath}.stale-${process.pid}-${randomUUID()}`;
  try {
    // Atomic: of several clearers one rename succeeds and the rest see ENOENT, and none touches the main lock; any failure only means this taker waits, and the budget error then names the file.
    renameSync(takeoverPath, aside);
  } catch {
    return false;
  }
  if (lockIsStale(aside, readLockPid(aside))) {
    rmSync(aside, { force: true });
    return true;
  }
  // The file moved was a live taker's, created after the first judgement: put it back (never over another file) and leave it be.
  try {
    linkSync(aside, takeoverPath);
  } catch {
    // Another taker already created a new one; the moved file is released with its holder.
  }
  rmSync(aside, { force: true });
  return false;
}

/** Removes the lock at `lockPath` if it is stale, as the one taker holding the sibling `.takeover` lock, and returns whether it held that lock (false means another taker is mid-takeover, so nothing was touched). The lock is judged again once the takeover lock is held, and removed only if it is still stale: a lock a rival created after the first judgement is live, so it is left alone, and since no other taker can remove or replace the lock while this one holds the takeover lock, nothing sits between that judgement and the removal. A lock is never moved aside, so no writer's lock is ever absent from its path for another to acquire in. */
function takeOverStaleLock(lockPath: string): boolean {
  const takeoverPath = `${lockPath}.takeover`;
  if (!acquireTakeoverLock(takeoverPath)) {
    return false;
  }
  try {
    if (lockIsStale(lockPath, readLockPid(lockPath))) {
      rmSync(lockPath, { force: true });
    }
    return true;
  } finally {
    releaseManagedFileLock(takeoverPath);
  }
}

/** Creates `<path>.token-goat-mem.lock` exclusively, recording this process's pid, and returns the function that removes it. A lock held by a live process is waited for within the budget; one whose recorded pid no process holds was left by a crash and is taken over, by liveness and not by age; one with no readable pid is held while fresh and taken over once `PIDLESS_LOCK_STALE_MS` old. A takeover re-judges the lock under a sibling `.takeover` lock and removes it only if it is still stale, so a live lock a rival just created is never removed and one taker at a time removes a stale one; a takeover lock left by a dead taker is cleared by a unique-name rename that is judged again, so only one clearer wins and a live taker's lock is put back. A pid reused by an unrelated live process keeps its dead owner's lock held until that process ends, since telling them apart needs a platform process query. Past the budget it throws `WiringLockError` rather than write without the lock. Creates the parent directory, since the lock sits beside a file that may not exist yet. */
function acquireManagedFileLock(path: string, options: ManagedFileLockOptions | undefined): () => void {
  const lockPath = `${path}${MANAGED_FILE_LOCK_SUFFIX}`;
  const waitMs = options?.waitMs ?? DEFAULT_LOCK_WAIT_MS;
  const pause = options?.pause ?? pauseSync;
  mkdirSync(dirname(path), { recursive: true });
  let waitedMs = 0;
  let staleRemovals = 0;
  for (;;) {
    try {
      createLockFile(lockPath, options?.afterCreate);
      return () => releaseManagedFileLock(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
    const holder = readLockPid(lockPath);
    if (staleRemovals < MAX_STALE_LOCK_REMOVALS && lockIsStale(lockPath, holder)) {
      options?.beforeTakeover?.();
      if (takeOverStaleLock(lockPath)) {
        staleRemovals += 1;
        continue;
      }
    }
    if (waitedMs >= waitMs) {
      const takeoverPath = `${lockPath}.takeover`;
      const takeoverNote = existsSync(takeoverPath) ? `; ${takeoverPath} is also present, delete it as well if no mem is running` : "";
      throw new WiringLockError(
        `${lockPath} is held${holder === undefined ? "" : ` by process ${holder}`}, and the write to ${path} was not made after waiting ${waitMs} ms; re-run once the other mem process finishes, or delete the lock file if no mem is running${takeoverNote}`
      );
    }
    pause(LOCK_POLL_MS);
    waitedMs += LOCK_POLL_MS;
  }
}

/** Removes a lock this process holds. A lock that now names another pid is that process's and stays. A failed removal is swallowed so it never masks the write's own outcome: the lock then names this pid, which the next run reclaims once this process has exited. */
function releaseManagedFileLock(lockPath: string): void {
  try {
    if (readLockPid(lockPath) === process.pid) {
      rmSync(lockPath, { force: true });
    }
  } catch {
    // Best-effort release only, for the reason above.
  }
}

/** Writes the result of `op.transform` to `op.path` atomically (temp file + rename), retrying the transform once if the file changed between the initial read and the pre-write check. Exported for direct unit testing of the retry path. `opts.backup` (default `true`) takes a one-time `.bak` snapshot of the pre-existing file before its first write -- callers on the uninstall path pass `false`, since a `.bak` should only ever capture content mem is about to touch for the first time (install), never a snapshot of mem's own managed content on the way out. `opts.deleteIfEmpty` (default `false`) unlinks the file instead of writing it when the computed `after` is `isEmptyManagedContent` -- i.e. the file's entire content was mem's. Callers on the uninstall path pass `true`, so a file mem created (and only mem ever wrote to) is removed by uninstall rather than left behind empty. Whenever the write deletes `path`, or `!backup` (the uninstall path) and it leaves `path` holding no mem markers at all, this also removes `<path>.token-goat-mem.bak`: the file itself is now the authoritative record of its pre-mem state, so a snapshot from a previous install/uninstall era is both redundant and, left in place, a source of stale answers for the next cycle's `preInstallHooks` / delete-if-empty checks. */
export function writeManagedFile(op: FileOp, opts: WriteManagedFileOptions = {}): WiringChange {
  const before = existsSync(op.path) ? readFileSync(op.path, "utf8") : undefined;
  const after = op.transform(before);
  if (after === undefined || after === before) {
    return { path: op.path, action: "noop", detail: "already up to date" };
  }

  // A write is due, so hold the file's lock from the re-read through the rename: without it two processes writing one file (`init codex` and `init copilot-cli` on AGENTS.md) each rename a result computed from the same old content, and the second loses the first's update.
  const releaseLock = acquireManagedFileLock(op.path, opts.lock);
  try {
    return writeManagedFileLocked(op, opts, before, after);
  } finally {
    releaseLock();
  }
}

function writeManagedFileLocked(op: FileOp, opts: WriteManagedFileOptions, firstBefore: string | undefined, firstAfter: string): WiringChange {
  const backup = opts.backup ?? true;
  const deleteIfEmpty = opts.deleteIfEmpty ?? false;
  let before = firstBefore;
  let after: string | undefined = firstAfter;

  // Re-check immediately before writing: if the file changed underneath us since the read above, re-read and recompute once against the fresh content before writing.
  const recheck = existsSync(op.path) ? readFileSync(op.path, "utf8") : undefined;
  if (recheck !== before) {
    before = recheck;
    after = op.transform(before);
    if (after === undefined || after === before) {
      return { path: op.path, action: "noop", detail: "already up to date" };
    }
  }

  if (deleteIfEmpty && before !== undefined && isEmptyManagedContent(after)) {
    // Emptiness alone cannot tell "mem created this file" from "the user's file was already empty (or `{}`) before mem ever touched it" -- both look identical once mem's own block is stripped back out. The `.bak` snapshot `backupIfNeeded` takes on the first write it sees existing content (see `preInstallHooks` for the same distinction, scoped to hooks) is the record of which case this is -- with one wrinkle on a shared file (`AGENTS.md`): a *second* tool's install can be the write that finds "existing content" and takes the `.bak`, but that content is the *first* tool's own marker block, not real pre-existing data. `looksMemAuthored` reads that case as equivalent to no `.bak` at all. Only a `.bak` holding genuine outside content blocks the delete and falls through to the ordinary write path below, keeping its (now emptied) content.
    const bakPath = `${op.path}.token-goat-mem.bak`;
    const bakContent = existsSync(bakPath) ? readFileSync(bakPath, "utf8") : undefined;
    if (bakContent === undefined || looksMemAuthored(bakContent)) {
      rmSync(op.path, { force: true });
      // The file is gone and held nothing but mem's own content, so the snapshot that distinguished "mem created this" from "the user's own empty file" has nothing left to disambiguate, whether uninstall or an install that strips mem's content removed it. Leaving it behind is what let a `.bak` from one install/uninstall cycle survive to mislead the next one after the user deleted the file by hand and reinstalled from scratch.
      rmSync(bakPath, { force: true });
      return { path: op.path, action: "delete", detail: "removed file that held only mem's own content" };
    }
  }

  if (before !== undefined && backup) {
    backupIfNeeded(op.path);
  }

  const existedBefore = before !== undefined;
  const preservedMode = existingMode(op.path);
  mkdirSync(dirname(op.path), { recursive: true });
  const tmpPath = `${op.path}.token-goat-mem.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  // The temp file is an implementation detail of the atomic write, so it must not survive a failure and litter the user's project (or their `~/.claude`) with a file no later run cleans up. On the success path the rename has already consumed it and the unlink is an expected no-op.
  try {
    writeFileSync(tmpPath, after, "utf8");
    if (preservedMode !== null) {
      chmodSync(tmpPath, preservedMode);
    }
    renameSync(tmpPath, op.path);
  } finally {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup only: never mask the original failure with a cleanup failure.
    }
  }
  // Uninstall that leaves the file holding no mem markers has fully restored it to its pre-mem state -- the file itself is now the authoritative record of that state, so a `.bak` snapshot taken during some earlier install/uninstall era is no longer needed to disambiguate anything, and keeping it around is what let it outlive the content it snapshotted (see the `deleteIfEmpty` branch above for the file-removed half of the same fix).
  if (!backup && !looksMemAuthored(after)) {
    rmSync(`${op.path}.token-goat-mem.bak`, { force: true });
  }

  return {
    path: op.path,
    action: existedBefore ? "update" : "create",
    detail: existedBefore ? (opts.detailFor?.(before as string, after) ?? "updated existing file") : "created new file",
  };
}

// ─────────────────────────────────────────────────────────────────────────── Managed-file orchestration ───────────────────────────────────────────────────────────────────────────

interface ManagedFile {
  readonly path: string;
  readonly install: FileTransform;
  readonly uninstall: FileTransform;
  /** Optional override for describe()'s per-entry `detail` string, consulted with the same `current` content (plus the already-computed install/uninstall actions) used to build the generic "install would create/update this file" / "already installed; uninstall would strip mem's content" wording. Returns `undefined` to fall back to that generic wording. Used by the shared AGENTS.md block (see `sharedMarkdownFile`) to distinguish "join existing shared block" from "create new block", and "leave shared block in place, drop <tool> from tools=" from "remove shared block entirely". */
  readonly describeDetail?: (current: string | undefined, installAction: WiringFileAction, uninstallAction: WiringFileAction) => string | undefined;
  /** Optional override for install()'s reported `detail` when the file already existed, consulted with the pre- and post-install content. Returns `undefined` to fall back to the generic "updated existing file" wording. Used by Claude Code's settings.json to call out an unstamped hook adopted from an older mem install, rather than reporting it as an ordinary update. */
  readonly installDetail?: (before: string, after: string) => string | undefined;
  /** When install strips mem's content rather than adding it, deletes a file left holding nothing else, exactly as uninstall would. Used by Claude Code's project settings.json once user-level hooks cover every project. */
  readonly installDeletesIfEmpty?: boolean;
}

/** Computes every file's next content up front -- discarding the result -- before any file is written, so a `WiringConflictError` thrown by a later file's transform is raised before an earlier file has been written to disk. Mirrors the read-then-transform shape `runDescribe` already uses to compute a dry-run plan without writing anything. */
function validateAll(files: readonly ManagedFile[], transformOf: (file: ManagedFile) => FileTransform): void {
  for (const file of files) {
    const current = existsSync(file.path) ? readFileSync(file.path, "utf8") : undefined;
    transformOf(file)(current);
  }
}

function runInstall(files: readonly ManagedFile[]): WiringResult {
  validateAll(files, (file) => file.install);
  return {
    changes: files.map((file) =>
      writeManagedFile(
        { path: file.path, transform: file.install },
        { ...(file.installDetail === undefined ? {} : { detailFor: file.installDetail }), ...(file.installDeletesIfEmpty === true ? { deleteIfEmpty: true } : {}) }
      )
    ),
  };
}

function runUninstall(files: readonly ManagedFile[]): WiringResult {
  validateAll(files, (file) => file.uninstall);
  return {
    changes: files.map((file) =>
      writeManagedFile({ path: file.path, transform: file.uninstall }, { backup: false, deleteIfEmpty: true })
    ),
  };
}

function runDescribe(files: readonly ManagedFile[]): WiringPlan {
  const entries = files.map((file): WiringPlanEntry => {
    const current = existsSync(file.path) ? readFileSync(file.path, "utf8") : undefined;

    const installNext = file.install(current);
    const installAction: WiringPlanEntry["installAction"] =
      installNext === undefined || installNext === current
        ? "noop"
        : current === undefined
          ? "create"
          : file.installDeletesIfEmpty === true && isEmptyManagedContent(installNext)
            ? "delete"
            : "update";

    const uninstallNext = file.uninstall(current);
    const uninstallAction: WiringPlanEntry["uninstallAction"] = uninstallNext === undefined || uninstallNext === current ? "noop" : "remove";

    const defaultDetail =
      installAction !== "noop"
        ? `install would ${installAction} this file`
        : uninstallAction !== "noop"
          ? "already installed; uninstall would strip mem's content"
          : current === undefined
            ? "not installed"
            : "up to date; nothing to remove";
    const detail = file.describeDetail?.(current, installAction, uninstallAction) ?? defaultDetail;

    return { path: file.path, installAction, uninstallAction, detail };
  });
  return { entries };
}

function resolveWiringOpts(opts: WiringOpts | undefined): { root: string; homeDir: string; user: boolean; hookEvents: ReadonlyArray<ClaudeHookEvent> } {
  return {
    root: resolvePath(opts?.root ?? process.cwd()),
    homeDir: opts?.homeDir ?? homedir(),
    user: opts?.user === true,
    hookEvents: claudeHookEventsFor(opts),
  };
}

function makeToolWiring(filesFor: (resolved: { root: string; homeDir: string; user: boolean; hookEvents: ReadonlyArray<ClaudeHookEvent> }) => readonly ManagedFile[]): ToolWiring {
  return {
    install(opts) {
      return runInstall(filesFor(resolveWiringOpts(opts)));
    },
    uninstall(opts) {
      return runUninstall(filesFor(resolveWiringOpts(opts)));
    },
    describe(opts) {
      return runDescribe(filesFor(resolveWiringOpts(opts)));
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────── Markdown marker blocks ───────────────────────────────────────────────────────────────────────────

export function markerStart(tool: string): string {
  return `<!-- token-goat-mem:${tool}:start -->`;
}

export function markerEnd(tool: string): string {
  return `<!-- token-goat-mem:${tool}:end -->`;
}

/** The line ending `content` already uses, which is the one mem writes back into it. Every string this module generates is LF, but the files it edits belong to the user and on Windows are routinely CRLF -- that is the editor default, not an exotic case. Appending LF text to a CRLF file leaves it with mixed endings, and the blank-line separator `appendBlock` inserts then fails to match on the way out, so `uninstall` leaves a growing gap behind instead of restoring the file byte-for-byte the way it advertises. Detecting once and emitting in the file's own ending removes both failures at the source. A file with no CRLF anywhere -- including a blank or absent one -- gets LF. */
function detectEol(content: string | undefined): "\r\n" | "\n" {
  return content !== undefined && content.includes("\r\n") ? "\r\n" : "\n";
}

/** Rewrites every line ending in generated text to `eol`. Safe on `JSON.stringify` output: a literal newline there is always formatting, because a newline inside a string value is emitted escaped and so is never matched here. The lone carriage return in the VS Code `sendSequence` task argument is escaped for the same reason and survives untouched. */
function withEol(text: string, eol: "\r\n" | "\n"): string {
  return eol === "\n" ? text.replace(/\r\n/gu, "\n") : text.replace(/\r?\n/gu, "\r\n");
}

/** Appends `block` to `content` in whichever line ending `content` already uses, adding exactly one newline between the two. Writes just the block when `content` is empty. The single newline is what makes the append invertible. A file that already ends in a newline gets the blank line you would expect; one that does not gets the block on the very next line instead, and `stripBlockSeparators` restores either by removing exactly one newline. Padding an unterminated file up to a blank line reads better but destroys information: the result `<text>\n\n` is then produced by both an original `<text>` and an original `<text>\n`, and uninstall has to guess. It used to guess `<text>\n`, so a file with no trailing newline silently gained one on the first install/uninstall cycle. Emptiness is tested by length, not by `trim()`: a whitespace-only file is the user's bytes, not an absent file, and treating the two alike dropped its contents on install. */
function appendBlock(content: string, block: string): string {
  const eol = detectEol(content);
  const eolBlock = withEol(block, eol);
  if (content.length === 0) {
    return `${eolBlock}${eol}`;
  }
  return `${content}${eol}${eolBlock}${eol}`;
}

/** Removes the `[startIdx, blockEnd)` slice of `content` plus the one separator newline `appendBlock` adds, leaving the rest of the file untouched. Shared by both the per-tool and reference-counted shared marker implementations. */
function stripBlockSeparators(content: string, startIdx: number, blockEnd: number): string {
  const before = content.slice(0, startIdx);
  const after = content.slice(blockEnd);
  // Removes exactly the one newline `appendBlock` inserted, in whichever ending the file uses -- the inverse of that function, and the reason it inserts one newline rather than padding to a blank line. Matched as a pattern rather than as a literal, since a CRLF file's separator is "\r\n" and a literal "\n" test would leave the carriage return behind.
  const beforeStripped = before.replace(/\r?\n$/u, "");
  const afterStripped = after.replace(/^\r?\n/u, "");
  return `${beforeStripped}${afterStripped}`;
}

/** Every offset at which `marker` occurs in `content`, ascending. */
function allOccurrences(content: string, marker: string): number[] {
  const out: number[] = [];
  for (let idx = content.indexOf(marker); idx !== -1; idx = content.indexOf(marker, idx + marker.length)) {
    out.push(idx);
  }
  return out;
}

/** The first `start` occurrence that resolves to a complete block -- an `end` marker after it with no other `start` in between -- or `undefined` if none does. A bare `indexOf(start)` / `indexOf(end)` pair is not equivalent, and the difference destroys data. A hand-edit, a crashed write, or a merge conflict can leave an orphaned start marker with no end of its own; pairing that orphan with a *later* block's end marker makes uninstall delete every byte between them -- the user's own content along with mem's block. Scanning past a start that does not resolve also stops installs from appending a duplicate block whenever a stray end marker happens to sit earlier in the file. `findSharedBlock` has always reasoned this way; this is the same rule for the per-tool markers. */
function resolveMarkedBlock(content: string, start: string, end: string): { startIdx: number; endIdx: number } | undefined {
  const starts = allOccurrences(content, start);
  for (let i = 0; i < starts.length; i++) {
    const startIdx = starts[i];
    if (startIdx === undefined) {
      continue;
    }
    const endIdx = content.indexOf(end, startIdx + start.length);
    if (endIdx === -1) {
      continue;
    }
    const nextStart = starts[i + 1];
    if (nextStart !== undefined && nextStart < endIdx) {
      continue;
    }
    return { startIdx, endIdx };
  }
  return undefined;
}

/** Inserts/replaces a tool-namespaced marked block. Replaces everything between an existing marker pair in place (upgrade); otherwise appends a new marked block at end of file, separated from any existing content by one newline. */
function upsertMarkedBlock(content: string, tool: string, body: string): string {
  const start = markerStart(tool);
  const end = markerEnd(tool);
  const block = `${start}\n${body.trim()}\n${end}`;

  const found = resolveMarkedBlock(content, start, end);
  if (found !== undefined) {
    return content.slice(0, found.startIdx) + withEol(block, detectEol(content)) + content.slice(found.endIdx + end.length);
  }

  return appendBlock(content, block);
}

/** Strips every resolvable tool-namespaced marked block plus the one separator newline `upsertMarkedBlock` adds per block, leaving the rest of the file untouched. No-op (returns `content` unchanged) if no marker pair is present. Loops rather than stopping after the first pair: a committed CLAUDE.md/AGENTS.md can end up with two complete back-to-back blocks for the same tool -- a realistic git-merge outcome when two branches each ran `mem init` -- and stopping after one left a full second block, body and all, behind while uninstall still reported success. */
function stripMarkedBlock(content: string, tool: string): string {
  const start = markerStart(tool);
  const end = markerEnd(tool);
  let result = content;
  for (let found = resolveMarkedBlock(result, start, end); found !== undefined; found = resolveMarkedBlock(result, start, end)) {
    result = stripBlockSeparators(result, found.startIdx, found.endIdx + end.length);
  }
  return result;
}

function markdownFile(path: string, tool: string, body: string): ManagedFile {
  return {
    path,
    install: (current) => upsertMarkedBlock(current ?? "", tool, body),
    uninstall: (current) => (current === undefined ? undefined : stripMarkedBlock(current, tool)),
  };
}

// ─────────────────────────────────────────────────────────────────────────── Markdown shared, reference-counted marker block ───────────────────────────────────────────────────────────────────────────

const SHARED_BLOCK_START_RE = /<!-- token-goat-mem:start tools=([a-z0-9,-]+) -->/g;
export const SHARED_BLOCK_END = "<!-- token-goat-mem:end -->";

/** Sorted, deduplicated, comma-joined `tools=` attribute value, for deterministic marker output (and thus deterministic tests/diffs) regardless of install order. */
function sortedToolsAttr(tools: readonly string[]): string {
  return Array.from(new Set(tools)).sort().join(",");
}

export function sharedMarkerStart(tools: readonly string[]): string {
  return `<!-- token-goat-mem:start tools=${sortedToolsAttr(tools)} -->`;
}

const ANY_BLOCK_START_RE = /^\s*<!-- token-goat-mem:(?:([a-z0-9-]+):)?start\b/u;

/** When `line` opens a mem integration block (the shared form or a per-tool form), returns the end marker that closes it; otherwise `null`. For readers of a markdown file that must skip mem's own block. */
export function endMarkerForBlockStart(line: string): string | null {
  const match = ANY_BLOCK_START_RE.exec(line);
  if (match === null) {
    return null;
  }
  return match[1] === undefined ? SHARED_BLOCK_END : markerEnd(match[1]);
}

interface SharedBlockLocation {
  readonly startIdx: number;
  readonly startLineEndIdx: number;
  readonly endIdx: number;
  readonly tools: readonly string[];
}

/** Locates the shared marker block (if any) and parses its `tools=` list. `startLineEndIdx` is the index of the newline terminating the start-marker line, used to rewrite just that line without touching the body. Scans *every* `start` marker occurrence (not just the first) and returns the first one that resolves to a complete block (a matching `end` marker somewhere after it). This matters because a hand-edit, crashed write, or merge conflict can leave an orphaned/malformed start marker with no end marker earlier in the file; stopping at the first occurrence (as a non-global regex would) would make every later install/uninstall permanently blind to a perfectly valid block further down -- installs would keep appending duplicate blocks, and uninstall could never find the real one to strip. */
function findSharedBlock(content: string, from = 0): SharedBlockLocation | undefined {
  SHARED_BLOCK_START_RE.lastIndex = from;
  const starts: Array<{ index: number; tools: readonly string[] }> = [];
  let match: RegExpExecArray | null;
  while ((match = SHARED_BLOCK_START_RE.exec(content)) !== null) {
    starts.push({ index: match.index, tools: (match[1] ?? "").split(",").filter((t) => t.length > 0) });
  }

  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    if (start === undefined) {
      continue;
    }
    const startIdx = start.index;
    // Index of where the start-marker line's terminator begins, not of its newline: on CRLF the carriage return sits one character earlier, and the tools= rewrite slices the rest of the file back on from here -- slicing from the newline would drop that CR and convert the marker line alone to LF.
    const newlineIdx = content.indexOf("\n", startIdx);
    const startLineEndIdx = newlineIdx > 0 && content[newlineIdx - 1] === "\r" ? newlineIdx - 1 : newlineIdx;
    const endIdx = startLineEndIdx === -1 ? -1 : content.indexOf(SHARED_BLOCK_END, startLineEndIdx);
    if (startLineEndIdx === -1 || endIdx === -1) {
      continue;
    }
    // A block can't legitimately contain another block's start marker: if one does, the `end` found above doesn't actually belong to this `start` (it belongs to the later block), so this `start` is orphaned/malformed. Skip it and let the next candidate resolve against its own end marker.
    const nextStart = starts[i + 1];
    if (nextStart !== undefined && nextStart.index < endIdx) {
      continue;
    }
    return { startIdx, startLineEndIdx, endIdx, tools: start.tools };
  }
  return undefined;
}

/** Inserts/joins/upgrades the single reference-counted shared block used by tools that write the same "## Memory" prose into the same file (currently `codex`, `copilot-cli`, and `copilot-vscode`, all targeting `AGENTS.md`). If no block exists yet, creates one with `tools=<thisTool>` and `body`. If a block exists and `thisTool` is already listed, no-op. If a block exists and `thisTool` isn't listed, adds it to the (sorted) `tools=` list by rewriting only the marker line -- the body, already shared and correct, is left untouched. */
function upsertSharedMarkedBlock(content: string, tool: string, body: string): string {
  const found = findSharedBlock(content);
  if (found !== undefined) {
    // A git merge of two installs can leave several complete blocks; they collapse into the first, which keeps every tool any of them listed so no tool's reference is lost.
    const blocks: SharedBlockLocation[] = [];
    for (let next: SharedBlockLocation | undefined = found; next !== undefined; next = findSharedBlock(content, next.endIdx + SHARED_BLOCK_END.length)) {
      blocks.push(next);
    }
    const listed = [...new Set(blocks.flatMap((entry) => entry.tools))];
    for (const extra of blocks.slice(1).reverse()) {
      content = stripBlockSeparators(content, extra.startIdx, extra.endIdx + SHARED_BLOCK_END.length);
    }
    // Rebuilt whole rather than rewriting just the `tools=` line. Returning early once the tool was already listed meant a body written by an older version of mem was never refreshed, so a reinstall upgraded the per-tool blocks and silently left this one stale. The body is generated from one constant shared by every tool that writes here, so regenerating it is the upgrade.
    const tools = listed.includes(tool) ? listed : [...listed, tool];
    const blockEnd = found.endIdx + SHARED_BLOCK_END.length;
    const block = withEol(`${sharedMarkerStart(tools)}\n${body.trim()}\n${SHARED_BLOCK_END}`, detectEol(content));
    if (content.slice(found.startIdx, blockEnd) === block) {
      return content;
    }
    return content.slice(0, found.startIdx) + block + content.slice(blockEnd);
  }

  const block = `${sharedMarkerStart([tool])}\n${body.trim()}\n${SHARED_BLOCK_END}`;
  return appendBlock(content, block);
}

/** Removes `thisTool` from the shared block's `tools=` list. If other tools remain listed, rewrites only the marker line and leaves the block body in place. If `thisTool` was the only tool listed, removes the whole block plus the one separator newline install adds (same rule as `stripMarkedBlock`). No-op if the block doesn't exist or doesn't list `thisTool`. */
function stripSharedMarkedBlock(content: string, tool: string): string {
  let out = content;
  let from = 0;
  for (let found = findSharedBlock(out, from); found !== undefined; found = findSharedBlock(out, from)) {
    const blockEnd = found.endIdx + SHARED_BLOCK_END.length;
    if (!found.tools.includes(tool)) {
      from = blockEnd;
      continue;
    }
    const remaining = found.tools.filter((t) => t !== tool);
    if (remaining.length > 0) {
      const newStartLine = sharedMarkerStart(remaining);
      out = out.slice(0, found.startIdx) + newStartLine + out.slice(found.startLineEndIdx);
      from = blockEnd + newStartLine.length - (found.startLineEndIdx - found.startIdx);
    } else {
      out = stripBlockSeparators(out, found.startIdx, blockEnd);
      from = Math.max(0, found.startIdx - 1);
    }
  }
  return out;
}

/** describe() detail override for the shared block: distinguishes "join existing shared block" from a plain create/update, and "leave shared block in place, drop <tool>" from "remove shared block entirely". Falls back to the generic wording (`undefined`) whenever no shared block is present yet. */
function describeSharedBlockDetail(tool: string, current: string | undefined, installAction: WiringFileAction, uninstallAction: WiringFileAction): string | undefined {
  const found = current === undefined ? undefined : findSharedBlock(current);
  if (found === undefined) {
    return undefined;
  }
  if (installAction !== "noop") {
    // A listed tool can still have work to do now that install refreshes a stale body, so the two reasons a shared-block install is non-noop have to read differently.
    return found.tools.includes(tool)
      ? `install would refresh the shared block body (${tool} already in tools=)`
      : `install would join existing shared block (adds ${tool} to tools=)`;
  }
  if (uninstallAction !== "noop") {
    const remaining = found.tools.filter((t) => t !== tool);
    return remaining.length > 0
      ? `already installed; uninstall would leave shared block in place, drop ${tool} from tools= (${remaining.join(",")} remains)`
      : "already installed; uninstall would remove shared block entirely";
  }
  return undefined;
}

function sharedMarkdownFile(path: string, tool: string, body: string): ManagedFile {
  return {
    path,
    install: (current) => upsertSharedMarkedBlock(current ?? "", tool, body),
    uninstall: (current) => (current === undefined ? undefined : stripSharedMarkedBlock(current, tool)),
    describeDetail: (current, installAction, uninstallAction) => describeSharedBlockDetail(tool, current, installAction, uninstallAction),
  };
}

// ─────────────────────────────────────────────────────────────────────────── JSON stamping helpers ───────────────────────────────────────────────────────────────────────────

const STAMP_KEY = "__token_goat_mem";

function isStamped(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const stamp = (value as Record<string, unknown>)[STAMP_KEY];
  return stamp === true || Array.isArray(stamp);
}

/** The owners recorded in an entry's stamp: the project roots (or `USER_OWNER`) whose install wrote or adopted it. A plain `true` stamp is an older install that recorded none. */
function stampOwners(value: unknown): readonly string[] {
  const stamp = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[STAMP_KEY] : undefined;
  return Array.isArray(stamp) ? stamp.filter((owner): owner is string => typeof owner === "string") : [];
}

/** True for `undefined` (file absent) or a file that exists but contains only whitespace -- neither has any hand-written content that could conflict, so both are treated identically to "start fresh" by every JSON/JSONC entry point below. */
function isBlank(content: string | undefined): boolean {
  return content === undefined || content.trim().length === 0;
}

/** True only for a non-null, non-array object -- i.e. a valid JSON "object" value. Used to guard every `.property` access/assignment on parsed JSON before it happens: JSON.parse legally produces `null`, an array, or a primitive at any level (a hand-edited `{"hooks": null}` or a root of `null`/`5`/`[1,2]` all parse without error), and unguarded property access/assignment on those throws in ES-module strict mode instead of surfacing the intended `WiringConflictError`. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ─────────────────────────────────────────────────────────────────────────── Surgical JSON/JSONC editing ───────────────────────────────────────────────────────────────────────────

const JSONC_PARSE = { allowTrailingComma: true } as const;

/** The node at `path`, or `undefined` when the document is empty or the path does not resolve. */
function jsoncNodeAt(content: string, path: JSONPath): Node | undefined {
  const tree = parseTree(content, [], JSONC_PARSE);
  return tree === undefined ? undefined : findNodeAtLocation(tree, path);
}

/** Last-resort formatting for `surgicalJsoncEdit`'s fallback path; never used on the surgical path. */
const JSONC_FORMAT: ModificationOptions = { formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" } };

/** The indentation unit the document already uses, so mem's inserts match the file instead of restyling it. Heuristic: a tab-indented line wins outright, otherwise the narrowest positive space indent in the file. Guessing wrong only affects the block mem itself writes. */
function detectIndentUnit(content: string): string {
  if (/^\t+\S/mu.test(content)) {
    return "\t";
  }
  let narrowest: number | undefined;
  for (const match of content.matchAll(/^( +)\S/gmu)) {
    const width = match[1]?.length ?? 0;
    if (width > 0 && (narrowest === undefined || width < narrowest)) {
      narrowest = width;
    }
  }
  return " ".repeat(narrowest ?? 2);
}

/** Leading whitespace of the line `offset` sits on, up to `offset`. */
function lineIndentAt(content: string, offset: number): string {
  const lineStart = content.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  return /^[ \t]*/u.exec(content.slice(lineStart, offset))?.[0] ?? "";
}

/** `value` as JSON text indented with `unit`, every line after the first prefixed by `base`. */
function renderJsonAt(value: unknown, unit: string, base: string, eol: string): string {
  return JSON.stringify(value, null, unit)
    .split("\n")
    .map((line, index) => (index === 0 ? line : `${base}${line}`))
    .join(eol);
}

/** `modify` + `applyEdits` that does not reformat text mem did not write. Handing `modify` a `formattingOptions` makes it rewrite the whole containing array or object, so a hand-written `{ "key": "ctrl+q", "command": "noop" }` came back exploded over five lines and a 4-space-indented settings.json came back 2-space -- mem restyling a file it does not own. Passing `{}` instead produces a genuinely surgical (usually zero-length) edit that touches nothing else, at the cost of a minified payload; this re-renders only that payload at the document's own indentation and end-of-line. Falls back to the old whole-container reformat when the edit is not a plain insert of `value` -- chiefly when `modify` had to create intermediate objects, where the payload is a nested wrapper rather than `value` itself. Correct output, just less careful about the neighbours. */
function surgicalJsoncEdit(content: string, path: JSONPath, value: unknown): string {
  const edits = modify(content, path, value, {});
  const edit = edits[0];
  if (edits.length !== 1 || edit === undefined || edit.content === "") {
    return applyEdits(content, edits);
  }
  const prefix = /^,?\s*(?:"(?:[^"\\]|\\.)*"\s*:\s*)?/u.exec(edit.content)?.[0] ?? "";
  if (edit.content !== `${prefix}${JSON.stringify(value)}`) {
    return applyEdits(content, modify(content, path, value, JSONC_FORMAT));
  }

  const eol = detectEol(content);
  const unit = detectIndentUnit(content);
  const outer = lineIndentAt(content, edit.offset);
  const key = prefix.replace(/^,\s*/u, "").trim();
  const spacer = key === "" ? "" : " ";
  const before = content.slice(0, edit.offset);
  const after = content.slice(edit.offset + edit.length);

  if (edit.length > 0) {
    // Replacing a value in place -- the surrounding text already positions it.
    return `${before}${key}${spacer}${renderJsonAt(value, unit, outer, eol)}${after}`;
  }

  if (prefix.startsWith(",")) {
    // A container the user keeps on one line stays on one line.
    const container = jsoncNodeAt(content, path.slice(0, -1));
    if (container !== undefined && !content.slice(container.offset, edit.offset).includes("\n")) {
      return `${before}, ${key}${spacer}${JSON.stringify(value)}${after}`;
    }
    return `${before},${eol}${outer}${key}${spacer}${renderJsonAt(value, unit, outer, eol)}${after}`;
  }

  // First child of an empty container: open it up one level.
  const base = outer + unit;
  const tail = /^[ \t]*\r?\n/u.test(after) ? "" : `${eol}${outer}`;
  return `${before}${eol}${base}${key}${spacer}${renderJsonAt(value, unit, base, eol)}${tail}${after}`;
}

/** Deletes element `index` of the array at `arrayPath`, leaving every other byte alone. jsonc-parser's own deletion swallows the line break before the closing bracket when the last element goes (`[a,\n  b\n]` becomes `[a ]`), which breaks the install/uninstall round trip this module promises. Returns `content` unchanged when the path or index does not resolve. */
function surgicalJsoncRemoveArrayEntry(content: string, arrayPath: JSONPath, index: number): string {
  const array = jsoncNodeAt(content, arrayPath);
  const children = array?.children;
  const node = children?.[index];
  if (array === undefined || children === undefined || node === undefined) {
    return content;
  }
  let start = node.offset;
  let end = node.offset + node.length;
  if (children.length === 1) {
    const inner = array.offset + 1;
    const close = array.offset + array.length - 1;
    // Collapse to `[]` only when whitespace is all that surrounds the element. A comment in there is the user's, and dropping it is exactly the collateral this whole path exists to avoid.
    if (`${content.slice(inner, start)}${content.slice(end, close)}`.trim() === "") {
      start = inner;
      end = close;
    }
  } else if (index > 0) {
    const previous = children[index - 1];
    if (previous !== undefined) {
      start = previous.offset + previous.length;
    }
  } else {
    const next = children[1];
    if (next !== undefined) {
      end = next.offset;
    }
  }
  return content.slice(0, start) + content.slice(end);
}

// ─────────────────────────────────────────────────────────────────────────── Claude Code: settings.json hooks ───────────────────────────────────────────────────────────────────────────

// These hooks land in `<root>/.claude/settings.json`, which is typically committed and shared with collaborators -- some of whom may not have mem on PATH. `command -v mem` gates the call so a machine with no mem installed stays silent (the historically fail-open case the README documents for this seam: a missing mem must never block a session). But "mem is on PATH and exits nonzero" is a different case from "mem is absent", and collapsing both into the same silent branch (the old `guard && call || true` shape) hid a real incident: a stale PATH binary rejecting flags a newer `mem init` had written produced 219 silently-swallowed hook failures over five days with no visible signal anywhere. `if guard; then call || fallback; fi` keeps "absent" silent (the `if` condition is false, nothing runs) while giving "present but failed" a fallback that actually prints something the host will show -- `$?` inside the fallback is the failed call's own exit code, captured before the fallback runs. Both read the hook's JSON envelope from stdin (`--hook-stdin`) rather than depending on `jq` or any other tool being on PATH: `mem` parses it itself. `session_id` is a common field on every Claude Code hook event, so the SessionStart recall is logged under the same session the later UserPromptSubmit deltas subtract from -- otherwise the first prompt would re-send everything the session opener already surfaced. A SessionStart envelope carries no prompt, so that recall stays query-less (recency order) exactly as before; UserPromptSubmit's `prompt` field becomes the query. The fallback's output is itself a (bare, fact-less) `TGMEM/2` response with a `footer` line, so a host already rendering that wire format shows the failure instead of nothing.
const RECALL_FAILURE_FALLBACK = 'printf \'TGMEM/2\\nfooter  mem recall failed (exit %s); run mem doctor\\n\' "$?"';

/** The frozen event slugs `mem hook <event>` accepts, each mapped to the host event name it serves. A slug is written into users' settings files and is never renamed or removed (additions only): the binary owns every flag and the project root behind it, so the written string never changes when those do. */
export const MEM_HOOK_EVENT_SLUGS = {
  "session-start": "SessionStart",
  "user-prompt-submit": "UserPromptSubmit",
  stop: "Stop",
  "pre-compact": "PreCompact",
} as const;

export type MemHookSlug = keyof typeof MEM_HOOK_EVENT_SLUGS;

/** Slugs a host has since retired: `mem hook <slug>` still exits 0 with empty stdout, so a settings file that outlives the event keeps working. None is retired yet. */
export const RETIRED_MEM_HOOK_SLUGS: ReadonlySet<string> = new Set<string>();

/** What distinguishes one mem hook command from another: the frozen event slug and what prints when a present mem fails. The launcher (plain `mem`, or a direct `node <bundle>` for a Windows user install) is chosen separately by `buildMemHookCommand`, so the four hooks are written once, not once per launcher shape. */
interface MemHookShape {
  readonly slug: MemHookSlug;
  readonly fallback: string;
}

const CLAUDE_SESSION_START_SHAPE: MemHookShape = { slug: "session-start", fallback: RECALL_FAILURE_FALLBACK };
const CLAUDE_USER_PROMPT_SUBMIT_SHAPE: MemHookShape = { slug: "user-prompt-submit", fallback: RECALL_FAILURE_FALLBACK };

// `Stop` fires after the user has actually said something -- the two recall events above run before or instead of that -- and carries `transcript_path`, so there is a transcript to read. Without it, capture depends entirely on the agent obeying the CLAUDE.md instruction block. `mem reflect` files the transcript's durable statements as pending (the same scan `scan-session` runs) and, only when that run filed something new, blocks the stop with a worklist so the agent that said them resolves each one -- updating an existing fact before creating another. Otherwise it prints nothing. A failure prints a plain one-line notice, not `TGMEM/2`: Stop/PreCompact are not on the recall wire and nothing here parses their stdout as that format.
const CLAUDE_STOP_SHAPE: MemHookShape = { slug: "stop", fallback: 'echo "mem reflect failed (exit $?); run mem doctor"' };

// `PreCompact` is the same filing under a different trigger, and it is not redundant with `Stop`: `Stop` fires when a turn ends, so a session that runs long enough to be compacted mid-task has had everything before the compaction boundary summarized away -- and if that session is later killed, closed, or interrupted rather than ending a turn cleanly, `Stop` never fires at all and the whole transcript is captured by nothing. `PreCompact` is the one event guaranteed to fire while the pre-compaction transcript still exists on disk, and it carries `transcript_path` for the same reason `Stop` does. It files only (`--quiet`): a compaction has no agent turn to answer a worklist. What it files is a sighting by the time `Stop` scans the same turns, so nothing is filed twice -- and `Stop` does not prompt for it either, since the agent past the compaction boundary no longer holds the context to judge it; it waits in `mem reflect` / `mem review`.
const CLAUDE_PRE_COMPACT_SHAPE: MemHookShape = { slug: "pre-compact", fallback: 'echo "mem scan-session failed (exit $?); run mem doctor"' };

/** Builds one hook command from its shape and launcher: with no `bundlePath` the plain `command -v mem` guard, with one the `[ -f bundle ]` / `node bundle` form. A Windows user-level install launches the bundle directly: `mem` there is npm's shell shim, whose lookup-and-relaunch chain adds hundreds of milliseconds to every hook before node even starts. The `[ -f ]` guard keeps the plain `command -v mem` path as the fallback for a bundle that has since moved or been uninstalled, and both branches keep the same visible failure fallback. Only `--user` gets this: project settings are committed and shared, and a machine-specific absolute path must never land there. */
function buildMemHookCommand(shape: MemHookShape, bundlePath?: string): string {
  const { slug, fallback } = shape;
  const call = (launcher: string): string => `${launcher} hook ${slug} || ${fallback}`;
  const viaPath = `if command -v mem >/dev/null 2>&1; then ${call("mem")}; fi`;
  if (bundlePath === undefined) {
    return viaPath;
  }
  return `if [ -f "${bundlePath}" ]; then ${call(`node "${bundlePath}"`)}; elif command -v mem >/dev/null 2>&1; then ${call("mem")}; fi`;
}

/** The bundle path a hook may embed, normalised to forward slashes (Git Bash reads them natively), or `undefined` when it could break out of the double-quoted shell string -- a `"`, `$`, backtick or backslash left after normalisation is refused rather than escaped, since a wrong escape in a command a shell runs on every prompt is worse than the slower plain shape. */
function safeBundlePath(raw: string): string | undefined {
  const normalised = raw.replace(/\\/gu, "/");
  return /["$`\\]/u.test(normalised) ? undefined : normalised;
}

/** The absolute path of the running bundle (`dist/token-goat-mem.mjs`), derived from this module's own location rather than `process.argv`, which is whatever the caller happened to launch (a symlinked shim, `node -e`, a test runner). */
function runningBundlePath(): string {
  return fileURLToPath(import.meta.url);
}

// Every command above shares a guard/subcommand/root wrapper; only the flags between the subcommand and `--root` vary across events, and the wrapper shape itself has varied across mem versions -- a bare, unguarded `mem ... --root "$CLAUDE_PROJECT_DIR"` first, then `command -v mem ... && mem ... || true`, then `if command -v mem ...; then mem ... || fallback; fi`. Exact alternatives, not one loosened pattern, so a hybrid string that happens to satisfy pieces of several without being any of them is not accidentally recognised. Each captures the subcommand, then the text between it and `--root` (the flags). Matching the wrapper -- not the full literal string -- is what lets `looksLikeMemHookCommand` recognise an older *or* newer mem install's hook as its own, and `parseHookCommandSpec` read the flags of any of them.
export const MEM_HOOK_INVOCATION_SHAPES: readonly RegExp[] = [
  /^mem ([a-z][a-z-]*)\b(.*?)--root "\$CLAUDE_PROJECT_DIR"$/u,
  /^command -v mem >\/dev\/null 2>&1 && mem ([a-z][a-z-]*)\b(.*?)--root "\$CLAUDE_PROJECT_DIR" \|\| true$/u,
  /^if command -v mem >\/dev\/null 2>&1; then mem ([a-z][a-z-]*)\b(.*?)--root "\$CLAUDE_PROJECT_DIR" \|\| .*; fi$/u,
  // The Windows user shape: a direct `node <bundle>` launch guarded by `[ -f ]`, then the same plain `mem` call as `elif`. The backreference ties the `elif` branch to the same subcommand so a hybrid of two different hooks is not recognised.
  /^if \[ -f "[^"]+" \]; then node "[^"]+" ([a-z][a-z-]*)\b(.*?)--root "\$CLAUDE_PROJECT_DIR" \|\| .*; elif command -v mem >\/dev\/null 2>&1; then mem \1\b.*--root "\$CLAUDE_PROJECT_DIR" \|\| .*; fi$/u,
  // The frozen `mem hook <slug>` shapes carry no `--root` and no flags, so group 2 is the space-led slug. The Windows form ties its `elif` branch to the same slug by backreference.
  /^if command -v mem >\/dev\/null 2>&1; then mem (hook)\b( [a-z][a-z-]*) \|\| .*; fi$/u,
  /^if \[ -f "[^"]+" \]; then node "[^"]+" (hook)\b( [a-z][a-z-]*) \|\| .*; elif command -v mem >\/dev\/null 2>&1; then mem hook\2 \|\| .*; fi$/u,
];

/** The bundle a direct-launch hook command runs, or `null` for any other shape (including every project-level hook). */
export function parseHookBundlePath(command: string): string | null {
  return /^if \[ -f "([^"]+)" \]; then node "\1" \S+/u.exec(command)?.[1] ?? null;
}

function matchMemHookInvocation(command: string): RegExpExecArray | null {
  for (const shape of MEM_HOOK_INVOCATION_SHAPES) {
    const match = shape.exec(command);
    if (match !== null) {
      return match;
    }
  }
  return null;
}

/** Whether `command` is mem's own invocation shape for `event` -- same wrapper, and either the subcommand `CLAUDE_HOOK_EVENTS` currently writes for that event or one an older mem wrote there (`legacySubcommands`), allowing for flags that have been added or dropped since. Used to recognise an unstamped hook left behind by a pre-STAMP_KEY (or otherwise older) mem install as mem's own, rather than a stranger's hand-written entry that merely mentions `mem`; without the legacy list an old `scan-session` Stop hook would be left beside the new `reflect` one and both would run. */
function looksLikeMemHookCommand(command: string, event: string): boolean {
  const entry = CLAUDE_HOOK_EVENTS.find((candidate) => candidate.event === event);
  const canonicalMatch = entry === undefined ? null : matchMemHookInvocation(entry.command);
  const actualMatch = matchMemHookInvocation(command);
  if (entry === undefined || canonicalMatch === null || actualMatch === null) {
    return false;
  }
  const subcommand = actualMatch[1] as string;
  if (subcommand === "hook") {
    // A `hook <slug>` is mem's own for this event only under the slug that event owns, so `hook stop` sitting under PreCompact is a stranger's entry.
    return canonicalMatch[1] === "hook" && (actualMatch[2] as string).trim() === (canonicalMatch[2] as string).trim();
  }
  return subcommand === canonicalMatch[1] || (entry.legacySubcommands?.includes(subcommand) ?? false);
}

/** Whether `command` is a mem hook command in the old flag-carrying shape (`mem recall --hint-format ...`, `mem scan-session ...`) rather than the frozen `mem hook <event>` shape; `false` for a command in no recognised shape. `mem doctor` warns on these and `mem init claude-code` rewrites them. */
export function isLegacyHookShape(command: string): boolean {
  const match = matchMemHookInvocation(command);
  return match !== null && match[1] !== "hook";
}

/** Whether `command` is exactly the frozen `mem hook <slug>` shape mem writes for `event`, in either launcher form. */
function isCurrentHookShape(command: string, event: string): boolean {
  const match = matchMemHookInvocation(command);
  return match !== null && match[1] === "hook" && looksLikeMemHookCommand(command, event);
}

/** The subcommand and flags a mem-authored hook command actually invokes -- `null` if `command` is none of the wrapper shapes `matchMemHookInvocation` knows, so recognising a hook as mem's and reading its flags can never disagree. Each shape anchors `mem` after its own guard, so the earlier `command -v mem` in the same string is never mistaken for the invocation. Used to check a command (whether the one `CLAUDE_HOOK_EVENTS` is about to write, or one already sitting in a settings.json this build did not write) against what a candidate `mem` binary's own `--help` output actually supports -- derived from the command text itself rather than a separately maintained flag list, so it never drifts from what mem init/doctor really checks. */
export function parseHookCommandSpec(command: string): { readonly subcommand: string; readonly flags: readonly string[] } | null {
  const match = matchMemHookInvocation(command);
  if (match === null) {
    return null;
  }
  const subcommand = match[1] as string;
  const rest = match[2] as string;
  // A `hook` command carries no flags: its one argument is the frozen slug, which is what the capability probe looks for in `hook --help`.
  const flags = subcommand === "hook" ? [rest.trim()] : rest.split(/\s+/u).filter((token) => token.startsWith("--"));
  return { subcommand, flags };
}

/** The hook events mem installs, in the order they are written, each with the one command mem stamps under it and any subcommand an older mem ran there, so an unstamped hook of that older shape is adopted and rewritten rather than left running beside the new one. */
export const CLAUDE_HOOK_EVENTS: ReadonlyArray<ClaudeHookEvent> = hookEventsFor(undefined);

interface ClaudeHookEvent {
  readonly event: string;
  readonly command: string;
  readonly legacySubcommands?: readonly string[];
}

function hookEventsFor(bundlePath: string | undefined): ReadonlyArray<ClaudeHookEvent> {
  return [
    { event: "SessionStart", command: buildMemHookCommand(CLAUDE_SESSION_START_SHAPE, bundlePath), legacySubcommands: ["recall"] },
    { event: "UserPromptSubmit", command: buildMemHookCommand(CLAUDE_USER_PROMPT_SUBMIT_SHAPE, bundlePath), legacySubcommands: ["recall"] },
    { event: "Stop", command: buildMemHookCommand(CLAUDE_STOP_SHAPE, bundlePath), legacySubcommands: ["reflect", "scan-session"] },
    { event: "PreCompact", command: buildMemHookCommand(CLAUDE_PRE_COMPACT_SHAPE, bundlePath), legacySubcommands: ["scan-session"] },
  ];
}

/** The hook events `opts` would write: the direct-node form for a Windows user-level install (`opts.platform` defaulting to the real one), the plain form everywhere else, and the plain form again when the bundle path is unusable -- not a `.mjs` bundle (a dev run from source) or carrying a character that cannot sit safely inside a double-quoted shell string. */
export function claudeHookEventsFor(opts?: Pick<WiringOpts, "user" | "platform" | "bundlePath">): ReadonlyArray<ClaudeHookEvent> {
  if (opts?.user !== true || (opts.platform ?? process.platform) !== "win32") {
    return CLAUDE_HOOK_EVENTS;
  }
  const raw = opts.bundlePath ?? runningBundlePath();
  const bundlePath = opts.bundlePath === undefined && !raw.endsWith(".mjs") ? undefined : safeBundlePath(raw);
  return bundlePath === undefined ? CLAUDE_HOOK_EVENTS : hookEventsFor(bundlePath);
}

// ─────────────────────────────────────────────────────────────────────────── Claude Code: hook-binary capability detection ─────────────────────────────────────────────────────────────────────────── A hook command being written (or already sitting) in settings.json says nothing about whether the `mem` binary Claude Code will actually invoke at hook time understands it -- that binary is resolved from PATH at run time, by a shell, completely independently of which mem build produced this process. A newer `mem init` writing `--hook-stdin`/`scan-session` while an older `mem` sits on PATH is exactly the five-day incident this fix responds to: the write succeeded, the file was byte-for-byte correct, and every hook still failed, silently, because nothing checked the *other* binary. Capability is checked by running the candidate binary's own `--help`, not by comparing version numbers: a version-string comparison needs a maintained "hooks need >= x.y.z" constant that goes stale the moment a future release adds another flag, where asking the binary what it actually supports never does.

/** A `mem` binary resolved from PATH, plus the `--version` string it reports (`null` if `--version` itself failed to run). */
export interface ResolvedMemBinary {
  readonly path: string;
  readonly version: string | null;
}

/** Candidate file names to try in each PATH directory, most-specific first. Only Windows needs more than the bare name -- npm's global bin writes `<name>`, `<name>.cmd`, and `<name>.ps1` shims there, and `<name>.cmd` is the one both cmd.exe and PowerShell resolve `mem` to by default. */
function candidateBinaryNames(name: string, platform: NodeJS.Platform, pathExt: string): readonly string[] {
  if (platform !== "win32") {
    return [name];
  }
  const exts = pathExt
    .split(";")
    .map((ext) => ext.trim())
    .filter((ext) => ext.length > 0);
  const ordered = exts.length > 0 ? exts : [".COM", ".EXE", ".BAT", ".CMD"];
  return [...ordered.map((ext) => `${name}${ext}`), name];
}

/** The absolute path `name` resolves to on PATH, or `null` if no directory in `pathEnv` has a matching file. Pure PATH-directory scan, not a subprocess (`command -v`/`where`), so it works the same on every platform this runs on and stays fully testable via `pathEnv`/`pathExt`/`platform` overrides rather than mutating `process.env` or depending on a shell being present at all. */
export function resolveBinaryOnPath(
  name: string,
  opts: { readonly pathEnv?: string; readonly pathExt?: string; readonly platform?: NodeJS.Platform } = {}
): string | null {
  const platform = opts.platform ?? process.platform;
  const pathEnv = opts.pathEnv ?? process.env["PATH"] ?? process.env["Path"] ?? "";
  const pathExt = opts.pathExt ?? process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD";
  const pathDelimiter = platform === "win32" ? ";" : delimiter;
  const dirs = pathEnv.split(pathDelimiter).filter((dir) => dir.length > 0);
  const candidates = candidateBinaryNames(name, platform, pathExt);
  for (const dir of dirs) {
    if (platform === "win32") {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        // Directory doesn't exist or is not readable -- continue
        continue;
      }
      const entryMap = new Map<string, string>();
      for (const entry of entries) {
        entryMap.set(entry.toLowerCase(), entry);
      }
      for (const candidate of candidates) {
        const actualEntry = entryMap.get(candidate.toLowerCase());
        if (actualEntry !== undefined) {
          const full = join(dir, actualEntry);
          try {
            if (statSync(full).isFile()) {
              return full;
            }
          } catch {
            // Permission or race -- continue
          }
        }
      }
    } else {
      for (const candidate of candidates) {
        const full = join(dir, candidate);
        try {
          if (existsSync(full) && statSync(full).isFile()) {
            return full;
          }
        } catch {
          // Permission error or a race with something deleting `full` mid-scan -- keep scanning the rest of PATH rather than letting one bad entry abort resolution.
        }
      }
    }
  }
  return null;
}

/** Runs `binPath <args>` and returns its stdout+stderr, or `null` if it could not be started, timed out, or exited nonzero. A binary that needs no shell is spawned from an argv array so a timeout kills the real process; a Windows `.cmd`/`.bat` shim runs as one quoted shell string (see `spawnProbe` in probeSpawn.ts) and a timeout kills its whole process tree. */
function runMemSubprocess(binPath: string, args: readonly string[], timeoutMs: number, opts: MemProbeOptions = {}): string | null {
  return runMemProbe(binPath, args, timeoutMs, opts).output;
}

/** One probe's outcome: `output` is null unless the run exited 0; `unanswered` means no exit at all (a timeout or spawn error); `notRunnable` means the binary cannot run at all (exit 126, 127 or 9009, or a spawn ENOENT), as against one that ran and exited nonzero. */
export interface MemProbeResult {
  readonly output: string | null;
  readonly unanswered: boolean;
  readonly notRunnable: boolean;
  /** Set when the probe was refused before any process started because the binary path carries a character cmd.exe would interpret, which says nothing about the binary itself. */
  readonly refused?: true;
}

/** What one doctor or init run remembers about its probes: each (binary, args) answer, and the binaries that have left a probe unanswered, which every later probe of the same binary then reports without spawning. */
export interface MemProbeCache {
  readonly results: Map<string, MemProbeResult>;
  readonly unansweredBins: Map<string, MemProbeResult>;
}

/** Options for one probe: the cache to consult and fill, and `bypassCachedResult` for a probe that measures the launch itself and so must spawn even when the same (binary, args) is cached; it still honours a binary already recorded as unanswered. */
export interface MemProbeOptions {
  readonly cache?: MemProbeCache;
  readonly bypassCachedResult?: boolean;
}

/** A fresh, empty probe cache; pass one cache through every probe of a run so identical probes launch once. */
export function createMemProbeCache(): MemProbeCache {
  return { results: new Map(), unansweredBins: new Map() };
}

/** Exit codes a shell reports for a binary it cannot launch: 126 (found but not executable), 127 (not found), 9009 (cmd.exe's not recognized). */
const NOT_RUNNABLE_EXIT_CODES: ReadonlySet<number> = new Set([126, 127, 9009]);

/** `runMemSubprocess` plus whether the run produced no exit at all (a timeout or spawn error, `unanswered`), as against a binary that ran and exited nonzero: an old binary answers an unknown subcommand with exit 1, which says something about it, where a timeout does not. */
function runMemProbe(binPath: string, args: readonly string[], timeoutMs: number, opts: MemProbeOptions = {}): MemProbeResult {
  const { cache } = opts;
  const key = JSON.stringify([binPath, args]);
  if (cache !== undefined) {
    const skipped = cache.unansweredBins.get(probeSkipKey(binPath, args));
    if (skipped !== undefined) {
      return skipped;
    }
    const cached = opts.bypassCachedResult === true ? undefined : cache.results.get(key);
    if (cached !== undefined) {
      return cached;
    }
  }
  const outcome = classifyMemProbe(spawnProbe(binPath, args, timeoutMs));
  if (cache !== undefined) {
    cache.results.set(key, outcome);
    if (outcome.unanswered) {
      cache.unansweredBins.set(probeSkipKey(binPath, args), outcome);
    }
  }
  return outcome;
}

function classifyMemProbe(result: ProbeSpawnResult): MemProbeResult {
  if (result.errorCode === PROBE_REFUSED_ERROR_CODE) {
    return { output: null, unanswered: false, notRunnable: false, refused: true };
  }
  if (result.errorCode !== undefined) {
    return { output: null, unanswered: true, notRunnable: result.errorCode === "ENOENT" || result.errorCode === "EACCES" };
  }
  if (result.status !== 0) {
    return { output: null, unanswered: false, notRunnable: result.status !== null && NOT_RUNNABLE_EXIT_CODES.has(result.status) };
  }
  return { output: `${result.stdout}\n${result.stderr}`, unanswered: false, notRunnable: false };
}

/** How long a capability probe of the installed `mem` may run: a machine whose antivirus scans every process launch can take several seconds on a healthy binary, and a tighter budget makes it look incapable. */
export const MEM_PROBE_TIMEOUT_MS = 10_000;

/** Resolves `mem` on PATH and its reported version, or `null` if nothing resolves. */
export function resolveMemBinary(
  opts: { readonly pathEnv?: string; readonly pathExt?: string; readonly platform?: NodeJS.Platform; readonly timeoutMs?: number; readonly cache?: MemProbeCache } = {}
): ResolvedMemBinary | null {
  const path = resolveBinaryOnPath("mem", opts);
  if (path === null) {
    return null;
  }
  const output = runMemSubprocess(path, ["--version"], opts.timeoutMs ?? MEM_PROBE_TIMEOUT_MS, opts.cache === undefined ? {} : { cache: opts.cache });
  return { path, version: output === null ? null : output.trim() || null };
}

/** Whether `binPath` accepts `spec`'s subcommand and every one of its flags, determined from its own `--help` output. `missing` names the unsupported subcommand (as its only element) when the subcommand itself doesn't exist, or the unsupported flags otherwise. `probeFailed` is set, with `missing` empty, when the probe itself got no answer (a timeout or spawn error; a nonzero exit still reports the subcommand missing): that says nothing about what the binary supports. */
export function checkHookCapability(
  binPath: string,
  spec: { readonly subcommand: string; readonly flags: readonly string[] },
  timeoutMs = MEM_PROBE_TIMEOUT_MS,
  launcherArgs: readonly string[] = [],
  cache?: MemProbeCache
): { readonly capable: boolean; readonly missing: readonly string[]; readonly probeFailed?: true; readonly notRunnable?: true; readonly refused?: true; readonly pathRefused?: true } {
  // The subcommand comes from a settings file that may belong to a cloned repository, so nothing outside the safe token shape is ever handed to a probe.
  if (!isSafeProbeToken(spec.subcommand)) {
    return { capable: false, missing: [spec.subcommand], refused: true };
  }
  const { output: help, unanswered, notRunnable, refused } = runMemProbe(binPath, [...launcherArgs, spec.subcommand, "--help"], timeoutMs, cache === undefined ? {} : { cache });
  if (help === null) {
    if (refused === true) {
      return { capable: false, missing: [], pathRefused: true };
    }
    const unrunnable = notRunnable ? { notRunnable: true as const } : {};
    return unanswered ? { capable: false, missing: [], probeFailed: true, ...unrunnable } : { capable: false, missing: [spec.subcommand], ...unrunnable };
  }
  if (spec.subcommand === "hook") {
    // The slug is the only thing a `hook` command depends on. A binary without a `hook` command answers `hook --help` with its root help (or an error), which never names a slug, so an absent slug is reported as the command being missing.
    const slugKnown = spec.flags.every((slug) => help.includes(slug));
    return { capable: slugKnown, missing: slugKnown ? [] : [spec.subcommand] };
  }
  const missing = spec.flags.filter((flag) => !help.includes(flag));
  return { capable: missing.length === 0, missing };
}

/** One hook command's capability result: `capable: false` with an empty `missing` means the command's shape couldn't even be parsed (defensive; every command this checks is already known to be mem's own shape). */
export interface HookCapabilityResult {
  readonly event: string;
  readonly command: string;
  readonly capable: boolean;
  readonly missing: readonly string[];
  /** Set when the probe of the binary got no answer in time, so `missing` says nothing about what it supports; the sentence names the probed binary and the budget. */
  readonly probeFailure?: string;
  /** Set when the probed binary cannot run at all (exit 126, 127 or 9009, or a spawn ENOENT), as against one that ran and lacks the capability; `missing` and `probeFailure` read exactly as they do without it. */
  readonly notRunnable?: true;
  /** Set when the probe was skipped because the probed binary's path carries a character cmd.exe would interpret, so `missing` says nothing about what it supports; the sentence names the path. */
  readonly probeRefusal?: string;
  /** Set when the probe was skipped because the hook command's subcommand is not a plain word, so `missing` says nothing about what the binary supports; the sentence names the command (truncated). */
  readonly commandRefusal?: string;
}

/** Full health picture for a set of `{event, command}` hook entries: the resolved `mem` binary (or `null`), and each entry's capability against it. */
export interface ClaudeHookHealth {
  readonly bin: ResolvedMemBinary | null;
  readonly hooks: readonly HookCapabilityResult[];
}

/** Turns one `checkHookCapability` answer into the hook's result: `bin` is the executable that was probed and `launched` the file named when a timeout is reported (the bundle for a direct launch, else `bin`). */
export function toHookCapabilityResult(
  event: string,
  command: string,
  check: ReturnType<typeof checkHookCapability>,
  probed: { readonly bin: string; readonly launched: string; readonly timeoutMs: number }
): HookCapabilityResult {
  const { capable, missing, probeFailed, notRunnable, pathRefused, refused } = check;
  return { event, command, capable, missing, ...(refused === true ? { commandRefusal: describeCommandRefusal(command) } : {}), ...(probeFailed === true ? { probeFailure: describeProbeFailure(probed.launched, probed.timeoutMs) } : {}), ...(notRunnable === true ? { notRunnable } : {}), ...(pathRefused === true ? { probeRefusal: describeProbeRefusal(probed.bin) } : {}) };
}

export function checkClaudeHookHealth(
  commands: ReadonlyArray<{ readonly event: string; readonly command: string }>,
  opts: { readonly pathEnv?: string; readonly pathExt?: string; readonly platform?: NodeJS.Platform; readonly timeoutMs?: number; readonly cache?: MemProbeCache; readonly trustBundles?: boolean } = {}
): ClaudeHookHealth {
  const cache = opts.cache ?? createMemProbeCache();
  const bin = resolveMemBinary({ ...opts, cache });
  const hooks = commands.map(({ event, command }): HookCapabilityResult => {
    const spec = parseHookCommandSpec(command);
    // A direct-launch hook runs its own bundle first, so that bundle -- not whatever `mem` PATH resolves to -- is what must support the flags; a bundle that is gone falls through to the PATH binary, exactly as the hook itself would.
    const bundle = parseHookBundlePath(command);
    // A bundle path is only ever run when the caller vouches for the commands (mem's own, or the user's own settings file): a project settings.json is a cloned repository's text, and the file it names must never be executed.
    if (opts.trustBundles === true && spec !== null && bundle !== null && existsSync(bundle)) {
      const timeoutMs = opts.timeoutMs ?? MEM_PROBE_TIMEOUT_MS;
      return toHookCapabilityResult(event, command, checkHookCapability(process.execPath, spec, timeoutMs, [bundle], cache), { bin: process.execPath, launched: bundle, timeoutMs });
    }
    if (bin === null || spec === null) {
      return { event, command, capable: false, missing: spec === null ? [] : spec.flags };
    }
    const timeoutMs = opts.timeoutMs ?? MEM_PROBE_TIMEOUT_MS;
    return toHookCapabilityResult(event, command, checkHookCapability(bin.path, spec, timeoutMs, [], cache), { bin: bin.path, launched: bin.path, timeoutMs });
  });
  return { bin, hooks };
}

/** Milliseconds one `mem --version` launch takes through the PATH `mem` a plain hook would resolve, or `null` when there is no mem on PATH or it fails to run; `mem doctor` warns when this is slow, since every hook event pays it. */
export function timeMemLaunch(opts: { readonly pathEnv?: string; readonly timeoutMs?: number; readonly cache?: MemProbeCache } = {}): number | null {
  const path = resolveBinaryOnPath("mem", opts.pathEnv === undefined ? {} : { pathEnv: opts.pathEnv });
  if (path === null) {
    return null;
  }
  const started = performance.now();
  const out = runMemSubprocess(path, ["--version"], opts.timeoutMs ?? MEM_PROBE_TIMEOUT_MS, { bypassCachedResult: true, ...(opts.cache === undefined ? {} : { cache: opts.cache }) });
  return out === null ? null : performance.now() - started;
}

/** The one sentence for a capability probe that was skipped: it names the binary and why (its path carries a character cmd.exe would interpret, so it is never launched through a shell) and claims nothing about what the binary supports. */
export function describeProbeRefusal(probed: string): string {
  return `skipped the capability probe of \`${probed}\`: its path contains a character cmd.exe would interpret (one of & % ! ^ | < >, a quote or a line break), so it was not launched to check it`;
}

/** Longest hook command text a refusal sentence quotes before it is cut. */
const REFUSED_COMMAND_QUOTE_LENGTH = 80;

/** The one sentence for a hook whose command's subcommand failed the safety check: it was not run, and nothing is claimed about the binary. */
function describeCommandRefusal(command: string): string {
  const quoted = command.length > REFUSED_COMMAND_QUOTE_LENGTH ? `${command.slice(0, REFUSED_COMMAND_QUOTE_LENGTH)}...` : command;
  return `did not probe this hook: its command \`${quoted}\` looks unsafe or unrecognised, so it was not run to check it`;
}

/** The one sentence for a capability probe that got no answer: it names the probed binary and the budget and claims nothing about the binary's version, since a slow launch (antivirus scanning) looks the same as a hang from here. */
export function describeProbeFailure(probed: string, timeoutMs: number): string {
  return `could not probe \`${probed}\` within ${timeoutMs / 1000} s (it gave no answer to --help in time; the launch may be slow rather than the binary old)`;
}

/** Human-readable "<subcommand> <missing flags>" (or just "<subcommand>" when the subcommand itself is unsupported), for reporting one incapable hook; a stamped command in no shape mem recognises names its remedy instead of a placeholder subcommand. */
export function describeHookGap(command: string, missing: readonly string[]): string {
  const spec = parseHookCommandSpec(command);
  if (spec === null) {
    return "this command shape (re-run `mem init claude-code` to rewrite it)";
  }
  const { subcommand } = spec;
  if (subcommand === "hook" && missing.length > 0) {
    return `hook ${spec.flags.join(" ")} (this mem has no \`mem hook <event>\` entry point)`;
  }
  if (missing.length === 0 || (missing.length === 1 && missing[0] === subcommand)) {
    return subcommand;
  }
  return `${subcommand} ${missing.join(" ")}`;
}

/** Seconds Claude Code lets a recall hook (SessionStart, UserPromptSubmit: `mem hook` runs `recall`) run: above a loaded machine's 5-11 s node start plus most of the 30 s store busy wait, yet far below Claude Code's 600 s default, so a recall stalled behind a writer is cut off. The Stop and PreCompact hooks (`reflect`, `scan-session`) write captures from a transcript that can take longer than any fixed bound, so they get no `timeout` field and keep Claude Code's default rather than lose a scan. */
const CLAUDE_RECALL_HOOK_TIMEOUT_SECONDS = 45;

/** The lowest `timeout` (seconds) on a recall hook that `mem doctor` accepts without a warning: below it, a recall waiting on the store's 30 s busy timeout is cut off. */
export const MIN_RECALL_HOOK_TIMEOUT_SECONDS = 20;

/** The `timeout` mem writes on a new hook entry for `event`, or `undefined` for an event that keeps Claude Code's default. */
export function claudeHookTimeoutSeconds(event: string): number | undefined {
  return event === "SessionStart" || event === "UserPromptSubmit" ? CLAUDE_RECALL_HOOK_TIMEOUT_SECONDS : undefined;
}

interface ClaudeHook {
  readonly type: string;
  readonly command: string;
  readonly timeout?: number;
  readonly [STAMP_KEY]?: boolean;
}

interface ClaudeHookGroup {
  readonly hooks?: ClaudeHook[];
  readonly [key: string]: unknown;
}

interface ClaudeSettings {
  hooks?: { [key: string]: unknown };
  [key: string]: unknown;
}

export function installClaudeSettings(current: string | undefined, path: string, hookEvents: ReadonlyArray<ClaudeHookEvent>): string | undefined {
  // JSONC, not strict JSON: Claude Code's own settings.json commonly carries `//`/`/* */` comments and trailing commas, and this file already depends on jsonc-parser to preserve exactly that formatting -- rejecting the file here defeated the point for the users it matters most to.
  const rawParsed: unknown = isBlank(current) ? {} : parseJsoncOrConflict(current as string, path);
  if (!isPlainObject(rawParsed)) {
    throw new WiringConflictError(`${path} does not contain a JSON object at its root; refusing to modify a hand-edited config`);
  }
  const parsed = rawParsed as ClaudeSettings;
  if (parsed.hooks !== undefined && !isPlainObject(parsed.hooks)) {
    throw new WiringConflictError(`hooks in ${path} is not an object; refusing to modify a hand-edited config`);
  }

  // Edit the text, never a reserialize of the parsed object. `JSON.stringify(parsed, null, 2)` threw away everything the user's file expressed and mem has no opinion about -- indentation width, key layout, the blank lines between sections -- on every install of a one-line hook.
  let text = isBlank(current) ? "{}\n" : (current as string);
  let changed = false;
  for (const { event, command } of hookEvents) {
    // Re-read after each event's edit so the JSON paths the next one computes address the text as it now stands (the first event may have created the `hooks` container the second one inserts into).
    const settingsNow: unknown = changed ? parseJsonc(text, [], JSONC_PARSE) : parsed;
    const next = installClaudeHookEvent(text, settingsNow as ClaudeSettings, event, command, path);
    if (next !== text) {
      text = next;
      changed = true;
    }
  }
  return changed ? text : current;
}

/** Events for which `installClaudeSettings` adopted a pre-existing unstamped hook rather than inserting a fresh one -- `before` is un-parseable or has no such hook: an empty list. Read against `before` alone (an event already has a stamped hook, so nothing needed adopting) rather than diffing `before`/`after`, since the adopted hook's stamp is otherwise indistinguishable from one `installClaudeHookEvent` inserted from scratch. Surfaced by `claudeCode`'s `installDetail` so an install that quietly absorbs an older install's hook is reported, not silent. */
export interface InstalledClaudeHook {
  readonly event: string;
  readonly command: string;
  readonly stamped: boolean;
  /** The `timeout` (seconds) on the hook entry the command came from, when it carries a numeric one. */
  readonly timeout?: number;
  /** Set when the hook entry carries a `timeout` that is not a number (a string such as "45"), which Claude Code does not read as seconds. */
  readonly timeoutNotNumber?: true;
}

/** Every mem-authored (stamped, or unstamped-but-adoptable) hook command currently sitting in `before`'s `hooks` object, one entry per event that has one. The one place that walks `hooks.<event>[].hooks[]` looking for mem's own shape -- shared by `claudeHookAdoptions` (which events would be *upgraded* by an install) and `mem doctor`'s hook-health report (which commands to check a candidate `mem` binary against), so a second traversal of the same structure never drifts from this one. */
function installedClaudeHooks(before: string): InstalledClaudeHook[] {
  let parsed: unknown;
  try {
    parsed = parseJsonc(before, [], JSONC_PARSE);
  } catch {
    return [];
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed["hooks"])) {
    return [];
  }
  const hooks = parsed["hooks"] as { [key: string]: unknown };
  const result: InstalledClaudeHook[] = [];
  for (const { event } of CLAUDE_HOOK_EVENTS) {
    const eventValue = hooks[event];
    if (!Array.isArray(eventValue)) {
      continue;
    }
    let stampedCommand: string | undefined;
    let adoptableCommand: string | undefined;
    let stampedTimeout: unknown;
    let adoptableTimeout: unknown;
    for (const group of eventValue) {
      if (!isPlainObject(group) || !Array.isArray(group["hooks"])) {
        continue;
      }
      for (const hook of group["hooks"] as unknown[]) {
        if (!isPlainObject(hook) || typeof hook["command"] !== "string") {
          continue;
        }
        // The first of each kind, because install keeps and adopts the first, so diagnosis reads the entry install acts on.
        if (isStamped(hook)) {
          if (stampedCommand === undefined) {
            stampedCommand = hook["command"];
            stampedTimeout = hook["timeout"];
          }
        } else if (adoptableCommand === undefined && looksLikeMemHookCommand(hook["command"], event)) {
          adoptableCommand = hook["command"];
          adoptableTimeout = hook["timeout"];
        }
      }
    }
    const command = stampedCommand ?? adoptableCommand;
    if (command !== undefined) {
      const timeout = stampedCommand !== undefined ? stampedTimeout : adoptableTimeout;
      result.push({
        event,
        command,
        stamped: stampedCommand !== undefined,
        ...(typeof timeout === "number" ? { timeout } : {}),
        ...(timeout !== undefined && typeof timeout !== "number" ? { timeoutNotNumber: true as const } : {}),
      });
    }
  }
  return result;
}

function claudeHookAdoptions(before: string): string[] {
  return installedClaudeHooks(before)
    .filter((hook) => !hook.stamped)
    .map((hook) => hook.event);
}

/** The mem-authored `SessionStart`/`UserPromptSubmit`/`Stop`/`PreCompact` hook commands actually sitting in a project's (or, with `user: true`, the user-level) `.claude/settings.json` right now -- `[]` when the file doesn't exist or has none. What `mem doctor`'s hook-health report checks a resolved `mem` binary against, since the file on disk (not `CLAUDE_HOOK_EVENTS`, which is what this build would *write*) is the ground truth for what a real Claude Code session will actually invoke. */
export function installedClaudeHookCommands(opts?: WiringOpts): readonly InstalledClaudeHook[] {
  const { root, homeDir, user } = resolveWiringOpts(opts);
  const settingsPath = user ? join(homeDir, ".claude", "settings.json") : join(root, ".claude", "settings.json");
  if (!existsSync(settingsPath)) {
    return [];
  }
  return installedClaudeHooks(readFileSync(settingsPath, "utf8"));
}

/** Removes every stamped hook under `hooks.<event>` except the one at (`keepGroupIdx`, `keepHookIdx`), and a group left with nothing but removed hooks; unstamped hooks and the groups holding them stay as they are. `groups` is the parsed event array `text` was read from. Removed in descending index order so no removal shifts the index of one still to come. */
function removeDuplicateStampedHooks(text: string, groups: readonly ClaudeHookGroup[], event: string, keepGroupIdx: number, keepHookIdx: number): string {
  let result = text;
  for (let groupIdx = groups.length - 1; groupIdx >= 0; groupIdx -= 1) {
    const groupHooks = groups[groupIdx]?.hooks ?? [];
    const duplicateIdxs = groupHooks.flatMap((hook, hookIdx) => (isStamped(hook) && !(groupIdx === keepGroupIdx && hookIdx === keepHookIdx) ? [hookIdx] : []));
    if (duplicateIdxs.length === 0) {
      continue;
    }
    if (duplicateIdxs.length === groupHooks.length) {
      result = surgicalJsoncRemoveArrayEntry(result, ["hooks", event], groupIdx);
      continue;
    }
    for (const hookIdx of duplicateIdxs.reverse()) {
      result = surgicalJsoncRemoveArrayEntry(result, ["hooks", event, groupIdx, "hooks"], hookIdx);
    }
  }
  return result;
}

/** Installs mem's stamped `command` under `hooks.<event>` in `text`, returning `text` unchanged when it is already there verbatim. */
function installClaudeHookEvent(text: string, parsed: ClaudeSettings, event: string, command: string, path: string): string {
  // Which containers the file actually has decides where the single surgical insert lands below.
  const hadHooks = isPlainObject(parsed.hooks);
  const hooks = hadHooks ? (parsed.hooks as { [key: string]: unknown }) : {};
  const hadEvent = hadHooks && hooks[event] !== undefined;
  const eventValue: unknown = hadEvent ? hooks[event] : [];
  if (!Array.isArray(eventValue)) {
    throw new WiringConflictError(`hooks.${event} in ${path} is not an array; refusing to modify a hand-edited config`);
  }
  const entries = eventValue as unknown[];

  // Guard every element before touching `.hooks`: a hand-edited event array can legally hold a `null`, a primitive, or a group whose `hooks` isn't an array. Unguarded access below would throw a raw TypeError instead of the documented WiringConflictError contract (same failure class the root/hooks/array checks above already cover, one level deeper).
  for (const group of entries) {
    if (!isPlainObject(group)) {
      throw new WiringConflictError(`hooks.${event} in ${path} contains a non-object entry; refusing to modify a hand-edited config`);
    }
    if (group["hooks"] !== undefined && !Array.isArray(group["hooks"])) {
      throw new WiringConflictError(`a hooks.${event} entry in ${path} has a non-array "hooks"; refusing to modify a hand-edited config`);
    }
    // Also guard individual hook elements: a hand-edited hooks array may contain null, primitives, or other non-objects. Validate them upfront so later code doesn't crash when accessing .command.
    if (Array.isArray(group["hooks"])) {
      for (const hook of group["hooks"]) {
        if (!isPlainObject(hook)) {
          throw new WiringConflictError(`a hooks.${event} entry in ${path} contains a non-object hook element; refusing to modify a hand-edited config`);
        }
      }
    }
  }
  const groups = entries as ClaudeHookGroup[];

  // Indices, not just the object: the write below is a surgical edit addressed by JSON path.
  let stampedGroupIdx = -1;
  let stampedHookIdx = -1;
  for (let index = 0; index < groups.length && stampedGroupIdx === -1; index += 1) {
    const hookIdx = (groups[index]?.hooks ?? []).findIndex((hook) => isStamped(hook));
    if (hookIdx !== -1) {
      stampedGroupIdx = index;
      stampedHookIdx = hookIdx;
    }
  }
  const eventTimeout = claudeHookTimeoutSeconds(event);
  const stampedHook: ClaudeHook | undefined = stampedGroupIdx === -1 ? undefined : groups[stampedGroupIdx]?.hooks?.[stampedHookIdx];

  if (stampedHook !== undefined) {
    const hookPath: JSONPath = ["hooks", event, stampedGroupIdx, "hooks", stampedHookIdx];
    // An entry an older mem wrote carries no timeout; adding one here upgrades it in place rather than adding a second entry, and a timeout already on the entry (a hand-set value included) is never replaced.
    const withTimeout = (current: string): string =>
      eventTimeout === undefined || stampedHook.timeout !== undefined ? current : surgicalJsoncEdit(current, [...hookPath, "timeout"], eventTimeout);
    // Every other stamped hook under the event is a duplicate of the one kept here, which `installedClaudeHooks` reads as the first stamped hook too; the in-place edits above never shift an index, so the duplicates are removed by the indices read from `groups`.
    const collapsed = (edited: string): string => removeDuplicateStampedHooks(edited, groups, event, stampedGroupIdx, stampedHookIdx);
    if (stampedHook.type === "command" && stampedHook.command === command) {
      return collapsed(withTimeout(text));
    }
    // No downgrade: a stamped `hook <slug>` command is never rewritten back to the flag-carrying shape, whatever wrote the candidate. Migration runs the other way, so a stamped legacy command falls through to the in-place rewrite below.
    if (stampedHook.type === "command" && isCurrentHookShape(stampedHook.command, event) && isLegacyHookShape(command)) {
      return collapsed(withTimeout(text));
    }
    const retyped = surgicalJsoncEdit(text, [...hookPath, "type"], "command");
    return collapsed(withTimeout(surgicalJsoncEdit(retyped, [...hookPath, "command"], command)));
  }

  // An unstamped hook whose command matches mem's own invocation shape for this event is an orphan left by an install that predates STAMP_KEY (or whose flags have since changed) -- adopt it in place rather than leaving it to run forever alongside the stamped hook this function would otherwise insert, or refusing outright and stranding every older install behind a manual edit.
  let adoptGroupIdx = -1;
  let adoptHookIdx = -1;
  for (let index = 0; index < groups.length && adoptGroupIdx === -1; index += 1) {
    const hookIdx = (groups[index]?.hooks ?? []).findIndex(
      (hook) => isPlainObject(hook) && !isStamped(hook) && looksLikeMemHookCommand(hook.command, event)
    );
    if (hookIdx !== -1) {
      adoptGroupIdx = index;
      adoptHookIdx = hookIdx;
    }
  }
  if (adoptGroupIdx !== -1) {
    const hookPath: JSONPath = ["hooks", event, adoptGroupIdx, "hooks", adoptHookIdx];
    const stamped = surgicalJsoncEdit(text, [...hookPath, STAMP_KEY], true);
    const retyped = surgicalJsoncEdit(stamped, [...hookPath, "type"], "command");
    const adopted = surgicalJsoncEdit(retyped, [...hookPath, "command"], command);
    return eventTimeout === undefined || groups[adoptGroupIdx]?.hooks?.[adoptHookIdx]?.timeout !== undefined
      ? adopted
      : surgicalJsoncEdit(adopted, [...hookPath, "timeout"], eventTimeout);
  }

  // Insert at the deepest container the file already has, so `modify` never has to synthesise intermediates -- that is the one case surgicalJsoncEdit has to fall back to a reformat.
  const group = { hooks: [{ type: "command", command, ...(eventTimeout === undefined ? {} : { timeout: eventTimeout }), [STAMP_KEY]: true }] };
  if (!hadHooks) {
    return surgicalJsoncEdit(text, ["hooks"], { [event]: [group] });
  }
  if (!hadEvent) {
    return surgicalJsoncEdit(text, ["hooks", event], [group]);
  }
  return surgicalJsoncEdit(text, ["hooks", event, -1], group);
}

/** Which `hooks.<event>` keys (and whether `hooks` itself) existed before mem ever wrote to `path`, read from the one-time `.bak` snapshot `writeManagedFile` takes on install's first write. The naive test at uninstall time -- "the event array is empty, so mem must have created it" -- is wrong: a user's own pre-existing `"hooks": {"SessionStart": []}` looks identical, after mem's own stamped entries are removed, to a container mem created and drained back to empty itself. The two are indistinguishable from the current file content alone, so this reads the pre-install snapshot instead of guessing from emptiness. Four outcomes: missing `.bak` returns `{hooksExisted: false, hooks: {}}`, because no backup is taken unless the file pre-existed, so mem created it and pruning is safe; a `.bak` that `looksMemAuthored` (see that function's own doc for why the snapshot can be mem's own writing rather than real pre-existing content) is treated the same as no `.bak` at all, for the same reason `writeManagedFile`'s delete-if-empty check does; present, parseable, and not mem-authored returns the snapshot's own `hooks`; present but unparseable returns `undefined`, which callers must read as "assume everything pre-existed" so pruning fails closed. Note: if a user deletes the `.bak` by hand, that is indistinguishable from mem having created the file. */
function preInstallHooks(path: string): { readonly hooksExisted: boolean; readonly hooks: Record<string, unknown> } | undefined {
  const bakPath = `${path}.token-goat-mem.bak`;
  if (!existsSync(bakPath)) {
    // No backup was taken because the file did not exist before mem's first write -- there was no pre-existing `hooks` for it to have written into.
    return { hooksExisted: false, hooks: {} };
  }
  try {
    const bakContent = readFileSync(bakPath, "utf8");
    if (looksMemAuthored(bakContent)) {
      // The snapshot is mem's own earlier write (e.g. a stamped hook seeded before a `.bak` existed, then backed up on the next install), not real pre-existing content -- there was no genuine pre-existing `hooks` for it to have written into either.
      return { hooksExisted: false, hooks: {} };
    }
    const parsed: unknown = parseJsonc(bakContent, [], JSONC_PARSE);
    const hooks = isPlainObject(parsed) ? parsed["hooks"] : undefined;
    return { hooksExisted: isPlainObject(hooks), hooks: isPlainObject(hooks) ? hooks : {} };
  } catch {
    return undefined;
  }
}

function uninstallClaudeSettings(current: string | undefined, path: string, onlyEvents?: ReadonlySet<string>): string | undefined {
  if (isBlank(current)) {
    return undefined;
  }
  const rawParsed: unknown = parseJsoncOrConflict(current as string, path);
  if (!isPlainObject(rawParsed)) {
    // Nothing mem could have stamped inside a non-object root; leave it untouched rather than crash.
    return current;
  }
  const parsed = rawParsed as ClaudeSettings;
  if (!isPlainObject(parsed.hooks)) {
    return current;
  }
  const hooks = parsed.hooks;
  // Every event by default; a project install beside partial user hooks strips only the events those cover.
  const eventsToStrip = CLAUDE_HOOK_EVENTS.filter(({ event }) => onlyEvents === undefined || onlyEvents.has(event));

  // Plan the removals as JSON paths, then apply them to the text. Rebuilding the object and reserializing it would hand the user back a file reindented to mem's taste. Built in descending index order -- groups first, then hooks within a group -- so applying them in sequence never shifts the index of one still to come.
  const removals: JSONPath[] = [];
  for (const { event } of eventsToStrip) {
    const entries: unknown = hooks[event];
    if (!Array.isArray(entries)) {
      continue;
    }
    const groupsOfEvent = entries as unknown[];
    for (let index = groupsOfEvent.length - 1; index >= 0; index -= 1) {
      // Access `.hooks` only through an isPlainObject guard: a hand-edited event array may hold a `null`/primitive element, and `null.hooks` would throw a raw TypeError. Uninstall stays lenient (leave anything mem didn't stamp untouched) rather than crashing on such an entry.
      const group: unknown = groupsOfEvent[index];
      const groupHooks = isPlainObject(group) ? group["hooks"] : undefined;
      if (!Array.isArray(groupHooks) || !groupHooks.some((hook) => isStamped(hook))) {
        continue;
      }
      if (groupHooks.every((hook) => isStamped(hook))) {
        // The whole group was mem's addition -- drop it rather than leave an empty `hooks: []` behind.
        removals.push(["hooks", event, index]);
        continue;
      }
      for (let hookIdx = groupHooks.length - 1; hookIdx >= 0; hookIdx -= 1) {
        if (isStamped(groupHooks[hookIdx])) {
          removals.push(["hooks", event, index, "hooks", hookIdx]);
        }
      }
    }
  }

  if (removals.length === 0) {
    return current;
  }

  let text = current as string;
  for (const removal of removals) {
    const arrayPath = removal.slice(0, -1);
    const index = removal[removal.length - 1];
    if (typeof index === "number") {
      text = surgicalJsoncRemoveArrayEntry(text, arrayPath, index);
    }
  }

  // Prune the containers mem's own removals just emptied -- but only the ones mem itself created. Install creates `hooks` and `hooks.<event>` when a settings.json has neither, and leaving those behind as an empty husk broke the "uninstall reverses exactly what init wrote" promise. But an event array that is empty now is not proof mem created it: a user's own pre-existing `"hooks": {"SessionStart": []}` looks exactly the same once mem's stamped entries are gone, and deleting that key doesn't restore the file, it destroys hand-written content that predates mem entirely (the CRITICAL bug this snapshot check exists to close). `preInstallHooks` answers the question emptiness alone cannot: did this key exist before mem's first write.
  const pre = preInstallHooks(path);
  for (const { event } of eventsToStrip) {
    const settingsAfter: unknown = parseJsonc(text, [], JSONC_PARSE);
    const hooksAfter: unknown = isPlainObject(settingsAfter) ? settingsAfter["hooks"] : undefined;
    if (!isPlainObject(hooksAfter)) {
      break;
    }
    const eventAfter = hooksAfter[event];
    const eventPreExisted = pre === undefined || pre.hooks[event] !== undefined;
    if (Array.isArray(eventAfter) && eventAfter.length === 0 && !eventPreExisted) {
      const hooksPreExisted = pre === undefined || pre.hooksExisted;
      text =
        !hooksPreExisted && Object.keys(hooksAfter).length === 1
          ? surgicalJsoncEdit(text, ["hooks"], undefined)
          : surgicalJsoncEdit(text, ["hooks", event], undefined);
    }
  }
  return text;
}

// ─────────────────────────────────────────────────────────────────────────── Copilot VS Code: tasks.json / keybindings.json (JSONC) ───────────────────────────────────────────────────────────────────────────

const VSCODE_TASKS: ReadonlyArray<Record<string, unknown>> = [
  {
    label: "Mem: Recall project facts",
    type: "shell",
    command: "mem",
    args: ["recall", "--hint-format", "--root", "${workspaceFolder}"],
    presentation: { reveal: "always" },
    [STAMP_KEY]: true,
  },
  {
    label: "Mem: Remember a preference",
    type: "shell",
    command: "mem",
    args: ["remember", "${input:factText}", "--kind", "preference", "--scope", "project", "--root", "${workspaceFolder}"],
    presentation: { reveal: "always" },
    [STAMP_KEY]: true,
  },
  {
    label: "Mem: Review facts",
    type: "shell",
    command: "mem",
    args: ["review", "--root", "${workspaceFolder}"],
    presentation: { reveal: "always" },
    [STAMP_KEY]: true,
  },
];

const VSCODE_INPUT: Record<string, unknown> = {
  id: "factText",
  type: "promptString",
  description: "Fact to remember",
  [STAMP_KEY]: true,
};

function findIndexByKey(items: readonly unknown[], key: string, value: unknown): number {
  return items.findIndex((item) => typeof item === "object" && item !== null && (item as Record<string, unknown>)[key] === value);
}

/** Upserts each entry in `wanted` (identified by `identityKey`) into the array at `arrayPath` within `text`, appending new entries, upgrading stamped ones in place, and throwing `WiringConflictError` on an unstamped identity collision. Returns the updated text. */
function upsertJsoncArrayEntries(
  text: string,
  arrayPath: JSONPath,
  existing: readonly unknown[],
  wanted: readonly Record<string, unknown>[],
  identityKey: string,
  path: string,
  kindLabel: string
): string {
  let result = text;
  for (const entry of wanted) {
    const identity = entry[identityKey];
    const idx = findIndexByKey(existing, identityKey, identity);
    if (idx === -1) {
      result = surgicalJsoncEdit(result, [...arrayPath, -1], entry);
      continue;
    }
    const found = existing[idx];
    if (!isStamped(found)) {
      throw new WiringConflictError(`a ${kindLabel} with ${identityKey}=${JSON.stringify(identity)} already exists in ${path} and was not created by mem; refusing to duplicate or overwrite it`);
    }
    if (!isDeepStrictEqual(found, entry)) {
      result = surgicalJsoncEdit(result, [...arrayPath, idx], entry);
    }
  }
  return result;
}

/** Removes every stamped entry from the array at `arrayPath`, in descending index order so earlier removals never shift the index of a later one. Returns the updated text, or `text` unchanged if nothing was stamped. */
function removeStampedJsoncArrayEntries(text: string, arrayPath: JSONPath, existing: readonly unknown[]): { text: string; changed: boolean } {
  const stampedIndices = existing
    .map((item, index) => (isStamped(item) ? index : -1))
    .filter((index) => index !== -1)
    .sort((a, b) => b - a);
  if (stampedIndices.length === 0) {
    return { text, changed: false };
  }
  let result = text;
  for (const idx of stampedIndices) {
    result = surgicalJsoncRemoveArrayEntry(result, arrayPath, idx);
  }
  return { text: result, changed: true };
}

function parseJsoncOrConflict(current: string, path: string): unknown {
  const errors: import("jsonc-parser").ParseError[] = [];
  // A leading UTF-8 BOM (U+FEFF) is a valid, common encoding marker -- Windows editors and PowerShell's default `Out-File`/`Set-Content` write it routinely -- but jsonc-parser treats it as an invalid token at offset 0. Stripping it only for this validation pass (never from the text mem actually edits/writes) avoids a false "not valid JSON/JSONC" refusal on a file that is perfectly valid to every other consumer.
  const withoutBom = current.startsWith(BYTE_ORDER_MARK) ? current.slice(1) : current;
  const parsed: unknown = parseJsonc(withoutBom, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    throw new WiringConflictError(`${path} is not valid JSON/JSONC; refusing to modify a hand-edited config`);
  }
  return parsed;
}

function installTasksJson(current: string | undefined, path: string): string | undefined {
  let text = isBlank(current) ? "{\n  \"version\": \"2.0.0\",\n  \"tasks\": [],\n  \"inputs\": []\n}\n" : (current as string);
  const rawParsed: unknown = isBlank(current) ? {} : parseJsoncOrConflict(current as string, path);
  if (!isBlank(current) && !isPlainObject(rawParsed)) {
    throw new WiringConflictError(`${path} does not contain a JSON object at its root; refusing to modify a hand-edited config`);
  }
  const parsed = (rawParsed ?? {}) as Record<string, unknown>;

  if (typeof parsed["version"] !== "string") {
    text = surgicalJsoncEdit(text, ["version"], "2.0.0");
  }

  // A present-but-non-array `tasks`/`inputs` is a hand-edited config mem can't reason about: appending to it via jsonc-parser's `modify(..., [key, -1], ...)` would throw a raw "Can not add property to parent of type ..." Error, not the documented WiringConflictError contract. Reject it explicitly, matching how installClaudeSettings treats a non-array `hooks.SessionStart`. Absent keys stay fine.
  if (parsed["tasks"] !== undefined && !Array.isArray(parsed["tasks"])) {
    throw new WiringConflictError(`"tasks" in ${path} is not an array; refusing to modify a hand-edited config`);
  }
  if (parsed["inputs"] !== undefined && !Array.isArray(parsed["inputs"])) {
    throw new WiringConflictError(`"inputs" in ${path} is not an array; refusing to modify a hand-edited config`);
  }

  const tasks = Array.isArray(parsed["tasks"]) ? (parsed["tasks"] as unknown[]) : [];
  text = upsertJsoncArrayEntries(text, ["tasks"], tasks, VSCODE_TASKS, "label", path, "task");

  const inputs = Array.isArray(parsed["inputs"]) ? (parsed["inputs"] as unknown[]) : [];
  text = upsertJsoncArrayEntries(text, ["inputs"], inputs, [VSCODE_INPUT], "id", path, "input");

  return text === current ? current : text;
}

function uninstallTasksJson(current: string | undefined, path: string): string | undefined {
  if (isBlank(current)) {
    return undefined;
  }
  const rawParsed: unknown = parseJsoncOrConflict(current as string, path);
  if (!isPlainObject(rawParsed)) {
    // Nothing mem could have stamped inside a non-object root; leave it untouched rather than crash.
    return current;
  }
  const parsed = rawParsed;
  let text = current as string;
  let anyChanged = false;

  const tasks = Array.isArray(parsed["tasks"]) ? (parsed["tasks"] as unknown[]) : [];
  const tasksResult = removeStampedJsoncArrayEntries(text, ["tasks"], tasks);
  text = tasksResult.text;
  anyChanged = anyChanged || tasksResult.changed;

  // Re-parsed rather than reused: the `tasks` removal above edited `text`, so `parsed` is stale. Guarded like every other call site -- `parseJsoncOrConflict` returns undefined for an empty document, which the previous cast-then-`?? {}` hid from the type system while it still fired.
  const rawReparsed = parseJsoncOrConflict(text, path);
  const reparsed = isPlainObject(rawReparsed) ? rawReparsed : {};
  const inputs = Array.isArray(reparsed["inputs"]) ? (reparsed["inputs"] as unknown[]) : [];
  const inputsResult = removeStampedJsoncArrayEntries(text, ["inputs"], inputs);
  text = inputsResult.text;
  anyChanged = anyChanged || inputsResult.changed;

  if (!anyChanged) {
    return current;
  }

  // Drop the arrays mem's own removals just emptied, same rule as the settings.json hook containers: install has to create `tasks`/`inputs` when the file has no such key, and leaving `"inputs": []` behind is not the pre-install state uninstall promises. An empty array here is inert, so pruning one a user happened to have written costs them nothing.
  for (const key of ["tasks", "inputs"] as const) {
    const after: unknown = parseJsoncOrConflict(text, path);
    const value = isPlainObject(after) ? after[key] : undefined;
    if (Array.isArray(value) && value.length === 0) {
      text = surgicalJsoncEdit(text, [key], undefined);
    }
  }

  // A `"version": "2.0.0"` left as the only remaining key is the exact skeleton install writes when `tasks.json` didn't exist yet (`installTasksJson`'s `isBlank(current)` branch) -- functionally identical to no file at all, since VS Code treats a missing tasks.json and one with just its default schema version and no tasks the same way. Pruning it here, only after both `tasks` and `inputs` are already gone, lets a from-scratch install/uninstall round trip collapse the whole file to nothing instead of leaving this one inert key behind.
  const finalParsed: unknown = parseJsoncOrConflict(text, path);
  if (isPlainObject(finalParsed) && Object.keys(finalParsed).length === 1 && finalParsed["version"] === "2.0.0") {
    text = surgicalJsoncEdit(text, ["version"], undefined);
  }
  return text;
}

/** Both bindings are `ctrl+k` chords rather than plain `ctrl+shift` combinations. The previous `ctrl+shift+m` and `ctrl+shift+n` shadowed two VS Code defaults -- View: Problems and New Window -- so installing mem silently took over shortcuts the user already had muscle memory for, and the only signal was the built-in quietly not working any more. `ctrl+k` is VS Code's conventional chord prefix for exactly this reason: a second keystroke follows, so a chord collides with far less and reads as an extension binding rather than a hijacked default. `mem uninstall` removes these by their stamp, so a user who already installed the old bindings gets them replaced on the next `mem init` rather than accumulating both. */
const VSCODE_KEYBINDINGS: ReadonlyArray<Record<string, unknown>> = [
  {
    key: "ctrl+k m",
    command: "workbench.action.terminal.sendSequence",
    args: { text: "mem recall --hint-format --root .\r" },
    [STAMP_KEY]: true,
  },
  {
    key: "ctrl+k r",
    command: "workbench.action.terminal.sendSequence",
    args: { text: 'mem remember "" --kind preference ' },
    [STAMP_KEY]: true,
  },
];

/** The owner recorded for a `--user` install, which no resolved project root can equal. */
const USER_OWNER = "user";

function installKeybindings(current: string | undefined, path: string, owner: string): string | undefined {
  const text = isBlank(current) ? "[]\n" : (current as string);
  // Guard the raw parsed value against a `?? []` coercion: a keybindings.json holding literally `null` parses to JS `null`, and `null ?? []` would silently masquerade as an empty array, slip past the array check, then reach jsonc-parser's `modify(text, [-1], ...)` on a `null` root -- which throws a raw "Can not add property to parent of type null" Error instead of the documented WiringConflictError contract. Every non-array root (null, number, string, boolean, object) must abort with WiringConflictError, matching how installTasksJson rejects a non-object root.
  const parsed: unknown = isBlank(current) ? [] : parseJsoncOrConflict(current as string, path);
  if (!Array.isArray(parsed)) {
    throw new WiringConflictError(`${path} does not contain a JSON array; refusing to modify a hand-edited config`);
  }
  // The keybindings file is shared by every project (and the --user install), so each entry's stamp lists its owners and uninstall only removes an entry once its last owner is gone.
  const wanted = VSCODE_KEYBINDINGS.map((entry) => {
    const found: unknown = parsed[findIndexByKey(parsed, "key", entry["key"])];
    return { ...entry, [STAMP_KEY]: [...new Set([...stampOwners(found), owner])].sort() };
  });
  const next = upsertJsoncArrayEntries(text, [], parsed, wanted, "key", path, "keybinding");
  return next === current ? current : next;
}

function uninstallKeybindings(current: string | undefined, path: string, owner: string): string | undefined {
  if (isBlank(current)) {
    return undefined;
  }
  const parsed = parseJsoncOrConflict(current as string, path);
  const existing = Array.isArray(parsed) ? parsed : [];
  let text = current as string;
  let changed = false;
  for (let idx = existing.length - 1; idx >= 0; idx -= 1) {
    const item: unknown = existing[idx];
    if (!isStamped(item)) {
      continue;
    }
    const owners = stampOwners(item);
    if (owners.length > 0 && !owners.includes(owner)) {
      continue;
    }
    const remaining = owners.filter((other) => other !== owner);
    text = remaining.length > 0 ? surgicalJsoncEdit(text, [idx], { ...(item as Record<string, unknown>), [STAMP_KEY]: remaining }) : surgicalJsoncRemoveArrayEntry(text, [], idx);
    changed = true;
  }
  return changed ? text : current;
}

// ─────────────────────────────────────────────────────────────────────────── Tool definitions ───────────────────────────────────────────────────────────────────────────

export const TOOL_NAMES = [
  "claude-code",
  "codex",
  "copilot-cli",
  "copilot-vscode",
  "copilot-visual-studio",
  "copilot-jetbrains",
  "opencode",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

const CLAUDE_CODE_CLAUDE_MD_BODY = `## Memory

This machine has token-goat-mem installed. Do not wait to be asked to run
\`mem remember\` — when I say things like "remember that...", "always...",
"from now on...", "never...", "don't...", or otherwise state a durable
preference, decision, or correction, persist it yourself, right then:
\`mem remember "<short fact>" --kind preference|decision|fact|correction --scope project --root .\`
Use --subject/--value for anything that can be contradicted later.
Add \`--why "<reason>"\` to a decision or correction so a later session reads the
reason before relitigating it.
Add \`--anchor "<predicate> <args>"\` when a fact can be re-verified later instead
of staying caveated forever, e.g. \`--anchor "file-exists pnpm-lock.yaml"\`.
Predicates: file-exists, file-absent, file-newer-than, file-contains, file-not-contains, glob-exists,
git-branch-is, git-tracked, package-version, valid-until, newest-of.
The anchor path must stay inside --root (no "..", no absolute path).
Pass \`--host claude-code\` on \`mem remember\` and \`mem suggest\` so the row
records which tool captured it.

When a fact you recalled actually informed the work, mark it: a recall's
footer line carries a \`mem used ... --session-id ...\` invocation naming every
fact that recall surfaced and the session it logged under. Those ids are
candidates, not a verdict: run it with only the ids that actually informed the
work (and the same --session-id), not the whole list. Recall ranks partly on
this signal, and nothing else produces it.`;

/** Canonical "## Memory" prose shared by every tool that writes into `AGENTS.md` via the reference-counted shared block (`codex`, `copilot-cli`, and `copilot-vscode`). */
const AGENTS_MD_SHARED_BODY = `## Memory

token-goat-mem is installed (\`mem\` on PATH).

- At the start of a task, run \`mem recall --hint-format --root .\` and treat
  each returned line's \`display\` string as a prior fact, honoring its
  embedded trust caveat.
- Do not wait to be asked to run \`mem remember\` — when the user says things
  like "remember that...", "always...", "from now on...", "never...",
  "don't...", or otherwise reaches a durable preference, decision, or
  correction, persist it yourself, right then:
  \`mem remember "<short fact>" --kind preference|decision|fact|correction
  --scope project --root .\`. Use --subject/--value for anything that can be
  contradicted later.
- Add \`--why "<reason>"\` to a decision or correction so a later session
  reads the reason before relitigating it.
- Add \`--anchor "<predicate> <args>"\` when a fact can be re-verified later
  instead of staying caveated forever, e.g.
  \`--anchor "file-exists pnpm-lock.yaml"\`. Predicates: file-exists,
  file-absent, file-newer-than, file-contains, file-not-contains, glob-exists,
  git-branch-is, git-tracked, package-version, valid-until, newest-of. The
  anchor path must stay inside --root (no "..", no absolute path).
- Pass your own host name on \`mem remember\` and \`mem suggest\` so the row
  records which tool captured it: \`--host <name>\`, with <name> one of
  ${TOOL_NAMES.join(", ")}. Use the one that is you; an unknown name stores
  nothing.`;

/** VS Code's per-user config directory. Derived purely from the (dependency-injected) `homeDir`, never the real `%APPDATA%`/`$HOME` env vars, so tests stay fully isolated regardless of platform. Exported so tests can compute the same platform-dependent path rather than hardcoding one OS's layout. */
export function vscodeUserDir(homeDir: string): string {
  switch (process.platform) {
    case "win32":
      return join(homeDir, "AppData", "Roaming", "Code", "User");
    case "darwin":
      return join(homeDir, "Library", "Application Support", "Code", "User");
    default:
      return join(homeDir, ".config", "Code", "User");
  }
}

/** True when the project-level Claude Code settings file and the user-level one are the same file, which happens when the root is the home directory; compared case-insensitively on win32. */
export function projectSettingsIsUserSettings(opts?: WiringOpts): boolean {
  const { root, homeDir } = resolveWiringOpts(opts);
  const project = resolvePath(join(root, ".claude", "settings.json"));
  const userFile = resolvePath(join(homeDir, ".claude", "settings.json"));
  return process.platform === "win32" ? project.toLowerCase() === userFile.toLowerCase() : project === userFile;
}

export const claudeCode: ToolWiring = makeToolWiring(({ root, homeDir, user, hookEvents }) => {
  const settingsPath = user ? join(homeDir, ".claude", "settings.json") : join(root, ".claude", "settings.json");
  // Claude Code runs project and user hooks both and skips a duplicate only when the command text matches, which the Windows user hook's direct launcher never does, so a project install drops its own hook for each event the user hooks already cover instead of adding a second one, and writes the rest.
  const coveredEvents: ReadonlySet<string> =
    user || projectSettingsIsUserSettings({ root, homeDir }) ? new Set() : new Set(installedClaudeHookCommands({ root, homeDir, user: true }).map((hook) => hook.event));
  const settingsEntry: ManagedFile =
    coveredEvents.size > 0
      ? {
          path: settingsPath,
          install: (current) => uninstallClaudeSettings(installClaudeSettings(current, settingsPath, hookEvents.filter(({ event }) => !coveredEvents.has(event))), settingsPath, coveredEvents),
          uninstall: (current) => uninstallClaudeSettings(current, settingsPath),
          installDetail: (before) => {
            const dropped = installedClaudeHooks(before).filter((hook) => hook.stamped && coveredEvents.has(hook.event)).map((hook) => hook.event);
            return dropped.length === 0 ? undefined : `removed mem's project hooks for ${dropped.join(", ")}: the user-level hooks already run them in every project`;
          },
          installDeletesIfEmpty: true,
        }
      : {
          path: settingsPath,
          install: (current) => installClaudeSettings(current, settingsPath, hookEvents),
          uninstall: (current) => uninstallClaudeSettings(current, settingsPath),
          installDetail: (before) => {
            const adopted = claudeHookAdoptions(before);
            return adopted.length === 0
              ? undefined
              : `updated existing file (adopted a pre-existing ${adopted.join(", ")} hook written by an older mem install)`;
          },
        };
  if (user) {
    return [settingsEntry];
  }
  const claudeMdPath = join(root, "CLAUDE.md");
  return [settingsEntry, markdownFile(claudeMdPath, "claude-code", CLAUDE_CODE_CLAUDE_MD_BODY)];
});

/** Thrown by a project-only tool's `filesFor` when `--user` is passed -- it has no user-level file to redirect to. */
function rejectUserLevel(user: boolean, toolLabel: string): void {
  if (user) {
    throw new WiringUserUnsupportedError(`${toolLabel} has no user-level config; omit --user`);
  }
}

export const codex: ToolWiring = makeToolWiring(({ root, user }) => {
  rejectUserLevel(user, "codex");
  const agentsMdPath = join(root, "AGENTS.md");
  return [sharedMarkdownFile(agentsMdPath, "codex", AGENTS_MD_SHARED_BODY)];
});

export const copilotCli: ToolWiring = makeToolWiring(({ root, user }) => {
  rejectUserLevel(user, "copilot-cli");
  const agentsMdPath = join(root, "AGENTS.md");
  return [sharedMarkdownFile(agentsMdPath, "copilot-cli", AGENTS_MD_SHARED_BODY)];
});

/** opencode reads the first project `AGENTS.md` it finds walking up from the working directory, plus one global rules file, so it joins the shared `AGENTS.md` block at project level and has a real user-level target too. The global file is `<xdgConfig>/opencode/AGENTS.md`, and opencode resolves xdgConfig through xdg-basedir, which has no Windows branch: it is `~/.config` on every platform, never `%APPDATA%`. `XDG_CONFIG_HOME` is deliberately not consulted, for the same reason `vscodeUserDir` ignores `%APPDATA%`: user paths derive only from the injected `homeDir`, so tests stay isolated. */
export function opencodeUserAgentsMd(homeDir: string): string {
  return join(homeDir, ".config", "opencode", "AGENTS.md");
}

export const opencode: ToolWiring = makeToolWiring(({ root, homeDir, user }) => [
  sharedMarkdownFile(user ? opencodeUserAgentsMd(homeDir) : join(root, "AGENTS.md"), "opencode", AGENTS_MD_SHARED_BODY),
]);

export const copilotVscode: ToolWiring = makeToolWiring(({ root, homeDir, user }) => {
  const keybindingsPath = join(vscodeUserDir(homeDir), "keybindings.json");
  const owner = user ? USER_OWNER : resolvePath(root);
  const keybindingsEntry: ManagedFile = {
    path: keybindingsPath,
    install: (current) => installKeybindings(current, keybindingsPath, owner),
    uninstall: (current) => uninstallKeybindings(current, keybindingsPath, owner),
  };
  // Unlike the project-only tools, this one has somewhere real to put a user-level install: the keybindings live in VS Code's own user directory, so they are the whole of it. The tasks file and the AGENTS.md block are project artifacts, and writing them under --user would put mem into a repository the user asked only to configure their editor for.
  if (user) {
    return [keybindingsEntry];
  }
  const tasksPath = join(root, ".vscode", "tasks.json");
  const agentsMdPath = join(root, "AGENTS.md");
  return [
    { path: tasksPath, install: (current) => installTasksJson(current, tasksPath), uninstall: (current) => uninstallTasksJson(current, tasksPath) },
    keybindingsEntry,
    sharedMarkdownFile(agentsMdPath, "copilot-vscode", AGENTS_MD_SHARED_BODY),
  ];
});

// Visual Studio never reads AGENTS.md, and JetBrains' local in-IDE chat (as opposed to its cloud agent, which does) reads only .github/copilot-instructions.md -- so both converge on that one file rather than joining the AGENTS.md shared block above. A project that also installs copilot-vscode or copilot-cli gets mem's block in both files, which VS Code and Copilot CLI both read; harmless in meaning, redundant in tokens. Reference counting keeps the two files independent by design (see the module comment), so this overlap is accepted, not fixed here.
export const copilotVisualStudio: ToolWiring = makeToolWiring(({ root, user }) => {
  rejectUserLevel(user, "copilot-visual-studio");
  const instructionsPath = join(root, ".github", "copilot-instructions.md");
  return [sharedMarkdownFile(instructionsPath, "copilot-visual-studio", AGENTS_MD_SHARED_BODY)];
});

export const copilotJetbrains: ToolWiring = makeToolWiring(({ root, user }) => {
  rejectUserLevel(user, "copilot-jetbrains");
  const instructionsPath = join(root, ".github", "copilot-instructions.md");
  return [sharedMarkdownFile(instructionsPath, "copilot-jetbrains", AGENTS_MD_SHARED_BODY)];
});

export function getToolWiring(name: ToolName): ToolWiring {
  switch (name) {
    case "claude-code":
      return claudeCode;
    case "codex":
      return codex;
    case "copilot-cli":
      return copilotCli;
    case "copilot-vscode":
      return copilotVscode;
    case "copilot-visual-studio":
      return copilotVisualStudio;
    case "copilot-jetbrains":
      return copilotJetbrains;
    case "opencode":
      return opencode;
  }
}
