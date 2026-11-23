/** The token-goat integration seam (design plan Section 4). A one-directional, pull-based, pure-CLI contract. This module never imports token-goat and never reads its state -- it only *shapes CLI output* for a caller like token-goat to consume via `mem recall --hint-format`. Context flows in only through the explicit function arguments a caller chooses to pass (`root`, `contextFiles`), never by reaching into another tool's files. The correctness gate itself (freshness re-validation, contradiction re-check, two-gate trust classification, self-caveating display strings) is owned by retrieval.ts (`retrieve()`) -- this module does not re-implement it. What this module owns, specific to the hint-format contract, is: - resolving which facts are in scope for the caller's `root` / `contextFiles` (retrieval.ts's `scope` filter is a single exact-match value; it has no notion of "which project/path does this root bind to", so pre-filtering the candidate pool by that binding before handing it to `retrieve()` happens here); - per-kind recall caps (design plan P6: preferences/corrections recalled aggressively, decisions/facts precision-biased) -- a seam-specific output-shaping policy, not a retrieval-ranking concern; - the versioned `TGMEM/<n>` wire format; - the self-imposed soft time budget and truncate-on-overrun behavior. Pre-filtering by root/contextFiles before calling `retrieve()` also keeps contradiction detection correctly scoped: `FactScope` is a 3-value enum ("global"/"project"/"path"), not root-aware by itself, so two facts with the same `subject` + `scope="project"` but bound to *different* project roots would otherwise look like the same contradiction bucket. Since this module only ever passes `retrieve()` the facts already bound to the caller's root/context-files, a same-subject fact from an unrelated project is never in the candidate pool at all. Every public entry point here is safe to call with zero setup and MUST NOT throw: any internal failure (missing DB, corrupt row, retrieval exception, malformed home directory, etc.) resolves to an empty, well-formed result so a caller's fail-open path never has to special-case a thrown exception (design plan review S2/S3; CLAUDE.md "Fail-open if binary missing, timeout, or parse error"). */

import { resolve as resolvePath } from "node:path";
import type Database from "better-sqlite3";
import { clearAnchorCaches, type AnchorVerdict } from "./anchors.js";
import { budgetNow } from "./budgetClock.js";
import { loadAllowlist } from "./capture.js";
import {
  countEmbeddedFacts,
  createBufferedAnchorCacheStore,
  getEmbeddingMeta,
  getEntityOverlapForQuery,
  getHeldInCounts,
  getUsefulnessCounts,
  insertRecallLog,
  listSurfacedFactIds,
  markFactsSurfaced,
  openStorage,
  persistAnchorVerdicts,
  prefetchAnchorCache,
  recordReadTimeHold,
  unpackEmbedding,
  type BufferedAnchorVerdict,
} from "./storage.js";
import { resolveDbPath, type OpenDbOptions } from "./db.js";
import { hashFactText } from "./factText.js";
import { getGraphScoresForQuery } from "./factgraph.js";
import { planEmbeddingRanking } from "./embeddings.js";
import type { HookOutcomeKind } from "./hookOutcomes.js";
import { isInsideOrEqual, normalizePath } from "./pathUtils.js";
import { identityMatches } from "./projectIdentity.js";
import { escapeJsonCodePoints } from "./storedValues.js";
import { anchorRootsFor, compareFactIds, retrieve, DEFAULT_EMBEDDING_TIMEOUT_MS, type EmbeddingBackend, type RetrievedFact } from "./retrieval.js";
import type { Fact, FactKind } from "./types.js";

/** TGMEM wire-format grammar (normative for this producer; design plan Section 4). A `mem recall --hint-format` response is a UTF-8 text stream of LF-terminated lines (ABNF, RFC 5234 core rules): response      = header LF *( fact-line LF ) [ footer-line LF ]   ; footer-line is TGMEM/2+ only header        = "TGMEM/" version [ SEP delta-flag ]   ; version = 1*DIGIT delta-flag    = "delta=1"               ; present only on a response the caller ; explicitly requested with `--delta` fact-line     = tag SEP fresh-field SEP id-field SEP display-field tag           = "pref" / "dec" / "fact" / "corr" SEP           = 2%x20                   ; exactly two ASCII spaces fresh-field   = "fresh=" verdict verdict       = "affirmed" / "unverified" / "contradicted" id-field      = "id=" 1*VCHAR           ; the fact id (a UUID); never contains whitespace display-field = "display=" json-string  ; an RFC 8259 string literal produced by ; JSON.stringify: double-quoted, with all inner ; quotes/backslashes/control characters escaped, ; so it can never contain a raw LF or a bare `"` Consumer parsing rules (token-goat or any other consumer): - An unknown/greater header version, missing binary, timeout, or total parse failure is treated as "no hints" -- fail-open to no-memory (Section 4). - An individual line not matching the grammar is dropped (and may be logged), never guessed at. - Field order is fixed. A consumer MAY parse a fact-line with the regex `^(pref|dec|fact|corr) {2}fresh=(affirmed|unverified|contradicted) {2}id=(\S+) {2}display=(".*")$` and `JSON.parse` the final capture group to recover `display`. - The decoded `display` string MUST be surfaced verbatim: the trust caveat is part of the payload, not something the consumer reconstructs (review S3). - `delta=1` on the header marks a response that deliberately omits facts the same session id was already sent *and* that do not match the current query (a fact matching the query is re-sent regardless). It appears only when the caller passed `--delta` with a session id: a consumer that did not ask for a delta never receives one, because a partial block is otherwise byte-indistinguishable from a complete one. Consumers parsing the header MAY match it with `^TGMEM\/(\d+)(?: {2}delta=1)?$`. Version policy: any change to line shape, field order, the separator, or the escaping of `display` -- and any addition to the closed `tag`/`verdict` sets, since consumers validate against them -- bumps the integer version. Consumers treat versions they don't know as "no hints". `footer-text` is the one part explicitly outside that set, along with the condition under which a footer-line appears at all. It is prose for a reader, a consumer is told not to parse it, and bumping the version to reword a sentence would cost every consumer *all* hints -- unknown version means no hints -- to protect a line nobody is allowed to depend on. TGMEM/1 (superseded default, still fully supported -- see `protocolVersion` below): every fact-line's `display` carries its own trailing `" — <follow-up command>"` CTA (e.g. `— mem show <id>`, `— verify; mem show <id>`, `— resolve via mem review`). No footer-line. TGMEM/2 (current default): this bumped because of two additive-but- grammar-changing facts -- `display` no longer carries a per-line CTA (bare caveated fact text only), and a response now ends with at most one `footer-line` summarizing the available follow-up commands once, instead of repeating one on every line: footer-line   = "footer" SEP footer-text footer-text   = clause *("; " clause) A footer-line is emitted when the response has anything to follow up on: at least one fact-line, results the caps did not send, results withheld from ground truth, or a configured embedding backend whose ranking fell back to text match alone (the clause says so, even with no fact-line). An empty response over an empty review queue with healthy ranking emits none. `footer-text` is prose assembled from those counts -- informational text, not something to `JSON.parse`, and deliberately outside the version-bump set above: its wording and the condition under which it appears are both free to change, because no consumer can parse it without violating that contract. What is pinned is that a footer-line, when present, is last. The counts are there because their absence is unfalsifiable from the wire. A capped payload is byte-indistinguishable from a complete one, and a response with no fact-lines is byte-indistinguishable from a project with no memory -- even when a review queue is filling every session behind it. See `footerLineFor` for the two measured cases. */
export const TGMEM_PROTOCOL_VERSION = 2;

/** Header line every hint-format response starts with, for the default protocol version. */
export const TGMEM_HEADER = `TGMEM/${TGMEM_PROTOCOL_VERSION}`;

/** Literal prefix of every footer-line, including its `SEP`. */
const FOOTER_PREFIX = "footer  ";

/** The clause naming how to inspect a fact-line. Exported because plain recall prints the same sentence (src/cli.ts) and the two surfaces were separately-maintained copies of one string. */
export const FOLLOW_UP_SHOW_DETAIL = "mem show <id> for detail";

/** The clause naming how to resolve facts held back from ground truth. Shared with plain recall for the same reason. */
export const FOLLOW_UP_REVIEW = "mem review to resolve contested/pending";

/** The footer-line for a response that has fact-lines and nothing else to disclose. Equal to `footerLineFor({ facts: 1, cut: 0, withheld: 0 })` -- pinned by a test so the constant and the composer cannot drift. */
export const TGMEM_FOOTER_LINE = `${FOOTER_PREFIX}${FOLLOW_UP_SHOW_DETAIL}`;

/** Composes the footer-line, or `undefined` when the response has nothing to say. Two failures this replaces, both measured against the built bundle: 1. **The review CTA was unconditional.** Every response carrying a fact-line advertised `mem review to resolve contested/pending`, including the overwhelmingly common case of a store with neither. A permanent CTA is not a signal -- a consumer that sees it on every call learns to ignore it, so it was loudest exactly where it meant nothing and indistinguishable from itself where it mattered. 2. **What was held back was never disclosed.** Six matching decisions emitted four lines and this footer, with nothing saying two were cut; a store with three pending and nothing active emitted a bare `TGMEM/2` -- byte-identical to a project with no memory at all. That second shape is the steady state wherever `mem init` wired the `Stop` hook, since the hook fills the review queue every session and this is the only surface that runs unprompted. So the counts travel with the payload, and the footer now appears whenever there is something to report -- including with zero fact-lines, which is the only way case 2 can be told from silence. An empty response with an empty queue still emits no footer: nothing withheld, nothing to follow up. */
function footerLineFor(counts: {
  readonly facts: number;
  readonly cut: number;
  readonly withheld: number;
  /** Ready-to-run `mem used ...` invocation, when this response is logged under a session id and actually emitted at least one fact-line -- see `usefulnessInvocation`. Threaded through as a pre-built clause, not a session id and a fact list, because the caller (`buildHintFormatUnsafe`) already knows whether `recordSurfaced` will write a row and this function has no business re-deriving that. */
  readonly usefulness?: string;
  /** True when this response carries a non-empty query that matched nothing -- no lexical hit, no embedding or usefulness signal either -- so every fact-line it does carry is filler the caps swept in by recency, not an answer to the query. Deliberately not derived from `matchedQuery` at this layer: that field is read off the pre-fusion BM25 map alone (`retrieve`, src/ retrieval.ts), so it reads `false` on every result of a query genuinely answered by embedding signal, and asserting "nothing matched" there would be false. `retrieve`'s own `zeroSignal` -- threaded out as `RetrieveOutcome.zeroSignal` -- is the only field that actually says "there was no signal to match against at all", which is what this clause needs to stay true. */
  readonly noQuerySignal?: boolean;
  /** True when a configured embedding backend failed during this retrieve, so the ranking below is text match alone; see `RetrieveOutcome.embeddingDegraded`. */
  readonly embeddingDegraded?: boolean;
  /** True when a backend is configured but the stored vectors were made by a different (or unrecorded) model, so embedding ranking was skipped for this non-empty query; see `planEmbeddingRanking`. */
  readonly embeddingVectorsIncomparable?: boolean;
}): string | undefined {
  const clauses: string[] = [];
  if (counts.facts > 0) {
    clauses.push(FOLLOW_UP_SHOW_DETAIL);
  }
  if (counts.cut > 0) {
    clauses.push(`${counts.cut} more in scope, not sent`);
  }
  if (counts.withheld > 0) {
    clauses.push(`${counts.withheld} withheld; ${FOLLOW_UP_REVIEW}`);
  }
  if (counts.usefulness !== undefined) {
    clauses.push(counts.usefulness);
  }
  if (counts.noQuerySignal === true) {
    clauses.push("no match for this query -- showing recent facts instead");
  }
  if (counts.embeddingDegraded === true) {
    clauses.push("embedding backend unavailable; ranked by text match only");
  }
  if (counts.embeddingVectorsIncomparable === true) {
    clauses.push("stored embedding vectors come from a different or unrecorded model; run mem embed --all; ranked by text match only");
  }
  return clauses.length > 0 ? `${FOOTER_PREFIX}${clauses.join("; ")}` : undefined;
}

/** Builds the `mem used ...` clause naming the session this response logs under and the fact ids it actually emitted, so the agent has something to copy rather than an id it was never shown a session for. `footer-text` is documented free prose outside the version-bump set (see the wire-grammar doc comment above `TGMEM_PROTOCOL_VERSION`) precisely so a clause like this can be added without bumping the version and orphaning every consumer that hasn't upgraded -- an unknown header version fails open to no hints at all, which would cost every fact-line to add one footer clause. */
function usefulnessInvocation(sessionId: string, factIds: readonly string[]): string {
  const clause = isWireSafeId(sessionId) ? ` --session-id ${sessionId}` : "";
  return `mark only the facts that informed the work: mem used ${factIds.join(" ")}${clause}`;
}

function tgmemHeaderFor(protocolVersion: number, delta = false): string {
  return delta ? `TGMEM/${protocolVersion}  delta=1` : `TGMEM/${protocolVersion}`;
}

/** Self-imposed soft time budget (ms) for a hint-format retrieval (design plan Section 4: the token-goat side applies its own ~150ms hard timeout around the whole subprocess call; this is mem's internal budget for the work it does, so it degrades gracefully well before that outer timeout would fire). Once exceeded, this module stops ranking and returns only the user's pinned reserve (the same `PINNED_RESERVE` selection the normal path makes) behind a footer-line saying in prose that the rest was cut for time, or just that footer-line when nothing is pinned. It does not return a smaller slice of the ranked facts: the line grammar is closed (an off-grammar line is dropped by a conforming consumer, and adding one bumps the version), so a reduced slice would be indistinguishable from a complete one, but the footer-line is free prose and can already say partial. Pins are the exception worth keeping because the user said they must always be present, and the footer-line is what keeps the response self-caveating. */
const RETRIEVAL_BUDGET_MS = 150;

/** Busy timeout (ms) for the bookkeeping write a timed-out run still makes: zero, so a store another writer holds fails that write at once instead of stalling the hook for the full store busy timeout. */
const TIMED_OUT_WRITE_BUSY_TIMEOUT_MS = 0;

/** Minimum budget handed to `retrieve()`'s own anchor-evaluation deadline, even if most of the soft budget is already spent. */
const MIN_ANCHOR_BUDGET_MS = 20;

/** Time held back from the anchor deadline for the CPU-only steps after the anchor loop: 25 ms is about twice the measured worst case (retrieve's result build and sort took 2.6 ms at 5000 facts, the seam's cap, format and recording tail 5-9 ms). */
export const POST_ANCHOR_RESERVE_MS = 25;

/** The least tail left after the anchor deadline when little time remains: the `MIN_ANCHOR_BUDGET_MS` floor is taken out of the reserve down to this much, never out of what is already gone. */
export const MIN_POST_ANCHOR_TAIL_MS = 10;

/** Turns the soft budget still unspent into the anchor deadline `retrieve()` gets: all of it but `POST_ANCHOR_RESERVE_MS`, floored at `MIN_ANCHOR_BUDGET_MS` only while `MIN_POST_ANCHOR_TAIL_MS` still fits. So anchors plus the tail never exceed what remains, for any remaining value. */
export function anchorBudgetFor(remainingMs: number): number {
  const remaining = Math.max(0, remainingMs);
  const floor = Math.min(MIN_ANCHOR_BUDGET_MS, Math.max(0, remaining - MIN_POST_ANCHOR_TAIL_MS));
  return Math.max(floor, remaining - POST_ANCHOR_RESERVE_MS);
}

/** Fraction of the *remaining* soft budget an embedding round trip may spend, and the floor below which it is not attempted at all. The soft budget is a promise to token-goat, and blowing it returns an empty hint set -- so a slow endpoint must degrade this path to BM25 well before it costs the whole response, not after. A share of what is left (rather than the flat `DEFAULT_EMBEDDING_TIMEOUT_MS` the CLI uses) is what makes that automatic: the later in the budget the request would start, the less of it the request is allowed to take, and under `MIN_EMBEDDING_BUDGET_MS` there is no longer enough time for a round trip to be worth attempting. Anchors, gating, and formatting all still have to happen afterwards. */
const EMBEDDING_BUDGET_SHARE = 0.4;
const MIN_EMBEDDING_BUDGET_MS = 20;

/** Kinds recalled aggressively (design plan P6): a miss lets the agent silently fall back to a wrong invented default (e.g. "uses npm" three months after a switch to pnpm), so these get a larger cap than historical, precision-biased kinds. */
const AGGRESSIVE_KINDS: ReadonlySet<FactKind> = new Set<FactKind>(["preference", "correction"]);
const AGGRESSIVE_CAP = 8;
const PRECISION_CAP = 4;

/** Minimum number of ranked results before the elbow (see {@link applyElbowCutoff}) is allowed to fire at all. Below this, a "largest drop" is not a signal -- with two or three results there is always exactly one biggest gap, and letting the elbow act on it would truncate almost every short list to its first entry, which is the "fires on noise" failure mode the elbow exists to avoid. */
const ELBOW_MIN_RESULTS = 4;

/** Minimum *relative* drop between two consecutive ranked scores for the elbow to treat it as the signal boundary rather than ordinary score noise. Relative, not absolute: the list this runs over is sorted on `retrieve()`'s fused score, whose scale has no fixed unit (raw BM25 alone, or an RRF value once an embedding/usefulness list joins it) -- a fixed absolute threshold tuned for one scale would misfire on the other. 0.4 was picked so a flat or near-flat distribution (the common case: a query whose terms appear identically across near-duplicate facts) never crosses it, while a fact that clearly stops matching still does. */
const ELBOW_MIN_RELATIVE_DROP = 0.4;

/** Cuts an already score-descending, already cap-limited list at its sharpest relative score drop, so a hint block ends where the ranked signal does rather than always filling every slot the caps allow. Reduction only: the caller already applied the authoritative per-kind cap before calling this, so the result can never exceed what the caller passed in, and {@link HINT_LINE_CEILING} stays the true upper bound regardless of whether the elbow fires. A flat or too-short distribution is left untouched -- see {@link ELBOW_MIN_RESULTS} and {@link ELBOW_MIN_RELATIVE_DROP} -- mirroring retrieval.ts's own discipline that an all-zero/no-signal ranking is excluded rather than trusted, since a cutoff that fires on noise would silently discard good context with no way for the agent reading the block to notice what it lost. */
function applyElbowCutoff(results: readonly RetrievedFact[]): readonly RetrievedFact[] {
  if (results.length < ELBOW_MIN_RESULTS) {
    return results;
  }
  let cutIndex = -1;
  let maxRelativeDrop = 0;
  for (let i = 0; i < results.length - 1; i += 1) {
    const current = results[i]?.score ?? 0;
    // A zero (or negative, defensively) score has no meaningful relative drop to the next entry -- dividing by it would either throw away the comparison or manufacture a 100% "drop" out of two ties, so these positions are simply not elbow candidates.
    if (current <= 0) {
      continue;
    }
    const relativeDrop = (current - (results[i + 1]?.score ?? 0)) / current;
    if (relativeDrop > maxRelativeDrop) {
      maxRelativeDrop = relativeDrop;
      cutIndex = i;
    }
  }
  if (cutIndex === -1 || maxRelativeDrop < ELBOW_MIN_RELATIVE_DROP) {
    return results;
  }
  return results.slice(0, cutIndex + 1);
}

/** Wire slots held for `status="pinned"` facts, taken off the top before the kind caps below see the ranked list at all. A pin is the one status whose whole meaning is "do not lose this", and until this reserve existed it bought a fact nothing on the surface that runs unprompted. `retrieve()` sorts pinned facts first *only in the zero-signal case* (src/retrieval.ts, and deliberately so -- letting a pin outrank a lexical match would make `mem pin` a ranking cheat code). The moment a query carries any signal, a pin is worth exactly zero: a hard user constraint that happens to share no terms with the current prompt ranks below twelve facts that do, and falls off the payload entirely. That is the failure this closes -- not a ranking preference, a floor. Pinned facts are what the user said must always be in context, so a fixed number of them always are. Two, not more: the reserve is subtracted from nothing, so every slot here widens the payload (2 + 8 + 4 = 14 lines at worst, against 12 before). Held to the smallest count that can carry a pin on its own terms, because the cost lands on every prompt of every session and the caps above were sized against a budget this sits on top of. A store with more pins than the reserve still ranks the rest normally through the caps; nothing is hidden, and the footer discloses the shortfall like any other cap. */
const PINNED_RESERVE = 2;

/** The most fact lines one `--hint-format` block can carry: the reserve plus both kind caps, since the three sets are disjoint by construction (`reserved`, then `contested` split by kind). Exported for `mem doctor`, which is the only place a user can find out that a store holding hundreds of active facts still sends at most this many per recall. That ceiling is invisible otherwise -- `mem list` shows everything, so a store whose useful facts sit outside the cap looks healthy right up to the point someone wonders why a fact they can see is never in context. Exporting the sum rather than the three parts keeps the arithmetic in one place: a doctor line that re-added the caps itself would silently drift the day one of them changes. */
export const HINT_LINE_CEILING = PINNED_RESERVE + AGGRESSIVE_CAP + PRECISION_CAP;

/** Wire slots held for pinned facts, exported for the `mem doctor` line that compares a store's pin count against it. */
export const HINT_PINNED_RESERVE = PINNED_RESERVE;

/** The recall limit this module passes to `retrieve()`, deliberately unbounded. `retrieve()` defaults to `DEFAULT_RECALL_LIMIT` (20) and applies it as a post-ranking slice of the non-withheld set (src/retrieval.ts). That slice lands *before* the kind-split below, so the split sees a top-20 rather than the full ranked list -- and a store whose top 20 all share one kind starves the other cap completely. Measured: 300 preferences + 200 decisions emitted 8 preference lines and zero decision lines, in a payload byte-indistinguishable from one saying this project has no decisions at all. The default limit could never bound this module's output anyway -- PINNED_RESERVE plus AGGRESSIVE_CAP plus PRECISION_CAP is 14, already under 20 -- so it only ever distorted composition. The caps above are what bounds the wire; the recall limit must not silently pre-empt them. Costs nothing: the limit is a slice applied after scoring and anchor evaluation have already run over every scoped fact. */
const HINT_FORMAT_RECALL_LIMIT = Number.MAX_SAFE_INTEGER;

/** Short wire-protocol tag for the leading column of a TGMEM line (distinct from the prose label embedded inside `display`, which retrieval.ts owns). */
const PROTOCOL_KIND_TAG: Record<FactKind, string> = {
  preference: "pref",
  decision: "dec",
  fact: "fact",
  correction: "corr",
};

export interface HintFormatOptions {
  /** Explicit project root anchors are evaluated against (design plan Section 3: never ambient cwd). */
  readonly root: string;
  /** Free-text query threaded straight through to `retrieve()`'s `RetrievalOptions.query`. An absent or empty query preserves the original recency-only behaviour exactly (all candidates tie at BM25 score 0, so the final sort falls through to `captured_at` descending) -- this is the path `SessionStart` uses and it must not change. */
  readonly query?: string | undefined;
  /** File paths (absolute, or relative to `root`) the caller is currently working with; matches `scope="path"` facts. */
  readonly contextFiles?: readonly string[] | undefined;
  /** Test/advanced override: explicit sqlite file path instead of the resolved mem home. */
  readonly dbPath?: string | undefined;
  /** Test override for "now", used for freshness/decay evaluation. */
  readonly now?: Date | undefined;
  /** Which TGMEM wire-format version to emit. Defaults to `TGMEM_PROTOCOL_VERSION` (2). `1` is fully supported for backward-compatible consumers (per-line CTA, no footer-line). Any value other than exactly `1` is treated as the default version -- this function never throws on a bad value. */
  readonly protocolVersion?: 1 | 2 | undefined;
  /** When `true`, sorts the emitted fact-lines by fact id (ascending) instead of the default relevance/recency order -- a deterministic, reproducible ordering for callers (tests, snapshot diffing) that need stable output across runs. Strictly additive: only changes ordering, never which facts are included or how caps are applied. */
  readonly stable?: boolean | undefined;
  /** Threaded straight through to `retrieve()`'s `RetrievalOptions.hintStyle` -- see retrieval.ts's doc comment. Defaults to `"full"`. */
  readonly hintStyle?: "full" | "terse" | undefined;
  /** Identifier of the consumer session this response is for (a hook's `session_id`). When set, the ids of the facts actually emitted are recorded in `recall_log` best-effort -- a failure to log never fails the recall -- so a later `delta` call for the same session can leave them out. `stable` has no bearing on this: it only reorders output. `facts.last_surfaced_at` is stamped for the emitted ids regardless of whether `sessionId` is set (only `recall_log` cares): a fact does not need a session id or a `recall_log` row to count as having been surfaced. Nothing is stamped when the budget blew (an empty response surfaced nothing). */
  readonly sessionId?: string | undefined;
  /** The model id from a SessionStart hook payload (`HookEnvelope.model`), written to `recall_log.model` for the rows this response logs. Absent on every other event, which stores null. */
  readonly model?: string | undefined;
  /** When `true`, omits every fact already logged as surfaced to `sessionId` *that does not match the current query* (retrieval score of exactly zero), and marks the header `delta=1`. A fact that scores non-zero is always sent, however many times this session has seen it: the host may have compacted it out of context since, and a genuine hit belongs in context every time it is asked for. A `status="pinned"` fact is never suppressed at all, whatever it scores -- see `PINNED_RESERVE`. Requires `sessionId`; the CLI enforces that pairing, and this function treats `delta` without a session id as a plain full response (it cannot know what was already sent). Applied before the per-kind caps, so a session drains the next-best unseen facts rather than receiving an empty block as soon as the top-ranked ones have all been sent once. The recall log itself still records every emitted fact: it is an audit of what was sent, and the decision to re-send lives here, not there. */
  readonly delta?: boolean | undefined;
  /** Test override for the soft time budget in {@link RETRIEVAL_BUDGET_MS}, in milliseconds. Budget exhaustion is wall-clock-driven, which makes it the one behaviour here a test cannot pin without control of the clock: a machine slow enough to blow the budget returns an empty hint set, so an assertion about *which* facts came back becomes an assertion about how busy the runner was. Passing a large value takes it out of the picture; passing 0 forces it, so the exhausted path can be tested on purpose rather than only by accident on a slow machine. */
  readonly retrievalBudgetMs?: number | undefined;
}

export interface HintFormatResult {
  /** `"TGMEM/<n>"` */
  readonly header: string;
  /** Fully formatted, ready-to-print lines, one per surfaced fact. */
  readonly lines: readonly string[];
  /** True if the soft time budget was exceeded, in which case `lines` holds at most the pinned reserve followed by a footer-line saying the rest was cut for time (TGMEM/2), or nothing at all (TGMEM/1, which has no footer-line to say so). The name is historical: it once selected a smaller set of caps, and now marks a response whose ranked facts were dropped for time; it exists for callers inside this process (the CLI logs against it), and on the wire the condition is carried by the footer-line. */
  readonly truncated: boolean;
  /** True when this response was filtered against the session's recall log (header carries `delta=1`). */
  readonly delta: boolean;
  /** How this run ended, for the hook outcome log: `ok`, `out-of-time` (the soft budget was exceeded, i.e. `truncated`), `store-unreadable`, or `internal-error`. */
  readonly outcome: HookOutcomeKind;
  /** Milliseconds this run took on the budget clock, whichever way it ended. */
  readonly elapsedMs: number;
  /** How many facts had their anchor check cut short by the retrieval time budget (reported as unverified); 0 when retrieval never ran. */
  readonly anchorBudgetHits: number;
}

/** Resolves the effective protocol version for a call: exactly `1` selects TGMEM/1; anything else (including `undefined`) is the current default. Never throws on a bad value -- fail-open. */
function resolveProtocolVersion(requested: 1 | 2 | undefined): 1 | 2 {
  return requested === 1 ? 1 : TGMEM_PROTOCOL_VERSION;
}

/** Raised when `openStorage` itself fails inside `buildHintFormatUnsafe` -- a permissions error, a WAL lock, a schema mismatch on a store an older or newer `mem` left behind. Kept distinct from every other throw in that function so `buildHintFormat`'s outer catch can tell "the store could not even be opened" apart from a downstream retrieval bug: the two need different footer text, and reporting a query bug as an unreadable store would send a caller chasing the wrong fault. */
class StorageUnreadableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageUnreadableError";
  }
}

/** The footer clause for a response whose store could not be opened at all. Points at `mem doctor` specifically because it runs the identical `openStorage` call this failed on, so it will fail too -- but unlike this seam, which must fail open onto a well-formed empty wire payload, `doctor` answers to a human on stderr and prints the real error instead of swallowing it. It is deliberately not `mem review` or any command that resolves something: none of them can act on a store nothing can open, and pointing at one that will only refuse is the failure this clause exists to not repeat. */
const STORE_UNREADABLE_CLAUSE = "store could not be read; mem doctor shows the underlying error";

/** The complete footer-line for a response whose store could not be opened. Exported, like `TGMEM_FOOTER_LINE`, so a test pins it against the composer instead of duplicating its bytes. */
export const STORE_UNREADABLE_FOOTER_LINE = `${FOOTER_PREFIX}${STORE_UNREADABLE_CLAUSE}`;

/** The footer clause for a response cut short by the retrieval time budget with no pinned fact to send. Says the hint set is empty because time ran out, not because facts did; the line grammar stays closed, but this prose is how the footer says a response is partial. `mem recall` runs with no budget at all, so it is the command that can actually show what this call ran out of time to send. */
const BUDGET_EXHAUSTED_CLAUSE = "hint set empty; retrieval ran out of its time budget, not out of facts -- mem recall shows them";

/** The complete footer-line for a budget-exhausted response that carries no pinned fact. Exported for the same reason as `STORE_UNREADABLE_FOOTER_LINE`. */
export const BUDGET_EXHAUSTED_FOOTER_LINE = `${FOOTER_PREFIX}${BUDGET_EXHAUSTED_CLAUSE}`;

/** The footer clause for a budget-exhausted response that still carries the pinned reserve: the fact-lines above it are the user's pins only, and every other fact was cut for time. */
const BUDGET_EXHAUSTED_PINNED_CLAUSE = "pinned facts only; retrieval ran out of its time budget and the rest was cut for time -- mem recall shows them";

/** The complete footer-line for a budget-exhausted response that carries the pinned reserve. Exported so a test pins the exact bytes. */
export const BUDGET_EXHAUSTED_PINNED_FOOTER_LINE = `${FOOTER_PREFIX}${BUDGET_EXHAUSTED_PINNED_CLAUSE}`;

/** The footer clause for a response whose store opened fine but some other step in retrieval threw. Unlike `STORE_UNREADABLE_CLAUSE`, `mem doctor` here is not re-running the call that failed -- it is a broader read-only health check (schema, embedding coverage, hint-budget projection) that can still surface a wrong count or a broken invariant even when `openStorage` itself succeeded. */
const INTERNAL_ERROR_CLAUSE = "hints unavailable; an internal error stopped retrieval -- mem doctor shows the store state";

/** The complete footer-line for an internal-failure response. Exported for the same reason as `STORE_UNREADABLE_FOOTER_LINE`. */
export const INTERNAL_ERROR_FOOTER_LINE = `${FOOTER_PREFIX}${INTERNAL_ERROR_CLAUSE}`;

/** Builds the `--hint-format` payload for `mem recall --hint-format`. Never throws: any internal failure resolves to an empty result so the caller's fail-open path has nothing to special-case. */
export async function buildHintFormat(options: HintFormatOptions): Promise<HintFormatResult> {
  const protocolVersion = resolveProtocolVersion(options.protocolVersion);
  const delta = options.delta === true && typeof options.sessionId === "string" && options.sessionId.length > 0;
  const header = tgmemHeaderFor(protocolVersion, delta);
  // Read once here and handed down, so the failure branches below report the same elapsed time the success path does; the success path reads the clock once more, after its bookkeeping write, to cover that write too.
  const start = budgetNow();
  try {
    const result = await buildHintFormatUnsafe(options, start);
    // Read after the bookkeeping write the run did, so the hook outcome log's elapsed time covers everything the hook spent rather than stopping at the retrieval.
    return { ...result, elapsedMs: budgetNow() - start };
  } catch (error) {
    if (error instanceof StorageUnreadableError) {
      logWarning(`hint-format could not open the store, returning an unreadable-store footer: ${error.message}`);
      // TGMEM/1 carries no footer-line at all (see the wire-format doc comment above), so an unreadable store on that version is silently identical to an empty one -- the same limitation the internal-failure branch below already accepts for the same reason.
      return {
        header,
        lines: protocolVersion === 2 ? [STORE_UNREADABLE_FOOTER_LINE] : [],
        truncated: false,
        delta,
        outcome: "store-unreadable",
        elapsedMs: budgetNow() - start,
        anchorBudgetHits: 0,
      };
    }
    logWarning(`hint-format failed internally, returning an internal-error footer: ${errorMessage(error)}`);
    // TGMEM/1 carries no footer-line at all (see the wire-format doc comment above), so an internal failure on that version is silently identical to an empty one -- the same limitation the unreadable-store branch above already accepts for the same reason.
    return {
      header,
      lines: protocolVersion === 2 ? [INTERNAL_ERROR_FOOTER_LINE] : [],
      truncated: false,
      delta,
      outcome: "internal-error",
      elapsedMs: budgetNow() - start,
      anchorBudgetHits: 0,
    };
  }
}

/** The `stable` ordering for every emitted fact-line, the time-out path's pins included: by fact id when `stable`, otherwise the order given. */
function inStableOrder(results: readonly RetrievedFact[], stable: boolean): RetrievedFact[] {
  return stable ? [...results].sort((a, b) => compareFactIds(a.fact.id, b.fact.id)) : [...results];
}

async function buildHintFormatUnsafe(options: HintFormatOptions, start: number): Promise<HintFormatResult> {
  // Anchor verdicts are memoized for the lifetime of the process, which is exactly one query for the `mem` CLI but unbounded for an embedder holding this module across calls -- there, a first-ever verdict would be served forever no matter what changed on disk. One logical hint-format query is the correct cache lifetime, so each call starts from a clean slate.
  clearAnchorCaches();
  const root = resolvePath(options.root);
  const contextFiles = (options.contextFiles ?? []).map((file) => resolvePath(root, file));
  const now = options.now ?? new Date();
  const protocolVersion = resolveProtocolVersion(options.protocolVersion);
  const stable = options.stable === true;
  const sessionId = typeof options.sessionId === "string" && options.sessionId.length > 0 ? options.sessionId : undefined;
  const delta = options.delta === true && sessionId !== undefined;

  // `openStorage`, not the bare `openDb`: this is a library seam an embedder can call against a database mem's CLI has never opened, and `openDb` alone does not guarantee the storage-owned columns (`epoch`, `status_changed_at`, `prior_status`) or the `sources`/`meta` tables exist. Reading a fact through a connection that skipped `ensureStorageSchema` worked only by accident of which columns this path happens to select today.
  const budgetMs = options.retrievalBudgetMs ?? RETRIEVAL_BUDGET_MS;
  let db: Database.Database;
  try {
    db = openStorage(options.dbPath ?? resolveDbPath());
  } catch (error) {
    // Distinguished from every other throw site below: a store that cannot even be opened (permissions, a WAL lock, a schema mismatch) is a different fact for `buildHintFormat`'s outer catch to report than a bug in the retrieval logic that follows. Reporting the wrong one here would tell a caller their store is fine when it is not open at all, or that it is unreadable when the real fault is downstream and `mem doctor` would show nothing wrong.
    throw new StorageUnreadableError(errorMessage(error));
  }
  let allFacts: Fact[];
  let alreadySurfaced: ReadonlySet<string> = new Set();
  let usefulness: ReadonlyMap<string, { surfaced: number; used: number }>;
  let heldIn: ReadonlyMap<string, { projects: number; hosts: number }>;
  let entityOverlap: ReadonlyMap<string, number>;
  let graphScores: ReadonlyMap<string, number>;
  let anchorCacheSnapshot: ReadonlyMap<string, { verdict: AnchorVerdict; witness: string | null }>;
  // Decided before the fact query, not after, because it decides the query's row shape: an embedding BLOB is a few kilobytes per fact, and pulling one store-wide inside a ~150ms budget for a signal that is switched off on every install without a configured endpoint is exactly the kind of cost that turns a healthy response into a truncated one. The share-of-remaining-budget rule is EMBEDDING_BUDGET_SHARE's; below MIN_EMBEDDING_BUDGET_MS there is no longer enough time for a round trip and the backend is not wired at all.
  const embeddingBudgetMs = Math.min(DEFAULT_EMBEDDING_TIMEOUT_MS, Math.floor((budgetMs - (budgetNow() - start)) * EMBEDDING_BUDGET_SHARE));
  let embeddingBackend: EmbeddingBackend | null;
  let embeddingVectorsIncomparable: boolean;
  try {
    // Silent either way: a stale-model store or an unreachable endpoint is a ranking-quality matter, and this seam's contract is to fail open rather than editorialize on a wire protocol. The unrecorded-vector check is passed here too, not skipped for budget: `mem recall` and this path must reach the same ranking decision about the same store, and this seam's hand-maintained divergences from the rest of the CLI are exactly how three columns went missing from its SELECT. The cost is one `SELECT COUNT(*)` on the connection already open, and only when no model is recorded at all -- cheaper than `getUsefulnessCounts` a few lines below, which this budget already affords.
    const recordedMeta = getEmbeddingMeta(db) ?? null;
    const embeddingPlan =
      embeddingBudgetMs >= MIN_EMBEDDING_BUDGET_MS
        ? planEmbeddingRanking(recordedMeta, process.env, { timeoutMs: embeddingBudgetMs }, recordedMeta === null && countEmbeddedFacts(db) > 0)
        : null;
    embeddingBackend = embeddingPlan?.backend ?? null;
    embeddingVectorsIncomparable = embeddingPlan !== null && embeddingPlan.incomparable !== null;
    allFacts = queryAllFacts(db, embeddingBackend !== null);
    // One grouped query on the connection already open, not a second `openStorage`: this path runs inside a ~150ms hard budget and a second WAL open plus schema migration is the kind of cost that turns a healthy response into a truncated one.
    usefulness = getUsefulnessCounts(db);
    // One grouped query on the same connection and budget; re-keyed from text hash to the fact ids that display it, anchorless preferences only (the one case whose line says only "unverified").
    const heldByHash = getHeldInCounts(db);
    heldIn = new Map(
      allFacts.flatMap((fact): Array<[string, { projects: number; hosts: number }]> => {
        const held = fact.kind === "preference" && fact.anchor === null ? heldByHash.get(hashFactText(fact.text)) : undefined;
        return held === undefined ? [] : [[fact.id, held]];
      })
    );
    // On the same open connection, for the same budget reason. One indexed lookup per identifier in the query and none at all when it has none, so the ~150ms budget is safe: this is the path where the ranking matters most, since an agent gets one shot at the context it is handed and never sees the facts that ranked below the cap.
    entityOverlap = getEntityOverlapForQuery(db, options.query ?? "");
    // Bounded by `entityOverlap` itself: `getGraphScoresForQuery` returns empty immediately for a query naming no entity (the common case, since `entityOverlap` above already paid for that check), and a query that *does* name something walks at most two hops of grouped, indexed queries -- no per-fact loop, on the connection already open, within this same ~150ms budget.
    graphScores = entityOverlap.size > 0 ? getGraphScoresForQuery(db, options.query ?? "", {}, entityOverlap) : new Map();
    if (delta) {
      alreadySurfaced = listSurfacedFactIds(db, sessionId);
    }
    // One indexed lookup per evaluation root (`root` is a primary-key prefix) on the connection already open, for the same reason as every other read in this block: `retrieve()` below must not hold a DB handle across its embedding round trip, so whatever `anchor_cache` already knows has to be read now or not at all. Keyed on `anchorRootsFor` rather than `root` alone -- this is the hook path, so the monorepo case it covers (a `path` fact reached from the repository root, evaluated against its own `captureRoot`) is the common one here, not an edge.
    anchorCacheSnapshot = prefetchAnchorCache(db, anchorRootsFor(allFacts, root));
  } finally {
    db.close();
  }

  const scoped = allFacts.filter((fact) => isInScope(fact, root, contextFiles));

  // Disconnected from storage by construction (see {@link BufferedAnchorCacheStore}): `retrieve()` below can read and write anchor verdicts through it without ever touching SQLite, so the connection this block already closed does not need to stay open for anchor evaluation to get the persistent-cache benefit.
  const anchorCacheStore = createBufferedAnchorCacheStore(anchorCacheSnapshot);

  const anchorTimeBudgetMs = anchorBudgetFor(budgetMs - (budgetNow() - start));
  const { results, withheldCount, zeroSignal, embeddingDegraded, anchorBudgetHits, readTimeHolds } = await retrieve(scoped, {
    query: options.query ?? "",
    root,
    poolIsInScope: true,
    hintFormat: true,
    limit: HINT_FORMAT_RECALL_LIMIT,
    anchorCacheStore,
    // The `UserPromptSubmit` hook path (`mem recall --hint-format --hook-stdin`) sends every user prompt through here as `query` -- the same screen-before-send invariant `retrieve()` applies to that query has to see this project's own `.mem/allowlist`, not an empty one.
    secretAllowlist: loadAllowlist(root),
    now,
    anchorTimeBudgetMs,
    // TGMEM/2 drops the per-line CTA in favor of one shared footer line (see the grammar doc comment above); TGMEM/1 keeps its original per-line CTA verbatim.
    includeDisplayCta: protocolVersion === 1,
    // Past `mem used` confirmations, fused as a third RRF rank list. Note this changes the meaning of a zero score for the `--delta` filter below only in the direction that filter already tolerates from the embedding list: once any auxiliary list is non-empty, fusion runs and no ranked fact scores exactly 0, so a store with usefulness data suppresses less rather than suppressing something it should have re-sent. On a store nobody has run `mem used` against -- every install until someone does -- the list is empty and the scores are unchanged.
    usefulness,
    ...(heldIn.size > 0 ? { heldIn } : {}),
    // The signal BM25 structurally cannot carry: stemming reduces `src/retrieval.ts` to `src`/`retriev`/`ts`, so a fact naming that file scored no higher than one merely using those three words. Empty whenever the query names no identifier, so it cannot vote on a query it has no signal for.
    ...(entityOverlap.size > 0 ? { entityOverlap } : {}),
    // Fourth RRF rank list, fused only when non-empty (see `RetrievalOptions.graphScores`): absent on every query that names no entity, which keeps ranking byte-identical to today for the common case this budget exists to protect.
    ...(graphScores.size > 0 ? { graphScores } : {}),
    ...(embeddingBackend !== null ? { embeddingBackend, embeddingTimeoutMs: embeddingBudgetMs } : {}),
    ...(options.hintStyle !== undefined ? { hintStyle: options.hintStyle } : {}),
  });

  const recordEmission = (factIds: readonly string[], openOptions: OpenDbOptions = {}): void => {
    const holds = scoped.filter((fact) => readTimeHolds.includes(fact.id));
    if (sessionId !== undefined) {
      // Logs to `recall_log` and stamps `facts.last_surfaced_at` together, in one transaction. `stable` is deliberately not consulted here: it is an output-ordering override, and a fact emitted under it was emitted -- suppressing the log would make `--delta` repeat facts the consumer already holds and make `mem used` report them as never surfaced.
      recordSurfaced(options.dbPath ?? resolveDbPath(), sessionId, factIds, now, anchorCacheStore.buffer, openOptions, holds, options.model);
    } else {
      // No session id to log a `recall_log` row against: still stamp the durable mark so stale-supersede never treats an emitted fact as never-surfaced.
      markSurfaced(options.dbPath ?? resolveDbPath(), factIds, now, anchorCacheStore.buffer, openOptions, holds);
    }
  };

  const elapsed = budgetNow() - start;
  // `>=`, not `>`: a budget of N milliseconds is the time available, so having consumed all of it is already an overrun. The strict `>` made a zero budget mean "no budget, unless the work happened to finish inside a single millisecond" -- on a fast machine a 10-fact anchor-free retrieval does exactly that, `elapsed` reads 0, and `0 > 0` reported a healthy response from a caller that had allotted no time at all. That is not a rounding detail: it made the one deterministic handle callers have on this path (pass 0, get the exhausted contract) depend on the runner's clock, which is how it surfaced -- as an intermittent Linux-only CI failure of the very test written to pin the degradation contract "rather than inferred from a flake".
  const truncated = elapsed >= budgetMs;
  if (truncated) {
    // Only the pinned reserve, not a smaller slice of the ranked facts: see RETRIEVAL_BUDGET_MS. The footer-line is what tells the consumer the rest was cut, so a response that carries pins always carries it; TGMEM/1 has no footer-line to say so, which is why it stays empty there.
    logWarning(`hint-format exceeded its ${budgetMs}ms soft budget (took ${elapsed}ms); returning a budget-exhausted footer`);
    const pins = protocolVersion === 2 ? wireSafeOnly(inStableOrder(pinnedReserveOf(results), stable)) : [];
    // With no pin this records no fact ids, so nothing is marked surfaced, but the anchor verdicts this run already computed (cut-short ones never reach the buffer) are kept for the next run instead of paid for twice. The budget is already spent, so this write must not queue behind another writer: with no wait a locked store fails the write at once, `recordSurfaced`/`markSurfaced` swallow that, and the unflushed verdicts are simply recomputed next run.
    recordEmission(pins.map((result) => result.fact.id), { busyTimeoutMs: TIMED_OUT_WRITE_BUSY_TIMEOUT_MS });
    // TGMEM/1 carries no footer-line at all (see the wire-format doc comment above), so budget exhaustion on that version is silently identical to an empty one -- the same limitation the other two failure branches in this file already accept for the same reason.
    return {
      header: tgmemHeaderFor(protocolVersion, delta),
      lines:
        protocolVersion !== 2
          ? []
          : pins.length > 0
            ? [...pins.map(formatLine), BUDGET_EXHAUSTED_PINNED_FOOTER_LINE]
            : [BUDGET_EXHAUSTED_FOOTER_LINE],
      truncated: true,
      delta,
      outcome: "out-of-time",
      elapsedMs: elapsed,
      anchorBudgetHits,
    };
  }

  // Delta filtering happens before the caps (see `HintFormatOptions.delta`): the caps then select from what the session has not seen, so a repeat call surfaces the next-best facts instead of an empty block as soon as the top-ranked ones have all been sent once. "Already sent" suppresses a fact only while it does not match the current query. "Sent" and "still in the agent's context" part ways over a long session -- the host compacts, and a fact surfaced as filler on prompt 1 (swept in by the caps because nothing matched) and evicted since would otherwise never be re-sent when it becomes the exact answer on prompt 9. A genuine hit therefore always re-sends, however often it was sent before; filler -- exactly the set that matched nothing -- stays suppressed, and a query-less call (the SessionStart recency dump) matches nothing at all, so it remains fully suppressible. `queryEvidence` (any signal the query produced for the fact: lexical, entity, graph, or a top embedding hit) rather than the lexical-only `matchedQuery`, so a fact reached only by embedding or entity overlap is re-sent too. And not `score !== 0`: the two agree only while BM25 is the sole rank list. Turning on usefulness feedback or an embedding backend makes retrieval fuse via RRF, which floors every ranked fact above zero -- so the old predicate would have quietly declared every filler fact a match and disabled delta suppression store-wide, with no test failing to say so. A pinned fact is exempt from suppression outright, for the reason stated one paragraph up and with more force: the compaction argument that re-sends a genuine hit applies to a standing constraint every time, since a pin is precisely the fact whose absence from context the user said they will not accept. Suppressing it after one send would make PINNED_RESERVE a first-prompt-only guarantee, which is not a guarantee.
  const unseen = delta
    ? results.filter((result) => isPinned(result) || result.queryEvidence || !alreadySurfaced.has(result.fact.id))
    : results;

  // The reserve is taken before the kind caps see the list, and the reserved facts are then removed from what the caps rank -- otherwise a pinned preference would consume one of its own eight aggressive slots and the reserve would guarantee nothing it did not already have.
  const reserved = pinnedReserveOf(unseen);
  const reservedIds = new Set(reserved.map((result) => result.fact.id));
  const contested = unseen.filter((result) => !reservedIds.has(result.fact.id));
  // The elbow runs after the cap slice, not before: it can only shrink what the cap already authorized, never widen the pool it is choosing from. Applied per kind group, not to the two concatenated, because `aggressive` and `precision` are independently ranked pools (the caps exist precisely so one pool's scores don't compete with the other's) -- merging them first would let a legitimate precision-kind score gap get compared against an unrelated aggressive-kind one.
  const aggressive = applyElbowCutoff(contested.filter((result) => AGGRESSIVE_KINDS.has(result.fact.kind)).slice(0, AGGRESSIVE_CAP));
  const precision = applyElbowCutoff(contested.filter((result) => !AGGRESSIVE_KINDS.has(result.fact.kind)).slice(0, PRECISION_CAP));

  const ordered = inStableOrder([...reserved, ...aggressive, ...precision], stable);

  const emittable = wireSafeOnly(ordered);

  const lines = emittable.map(formatLine);
  const emittedIds = emittable.map((result) => result.fact.id);
  // Only when a `recall_log` row will actually exist to mark: `recordSurfaced` below is a no-op on an empty id list even when `sessionId` is set, and printing an invocation for a row that was never written would earn the exact "was never surfaced in session ... -- nothing to mark" reply this fix exists to stop producing.
  const usefulnessClause = sessionId !== undefined && emittedIds.length > 0 ? usefulnessInvocation(sessionId, emittedIds) : undefined;
  // A non-empty query, zero signal to rank it against, not one result actually matched it lexically, and at least one fact-line actually going out: the claim this clause makes is "the facts below are filler, not a match", which is false to assert over an empty payload -- a delta call that suppressed every filler fact as already-sent, or a query matching only withheld (pending/contested) facts, has nothing for "showing recent facts instead" to describe. `results`, not `unseen`, for the zero-signal/matchedQuery checks: that claim is about what `retrieve` found or didn't, not about what the delta filter went on to keep.
  const noQuerySignal =
    (options.query ?? "").length > 0 && zeroSignal && !results.some((result) => result.matchedQuery) && emittable.length > 0;
  // `unseen`, not `results`: a fact the caps dropped was withheld from this payload, but one the delta filter dropped was already sent and the consumer still has it. Counting the latter as "not sent" would report a shortfall that does not exist on a `--delta` call.
  const footer =
    protocolVersion === 2
      ? footerLineFor({
          facts: emittable.length,
          cut: unseen.length - emittable.length,
          withheld: withheldCount,
          ...(usefulnessClause !== undefined ? { usefulness: usefulnessClause } : {}),
          ...(noQuerySignal ? { noQuerySignal } : {}),
          ...(embeddingDegraded ? { embeddingDegraded } : {}),
          ...(embeddingVectorsIncomparable && (options.query ?? "").trim().length > 0 ? { embeddingVectorsIncomparable } : {}),
        })
      : undefined;
  if (footer !== undefined) {
    lines.push(footer);
  }

  recordEmission(emittedIds);

  return { header: tgmemHeaderFor(protocolVersion, delta), lines, truncated, delta, outcome: "ok", elapsedMs: elapsed, anchorBudgetHits };
}

/** Best-effort write of the emitted fact ids to `recall_log`, plus a flush of any anchor verdicts `retrieve()` computed this query (`anchorVerdicts`, drained from the disconnected store built above) -- on the same connection, not a second `openStorage`, for the same reason the pre-retrieve reads share one. Any failure -- a read-only store, a locked database, a schema this build does not expect -- is logged to stderr and otherwise ignored: the recall already succeeded, and a bookkeeping failure must not turn it into a failure. */
function recordSurfaced(
  dbPath: string,
  sessionId: string,
  factIds: readonly string[],
  now: Date,
  anchorVerdicts: ReadonlyMap<string, BufferedAnchorVerdict>,
  openOptions: OpenDbOptions,
  holds: readonly Fact[],
  model?: string
): void {
  if (factIds.length === 0 && anchorVerdicts.size === 0 && holds.length === 0) {
    return;
  }
  try {
    const db = openStorage(dbPath, openOptions);
    try {
      insertRecallLog(db, sessionId, factIds, now.toISOString(), model ?? null);
      persistAnchorVerdicts(db, anchorVerdicts);
      for (const fact of holds) {
        recordReadTimeHold(db, fact);
      }
    } finally {
      db.close();
    }
  } catch (error) {
    logWarning(`could not record surfaced facts for session ${JSON.stringify(sessionId)}: ${errorMessage(error)}`);
  }
}

/** Best-effort stamp of `facts.last_surfaced_at` for the emitted fact ids, plus the same anchor verdict flush as `recordSurfaced` -- used when there is no session id to log against. Same fail-open contract as `recordSurfaced`: a bookkeeping failure must not turn a successful recall into one. */
function markSurfaced(
  dbPath: string,
  factIds: readonly string[],
  now: Date,
  anchorVerdicts: ReadonlyMap<string, BufferedAnchorVerdict>,
  openOptions: OpenDbOptions,
  holds: readonly Fact[]
): void {
  if (factIds.length === 0 && anchorVerdicts.size === 0 && holds.length === 0) {
    return;
  }
  try {
    const db = openStorage(dbPath, openOptions);
    try {
      markFactsSurfaced(db, factIds, now.toISOString());
      persistAnchorVerdicts(db, anchorVerdicts);
      for (const fact of holds) {
        recordReadTimeHold(db, fact);
      }
    } finally {
      db.close();
    }
  } catch (error) {
    logWarning(`could not mark facts surfaced: ${errorMessage(error)}`);
  }
}

interface RawFactRow {
  readonly id: string;
  readonly text: string;
  readonly kind: FactKind;
  readonly subject: string | null;
  readonly value: string | null;
  readonly scope: Fact["scope"];
  readonly scopeRoot: string | null;
  readonly scopeRepo: string | null;
  readonly captureRoot: string | null;
  readonly source_type: Fact["source_type"];
  readonly source_ref: string | null;
  readonly why: string | null;
  readonly captured_at: string;
  readonly anchor: string | null;
  readonly status: Fact["status"];
  readonly confidence: number;
  readonly prior_status: Fact["status"] | null;
  readonly held_by: string | null;
  readonly codified_by: string | null;
  readonly embedding?: Buffer | null;
}

/** Every fact in the store, as `Fact`s. `withEmbeddings` is off unless an embedding backend was actually resolved: the BLOB column is kilobytes per row and this path reads the whole table under a ~150ms budget, so it is selected only when something is going to compare it. With it off, every fact carries `embedding: null` and retrieval's embedding list stays empty -- which is the behaviour that shipped before a backend existed at all. */
function queryAllFacts(db: ReturnType<typeof openStorage>, withEmbeddings = false): Fact[] {
  const rows = db
    .prepare<
      [],
      RawFactRow
    >(
      // `prior_status` is not decoration here: `resolveContradictions` reinstates a fact whose rival is gone and restores `prior_status` when that fact was `pinned` before it was contested. Selecting without the column made every reinstatement in the hint path land on `active`, quietly stripping a pinned fact of its decay exemption on the one surface another tool consumes programmatically. `scope_repo` had the same defect once already fixed here: omitting it left every project fact invisible to a second clone or worktree of the same repository, because `isInScope` falls back to `identityMatches(undefined, root)`, which is always false. General rule: any `facts` column that a reader downstream of this function depends on -- directly or through a helper like `isInScope` or `resolveContradictions` -- must be added to this SELECT, or it silently reads as absent on this path only, with the CLI's own SELECT (storage.ts) unaffected.
      `SELECT id, text, kind, subject, value, scope, scope_root as scopeRoot, scope_repo as scopeRepo,
              capture_root as captureRoot, source_type, source_ref, why, captured_at, anchor, status, confidence,
              prior_status, held_by, codified_by${withEmbeddings ? ", embedding" : ""}
       FROM facts`
    )
    .all();
  return rows.map(toFact);
}

function toFact(row: RawFactRow): Fact {
  return {
    id: row.id,
    text: row.text,
    kind: row.kind,
    subject: row.subject,
    value: row.value,
    scope: row.scope,
    scopeRoot: row.scopeRoot,
    scopeRepo: row.scopeRepo,
    captureRoot: row.captureRoot,
    source_type: row.source_type,
    source_ref: row.source_ref,
    why: row.why,
    captured_at: row.captured_at,
    anchor: row.anchor,
    status: row.status,
    confidence: row.confidence,
    prior_status: row.prior_status,
    held_by: row.held_by,
    codified_by: row.codified_by,
    embedding: row.embedding === undefined || row.embedding === null ? null : unpackEmbedding(row.embedding),
  };
}

function isInScope(fact: Fact, root: string, contextFiles: readonly string[]): boolean {
  if (fact.scope === "global") {
    return true;
  }
  const scopeRootRaw = fact.scopeRoot ?? null;
  if (scopeRootRaw === null || scopeRootRaw.trim().length === 0) {
    // A project/path-scoped fact with no binding can never be resolved against a caller's root -- exclude rather than guess (fails toward under-recall, the safe direction). An empty/whitespace-only string is treated the same as null here to match isBoundToRoot's rule (retrieval.ts) -- otherwise resolvePath("") resolves to process.cwd(), which put a scope="project" fact with scopeRoot: "" in scope for every project whose --root happened to equal the caller's cwd.
    return false;
  }
  const scopeRoot = normalizePath(resolvePath(scopeRootRaw));

  if (fact.scope === "project") {
    // Mirrors projectIdentity.ts's isBoundToRoot: path binding first, repo identity as a widening.
    return normalizePath(root) === scopeRoot || identityMatches(fact.scopeRepo, root);
  }

  // scope === "path"
  if (contextFiles.length === 0) {
    // No caller has ever supplied context files here: every hook/command `mem init` installs calls `mem recall --hint-format --root <dir>` with no `--context-files`, so this branch was the only one ever exercised and it always excluded path-scoped facts -- structurally undeliverable to the one consumer that exists. Fall back to isBoundToRoot's rule (projectIdentity.ts): in scope when the fact's file sits at or under the caller's root. A caller that *does* pass context files keeps the narrower, more precise match below -- it told mem what it is looking at.
    return isInsideOrEqual(scopeRoot, normalizePath(root));
  }
  return contextFiles.some((file) => {
    const normalizedFile = normalizePath(file);
    return isInsideOrEqual(normalizedFile, scopeRoot);
  });
}

/** Whether `id` can occupy the unquoted `id=` field without being able to forge a line. `display` is JSON-encoded, so a newline or quote inside it cannot break the consumer's parse. `id` cannot be given the same treatment: the consumer reads it back out as a bare token to hand to `mem show`, so quoting it would be a breaking change to the published TGMEM wire contract. The emitter guarantees the property structurally instead -- one run of characters containing no whitespace and no control character, which is exactly what "cannot forge a second line" means here. Every id mem itself writes is a `randomUUID`, and `import --from-json` validates imported ids against `ID_PREFIX_PATTERN`, so no supported path can produce an unsafe id. This is the emitter declining to trust a database it did not write: one from a pre-0.2.2 version, or edited by hand. Deliberately weaker than `ID_PREFIX_PATTERN`: addressability is storage's and import's boundary to enforce, and an id that is merely unusual should still surface rather than vanish silently. */
function isWireSafeId(id: string): boolean {
  if (id.length === 0 || /\s/u.test(id)) {
    return false;
  }
  for (const ch of id) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

/** Whether a result holds a user pin, the predicate both `PINNED_RESERVE` and the delta exemption key on. One function rather than two inline `=== "pinned"` comparisons so the two can never disagree about what a pin is -- a reserve that admitted a status the delta filter still suppressed would hand out a slot and then drop the fact that was meant to fill it. */
function isPinned(result: RetrievedFact): boolean {
  return result.fact.status === "pinned";
}

/** The pinned reserve: the first `PINNED_RESERVE` pins of a ranked list. One function for the normal path and the time-out path, so the two can never select different pins. */
function pinnedReserveOf(results: readonly RetrievedFact[]): RetrievedFact[] {
  return results.filter(isPinned).slice(0, PINNED_RESERVE);
}

/** Drops, with a warning, any fact whose id cannot be written into a TGMEM line. Shared by the normal and the time-out path so both refuse the same ids. */
function wireSafeOnly(results: readonly RetrievedFact[]): RetrievedFact[] {
  return results.filter((result) => {
    if (isWireSafeId(result.fact.id)) {
      return true;
    }
    logWarning(`dropped a fact whose id is not wire-safe for the TGMEM line format: ${JSON.stringify(result.fact.id)}`);
    return false;
  });
}

function formatLine(result: RetrievedFact): string {
  const tag = PROTOCOL_KIND_TAG[result.fact.kind];
  // JSON.stringify both quotes and escapes the display string, guaranteeing the emitted line is machine-parseable (design plan Section 4: "A malformed individual line is dropped and logged" on the consumer side -- this producer never hands out a line that could become malformed).
  return `${tag}  fresh=${verdictLabel(result.freshness)}  id=${result.fact.id}  display=${escapeJsonCodePoints(JSON.stringify(result.display))}`;
}

function verdictLabel(verdict: AnchorVerdict): AnchorVerdict {
  return verdict;
}

function logWarning(message: string): void {
  console.warn(`[mem] ${message}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
