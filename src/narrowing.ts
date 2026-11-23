/** Narrowing detection: an older broad preference that a newer one restricts to a subset or reverses. `detectContradictions` keys on an exact normalized `subject`, so two free-text preferences (subject and value both null) can never meet there; this module covers that gap with the topic facets `mem` already stores and a cue in the newer text. Deterministic, no model. The costly error is a false accept: a contested fact is withheld from injection, so flagging a compatible fact silently loses a real preference. Every gate below therefore errs toward missing a pair: same kind and scope family, both unkeyed, older plain `active` (never pinned), a strictly newer capture, at least {@link MIN_SHARED_TOPICS} shared topic terms, not a near-restatement, and a cue the older text does not already carry. A pair then lands in one of two tiers. `hold` (the only tier a capture acts on) needs a user-sourced newer fact, a reversal cue (no longer, anymore, instead, rather than, no more; never "no longer than", "no more than" or "instead of") in a clause that itself covers at least {@link HOLD_COVERAGE} of the OLDER fact's topic set, shared terms covering at least that much overall, no carve-out word anywhere in the newer text, no keep or still clause, and a recall scope that covers the older fact's (`recallScopeCovers`). `report` is everything else that has a cue and covers at least {@link REPORT_COVERAGE}: carve-out cues (except, unless, only, but not) usually refine a rule rather than reverse it, so they are listed by `mem consolidate --narrowing` for a human and never change a status. The hold is `contested` with `held_by` naming the newer fact (see `isNarrowingHold` in src/contradiction.ts), lifted by `mem review`, or released when the newer fact stops counting (`releaseLapsedHolds`). */

import type Database from "better-sqlite3";

import { comparabilityKey, jaccard, topicKeys } from "./consolidate.js";
import { computeProjectIdentityGroups, holderCounts, isNarrowingHold, reinstatedStatus } from "./contradiction.js";
import { insertAuditLog } from "./db.js";
import { extractFacets } from "./facets.js";
import { recallScopeCovers } from "./projectIdentity.js";
import { getFactById, listFacts, reinstatementStatus, setFactStatus } from "./storage.js";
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
const CUE_PHRASES: readonly string[] = ["no longer", "no more", "rather than", "other than", "but not", "instead of"];

/** Comparatives and substitutions that borrow a reversal word: "no longer than", "no more than" say how much, never that a rule stopped, and "instead of" names a substitute, so it is a carve-out cue only. */
const NOT_A_CUE_AFTER: ReadonlyMap<string, string> = new Map([["no longer", "than"], ["no more", "than"], ["instead", "of"]]);

/** Whether `phrase` occurs in the space-padded token string at least once, not followed by the word that turns it into a comparative or substitution. */
function hasCue(joined: string, phrase: string): boolean {
  const blocker = NOT_A_CUE_AFTER.get(phrase);
  let from = joined.indexOf(` ${phrase} `);
  while (from !== -1) {
    const next = joined.slice(from + phrase.length + 2, joined.indexOf(" ", from + phrase.length + 2));
    if (blocker === undefined || next !== blocker) {
      return true;
    }
    from = joined.indexOf(` ${phrase} `, from + 1);
  }
  return false;
}

/** Word tokens that start a new clause when they stand between two others, so a cue in one clause is never scored with another clause's topics. */
const CLAUSE_JOINERS: ReadonlySet<string> = new Set(["and", "but", "then", "while", "whereas", "also", "yet", "so"]);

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
  return [...CUE_TOKENS, ...CUE_PHRASES].filter((cue) => hasCue(joined, cue));
}

/** Reversal phrases that open a clause of their own after a joiner ("... and no longer run lint"). */
const LEADING_REVERSALS: readonly (readonly string[])[] = [["no", "longer"], ["no", "more"], ["rather", "than"]];

/** Whether a reversal phrase starts at `tokens[index]`. */
function startsReversal(tokens: readonly string[], index: number): boolean {
  return LEADING_REVERSALS.some((phrase) => phrase.every((word, offset) => tokens[index + offset] === word));
}

/** The text split into clauses at sentence punctuation, commas, semicolons and colons, then at a joining word (and, but, then) only where it hands the sentence to a reversal: before a leading "no longer", "no more" or "rather than", or at every joiner when the sentence carries "instead" or "anymore". Splitting at every joiner would cut "every task and subtask" in two and drop a real reversal's coverage. limit: a joiner before any other cue shape stays inside the sentence's clause revisit-when: a false hold names such a pair. */
function clausesOf(text: string): string[] {
  const clauses: string[] = [];
  for (const piece of text.split(/[.!?;:,\n]+/u)) {
    const tokens = words(piece);
    const trailing = tokens.includes("instead") || tokens.includes("anymore");
    let current: string[] = [];
    tokens.forEach((token, index) => {
      if (CLAUSE_JOINERS.has(token) && current.length > 0 && (trailing || startsReversal(tokens, index + 1))) {
        clauses.push(current.join(" "));
        current = [];
      } else {
        current.push(token);
      }
    });
    if (current.length > 0) {
      clauses.push(current.join(" "));
    }
  }
  return clauses;
}

/** Whether every clause of `olderText` that carries topics is covered, at least {@link HOLD_COVERAGE} of its topic set, by one reversal clause of `newerText`; topics from any other newer clause do not count. A clause of the older rule the reversal never reaches ("use pnpm for installs" beside "no longer run lint and tests") is a rule the user never withdrew, so one uncovered clause sends the pair to report (Ruling 67). An older clause with no topics cannot be covered by anything, so it too fails the check. */
function reversalClauseCoversOlder(newerText: string, olderText: string): boolean {
  const olderClauses = clausesOf(olderText);
  if (olderClauses.length === 0) {
    return false;
  }
  const reversals = clausesOf(newerText)
    .filter((clause) => narrowingCues(clause).some((cue) => REVERSAL_CUES.has(cue)))
    .map((clause) => new Set(extractFacets(clause).topics));
  return olderClauses.every((olderClause) => {
    const olderTopics = new Set(extractFacets(olderClause).topics);
    return olderTopics.size > 0 && reversals.some((topics) => [...topics].filter((topic) => olderTopics.has(topic)).length / olderTopics.size >= HOLD_COVERAGE);
  });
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
  const carvesOut = narrowingCues(newer.text).some((cue) => !REVERSAL_CUES.has(cue));
  const holds =
    newer.source_type === "user" &&
    coverage >= HOLD_COVERAGE &&
    !carvesOut &&
    !hasKeepClause(newer.text) &&
    reversalClauseCoversOlder(newer.text, older.text) &&
    recallScopeCovers(newer, older);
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
  return pairs.sort((a, b) => compareCaptured(a.older, b.older) || a.older.id.localeCompare(b.older.id) || compareCaptured(a.newer, b.newer) || a.newer.id.localeCompare(b.newer.id));
}

/** Orders two facts by parsed capture time, an unparseable time last; 0 on a tie so the caller falls through to ids. */
function compareCaptured(a: Fact, b: Fact): number {
  const left = Number.isNaN(capturedMs(a)) ? Number.POSITIVE_INFINITY : capturedMs(a);
  const right = Number.isNaN(capturedMs(b)) ? Number.POSITIVE_INFINITY : capturedMs(b);
  return left === right ? 0 : left < right ? -1 : 1;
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

/** Holds `pair.older` as contested, with an audit row naming `pair.newer`. Only a `hold` tier pair is written; a `report` pair is refused here too, so no caller can hold one by passing it in. The write is skipped when the older fact is no longer plain `active` or no longer unkeyed, so a stale pair never overwrites a status another writer just set. Returns whether it applied. */
export function holdNarrowed(db: Database.Database, pair: NarrowingPair): boolean {
  if (pair.tier !== "hold") {
    return false;
  }
  const current = getFactById(db, pair.older.id);
  if (current === undefined || current.status !== "active" || !isUnkeyedPreference(current)) {
    return false;
  }
  setFactStatus(db, current.id, "contested", { heldBy: pair.newer.id });
  insertAuditLog(db, {
    event: NARROWING_EVENT,
    factId: current.id,
    detail:
      `held contested: narrowed by newer fact ${pair.newer.id} (shared topics: ${pair.sharedTopics.length}, cues: ${pair.cues.join(", ")}); ` +
      `resolve with \`mem review --promote ${current.id}\` to keep it or \`--reject\` to drop it`,
  });
  return true;
}

/** Audit event written on a held fact when its hold is released because the newer fact no longer holds it. */
export const NARROWING_RELEASED_EVENT = "narrowing_released";

/** Persisted release: every stored hold whose holder no longer counts (gone, retired, pending, codified or expired, per `usable`) or whose pair, re-evaluated against the live pool, no longer reaches the hold tier (the holder was edited, rescoped, or lost its user source) goes back to the status it held before, with an audit row. Read-time recall already ignores the first group (`releaseLapsedHoldsIn`); this keeps the stored status, `mem review` and `mem epoch --gc` in step, and is the only place an edit of the holder is noticed. A hold whose holder is alive, unchanged and in scope is never touched. Returns the ids released. */
export function releaseLapsedHolds(db: Database.Database, usable: (holder: Fact) => boolean): string[] {
  const holds = listFacts(db, { status: "contested" }).filter(isNarrowingHold);
  if (holds.length === 0) {
    return [];
  }
  const pool = livePreferences(db);
  const topicsOf = (fact: Fact): ReadonlySet<string> => topicKeys(db, fact.id);
  const released: string[] = [];
  for (const held of holds) {
    const holder = getFactById(db, held.held_by as string);
    let reason: string | null = null;
    if (!holderCounts(holder, usable)) {
      reason = "its holder is gone, retired or no longer recalled";
    } else {
      const holderInPool = pool.find((fact) => fact.id === holder?.id);
      const asActive: Fact = { ...held, status: "active" };
      const stillHolds =
        holderInPool !== undefined &&
        findNarrowingAmong([...pool.filter((fact) => fact.id !== held.id), asActive], topicsOf, holderInPool).some((pair) => pair.older.id === held.id && pair.tier === "hold");
      if (!stillHolds) {
        reason = "the newer fact no longer reverses it within a scope that covers it";
      }
    }
    if (reason === null) {
      continue;
    }
    setFactStatus(db, held.id, reinstatementStatus(db, held.id, reinstatedStatus(held)));
    insertAuditLog(db, { event: NARROWING_RELEASED_EVENT, factId: held.id, detail: `released hold held by ${held.held_by}: ${reason}` });
    released.push(held.id);
  }
  return released;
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
