/** `npm run eval:pollution` -- how polluted memory injection is, measured on a backup copy of the store (never the store itself). */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { openDb, openDbReadOnly, parseForgetReason, resolveDbPath } from "../src/db.js";
import { summarizeHookOutcomes } from "../src/hookOutcomes.js";
import { LATEST_SCHEMA_VERSION } from "../src/migrations.js";

/** Commit ac3e58f (2026-10-11) changed `mem used`; the cut is that commit's day, in UTC. */
export const AC3E58F_CUT_ISO = "2026-10-11T00:00:00.000Z";
/** Commit bcfc665 (2026-10-31) sends the memory block once per context window; the cut is its day. */
export const BCFC665_CUT_ISO = "2026-10-31T00:00:00.000Z";
/** Mirrors GC_RECALL_LOG_MAX_AGE_DAYS in src/cli.ts, which is not exported. */
const RECALL_LOG_WINDOW_DAYS = 30;
/** The fact-id prefixes the planning section looks up (assumption A3 in the mem-improvement plan). */
export const PLANNING_PREFIXES: readonly string[] = ["7808388b", "65584c34"];
const DAY_MS = 86_400_000;
const BUDGET_LABEL = "aggregate, no per-session id available";
const NO_MODEL_COLUMN = "no model column";

export interface PollutionOptions {
  /** The live store, or any copy of one; it is only read through openDbReadOnly after a backup. */
  readonly dbPath: string;
  /** The directory holding hook-outcomes.log and its rotated file. */
  readonly outcomesDir: string;
  /** Injectable clock for the prune-window count and the report stamp. */
  readonly now?: () => Date;
}

export interface SegmentMetrics {
  readonly segment: string;
  readonly pairs: number;
  readonly neverUsedPairs: number;
  readonly neverUsedShare: number | null;
  readonly forgottenPairs: number;
  readonly contestedPairs: number;
  readonly forgottenOrContestedPairs: number;
  readonly forgottenOrContestedShare: number | null;
  readonly forgetReasons: Readonly<Record<string, number>>;
  readonly sessions: number;
  readonly sessionsWithMark: number;
  readonly markingCoverage: number | null;
}

export interface SessionMetrics {
  readonly sessionId: string;
  readonly firstSurfacedAt: string;
  readonly pairs: number;
  readonly neverUsedPairs: number;
  readonly neverUsedShare: number | null;
  readonly forgottenOrContestedPairs: number;
  readonly marked: boolean;
}

export interface PlanningFact {
  readonly prefix: string;
  readonly id: string;
  readonly kind: string;
  readonly subject: string | null;
  readonly value: string | null;
  readonly scope: string;
  readonly status: string;
  readonly sourceType: string;
}

export interface PollutionReport {
  readonly generatedAt: string;
  readonly window: {
    readonly firstSurfacedAt: string | null;
    readonly lastSurfacedAt: string | null;
    readonly recallRows: number;
    readonly unparsableRows: number;
    readonly rowsPastPruneWindow: number;
    readonly pruneWindowDays: number;
    readonly prunedRowsNote: string;
    readonly hardDeletedForgetFacts: number;
  };
  readonly cuts: { readonly ac3e58f: string; readonly bcfc665: string };
  readonly segments: readonly SegmentMetrics[];
  readonly sessions: readonly SessionMetrics[];
  readonly budgetExhaustion: { readonly label: string; readonly runs: number; readonly outOfTime: number; readonly rate: number | null };
  readonly planning: {
    readonly anchorlessPrefs: { readonly total: number; readonly notSuperseded: number };
    readonly a3Facts: readonly PlanningFact[];
    readonly g1: {
      readonly coverageAfterAc3e58f: number | null;
      readonly injectedSessionsAfterAc3e58f: number;
      readonly modelColumns: readonly string[];
      readonly marksPerModelTier: string;
    };
  };
}

type StoreDb = ReturnType<typeof openDbReadOnly>;

/** One (session, fact) injection: its earliest surfacing and whether any of its rows was marked used. */
interface PairRow {
  readonly sessionId: string;
  readonly factId: string;
  readonly firstMs: number;
  readonly used: boolean;
}

interface PairOutcome extends PairRow {
  readonly forgetReason: string | null;
  readonly contested: boolean;
}

interface RecallRow {
  readonly session_id: string;
  readonly fact_id: string;
  readonly surfaced_at: string;
  readonly used_at: string | null;
}

interface ForgetEntry {
  readonly ms: number;
  readonly reason: string;
}

const share = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);

/** One recall_log row whose surfacing time parsed. */
interface SurfacingRow {
  sessionId: string;
  factId: string;
  ms: number;
  used: boolean;
}

function readRows(db: StoreDb): { rows: SurfacingRow[]; unparsable: number } {
  const raw = db.prepare<[], RecallRow>("SELECT session_id, fact_id, surfaced_at, used_at FROM recall_log").all();
  const rows: SurfacingRow[] = [];
  let unparsable = 0;
  for (const row of raw) {
    const ms = Date.parse(row.surfaced_at);
    if (Number.isNaN(ms)) {
      unparsable += 1;
      continue;
    }
    rows.push({ sessionId: row.session_id, factId: row.fact_id, ms, used: row.used_at !== null });
  }
  return { rows, unparsable };
}

/** Pairs of the rows `keep` admits, deduped after the cut: earliest surfacing, and used if any row was. */
function pairsWithin(rows: readonly SurfacingRow[], keep: (ms: number) => boolean): PairRow[] {
  const byKey = new Map<string, PairRow>();
  for (const row of rows) {
    if (!keep(row.ms)) {
      continue;
    }
    const key = JSON.stringify([row.sessionId, row.factId]);
    const prior = byKey.get(key);
    byKey.set(
      key,
      prior === undefined
        ? { sessionId: row.sessionId, factId: row.factId, firstMs: row.ms, used: row.used }
        : { ...prior, firstMs: Math.min(prior.firstMs, row.ms), used: prior.used || row.used }
    );
  }
  return [...byKey.values()];
}

/** Forget audit rows per fact, oldest first; a forget with no reason marker reads as "none". */
function indexForgets(db: StoreDb): Map<string, ForgetEntry[]> {
  const rows = db
    .prepare<[], { fact_id: string; detail: string; created_at: string }>(
      "SELECT fact_id, detail, created_at FROM audit_log WHERE event = 'forget' AND fact_id IS NOT NULL"
    )
    .all();
  const byFact = new Map<string, ForgetEntry[]>();
  for (const row of rows) {
    const ms = Date.parse(row.created_at);
    if (Number.isNaN(ms)) {
      continue;
    }
    const list = byFact.get(row.fact_id) ?? [];
    list.push({ ms, reason: parseForgetReason(row.detail) ?? "none" });
    byFact.set(row.fact_id, list);
  }
  for (const list of byFact.values()) {
    list.sort((a, b) => a.ms - b.ms);
  }
  return byFact;
}

/** Status-change time of each fact that is contested now; only a contest that began after surfacing counts. */
function indexContested(db: StoreDb): Map<string, number> {
  const rows = db.prepare<[], { id: string; status_changed_at: string | null }>("SELECT id, status_changed_at FROM facts WHERE status = 'contested'").all();
  const out = new Map<string, number>();
  for (const row of rows) {
    const ms = row.status_changed_at === null ? Number.NaN : Date.parse(row.status_changed_at);
    if (!Number.isNaN(ms)) {
      out.set(row.id, ms);
    }
  }
  return out;
}

/** A pair is forgotten or contested only by an event after its first surfacing. */
function outcomeOf(pair: PairRow, forgets: ReadonlyMap<string, ForgetEntry[]>, contested: ReadonlyMap<string, number>): PairOutcome {
  const forget = forgets.get(pair.factId)?.find((entry) => entry.ms > pair.firstMs);
  const contestedMs = contested.get(pair.factId);
  return { ...pair, forgetReason: forget?.reason ?? null, contested: contestedMs !== undefined && contestedMs > pair.firstMs };
}

function summarize(segment: string, pairs: readonly PairOutcome[]): SegmentMetrics {
  const neverUsed = pairs.filter((pair) => !pair.used).length;
  const forgotten = pairs.filter((pair) => pair.forgetReason !== null).length;
  const contested = pairs.filter((pair) => pair.contested).length;
  const either = pairs.filter((pair) => pair.forgetReason !== null || pair.contested).length;
  const reasons: Record<string, number> = {};
  for (const pair of pairs) {
    const reason = pair.forgetReason;
    if (reason !== null) {
      reasons[reason] = (reasons[reason] ?? 0) + 1;
    }
  }
  const bySession = groupBySession(pairs);
  const withMark = [...bySession.values()].filter((list) => list.some((pair) => pair.used)).length;
  return {
    segment,
    pairs: pairs.length,
    neverUsedPairs: neverUsed,
    neverUsedShare: share(neverUsed, pairs.length),
    forgottenPairs: forgotten,
    contestedPairs: contested,
    forgottenOrContestedPairs: either,
    forgottenOrContestedShare: share(either, pairs.length),
    forgetReasons: reasons,
    sessions: bySession.size,
    sessionsWithMark: withMark,
    markingCoverage: share(withMark, bySession.size),
  };
}

function groupBySession(pairs: readonly PairOutcome[]): Map<string, PairOutcome[]> {
  const bySession = new Map<string, PairOutcome[]>();
  for (const pair of pairs) {
    const list = bySession.get(pair.sessionId) ?? [];
    list.push(pair);
    bySession.set(pair.sessionId, list);
  }
  return bySession;
}

function perSession(pairs: readonly PairOutcome[]): SessionMetrics[] {
  const rows: SessionMetrics[] = [];
  for (const [sessionId, list] of groupBySession(pairs)) {
    const neverUsed = list.filter((pair) => !pair.used).length;
    const earliest = list.reduce((min, pair) => Math.min(min, pair.firstMs), Number.POSITIVE_INFINITY);
    rows.push({
      sessionId,
      firstSurfacedAt: new Date(earliest).toISOString(),
      pairs: list.length,
      neverUsedPairs: neverUsed,
      neverUsedShare: share(neverUsed, list.length),
      forgottenOrContestedPairs: list.filter((pair) => pair.forgetReason !== null || pair.contested).length,
      marked: list.some((pair) => pair.used),
    });
  }
  return rows.sort((a, b) => a.firstSurfacedAt.localeCompare(b.firstSurfacedAt) || a.sessionId.localeCompare(b.sessionId));
}

function modelColumns(db: StoreDb): string[] {
  const out: string[] = [];
  for (const table of ["recall_log", "facts"]) {
    for (const column of db.prepare<[], { name: string }>(`PRAGMA table_info(${table})`).all()) {
      if (/model/i.test(column.name)) {
        out.push(`${table}.${column.name}`);
      }
    }
  }
  return out;
}

function planningFacts(db: StoreDb): PlanningFact[] {
  const placeholders = PLANNING_PREFIXES.map(() => "?").join(", ");
  const rows = db
    .prepare<string[], { id: string; kind: string; subject: string | null; value: string | null; scope: string; status: string; source_type: string }>(
      `SELECT id, kind, subject, value, scope, status, source_type FROM facts WHERE substr(id, 1, 8) IN (${placeholders}) ORDER BY id`
    )
    .all(...PLANNING_PREFIXES);
  return rows.map((row) => ({
    prefix: row.id.slice(0, 8),
    id: row.id,
    kind: row.kind,
    subject: row.subject,
    value: row.value,
    scope: row.scope,
    status: row.status,
    sourceType: row.source_type,
  }));
}

function analyse(db: StoreDb, options: PollutionOptions, nowMs: number, generatedAt: string): PollutionReport {
  const { rows, unparsable } = readRows(db);
  const rowMs = rows.map((row) => row.ms);
  const forgets = indexForgets(db);
  const contested = indexContested(db);
  // Each window dedups its own surfacings: a repeat crossing a cut counts once in each window it surfaced in.
  const outcomesWithin = (keep: (ms: number) => boolean): PairOutcome[] =>
    pairsWithin(rows, keep).map((pair) => outcomeOf(pair, forgets, contested));

  const ac = Date.parse(AC3E58F_CUT_ISO);
  const bc = Date.parse(BCFC665_CUT_ISO);
  const segmentDefs: readonly { name: string; keep: (ms: number) => boolean }[] = [
    { name: "all", keep: () => true },
    { name: "before ac3e58f", keep: (ms) => ms < ac },
    { name: "ac3e58f to bcfc665", keep: (ms) => ms >= ac && ms < bc },
    { name: "after bcfc665", keep: (ms) => ms >= bc },
    { name: "after ac3e58f", keep: (ms) => ms >= ac },
  ];
  const segments = segmentDefs.map((def) => summarize(def.name, outcomesWithin(def.keep)));
  const afterAc = segments.find((segment) => segment.segment === "after ac3e58f");

  const firstMs = rowMs.reduce((min, ms) => Math.min(min, ms), Number.POSITIVE_INFINITY);
  const lastMs = rowMs.reduce((max, ms) => Math.max(max, ms), Number.NEGATIVE_INFINITY);
  const hasRows = rowMs.length > 0;
  const budget = summarizeHookOutcomes(options.outcomesDir).total;
  const anchorless = db
    .prepare<[], { total: number; live: number }>(
      "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status <> 'superseded' THEN 1 ELSE 0 END), 0) AS live FROM facts WHERE kind = 'preference' AND (anchor IS NULL OR anchor = '')"
    )
    .get();
  const gone = db
    .prepare<[], { n: number }>(
      "SELECT COUNT(DISTINCT fact_id) AS n FROM audit_log WHERE event = 'forget' AND fact_id IS NOT NULL AND fact_id NOT IN (SELECT id FROM facts)"
    )
    .get();
  const columns = modelColumns(db);

  return {
    generatedAt,
    window: {
      firstSurfacedAt: hasRows ? new Date(firstMs).toISOString() : null,
      lastSurfacedAt: hasRows ? new Date(lastMs).toISOString() : null,
      recallRows: rowMs.length,
      unparsableRows: unparsable,
      rowsPastPruneWindow: rowMs.filter((ms) => ms < nowMs - RECALL_LOG_WINDOW_DAYS * DAY_MS).length,
      pruneWindowDays: RECALL_LOG_WINDOW_DAYS,
      prunedRowsNote: "pruned rows are not recorded: epoch --gc prints its count to stdout only",
      hardDeletedForgetFacts: gone?.n ?? 0,
    },
    cuts: { ac3e58f: AC3E58F_CUT_ISO, bcfc665: BCFC665_CUT_ISO },
    segments,
    sessions: perSession(outcomesWithin(() => true)),
    budgetExhaustion: {
      label: BUDGET_LABEL,
      runs: budget.runs,
      outOfTime: budget.outOfTime,
      rate: share(budget.outOfTime, budget.runs),
    },
    planning: {
      anchorlessPrefs: { total: anchorless?.total ?? 0, notSuperseded: anchorless?.live ?? 0 },
      a3Facts: planningFacts(db),
      g1: {
        coverageAfterAc3e58f: afterAc?.markingCoverage ?? null,
        injectedSessionsAfterAc3e58f: afterAc?.sessions ?? 0,
        modelColumns: columns,
        marksPerModelTier: columns.length === 0 ? NO_MODEL_COLUMN : "model column present; tier split not computed",
      },
    },
  };
}

async function copyStore(dbPath: string, copyPath: string): Promise<void> {
  const source = openDbReadOnly(dbPath);
  try {
    await source.backup(copyPath);
  } finally {
    source.close();
  }
}

/** Migrates an older scratch copy with snapshots off; refuses a newer one rather than guess its columns. */
function migrateScratchCopy(copyPath: string): void {
  const probe = openDbReadOnly(copyPath);
  let version: number;
  try {
    version = probe.pragma("user_version", { simple: true }) as number;
  } finally {
    probe.close();
  }
  if (version > LATEST_SCHEMA_VERSION) {
    throw new Error(
      `backup is schema v${String(version)}, newer than this build's schema v${String(LATEST_SCHEMA_VERSION)}; upgrade mem to analyse it`
    );
  }
  if (version < LATEST_SCHEMA_VERSION) {
    openDb(copyPath, { autoSnapshot: false }).close();
  }
}

/** Backs the store up through a readonly connection into a scratch directory, then analyses only that copy. */
export async function runPollutionEval(options: PollutionOptions): Promise<PollutionReport> {
  const now = options.now ?? ((): Date => new Date());
  const scratch = mkdtempSync(join(tmpdir(), "mem-pollution-"));
  try {
    const copyPath = join(scratch, "store-copy.db");
    await copyStore(options.dbPath, copyPath);
    migrateScratchCopy(copyPath);
    const db = openDbReadOnly(copyPath);
    try {
      const at = now();
      return analyse(db, options, at.getTime(), at.toISOString());
    } finally {
      db.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function formatPollutionText(report: PollutionReport): string {
  const pct = (value: number | null): string => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`);
  const lines: string[] = [
    `pollution eval, generated ${report.generatedAt}`,
    `window: ${report.window.firstSurfacedAt ?? "none"} to ${report.window.lastSurfacedAt ?? "none"}; ${report.window.recallRows} recall rows, ${report.window.unparsableRows} unparsable`,
    `prune: ${report.window.rowsPastPruneWindow} rows older than ${report.window.pruneWindowDays} days still present; ${report.window.prunedRowsNote}`,
    `forget audit rows for fact ids no longer in facts (hard-deleted): ${report.window.hardDeletedForgetFacts}`,
    "",
  ];
  for (const seg of report.segments) {
    const reasons = Object.entries(seg.forgetReasons).map(([reason, n]) => `${reason}=${n}`).join(" ") || "none";
    lines.push(
      `[${seg.segment}] pairs=${seg.pairs} never-used=${seg.neverUsedPairs} (${pct(seg.neverUsedShare)}) forgotten=${seg.forgottenPairs} ` +
        `contested=${seg.contestedPairs} forgotten-or-contested=${pct(seg.forgottenOrContestedShare)} (reasons: ${reasons}) ` +
        `sessions=${seg.sessions} with-mark=${seg.sessionsWithMark} marking-coverage=${pct(seg.markingCoverage)}`
    );
  }
  lines.push(
    "",
    `budget exhaustion (${report.budgetExhaustion.label}): ${report.budgetExhaustion.outOfTime} of ${report.budgetExhaustion.runs} hook runs ${pct(report.budgetExhaustion.rate)}`,
    "",
    `planning: anchorless prefs=${report.planning.anchorlessPrefs.total} (not superseded: ${report.planning.anchorlessPrefs.notSuperseded})`
  );
  for (const fact of report.planning.a3Facts) {
    lines.push(
      `  A3 ${fact.prefix}: id=${fact.id} kind=${fact.kind} subject=${fact.subject ?? "null"} value=${fact.value ?? "null"} scope=${fact.scope} status=${fact.status} source=${fact.sourceType}`
    );
  }
  if (report.planning.a3Facts.length === 0) {
    lines.push("  A3: no fact with either prefix");
  }
  lines.push(
    `  G1: coverage after ac3e58f=${pct(report.planning.g1.coverageAfterAc3e58f)} injected sessions after ac3e58f=${report.planning.g1.injectedSessionsAfterAc3e58f} ` +
      `marks per model tier: ${report.planning.g1.marksPerModelTier}`,
    "",
    "per session:"
  );
  for (const session of report.sessions) {
    lines.push(
      `  ${session.firstSurfacedAt} ${session.sessionId} pairs=${session.pairs} never-used=${session.neverUsedPairs} (${pct(session.neverUsedShare)}) ` +
        `forgotten-or-contested=${session.forgottenOrContestedPairs} marked=${session.marked}`
    );
  }
  return `${lines.join("\n")}\n`;
}

async function main(argv: readonly string[]): Promise<void> {
  const { values } = parseArgs({
    args: [...argv],
    options: { db: { type: "string" }, "outcomes-dir": { type: "string" }, json: { type: "boolean", default: false } },
    strict: true,
  });
  const dbPath = values.db ?? resolveDbPath();
  const report = await runPollutionEval({ dbPath, outcomesDir: values["outcomes-dir"] ?? dirname(dbPath) });
  process.stdout.write(values.json ? `${JSON.stringify(report, null, 2)}\n` : formatPollutionText(report));
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    process.stderr.write(`eval:pollution: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
