/** SQLite connection and schema for the `facts` table (design plan Section 3), plus two small infra tables every write path shares: `audit_log` (design principle 5 -- "An audit log records what was captured and why. No black box.") and `meta` (the write epoch other modules and the token-goat seam use for cache invalidation, Section 4/6: "every write bumps it"). Kept intentionally narrow: this module only opens the database, ensures its schema exists, and resolves where the database file lives. It does not implement recall, contradiction persistence, GC, or embeddings storage (sqlite-vec) -- those belong to a dedicated storage module and can extend this schema (e.g. a companion vec0 virtual table for embeddings) without conflicting with what is defined here. mem is a short-lived CLI process (Section 3): every `openDb` call opens a fresh connection: no daemon, no long-lived pool, no cross-call caching. */

import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { hasPendingMigrations, runMigrations } from "./migrations.js";
import { existsSync, linkSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { snapshotOnOpen } from "./backup.js";
import { ELIGIBILITY_HELD_EVENT } from "./eligibility.js";
import { MEM_DB_MODE, MEM_HOME_MODE, restrictPermissions } from "./fileUtils.js";
import { processIsAlive } from "./processAlive.js";

const DB_FILE_NAME = "mem.db";
// better-sqlite3 waits 5 s for a held write lock by default, which a writer queued behind a stalled sibling process outlives on a loaded machine (a node start alone takes 5-11 s), so the wait is stated here and is long enough to span that.
const BUSY_TIMEOUT_MS = 30_000;

/** Resolves mem's home directory. `TOKEN_GOAT_MEM_HOME` overrides the default `~/.mem` -- used by tests to isolate the real user home (see tests/setup/isolate-home.ts) and by anyone who wants a non-default location. */
export function resolveMemHome(): string {
  const override = process.env["TOKEN_GOAT_MEM_HOME"];
  if (typeof override === "string" && override.trim().length > 0) {
    return override;
  }
  return join(homedir(), ".mem");
}

/** Resolves the sqlite file path inside a mem home directory (default: `resolveMemHome()`). */
export function resolveDbPath(home: string = resolveMemHome()): string {
  return join(home, DB_FILE_NAME);
}

/** Overrides where snapshots of the store are written (see `resolveBackupDir`). */
export const BACKUP_DIR_ENV = "TOKEN_GOAT_MEM_BACKUP_DIR";

/** Resolves where snapshots of the store live: `TOKEN_GOAT_MEM_BACKUP_DIR` if set, otherwise a sibling of the mem home named after it (`~/.mem-backups` for the default `~/.mem`). A sibling rather than a subdirectory so the backups outlive the thing they back up: deleting `~/.mem` -- or `~/.claude`, which never held the store -- leaves every snapshot where it was. */
export function resolveBackupDir(home: string = resolveMemHome()): string {
  const override = process.env[BACKUP_DIR_ENV];
  if (typeof override === "string" && override.trim().length > 0) {
    return override;
  }
  return join(dirname(home), `${basename(home)}-backups`);
}

/** Two rules bind any edit to the CREATE TABLE below, both because `CREATE TABLE IF NOT EXISTS` does nothing at all to a table that already exists: 1. A new column added here reaches new databases only. Every database already on disk needs a matching migration step in `migrations.ts`'s `MIGRATIONS`, or it opens without the column and the first query naming it fails with `no such column`. 2. Widening one of the `CHECK (... IN (...))` enums cannot be done here at all. A CHECK is frozen into the table at creation and `ALTER TABLE` cannot amend one, so every existing database keeps rejecting the new value with `CHECK constraint failed` while a freshly created database accepts it -- a break invisible to a test suite that starts from an empty file. Widening an enum requires the twelve-step table rebuild (new table, copy, drop, rename), not an ALTER. Both rules are enforced by tests/unit/schema-migration.test.ts, which fails loudly rather than relying on this comment being read. */
const FACTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS facts (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('preference','decision','fact','correction')),
  subject TEXT,
  value TEXT,
  scope TEXT NOT NULL CHECK (scope IN ('global','project','path')) DEFAULT 'global',
  scope_root TEXT,
  scope_repo TEXT,
  capture_root TEXT,
  source_type TEXT NOT NULL CHECK (source_type IN ('user','derived')),
  source_ref TEXT,
  captured_at TEXT NOT NULL,
  anchor TEXT,
  -- NOTE: 'contested' here (a persisted status from deterministic subject+value fact-vs-fact
  -- contradiction detection, P4) is a different mechanism from the 'contradicted' freshness
  -- verdict (computed per query by re-evaluating a fact's anchor, P3 -- never stored in this
  -- column). See the FactStatus/FreshnessVerdict docs in src/types.ts.
  status TEXT NOT NULL CHECK (status IN ('active','pending','superseded','contested','pinned')) DEFAULT 'active',
  confidence REAL NOT NULL DEFAULT 1.0,
  embedding BLOB,
  held_by TEXT,
  codified_by TEXT,
  captured_host TEXT,
  captured_model TEXT,
  captured_project TEXT
);
CREATE INDEX IF NOT EXISTS idx_facts_status ON facts(status);
CREATE INDEX IF NOT EXISTS idx_facts_scope ON facts(scope);
`;

const AUDIT_LOG_SCHEMA = `
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  fact_id TEXT,
  detail TEXT NOT NULL,
  prior_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_log_fact_id ON audit_log(fact_id);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export interface OpenDbOptions {
  /** Whether opening an existing store may take its automatic snapshot (src/backup.ts's `snapshotOnOpen`). Default true. src/restore.ts turns it off: a restore takes its own pre-restore snapshot, migrates a staging copy that is nobody's store, and must not prune the auto snapshot it may be restoring from. */
  autoSnapshot?: boolean;
  /** How long this connection waits on another writer's lock before failing with `SQLITE_BUSY`, in milliseconds. Default {@link BUSY_TIMEOUT_MS}. Only a best-effort write that must never stall its caller (the hook seam's bookkeeping after a time-out) lowers it. */
  busyTimeoutMs?: number;
}

/** Creates the store at `dbPath` already in WAL mode, or leaves whichever store a concurrent creator published first. Converting a fresh file in place (`PRAGMA journal_mode = WAL` on the shared path) fails at once with "database is locked" when another connection holds the write lock at that moment, because SQLite upgrades that statement's read transaction to a write one without consulting the busy handler, so no busy timeout can absorb the first-open race between concurrent `mem` processes. The conversion therefore happens on a private seed file, and `linkSync` publishes it at `dbPath` only if nothing is there yet (an existing target is `EEXIST`, so exactly one creator wins and the shared path never exists in rollback-journal mode). Every later `journal_mode = WAL` is then a no-op on a store that is already WAL. A filesystem that cannot hard-link falls through to the in-place conversion, which is the behaviour before this existed. */
function publishFreshStore(dbPath: string): void {
  const seedPath = `${dbPath}.seed-${process.pid}-${randomUUID()}`;
  try {
    const seed = new Database(seedPath);
    try {
      restrictPermissions(seedPath, MEM_DB_MODE);
      seed.pragma("journal_mode = WAL");
    } finally {
      seed.close();
    }
    linkSync(seedPath, dbPath);
  } catch {
    // EEXIST means a concurrent creator won; any other failure leaves the caller to create the store in place.
  } finally {
    removeSeedFiles(seedPath);
  }
}

const SEED_SUFFIXES = ["", "-wal", "-shm"];

/** Removes a seed file and its sidecars. Never throws: this runs in a `finally`, and a seed that cannot be removed now (held open by a scanner on Windows, a read-only directory) must not fail an open that otherwise succeeded; the next open's sweep removes it. */
function removeSeedFiles(seedPath: string): void {
  for (const suffix of SEED_SUFFIXES) {
    try {
      rmSync(`${seedPath}${suffix}`, { force: true });
    } catch {
      // Left for the next open's sweep.
    }
  }
}

/** Removes the `<db>.seed-<pid>-<uuid>` files a creator that crashed between making its seed and cleaning it up left behind. Liveness decides, never age: a seed is removed only when its recorded pid is held by no process, so one a live concurrent opener is still writing (including a worker thread of this very process, which shares the pid) is never touched. A pid reused by an unrelated process keeps its dead owner's seed until that process ends, which only delays the removal. A name that does not parse is left alone. Never throws. */
function removeAbandonedSeeds(dbPath: string): void {
  const home = dirname(dbPath);
  const prefix = `${basename(dbPath)}.seed-`;
  let names: string[];
  try {
    names = readdirSync(home);
  } catch {
    return;
  }
  for (const name of names) {
    const match = name.startsWith(prefix) ? /^([0-9]+)-[0-9a-f-]{36}(?:-wal|-shm)?$/.exec(name.slice(prefix.length)) : null;
    const pid = match?.[1] === undefined ? Number.NaN : Number(match[1]);
    if (Number.isSafeInteger(pid) && pid > 0 && !processIsAlive(pid)) {
      removeSeedFiles(join(home, name));
    }
  }
}

/** Test-only: true when TOKEN_GOAT_MEM_TEST_UNSAFE_NO_FSYNC is exactly `1` and TOKEN_GOAT_MEM_HOME is also set explicitly (a default home never qualifies); `openDb` then runs `synchronous = OFF`, so a commit skips its fsync and is lost on a power cut or OS crash. */
export function unsafeNoFsyncEnabled(): boolean {
  return process.env["TOKEN_GOAT_MEM_TEST_UNSAFE_NO_FSYNC"] === "1" && (process.env["TOKEN_GOAT_MEM_HOME"] ?? "") !== "";
}

/** Opens (creating if absent) the mem sqlite database at `dbPath` (default: the resolved home's `mem.db`), enables WAL mode (Section 3: durability for a short-lived single-writer CLI process), and ensures the schema (`facts`, `audit_log`, `meta`) exists. Callers are responsible for calling `.close()` when done. */
export function openDb(dbPath: string = resolveDbPath(), options: OpenDbOptions = {}): Database.Database {
  const home = dirname(dbPath);
  // Read before `new Database` creates the file: a store this call creates has nothing to snapshot.
  const existed = existsSync(dbPath);
  // `mode` applies only when mkdir actually creates the directory, so an existing home -- including one created 0755 by an earlier version of mem -- is tightened explicitly on the next line.
  mkdirSync(home, { recursive: true, mode: MEM_HOME_MODE });
  restrictPermissions(home, MEM_HOME_MODE);
  removeAbandonedSeeds(dbPath);
  if (!existed) {
    publishFreshStore(dbPath);
  }
  const db = new Database(dbPath, { timeout: options.busyTimeoutMs ?? BUSY_TIMEOUT_MS });
  // Everything past construction is closed on failure. `new Database` connects lazily, so the first statement is what surfaces a damaged file (`SQLITE_NOTADB` on a truncated or non-sqlite path) -- and an escaping error would otherwise leave this handle open with no reference to close it by, which on Windows holds an exclusive lock on the file. That turns a recoverable "your store is corrupt" into an unrecoverable one: the user cannot delete or replace their own database without killing the process, and `mem doctor` -- whose whole job is diagnosing this -- opens through the same path and hangs on the same lock.
  try {
    // Order matters: SQLite creates the `-wal` and `-shm` sidecars with the database file's own permissions, so the database has to already be 0600 when the WAL pragma runs or the sidecars -- which hold the same fact rows -- are born world-readable.
    restrictPermissions(dbPath, MEM_DB_MODE);
    db.pragma("journal_mode = WAL");
    if (unsafeNoFsyncEnabled()) {
      db.pragma("synchronous = OFF");
    }
    // Belt-and-braces: sidecar creation is SQLite-internal, and a confidentiality guarantee should not rest on an implementation detail of a dependency. Absent sidecars are a no-op here.
    restrictPermissions(`${dbPath}-wal`, MEM_DB_MODE);
    restrictPermissions(`${dbPath}-shm`, MEM_DB_MODE);
    const ensureTables = (): void => {
      db.exec(FACTS_SCHEMA);
      db.exec(AUDIT_LOG_SCHEMA);
    };
    const seedEpoch = (): void => {
      db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('epoch', '0')").run();
    };
    const ensureCoreSchema = (): void => {
      ensureTables();
      seedEpoch();
    };
    if (existed) {
      // An existing store's `CREATE ... IF NOT EXISTS` statements are no-ops that take no write lock, so they stay autocommit: an up-front write lock here would queue the read-only hook opens behind any writer. The epoch row is read first and inserted only when missing, because an `INSERT OR IGNORE` takes the write lock even when the row exists. The insert stays `OR IGNORE` so two openers that both find it missing both succeed.
      ensureTables();
      if (db.prepare("SELECT 1 FROM meta WHERE key = 'epoch'").get() === undefined) {
        seedEpoch();
      }
    } else {
      // A store this call created commits its whole schema once instead of once per statement, and `.immediate()` takes the write lock up front so a concurrent creator is waited on by the busy handler rather than failing the read-to-write upgrade.
      db.transaction(ensureCoreSchema).immediate();
    }
    // Before migrations, so a store about to be migrated is copied as it was (src/backup.ts). Never throws: a snapshot that cannot be written must not cost the caller its database.
    if (existed && options.autoSnapshot !== false) {
      snapshotOnOpen(db, { dir: resolveBackupDir(home), pendingMigrations: hasPendingMigrations(db) });
    }
    // db.ts owns the whole-database `PRAGMA user_version` counter: every table any module adds -- `sources`/`recall_log`/`fact_terms`/`anchor_cache` included -- ends up versioned from the one place every connection passes through, rather than only being migrated by whichever module's own schema-ensure function happens to run next.
    runMigrations(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** Opens an existing store for inspection and nothing else: no directory creation, no permission changes, no schema DDL, no migrations, no snapshot. `mem doctor` is the caller -- a health check that creates, migrates, or snapshots the store it is asked to examine is not read-only, and one that goes through `openDb` cannot report a store `openDb` itself refuses (corrupt, or one a migration would fail on). Throws if the file is absent or unreadable; the caller owns `.close()`. Spike (better-sqlite3 as installed here, Windows 11, Node 24): a `readonly` open of a WAL store works with no `-shm` present, both after a clean close (no sidecars) and with a leftover `-wal` whose `-shm` is gone, and alongside a live writer. It does create the `-shm`/`-wal` sidecars (not the database file) the first time it reads, so a directory that is not writable can still fail with `SQLITE_CANTOPEN` on platforms where that creation is refused -- not verified on Linux. That case falls back to an ordinary connection with `query_only` on: the same read path, still no DDL, migration, or snapshot, and SQLite itself rejects any write the connection is asked to make. */
export function openDbReadOnly(dbPath: string = resolveDbPath()): Database.Database {
  let db: Database.Database;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
  } catch (error) {
    if (!existsSync(dbPath) || (error as { code?: string }).code !== "SQLITE_CANTOPEN") {
      throw error;
    }
    db = new Database(dbPath, { fileMustExist: true });
    db.pragma("query_only = ON");
  }
  // Same close-on-failure guarantee as `openDb`: the connection is lazy, so this first statement is what surfaces a non-sqlite file (`SQLITE_NOTADB`), and a handle leaked past it would hold the file locked on Windows -- the user could not replace the store doctor just called unreadable.
  try {
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    // A per-connection setting, not a write: it makes the foreign-key state doctor reports the one every other command runs under.
    db.pragma("foreign_keys = ON");
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** The two audit-detail phrasings that name the fact a supersession went *to*. They are constants, and the parser below sits beside them, because the audit log is the only record of that edge -- there is no `superseded_by` column, deliberately: an edge stored as a column has to be invalidated whenever either fact changes, a cost mem avoids by recomputing contradictions at recall. That makes these strings load-bearing rather than cosmetic, so a reworded producer and a stale reader must not be able to drift apart in separate modules. Not every supersession names a winner: `forget`, `review_reject`, and consolidate's stale pass retire a fact without one. Those legitimately yield `null` below. */
export const SUPERSEDED_BY_FACT_PREFIX = "Superseded by fact ";
export const SUPERSEDED_AS_DUPLICATE_PREFIX = "superseded as a duplicate of ";
/** The four reasons `mem forget --reason` accepts; the producer in cli.ts and the reader below share this vocabulary, so they cannot drift. */
export const FORGET_REASONS = ["wrong", "outdated", "duplicate", "unwanted"] as const;
export type ForgetReason = (typeof FORGET_REASONS)[number];
/** The suffix that carries a forget reason at the end of its audit detail; a reworded marker here would silently orphan every recorded reason. */
export const FORGET_REASON_MARKER = "; reason=";
/** Written after a creation audit row's detail when the capture stored a stamped transcript ref together with its source excerpt, followed by that exact ref and a closing bracket; a reworded marker here would silently orphan every stored stamp. */
export const STAMPED_REF_DETAIL_MARKER = " [stamped_ref=";

const SUPERSEDING_ID_PATTERN = new RegExp(
  `(?:${SUPERSEDED_BY_FACT_PREFIX}|${SUPERSEDED_AS_DUPLICATE_PREFIX})([0-9a-fA-F-]{1,128})`
);

/** The id of the fact that superseded `factId`, or `null` if nothing did or the reason names no winner. Reads the most recent audit row for the fact, not the first: a fact can be superseded, restored, and superseded again by a different winner, and the current edge is the last one written. Order is `rowid` (insertion order), never `created_at`: a stepped clock can leave `created_at` out of order, and rows written inside one transaction can share it exactly. Returns an id, never a fact: the winner may itself have been superseded, or pruned by `mem gc`, and the caller is the one positioned to decide how to present either case. */
export function findSupersedingFactId(db: Database.Database, factId: string): string | null {
  // The last audit row for a fact need not be the supersession row -- e.g. `mem used` appends a row after supersession -- so this filters to rows that actually name a superseding fact rather than assuming the last row is that one.
  const row = db
    .prepare<[string, string, string], { detail: string }>(
      `SELECT detail FROM audit_log
       WHERE fact_id = ? AND (detail LIKE ? OR detail LIKE ?)
       ORDER BY rowid DESC LIMIT 1`
    )
    .get(factId, `${SUPERSEDED_BY_FACT_PREFIX}%`, `${SUPERSEDED_AS_DUPLICATE_PREFIX}%`);
  return row === undefined ? null : (SUPERSEDING_ID_PATTERN.exec(row.detail)?.[1] ?? null);
}

/** Whether `value` is one of the `FORGET_REASONS`, for validating `--reason` at the CLI boundary. */
export function isForgetReason(value: string): value is ForgetReason {
  return (FORGET_REASONS as readonly string[]).includes(value);
}

/** The reason recorded in a forget audit `detail`, or `null` when none was given or the suffix names no known reason. */
export function parseForgetReason(detail: string): ForgetReason | null {
  const index = detail.lastIndexOf(FORGET_REASON_MARKER);
  if (index === -1) {
    return null;
  }
  const value = detail.slice(index + FORGET_REASON_MARKER.length);
  return isForgetReason(value) ? value : null;
}

/** The reason on the most recent `forget` audit row for `factId`, or `null`; the latest row, so a fact forgotten, restored and forgotten again reports its current retirement. */
export function findForgetReason(db: Database.Database, factId: string): ForgetReason | null {
  const row = listAuditLogForFact(db, factId)
    .filter((entry) => entry.event === "forget")
    .at(-1);
  return row === undefined ? null : parseForgetReason(row.detail);
}

export interface AuditLogEntry {
  readonly event: string;
  readonly factId: string | null;
  readonly detail: string;
  /** Reversal payload for an `edit` row: a JSON object of the fields that edit touched, each mapped to the value it held immediately before. Absent for every other event, and absent (not an empty object) rather than present-and-empty is deliberate -- `mem edit --undo` treats a missing value the same as "not an edit with recoverable history", so a row from before this column existed refuses cleanly instead of restoring nothing and reporting success. */
  readonly priorJson?: string;
}

/** One audit row as read back, with the timestamp the writer stamped it with. */
export interface AuditLogRow extends AuditLogEntry {
  readonly createdAt: string;
}

/** Which audit rows a read wants. Every field narrows; an empty filter is the whole log. */
export interface AuditLogFilter {
  readonly factId?: string;
  /** An event name, matched exactly or as a family: `capture` matches `capture` and every `capture_*` event, but not `captured`. Event names are `_`-segmented, so the family is the unit a reader actually asks about ("what did capture do?"). */
  readonly event?: string;
  /** Inclusive ISO-8601 lower bound on `created_at`. */
  readonly since?: string;
}

export interface AuditLogReadOptions {
  readonly limit?: number;
  readonly newestFirst?: boolean;
}

interface AuditLogDbRow {
  event: string;
  fact_id: string | null;
  detail: string;
  created_at: string;
  prior_json: string | null;
}

/** The one WHERE clause both the list and the count build from, so they can never disagree on a total. */
function auditLogWhere(filter: AuditLogFilter): { sql: string; params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.factId !== undefined) {
    clauses.push("fact_id = ?");
    params.push(filter.factId);
  }
  if (filter.event !== undefined) {
    clauses.push("(event = ? OR substr(event, 1, length(?) + 1) = ? || '_')");
    params.push(filter.event, filter.event, filter.event);
  }
  if (filter.since !== undefined) {
    clauses.push("created_at >= ?");
    params.push(filter.since);
  }
  return { sql: clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`, params };
}

/** Audit rows matching `filter`, oldest first unless `newestFirst`. The audit log has recorded each capture, edit, pin, and status change since the first release, and until `mem show` read it back nothing could: the trail a memory tool keeps so its own output can be trusted was write-only. That is most acute for `mem edit`, which overwrites text in place -- the prior wording lives nowhere else once the row is updated. Order is `rowid` (insertion order), never `created_at`: a stepped clock can leave `created_at` out of order, and rows written inside one transaction can share it exactly. */
export function listAuditLog(db: Database.Database, filter: AuditLogFilter = {}, options: AuditLogReadOptions = {}): AuditLogRow[] {
  const where = auditLogWhere(filter);
  const direction = options.newestFirst === true ? "DESC" : "ASC";
  const limit = options.limit !== undefined ? " LIMIT ?" : "";
  const params: (string | number)[] = options.limit !== undefined ? [...where.params, options.limit] : where.params;
  return db
    .prepare<(string | number)[], AuditLogDbRow>(
      `SELECT event, fact_id, detail, prior_json, created_at FROM audit_log${where.sql} ORDER BY rowid ${direction}${limit}`
    )
    .all(...params)
    .map((row) => ({
      event: row.event,
      factId: row.fact_id,
      detail: row.detail,
      createdAt: row.created_at,
      ...(row.prior_json !== null ? { priorJson: row.prior_json } : {}),
    }));
}

/** How many audit rows match `filter` -- the `total` a truncated `listAuditLog` read reports against. */
export function countAuditLog(db: Database.Database, filter: AuditLogFilter = {}): number {
  const where = auditLogWhere(filter);
  return db.prepare<string[], { n: number }>(`SELECT COUNT(*) AS n FROM audit_log${where.sql}`).get(...where.params)?.n ?? 0;
}

/** Every audit row for one fact, oldest first -- the `history` block `mem show` prints. */
export function listAuditLogForFact(db: Database.Database, factId: string): AuditLogRow[] {
  return listAuditLog(db, { factId });
}

const HOLD_ROW_EVENTS: ReadonlySet<string> = new Set(["capture_held_injection", ELIGIBILITY_HELD_EVENT]);

/** A fact's most recent audit row that changed it, skipping `used` marks, refused-secret rows and hold rows (they record the gate's verdict on an action, not the action) -- what an `--undo` checks to name the action it would reverse. */
export function lastStateChangingAuditRow(db: Database.Database, factId: string): AuditLogRow | undefined {
  return listAuditLogForFact(db, factId)
    .filter((row) => row.event !== "used" && !row.event.endsWith("_blocked_secret"))
    .filter((row) => !HOLD_ROW_EVENTS.has(row.event))
    .at(-1);
}

/** The distinct fact ids the audit log names that start with `prefix`. `gc` hard-deletes superseded facts after 90 days but keeps their audit rows for 180, so for that window the log is the only place a fact id still resolves -- and "what happened to the fact I forgot?" is exactly the question asked about a fact that no longer exists. */
export function listAuditLogFactIdsByPrefix(db: Database.Database, prefix: string): string[] {
  return db
    .prepare<[string, string], { fact_id: string }>(
      "SELECT DISTINCT fact_id FROM audit_log WHERE fact_id IS NOT NULL AND substr(fact_id, 1, length(?)) = ? ORDER BY fact_id"
    )
    .all(prefix, prefix)
    .map((row) => row.fact_id);
}

/** Appends one row to the audit log (design principle 5). Any write path (capture, forget, edit, pin, review resolution) can call this. `created_at` is the wall clock at insert, so an age cutoff (`mem gc`) always reaches the row even after a forward clock jump; every walk orders by `rowid` instead, so a clock stepped back never reorders the trail. */
export function insertAuditLog(db: Database.Database, entry: AuditLogEntry): void {
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO audit_log (id, event, fact_id, detail, prior_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(randomUUID(), entry.event, entry.factId, entry.detail, entry.priorJson ?? null, nowIso);
}

// Note: the write epoch's read/write primitives live in src/epoch.ts, and the policy of when it moves in src/storage.ts (its private `bumpEpoch`) -- storage.ts is the canonical entry point for every fact-table write (insert/update/setStatus/delete) and bumps the epoch atomically alongside each one. The `meta` table (seeded above) is still created here so a caller that opens via bare `openDb()` (without `storage.openStorage()`) still gets a zero-initialized epoch row to read.
