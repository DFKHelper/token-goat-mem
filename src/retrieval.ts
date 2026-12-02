/** Hybrid retrieval (design plan Section 3 "Retrieval", P8, review S10). Pipeline: BM25 lexical search always runs (a small in-process implementation, no external search engine dependency). Embedding search is optional and pluggable — a caller may inject an `EmbeddingBackend` (or a lazy loader for one); if none is given, or the injected backend fails or times out, embedding search is skipped entirely and the BM25 ranking stands alone. When both signals are available they are fused via Reciprocal Rank Fusion (RRF). This module never imports or dynamically loads any concrete embedding package itself — mem is local-only and zero-network by default (P7, Section 3), so owning backend discovery here would risk a network-capable dependency being pulled in implicitly. Instead, `EmbeddingBackend` is a narrow interface a caller plugs in; this module only ever calls into an already-resolved (or explicitly lazy) backend under a hard timeout. src/embeddings.ts supplies mem's own backend, and builds one only when the user has explicitly configured an endpoint. After ranking, every candidate goes through a correctness gate (P1/P3/P4/P8) before it can be surfaced: 1. Contradiction re-check (contradiction.ts) — recomputed fresh against the live candidate pool, never trusting a possibly-stale `status` column alone. 2. Freshness re-check (anchors.ts) — the fact's anchor is re-evaluated against `root` right now. 3. Two-gate trust classification (P8) — relevance (from ranking) decides what is considered; trust (provenance x freshness x contradiction x, for preferences, age-decay) decides how it may be surfaced: ground-truth, hint-to-verify, or withheld. 4. A self-caveating `display` string is generated per fact so a consumer can never present a hint as unconditional truth by accident (S3) — the caveat travels with the payload. */

import { resolve as resolvePath } from "node:path";

import { evaluateAnchor, isExistingDirectory, setUnverifiedReason, type AnchorCacheStore, type AnchorVerdict, type UnverifiedReason, type UnverifiedReasonOut } from "./anchors.js";
import { budgetNow } from "./budgetClock.js";
import { armBudgetTimer } from "./budgetTimer.js";
import { screenForSecrets } from "./capture.js";
import { isUnapprovedDerived, releaseLapsedHoldsIn, resolveContradictions, scopeShadowedIds } from "./contradiction.js";
import { liveStatusFor } from "./eligibility.js";
import { isInsideOrEqual, normalizePath } from "./pathUtils.js";
import { identityMatches, isBoundToRoot } from "./projectIdentity.js";
import { ageInDays } from "./timeUtils.js";
import type { Fact, FactKind, FactScope, FactStatus } from "./types.js";

/** An embedding backend, injected by the caller. `embed` may be sync or async. Whether a given backend honors mem's zero-network default is a property of what the caller chooses to inject, not something this module can enforce. src/embeddings.ts is the one implementation mem ships: an OpenAI-compatible HTTP backend that exists only when the user points `TOKEN_GOAT_MEM_EMBED_URL` at an endpoint (a localhost model server keeps the zero-network property intact). It is still injected through this interface -- lazy, optional, timeout-bounded, and never imported by this module, so an unconfigured install ranks on BM25 alone with no code path that could open a socket. That fail-open behavior is enforced by tests/unit/retrieval.test.ts. */
export interface EmbeddingBackend {
  embed(text: string): Promise<Float32Array> | Float32Array;
}

/** A lazy loader for an embedding backend. Invoked at most once per `retrieve` call. */
export type EmbeddingBackendLoader = () => Promise<EmbeddingBackend | null> | EmbeddingBackend | null;

export type TrustLevel = "ground-truth" | "hint" | "withheld";

/** Contradiction outcome re-derived at read time (never taken on faith from a stored status alone). */
export type ContradictionOutcome = "none" | "superseded" | "contested";

export interface RetrievalOptions {
  /** Free-text query. Pass `""` to browse/filter without lexical ranking (all candidates tie at score 0). */
  readonly query: string;
  /** Explicit project root anchors are evaluated against (Section 3 — never ambient cwd). */
  readonly root: string;
  readonly kind?: FactKind;
  readonly subject?: string;
  readonly scope?: FactScope;
  /** Exclude facts captured more than this many days ago. */
  readonly ageDays?: number;
  /** Exclusive lower bound on `Fact.epoch` -- the backing filter for `mem recall --since-epoch <n>`. Deliberately applied here rather than in the caller's SQL. `retrieve` resolves contradictions across its whole input pool *before* any filter runs, so a pre-filtered pool is a partial pool -- and `resolveContradictions`'s reinstatement pass reads the absence of a rival as "nothing is left to contest this fact" and un-contests it. Filtering by epoch in SQL therefore let a genuinely contested fact whose rival fell outside the epoch window surface as ordinary ground truth, silently defeating the withholding gate. Every other filter already lives here for this reason; epoch was the lone outlier because it was the only one the caller could express in SQL. */
  readonly epochAfter?: number;
  /** When true, drop facts whose scope binding does not resolve to {@link root} -- a `project` fact belonging to a different project, or a `path` fact bound outside this tree. `global` facts always survive. Defaults to `false`, which is the store-wide behaviour every existing caller relies on. This is a filter, not a pre-selection, for the reason spelled out on {@link epochAfter}: narrowing the pool before `retrieve` runs hides a fact's rival from `resolveContradictions`, whose reinstatement pass then reads that absence as "nothing contests this" and surfaces a genuinely contested fact as clean ground truth. Scope-binding is exactly the filter most likely to separate two rivals (a contradiction is keyed on subject + scope, so rivals routinely differ by scopeRoot), so applying it early would defeat the withholding gate on precisely the facts it exists to catch. */
  readonly restrictToRoot?: boolean;
  /** Declares that the `facts` handed to `retrieve` were already narrowed to this caller's scope (the hint seam's `isInScope` pre-filter), so scope-specificity shadowing can run over them as-is. `restrictToRoot` implies the same thing by filtering the pool itself; with neither, `retrieve` cannot tell which facts apply here and does no shadowing. */
  readonly poolIsInScope?: boolean;
  /** Cap on the number of results returned, applied after ranking and gating. */
  readonly limit?: number;
  /** When true, drop every `trust === "withheld"` result (contested/pending/anchor-contradicted) — the `--hint-format` contract (Section 4). */
  readonly hintFormat?: boolean;
  /** Injectable clock, for deterministic freshness/decay tests. Defaults to `new Date()`. */
  readonly now?: Date;
  /** Optional pluggable embedding backend or lazy loader for one. Omitted = BM25-only. */
  readonly embeddingBackend?: EmbeddingBackend | EmbeddingBackendLoader;
  /** Hard budget for loading/calling the embedding backend. Default `DEFAULT_EMBEDDING_TIMEOUT_MS`. */
  readonly embeddingTimeoutMs?: number;
  /** `.mem/allowlist` entries (see capture.ts's `loadAllowlist`/`screenForSecrets`), used to decide whether the query itself is safe to send to an embedding endpoint. A query that trips secret screening skips dense ranking entirely -- BM25 still runs and results still return -- mirroring the capture-side invariant that text failing screening is never handed to an endpoint. Omitted = empty allowlist (screening still runs, just with no exemptions). */
  readonly secretAllowlist?: readonly string[];
  /** Hard overall budget for anchor re-evaluation across all candidates. Default `DEFAULT_ANCHOR_TIME_BUDGET_MS`. */
  readonly anchorTimeBudgetMs?: number;
  /** Optional cross-process anchor verdict cache (anchors.ts's `AnchorCacheStore`), threaded through to every `evaluateAnchor` call this module makes. Passed in rather than opened here for the same reason as {@link usefulness}/{@link factEntityKeys} above: this module ranks and gates, it does not open databases. Omitted = today's behavior, in-process memoization only. */
  readonly anchorCacheStore?: AnchorCacheStore;
  /** When `false`, `display` omits its trailing `" — <follow-up command>"` suffix (the "CTA"), emitting only the bare caveated fact text. Defaults to `true` (today's exact display format, unchanged). integration-seam.ts's TGMEM/2 wire format sets this `false` and instead emits one shared footer line summarizing follow-up commands once, rather than repeating the same CTA on every line (see integration-seam.ts's version-2 grammar doc comment). */
  readonly includeDisplayCta?: boolean;
  /** Controls `display`'s verbosity. `"full"` (default) is today's exact format: the full-word kind label (`decision`, `correction`; `pref`/`fact` were already short) plus, when `includeDisplayCta` allows it, the trailing CTA. `"terse"` drops the CTA unconditionally (the caller is assumed to already know the follow-up commands) and shortens every kind label to its 4-character wire tag (`pref`/`dec`/`fact`/`corr`, matching integration-seam.ts's `PROTOCOL_KIND_TAG`) for a single-line-per-fact recall a human can scan quickly. It also elides a body past `TERSE_TEXT_BUDGET`, marking the elision and naming `mem show <id>` -- without that, a `MAX_TEXT_LENGTH` fact made a 500-character "terse" line and the style delivered nothing it promised. `"full"` never elides. */
  readonly hintStyle?: "full" | "terse";
  /** How widely each anchorless preference holds, by fact id (`storage.getHeldInCounts`, keyed by text hash and re-keyed by the caller). A fact absent from the map, or with both counts 0, gets today's display byte for byte. */
  readonly heldIn?: ReadonlyMap<string, HeldIn>;
  /** Per-fact recall bookkeeping (`storage.getUsefulnessCounts`): how often each fact was surfaced and how often someone confirmed that surfacing useful via `mem used`. Omitted = no usefulness signal, which is exactly today's ranking. Fused as a third RRF rank list rather than applied as a score multiplier, and that is the whole point of carrying counts here instead of a precomputed boost factor. RRF is rank-based and therefore scale-free; BM25 scores are unbounded and corpus-dependent, so a multiplier or an absolute "useful enough" threshold tuned against a 40-fact store drifts silently as the store grows and starts either swamping relevance or vanishing under it. `applyKindBoost` in this file has exactly that flaw and is not the pattern to copy. A fact absent from this map contributes nothing, the same way a missing id already behaves in `reciprocalRankFusion` -- so a never-surfaced fact is neither rewarded nor punished, which is the only honest reading of "no feedback yet". With a non-empty query this is a tiebreaker among facts the query has evidence for (lexical, entity, graph, or a top embedding hit), never evidence itself: a useful fact the query has nothing to do with does not vote. An empty query applies it unfiltered. */
  readonly usefulness?: ReadonlyMap<string, { surfaced: number; used: number }>;
  /** Entity facets a fact must carry to survive, matched case-insensitively against {@link factEntityKeys}. Repeated values AND together: `["src/cli.ts", "--hint-format"]` keeps only facts mentioning both. Empty or omitted = no entity filtering. A filter here rather than a narrower candidate pool, for the reason spelled out on {@link epochAfter} and {@link restrictToRoot}: `retrieve` resolves contradictions across its whole input pool before any filter runs, and `resolveContradictions`'s reinstatement pass reads the absence of a rival as "nothing is left to contest this fact" and un-contests it. An entity-narrowed pool is exactly the shape that separates two rivals -- the losing fact often words the same claim with a different identifier -- so pre-filtering would surface a genuinely contested fact as clean ground truth. */
  readonly entities?: readonly string[];
  /** Per-fact entity lookup keys (`storage.getEntityKeysByFact`), backing {@link entities}. Passed in rather than read here for the same reason as {@link usefulness}: this module ranks and gates, it does not open databases. A fact absent from the map carries no entities and is excluded by any non-empty {@link entities} filter -- which is also the honest answer for a fact captured before facet extraction existed, until `mem facets` backfills it. */
  readonly factEntityKeys?: ReadonlyMap<string, ReadonlySet<string>>;
  /** How many of the *query's* own entities each fact carries (`storage.getEntityOverlapForQuery`), fused as one more RRF rank list. Distinct from {@link entities}, which is a filter the caller opts into by naming an identifier on the command line. This is a ranking signal derived from the query text itself, and it exists because BM25 cannot see identifiers: it stems `src/retrieval.ts` to `src`/`retriev`/`ts` and then scores a fact naming that file no higher than one using those three words in a sentence. Dogfooded against a three-fact store, the fact naming the file ranked *last*. The entity layer already knew the difference; nothing consulted it unless the caller passed `--entity`, which requires already knowing the answer. A vote, never an override -- it joins {@link usefulness} and the embedding list in fusion, so a fact that merely carries the identifier cannot displace one that carries it and matches the rest of the query. Empty whenever the query names no identifier, which is the guard that keeps this off the queries it has no signal for: see the zero-score BM25 note in `retrieve` for the dogfooding incident that rule comes from. Passed in rather than read here for the same reason as {@link usefulness}: this module ranks and gates, it does not open databases. */
  readonly entityOverlap?: ReadonlyMap<string, number>;
  /** How strongly each fact is connected, by shared terms, to the facts {@link entityOverlap} finds -- `factgraph.getGraphScoresForQuery`'s seeded, IDF-damped propagation over the `fact_terms` co-occurrence graph, fused as a fourth RRF rank list. Where {@link entityOverlap} answers "does the query name this fact", this answers "is this fact strongly connected to what the query names, even though the query never says so" -- a fact reached only through a shared term, never through the identifier itself, surfaces here and nowhere else. A vote, never an override, for the same reason as {@link entityOverlap}: it joins fusion rather than replacing anything, so it cannot displace a fact that actually matches the rest of the query. Passed in rather than read here for the same reason as {@link usefulness}: this module ranks and gates, it does not open databases or walk graphs -- see ARCHITECTURE.md's one-way dependency rule, which this field exists specifically not to violate. */
  readonly graphScores?: ReadonlyMap<string, number>;
  /** Ids the injection screen still holds; a lapsed hold on one stays pending, never reinstated as active. */
  readonly screenHeldIds: ReadonlySet<string>;
}

export interface RetrievedFact {
  readonly fact: Fact;
  readonly score: number;
  /** Whether this fact's own text matched the query lexically -- `true` exactly when BM25 scored it above zero, before any fusion, boost, or tie-break touched it. Carried separately from {@link score} because the two answer different questions and only one of them is stable. `score` is a *ranking* number whose scale depends on which signals were available: raw BM25 when it is the only list, an RRF value when an embedding or usefulness list joins it. A consumer asking "did this fact actually match, or is it filler the caps swept in?" needs an answer that does not change meaning when a second signal is switched on -- and `score !== 0` silently stops being that answer the moment fusion runs, because RRF gives every ranked id at least `1/(k+n)`. integration-seam.ts's `--delta` suppression asks exactly that question, and read `score` for it until this field existed; enabling either usefulness feedback or an embedding backend would have disabled delta suppression store-wide with nothing failing. A query-less call leaves this `false` for every fact, which is correct: nothing was asked, so nothing matched. */
  readonly matchedQuery: boolean;
  /** True when the query produced evidence for this fact by any signal, not only the lexical one: a BM25 hit, entity overlap, a graph score, or a place within the top {@link QUERY_EVIDENCE_EMBED_TOP_N} of the embedding ranking. `matchedQuery` is deliberately lexical-only (it drives the "nothing matched" footer), which made it the wrong question for `--delta`: a fact found purely by embedding or entity was suppressed as already-sent even though it answered this prompt. Also the gate on which facts the usefulness prior may vote for. `false` for every fact of an empty query -- nothing was asked, so nothing is evidence. */
  readonly queryEvidence: boolean;
  readonly freshness: AnchorVerdict;
  readonly contradiction: ContradictionOutcome;
  readonly trust: TrustLevel;
  /** Ready-to-surface, self-caveating string. Consumers should present this verbatim (S3). */
  readonly display: string;
}

/** Default overall anchor-evaluation budget for one `retrieve` call. Kept well under the token-goat seam's ~150ms hard timeout (Section 4) so anchor re-validation never becomes the reason a `--hint-format` call blows its budget; the remainder is left for BM25/ranking/formatting. */
export const DEFAULT_ANCHOR_TIME_BUDGET_MS = 100;

/** Default budget for loading and calling an injected embedding backend before giving up on it. */
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 200;

/** Preferences only decay (Section 6) — a confidence half-life, in days, before a preference stops being ground-truth-eligible on freshness alone. */
export const PREFERENCE_CONFIDENCE_HALF_LIFE_DAYS = 180;

/** Below this decayed confidence, an otherwise-affirmed preference downgrades from ground-truth to hint (Section 6). */
export const GROUND_TRUTH_CONFIDENCE_FLOOR = 0.5;

/** Default cap on non-withheld results returned by `retrieve()` when the caller does not pass an explicit `options.limit`. Withheld results (`trust === "withheld"` -- pending/contested/ contradicted) are never subject to this cap: a fact needing human attention must never be pushed off the end of the default result set just because 20 clean facts outrank it. `superseded` is absent from that list on purpose: it classifies as withheld (see the precedence spec on `classifyTrust`), but `retrieve()` drops superseded facts from the candidate pool before ranking, so one never reaches this cap to be exempted from it. Lives here rather than in cli.ts because the withheld-exempt slicing it bounds happens inside `retrieve()` itself. */
export const DEFAULT_RECALL_LIMIT = 20;

/** How many of the embedding ranking's top facts count as "the query has evidence for this fact". The embedding list ranks every comparable fact (cosine similarity is defined for all of them), so membership alone proves nothing; only the head is a claim that the query is about the fact. Tied to the recall limit because a fact below that cut would not be shown on the strength of the embedding anyway. */
export const QUERY_EVIDENCE_EMBED_TOP_N = DEFAULT_RECALL_LIMIT;

/** Preferences/corrections are recalled aggressively (P6) — a small ranking boost relative to precision-biased decisions/facts. */
export const AGGRESSIVE_RECALL_BOOST = 1.15;

const BM25_K1 = 1.5;
const BM25_B = 0.75;
const RRF_K = 60;
/** Pseudo-surfacings added to the denominator of the usefulness ratio, so a fact surfaced once and used once does not outrank one used 9 of 10 times on a thin sample. */
const USEFULNESS_PRIOR_SURFACINGS = 2;

// ───────────────────────────────────────────────────────────────────────────────────────────── Porter stemmer (M.F. Porter, "An algorithm for suffix stripping", 1980). Applied inside `tokenize` itself, so it runs identically at index time (`computeBm25Scores` building document term frequencies) and query time (the same function scoring the query) -- there is no separate index to go stale, since BM25 here recomputes term statistics fresh over the candidate pool on every `retrieve()` call. Without stemming, "commits" and "commit", or "test" and "testing", shared no token and could not match each other at all. Written inline rather than taken as a dependency: the algorithm is fully specified by Porter's paper and is small (five steps), and this project deliberately removed `zod` and `sqlite-vec` for being unreachable weight -- a dependency for ~150 lines of well-specified, testable logic isn't a good trade. Only ASCII-lowercase alphabetic tokens are stemmed; a token containing a digit (already produced by `tokenize`'s split, e.g. "es6") passes through unchanged, since the algorithm's vowel/consonant rules are meaningless applied to digits. ─────────────────────────────────────────────────────────────────────────────────────────────

const VOWEL_LETTERS = new Set(["a", "e", "i", "o", "u"]);

/** Whether the letter at `i` counts as a consonant under Porter's definition: any letter other than a, e, i, o, u, and other than "y" preceded by a consonant (so "y" at word start, or "y" preceded by a vowel, counts as a consonant -- e.g. the two consonants in "toy" are t and y, while both y's in "syzygy" count as vowels). */
function isConsonant(word: string, i: number): boolean {
  const ch = word[i];
  if (ch === undefined) {
    return false;
  }
  if (VOWEL_LETTERS.has(ch)) {
    return false;
  }
  if (ch !== "y") {
    return true;
  }
  return i === 0 ? true : !isConsonant(word, i - 1);
}

/** The word reduced to its consonant/vowel pattern, e.g. "tree" -> "cvv", "trouble" -> "cvcvcv". */
function cvPattern(word: string): string {
  let pattern = "";
  for (let i = 0; i < word.length; i++) {
    pattern += isConsonant(word, i) ? "c" : "v";
  }
  return pattern;
}

/** Porter's `m`: the number of consonant-vowel-sequence repetitions in `stem` (VC pairs after any leading C and before any trailing V). */
function measure(stem: string): number {
  const pattern = cvPattern(stem).replace(/^c+/u, "").replace(/v+$/u, "");
  if (pattern.length === 0) {
    return 0;
  }
  return pattern.split("vc").length - 1;
}

/** Whether `stem` contains at least one vowel (Porter's "*v*" condition). */
function hasVowel(stem: string): boolean {
  for (let i = 0; i < stem.length; i++) {
    if (!isConsonant(stem, i)) {
      return true;
    }
  }
  return false;
}

/** Whether `stem` ends in a double consonant, e.g. "hop", "-tt" (Porter's "*d" condition). */
function endsWithDoubleConsonant(stem: string): boolean {
  const n = stem.length;
  if (n < 2) {
    return false;
  }
  return stem[n - 1] === stem[n - 2] && isConsonant(stem, n - 1);
}

/** Whether `stem` ends consonant-vowel-consonant, where the final consonant is not w, x, or y (Porter's "*o" condition). */
function endsCvc(stem: string): boolean {
  const n = stem.length;
  if (n < 3) {
    return false;
  }
  if (!isConsonant(stem, n - 3) || isConsonant(stem, n - 2) || !isConsonant(stem, n - 1)) {
    return false;
  }
  const last = stem[n - 1];
  return last !== "w" && last !== "x" && last !== "y";
}

/** Strips `suffix` from `word` if present, returning `[stem, matched]`. */
function withoutSuffix(word: string, suffix: string): [string, boolean] {
  if (suffix.length > 0 && word.endsWith(suffix)) {
    return [word.slice(0, word.length - suffix.length), true];
  }
  return [word, false];
}

/** Applies the first rule in `rules` whose suffix matches `word` and whose stem satisfies its condition, replacing the suffix with the rule's replacement. Rules are checked longest-suffix first within each Porter step, matching the paper's "longest matching suffix wins" convention. */
function applyStep(word: string, rules: ReadonlyArray<readonly [string, string, ((stem: string) => boolean)?]>): string {
  const bySuffixLengthDesc = [...rules].sort((a, b) => b[0].length - a[0].length);
  for (const [suffix, replacement, condition] of bySuffixLengthDesc) {
    const [stem, matched] = withoutSuffix(word, suffix);
    if (matched && (condition === undefined || condition(stem))) {
      return stem + replacement;
    }
  }
  return word;
}

/** Reduces `word` to its Porter stem. Only ever called on lowercase ASCII-alphabetic tokens. */
function porterStem(word: string): string {
  if (word.length <= 2) {
    return word;
  }

  let w = word;

  // Step 1a
  w = applyStep(w, [
    ["sses", "ss"],
    ["ies", "i"],
    ["ss", "ss"],
    ["s", ""],
  ]);

  // Step 1b
  let step1bRemovedSuffix = false;
  if (w.endsWith("eed")) {
    const stem = w.slice(0, -3);
    if (measure(stem) > 0) {
      w = `${stem}ee`;
    }
  } else {
    const [edStem, edMatched] = withoutSuffix(w, "ed");
    const [ingStem, ingMatched] = withoutSuffix(w, "ing");
    if (edMatched && hasVowel(edStem)) {
      w = edStem;
      step1bRemovedSuffix = true;
    } else if (ingMatched && hasVowel(ingStem)) {
      w = ingStem;
      step1bRemovedSuffix = true;
    }
  }
  if (step1bRemovedSuffix) {
    if (w.endsWith("at") || w.endsWith("bl") || w.endsWith("iz")) {
      w = `${w}e`;
    } else if (endsWithDoubleConsonant(w) && !/[lsz]$/u.test(w)) {
      w = w.slice(0, -1);
    } else if (measure(w) === 1 && endsCvc(w)) {
      w = `${w}e`;
    }
  }

  // Step 1c
  if (w.endsWith("y")) {
    const stem = w.slice(0, -1);
    if (hasVowel(stem)) {
      w = `${stem}i`;
    }
  }

  // Step 2 (m > 0)
  w = applyStep(w, [
    ["ational", "ate", (s) => measure(s) > 0],
    ["tional", "tion", (s) => measure(s) > 0],
    ["enci", "ence", (s) => measure(s) > 0],
    ["anci", "ance", (s) => measure(s) > 0],
    ["izer", "ize", (s) => measure(s) > 0],
    ["abli", "able", (s) => measure(s) > 0],
    ["alli", "al", (s) => measure(s) > 0],
    ["entli", "ent", (s) => measure(s) > 0],
    ["eli", "e", (s) => measure(s) > 0],
    ["ousli", "ous", (s) => measure(s) > 0],
    ["ization", "ize", (s) => measure(s) > 0],
    ["ation", "ate", (s) => measure(s) > 0],
    ["ator", "ate", (s) => measure(s) > 0],
    ["alism", "al", (s) => measure(s) > 0],
    ["iveness", "ive", (s) => measure(s) > 0],
    ["fulness", "ful", (s) => measure(s) > 0],
    ["ousness", "ous", (s) => measure(s) > 0],
    ["aliti", "al", (s) => measure(s) > 0],
    ["iviti", "ive", (s) => measure(s) > 0],
    ["biliti", "ble", (s) => measure(s) > 0],
  ]);

  // Step 3 (m > 0)
  w = applyStep(w, [
    ["icate", "ic", (s) => measure(s) > 0],
    ["ative", "", (s) => measure(s) > 0],
    ["alize", "al", (s) => measure(s) > 0],
    ["iciti", "ic", (s) => measure(s) > 0],
    ["ical", "ic", (s) => measure(s) > 0],
    ["ful", "", (s) => measure(s) > 0],
    ["ness", "", (s) => measure(s) > 0],
  ]);

  // Step 4 (m > 1)
  w = applyStep(w, [
    ["al", "", (s) => measure(s) > 1],
    ["ance", "", (s) => measure(s) > 1],
    ["ence", "", (s) => measure(s) > 1],
    ["er", "", (s) => measure(s) > 1],
    ["ic", "", (s) => measure(s) > 1],
    ["able", "", (s) => measure(s) > 1],
    ["ible", "", (s) => measure(s) > 1],
    ["ant", "", (s) => measure(s) > 1],
    ["ement", "", (s) => measure(s) > 1],
    ["ment", "", (s) => measure(s) > 1],
    ["ent", "", (s) => measure(s) > 1],
    ["ion", "", (s) => measure(s) > 1 && (s.endsWith("s") || s.endsWith("t"))],
    ["ou", "", (s) => measure(s) > 1],
    ["ism", "", (s) => measure(s) > 1],
    ["ate", "", (s) => measure(s) > 1],
    ["iti", "", (s) => measure(s) > 1],
    ["ous", "", (s) => measure(s) > 1],
    ["ive", "", (s) => measure(s) > 1],
    ["ize", "", (s) => measure(s) > 1],
  ]);

  // Step 5a
  if (w.endsWith("e")) {
    const stem = w.slice(0, -1);
    const m = measure(stem);
    if (m > 1 || (m === 1 && !endsCvc(stem))) {
      w = stem;
    }
  }

  // Step 5b
  if (measure(w) > 1 && endsWithDoubleConsonant(w) && w.endsWith("l")) {
    w = w.slice(0, -1);
  }

  return w;
}

/** Stems a single lowercase token if it is purely alphabetic; digits and mixed tokens pass through unchanged. */
function stemToken(token: string): string {
  return /^[a-z]+$/u.test(token) ? porterStem(token) : token;
}

/** Test-only direct access to the Porter stemmer, for pinning it against known input/output vectors independent of BM25 scoring. */
export function _stemForTests(word: string): string {
  return porterStem(word.toLowerCase());
}

/** Standard English function words dropped from both documents and queries before stemming: the articles, prepositions, auxiliaries, pronouns, conjunctions, and interrogatives a prompt is made of regardless of topic. Kept deliberately small -- the long tails of published stopword lists are where the damage lives, and no domain term belongs here. Why it exists: `--delta` re-sends an already-surfaced fact whenever it scores non-zero for the current prompt, and without this list a prompt like "what is the plan for today" scored against most of a store on `the`/`is`/`for` alone (measured: 5 of 6 logged facts re-sent), which is the difference between delta working and not. Negations are NOT in this list, on purpose: `no`, `not`, `nor`, `never`, `none`, `neither`, `nothing`, `without`, `cannot`, `dont`, `cant`, `wont` are content words here. This store holds preferences and corrections that are frequently negative ("never commit secrets", "don't use npm"), so negation is meaning, not noise. Do not "complete" the list with them later. `n't` contractions are expanded to `... not` before tokenizing (see `expandNegatedContractions`) so "don't"/"can't"/"won't" keep their `not` when the apostrophe split discards the `t`. */
export const STOPWORDS: ReadonlySet<string> = new Set([
  // articles
  "a", "an", "the",
  // conjunctions
  "and", "or", "but", "if", "then", "so", "as", "than", "because", "while",
  // prepositions
  "of", "in", "on", "at", "to", "for", "from", "by", "with", "about", "into", "onto", "over", "under",
  "between", "through", "during", "before", "after", "above", "below", "up", "down", "out", "off",
  // auxiliaries and copulas
  "is", "am", "are", "was", "were", "be", "been", "being",
  "do", "does", "did", "doing",
  "have", "has", "had", "having",
  "will", "would", "shall", "should", "can", "could", "may", "might", "must",
  // pronouns and determiners
  "i", "me", "my", "mine", "we", "us", "our", "ours", "you", "your", "yours",
  "he", "him", "his", "she", "her", "hers", "it", "its", "they", "them", "their", "theirs",
  "this", "that", "these", "those", "there", "here", "some", "any", "each", "every", "all",
  // interrogatives
  "what", "which", "who", "whom", "whose", "when", "where", "why", "how",
  // discourse filler
  "please", "just", "also", "very", "too", "s", "t",
]);

/** `can't` -> `can not`, `won't` -> `will not`, and any other `xn't` -> `x not`, so the negation survives the apostrophe split in {@link tokenize} as the content word `not` (never a stopword) instead of the orphaned single letter `t`. */
function expandNegatedContractions(text: string): string {
  return text
    .replace(/\bcan't\b/gu, "can not")
    .replace(/\bwon't\b/gu, "will not")
    .replace(/n't\b/gu, " not");
}

/** Plain code-unit order on fact ids, the last ranking sort key so equal-score, equal-captured_at facts recall in one order whatever the store order. Deliberately not localeCompare, which varies by locale. */
export function compareFactIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The lexical index's notion of a term: lowercase, split on non-alphanumerics, stopword-filtered, Porter-stemmed. Exported for `facets.ts`, whose `topic` facet has to be exactly this and not merely something like it -- a second tokenizer that must agree with this one would diverge on the first change to either. The import direction is one-way (facets -> retrieval) on purpose: this module stays a pure ranking/gating module with no knowledge of storage or facets. */
export function tokenize(text: string): string[] {
  return expandNegatedContractions(text.toLowerCase())
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0 && !STOPWORDS.has(token))
    .map(stemToken);
}

/** Scores each document against `query` using BM25 (Robertson/Sparck-Jones, `+1`-smoothed IDF so common terms never produce a negative score). Corpus statistics (document frequency, average length) are computed over `docs` itself, i.e. the already-filtered candidate pool — the searchable universe for this call, not the whole store. Each document's text is `text` plus, if present, `subject`/`value`, so structured facts also match on their normalized key/value. */
export function computeBm25Scores(docs: readonly Fact[], query: string): Map<string, number> {
  const scores = new Map<string, number>();
  const queryTerms = [...new Set(tokenize(query))];
  if (docs.length === 0 || queryTerms.length === 0) {
    for (const doc of docs) {
      scores.set(doc.id, 0);
    }
    return scores;
  }

  const docTokens = new Map<string, string[]>();
  const documentFrequency = new Map<string, number>();
  let totalLength = 0;

  for (const doc of docs) {
    // Include the decision's rationale in lexical matching so queries matching only the "why" field can find it (e.g., "why did we choose Node.js?" searches the "why" field too).
    const tokens = tokenize(`${doc.text} ${doc.subject ?? ""} ${doc.value ?? ""} ${doc.why ?? ""}`);
    docTokens.set(doc.id, tokens);
    totalLength += tokens.length;
    for (const term of new Set(tokens)) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
  }

  const n = docs.length;
  const avgDocLength = totalLength / n || 1;

  for (const doc of docs) {
    const tokens = docTokens.get(doc.id) ?? [];
    const termFrequency = new Map<string, number>();
    for (const token of tokens) {
      termFrequency.set(token, (termFrequency.get(token) ?? 0) + 1);
    }
    const docLength = tokens.length;
    let score = 0;
    for (const term of queryTerms) {
      const tf = termFrequency.get(term);
      if (tf === undefined) {
        continue;
      }
      const df = documentFrequency.get(term) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (docLength / avgDocLength));
      score += idf * ((tf * (BM25_K1 + 1)) / denom);
    }
    scores.set(doc.id, score);
  }

  return scores;
}

/** Cosine similarity between two vectors, using the shorter length if they differ. Returns 0 for a zero vector. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const length = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** Candidates ordered by how many of the query's entities each carries, most first. Facts carrying none are omitted rather than ranked last: a rank list is a statement about the facts it contains, and padding it with the rest would make "carries no identifier from the query" vote with the same machinery as "carries one". */
function entityOverlapRanking(candidates: readonly Fact[], overlap: RetrievalOptions["entityOverlap"]): string[] {
  if (overlap === undefined || overlap.size === 0) {
    return [];
  }
  const scored = candidates
    .map((fact) => ({ fact, count: overlap.get(fact.id) ?? 0 }))
    .filter((entry) => entry.count > 0);
  scored.sort((a, b) => {
    const byCount = b.count - a.count;
    return byCount !== 0 ? byCount : b.fact.captured_at.localeCompare(a.fact.captured_at) || compareFactIds(a.fact.id, b.fact.id);
  });
  return scored.map((entry) => entry.fact.id);
}

/** Candidates ordered by `factgraph`'s propagated score, most-connected first. Filtering `score > 0` is what keeps a degenerate all-zero (or absent) map out of fusion -- the same treatment {@link entityOverlapRanking} gives a zero-count map, for the same reason: a ranking where nothing actually differs is not a signal, and letting it vote lets fusion's rank spacing pull scores off their true value for free. */
function graphScoreRanking(candidates: readonly Fact[], graphScores: RetrievalOptions["graphScores"]): string[] {
  if (graphScores === undefined || graphScores.size === 0) {
    return [];
  }
  const scored = candidates
    .map((fact) => ({ fact, score: graphScores.get(fact.id) ?? 0 }))
    .filter((entry) => entry.score > 0);
  scored.sort((a, b) => {
    const byScore = b.score - a.score;
    return byScore !== 0 ? byScore : b.fact.captured_at.localeCompare(a.fact.captured_at) || compareFactIds(a.fact.id, b.fact.id);
  });
  return scored.map((entry) => entry.fact.id);
}

/** Orders candidates by how well their past surfacings paid off, for fusion as a third RRF list. Only facts with at least one confirmed-useful recall are ranked. A fact nobody has ever been shown has no evidence either way, and putting it at the bottom of this list would punish every newly captured fact for the crime of being new -- a feedback loop where unseen facts stay unseen. Leaving it out makes it contribute nothing, which is what `reciprocalRankFusion` already does with a missing id. Surfaced-but-never-confirmed is the same non-claim: `mem used` is opt-in, so a zero used count means "nobody said either way", not "someone said no". Excluding zero-used facts is also what keeps this list *empty* -- and therefore keeps fusion off entirely -- on every store nobody has run `mem used` against. That is load-bearing rather than incidental: integration-seam.ts's `--delta` filter distinguishes a query match from filler by testing `score !== 0`, and RRF never emits 0, so a list that went non-empty the moment any recall had ever been logged would silently disable delta suppression for every install. See the note on the `usefulness` option passed from that file for the residual case once feedback does exist. Ranked on `used / (surfaced + USEFULNESS_PRIOR_SURFACINGS)` descending, not on a raw used count: a fact used 2 of 2 times is a stronger signal than one used 2 of 10, where the other 8 surfacings say the opposite, and a raw count would let a fact that is merely surfaced often crowd out the rest. Higher used count, then lower surfaced count, break a tied ratio. `captured_at` descending settles the remainder so the list is a total order and the fused scores are stable across runs -- without it, two equally-useful facts would swap places on `Array.prototype.sort`'s implementation-defined ordering and make recall output non-reproducible. */
function usefulnessRanking(candidates: readonly Fact[], usefulness: RetrievalOptions["usefulness"]): string[] {
  if (usefulness === undefined) {
    return [];
  }
  const scored = candidates
    .map((fact) => ({ fact, counts: usefulness.get(fact.id) }))
    .filter((entry): entry is { fact: Fact; counts: { surfaced: number; used: number } } => entry.counts !== undefined && entry.counts.used > 0);
  const ratio = (counts: { surfaced: number; used: number }): number => counts.used / (counts.surfaced + USEFULNESS_PRIOR_SURFACINGS);
  scored.sort((a, b) => {
    const byRatio = ratio(b.counts) - ratio(a.counts);
    if (byRatio !== 0) {
      return byRatio;
    }
    const byUsed = b.counts.used - a.counts.used;
    if (byUsed !== 0) {
      return byUsed;
    }
    const bySurfaced = a.counts.surfaced - b.counts.surfaced;
    return bySurfaced !== 0 ? bySurfaced : b.fact.captured_at.localeCompare(a.fact.captured_at) || compareFactIds(a.fact.id, b.fact.id);
  });
  return scored.map((entry) => entry.fact.id);
}

/** Fuses multiple rank-ordered id lists via Reciprocal Rank Fusion: `score(d) = sum(1 / (k + rank))` over every list `d` appears in (1-indexed rank). An id missing from a list simply contributes nothing from that list — lists need not cover the same ids. */
export function reciprocalRankFusion(rankLists: ReadonlyArray<readonly string[]>, k: number = RRF_K): Map<string, number> {
  const fused = new Map<string, number>();
  for (const list of rankLists) {
    list.forEach((id, index) => {
      fused.set(id, (fused.get(id) ?? 0) + 1 / (k + index + 1));
    });
  }
  return fused;
}

/** Races `promise` against a budget of `ms` read off the budget clock: the timer only wakes the check, and a wake before the clock reaches the deadline re-arms for what is left. A frozen clock therefore never expires a budget above 0, while a budget of 0 is already exhausted. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((settle, fail) => {
    const clear = armBudgetTimer(ms, () => fail(new Error("embedding backend timed out")), { unref: false });
    promise.then(
      (value) => {
        clear();
        settle(value);
      },
      (error: unknown) => {
        clear();
        // Forwards the backend's own rejection reason verbatim. `prefer-promise-reject-errors` wants an Error, but this is a pass-through, not an origination: an embedding backend is caller-supplied and may reject with anything, and wrapping it here would bury the original reason the caller needs to diagnose it.
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        fail(error);
      },
    );
  });
}

/** A loader that returns null means "no backend configured" (not a failure); a loader that throws or times out means a configured backend could not be loaded (`failed`). */
async function resolveEmbeddingBackend(
  source: EmbeddingBackend | EmbeddingBackendLoader | undefined,
  timeoutMs: number,
): Promise<{ readonly backend: EmbeddingBackend | null; readonly failed: boolean }> {
  if (source === undefined) {
    return { backend: null, failed: false };
  }
  try {
    const resolved = typeof source === "function" ? await withTimeout(Promise.resolve(source()), timeoutMs) : source;
    return { backend: resolved ?? null, failed: false };
  } catch {
    return { backend: null, failed: true };
  }
}

async function embedQuery(backend: EmbeddingBackend, query: string, timeoutMs: number): Promise<Float32Array | null> {
  try {
    const vector = await withTimeout(Promise.resolve(backend.embed(query)), timeoutMs);
    return vector ?? null;
  } catch {
    return null;
  }
}

function contradictionFromStatus(status: FactStatus): ContradictionOutcome {
  if (status === "superseded") {
    return "superseded";
  }
  if (status === "contested") {
    return "contested";
  }
  return "none";
}

/** Section 6 preference time-decay, computed fresh from `captured_at` on every read and never persisted back to `confidence`. Exported because `mem epoch --gc` reports a decayed-below-floor count and must report on exactly the facts `recall` will actually downgrade -- it previously hand-reimplemented this formula against the same exported constants, which left two copies of the curve with nothing asserting they agreed. */
export function decayedConfidence(fact: Fact, now: Date): number {
  if (fact.kind !== "preference" || fact.status === "pinned") {
    return fact.confidence;
  }
  const ageDays = ageInDays(fact.captured_at, now);
  if (!Number.isFinite(ageDays) || ageDays <= 0) {
    return fact.confidence;
  }
  return fact.confidence * Math.pow(0.5, ageDays / PREFERENCE_CONFIDENCE_HALF_LIFE_DAYS);
}

/** Section 6: only preferences decay, and only from ground-truth to hint — never to a silent deletion. Exported alongside {@link decayedConfidence} as the single definition of the decay gate. */
export function isDecayedBelowGroundTruth(fact: Fact, now: Date): boolean {
  return fact.kind === "preference" && fact.status !== "pinned" && decayedConfidence(fact, now) < GROUND_TRUTH_CONFIDENCE_FLOOR;
}

/** Two-gate trust classification (P8). Relevance already decided this fact was worth considering; this decides how it may be surfaced. Precedence spec (normative): when the three trust signals -- lifecycle `status`/contradiction outcome, anchor `freshness`, and decay-adjusted `confidence` -- conflict, they are consulted in this strict order, and an earlier rule always wins over every later one: 1. status / contradiction (strongest): `status="pending"` (S9), or a contradiction outcome of `superseded`/`contested` (P4) => "withheld". No freshness verdict or confidence can rescue a fact the lifecycle/dedup layer has excluded. (`superseded` facts are also filtered out of the candidate pool by `retrieve()` before this function runs; the check here is defensive for any direct caller.) 2. anchor freshness `contradicted` (P3/S1) => "withheld" -- including for `pinned` facts (S8: a pin exempts a fact from time-decay only, never from anchor suppression). 3. anchor freshness `affirmed` => "ground-truth", unless the decay-adjusted confidence of a non-pinned preference has fallen below `GROUND_TRUTH_CONFIDENCE_FLOOR` (Section 6), in which case => "hint"; an unapproved derived row (isUnapprovedDerived; Rulings 52 and 58) is capped at hint the same way on every write path. Confidence/decay is the weakest signal: it can only ever downgrade an affirmed fact to a hint -- it never withholds, and never upgrades anything. 4. anchor freshness `unverified` (the fallthrough) => "hint" regardless of confidence: a fact whose proposition cannot currently be confirmed is never ground truth, no matter how confident (P1/P3). `buildDisplay` mirrors this exact precedence order when choosing its caveat wording, so the trust level and the self-caveating display string can never disagree about which signal won. */
function classifyTrust(fact: Fact, freshness: AnchorVerdict, contradiction: ContradictionOutcome, now: Date): TrustLevel {
  if (fact.status === "pending" || contradiction !== "none") {
    return "withheld";
  }
  if (freshness === "contradicted") {
    return "withheld";
  }
  if (freshness === "affirmed") {
    return isUnapprovedDerived(fact) || isDecayedBelowGroundTruth(fact, now) ? "hint" : "ground-truth";
  }
  return "hint";
}

const KIND_LABEL: Record<FactKind, string> = {
  preference: "pref",
  decision: "decision",
  fact: "fact",
  correction: "correction",
};

/** `hintStyle: "terse"`'s shortest-unambiguous-label set, matching integration-seam.ts's wire-format `PROTOCOL_KIND_TAG`. */
const TERSE_KIND_LABEL: Record<FactKind, string> = {
  preference: "pref",
  decision: "dec",
  fact: "fact",
  correction: "corr",
};

/** Longest fact body `hintStyle: "terse"` emits before eliding, in characters. Terse shortened the kind label and dropped the CTA, and then emitted the body whole -- so a 500-character fact (`MAX_TEXT_LENGTH`, src/capture.ts) produced a 500-character "terse" line. The style's own docstring promises "single-line-per-fact recall a human can scan quickly", which a paragraph is not, and the four characters saved on the label were rounding error against it. 140 rather than something larger because the number has to be short enough that a reader takes the line in at a glance, which is the only thing terse is for; the full text is one indexed lookup away and the elision marker names the command. */
const TERSE_TEXT_BUDGET = 140;

/** Elides an over-long body for `hintStyle: "terse"`, marking the elision and naming the recovery. The marker is not decoration. A silently shortened fact is the same failure class as a silently capped payload: an agent handed half a constraint acts on half a constraint, and is worse off than one handed none, because nothing on the line says a clause is missing. So the marker states that text was dropped, how much, and the command that returns it -- an agent reading a truncated line can tell it is truncated without comparing against anything. `<id>` stays a literal placeholder rather than the fact's own id, which is the wording the TGMEM footer already uses. Both surfaces that render a terse display carry the id on the same line already (`--hint-format`'s `id=` field, plain `mem recall`'s leading short id), so interpolating the real 36-character UUID here spent 45 characters to save 85 -- a net 40 in the one mode whose entire purpose is brevity. Measured on a real store before this was changed. The surrogate back-off is not theoretical: a fact body containing an emoji or any other astral-plane character can put a surrogate pair across the budget boundary, and `slice` alone would keep the high half. That survives `JSON.stringify` (it escapes to `\udXXX`) and is valid JSON, so no parser would complain -- it would just render as a replacement character in the one surface a user reads. Backing off one unit costs a character and cannot produce a lone half. */
function elideForTerse(text: string): string {
  if (text.length <= TERSE_TEXT_BUDGET) {
    return text;
  }
  const boundary = isHighSurrogate(text.charCodeAt(TERSE_TEXT_BUDGET - 1)) ? TERSE_TEXT_BUDGET - 1 : TERSE_TEXT_BUDGET;
  const kept = text.slice(0, boundary).trimEnd();
  return `${kept}... (+${text.length - kept.length} chars: mem show <id>)`;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** Builds the self-caveating `display` string for a fact (S3). Preferences and corrections always carry a "(verify)"-style caveat regardless of trust level (P6 — under-recall is unsafe for these kinds, so they are always presented as hints-to-verify, never as a bald assertion) — decisions and facts, which the agent won't invent a wrong default for on a miss, are shown plainly once affirmed. */
function buildDisplay(
  fact: Fact,
  freshness: AnchorVerdict,
  contradiction: ContradictionOutcome,
  includeCta: boolean = true,
  terse: boolean = false,
  held?: HeldIn
): string {
  const label = terse ? TERSE_KIND_LABEL[fact.kind] : KIND_LABEL[fact.kind];
  // Once, above every branch: the body is the same string in all seven of them, and eliding at each return would leave the next branch added here the one that quietly emits 500 characters. The reason rides on the body so every branch carries it; terse mode drops it with the rest of the ceremony, since a terse line is a budget-bound reminder, not the place a decision is argued.
  const reason = !terse && typeof fact.why === "string" ? ` (why: ${fact.why})` : "";
  const body = (terse ? elideForTerse(fact.text) : fact.text) + reason;
  const showCommand = `mem show ${fact.id}`;
  const withCta = (text: string, cta: string): string => (includeCta ? `${text} — ${cta}` : text);

  if (fact.status === "pending") {
    return withCta(`${label} (pending, unconfirmed): ${body}`, "confirm via mem review");
  }
  if (contradiction === "superseded") {
    return withCta(`${label} (superseded, excluded): ${body}`, "see mem review for history");
  }
  if (contradiction === "contested") {
    return withCta(`${label} (contested, excluded): ${body}`, "resolve via mem review");
  }
  if (freshness === "contradicted") {
    const tag = fact.status === "pinned" ? "pinned but contradicted" : "contradicted, excluded";
    return withCta(`${label} (${tag}): ${body}`, "mem forget <id> or mem edit <id> --anchor");
  }

  const alwaysCaveat = fact.kind === "preference" || fact.kind === "correction";

  if (freshness === "affirmed") {
    return alwaysCaveat || isUnapprovedDerived(fact) ? withCta(`stored ${label} (verify): ${body}`, showCommand) : withCta(`${label}: ${body}`, showCommand);
  }

  const month = fact.captured_at.slice(0, 7);
  const heldSuffix = fact.kind === "preference" && fact.anchor === null ? heldInSuffix(held) : "";
  return withCta(`stored ${label} (unverified, ${month}${heldSuffix}): ${body}`, `verify; ${showCommand}`);
}

/** How widely a statement holds, as a display clause, or `""` when nothing is known. A dimension with no known value is left out rather than printed as 0: "held in 0 projects" would read as a measurement. */
export interface HeldIn {
  readonly projects: number;
  readonly hosts: number;
}

function heldInSuffix(held: HeldIn | undefined): string {
  if (held === undefined) {
    return "";
  }
  const parts: string[] = [];
  if (held.projects > 0) {
    parts.push(`${held.projects} project${held.projects === 1 ? "" : "s"}`);
  }
  if (held.hosts > 0) {
    parts.push(`${held.hosts} host${held.hosts === 1 ? "" : "s"}`);
  }
  return parts.length === 0 ? "" : `; held in ${parts.join(" / ")}`;
}

function applyKindBoost(fact: Fact, score: number): number {
  return fact.kind === "preference" || fact.kind === "correction" ? score * AGGRESSIVE_RECALL_BOOST : score;
}

/** Mirrors storage.ts's `normalizeSubject` (trim + lowercase) exactly. Duplicated rather than imported: every stored `Fact.subject` already passed through storage.ts's normalization at write time, but an `options.subject` filter value comes straight from a caller (e.g. the CLI's raw `--subject` string) and is never normalized before reaching this module. Without this, a naturally-cased `--subject Package-Manager` would silently match zero facts against a subject stored as `"package-manager"` -- an exact `!==` comparison, no error, just an empty result. */
function normalizeSubjectForFilter(subject: string): string {
  return subject.trim().toLowerCase();
}

/** The root a fact's anchor is meaningful relative to. mem's stated topology is one `~/.mem` shared across every project, and plain `mem recall` reads the whole store -- so without this, every fact's anchor was evaluated against whichever `--root` the *caller* happened to pass. A project-scoped fact from project A recalled from project B had its `file-exists` predicate resolved inside B, producing a confident `contradicted` (and, where sibling checkouts share filenames, a confident `affirmed`) about a file the fact never referred to. Freshness is the trust signal this tool exists to provide, so a wrong verdict is worse than no verdict. `scope="project"` is redirected to `queryRoot` on an identity match, because only there is `scopeRoot` documented (types.ts) to be an absolute *project root directory* AND is there a `scopeRepo` identity to widen the match with. `scope="path"` stores a file or directory inside some project, not a root an anchor predicate can run under -- for it, the fact's `captureRoot` (the `--root` it was captured under, recorded by `capture.ts`'s `applyOptionalFields`) is the only honest root, but with no identity to widen it, it is used only when `queryRoot` is an *exact* match for it; any other root (an ancestor -- a `path` fact's binding is deliberately visible from every ancestor of its `scopeRoot`, so this is the common monorepo-hook-at-repo-root case, not a rare one -- a descendant, or an unrelated directory) returns `null` rather than guess. `scope="global"` is deliberately left on `queryRoot` unconditionally: a global fact carries no location binding at all, and its anchor (if any) is meant to be re-checked against wherever the caller currently is, not pinned to wherever it was captured -- see the function body for why this is not the same defect as `path` scope's. Returns `null` when no such root is known for `scope="path"` -- a row written before `captureRoot` existed, one imported from an envelope that carries none, or `queryRoot` is not an exact match for a known `captureRoot`. Every caller must treat `null` as "cannot evaluate this anchor", i.e. `unverified`, never as `affirmed` or `contradicted` (design principle P3): asserting a decisive verdict off the wrong root is worse than admitting mem cannot check. */
export function anchorRootFor(fact: Fact, queryRoot: string): string | null {
  if (fact.scope === "project") {
    if (typeof fact.scopeRoot === "string" && fact.scopeRoot.trim().length > 0) {
      // `isBoundToRoot` puts this fact in scope for a query root that is not its own `scopeRoot` whenever `identityMatches(fact.scopeRepo, queryRoot)` holds -- a worktree or second clone of the same repository. Evaluating the anchor against the capture-time `scopeRoot` in that case reads ground truth off a tree the user is not in (a lockfile the query root deleted, a file the query root added). Only redirect on an actual identity match, not merely because the two roots differ, so a fact bound to the same directory it was captured in is untouched.
      if (normalizePath(resolvePath(fact.scopeRoot)) === normalizePath(resolvePath(queryRoot))) {
        return fact.scopeRoot;
      }
      if (identityMatches(fact.scopeRepo, queryRoot)) {
        return queryRoot;
      }
      return fact.scopeRoot;
    }
    // A `project` fact with no `scopeRoot` at all never happens via a real capture (`capture.ts` always sets it for every scope but `global`) -- this is untouched, pre-existing behavior for whatever test fixture or corrupted row reaches it, deliberately preserved rather than folded into the `path` handling below.
    return queryRoot;
  }
  if (fact.scope === "path") {
    // Unlike the `project` branch above there is no `scopeRepo` identity to widen this with -- the scope records none (types.ts) -- so the capture root is the only thing that makes a `path`-scoped anchor evaluable at all. Without it there is no honest verdict: the pre-column code handed the anchor the bare `queryRoot`, which is how a `file-absent` fact came back `affirmed` from a directory where the file plainly existed.
    if (typeof fact.captureRoot !== "string" || fact.captureRoot.trim().length === 0) {
      return null;
    }
    const captureRoot = normalizePath(resolvePath(fact.captureRoot));
    const normalizedQueryRoot = normalizePath(resolvePath(queryRoot));
    // The capture root itself, and any ancestor of it, can both evaluate this anchor honestly: the anchor's target was validated to sit inside `captureRoot` at capture time, and a caller standing at or above that directory has the very tree the predicate describes. This is the case the fix exists for -- `isBoundToRoot` widens a `path` fact to every ancestor of its binding precisely so a monorepo hook running at the repository root still sees a package's facts, and answering `unverified` there would caveat the fact forever on every prompt for the one user who most needs the anchor. Every other root is refused. A descendant may not contain the target at all, and an unrelated root (a second clone, another machine's checkout of the same layout) would have the anchor read ground truth off a tree the caller is not in -- the failure the `project` branch above uses `scopeRepo` identity to avoid, and `path` scope records no identity to avoid it with.
    if (isInsideOrEqual(captureRoot, normalizedQueryRoot)) {
      return fact.captureRoot;
    }
    return null;
  }
  // `global` scope carries no location binding at all -- it is in scope everywhere, by definition (`isInScope`/`isBoundToRoot` never even consult a root for it) -- so unlike `path`, there is no "wrong tree" a global fact's anchor could be evaluated against: a global fact's anchor is deliberately re-checked against wherever the caller currently is on every query, not pinned to wherever it happened to be captured (a preference like "uses pnpm not npm", anchored to `pnpm-lock.yaml`, is meant to verify against the *current* project's lockfile, not the one that was open the day it was stated). `captureRoot` is still recorded for a global fact (capture.ts), but `anchorRootFor` intentionally does not consult it here -- see the item-4 finding in the task this column was added for. Existing `buildHint`/`mem recall` coverage exercises this queryRoot fallback directly and would regress if it changed.
  return queryRoot;
}

/** The distinct set of roots `anchorRootFor` will actually evaluate `facts`' anchors against, for a query at `queryRoot`. Exists so a caller can prime a persistent anchor cache with the keys the evaluation will really use. The query root alone is not that set: a `path` fact redirects to its own `captureRoot` when `queryRoot` is an ancestor, and a `project` fact bound elsewhere stays on its `scopeRoot` unless the recall is `restrictToRoot`. Pure, and deliberately kept beside `anchorRootFor` so the two cannot drift -- this module still touches no storage. */
export function anchorRootsFor(facts: readonly Fact[], queryRoot: string): string[] {
  const roots = new Set<string>();
  for (const fact of facts) {
    if (typeof fact.anchor !== "string" || fact.anchor.trim().length === 0) {
      continue;
    }
    const root = anchorRootFor(fact, queryRoot);
    if (root !== null) {
      roots.add(root);
    }
  }
  return [...roots];
}


/** Why `anchorRootFor` returned null for `fact`: no anchor at all, a capture root that is no longer a directory (`root-missing`), or a root that exists but that the query root does not cover (`out-of-scope`, including a `path` fact whose capture root is unknown). */
function unverifiedReasonWithoutRoot(fact: Fact): UnverifiedReason {
  if (fact.anchor === null || fact.anchor.trim().length === 0) {
    return "no-anchor";
  }
  if (typeof fact.captureRoot === "string" && fact.captureRoot.trim().length > 0 && !isExistingDirectory(resolvePath(fact.captureRoot))) {
    return "root-missing";
  }
  return "out-of-scope";
}

/** Evaluates `fact`'s anchor against the root it was actually captured under, rather than a bare caller-supplied root. Wraps `anchorRootFor` + `evaluateAnchor` so the one place that knows how to turn "capture root unknown" into `unverified` (rather than handing `evaluateAnchor` a fabricated root, or a `null` it does not accept) is not re-derived at each of this function's three callers (`retrieve` below, `mem review`'s `formatReview`, and `mem show`, all in cli.ts/retrieval.ts). */
export function evaluateFactFreshness(
  fact: Fact,
  queryRoot: string,
  deadlineMs?: number,
  budgetHit?: { hit: boolean },
  cacheStore?: AnchorCacheStore,
  reasonOut?: UnverifiedReasonOut
): AnchorVerdict {
  const root = anchorRootFor(fact, queryRoot);
  if (root === null) {
    setUnverifiedReason(reasonOut, unverifiedReasonWithoutRoot(fact));
    return "unverified";
  }
  return evaluateAnchor(fact.anchor, root, deadlineMs, budgetHit, cacheStore, reasonOut);
}


/** Mirrors facets.ts's `normalizeTermKey` (trim + lowercase) exactly, and is duplicated for the same reason `normalizeSubjectForFilter` above duplicates storage.ts's `normalizeSubject`: every stored key already passed through the real function at write time, while an `options.entities` value arrives raw from a caller (the CLI's `--entity` string). Importing facets.ts here would also reverse this module's one-way dependency -- facets.ts imports `tokenize` from here. */
function normalizeEntityForFilter(entity: string): string {
  return entity.trim().toLowerCase();
}

function matchesFilters(fact: Fact, options: RetrievalOptions, now: Date): boolean {
  if (options.restrictToRoot === true && !isBoundToRoot(fact, options.root)) {
    return false;
  }
  if (options.kind !== undefined && fact.kind !== options.kind) {
    return false;
  }
  if (options.subject !== undefined && fact.subject !== normalizeSubjectForFilter(options.subject)) {
    return false;
  }
  if (options.scope !== undefined && fact.scope !== options.scope) {
    return false;
  }
  if (options.ageDays !== undefined) {
    const ageDays = ageInDays(fact.captured_at, now);
    if (!Number.isFinite(ageDays) || ageDays > options.ageDays) {
      return false;
    }
  }
  // `epoch` is optional on Fact (types.ts): an absent value means "predates the epoch column" and is treated as 0, so a legacy row is excluded by any positive bound rather than silently included.
  if (options.epochAfter !== undefined && (fact.epoch ?? 0) <= options.epochAfter) {
    return false;
  }
  if (options.entities !== undefined && options.entities.length > 0) {
    // A fact with no entry in the map carries no entities at all, so no non-empty requirement can be satisfied -- an empty set here and a missing key mean the same thing to this loop.
    const carried = options.factEntityKeys?.get(fact.id) ?? new Set<string>();
    for (const required of options.entities) {
      if (!carried.has(normalizeEntityForFilter(required))) {
        return false;
      }
    }
  }
  return true;
}

export interface RetrieveOutcome {
  /** Final, trust-annotated, self-caveating results in surfacing order. Every withheld result (`trust === "withheld"`) is always included, regardless of `totalNonWithheld`/`shownNonWithheld` or the effective limit -- only non-withheld results are ever capped. */
  readonly results: readonly RetrievedFact[];
  /** Count of non-withheld results that matched, before the default/explicit limit was applied. */
  readonly totalNonWithheld: number;
  /** Count of non-withheld results actually included in `results` (i.e. `min(totalNonWithheld, effectiveLimit)`). */
  readonly shownNonWithheld: number;
  /** How many facts' freshness verdict is a budget artifact -- `evaluateAnchor`'s shared `anchorTimeBudgetMs` deadline was already exhausted by the time that fact's anchor was evaluated, so it was forced to `"unverified"` regardless of what the predicate would otherwise have found -- rather than a genuine `affirmed`/`contradicted`/`unverified` outcome. Zero in the common case where the store is small enough (or the deadline generous enough) that every anchor finishes in time. */
  readonly anchorBudgetHits: number;
  /** How many results this call removed from `results` because the caller asked for `hintFormat`. Zero for every other caller, and that is the point rather than an omission: withheld results are *included* in `results` for an ordinary caller, so nothing was kept from it and there is nothing to disclose. Only `hintFormat` drops them, and a wire payload that drops them silently is byte-indistinguishable from one saying the project has nothing awaiting review -- which is the steady state on any install where `mem init` wired the `Stop` hook that fills the queue. */
  readonly withheldCount: number;
  /** True when no rank list existed for this call at all -- no lexical match, no embedding signal, no usefulness signal (for a non-empty query, usefulness counts only on facts the query has evidence for) -- so every fact tied at zero and `results` is ordered by recency (a pin, where present) rather than relevance. Distinct from asking whether any individual result "matched": `matchedQuery` (`RetrievedFact`) is read off the pre-fusion BM25 map alone, so it is `false` for every result of a query answered purely by embedding signal, even though that query unambiguously matched something. This field is the only reliable way to ask "was there nothing to match against at all" -- see `retrieve`'s own `zeroSignal` local, which this carries out to callers that need to say so (the seam's recall footer) without recomputing it from `results`. */
  readonly zeroSignal: boolean;
  /** True only when a backend was configured, the dense step ran for a non-empty query, and it contributed no rank list: loading it or embedding the query failed, or no candidate vector matched the query vector's length. False when none is configured, when the backend answered, and when the caller's budget was too small to try (a deliberate choice, not a degradation); a store whose vectors came from another model is flagged by the seam (`planEmbeddingRanking`), not here. */
  readonly embeddingDegraded: boolean;
}

/** Whether `fact` has been written into a rule file by the user (`Fact.codified_by` names it), which keeps it out of every injected recall. An empty or whitespace-only value counts as unset, so a blank ref can never withhold a fact. */
export function isCodified(fact: Fact): boolean {
  return typeof fact.codified_by === "string" && fact.codified_by.trim().length > 0;
}

/** Whether recall would still surface `holder`, the fact a narrowing hold names: not codified into a rule file, bound to the root being recalled (a holder recall at that root never surfaces would withhold the older fact with no replacement) and not anchor-`contradicted` (an expired `valid-until` is the case this exists for). The one definition both recall gates and the persisted release (src/reviewActions.ts) use, so the in-memory and stored verdicts cannot drift. */
export function wouldRecallSurface(holder: Fact, root: string, anchorDeadline?: number, anchorCacheStore?: AnchorCacheStore): boolean {
  return !isCodified(holder) && isBoundToRoot(holder, root) && evaluateFactFreshness(holder, root, anchorDeadline, undefined, anchorCacheStore) !== "contradicted";
}

/** Each fact's status through `liveStatusFor`, so recall reads the held status the persisted path stores. */
export function effectiveFacts(facts: readonly Fact[]): Fact[] {
  return facts.map((fact) => {
    const status = liveStatusFor(fact, fact.status);
    return status === fact.status ? fact : { ...fact, status };
  });
}

/** Options for selectVerifiedFacts; `screenHeldIds` keeps a screen-held row pending on a lapsed hold. */
export interface SelectVerifiedOptions {
  readonly root: string;
  readonly anchorDeadline?: number;
  readonly anchorCacheStore?: AnchorCacheStore;
  readonly screenHeldIds: ReadonlySet<string>;
}

/** The correctness gate `retrieve()` applies before ranking, shared with `mem dream`'s premise pool. */
export function selectVerifiedFacts(facts: readonly Fact[], options: SelectVerifiedOptions): readonly Fact[] {
  const { root, anchorDeadline, anchorCacheStore } = options;
  const released = releaseLapsedHoldsIn(
    effectiveFacts(facts),
    (holder) => wouldRecallSurface(holder, root, anchorDeadline, anchorCacheStore),
    { screenHeldIds: options.screenHeldIds }
  );
  const liveCandidates = released.filter((fact) => fact.status !== "superseded");
  const { facts: resolved } = resolveContradictions(liveCandidates);
  return resolved.filter((fact) => {
    if (fact.status !== "active" && fact.status !== "pinned") {
      return false;
    }
    return evaluateFactFreshness(fact, root, anchorDeadline, undefined, anchorCacheStore) !== "contradicted";
  });
}

/** Runs the full hybrid-retrieval + correctness-gate pipeline over `facts` and returns ranked, trust-annotated, self-caveating results. `facts` may be the full store contents — this function does its own status filtering (never surfacing `superseded` facts, recomputing contradictions fresh) so callers do not need to pre-filter by status. */
export async function retrieve(facts: readonly Fact[], options: RetrievalOptions): Promise<RetrieveOutcome> {
  const now = options.now ?? new Date();
  const anchorDeadline = budgetNow() + (options.anchorTimeBudgetMs ?? DEFAULT_ANCHOR_TIME_BUDGET_MS);

  // Superseded facts are excluded up front — "kept for audit, not surfaced" (P4) is unconditional, unlike pending/contested which can still appear (caveated) outside --hint-format. A hold whose holder is gone, superseded, pending, codified or expired is released first, from the pool as handed in: a superseded holder is dropped by the filter below.
  const released = releaseLapsedHoldsIn(
    effectiveFacts(facts),
    (holder) => wouldRecallSurface(holder, options.root, anchorDeadline, options.anchorCacheStore),
    { screenHeldIds: options.screenHeldIds }
  );
  const liveCandidates = released.filter((fact) => fact.status !== "superseded");
  const { facts: resolved } = resolveContradictions(liveCandidates);
  // A codified fact (`Fact.codified_by`) is already in a rule file the host loads, so injecting it again is redundant. Dropped after contradiction resolution, not before, so a codified fact still supersedes its rivals; clearing `codified_by` is all it takes to bring it back.
  const pool = resolved.filter((fact) => fact.status !== "superseded" && !isCodified(fact));

  // A more specific in-scope fact overrides a same-subject, different-value broader one (a project's `package-manager = pnpm` over a global `npm`). Computed over the in-scope pool *before* the kind/subject/age/entity filters, so narrowing the query never removes the overriding fact and lets the broader one resurface. A per-recall exclusion only: nothing is written to the store. An override whose anchor is contradicted is withheld itself, so it must not take the broader fact down with it.
  const shadowed =
    options.restrictToRoot === true || options.poolIsInScope === true
      ? scopeShadowedIds(
          options.restrictToRoot === true ? pool.filter((fact) => isBoundToRoot(fact, options.root)) : pool,
          (narrow) => evaluateFactFreshness(narrow, options.root, anchorDeadline, undefined, options.anchorCacheStore) !== "contradicted"
        )
      : new Set<string>();
  const filtered = pool.filter((fact) => !shadowed.has(fact.id) && matchesFilters(fact, options, now));
  if (filtered.length === 0) {
    // `zeroSignal: false` here, not `true`: this is an empty candidate pool (nothing survived scope/status filtering, possibly an empty store), not a real pool that no rank list could match against. The seam's "nothing matched this query" footer clause keys off `zeroSignal` specifically to describe the latter -- asserting it here would fire that clause for an empty store, which has nothing to do with the query at all.
    return { results: [], totalNonWithheld: 0, shownNonWithheld: 0, anchorBudgetHits: 0, withheldCount: 0, zeroSignal: false, embeddingDegraded: false };
  }

  const bm25Scores = computeBm25Scores(filtered, options.query);
  const bm25Ranked = [...filtered].sort((a, b) => {
    const delta = (bm25Scores.get(b.id) ?? 0) - (bm25Scores.get(a.id) ?? 0);
    return delta !== 0 ? delta : b.captured_at.localeCompare(a.captured_at) || compareFactIds(a.id, b.id);
  });
  // Only facts the query actually matched. The zero-score tail of `bm25Ranked` is pure recency order, and handing it to RRF made recency vote on relevance -- the same flaw the all-zero case below guards against, just hiding in the tail of an otherwise informative list. This mirrors `entityOverlapRanking` / `graphScoreRanking`, which only ever carry positive signals.
  const bm25RankIds = bm25Ranked.filter((fact) => (bm25Scores.get(fact.id) ?? 0) > 0).map((fact) => fact.id);

  let embeddingRankIds: string[] = [];
  let embeddingDegraded = false;
  // A query that trips secret screening is never handed to the embedding endpoint -- BM25 still ranks it (nothing here narrows `filtered` or skips the lexical pass), only the outbound call is skipped, mirroring the capture-side invariant that screened-out text is never sent off-machine.
  const queryTripsScreening =
    options.query.trim().length > 0 && screenForSecrets({ query: options.query }, options.secretAllowlist ?? []).length > 0;
  if (options.query.trim().length > 0 && !queryTripsScreening) {
    const { backend, failed: backendLoadFailed } = await resolveEmbeddingBackend(options.embeddingBackend, options.embeddingTimeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS);
    embeddingDegraded = backendLoadFailed;
    if (backend !== null) {
      const embeddable = filtered.filter((fact): fact is Fact & { embedding: Float32Array } => fact.embedding !== null);
      if (embeddable.length > 0) {
        const queryVector = await embedQuery(backend, options.query, options.embeddingTimeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS);
        embeddingDegraded = queryVector === null;
        if (queryVector !== null) {
          // Vectors of a different length than the query's are dropped rather than compared. `cosineSimilarity` would happily compare them over `Math.min` of the two lengths and return a confident number about two vector spaces that share no axes -- a wrong ranking with no error and no log. The store-wide version of this (a model swap) is caught earlier by `planEmbeddingRanking` in embeddings.ts; this is the per-fact backstop for a store that is mid-migration or was written by more than one backend.
          const comparable = embeddable.filter((fact) => fact.embedding.length === queryVector.length);
          embeddingDegraded = comparable.length === 0;
          const similarity = new Map<string, number>(comparable.map((fact) => [fact.id, cosineSimilarity(queryVector, fact.embedding)]));
          embeddingRankIds = [...comparable].sort((a, b) => (similarity.get(b.id) ?? -1) - (similarity.get(a.id) ?? -1) || compareFactIds(a.id, b.id)).map((fact) => fact.id);
        }
      }
    }
  }

  // Built as a list of the non-empty auxiliary lists rather than a branch per combination, so a fourth signal is one push rather than another doubling of cases.
  const entityRankIds = entityOverlapRanking(filtered, options.entityOverlap);
  const graphRankIds = graphScoreRanking(filtered, options.graphScores);

  // Which facts the query itself produced evidence for: a lexical hit, an entity or graph signal, or a place near the top of the embedding ranking. `embeddingRankIds` ranks *every* comparable fact, so on its own it would make everything "evidence"; only its head counts. Usefulness is a prior about a fact, not evidence about the query. Left ungated, a fact that was once confirmed useful fused above a genuine lexical match it had nothing to do with (and the seam's elbow cutoff then dropped the real match), and for a query nothing matched it made the rank-list set non-empty, hiding the "nothing matched" footer and the zero-signal pin ordering. With an empty query (browse / SessionStart) there is no evidence to require, so usefulness ranks as before.
  const hasQuery = options.query.trim().length > 0;
  const queryEvidenceIds = new Set<string>();
  if (hasQuery) {
    for (const ids of [bm25RankIds, entityRankIds, graphRankIds, embeddingRankIds.slice(0, QUERY_EVIDENCE_EMBED_TOP_N)]) {
      for (const id of ids) {
        queryEvidenceIds.add(id);
      }
    }
  }
  const usefulnessRankIds = usefulnessRanking(filtered, options.usefulness).filter((id) => !hasQuery || queryEvidenceIds.has(id));
  const extraRankLists = [embeddingRankIds, usefulnessRankIds, entityRankIds, graphRankIds].filter((list) => list.length > 0);

  // A BM25 list where every score is zero is a *ranking* but not a *signal*: nothing matched, so `bm25Ranked`'s sort fell through to its `captured_at` tie-break and the list is now pure recency order. Handing that to RRF lets recency vote on relevance with exactly the same weight as a real signal -- and it does the most damage on the queries embeddings exist to answer, the ones with no lexical overlap at all. Found by dogfooding, not by the suite: against a real 768-dim endpoint, "how do we roll out new versions to production" over a 4-fact store ranked `deployments use blue-green` *third*, because the recency list outvoted the embedding list everywhere except the bottom pair. Every ranking test until then used a query that did match lexically, so the zero case never reached fusion.
  const bm25IsInformative = bm25RankIds.length > 0;
  const rankLists = bm25IsInformative ? [bm25RankIds, ...extraRankLists] : extraRankLists;

  // Fusion runs only when there is something to fuse *with*: RRF over a single list is that list's own ranks relabelled, so for BM25 alone it would spend a scale change to buy nothing, and the raw scores are kept instead. An embedding-only list is the one exception -- it is already the sole signal, and RRF is simply how its ranks become scores. Note that "is this score zero" is no longer a safe way to ask "did this fact match the query": it is true of the raw-BM25 path and false under RRF, which is precisely why `matchedQuery` exists as its own field rather than being inferred from `score` downstream.
  let fusedScores: Map<string, number>;
  if (rankLists.length === 0) {
    // Nothing matched and no auxiliary signal exists: every fact ties at zero and the caller's own recency tie-break orders them, exactly as it did before any of this existed.
    fusedScores = new Map<string, number>(filtered.map((fact) => [fact.id, 0]));
  } else if (rankLists.length === 1 && bm25IsInformative) {
    // `bm25RankIds` now holds only matches, so non-matching facts are scored 0 from `filtered` (the `--delta` contract: a fact that matched nothing scores exactly 0 under raw BM25).
    fusedScores = new Map<string, number>(filtered.map((fact) => [fact.id, bm25Scores.get(fact.id) ?? 0]));
  } else {
    fusedScores = reciprocalRankFusion(rankLists);
  }

  let anchorBudgetHits = 0;
  // Pinned first, then by the score the final sort uses, then newest and id: when the shared anchor deadline runs out mid-loop, the facts cut short to `unverified` are the lowest-ranked ones, not whichever the store happened to list last. Only the evaluation order changes; `results` below is still built in `filtered` order.
  const scoreOf = (fact: Fact): number => applyKindBoost(fact, fusedScores.get(fact.id) ?? 0);
  const evaluationOrder = [...filtered].sort(
    (a, b) =>
      Number(b.status === "pinned") - Number(a.status === "pinned") ||
      scoreOf(b) - scoreOf(a) ||
      b.captured_at.localeCompare(a.captured_at) ||
      compareFactIds(a.id, b.id)
  );
  const freshnessById = new Map<string, AnchorVerdict>();
  for (const fact of evaluationOrder) {
    const budgetHit = { hit: false };
    freshnessById.set(fact.id, evaluateFactFreshness(fact, options.root, anchorDeadline, budgetHit, options.anchorCacheStore));
    if (budgetHit.hit) {
      anchorBudgetHits += 1;
    }
  }
  const results: RetrievedFact[] = filtered.map((fact) => {
    const freshness = freshnessById.get(fact.id) ?? "unverified";
    const contradiction = contradictionFromStatus(fact.status);
    // A row the injection screen holds is withheld whatever its stored status says.
    const screenHeld = options.screenHeldIds.has(fact.id);
    const trust = screenHeld ? "withheld" : classifyTrust(fact, freshness, contradiction, now);
    return {
      fact,
      score: applyKindBoost(fact, fusedScores.get(fact.id) ?? 0),
      // Read off the pre-fusion BM25 map on purpose: this is the lexical-match question, not the ranking one, and it has to keep the same meaning whether or not a second rank list exists.
      matchedQuery: (bm25Scores.get(fact.id) ?? 0) > 0,
      queryEvidence: queryEvidenceIds.has(fact.id),
      freshness,
      contradiction,
      trust,
      // The screen-hold step's placeholder: label and inspect hint only, never the body, subject or value.
      display: screenHeld
        ? `${options.hintStyle === "terse" ? TERSE_KIND_LABEL[fact.kind] : KIND_LABEL[fact.kind]} (held by the injection screen): mem show ${fact.id} to inspect`
        : buildDisplay(
        fact,
        freshness,
        contradiction,
        (options.includeDisplayCta ?? true) && options.hintStyle !== "terse",
        options.hintStyle === "terse",
        options.heldIn?.get(fact.id)
      ),
    };
  });

  const visible = options.hintFormat === true ? results.filter((result) => result.trust !== "withheld") : results;
  const withheldCount = results.length - visible.length;

  // With no rank list at all -- no query, no embedding signal, no usefulness signal (and with a query present, usefulness only counts for facts the query has evidence for, so usefulness data alone never makes a query that matched nothing look like it had signal) -- every score ties at zero and this sort falls through to its recency tie-break, so the cap below keeps the newest `limit` facts and silently drops everything older. That is exactly the shape of the `SessionStart` recall `mem init` installs, and a pinned fact is precisely the fact the user has said must not be lost: behind 20 newer facts it vanished from the one call it was pinned for. Pinned facts therefore sort ahead of the rest *only in that zero-signal case*. When any real signal exists, relevance decides and a pin changes nothing -- letting a pin outrank a lexical match would turn `mem pin` into a ranking cheat code, and a pinned fact irrelevant to the query would displace the fact that answers it.
  const zeroSignal = rankLists.length === 0;
  visible.sort((a, b) => {
    if (zeroSignal) {
      const pinDelta = Number(b.fact.status === "pinned") - Number(a.fact.status === "pinned");
      if (pinDelta !== 0) {
        return pinDelta;
      }
    }
    const delta = b.score - a.score;
    return delta !== 0 ? delta : b.fact.captured_at.localeCompare(a.fact.captured_at) || compareFactIds(a.fact.id, b.fact.id);
  });

  // Non-withheld results are capped at the effective limit; withheld results (pending/contested/ contradicted) are never subject to it -- a fact needing human attention must never be silently pushed off the end of the default result set by 20 unrelated clean facts outranking it. `superseded` is not listed: those facts were filtered out of the pool above and never get here.
  const effectiveLimit = options.limit ?? DEFAULT_RECALL_LIMIT;
  const nonWithheld = visible.filter((result) => result.trust !== "withheld");
  const shownNonWithheldResults = nonWithheld.slice(0, effectiveLimit);
  const shownIds = new Set(shownNonWithheldResults.map((result) => result.fact.id));
  const final = visible.filter((result) => result.trust === "withheld" || shownIds.has(result.fact.id));

  return {
    results: final,
    totalNonWithheld: nonWithheld.length,
    shownNonWithheld: shownNonWithheldResults.length,
    anchorBudgetHits,
    withheldCount,
    zeroSignal,
    embeddingDegraded,
  };
}
