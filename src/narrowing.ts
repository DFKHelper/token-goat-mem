/** Narrowing detection: an older broad preference that a newer one restricts to a subset or reverses. `detectContradictions` keys on an exact normalized `subject`, so two free-text preferences (subject and value both null) can never meet there; this module covers that gap with the topic facets `mem` already stores and a cue in the newer text. Deterministic, no model. The costly error is a false accept: a contested fact is withheld from injection, so flagging a compatible fact silently loses a real preference. Every gate below therefore errs toward missing a pair: same kind and scope family, both unkeyed, older plain `active` (never pinned), a strictly newer capture, at least {@link MIN_SHARED_TOPICS} shared topic terms, not a near-restatement, and a cue the older text does not already carry. A pair then lands in one of two tiers. `hold` (the only tier a capture acts on) needs a user-sourced newer fact, a reversal cue (no longer, anymore, instead, rather than, no more), shared terms covering at least {@link HOLD_COVERAGE} of the OLDER fact's topic set, and no keep or still clause. `report` is everything else that has a cue and covers at least {@link REPORT_COVERAGE}: carve-out cues (except, unless, only, but not) usually refine a rule rather than reverse it, so they are listed by `mem consolidate --narrowing` for a human and never change a status. The hold is `contested` with the {@link NARROWING_HOLD_PRIOR_STATUS} sentinel (see src/contradiction.ts), lifted only by `mem review`. */

import type Database from "better-sqlite3";

import { comparabilityKey, jaccard, topicKeys } from "./consolidate.js";
import { computeProjectIdentityGroups, NARROWING_HOLD_PRIOR_STATUS } from "./contradiction.js";
import { insertAuditLog, listAuditLogForFact } from "./db.js";
import { getFactById, listFacts, setFactStatus } from "./storage.js";
import type { Fact } from "./types.js";

/** Audit event written on the older fact when a newer one narrows it. */
export const NARROWING_EVENT = "narrowing_contested";

/** Topic terms the two facts must share before they count as one topic: one shared word is vocabulary, not subject matter. */
export const MIN_SHARED_TOPICS = 2;

/** Hold floor: shared terms over the OLDER fact's topic set. Dividing by the smaller set let a short newer fact cover a long multi-clause older one and hold clauses it never mentions. */
export const HOLD_COVERAGE = 0.5;

/** Report floor: below this the pair is not listed at all. */
export const REPORT_COVERAGE = 0.3;

/** At or above this Jaccard the newer fact restates the older one; that is the duplicate pass's case, not a narrowing. */
export const RESTATEMENT_JACCARD = 0.8;

/** Single-token cues that a statement restricts or reverses an earlier one. */
const CUE_TOKENS: ReadonlySet<string> = new Set(["only", "except", "unless", "instead", "anymore", "excluding", "exception"]);

/** Two-token cues, joined by one space. */
const CUE_PHRASES: readonly string[] = ["no longer", "no more", "rather than", "other than", "but not"];

/** The cues that say the older rule stopped applying. Every other cue marks a carve-out, which leaves the older rule standing for what it does not except. */
export const REVERSAL_CUES: ReadonlySet<string> = new Set(["no longer", "anymore", "instead", "rather than", "no more"]);

/** A newer text carrying one of these keeps the older rule on purpose, so it is never a reversal. */
const KEEP_TOKENS: ReadonlySet<string> = new Set(["keep", "keeps", "keeping", "still"]);

/** Lowercase word tokens, the same shape `polaritySignature` uses, kept local so a retrieval tokenizer change cannot move this detector. */
function words(text: string): string[] {
  // "read-only", "write-only" and "only-child" style compounds are one word, not the cue "only".
  const unjoined = text.toLowerCase().replace(/[a-z0-9]+-only\b|\bonly-[a-z0-9]+/gu, " ");
  return unjoined.replace(/’/gu, "'").match(/[a-z0-9]+(?:'[a-z0-9]+)*/gu) ?? [];
}

/** The narrowing or reversal cues present in `text`, in a stable order. */
export function narrowingCues(text: string): string[] {
  const tokens = words(text);
  const joined = ` ${tokens.join(" ")} `;
  const cues = [...CUE_TOKENS].filter((cue) => tokens.includes(cue));
  for (const phrase of CUE_PHRASES) {
    if (joined.includes(` ${phrase} `)) {
      cues.push(phrase);
    }
  }
  return cues;
}

/** Whether `text` says to keep or still apply something. */
export function hasKeepClause(text: string): boolean {
  return words(text).some((token) => KEEP_TOKENS.has(token));
}

/** What a pair earns: `hold` is acted on by a capture, `report` is only listed. */
export type NarrowingTier = "hold" | "report";

/** One older fact a newer fact narrows. */
export interface NarrowingPair {
  readonly older: Fact;
  readonly newer: Fact;
  readonly tier: NarrowingTier;
  /** Topic terms both facts carry, sorted. */
  readonly sharedTopics: readonly string[];
  /** Shared topic terms over the older fact's topic set. */
  readonly coverage: number;
  /** Cues found in the newer text and absent from the older text. */
  readonly cues: readonly string[];
}

/** Epoch milliseconds of a stored ISO timestamp, NaN when it does not parse. Parsed, never string-compared: imported facts carry mixed offsets. */
function capturedMs(fact: Fact): number {
  return Date.parse(fact.captured_at);
}

/** A fact the pass may reason about at all: an unkeyed preference. Keyed facts belong to `detectContradictions`. */
function isUnkeyedPreference(fact: Fact): boolean {
  return fact.kind === "preference" && fact.subject === null && fact.value === null;
}

/** Whether `newer` narrows `older`, given both topic sets and a scope-family check the caller already made. Pure. */
export function evaluateNarrowing(newer: Fact, older: Fact, newerTopics: ReadonlySet<string>, olderTopics: ReadonlySet<string>): NarrowingPair | null {
  if (newer.id === older.id || !isUnkeyedPreference(newer) || !isUnkeyedPreference(older)) {
    return null;
  }
  if (older.status !== "active" || (newer.status !== "active" && newer.status !== "pinned")) {
    return null;
  }
  if (!(capturedMs(newer) > capturedMs(older))) {
    return null;
  }
  const sharedTopics = [...newerTopics].filter((term) => olderTopics.has(term)).sort();
  const coverage = olderTopics.size === 0 ? 0 : sharedTopics.length / olderTopics.size;
  if (sharedTopics.length < MIN_SHARED_TOPICS || coverage < REPORT_COVERAGE) {
    return null;
  }
  if (jaccard(newerTopics, olderTopics) >= RESTATEMENT_JACCARD) {
    return null;
  }
  const olderCues = new Set(narrowingCues(older.text));
  const cues = narrowingCues(newer.text).filter((cue) => !olderCues.has(cue));
  if (cues.length === 0) {
    return null;
  }
  const holds =
    newer.source_type === "user" && coverage >= HOLD_COVERAGE && cues.some((cue) => REVERSAL_CUES.has(cue)) && !hasKeepClause(newer.text);
  return { older, newer, tier: holds ? "hold" : "report", sharedTopics, coverage, cues };
}

/** Every pair in `facts` where the later fact narrows the earlier one, oldest fact first. Reads only the facts and `topicsOf`; writes nothing. */
export function findNarrowingAmong(facts: readonly Fact[], topicsOf: (fact: Fact) => ReadonlySet<string>, newerOnly?: Fact): NarrowingPair[] {
  const groups = computeProjectIdentityGroups(facts, (fact) => fact.scope);
  const pairs: NarrowingPair[] = [];
  for (const newer of newerOnly === undefined ? facts : [newerOnly]) {
    const key = comparabilityKey(newer, groups);
    for (const older of facts) {
      if (comparabilityKey(older, groups) !== key) {
        continue;
      }
      const pair = evaluateNarrowing(newer, older, topicsOf(newer), topicsOf(older));
      if (pair !== null) {
        pairs.push(pair);
      }
    }
  }
  return pairs.sort((a, b) => a.older.id.localeCompare(b.older.id) || a.newer.id.localeCompare(b.newer.id));
}

/** The live pool the pass reads: active and pinned unkeyed preferences (a pinned newer fact may narrow; a pinned older one is never touched, see {@link evaluateNarrowing}). */
function livePreferences(db: Database.Database): Fact[] {
  return listFacts(db, { kind: "preference", status: ["active", "pinned"] }).filter(isUnkeyedPreference);
}

/** Dry run: every narrowing pair in the store, nothing written. */
export function findNarrowingPairs(db: Database.Database): NarrowingPair[] {
  const facts = livePreferences(db);
  const cache = new Map<string, ReadonlySet<string>>();
  const topicsOf = (fact: Fact): ReadonlySet<string> => {
    let topics = cache.get(fact.id);
    if (topics === undefined) {
      topics = topicKeys(db, fact.id);
      cache.set(fact.id, topics);
    }
    return topics;
  };
  return findNarrowingAmong(facts, topicsOf);
}

/** The dry-run listing: one line per pair, ids and structure only (no fact text), so the output is safe to save or paste. */
export function formatNarrowingPairs(pairs: readonly NarrowingPair[]): string {
  if (pairs.length === 0) {
    return "no narrowing pairs found (dry run, nothing changed)";
  }
  const lines = [`${pairs.length} narrowing pair${pairs.length === 1 ? "" : "s"}: an older preference a newer one reverses (tier hold) or carves an exception out of (tier report) (dry run, nothing changed)`];
  for (const { older, newer, tier, sharedTopics, coverage, cues } of pairs) {
    lines.push(`  tier=${tier}  older ${older.id}  newer ${newer.id}  kind=${older.kind} scope=${older.scope}  shared-topics=${sharedTopics.length}  coverage=${coverage.toFixed(2)}  cues=${cues.join(",")}`);
  }
  lines.push("tier hold: a new explicit capture holds the older fact contested on its own; `mem review --promote <id>` keeps it, `--reject` drops it");
  lines.push("tier report: listed for you to review; no status ever changes, and the older rule stays in force unless you edit or forget it");
  return lines.join("\n");
}

/** Matches the newer fact's id in the detail `holdNarrowed` writes; the two live side by side so a reworded detail breaks the round-trip test, not a review listing. */
const HOLD_NEWER_ID_PATTERN = /narrowed by newer fact (\S+) \(/u;

/** The id of the newer fact behind a narrowing hold on `factId`, read from its latest `narrowing_contested` audit row, or null when there is none. */
export function narrowingHoldNewerId(db: Database.Database, factId: string): string | null {
  const rows = listAuditLogForFact(db, factId).filter((row) => row.event === NARROWING_EVENT);
  const latest = rows[rows.length - 1];
  return latest === undefined ? null : (HOLD_NEWER_ID_PATTERN.exec(latest.detail ?? "")?.[1] ?? null);
}

/** Holds `pair.older` as contested, with an audit row naming `pair.newer`. Only a `hold` tier pair is written; a `report` pair is refused here too, so no caller can hold one by passing it in. The write is skipped when the older fact is no longer plain `active` or no longer unkeyed, so a stale pair never overwrites a status another writer just set. Returns whether it applied. */
export function holdNarrowed(db: Database.Database, pair: NarrowingPair): boolean {
  if (pair.tier !== "hold") {
    return false;
  }
  const current = getFactById(db, pair.older.id);
  if (current === undefined || current.status !== "active" || !isUnkeyedPreference(current)) {
    return false;
  }
  setFactStatus(db, current.id, "contested", { priorStatus: NARROWING_HOLD_PRIOR_STATUS });
  insertAuditLog(db, {
    event: NARROWING_EVENT,
    factId: current.id,
    detail:
      `held contested: narrowed by newer fact ${pair.newer.id} (shared topics: ${pair.sharedTopics.length}, cues: ${pair.cues.join(", ")}); ` +
      `resolve with \`mem review --promote ${current.id}\` to keep it or \`--reject\` to drop it`,
  });
  return true;
}

/** Called after a new explicit capture is stored: holds every older live preference the new fact narrows. Returns the ids held. Runs inside the capture transaction, so the new fact and the holds commit together. */
export function applyNarrowingForCapture(db: Database.Database, captured: Fact): string[] {
  if (!isUnkeyedPreference(captured) || captured.status !== "active") {
    return [];
  }
  const facts = livePreferences(db);
  const topics = (fact: Fact): ReadonlySet<string> => topicKeys(db, fact.id);
  const newer = facts.find((fact) => fact.id === captured.id);
  if (newer === undefined) {
    return [];
  }
  const held: string[] = [];
  for (const pair of findNarrowingAmong(facts, topics, newer)) {
    if (holdNarrowed(db, pair)) {
      held.push(pair.older.id);
    }
  }
  return held;
}
