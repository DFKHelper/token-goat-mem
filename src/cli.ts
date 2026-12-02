/** Commander-based CLI wiring for `mem` (design plan Sections 3/4/5/6, AGENTS.md's command list). This module owns argument parsing, input validation at the CLI boundary (raw `string` -> `FactKind` /`FactScope`/`FactStatus`), output formatting, and orchestration across the already-built domain modules (storage.ts, capture.ts, retrieval.ts, contradiction.ts, anchors.ts, integration-seam.ts). It does not reimplement any of their logic -- every command is a thin composition of the exported functions those modules already provide. `buildProgram()` is exported separately from `run()` so tests can construct and introspect a fresh Commander program without going through `process.argv`/`process.exit` (mirrors token-goat's own `src/cli.ts` convention). `run()` is the actual entry point `src/main.ts` calls. Exit-code / stream contract (normative for every command): - exit 0 -- success. All requested data goes to **stdout**; stderr is empty. "Nothing found" outcomes (`no matching facts`, `no facts stored`, `nothing needs review`) are successes, not errors. `--hint-format` additionally *always* exits 0, even on internal failure -- the seam fails open to an empty, well-formed TGMEM payload by design (Section 4). - exit 1 -- user/usage error: invalid arguments or option values, unknown fact id, an invalid state transition (e.g. promoting a non-pending fact), input rejected by secret screening, or a Commander parse error (unknown command, missing argument). The input was wrong; retrying the same invocation will fail the same way. - exit 2 -- internal/unexpected error: DB open/IO failure, or any bug-class exception. The input may have been fine; the environment or mem itself is what failed. Diagnostics always go to **stderr** as a single `mem: <message>` line (Commander writes its own usage diagnostics to stderr in its own format); stdout carries data only, so piping stdout is always safe. `--help`/`--version` are successes (exit 0). Every action is wrapped in `guard()`, which enforces that contract: it maps a thrown error to a single `mem: <message>` stderr line and `process.exitCode` 1 or 2 (`UsageError` and the capture module's validation/secret errors are user errors; everything else is internal) -- never a partial stack trace, never a hard `process.exit()` (that would truncate buffered stdout on Windows pipes; letting the event loop drain naturally, same as token-goat's `main.ts` shim, guarantees output flushes first). */

import { existsSync } from "node:fs";

import { Command } from "commander";
import type Database from "better-sqlite3";

import { anchorPathWithinRoot, evaluateAnchor, extractAnchorableTargets, mentionsAnchorableTarget, type AnchorVerdict, type UnverifiedReason, type UnverifiedReasonOut } from "./anchors.js";
import {
  captureExplicit,
  captureSuggested,
  loadAllowlist,
  mergedFactScreenContext,
  parseCapturedAtOrThrow,
  resolveScopeRepo,
  screenForSecrets,
  screenMergedFactOrThrow,
  screenReviewReasonOrThrow,
  validateFactEditOrThrow,
  validateFactFieldsOrThrow,
  type CaptureExplicitInput,
  type CaptureSuggestedInput,
} from "./capture.js";
import { detectContradictions, isNarrowingHold } from "./contradiction.js";
import { ageInDays, daysAgoIso } from "./timeUtils.js";
import { registerBackupCommands } from "./backupCommands.js";
import { registerDoctorCommand } from "./doctor.js";
import { createProbeBudget, wiringHomeFromEnv } from "./doctorWiring.js";
import { registerHookCommand } from "./hookCommand.js";
import { appendHookOutcome } from "./hookOutcomes.js";
import { registerReflectCommand } from "./reflect.js";
import { findRelatedFacts, type RelatedFact } from "./related.js";
import { formatAuditLine, registerLogCommand } from "./timeline.js";
import { promotePending, releaseStaleNarrowingHolds, rejectPending, undoReject } from "./reviewActions.js";
import { reconcileContradictions, setStatusWithAudit } from "./transitions.js";
import { eligibilityOf, holdReasons, isLagHeld, isLiveFact, liveStatusFor } from "./eligibility.js";
import {
  assertNonNegativeFlag,
  assertTranscriptReadable,
  assertPositiveFlag,
  DEFAULT_LIST_LIMIT,
  EXIT_SUCCESS,
  EXIT_USER_ERROR,
  exitCodeForError,
  extractErrorMessage,
  err,
  formatJsonOrNull,
  guard,
  resolveIdArgOrThrow,
  resolveRoot,
  shortFactId,
  truncationNotice,
  UsageError,
  withDb,
  writeOutput,
} from "./cliRuntime.js";

// The exit-code contract is part of cli.ts's public surface (index.ts re-exports it); it is defined in cliRuntime.ts so command modules can share it without importing cli.ts.
export { EXIT_INTERNAL_ERROR, EXIT_SUCCESS, EXIT_USER_ERROR, UsageError } from "./cliRuntime.js";
import {
  dream,
  DREAM_API_KEY_ENV,
  DREAM_MODEL_ENV,
  DREAM_URL_ENV,
} from "./dream.js";
import { resolveDreamBackend } from "./dreamBackend.js";
import { hooksSkipped } from "./hookGuard.js";
import { findNarrowingPairs, formatNarrowingPairs } from "./narrowing.js";
import {
  DEFAULT_DUPLICATE_THRESHOLD,
  DEFAULT_STALE_AGE_DAYS,
  findCrossProjectDuplicates,
  findCrossScopeDuplicates,
  findDuplicateReport,
  findGraphStaleFacts,
  findRelatedFactPairs,
  findStaleFacts,
  crossScopePairStillValid,
  pairStillValid,
  staleCutoff,
  type CrossProjectDuplicateGroup,
  type CrossScopeDuplicate,
  type DuplicateReport,
  type RefusedPair,
  type GraphStaleFact,
  type RelatedFactPair,
} from "./consolidate.js";
import {
  findForgetReason,
  findSupersedingFactId,
  FORGET_REASON_MARKER,
  FORGET_REASONS,
  type ForgetReason,
  insertAuditLog,
  isForgetReason,
  lastStateChangingAuditRow,
  listAuditLogForFact,
  openDbReadOnly,
  resolveDbPath,
  SUPERSEDED_AS_DUPLICATE_PREFIX,
  SUPERSEDED_BY_FACT_PREFIX,
} from "./db.js";
import {
  EMBED_API_KEY_ENV,
  EMBED_MODEL_ENV,
  EMBED_URL_ENV,
  EmbeddingConfigError,
  planEmbeddingRanking,
  readEmbeddingConfig,
  resolveConfiguredEmbeddingBackend,
} from "./embeddings.js";
import { importFromJson, JSON_EXPORT_SCHEMA_VERSION, planImportFromJson, type ImportTrust } from "./exportImport.js";
import { loadExportTrustKey, trustFieldsFor } from "./exportTrust.js";
import { ZERO_WIDTH_SPACE } from "./hiddenCodePoints.js";
import { checkCodifiedBy, escapeForTerminal } from "./storedValues.js";
import { importFromMarkdown, planImportFromMarkdown, type ImportOutcome } from "./import.js";
import {
  checkClaudeHookHealth,
  createMemProbeCache,
  claudeHookEventsFor,
  describeHookGap,
  getToolWiring,
  resolveBinaryOnPath,
  TOOL_NAMES,
  WiringUserUnsupportedError,
  type ClaudeHookHealth,
  type ToolName,
  type WiringOpts,
  type WiringPlan,
  type WiringResult,
} from "./wiring.js";
import {
  buildHintFormat,
  FOLLOW_UP_REVIEW,
  FOLLOW_UP_SHOW_DETAIL,
  type HintFormatOptions,
} from "./integration-seam.js";
import { readHookEnvelope, type HookEnvelope } from "./hook-envelope.js";
import { markPromptBlockSent, promptBlockSent, resetPromptBlock } from "./promptBlockState.js";
import { fileTranscriptSuggestions } from "./sessionCapture.js";
import {
  anchorRootFor,
  anchorRootsFor,
  compareFactIds,
  decayedConfidence,
  evaluateFactFreshness,
  isCodified,
  isDecayedBelowGroundTruth,
  retrieve,
  selectVerifiedFacts,
  DEFAULT_EMBEDDING_TIMEOUT_MS,
  type RetrievalOptions,
} from "./retrieval.js";
import { isBoundToRoot } from "./projectIdentity.js";
import {
  clearAllEmbeddings,
  createAnchorCacheStore,
  createBufferedAnchorCacheStore,
  deleteFact,
  deleteAnchorCacheOlderThan,
  deleteRecallLogOlderThan,
  deleteSourcesOlderThan,
  getEmbeddingMeta,
  getEntityKeysByFact,
  getEntityOverlapForQuery,
  newEditHoldFor,
  getEpoch,
  getFactById,

  getUsefulnessCounts,
  listEntityCounts,
  listFacts,
  listFactsNeedingEmbedding,
  listRecallSets,
  listFactsNeedingTerms,
  listSourcesForFact,
  listTermsForFact,
  markFactsSurfaced,
  markRecallUsed,
  persistAnchorVerdicts,
  prefetchAnchorCache,
  replaceFactTerms,
  rowAfterUpdate,
  setEmbeddingMeta,
  setFactStatusChangedAt,
  updateFact,
  listScreenHeldIds,
  upsertFactLink,
} from "./storage.js";
import { extractFacets } from "./facets.js";
import { getGraphScoresForQuery } from "./factgraph.js";
import { FACT_KINDS, FACT_SCOPES, FACT_STATUSES, factNounPhrase } from "./types.js";
import type { AuditLogRow } from "./db.js";
import type { Fact, FactFilter, FactKind, FactScope, FactStatus, FactUpdate, Source } from "./types.js";

/** Longest a single before/after value is allowed to be in an audit `detail` line. Long enough to identify the change, short enough that an edited 500-character fact does not turn one audit row into a second copy of the store. */
const AUDIT_VALUE_PREVIEW_LENGTH = 120;

/** Smallest recall set whose complete confirmation `mem used` refuses without `--all`; with one or two surfaced facts, naming them all is plausibly honest. */
const RUBBER_STAMP_MIN_FACTS = 3;

/** Renders a value for an audit `detail` line without truncating it -- for the side of an edit the store is about to forget. */
function auditValueWhole(value: string | number | null | undefined): string {
  return value === null || value === undefined ? "(none)" : String(value);
}

function auditValuePreview(value: string | number | null | undefined): string {
  if (value === null || value === undefined) {
    return "(none)";
  }
  const text = String(value);
  return text.length > AUDIT_VALUE_PREVIEW_LENGTH ? `${text.slice(0, AUDIT_VALUE_PREVIEW_LENGTH)}...` : text;
}

/** Every field `mem edit` can change, in the order `describeEdit` walks them. The single list driving three things that previously would have had to agree by convention rather than by construction: the before/after pairs `describeEdit` diffs into the audit `detail` line, the prior-value payload `buildEditPriorPayload` records for `mem edit --undo`, and the patch `undoEdit` replays through `updateFact`. One list here means a field added to `FactUpdate` only has to be added once for all three to pick it up, instead of three lists silently drifting apart. */
const EDITABLE_FACT_FIELDS = ["text", "subject", "value", "anchor", "why", "codified_by", "scope", "scopeRoot", "scopeRepo", "captureRoot", "status", "confidence"] as const;
type EditableFactField = (typeof EDITABLE_FACT_FIELDS)[number];

function isEditableFactField(field: string): field is EditableFactField {
  return (EDITABLE_FACT_FIELDS as readonly string[]).includes(field);
}

/** Free-text editable fields a secret pattern could plausibly hide in -- the same set `screenInputOrThrow` screens on capture/edit of the *new* value. `scope`/`status` are fixed enums, `scopeRoot`/`scopeRepo` are filesystem paths, and `confidence` is a number: none of those are worth running through pattern/entropy screening. */
const AUDIT_SCREENED_FIELDS: ReadonlySet<EditableFactField> = new Set(["text", "subject", "value", "anchor", "why"]);

/** Prefix stamped onto a prior value that tripped secret screening on its way into the audit log. `undoEdit` matches on it: a redacted prior value is not a value, and restoring it would write the marker itself in as the fact's text while reporting success. */
const REDACTED_PRIOR_VALUE_PREFIX = "[redacted: possible secret -- ";

/** Screens a field's *prior* value -- the one an edit is about to duplicate into the audit `detail`/`prior_json` -- with the same heuristic `screenInputOrThrow` runs on the *new* value. Capture screening is deny-by-default but not a guarantee (S7): a secret that slipped past it once must not gain a second, unforgettable at-rest copy just because it happened to be the value an edit is replacing, one `mem forget` of the fact does not touch. Never throws -- the fact's own text already passed or failed screening at capture time; this only decides what may travel into the audit log. */
function redactPriorValueIfSecret(
  field: EditableFactField,
  value: string | number | null | undefined,
  allowlist: readonly string[],
  screenContext: string
): string | number | null | undefined {
  if (!AUDIT_SCREENED_FIELDS.has(field) || typeof value !== "string" || value.length === 0) {
    return value;
  }
  const matches = screenForSecrets({ [field]: value }, allowlist, screenContext);
  if (matches.length === 0) {
    return value;
  }
  return `${REDACTED_PRIOR_VALUE_PREFIX}${matches.map((match) => match.patternName).join(", ")}]`;
}

/** Audit detail for `mem edit`, recording what each edited field said *before*. The previous wording recorded only which field names changed, so the audit log could say a fact's text was edited but never what it used to say -- and since `mem edit` overwrites in place, that made the prior value unrecoverable from the store at all. A fact's whole value is that it can be trusted, and "it says X now, it said Y before, and Y is gone" is the one question an audit trail of an edit exists to answer. Deliberately a `detail` string rather than a version chain: a full history table is a schema migration and a retention policy bought for a question the audit log can already answer. The *prior* value is recorded whole; only the new one is previewed. Truncating both was a defect measured against the built bundle: editing a 223-character fact left 103 characters recorded nowhere in the store, while AGENTS.md promised "an edited fact's previous text is recorded there and nowhere else" -- so the log kept a prefix of the one value it exists to preserve. The asymmetry is the whole point of the trade the previous wording tried to make: the new value is never lost (it is the fact's current text, one column away in the same row), so previewing it costs nothing, and the growth this bounds is at most one prior value per changed field. */
function describeEdit(before: Fact, after: Fact, patch: FactUpdate, allowlist: readonly string[], screenContext: string): string {
  const changes = Object.keys(patch)
    .map((field) => {
      if (!isEditableFactField(field)) {
        return field;
      }
      const old = before[field];
      const now = after[field];
      // A field named in the patch whose value did not actually move is still worth recording as touched, but without a misleading "X -> X" arrow. Compared before redaction: redacting `old` but not `now` would otherwise make an unchanged secret-bearing field look "changed".
      return old === now
        ? `${field} (unchanged)`
        : `${field}: ${auditValueWhole(redactPriorValueIfSecret(field, old, allowlist, screenContext))} -> ${auditValuePreview(now)}`;
    })
    .join("; ");
  return `edited ${changes}`;
}

/** The reversal payload `mem edit --undo` needs: a JSON object of only the fields `patch` actually touched, each mapped to the value `before` held for it. Scoped to the touched fields rather than every editable field on the fact so an edit that only ever set `--text` cannot be undone into clobbering a `--scope` no one asked to change back. */
function buildEditPriorPayload(before: Fact, patch: FactUpdate, allowlist: readonly string[], screenContext: string): string {
  // Marks a row this code wrote, so undo can tell a legacy row (no status recorded) from a non-status edit that never needed one.
  const prior: Partial<Record<EditableFactField, unknown>> & { statusTracked?: true; statusChangedAt?: string | null } = { statusTracked: true };
  // An edit that demotes an active or pinned fact also records its status, so undo restores the status the edit changed.
  const demotes = !("status" in patch) && isLiveFact(before) && liveStatusFor(rowAfterUpdate(before, patch), before.status) !== before.status;
  const touched: FactUpdate = demotes ? { ...patch, status: before.status } : patch;
  for (const field of EDITABLE_FACT_FIELDS) {
    if (field in touched) {
      prior[field] = redactPriorValueIfSecret(field, before[field], allowlist, screenContext);
    }
  }
  // The status_changed_at a status write overwrites: undo puts it back. A legacy row has no such key and keeps the stamp undo writes.
  if ("status" in touched) {
    prior.statusChangedAt = before.status_changed_at ?? null;
  }
  return JSON.stringify(prior);
}

/** Refuses to edit a `source_type=user` fact unless the caller passes `--force`. Promotion into ground truth is already gated hard -- `captureSuggested` caps a derived fact's confidence at 0.6, and only `mem review --promote` activates a pending one -- but mutation of an already-active fact was not: `mem edit` treated a fact the user typed themselves exactly like one `mem` inferred on its own. `--force` is a per-invocation override, not a stored flag on the fact -- there is deliberately no `facts.read_only` column. That would be a second axis of a distinction `source_type` already makes (a fact is either user-stated or derived; a read-only bit would just restate "user-stated" with its own storage and its own drift risk to keep in sync). The tradeoff this leaves is honest, not hidden: a *derived* fact has no equivalent protection through this guard, and there is currently no way to ask for one. */
function guardUserFactEditOrThrow(fact: Fact, force: boolean | undefined): void {
  if (fact.source_type === "user" && force !== true) {
    throw new UsageError(
      `fact ${fact.id} is source_type=user -- editing a user-stated fact requires --force ` +
        "(mem edit --undo can walk an edit back if this was a mistake)"
    );
  }
}

const HELD_EDIT_NOTICE =
  "held pending for review: the screen holds this text from a non-user source -- resolve it with `mem review`\n";

/** Reverses the most recent `mem edit` on a fact, restoring every field that edit touched to the value `buildEditPriorPayload` recorded for it -- `mem review --undo`'s `undoReject` pattern applied to `mem edit`, which had no equivalent: an edit overwrote a fact in place with no way to walk it back through the CLI, only by hand-editing the database. Refuses on anything other than the fact's own last audit row being a recoverable `edit`: a fact whose last action was a `pin`/`forget`/earlier `edit_undo` names that action instead of guessing, and a fact whose last edit predates the `prior_json` column (or was itself an `edit_undo`, which never records one) refuses cleanly rather than restoring nothing and reporting success. */
function undoEdit(db: Database.Database, id: string, root: string): string {
  const fact = resolveIdArgOrThrow(db, id);
  const last = lastStateChangingAuditRow(db, fact.id);
  if (last?.event !== "edit") {
    throw new UsageError(
      `fact ${fact.id}'s last recorded action was not an edit (last recorded action: ${last?.event ?? "none"}) -- ` +
        "--undo reverses `mem edit` only"
    );
  }
  if (last.priorJson === undefined) {
    throw new UsageError(`fact ${fact.id}'s last edit has no recoverable prior value recorded -- nothing to undo`);
  }
  const { statusTracked, statusChangedAt, ...patch } = JSON.parse(last.priorJson) as FactUpdate & { statusTracked?: true; statusChangedAt?: string | null };
  // A prior value that tripped secret screening was never stored -- the marker was stored in its place. Restoring it would write "[redacted: possible secret -- ...]" in as the fact's text and report success, which is worse than refusing: the original is gone either way, but a refusal says so. The fact's current value is untouched and still settable by hand with `mem edit`.
  const redactedFields = Object.entries(patch)
    .filter(([, value]) => typeof value === "string" && value.startsWith(REDACTED_PRIOR_VALUE_PREFIX))
    .map(([field]) => field);
  if (redactedFields.length > 0) {
    throw new UsageError(
      `fact ${fact.id}'s prior ${redactedFields.join(", ")} tripped secret screening at edit time and was ` +
        "redacted rather than recorded, so there is nothing safe to restore -- set the field explicitly with `mem edit`"
    );
  }
  // The restored state is screened like a forward edit, so an allowlist entry removed since the edit, or context added to the fact since, is honoured before anything is written.
  screenMergedFactOrThrow(db, fact, patch, root, "edit_undo");
  const createdHold = newEditHoldFor(fact, patch) !== null;
  const tx = db.transaction((): Fact => {
    const restored = updateFact(db, fact.id, patch);
    if (statusChangedAt !== undefined) {
      setFactStatusChangedAt(db, fact.id, statusChangedAt);
    }
    if (restored === undefined) {
      throw new UsageError(`no such fact: ${fact.id}`);
    }
    insertAuditLog(db, {
      event: "edit_undo",
      factId: fact.id,
      detail: `undid edit, restored ${Object.keys(patch).join(", ")}`,
    });
    releaseStaleNarrowingHolds(db);
    return restored;
  });
  // BEGIN IMMEDIATE: `updateFact` reads before writing; see storage.insertFact.
  const restoredFact = tx.immediate();
  if (statusTracked !== true && !("status" in patch) && restoredFact.status === "pending") {
    process.stderr.write(`fact ${fact.id} is ${restoredFact.status}: its status was not recorded for this edit, so undo restored the text only\n`);
  }
  if (createdHold) {
    process.stdout.write(HELD_EDIT_NOTICE);
  }
  return fact.id;
}

// ─────────────────────────────────────────────────────────────────────────── CLI-boundary validation ───────────────────────────────────────────────────────────────────────────


/** `--codified-by <ref>`: the trimmed reference, or null for an empty one (which clears the field and so restores injection). Refuses control characters and anything longer than the shared limit (src/storedValues.ts), since the ref is printed back by `mem show` and `mem review`. */
function parseCodifiedBy(raw: string): string | null {
  const checked = checkCodifiedBy(raw);
  if (!checked.ok) {
    throw new UsageError(`--codified-by must be ${checked.reason}`);
  }
  return checked.value;
}

function parseFactKind(raw: string): FactKind {
  if (!FACT_KINDS.includes(raw as FactKind)) {
    throw new UsageError(`invalid kind "${raw}" (expected one of ${FACT_KINDS.join(", ")})`);
  }
  return raw as FactKind;
}

function parseFactScope(raw: string): FactScope {
  if (!FACT_SCOPES.includes(raw as FactScope)) {
    throw new UsageError(`invalid scope "${raw}" (expected one of ${FACT_SCOPES.join(", ")})`);
  }
  return raw as FactScope;
}

const EXPORT_FORMATS = ["json", "md"] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];

function parseExportFormat(raw: string): ExportFormat {
  if (!EXPORT_FORMATS.includes(raw as ExportFormat)) {
    throw new UsageError(`invalid --format "${raw}" (expected one of ${EXPORT_FORMATS.join(", ")})`);
  }
  return raw as ExportFormat;
}

const HINT_STYLES = ["full", "terse"] as const;
type HintStyle = (typeof HINT_STYLES)[number];

function parseHintStyle(raw: string): HintStyle {
  if (!HINT_STYLES.includes(raw as HintStyle)) {
    throw new UsageError(`invalid --hint-style "${raw}" (expected one of ${HINT_STYLES.join(", ")})`);
  }
  return raw as HintStyle;
}

function parseFactStatusList(raw: string): FactStatus | readonly FactStatus[] {
  const values = raw
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  for (const value of values) {
    if (!FACT_STATUSES.includes(value as FactStatus)) {
      throw new UsageError(`invalid status "${value}" (expected one of ${FACT_STATUSES.join(", ")})`);
    }
  }
  const [only] = values;
  return values.length === 1 && only !== undefined ? only as FactStatus : (values as FactStatus[]);
}

function parseToolName(raw: string): ToolName {
  if (!TOOL_NAMES.includes(raw as ToolName)) {
    throw new UsageError(`invalid tool "${raw}" (expected one of ${TOOL_NAMES.join(", ")})`);
  }
  return raw as ToolName;
}

/** `TOKEN_GOAT_MEM_RETRIEVAL_BUDGET_MS`: test/advanced override for the hint-format soft time budget (`RETRIEVAL_BUDGET_MS` in integration-seam.ts). Subprocess-level tests drive the built bundle under a fully loaded runner, where the 150ms default blows and turns a selection assertion into a timing one; the in-process seam tests already override it the same way through `HintFormatOptions`. Ignored unless it parses as a positive integer. */
function retrievalBudgetOverride(): number | undefined {
  const raw = process.env["TOKEN_GOAT_MEM_RETRIEVAL_BUDGET_MS"];
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 && String(parsed) === raw.trim() ? parsed : undefined;
}

function parseContextFiles(raw: string | undefined): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const files = raw
    .split(",")
    .map((file) => file.trim())
    .filter((file) => file.length > 0);
  return files.length > 0 ? files : undefined;
}

// ─────────────────────────────────────────────────────────────────────────── DB lifecycle + error handling ───────────────────────────────────────────────────────────────────────────

/** Wall clock for the post-capture embedding round trip. Small on purpose: `mem remember` is an interactive command whose real work is already finished by the time this runs, so the vector is worth waiting a moment for and not worth waiting on. An endpoint slower than this loses the vector, which `mem embed` picks up later. */
const CAPTURE_EMBED_TIMEOUT_MS = 2_000;

/** Texts per `mem embed` request. One round trip per batch rather than per fact is the whole reason `embedBatch` exists; 32 keeps a batch small enough that a failure loses little work. */
const EMBED_BATCH_SIZE = 32;

/** Reads the embeddings config for a command that owes the user a diagnosis rather than a shrug. The fail-open callers (recall, the seam, post-capture) go through `resolveConfiguredEmbeddingBackend`, which returns `null` for both "off" and "misconfigured". For `mem embed` those are different answers and both are user errors worth naming: running it with no endpoint set is not a silent no-op. */
function readEmbeddingConfigForCommand(): { readonly url: string; readonly model: string } {
  let config;
  try {
    config = readEmbeddingConfig();
  } catch (error) {
    throw new UsageError(error instanceof EmbeddingConfigError ? error.message : extractErrorMessage(error));
  }
  if (config === null) {
    throw new UsageError(
      `embeddings are not configured; set ${EMBED_URL_ENV} to an OpenAI-compatible endpoint and ${EMBED_MODEL_ENV} to a model name (${EMBED_API_KEY_ENV} is optional)`
    );
  }
  return config;
}

/** Best-effort: computes and stores an embedding for a fact that was just captured. Lives here rather than in capture.ts deliberately. `writeFact` inserts the fact and its audit row inside a single synchronous transaction; awaiting a network call there would put an HTTP round trip inside a write transaction and turn every capture path async to buy nothing -- the vector is a ranking optimization, not part of the fact. Running after capture also means running strictly after capture.ts's secret screening, and that ordering is a security property rather than an accident: text that fails screening is never stored, never returned, and so can never be handed to a configured embeddings endpoint. Nothing here may fail the capture. The fact is already durable and its id already printed, so every failure -- unconfigured, unreachable, slow, malformed, or a model that disagrees with the store's -- is swallowed without touching the exit code or stdout. */
async function attachEmbeddingBestEffort(fact: Fact): Promise<void> {
  const backend = resolveConfiguredEmbeddingBackend(process.env, { timeoutMs: CAPTURE_EMBED_TIMEOUT_MS });
  if (backend === null) {
    return;
  }
  try {
    const vector = await backend.embed(fact.text);
    await withDb((db) => {
      const recorded = getEmbeddingMeta(db);
      if (recorded === undefined) {
        updateFact(db, fact.id, { embedding: vector });
        setEmbeddingMeta(db, { model: backend.model, dimension: vector.length });
        return;
      }
      // A store whose vectors came from another model stays untouched: adding one vector from a second model is exactly the mixed-vector-space corruption `mem embed --all` exists to resolve, and it would be permanent and invisible.
      if (recorded.model === backend.model && recorded.dimension === vector.length) {
        updateFact(db, fact.id, { embedding: vector });
      }
    });
  } catch {
    // Intentionally silent: see the doc comment above.
  }
}

// ─────────────────────────────────────────────────────────────────────────── Formatting ───────────────────────────────────────────────────────────────────────────

function formatFactSummary(fact: Fact): string {
  const kv = fact.subject !== null ? ` ${escapeForTerminal(fact.subject)}=${escapeForTerminal(fact.value ?? "")}` : "";
  const scopeRoot = fact.scope !== "global" ? (fact.scopeRoot ?? null) : null;
  const binding = scopeRoot !== null ? ` @${escapeForTerminal(scopeRoot)}` : "";
  return `${fact.id}  [${fact.kind}/${liveStatusFor(fact, fact.status)}${binding}]${kv}  ${escapeForTerminal(fact.text)}`;
}

/** What `mem show` knows about the fact that replaced this one: the id recovered from the audit log, and the winner itself when it is still in the store (`mem gc` can prune it, and it may since have been superseded in turn -- its own `status` is what says so). */
interface SupersessionEdge {
  readonly winnerId: string;
  readonly winner: Fact | undefined;
}

/** Renders the supersession edge, or nothing when the fact was not superseded. A superseded fact with no known edge is stated rather than omitted: "retired, cause unknown" is a different and equally useful answer to "what happened to this?" than silence, which the reader would otherwise have to disambiguate from a missing feature. `edge === null` means only "no supersession edge was found in this store's audit log" -- it does NOT mean "nothing superseded this fact". `findSupersedingFactId` (src/db.ts) reads the edge out of `audit_log`. `mem export` carries the edge forward as an optional `superseded_by` field (`factToExportJson`), and `mem import --from-json` restores it as a fresh audit row once every fact in the file has landed (`importFromJson`), so a fact superseded before an export/import round trip keeps its edge as long as the export recorded a winner and that winner resolves somewhere the file or the target store can see. `unknown` below is therefore no longer a blanket casualty of export/import -- it now means either a genuine terminal retirement that never named a winner (`mem forget`, staleness), or a named winner that does not resolve anywhere reachable. */
function formatSupersessionLine(fact: Fact, edge: SupersessionEdge | null): string | null {
  if (fact.status !== "superseded") {
    return null;
  }
  if (edge === null) {
    return "superseded_by: unknown (no supersession edge recorded in this store's audit log -- " +
      "could be a genuine terminal retirement (forget/reject/staleness), or a named winner that " +
      "does not resolve in this store, e.g. an export/import whose winner id was never found)";
  }
  if (edge.winner === undefined) {
    return `superseded_by: ${edge.winnerId} (no longer in the store -- pruned by mem gc)`;
  }
  return `superseded_by: ${edge.winnerId} (${edge.winner.status}): ${escapeForTerminal(edge.winner.text)}`;
}

/** The optional sections `mem show` adds below a fact's core fields: its audit history, related facts, and the forget reason of a retired fact. */
interface FactDetailOptions {
  readonly history?: readonly AuditLogRow[];
  readonly related?: readonly RelatedFact[] | null;
  readonly forgetReason?: ForgetReason | null;
  readonly freshnessReason?: UnverifiedReason;
}

/** A verdict as printed: an `unverified` one carries its reason in parentheses, any other prints bare. */
function formatVerdict(verdict: AnchorVerdict, reason: UnverifiedReason | undefined): string {
  return verdict === "unverified" && reason !== undefined ? `${verdict} (${reason})` : verdict;
}

function formatFactDetail(
  fact: Fact,
  freshness: AnchorVerdict,
  sources: readonly Source[],
  edge: SupersessionEdge | null,
  { history = [], related = null, forgetReason = null, freshnessReason }: FactDetailOptions = {}
): string {
  const scopeRoot = fact.scopeRoot ?? null;
  const confidenceLine = (() => {
    if (fact.kind === "preference" && fact.status !== "pinned") {
      const now = new Date();
      const decayed = decayedConfidence(fact, now);
      const isBelowFloor = isDecayedBelowGroundTruth(fact, now);
      // Decay is continuous, so `decayed < confidence` is true within seconds of capture and would print "(decayed to 1.00)" on every healthy preference -- clutter that says nothing. The note appears only once the decayed value differs at the precision it is printed to.
      const decayNote = isBelowFloor
        ? ` (decayed to ${decayed.toFixed(2)}, below ground truth; refresh with mem remember or mem pin to reaffirm)`
        : decayed.toFixed(2) !== fact.confidence.toFixed(2)
          ? ` (decayed to ${decayed.toFixed(2)})`
          : "";
      return `confidence: ${fact.confidence}${decayNote}`;
    }
    return `confidence: ${fact.confidence}`;
  })();
  const lines: string[] = [
    `id: ${fact.id}`,
    `kind: ${fact.kind}`,
    `status: ${liveStatusFor(fact, fact.status)}`,
    ...[formatPendingHoldLine(fact)].filter((line): line is string => line !== null),
    `text: ${escapeForTerminal(fact.text)}`,
    `subject: ${escapeForTerminal(fact.subject ?? "(none)")}`,
    `value: ${escapeForTerminal(fact.value ?? "(none)")}`,
    `scope: ${fact.scope}${scopeRoot !== null ? ` (${escapeForTerminal(scopeRoot)})` : ""}`,
    `source_type: ${fact.source_type}`,
    `source_ref: ${escapeForTerminal(fact.source_ref ?? "(none)")}`,
    `why: ${escapeForTerminal(fact.why ?? "(none)")}`,
    ...(isCodified(fact) ? [`codified_by: ${fact.codified_by ?? ""}  (withheld from recall; clear with mem edit ${fact.id} --codified-by "")`] : []),
    `captured_at: ${fact.captured_at}`,
    `anchor: ${escapeForTerminal(fact.anchor ?? "(none)")}  freshness=${formatVerdict(freshness, freshnessReason)}`,
    confidenceLine,
  ];
  const supersession = formatSupersessionLine(fact, edge);
  if (supersession !== null) {
    lines.push(supersession);
  }
  if (forgetReason !== null) {
    lines.push(`forget_reason: ${forgetReason}`);
  }
  if (sources.length > 0) {
    lines.push("sources:");
    for (const source of sources) {
      lines.push(`  - [${source.storedAt}] ${escapeForTerminal(source.excerpt)}`);
    }
  }
  // The audit log has recorded every capture, edit, pin, and status change since the first release and nothing could read it back, so the trail that exists so this tool's output can be trusted was write-only. It matters most for `mem edit`, which overwrites text in place: the previous wording lives nowhere else in the store once the row is updated.
  if (history.length > 0) {
    lines.push("history:");
    for (const entry of history) {
      lines.push(`  - ${formatAuditLine(entry)}`);
    }
  }
  if (related !== null) {
    if (related.length === 0) {
      // Stated rather than omitted, for the same reason a superseded-with-no-edge fact gets a line above instead of silence: "shares no terms with anything else in scope" is a real answer, not a missing feature the reader has to disambiguate from a broken query.
      lines.push("related: none -- no other fact in scope shares an entity or topic with this one");
    } else {
      lines.push("related:");
      for (const { fact: candidate, score } of related) {
        const caveat = relatedTrustCaveat(candidate.status);
        lines.push(
          `  - ${formatFactSummary(candidate)}${caveat !== null ? ` (${caveat})` : ""}  [shared=${score}]`
        );
      }
    }
  }
  return lines.join("\n");
}

/** Same "pending, unconfirmed" / "contested, excluded" wording `buildDisplay` (retrieval.ts) already uses to flag a withheld fact -- reused verbatim rather than reintroducing a second vocabulary for the same two states. Not routed through `classifyTrust` itself: that needs a freshness verdict and a pool-wide contradiction scan, both of which `retrieve()` already pays for on its own results: for a related fact, pending/contested is fully determined by its own `status` column. */
function relatedTrustCaveat(status: FactStatus): string | null {
  if (status === "pending") {
    return "pending, unconfirmed";
  }
  if (status === "contested") {
    return "contested, excluded";
  }
  return null;
}

/** Plain-JSON projection of a `Fact`, shared by `mem export`, `mem list --json`, and `mem show --json`. */
interface ExportedFactJson {
  readonly id: string;
  readonly text: string;
  readonly kind: FactKind;
  readonly subject: string | null;
  readonly value: string | null;
  readonly scope: FactScope;
  readonly scopeRoot: string | null;
  readonly scopeRepo: string | null;
  readonly captureRoot: string | null;
  readonly source_type: Fact["source_type"];
  readonly source_ref: string | null;
  readonly why: string | null;
  readonly captured_at: string;
  readonly anchor: string | null;
  readonly status: FactStatus;
  readonly confidence: number;
  readonly last_surfaced_at: string | null;
  readonly prior_status: FactStatus | null;
  /** Optional on the wire: an export written before these columns existed omits them, and a null is the same as absent. */
  readonly held_by?: string | null;
  readonly codified_by?: string | null;
  readonly captured_host?: string | null;
  readonly captured_model?: string | null;
  readonly captured_project?: string | null;
  /** The row's approval (`review` or `import`), the field its export trust tag covers (src/exportTrust.ts). */
  readonly approved_by?: Fact["approval"];
  /** Present only when `status` is `"superseded"`. The winner's id, or `null` when no supersession edge is known -- see `factToExportJson`. */
  readonly superseded_by?: string | null;
  readonly embedding?: number[] | null;
}

/** Projects a `Fact` to its plain-JSON shape. `includeEmbedding` defaults to `true` (matching `mem export`'s existing full-fidelity behavior, unchanged by this extraction); `mem list --json` / `mem show --json` pass `false` to drop the field entirely (large, usually null, an internal retrieval-only detail -- see the design plan's council/GLM synthesis). */
function factToExportJson(
  fact: Fact,
  options: { readonly includeEmbedding?: boolean; readonly supersededBy?: string | null } = {}
): ExportedFactJson {
  const includeEmbedding = options.includeEmbedding ?? true;
  return {
    id: fact.id,
    text: fact.text,
    kind: fact.kind,
    subject: fact.subject,
    value: fact.value,
    scope: fact.scope,
    scopeRoot: fact.scopeRoot ?? null,
    scopeRepo: fact.scopeRepo ?? null,
    captureRoot: fact.captureRoot ?? null,
    source_type: fact.source_type,
    source_ref: fact.source_ref,
    why: fact.why ?? null,
    captured_at: fact.captured_at,
    anchor: fact.anchor,
    status: liveStatusFor(fact, fact.status),
    confidence: fact.confidence,
    last_surfaced_at: fact.last_surfaced_at ?? null,
    prior_status: fact.prior_status ?? null,
    held_by: fact.held_by ?? null,
    codified_by: fact.codified_by ?? null,
    captured_host: fact.captured_host ?? null,
    captured_model: fact.captured_model ?? null,
    captured_project: fact.captured_project ?? null,
    approved_by: fact.approval,
    // Only meaningful for a superseded fact -- omitted (not `null`) for every other status so an untouched call site (mem list --json, mem show --json's embedded `fact`) does not start asserting `superseded_by: null` for a fact nobody checked the audit log for.
    ...(fact.status === "superseded" ? { superseded_by: options.supersededBy ?? null } : {}),
    ...(includeEmbedding ? { embedding: fact.embedding === null ? null : Array.from(fact.embedding) } : {}),
  };
}

/** Heading text per `FactKind`, in `FACT_KINDS` order -- the plural noun a human would title a section with, none of which contain `import.ts`'s `NON_PREFERENCE_HEADING_RE` words (architecture/file structure/file organization/directory structure), confirmed by inspection since that regex would otherwise silently drop nested bullets under a same-named heading. */
const EXPORT_MD_KIND_HEADING: Record<FactKind, string> = {
  preference: "Preferences",
  decision: "Decisions",
  fact: "Facts",
  correction: "Corrections",
};

/** Renders one fact's text as a single `import.ts` `BULLET_RE`-compatible bullet body (the caller still prepends the `- ` marker). Every transform here exists to survive a specific rule in `extractMarkdownBullets` -- see the comment on each line. */
function factTextToMarkdownBullet(text: string): string {
  // BULLET_RE is `^(\s*)[-*]\s+(.+)$` -- single line. A raw embedded newline would either truncate the bullet at the first line break (rest silently lost) or, worse, produce a second line that is itself a bare `-`/`*`-free continuation extractMarkdownBullets simply skips. Collapse any run of whitespace containing a line break to one space so the whole fact survives on one line.
  const collapsed = text.replace(/\s*\r?\n\s*/gu, " ").trim();
  // A fact whose text is empty (or entirely whitespace) after collapsing would otherwise render as a bare "- " bullet; extractMarkdownBullets already discards a bullet whose captured text is empty (`text.length === 0`), so an untouched empty bullet round-trips to nothing. Render a visible placeholder instead of a silently-dropped line.
  const nonEmpty = collapsed.length === 0 ? "(empty fact text)" : collapsed;
  // FENCE_RE (`^\s*(```|~~~)`) only fires when a line *opens* with a fence marker after optional leading whitespace; the `- ` marker this bullet is always prefixed with already makes that impossible here. Still break up an embedded fence run with a zero-width space -- this file is published as a shareable, git-reviewable artifact (see --format's help), and a fence sequence quoted mid-text should not read as a real fence opener to some *other* markdown renderer or a future importer that lifts the `- ` requirement.
  return nonEmpty.replace(/(`{3,}|~{3,})/gu, (run) => run.split("").join(ZERO_WIDTH_SPACE));
}

/** `mem export --format md` -- a lossy, human/git-shareable rendering of the same filtered fact set `--format json` exports full-fidelity. Grouped by kind under a level-2 heading, every bullet kept top-level (no nesting) so `NON_PREFERENCE_HEADING_RE`'s nested-bullet suppression never applies regardless of heading text. The leading HTML comment is invisible to `extractMarkdownBullets` (matches neither `HEADING_RE` nor `BULLET_RE`) and records provenance plus the lossiness caveat directly in the artifact, not just in `--help`. */
function factsToMarkdown(facts: readonly Fact[]): string {
  const header =
    `<!-- mem export --format md, generated ${new Date().toISOString()} -- lossy: only fact text ` +
    "survives a round trip through `mem import --from-md` (lands pending, no id/status/confidence/" +
    "anchor/subject/value); use --format json with `mem import --from-json` for full fidelity. -->";

  const byKind = new Map<FactKind, Fact[]>();
  for (const fact of facts) {
    const bucket = byKind.get(fact.kind);
    if (bucket === undefined) {
      byKind.set(fact.kind, [fact]);
    } else {
      bucket.push(fact);
    }
  }

  const sections: string[] = [];
  for (const kind of FACT_KINDS) {
    const kindFacts = byKind.get(kind);
    if (kindFacts === undefined || kindFacts.length === 0) {
      continue;
    }
    sections.push([`## ${EXPORT_MD_KIND_HEADING[kind]}`, ...kindFacts.map((fact) => `- ${factTextToMarkdownBullet(fact.text)}`)].join("\n"));
  }

  return sections.length === 0 ? `${header}\n` : `${header}\n\n${sections.join("\n\n")}\n`;
}

function formatSection(title: string, facts: readonly Fact[], detail?: (fact: Fact) => string | null): string {
  if (facts.length === 0) {
    return "";
  }
  const lines = [`-- ${title} (${facts.length}) --`];
  for (const fact of facts) {
    lines.push(formatFactSummary(fact));
    const detailLine = detail?.(fact) ?? null;
    if (detailLine !== null) {
      lines.push(detailLine);
    }
  }
  return lines.join("\n");
}

/** The newest source excerpt for a pending fact, rendered the same way `mem show` renders one -- same `[stored_at] excerpt` shape, no extra escaping, since the excerpt is already screened and truncated at capture time (`buildScreenedExcerpt`). Null when the fact has no source row at all, which is the common case: `mem remember`/`mem suggest` never write one, so most pending facts have nothing to show here. One query per pending fact rather than a new batch lookup in storage.ts -- the pending bucket is already the size a human reviews by hand, so the extra API surface isn't earning its keep. */
function formatPendingSourceLine(db: Database.Database, fact: Fact): string | null {
  const [newest] = listSourcesForFact(db, fact.id);
  return newest === undefined ? null : `    source: [${newest.storedAt}] ${escapeForTerminal(newest.excerpt)}`;
}

/** Hold reasons for a held fact, from eligibilityOf; null when live. Never the matched text. */
function formatPendingHoldLine(fact: Fact): string | null {
  const eligibility = eligibilityOf(fact);
  return eligibility.live ? null : `    screened: ${escapeForTerminal(holdReasons(eligibility.holds))}`;
}

/** `null` for the common case (`sightings` is 0: never restated, or predates the column, which reads identically -- see `Fact.sightings`'s doc comment). A fact worth showing here is one a human reviewing the queue should weigh more heavily for having been said more than once; the count is display only, same non-gating contract as `formatPendingSourceLine` and `formatPendingContradictionLine` beside it. */
function formatPendingSightingsLine(fact: Fact): string | null {
  const sightings = fact.sightings ?? 0;
  return sightings > 0 ? `    sighted again ${sightings} time${sightings === 1 ? "" : "s"} since` : null;
}

/** Names the top `isLiveFact` match a pending correction or subject-keyed fact may contradict. Label only. */
function formatPendingContradictionLine(db: Database.Database, fact: Fact, root: string): string | null {
  if (fact.kind !== "correction" && fact.subject === null) {
    return null;
  }
  const [top] = findRelatedFacts(db, fact, root).filter((related) => isLiveFact(related.fact));
  if (top === undefined) {
    return null;
  }
  // The hint is only runnable once this fact is promoted: --by refuses a winner that is still pending.
  return (
    `    may contradict ${top.fact.id} "${escapeForTerminal(auditValuePreview(top.fact.text))}"\n` +
    `    mem forget ${top.fact.id} --by ${fact.id}  (if this fact replaces it; promote this one first)`
  );
}

/** A paste-ready `mem edit --anchor` command for an `unanchored` fact, printed only when the suggested predicate would already be `affirmed` -- a suggestion that immediately reads `contradicted` or `unverified` teaches the user the feature is broken rather than helping them. `extractAnchorableTargets` shares its patterns with the `mentionsAnchorableTarget` nomination that put this fact in the bucket at all, so the two can never disagree about what counts as anchorable. `anchorRootFor` resolves the fact's own root (not the bare caller root) the same way `evaluateFactFreshness` does for the `contradicted` bucket above; a fact whose root cannot be resolved (deleted project, foreign machine) has nothing to check against. Candidates are tried in order and the first that passes `anchorPathWithinRoot` *and* evaluates `affirmed` wins -- never a menu of options for one fact. */
function formatUnanchoredSuggestionLine(fact: Fact, root: string): string | null {
  const factRoot = anchorRootFor(fact, root);
  if (factRoot === null) {
    return null;
  }
  for (const candidate of extractAnchorableTargets(fact.text)) {
    if (anchorPathWithinRoot(factRoot, candidate) === null) {
      continue;
    }
    const predicate = `file-exists ${candidate}`;
    if (evaluateAnchor(predicate, factRoot) === "affirmed") {
      // `mem edit` refuses a source_type=user fact without --force, and most of what a store holds is user-stated -- so omitting it here would hand the user a command that answers with a refusal on the common path. The guard exists to stop an agent rewriting a user's own words unasked; this is the user pasting it themselves, the text is untouched, and the override is audited either way.
      const force = fact.source_type === "user" ? " --force" : "";
      return `    mem edit ${fact.id} --anchor "${predicate}"${force}`;
    }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────── init / uninstall ───────────────────────────────────────────────────────────────────────────

function formatWiringResult(result: WiringResult): string {
  if (result.changes.length === 0) {
    return "nothing to do";
  }
  return result.changes.map((change) => `  ${change.action.padEnd(6)} ${change.path}  (${change.detail})`).join("\n");
}

function formatWiringPlanForInit(plan: WiringPlan): string {
  if (plan.entries.every((entry) => entry.installAction === "noop")) {
    return "  already installed; nothing would change";
  }
  return plan.entries.map((entry) => `  ${entry.installAction.padEnd(6)} ${entry.path}  (${entry.detail})`).join("\n");
}

/** `mem init claude-code`'s pre-flight message when the `mem` binary these hooks would invoke can't actually run them -- `null` when there is nothing to refuse (a binary was found and every hook it would run is capable). Named after the binary's own resolved path, not this build's, since that is the one whose flags matter at hook time; see `checkClaudeHookHealth`'s doc comment for why this is decided by capability probe rather than a version-number floor. */
export function describeHookHealthRefusal(health: ClaudeHookHealth): string | null {
  const incapable = health.hooks.filter((hook) => !hook.capable);
  if (incapable.length === 0) {
    return null;
  }
  if (health.bin === null) {
    return [
      "mem: no mem binary found on PATH -- these hooks would be inert",
      "     install with `npm i -g token-goat-mem`, or re-run with --force to write them anyway",
    ].join("\n");
  }
  const cannotRun = incapable.some((hook) => hook.notRunnable === true);
  const probed = incapable.filter((hook) => hook.notRunnable !== true);
  const unprobed = [...new Set(probed.flatMap((hook) => (hook.probeFailure === undefined ? [] : [hook.probeFailure])))];
  const refusals = [...new Set(probed.flatMap((hook) => (hook.probeRefusal === undefined ? [] : [hook.probeRefusal])))];
  const unsafe = probed.filter((hook) => hook.commandRefusal !== undefined).map((hook) => `${hook.event}: ${hook.commandRefusal}`);
  const gaps = [...new Set(probed.filter((hook) => hook.probeFailure === undefined && hook.probeRefusal === undefined && hook.commandRefusal === undefined).map((hook) => describeHookGap(hook.command, hook.missing)))];
  const remedies = [
    ...(refusals.length > 0 ? ["install mem under a path without those characters"] : []),
    ...(gaps.length > 0 ? ["upgrade with `npm i -g token-goat-mem`"] : []),
    ...(unprobed.length > 0 ? ["re-run once the machine is less busy"] : []),
  ];
  if (cannotRun && probed.length === 0) {
    return [
      `mem: hooks will invoke ${health.bin.path}, which could not run at all`,
      "     reinstall token-goat-mem or fix PATH, or re-run with --force to write the hooks without the check",
    ].join("\n");
  }
  return [
    `mem: hooks will invoke ${health.bin.path}, which is ${health.bin.version ?? "an unknown version"}`,
    ...unprobed.map((sentence) => `     ${sentence}`),
    ...refusals.map((sentence) => `     ${sentence}`),
    ...unsafe.map((sentence) => `     ${sentence}`),
    ...(gaps.length > 0 ? [`     it does not support: ${gaps.join(", ")}`] : []),
    `     ${remedies.map((remedy) => `${remedy}, or `).join("")}${unsafe.length > 0 ? "re-run with --force to write mem's own hook commands over the unsafe ones, without the check" : "re-run with --force to write the hooks without the check"}`,
  ].join("\n");
}

/** Times the retried pre-flight probe is given its first budget multiplied by. */
const PREFLIGHT_RETRY_BUDGET_FACTOR = 3;

/** The init pre-flight's hook health: probed once under the `TOKEN_GOAT_MEM_PROBE_TIMEOUT_MS` budget, and when some probe got no answer (not a verdict) probed once more at 3x the budget with a fresh cache, so the first run's skip-after-unanswered cannot suppress the retry. A binary that cannot run is a verdict and is never retried. */
function preflightHookHealth(events: ReadonlyArray<{ readonly event: string; readonly command: string }>): ClaudeHookHealth {
  const first = createProbeBudget();
  const health = checkClaudeHookHealth(events, { ...first, trustBundles: true });
  if (!health.hooks.some((hook) => hook.probeFailure !== undefined && hook.notRunnable !== true)) {
    return health;
  }
  return checkClaudeHookHealth(events, { timeoutMs: first.timeoutMs * PREFLIGHT_RETRY_BUDGET_FACTOR, cache: createMemProbeCache(), trustBundles: true });
}

function formatWiringPlanForUninstall(plan: WiringPlan): string {
  if (plan.entries.every((entry) => entry.uninstallAction === "noop")) {
    return "  nothing to remove";
  }
  return plan.entries.map((entry) => `  ${entry.uninstallAction.padEnd(6)} ${entry.path}  (${entry.detail})`).join("\n");
}

// ─────────────────────────────────────────────────────────────────────────── import ───────────────────────────────────────────────────────────────────────────

function formatImportOutcomeLine(outcome: ImportOutcome, dryRun = false): string {
  const candidate = { ...outcome.candidate, text: escapeForTerminal(outcome.candidate.text) };
  const where = escapeForTerminal(`${candidate.sourceRef}`);
  switch (outcome.status) {
    case "dry_run": {
      const forecast = outcome.forecast;
      const notes = [
        ...(forecast !== undefined && forecast.dropped.length > 0 ? [`not kept: ${forecast.dropped.join(", ")}`] : []),
        ...(forecast?.heldReason !== undefined && forecast.heldReason !== null ?[`held pending for mem review: ${forecast.heldReason}`] : []),
      ];
      return `  would-import  ${where}  "${candidate.text}"${notes.length > 0 ? `  (${notes.join("; ")})` : ""}`;
    }
    case "imported":
      return `  imported      ${where}  ${outcome.fact.id}  "${candidate.text}"${outcome.droppedHeldBy !== undefined ? `  (held_by ${outcome.droppedHeldBy} dropped: not in this store)` : ""}${outcome.untrusted !== undefined && outcome.untrusted.dropped.length > 0 ? `  (not kept: ${outcome.untrusted.dropped.join(", ")})` : ""}`;
    case "skipped_duplicate":
      return `  skipped (duplicate)  ${where}  "${candidate.text}"`;
    case "skipped_known":
      return `  skipped (already known)  ${where}  "${candidate.text}"`;
    case "skipped_error":
      // Under --dry-run nothing has been skipped yet, only predicted: "skipped" would read as a report of something that already happened. The reason text is the real import's, verbatim.
      return `  ${dryRun ? "would-skip" : "skipped"} (${outcome.reason})  ${where}  "${candidate.text}"`;
  }
}

function formatImportResult(
  result: { filePath: string; outcomes: readonly ImportOutcome[] },
  dryRun: boolean,
  dryRunNote?: string
): string {
  if (result.outcomes.length === 0) {
    return `no qualifying bullets found in ${result.filePath}`;
  }
  const lines = result.outcomes.map((outcome) => formatImportOutcomeLine(outcome, dryRun));
  if (dryRun) {
    const wouldImport = result.outcomes.filter((outcome) => outcome.status === "dry_run").length;
    return [
      `would import ${wouldImport} of ${result.outcomes.length} candidate fact(s) from ${result.filePath} (dry run -- nothing written):`,
      ...lines,
      ...(dryRunNote !== undefined ? [dryRunNote] : []),
    ].join("\n");
  }
  const importedFacts = result.outcomes.flatMap((outcome) => (outcome.status === "imported" ? [outcome.fact] : []));
  const imported = importedFacts.length;
  // `--from-md` lands every bullet in `pending` (advisory source, S9), but `--from-json` is a full-fidelity restore that preserves each exported fact's own status -- so a fixed "as pending" line contradicted the rows printed directly beneath it and sent users to a `mem review` that had nothing to show. Derive the wording from what was actually written rather than from which flag was passed, so a mixed or future import mode cannot reintroduce the mismatch.
  const disposition =
    imported === 0
      ? "-- no new facts were written"
      : importedFacts.every((fact) => fact.status === "pending")
        ? "as pending (never auto-promoted -- confirm each via `mem review --promote <id>`)"
        : "preserving each fact's exported status (nothing was auto-promoted; `mem list` shows them)";
  // Rows a JSON restore did not trust (no tag from this install's `mem export`, no --trust): say how many of them the screen held, and that --trust exists, since a legacy or foreign export of the user's own carries no tag and every approved rule in it lands as derived.
  const untrustedRows = result.outcomes.flatMap((outcome) => (outcome.status === "imported" && outcome.untrusted !== undefined ? [outcome] : []));
  const heldRows = untrustedRows.filter((outcome) => outcome.fact.status === "pending" && outcome.untrusted?.requestedStatus !== "pending");
  const trustNote =
    untrustedRows.length === 0
      ? []
      : [
          `${untrustedRows.length} of ${imported} imported row(s) carried no trust tag from this install and were treated as derived; ${heldRows.length} of them were held pending (\`mem review\`).`,
          "If this file is your own export (from before trust tags or from another install), re-run with --trust to keep its source and status labels.",
        ];
  return [`imported ${imported} of ${result.outcomes.length} candidate fact(s) from ${result.filePath} ${disposition}:`, ...lines, ...trustNote].join("\n");
}

// ─────────────────────────────────────────────────────────────────────────── review ───────────────────────────────────────────────────────────────────────────

/** Section 6 / review finding S8: "Pins get a re-confirmation nudge in review after N months so a year-old forgotten pin can't stay maximally-trusted forever." ~6 months. */
const PIN_RECONFIRM_DAYS = 182;

/** When a fact entered the status it currently holds -- the basis for every "how long has it been like *this*" retention clock (the superseded-fact GC window, the pin re-confirmation nudge). These clocks previously read `captured_at`, which never moves, so both were wrong by construction: a fact captured 91 days ago and superseded yesterday was GC'd on the next pass despite the 90-day audit window it was supposed to get, and a pin's re-confirmation nudge could never be cleared because re-pinning does not change when the fact was captured. Falls back to `captured_at` for rows written before `status_changed_at` existed -- the same value those rows were already being judged by, so the migration changes nothing for them. */
function statusChangedAt(fact: Fact): string {
  const changed = fact.status_changed_at;
  return typeof changed === "string" && changed.length > 0 ? changed : fact.captured_at;
}

/** The five `mem review` buckets, in listing order. `formatReview`'s `--summary`/`--section` options validate against exactly this set. */
const REVIEW_SECTIONS = ["pending", "contested", "contradicted", "pins", "unanchored"] as const;
type ReviewSection = (typeof REVIEW_SECTIONS)[number];

function parseReviewSection(raw: string): ReviewSection {
  if (!REVIEW_SECTIONS.includes(raw as ReviewSection)) {
    throw new UsageError(`invalid --section "${raw}" (expected one of ${REVIEW_SECTIONS.join(", ")})`);
  }
  return raw as ReviewSection;
}

interface ReviewOptions {
  /** Print counts per bucket instead of full listings. */
  readonly summary?: boolean;
  /** Restrict output to a single bucket's full listing (still full, just skips the other buckets). */
  readonly section?: ReviewSection;
  /** Only include facts with `epoch > sinceEpoch` -- see storage.ts's `epoch` column / `mem epoch`. */
  readonly sinceEpoch?: number;
}

/** Title of the short section `formatReview` appends for codified facts. */
const CODIFIED_SECTION_TITLE = "codified (already in a rule file; withheld from recall, nothing to decide)";

/** `formatReview`'s long, human-facing section titles, keyed by the short bucket names `--section`/`--summary` validate against. */
const REVIEW_SECTION_TITLES: Record<ReviewSection, string> = {
  pending: "pending (never auto-promoted -- confirm with --promote/--reject)",
  contested: "contested (ambiguous contradiction -- withheld from ground truth; resolve with --promote/--reject)",
  contradicted: "anchor-contradicted (suppressed from ground truth)",
  pins: "pins due for re-confirmation",
  unanchored: "unanchored but checkable (names a path/URL/config file; consider `mem edit <id> --anchor`)",
};

/** Kinds eligible for the `unanchored` nomination. `preference` is excluded by construction: a preference is a judgment claim ("prefer tabs over spaces"), and no filesystem predicate can confirm or deny one — mentioning a path incidentally does not make it environment-dependent. The remaining kinds all assert something about the world that an anchor could test. */
const UNANCHORED_ELIGIBLE_KINDS: ReadonlySet<FactKind> = new Set<FactKind>(["decision", "fact", "correction"]);

/** Builds the `mem review` listing: pending facts (never auto-promoted, S9), contested facts (deterministic contradiction detection re-run fresh over the live active/pinned pool, never trusting a possibly-stale `status` column -- same discipline as retrieval.ts), anchor-contradicted facts (including pins -- S8: a pin is exempt from decay, never from contradiction/anchor suppression), pins overdue for re-confirmation, and unanchored-but-checkable facts (ground-truth facts carrying no anchor whose text names a path/URL/config file an anchor could be written against -- the one bucket that is a nudge rather than a pending decision). `options.sinceEpoch` restricts every bucket to facts with `epoch > sinceEpoch` (applied at the source -- pending/groundTruth queries -- so contested/contradicted/pins, which are derived from groundTruth, inherit the filter automatically). `options.section` restricts the output to one bucket. `options.summary` prints per-bucket counts instead of full listings. */
function formatReview(db: Database.Database, root: string, options: ReviewOptions = {}): string {
  const epochFilter: FactFilter = options.sinceEpoch !== undefined ? { epochAfter: options.sinceEpoch } : {};
  // Lag rows (stored active or pinned, held by the gate) are listed as pending until a write or gc demotes them, so `--promote`/`--reject` can act first.
  const lagHeld = listFacts(db, { status: ["active", "pinned"], ...epochFilter }).filter(isLagHeld);
  // Most-restated first, then newest captured, then fact id: `listFacts` orders by `captured_at DESC` alone, so equal-timestamp rows would otherwise print in store order.
  const pending = [...listFacts(db, { status: "pending", ...epochFilter }), ...lagHeld].sort(
    (a, b) => (b.sightings ?? 0) - (a.sightings ?? 0) || b.captured_at.localeCompare(a.captured_at) || compareFactIds(a.id, b.id)
  );
  // Persisted-`contested` facts are part of the detection pool, not just live ground truth. Querying only active/pinned meant a fact `mem epoch --gc` had already marked contested vanished from the one bucket that exists to surface it: `mem review --summary` reported `contested: 0` while `mem recall` was still withholding that fact as contested, and `--promote` refused to touch it. The epoch window is deliberately NOT applied here. `detectContradictions` decides by comparing rivals, so a pool narrowed to one epoch reports a survivor whose rival fell outside the window as uncontested -- `mem review --since-epoch N` would call clean exactly the fact `mem recall` is still withholding. The window narrows what the user is asked to review, not what the detector is allowed to see, so it is applied to the derived buckets at display time instead.
  const detectionPool = listFacts(db, { status: ["active", "pinned", "contested"] });

  const { groups } = detectContradictions(detectionPool);
  const contestedIds = new Set(groups.filter((group) => group.resolution === "contested").flatMap((group) => group.factIds));
  // Both genuinely-contested facts and any stranded in the status after their rival was forgotten or edited away. The latter are cleared automatically by the next `mem epoch --gc` reconciliation, and immediately by `--promote`; either way they are withheld right now, so they belong here.
  const contested = detectionPool.filter((fact) => contestedIds.has(fact.id) || fact.status === "contested");
  const contestedShownIds = new Set(contested.map((fact) => fact.id));
  const groundTruth = detectionPool.filter((fact) => !contestedShownIds.has(fact.id) && !isLagHeld(fact));

  // `anchorRootFor`, not the bare caller root: a project-scoped fact carries the root its anchor is meaningful relative to, and evaluating it against wherever `mem review` happened to be run resolves the predicate inside an unrelated checkout. That fix covers project scope: retrieval has resolved project-scope roots this way since the scope_root fix. `isBoundToRoot` gates the project case further: a fact not actually bound to `root` is left `unverified` rather than evaluated at all -- unverified is honest ("cannot confirm or deny from here"), `contradicted` here would be a lie about a tree the user is not in. A `path`-scoped fact recalled from an ancestor of its binding is `isBoundToRoot`-true (the file is inside `root`) but was previously evaluated against the bare caller root regardless of where it was actually captured -- e.g. a fact anchored `file-absent yarn.lock` against its own project directory, reviewed from that project's parent, where an unrelated `yarn.lock` happens to exist. `evaluateFactFreshness` closes that: it falls back to the fact's persisted `captureRoot` (recorded by capture.ts for every scope) and reports `unverified` rather than a wrong verdict when that root is unknown.
  const contradicted = groundTruth.filter(
    (fact) => !contestedIds.has(fact.id) && isBoundToRoot(fact, root) && evaluateFactFreshness(fact, root) === "contradicted"
  );

  const now = new Date();
  const pinsDue = groundTruth.filter((fact) => {
    if (fact.status !== "pinned") {
      return false;
    }
    const ageDays = ageInDays(statusChangedAt(fact), now);
    return Number.isFinite(ageDays) && ageDays >= PIN_RECONFIRM_DAYS;
  });

  // An anchorless fact short-circuits to `unverified` (anchors.ts), so it can never reach the `contradicted` bucket above and, before this bucket existed, reached no bucket at all — it was invisible to both `mem review` and `mem doctor` no matter how stale it had become. Nominating only facts that actually name a checkable target keeps this a short, actionable list rather than a restatement of "everything without an anchor".
  const unanchored = groundTruth.filter(
    (fact) =>
      !contestedIds.has(fact.id) &&
      (fact.anchor === null || fact.anchor.trim().length === 0) &&
      UNANCHORED_ELIGIBLE_KINDS.has(fact.kind) &&
      mentionsAnchorableTarget(fact.text)
  );

  // `pending` is already narrowed at its own query and takes no part in contradiction detection, so it needs no second pass; every other bucket is derived from the unfiltered detection pool and is narrowed here.
  const withinEpoch = (fact: Fact): boolean => options.sinceEpoch === undefined || (fact.epoch ?? 0) > options.sinceEpoch;
  const buckets: Record<ReviewSection, readonly Fact[]> = {
    pending,
    contested: contested.filter(withinEpoch),
    contradicted: contradicted.filter(withinEpoch),
    pins: pinsDue.filter(withinEpoch),
    unanchored: unanchored.filter(withinEpoch),
  };
  const shown: readonly ReviewSection[] = options.section !== undefined ? [options.section] : REVIEW_SECTIONS;

  if (options.summary === true) {
    return shown.map((name) => `${name}: ${buckets[name].length}`).join(", ");
  }

  const detailFor: Partial<Record<ReviewSection, (fact: Fact) => string | null>> = {
    pending: (fact) => {
      const reasonOut: UnverifiedReasonOut = {};
      const verdict = evaluateFactFreshness(fact, root, undefined, undefined, undefined, reasonOut);
      const lines = [
        verdict === "unverified" ? `    freshness: ${formatVerdict(verdict, reasonOut.reason)}` : null,
        formatPendingSightingsLine(fact),
        formatPendingHoldLine(fact),
        formatPendingSourceLine(db, fact),
        formatPendingContradictionLine(db, fact, root),
      ].filter((line): line is string => line !== null);
      return lines.length > 0 ? lines.join("\n") : null;
    },
    contradicted: (fact) => {
      const lines: string[] = [];
      const force = fact.source_type === "user" ? " --force" : "";
      lines.push(`    mem forget ${fact.id}  (if no longer true)`);
      lines.push(`    mem edit ${fact.id} --anchor "<predicate>"${force}  (if the anchor is wrong)`);
      return lines.join("\n");
    },
    pins: (fact) => {
      return `    mem pin ${fact.id}  (to re-confirm) or mem forget ${fact.id}  (to drop)`;
    },
    unanchored: (fact) => formatUnanchoredSuggestionLine(fact, root),
    contested: (fact) => {
      const newerId = isNarrowingHold(fact) ? (fact.held_by ?? null) : null;
      return newerId === null ? null : `    held because newer preference ${newerId} reverses it; mem review --promote ${fact.id} keeps it, --reject ${fact.id} drops it`;
    },
  };
  const sections = shown
    .map((name) => formatSection(REVIEW_SECTION_TITLES[name], buckets[name], detailFor[name]))
    .filter((section) => section.length > 0);

  // Codified facts need no decision, so they are neither a bucket (`--summary`/`--section`) nor a reason the listing is non-empty: a short section after the rest, on the full listing only.
  const codified =
    options.section === undefined
      ? formatSection(
          CODIFIED_SECTION_TITLE,
          listFacts(db, { status: ["active", "pinned"], ...epochFilter }).filter(isLiveFact).filter(isCodified),
          (fact) => `    codified in ${fact.codified_by ?? ""}; mem edit ${fact.id} --codified-by "" brings it back into recall`
        )
      : "";
  const body = sections.length === 0 ? "nothing needs review" : sections.join("\n\n");
  return codified.length === 0 ? body : `${body}\n\n${codified}`;
}

// ─────────────────────────────────────────────────────────────────────────── epoch / retention pass ───────────────────────────────────────────────────────────────────────────

/** Section 6: "superseded facts and offloaded sources are GC'd after N days or M rows (whichever first)." Neither bound applies to a rejection tombstone -- a `superseded` row whose `prior_status` is `pending` -- because that row IS the record of a human's "no" to a suggested fact, not an ordinary contradiction loser. Pruning it would let the same sentence come back and be filed `pending` again as if it had never been asked, silently reversing the decision. See the exemption in `runRetentionPass` below. This makes rejection-tombstone growth unbounded by age or count; it is bounded instead by how often a human rejects a suggestion, which is small. */
const GC_SUPERSEDED_MAX_AGE_DAYS = 90;
const GC_SUPERSEDED_MAX_ROWS = 1000;
const GC_SOURCES_MAX_AGE_DAYS = 90;
/** Section 6: "Audit log rotates." Deliberately an *independent* retention window from the superseded-fact/sources GC bounds above -- and intentionally longer -- so that pruning a fact or its source excerpts never silently prunes the audit history describing how that fact was captured, edited, contradicted, and eventually GC'd. Audit rows outlive the rows they describe (design principle 5: "No black box"); only age rotates them, never a fact-side GC decision. */
const GC_AUDIT_LOG_MAX_AGE_DAYS = 180;
/** How far ahead of now an audit row may be stamped before gc prunes it: an older build could stamp rows in the future after a forward clock jump, which the age cutoff never reaches, and a day of margin keeps ordinary clock skew from deleting a fresh row. */
const GC_AUDIT_LOG_MAX_FUTURE_DAYS = 1;
/** The recall log (`recall_log`: which facts were surfaced to which hook session) is session bookkeeping, not history, but it has two live readers, not zero: a `--delta` recall filters against rows for the *same* session id (`listSurfacedFactIds`), and `getUsefulnessCounts` groups every row store-wide, on both recall paths, to feed the usefulness rank list `mem used` confirms into. A coding-tool session does not live for weeks, so the `--delta` reader stops caring about a row long before this window closes; the usefulness reader keeps caring for as long as the row exists, which is exactly what this window bounds. Same age-only shape as the audit-log window above, with a shorter horizon. */
const GC_RECALL_LOG_MAX_AGE_DAYS = 30;
/** Cached anchor verdicts (`anchor_cache`) are reused by witness, never by age, so an old row only costs one recompute; the same 90 days as the superseded and sources bounds, and the same one-day future margin as the audit log. */
const GC_ANCHOR_CACHE_MAX_AGE_DAYS = 90;

/** Runs the retention/GC pass (design plan Section 6): persists deterministic contradiction resolutions over the live ground-truth pool (pinned facts included -- S8), reports (never rewrites) preference decay, prunes superseded facts and offloaded sources past their GC bounds, and rotates the audit log. Gated behind `mem epoch --gc` rather than running on every plain `mem epoch` call: the design plan's Section 4 explicitly defines `mem epoch` as token-goat's cheap, frequently-polled fallback-cache-invalidation read ("a monotonic mem epoch ... readable via `mem epoch`") -- doing write-heavy GC work on every read would defeat that contract. */
function runRetentionPass(db: Database.Database): string {
  const now = new Date();

  // Includes persisted-`contested` facts, so this pass both detects new contradictions and clears stale ones: a fact whose rival has since been forgotten or edited into agreement is reinstated (to `pinned` where it was pinned before) instead of staying withheld forever.
  releaseStaleNarrowingHolds(db);
  const updates = reconcileContradictions(db, "gc");

  const preferences = listFacts(db, { kind: "preference", status: "active" }).filter(isLiveFact);
  // The single definition of the decay curve, shared with `recall`'s correctness gate -- this pass reports only, and must report on exactly the facts recall will actually downgrade.
  const decayedCount = preferences.filter((fact) => isDecayedBelowGroundTruth(fact, now)).length;

  const supersededCutoff = daysAgoIso(GC_SUPERSEDED_MAX_AGE_DAYS, now);
  // Ordered and cut by when each fact *became* superseded, not when it was captured. Keying the 90-day window on `captured_at` deleted a fact superseded yesterday purely because it had been captured 91 days ago -- destroying the audit trail the soft delete exists to preserve -- and made the 1000-row cap keep the most recently *authored* facts rather than the most recently superseded ones.
  const superseded = [...listFacts(db, { status: "superseded" })].sort((a, b) =>
    statusChangedAt(b).localeCompare(statusChangedAt(a)) || compareFactIds(a.id, b.id)
  );
  let prunedFacts = 0;
  let supersededOrdinal = 0;
  superseded.forEach((fact) => {
    // Rejection tombstone -- see the doc comment on GC_SUPERSEDED_MAX_ROWS above. This row is the record of a human decision, not an ordinary contradiction loser, so it is exempt from both the age cutoff and the row cap, and it does not consume a cap slot from the rows that follow.
    if (fact.prior_status === "pending") {
      return;
    }
    if (statusChangedAt(fact) < supersededCutoff || supersededOrdinal >= GC_SUPERSEDED_MAX_ROWS) {
      if (deleteFact(db, fact.id)) {
        prunedFacts += 1;
      }
    }
    supersededOrdinal += 1;
  });

  const sourcesCutoff = daysAgoIso(GC_SOURCES_MAX_AGE_DAYS, now);
  const prunedSources = deleteSourcesOlderThan(db, sourcesCutoff);

  const auditCutoff = daysAgoIso(GC_AUDIT_LOG_MAX_AGE_DAYS, now);
  const auditFutureCutoff = daysAgoIso(-GC_AUDIT_LOG_MAX_FUTURE_DAYS, now);
  const prunedAuditRows = db.prepare("DELETE FROM audit_log WHERE created_at < ? OR created_at > ?").run(auditCutoff, auditFutureCutoff).changes;

  const recallLogCutoff = daysAgoIso(GC_RECALL_LOG_MAX_AGE_DAYS, now);
  const prunedRecallLogRows = deleteRecallLogOlderThan(db, recallLogCutoff);

  const anchorCacheCutoff = daysAgoIso(GC_ANCHOR_CACHE_MAX_AGE_DAYS, now);
  const anchorCacheFutureCutoff = daysAgoIso(-GC_AUDIT_LOG_MAX_FUTURE_DAYS, now);
  const prunedAnchorCacheRows = deleteAnchorCacheOlderThan(db, anchorCacheCutoff, anchorCacheFutureCutoff);

  const held = updates.filter((update) => update.nextStatus === "pending").length;
  const epoch = getEpoch(db);
  const remedyNote = decayedCount > 0 ? `  (mem show <id> to inspect; mem remember to refresh or mem pin to exempt)` : "";
  return (
    `epoch=${epoch}  contradictions_resolved=${updates.length - held}  held=${held}  preferences_decayed_below_floor=${decayedCount}${remedyNote}  ` +
    `pruned_superseded_facts=${prunedFacts}  pruned_sources=${prunedSources}  pruned_audit_log_rows=${prunedAuditRows}  ` +
    `pruned_recall_log_rows=${prunedRecallLogRows}  pruned_anchor_cache_rows=${prunedAnchorCacheRows}`
  );
}

// ─────────────────────────────────────────────────────────────────────────── Program assembly ───────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────── consolidate ───────────────────────────────────────────────────────────────────

/** Audit events for the two `mem consolidate` passes. Separate strings, not one shared `"consolidate"`: the audit log is the only record of *why* a fact was superseded, and "it restated fact X" and "nothing ever read it" are different reasons that a later reader must be able to tell apart without re-deriving them. */
const CONSOLIDATE_DUPLICATE_EVENT = "consolidate_duplicate";
const CONSOLIDATE_STALE_EVENT = "consolidate_stale";
const CONSOLIDATE_GRAPH_STALE_EVENT = "consolidate_graph_stale";

function parseThreshold(raw: string): number {
  const value = raw.trim() === "" ? NaN : Number(raw);
  // `0` is rejected along with the out-of-range values: every pair of facts with any topics at all clears a threshold of 0, so it would not mean "loosest" -- it would mean "collapse the store".
  if (!Number.isFinite(value) || value <= 0 || value > 1) {
    throw new UsageError(`--threshold must be a number greater than 0 and at most 1 (got "${raw}")`);
  }
  return value;
}

function parseStaleDays(raw: string): number {
  const value = /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value < 1) {
    throw new UsageError(`--stale-days must be a whole number of days, at least 1 (got "${raw}")`);
  }
  return value;
}

/** The one line every applied pass ends on. Says where the superseded facts went in commands the user can actually run, because "reversible" is a claim, and an unbacked claim about a destructive operation is worse than no claim. */
const CONSOLIDATE_REVERSIBLE_NOTE =
  "superseded facts stay in the store -- `mem list --status superseded`, `mem show <id>`, " +
  "`mem export --status superseded` -- and every change is in the audit log";

/** One hint per pair the duplicate pass refused to cluster: the two facts share a topic set but disagree in polarity or preference roles, so they are a contradiction to key with `--subject`/`--value`, never a duplicate for `--apply` to collapse. */
function formatRefusedPairs(refusedPairs: readonly RefusedPair[]): string[] {
  const editLine = (fact: Fact): string => `    mem edit ${fact.id} --subject <subject> --value <value>${fact.source_type === "user" ? " --force" : ""}`;
  return refusedPairs.flatMap(({ keep, candidate }) => [
    "",
    "not clustered -- these look like a contradiction, not a duplicate:",
    `  ${formatFactSummary(keep)}`,
    `  ${formatFactSummary(candidate)}`,
    "  key both with --subject/--value so contradiction resolution handles them; --apply never supersedes across this pair:",
    editLine(keep),
    editLine(candidate),
  ]);
}

function formatDuplicateClusters({ clusters, refusedPairs }: DuplicateReport, threshold: number, applied: boolean): string {
  const floor = threshold.toFixed(2);
  if (clusters.length === 0) {
    return [`no duplicate clusters at Jaccard >= ${floor} over topic terms`, ...formatRefusedPairs(refusedPairs)].join("\n");
  }
  const lines: string[] = [];
  const total = clusters.reduce((sum, cluster) => sum + cluster.duplicates.length, 0);
  lines.push(
    `${clusters.length} duplicate cluster${clusters.length === 1 ? "" : "s"} at Jaccard >= ${floor} over topic terms` +
      (applied ? "" : " (dry run, nothing changed)")
  );
  clusters.forEach((cluster, index) => {
    lines.push("");
    lines.push(`cluster ${index + 1}`);
    lines.push(`  keep    ${formatFactSummary(cluster.keep)}`);
    for (const member of cluster.duplicates) {
      lines.push(`  ${member.similarity.toFixed(2)}    ${formatFactSummary(member.fact)}`);
    }
    for (const pinned of cluster.retainedPinned) {
      // Listed, but as an explicit non-action: a pinned duplicate is part of the cluster the user is being shown, and silently dropping it would make the cluster look smaller than it is.
      lines.push(`  pinned  ${formatFactSummary(pinned)}  (left alone)`);
    }
  });
  lines.push(...formatRefusedPairs(refusedPairs));
  lines.push("");
  lines.push(
    applied
      ? `superseded ${total} ${total === 1 ? "fact as a duplicate" : "facts as duplicates"}; ${CONSOLIDATE_REVERSIBLE_NOTE}`
      : `${total} fact${total === 1 ? "" : "s"} would be superseded -- re-run with --apply to act`
  );
  return lines.join("\n");
}

/** Renders `findCrossScopeDuplicates`'s report, in the same shape `formatDuplicateClusters` uses (a running count, a blank-line-separated block per pair, the applied/dry-run closing line) -- `""` when there is nothing to show, so the caller can drop this section entirely rather than print an empty "0 cross-scope duplicates" line the Jaccard pass above never had a reason to. */
function formatCrossScopeDuplicates(duplicates: readonly CrossScopeDuplicate[], applied: boolean): string {
  if (duplicates.length === 0) {
    return "";
  }
  const lines: string[] = [
    `${duplicates.length} cross-scope duplicate${duplicates.length === 1 ? "" : "s"}: a project-scope fact restating a global one, word for word` +
      (applied ? "" : " (dry run, nothing changed)"),
  ];
  for (const { keep, duplicate } of duplicates) {
    lines.push("");
    lines.push(`  keep    ${formatFactSummary(keep)}`);
    lines.push(`          ${formatFactSummary(duplicate)}`);
  }
  lines.push("");
  lines.push(
    applied
      ? `superseded ${duplicates.length} project-scope duplicate${duplicates.length === 1 ? "" : "s"}; ${CONSOLIDATE_REVERSIBLE_NOTE}`
      : `${duplicates.length} fact${duplicates.length === 1 ? "" : "s"} would be superseded -- re-run with --apply to act`
  );
  return lines.join("\n");
}

/** Renders `findCrossProjectDuplicates`'s report for `--cross-project`. Always the dry-run shape -- there is no `--apply` line to print, because there is no `--apply` path for this pass (see that function's doc comment) -- so the one action offered is the paste-ready `mem edit --scope global` command against the newest fact in each group, mirroring `formatUnanchoredSuggestionLine`'s own `--force`-when-`source_type=user` rule rather than inventing a second one. */
function formatCrossProjectDuplicates(groups: readonly CrossProjectDuplicateGroup[]): string {
  if (groups.length === 0) {
    return "no same-kind, same-text facts found under two or more distinct projects";
  }
  const lines: string[] = [
    `${groups.length} statement${groups.length === 1 ? "" : "s"} restated under two or more distinct projects ` +
      "(report only -- no --apply path; widen scope yourself with the printed command)",
  ];
  for (const group of groups) {
    lines.push("");
    for (const fact of group.facts) {
      lines.push(`  ${formatFactSummary(fact)}`);
    }
    const force = group.newest.source_type === "user" ? " --force" : "";
    lines.push(`  mem edit ${group.newest.id} --scope global${force}`);
  }
  return lines.join("\n");
}

function formatStaleFacts(facts: readonly Fact[], cutoffIso: string, ageDays: number, applied: boolean): string {
  const window = `older than ${ageDays} day${ageDays === 1 ? "" : "s"}`;
  if (facts.length === 0) {
    return `no stale facts ${window}`;
  }
  const lines: string[] = [];
  lines.push(
    `${facts.length} stale fact${facts.length === 1 ? "" : "s"}: active, captured before ${cutoffIso}, ` +
      `unsurfaced by recall since then, never marked used` +
      (applied ? "" : " (dry run, nothing changed)")
  );
  lines.push("");
  for (const fact of facts) {
    lines.push(`  captured ${fact.captured_at}  ${formatFactSummary(fact)}`);
  }
  lines.push("");
  lines.push(
    applied
      ? `superseded ${facts.length} stale fact${facts.length === 1 ? "" : "s"}; ${CONSOLIDATE_REVERSIBLE_NOTE}`
      : `re-run with --apply to supersede ${facts.length === 1 ? "it" : "them"}`
  );
  return lines.join("\n");
}

/** Renders `findGraphStaleFacts`'s report for `--stale --include-graph-stale`, in the same shape `formatCrossScopeDuplicates` uses -- `""` when there is nothing to show, so the caller can drop this section rather than print an empty one when the signal found nothing beyond what the age-based pass already proposed. */
function formatGraphStaleFacts(facts: readonly GraphStaleFact[], applied: boolean): string {
  if (facts.length === 0) {
    return "";
  }
  const lines: string[] = [
    `${facts.length} additional stale fact${facts.length === 1 ? "" : "s"} by graph signal: most topic-connected neighbours already superseded` +
      (applied ? "" : " (dry run, nothing changed)"),
  ];
  lines.push("");
  for (const { fact, supersededNeighbours, totalNeighbours } of facts) {
    lines.push(`  ${supersededNeighbours}/${totalNeighbours} neighbours superseded  ${formatFactSummary(fact)}`);
  }
  lines.push("");
  lines.push(
    applied
      ? `superseded ${facts.length} additional fact${facts.length === 1 ? "" : "s"} by graph signal; ${CONSOLIDATE_REVERSIBLE_NOTE}`
      : `re-run with --apply to supersede ${facts.length === 1 ? "it" : "them"} too`
  );
  return lines.join("\n");
}

/** Renders `findRelatedFactPairs`'s report for `--related`, in the same shape `formatCrossScopeDuplicates` uses. `--related --apply` persists every pair to `fact_links` (`storage.upsertFactLink`) rather than changing any fact's status -- nothing here is destructive, but the pass still follows this command's own contract that nothing is written until a human has seen the listing and typed `--apply`. */
function formatRelatedFacts(pairs: readonly RelatedFactPair[], applied: boolean): string {
  if (pairs.length === 0) {
    return "no related facts found below the duplicate threshold";
  }
  const lines: string[] = [
    `${pairs.length} related fact pair${pairs.length === 1 ? "" : "s"}: sharing topic terms, below the duplicate threshold` +
      (applied ? "" : " (dry run, nothing changed)"),
  ];
  for (const { a, b, similarity } of pairs) {
    lines.push("");
    lines.push(`  ${similarity.toFixed(2)}    ${formatFactSummary(a)}`);
    lines.push(`          ${formatFactSummary(b)}`);
  }
  lines.push("");
  lines.push(
    applied
      ? `persisted ${pairs.length} fact link${pairs.length === 1 ? "" : "s"} to \`fact_links\``
      : `${pairs.length} link${pairs.length === 1 ? "" : "s"} would be persisted -- re-run with --apply to store ${pairs.length === 1 ? "it" : "them"}`
  );
  return lines.join("\n");
}

interface ConsolidateCliOptions {
  readonly apply?: boolean;
  readonly threshold?: string;
  readonly stale?: boolean;
  readonly staleDays?: string;
  readonly crossProject?: boolean;
  readonly related?: boolean;
  readonly narrowing?: boolean;
  readonly dryRun?: boolean;
  readonly includeGraphStale?: boolean;
}

/** `mem consolidate` in full: pick the pass, run it read-only, and -- only under `--apply` -- route every loser through `setStatusWithAudit` so the transition is transactional and audit-logged. The two passes deliberately share one command rather than joining `mem epoch --gc`. That pass is the non-interactive retention job a polling consumer may run unattended; giving it the power to supersede *active* facts would make an existing, already-wired invocation newly destructive with no dry run in front of it. `mem consolidate` is the opposite contract: nothing happens until a human has seen the listing and typed `--apply`. */
function runConsolidate(db: Database.Database, options: ConsolidateCliOptions, now: Date): string {
  assertConsolidateOptions(options);
  return runConsolidatePass(db, options, now);
}

/** The flag-composition checks of `runConsolidate`, apart from the store so the read-only narrowing dispatch can refuse a bad invocation before it looks for a store at all. */
function assertConsolidateOptions(options: ConsolidateCliOptions): void {
  const stale = options.stale === true;
  const crossProject = options.crossProject === true;
  const related = options.related === true;
  const applied = options.apply === true;
  // Each flag belongs to exactly one pass and they do not compose (`mem facets` takes the same line): silently ignoring the one that does not apply would make it look honoured.
  if (stale && options.threshold !== undefined) {
    throw new UsageError("--threshold applies to the duplicate pass; --stale is bounded by --stale-days");
  }
  if (!stale && options.staleDays !== undefined) {
    throw new UsageError("--stale-days applies to --stale; the duplicate pass is bounded by --threshold");
  }
  if (!stale && options.includeGraphStale === true) {
    throw new UsageError("--include-graph-stale applies to --stale; the duplicate pass has no graph signal of its own");
  }
  if (crossProject && (stale || related || options.threshold !== undefined || options.staleDays !== undefined)) {
    throw new UsageError("--cross-project does not compose with --stale/--related/--threshold/--stale-days");
  }
  if (related && (stale || crossProject || options.threshold !== undefined || options.staleDays !== undefined)) {
    throw new UsageError("--related does not compose with --stale/--cross-project/--threshold/--stale-days");
  }
  // No `--apply` path for this pass at all (see `findCrossProjectDuplicates`'s doc comment): refused here rather than silently ignored, same as every other flag combination this function rejects.
  if (crossProject && applied) {
    throw new UsageError(
      "--cross-project is report-only -- there is no --apply path; widen scope yourself with the printed `mem edit --scope global` command"
    );
  }
  if (options.dryRun === true && options.narrowing !== true) {
    throw new UsageError("--dry-run applies to --narrowing; the other passes already print before --apply writes");
  }
  if (options.narrowing === true && (applied || stale || crossProject || related || options.threshold !== undefined || options.staleDays !== undefined)) {
    throw new UsageError("--narrowing is report-only and does not compose with --apply/--stale/--cross-project/--related/--threshold/--stale-days; a new explicit capture does the holding");
  }
}

/** `mem consolidate --narrowing` against a store opened read-only: it never creates, migrates or snapshots one, so an absent store is a plain message and not a database born by asking about it. */
function narrowingReportReadOnly(): string {
  const dbPath = resolveDbPath();
  if (!existsSync(dbPath)) {
    return "no memory store exists yet, so there are no narrowing pairs (dry run, nothing created)";
  }
  const db = openDbReadOnly(dbPath);
  try {
    return formatNarrowingPairs(findNarrowingPairs(db));
  } finally {
    db.close();
  }
}

function runConsolidatePass(db: Database.Database, options: ConsolidateCliOptions, now: Date): string {
  const stale = options.stale === true;
  const crossProject = options.crossProject === true;
  const related = options.related === true;
  const applied = options.apply === true;
  if (options.narrowing === true) {
    return formatNarrowingPairs(findNarrowingPairs(db));
  }
  if (crossProject) {
    return formatCrossProjectDuplicates(findCrossProjectDuplicates(db));
  }

  if (related) {
    const pairs = findRelatedFactPairs(db);
    if (applied) {
      const discoveredAt = now.toISOString();
      for (const { a, b, similarity } of pairs) {
        upsertFactLink(db, a.id, b.id, similarity, discoveredAt);
      }
    }
    return formatRelatedFacts(pairs, applied);
  }

  if (stale) {
    const ageDays = options.staleDays !== undefined ? parseStaleDays(options.staleDays) : DEFAULT_STALE_AGE_DAYS;
    const cutoff = staleCutoff(ageDays, now);
    const facts = findStaleFacts(db, cutoff);
    // Absent by default (see `findGraphStaleFacts`'s own doc comment on why): only computed at all when the caller opts in, so a store never sees a wider `--apply` set than it did before this signal existed unless it explicitly asked for the wider one.
    const includeGraphStale = options.includeGraphStale === true;
    const graphStale = includeGraphStale
      ? findGraphStaleFacts(
          db,
          cutoff,
          new Set(facts.map((fact) => fact.id))
        )
      : [];
    if (applied) {
      for (const fact of facts) {
        setStatusWithAudit(
          db,
          fact.id,
          "superseded",
          CONSOLIDATE_STALE_EVENT,
          `superseded as stale: captured ${fact.captured_at}, unsurfaced by recall since ${cutoff}, never marked used`
        );
      }
      for (const { fact, supersededNeighbours, totalNeighbours } of graphStale) {
        setStatusWithAudit(
          db,
          fact.id,
          "superseded",
          CONSOLIDATE_GRAPH_STALE_EVENT,
          `superseded via graph staleness: ${supersededNeighbours} of ${totalNeighbours} topic-connected neighbours already superseded`
        );
      }
    }
    return [formatStaleFacts(facts, cutoff, ageDays, applied), formatGraphStaleFacts(graphStale, applied)]
      .filter((section) => section.length > 0)
      .join("\n\n");
  }

  const threshold = options.threshold !== undefined ? parseThreshold(options.threshold) : DEFAULT_DUPLICATE_THRESHOLD;
  const planned = findDuplicateReport(db, threshold);
  // Run alongside `findDuplicateClusters`, not inside it: exact-text global/project duplicates are a shape that pass's own `comparabilityKey` cannot see by design (see `findCrossScopeDuplicates`'s doc comment), so this is a second, narrower pass over the same live pool rather than a change to the first one's comparability rule.
  const plannedCrossScope = findCrossScopeDuplicates(db);
  // Ruling 47: one fresh plan per --apply, computed inside the write transaction that lands its supersedes.
  let skipped = 0;
  const supersedeIfStillValid = (pair: {
    readonly keepId: string;
    readonly loserId: string;
    readonly reason: string;
    readonly stillHolds: () => boolean;
  }): boolean => {
    if (!pair.stillHolds()) {
      skipped += 1;
      return false;
    }
    setStatusWithAudit(db, pair.loserId, "superseded", CONSOLIDATE_DUPLICATE_EVENT, pair.reason);
    return true;
  };
  // Only what `--apply` landed is reported, so a skipped pair never inflates the superseded count.
  const { report, crossScope } = applied
    ? db
        .transaction((): { report: DuplicateReport; crossScope: CrossScopeDuplicate[] } => {
          const freshClusters = findDuplicateReport(db, threshold).clusters;
          const freshCrossScope = findCrossScopeDuplicates(db);
          return {
            report: {
              clusters: planned.clusters
                .map((cluster) => ({
                  ...cluster,
                  duplicates: cluster.duplicates.filter((member) =>
                    supersedeIfStillValid({
                      keepId: cluster.keep.id,
                      loserId: member.fact.id,
                      reason: `${SUPERSEDED_AS_DUPLICATE_PREFIX}${cluster.keep.id} (Jaccard ${member.similarity.toFixed(2)} over topic terms)`,
                      stillHolds: () => pairStillValid(db, { keepId: cluster.keep.id, loserId: member.fact.id }, freshClusters),
                    })
                  ),
                }))
                .filter((cluster) => cluster.duplicates.length > 0),
              refusedPairs: planned.refusedPairs,
            },
            crossScope: plannedCrossScope.filter(({ keep, duplicate }) =>
              supersedeIfStillValid({
                keepId: keep.id,
                loserId: duplicate.id,
                reason: `${SUPERSEDED_AS_DUPLICATE_PREFIX}${keep.id} (exact text match against a global-scope fact)`,
                stillHolds: () => crossScopePairStillValid(db, { keepId: keep.id, loserId: duplicate.id }, freshCrossScope),
              })
            ),
          };
        })
        .immediate()
    : { report: planned, crossScope: plannedCrossScope };
  const skippedLine =
    skipped > 0 ? `skipped ${skipped} planned pair${skipped === 1 ? "" : "s"}: a row changed after planning, so it was left unchanged` : "";
  return [formatDuplicateClusters(report, threshold, applied), formatCrossScopeDuplicates(crossScope, applied), skippedLine]
    .filter((section) => section.length > 0)
    .join("\n\n");
}

/** The CLI's `--trust` flag as the closed trust choice the JSON import takes. */
function jsonImportTrust(options: { readonly trustFlag: boolean | undefined }): ImportTrust {
  return options.trustFlag === true ? "trust-file" : "verified-only";
}

interface RememberCliOptions {
  readonly kind: string;
  readonly subject?: string;
  readonly value?: string;
  readonly anchor?: string;
  readonly scope: string;
  readonly sourceRef?: string;
  readonly why?: string;
  readonly root?: string;
  readonly path?: string;
  readonly host?: string;
}

interface ScanSessionCliOptions {
  readonly hookStdin?: boolean;
  readonly transcript?: string;
  readonly root?: string;
  readonly scope?: string;
  readonly quiet?: boolean;
  readonly host?: string;
}

interface ImportCliOptions {
  readonly fromMd?: string;
  readonly fromJson?: string;
  readonly root?: string;
  readonly scope?: string;
  readonly kind?: string;
  readonly dryRun?: boolean;
  readonly trust?: true;
  readonly path?: string;
  readonly capturedAt?: string;
  readonly host?: string;
}

/** One help line for every command that records which host captured a row; the list is the one `checkCapturedHost` validates against. */
const HOST_OPTION_HELP = `The tool you are running under, one of ${TOOL_NAMES.join(", ")}; recorded as the row's captured host and wins over environment detection. An unknown name stores nothing`;

/** `--scope path` and `--path` are required together: a `scope="path"` fact with no `--path` binds to `root` itself (the exact bug this pairing exists to close -- a "path" fact behaving as a "project" fact), and a bare `--path` with no `--scope path` is a flag the caller almost certainly meant to pair but did not, so it is rejected rather than silently ignored. */
function validateScopePathPairing(rawScope: string | undefined, rawPath: string | undefined): void {
  if (rawScope === "path" && rawPath === undefined) {
    throw new UsageError("--scope path requires --path <file-or-dir>");
  }
  if (rawScope !== "path" && rawPath !== undefined) {
    throw new UsageError("--path requires --scope path");
  }
}

interface RecallCliOptions {
  readonly kind?: string;
  readonly subject?: string;
  readonly scope?: string;
  readonly hintFormat?: boolean;
  readonly contextFiles?: string;
  readonly ageDays?: number;
  readonly limit?: number;
  readonly root?: string;
  readonly stable?: boolean;
  readonly hintStyle?: string;
  readonly sinceEpoch?: number;
  readonly hookStdin?: boolean;
  readonly delta?: boolean;
  readonly sessionId?: string;
  readonly entity?: readonly string[];
}

interface FacetsCliOptions {
  readonly backfill?: boolean;
  readonly all?: boolean;
  readonly fact?: string;
  readonly listEntities?: boolean;
  readonly json?: boolean;
}

/** Commander's collector for a repeatable option: appends each occurrence instead of keeping only the last. */
function collectRepeated(value: string, previous: readonly string[]): string[] {
  return [...previous, value];
}

interface ExportCliOptions {
  readonly kind?: string;
  readonly status?: string;
  readonly subject?: string;
  readonly scope?: string;
  readonly format?: string;
}

interface ListCliOptions {
  readonly kind?: string;
  readonly status?: string;
  readonly subject?: string;
  readonly scope?: string;
  readonly limit?: number;
  readonly json?: boolean;
}

interface ShowCliOptions {
  readonly root?: string;
  readonly json?: boolean;
  readonly related?: boolean;
}

interface EditCliOptions {
  readonly text?: string;
  readonly subject?: string;
  readonly value?: string;
  readonly anchor?: string;
  readonly why?: string;
  readonly codifiedBy?: string;
  readonly scope?: string;
  readonly root?: string;
  readonly path?: string;
  readonly force?: boolean;
  readonly undo?: boolean;
}

interface DreamCliOptions {
  readonly timeoutMs?: number;
  readonly json?: boolean;
}

/** `mem dream`: print what a configured model thinks follows from the stored facts. Read-only by construction -- this function never writes, and there is no flag that makes it. The question it exists to answer is whether the inferences are worth a review queue, and that is settled by reading them, not by storing them. If they are, the shape is already decided by the rest of the system: `captureSuggested`, landing every candidate `pending` and `derived`, promoted only by an explicit `mem review --promote`. */
async function runDream(db: Database.Database, options: DreamCliOptions): Promise<string> {
  const backend = resolveDreamBackend({ env: process.env, findOnPath: (name) => resolveBinaryOnPath(name) });
  if (backend === null) {
    throw new UsageError(
      `dreaming is not configured; log in to the claude or copilot CLI, or set ${DREAM_URL_ENV} to an ` +
        `OpenAI-compatible chat-completions endpoint and ${DREAM_MODEL_ENV} to a model name (${DREAM_API_KEY_ENV} ` +
        `is optional). Once set, this command sends stored fact text off this machine to that backend -- point ` +
        `it at a local endpoint if the store holds anything you would not paste into a hosted API.`
    );
  }
  // The same correctness gate `retrieve()` applies before ranking: contradiction resolution runs over the whole live store, its losers and anything still `contested`/`pending` are dropped, and an anchor-`contradicted` fact is dropped too. A superseded or contradiction-losing fact is a fact the store has already decided is wrong, and reasoning over it would produce inferences grounded in retracted premises -- one step removed, the same P3 failure `retrieve()` guards against directly. No `--root` flag exists on this command (see the option below), so freshness evaluates against the current working directory, `resolveRoot`'s own default with no root given. `db` is still open here (see `withDb`'s caller below, which closes it only after this whole async command -- including the network call to the configured endpoint -- returns), so this costs nothing beyond what's already paid: an indexed point lookup per anchor, in exchange for skipping the anchor's real (filesystem) work whenever a previous call already answered it.
  const facts = selectVerifiedFacts(listFacts(db, {}), {
    root: resolveRoot(undefined),
    anchorCacheStore: createAnchorCacheStore(db),
    screenHeldIds: listScreenHeldIds(db),
  });
  process.stderr.write(`mem dream: facts may be sent to ${backend.provider} (${backend.name})\n`);
  const result = await dream(facts, {
    backend,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });

  if (options.json === true) {
    return formatJsonOrNull({
      model: result.model,
      endpoint: result.endpointLabel,
      backend: { name: backend.name, provider: backend.provider },
      factsSent: result.sent.length,
      factsAvailable: result.available,
      candidates: result.candidates,
    });
  }

  const header =
    `dream: ${result.model} via ${result.endpointLabel}  facts_sent=${result.sent.length}` +
    (result.available > result.sent.length ? ` of ${result.available} (newest first)` : "");
  if (result.candidates.length === 0) {
    // Said plainly rather than as an empty section: "nothing follows from these facts" is a real and expected answer, and a bare header reads like a failure.
    return `${header}\nno candidate inferences -- nothing followed from these facts`;
  }
  const lines = [header, `${result.candidates.length} candidate inference(s) -- nothing was written; this is a report`];
  for (const candidate of result.candidates) {
    lines.push(`  [${candidate.kind}] ${escapeForTerminal(candidate.text)}`);
    // Ids, not text: the point of a citation is that the reader can go look, and `mem show <id>` is how they look.
    lines.push(`    from: ${candidate.supports.join(" ")}`);
  }
  return lines.join("\n");
}

interface ReviewCliOptions {
  readonly promote?: string;
  readonly reject?: string;
  readonly undo?: string;
  readonly reason?: string;
  readonly subject?: string;
  readonly value?: string;
  readonly root?: string;
  readonly summary?: boolean;
  readonly section?: string;
  readonly sinceEpoch?: number;
}

interface EmbedCliOptions {
  readonly all?: boolean;
  readonly limit?: number;
}

interface EpochCliOptions {
  readonly gc?: boolean;
  readonly json?: boolean;
}

interface UsedCliOptions {
  readonly sessionId?: string;
  readonly all?: boolean;
}

interface InitCliOptions {
  readonly root?: string;
  readonly user?: boolean;
  readonly dryRun?: boolean;
  readonly force?: boolean;
}

interface UninstallCliOptions {
  readonly all?: boolean;
  readonly root?: string;
  readonly user?: boolean;
  readonly dryRun?: boolean;
}

/** `TOKEN_GOAT_MEM_WIRING_HOME` overrides the home directory user-level wiring (Claude Code's user `settings.json`, VS Code's user `keybindings.json`) resolves under -- same override-for-tests purpose as `TOKEN_GOAT_MEM_HOME` in db.ts, kept as a separate variable since it names a different directory (a coding tool's home, not mem's own data home). */
function toWiringOpts(options: { readonly root?: string; readonly user?: boolean }): WiringOpts {
  const homeOverride = wiringHomeFromEnv();
  return {
    ...(options.root !== undefined ? { root: options.root } : {}),
    ...(options.user === true ? { user: true } : {}),
    ...(homeOverride !== undefined ? { homeDir: homeOverride } : {}),
  };
}

/** Replaced at build time by esbuild's `define` with package.json's version. Declared (not imported) so the bundle stays a single file with no runtime JSON read; `typeof` on an undeclared identifier is safe in JS, so an unbundled `tsx src/main.ts` dev run falls back instead of throwing. */
declare const __MEM_VERSION__: string | undefined;

/** The version `mem --version` reports. Never hand-edit: it comes from package.json via the build. The `-dev` fallback only appears when running from source without the bundler. */
const CLI_VERSION: string = typeof __MEM_VERSION__ === "string" ? __MEM_VERSION__ : "0.0.0-dev";

/** Shared because `remember` and `suggest` must describe the key identically -- two wordings drift, and this one carries an invariant the user cannot otherwise discover. A subject holds exactly one value at a time. `detectContradictions` treats every keyed subject as single-valued by design (that determinism is the point), so capturing a second value against the same subject is read as a correction and supersedes the first rather than adding to a set. A user recording set membership -- supported versions, enabled flags -- wants a distinct subject per member, and nothing but this string tells them so before the first value is silently superseded. */
const SUBJECT_KEY_HELP =
  "Normalized key for contradiction detection; holds one value at a time, so a later --value " +
  "supersedes the earlier rather than joining it (requires --value)";

/** Whether a listed fact passes the `--status` filter, judged on the status it prints. */
function factMatchesStatusFilter(fact: Fact, statusFilter: FactFilter["status"]): boolean {
  return statusFilter === undefined || statusFilter.includes(liveStatusFor(fact, fact.status));
}

/** Builds the Commander program. Exported so tests can introspect/parse it without going through `process.argv`. */
export function buildProgram(): Command {
  const program = new Command();
  program.name("mem").description("Long-term conversational memory for AI coding agents").version(CLI_VERSION);

  program
    .command("remember <text>")
    .description("Explicit capture: store a user-stated fact into active storage")
    .requiredOption("--kind <kind>", `preference, decision, fact, or correction`)
    .option("--subject <key>", SUBJECT_KEY_HELP)
    .option("--value <value>", "Value for the subject (requires --subject)")
    .option("--anchor <predicate>", "Read-only anchor predicate: file-exists, file-absent, file-newer-than, file-contains, file-not-contains, glob-exists, git-branch-is, git-tracked, package-version, valid-until, newest-of")
    .option("--scope <scope>", "global, project, or path", "global")
    .option("--source-ref <ref>", "Where the fact came from (a file:line, a message id), stored as its source_ref; 1-500 characters, secret-screened like the fact text, and a credential word in it makes the capture's screening stricter")
    .option("--why <reason>", "Why this holds -- the reason a later session should not relitigate it (shown beside the fact on recall)")
    .option("--root <path>", "Project root for .mem/allowlist and scope binding (default: current directory)")
    .option("--path <file>", "File or directory this fact is bound to, resolved against --root (required when --scope path, rejected otherwise)")
    .option("--host <name>", HOST_OPTION_HELP)
    .action(
      guard(async (text: string, options: RememberCliOptions) => {
        validateScopePathPairing(options.scope, options.path);
        const kind = parseFactKind(options.kind);
        const scope = parseFactScope(options.scope);
        const root = resolveRoot(options.root);
        const input: CaptureExplicitInput = {
          text,
          kind,
          scope,
          root,
          ...(options.subject !== undefined ? { subject: options.subject } : {}),
          ...(options.value !== undefined ? { value: options.value } : {}),
          ...(options.anchor !== undefined ? { anchor: options.anchor } : {}),
          ...(options.sourceRef !== undefined ? { sourceRef: options.sourceRef } : {}),
          // A reference the caller typed is a statement about the fact, so it is read for credential keywords; the ref `scan-session` and `import` stamp themselves is not.
          ...(options.sourceRef !== undefined ? { screenContext: options.sourceRef } : {}),
          ...(options.why !== undefined ? { why: options.why } : {}),
          ...(options.path !== undefined ? { path: options.path } : {}),
          ...(options.host !== undefined ? { capturedHost: options.host } : {}),
        };
        const { fact, reaffirmed, promotedFromPending, supersededPendingDuplicateCount, narrowedIds, heldForReview, holdReason } = await withDb((db) =>
          captureExplicit(db, input)
        );
        const duplicateCount = supersededPendingDuplicateCount ?? 0;
        process.stdout.write(
          heldForReview === true
            ? `held ${factNounPhrase(fact.kind)} ${fact.id} for review (${holdReason ?? "held by the eligibility gate"}; run \`mem review\` to decide)\n`
            : promotedFromPending === true
            ? duplicateCount > 0
              ? `remembered ${factNounPhrase(fact.kind)} ${fact.id} (resolved ${duplicateCount + 1} pending suggestions ` +
                  `for this sentence; promoted this one to active, superseded ${duplicateCount} duplicate` +
                  `${duplicateCount === 1 ? "" : "s"})\n`
              : `remembered ${factNounPhrase(fact.kind)} ${fact.id} (resolved pending suggestion; promoted to active)\n`
            : reaffirmed === true
              ? `reaffirmed ${factNounPhrase(fact.kind)} ${fact.id} (already stored; refreshed rather than duplicated` +
                  (fact.anchor !== null ? `; anchor: ${escapeForTerminal(fact.anchor)}` : "") +
                  `)\n`
              : fact.status === "active"
              ? `remembered ${factNounPhrase(fact.kind)} ${fact.id}\n`
              : `remembered ${factNounPhrase(fact.kind)} ${fact.id} as ${fact.status} (the eligibility gate held it; run \`mem review\` to decide)\n`
        );
        if (narrowedIds !== undefined) {
          process.stdout.write(`held ${narrowedIds.length} older preference${narrowedIds.length === 1 ? "" : "s"} contested as narrowed by this one: ${narrowedIds.join(", ")} (\`mem review\` resolves)\n`);
        }
        await attachEmbeddingBestEffort(fact);
      })
    );

  program
    .command("suggest <text>")
    .description(
      "Suggested capture: propose a candidate fact into pending storage -- never auto-promoted, same trust " +
        "path as any other suggested/derived fact (confirm via `mem review --promote <id>`)"
    )
    .requiredOption("--kind <kind>", `preference, decision, fact, or correction`)
    .option("--subject <key>", SUBJECT_KEY_HELP)
    .option("--value <value>", "Value for the subject (requires --subject)")
    .option("--anchor <predicate>", "Read-only anchor predicate: file-exists, file-absent, file-newer-than, file-contains, file-not-contains, glob-exists, git-branch-is, git-tracked, package-version, valid-until, newest-of")
    .option("--scope <scope>", "global, project, or path", "global")
    .option("--source-ref <ref>", "Where the fact came from (a file:line, a message id), stored as its source_ref; 1-500 characters, secret-screened like the fact text, and a credential word in it makes the capture's screening stricter")
    .option("--why <reason>", "Why this holds -- the reason a later session should not relitigate it (shown beside the fact on recall)")
    .option("--root <path>", "Project root for .mem/allowlist and scope binding (default: current directory)")
    .option("--path <file>", "File or directory this fact is bound to, resolved against --root (required when --scope path, rejected otherwise)")
    .option("--host <name>", HOST_OPTION_HELP)
    .action(
      guard(async (text: string, options: RememberCliOptions) => {
        validateScopePathPairing(options.scope, options.path);
        const kind = parseFactKind(options.kind);
        const scope = parseFactScope(options.scope);
        const root = resolveRoot(options.root);
        const input: CaptureSuggestedInput = {
          text,
          kind,
          scope,
          root,
          ...(options.subject !== undefined ? { subject: options.subject } : {}),
          ...(options.value !== undefined ? { value: options.value } : {}),
          ...(options.anchor !== undefined ? { anchor: options.anchor } : {}),
          ...(options.sourceRef !== undefined ? { sourceRef: options.sourceRef } : {}),
          // A reference the caller typed is a statement about the fact, so it is read for credential keywords; the ref `scan-session` and `import` stamp themselves is not.
          ...(options.sourceRef !== undefined ? { screenContext: options.sourceRef } : {}),
          ...(options.why !== undefined ? { why: options.why } : {}),
          ...(options.path !== undefined ? { path: options.path } : {}),
          ...(options.host !== undefined ? { capturedHost: options.host } : {}),
        };
        const { fact, sighted, alreadyKnown } = await withDb((db) => captureSuggested(db, input));
        const reusedExistingRow = sighted === true || alreadyKnown === true;
        process.stdout.write(
          sighted === true
            ? `sighted ${factNounPhrase(fact.kind)} ${fact.id} (already pending; recorded another sighting rather than filing a duplicate)\n`
            : alreadyKnown === true
              ? `known ${factNounPhrase(fact.kind)} ${fact.id} (already ${fact.status}; nothing queued for review)\n`
              : `suggested ${factNounPhrase(fact.kind)} ${fact.id} (pending)\n`
        );
        // Either reuse path returns a pre-existing row with its text verbatim -- nothing for an embedding call to pick up that the first capture of this sentence did not already attempt.
        if (!reusedExistingRow) {
          await attachEmbeddingBestEffort(fact);
        }
      })
    );

  program
    .command("export")
    .description("Export stored facts as a full-fidelity JSON envelope, for `mem import --from-json`")
    .option("--kind <kind>", "Filter by kind")
    .option("--status <status>", "Filter by status (comma-separated for multiple)")
    .option("--subject <key>", "Filter by subject")
    .option("--scope <scope>", "Filter by scope")
    .option(
      "--format <format>",
      "json (default) or md. json is the full-fidelity path for `mem import --from-json` (id, status, confidence, " +
        "anchor, subject, value all preserved). md is a shareable, git-reviewable rendering for humans, not a backup: " +
        "`mem import --from-md` reads it back, but every bullet lands pending and only the fact *text* survives -- " +
        "id, status, confidence, anchor, subject, and value are all lost. Do not treat a markdown round trip as " +
        "preserving more than that.",
      "json"
    )
    .action(
      guard(async (options: ExportCliOptions) => {
        const format = parseExportFormat(options.format ?? "json");
        const filter: FactFilter = {
          ...(options.kind !== undefined ? { kind: parseFactKind(options.kind) } : {}),
          ...(options.status !== undefined ? { status: parseFactStatusList(options.status) } : {}),
          ...(options.subject !== undefined ? { subject: options.subject } : {}),
          ...(options.scope !== undefined ? { scope: parseFactScope(options.scope) } : {}),
        };
        const { status: statusFilter, ...sqlFilter } = filter;
        const { facts, embeddingMeta, supersededByIds, trustFields } = await withDb((db) => {
          // Filtered on the printed status: a held active row prints pending (src/eligibility.ts).
          const listed = listFacts(db, sqlFilter).filter((fact) => factMatchesStatusFilter(fact, statusFilter));
          // Created on first export. Each row is tagged under this install's key (src/exportTrust.ts) so a restore here keeps its source, status and approval; the key itself is never written to the export.
          const trustKey = format === "json" ? loadExportTrustKey(db, true) : null;
          return {
            trustFields:
              trustKey === null
                ? new Map<string, ReturnType<typeof trustFieldsFor>>()
                : new Map(listed.map((fact) => [fact.id, trustFieldsFor(trustKey, fact)] as const)),
            facts: listed,
            embeddingMeta: getEmbeddingMeta(db) ?? null,
            // Computed only for superseded facts (findSupersedingFactId's SELECT is per-id, not free) and only here, once, rather than re-deriving it inside factToExportJson: the edge this carries forward is what lets `mem import --from-json` restore it without re-running contradiction resolution.
            supersededByIds: new Map(
              listed
                .filter((fact) => fact.status === "superseded")
                .map((fact) => [fact.id, findSupersedingFactId(db, fact.id)] as const)
            ),
          };
        });
        if (format === "md") {
          process.stdout.write(factsToMarkdown(facts));
          return;
        }
        const envelope = {
          schemaVersion: JSON_EXPORT_SCHEMA_VERSION,
          exportedAt: new Date().toISOString(),
          embeddingMeta,
          facts: facts.map((fact) => ({ ...factToExportJson(fact, { supersededBy: supersededByIds.get(fact.id) ?? null }), ...trustFields.get(fact.id) })),
        };
        process.stdout.write(`${formatJsonOrNull(envelope)}\n`);
      })
    );

  program
    .command("import")
    .description(
      "Import facts from either a markdown file (--from-md, advisory: bullets always land pending, never " +
        "auto-promoted) or a JSON export (--from-json, full-fidelity: preserves original id/status/confidence/" +
        "captured_at, safe to re-run idempotently) -- exactly one of the two is required"
    )
    .option("--from-md <path>", "Markdown file (CLAUDE.md-style) to import preference/decision-shaped bullets from, always as pending facts")
    .option("--from-json <path>", "JSON file produced by `mem export` to import full-fidelity (id, status, confidence, captured_at preserved)")
    .option("--root <path>", "Project root for .mem/allowlist and scope binding (default: current directory)")
    .option("--scope <scope>", "--from-md only: global, project, or path", "project")
    .option("--kind <kind>", "--from-md only: preference, decision, fact, or correction", "preference")
    .option("--path <file>", "--from-md only: file or directory this fact is bound to, resolved against --root (required when --scope path, rejected otherwise)")
    .option(
      "--captured-at <iso>",
      "--from-md only: ISO 8601 timestamp to record as each imported fact's captured_at, instead of now -- a file's rules are usually older than the store reading them, and captured_at drives time-decay and contradiction precedence. For the file's last commit date: --captured-at \"$(git log -1 --format=%aI -- CLAUDE.md)\""
    )
    .option("--host <name>", `--from-md only: ${HOST_OPTION_HELP}`)
    .option("--dry-run", "Report what would be imported without writing anything")
    .option(
      "--trust",
      "--from-json only: keep every row's source_type, status, held_by and codified_by as the file states them. Without it, only a row tagged by this install's own `mem export` keeps them and any other row is treated as derived (an imperative preference lands pending). Use it for an export from before trust tags or from another install, once you know the file is yours"
    )
    .action(
      guard(async (options: ImportCliOptions) => {
        const hasFromMd = options.fromMd !== undefined;
        const hasFromJson = options.fromJson !== undefined;
        if (hasFromMd === hasFromJson) {
          throw new UsageError("import requires exactly one of --from-md or --from-json");
        }
        if (options.trust === true && !hasFromJson) {
          throw new UsageError("--trust applies to --from-json only");
        }
        validateScopePathPairing(options.scope, options.path);
        const dryRun = options.dryRun === true;

        // --dry-run opens no database on purpose in either mode: openDb() would mkdirSync + create the db file, WAL sidecars, and schema on disk, which contradicts --dry-run's "nothing written". Both plan* functions need only the source file, no db.
        if (hasFromJson) {
          const fromJson = options.fromJson;
          const jsonRoot = resolveRoot(options.root);
          const result = dryRun
            ? planImportFromJson({ path: fromJson, root: jsonRoot, trust: jsonImportTrust({ trustFlag: options.trust }) })
            : await withDb((db) => importFromJson(db, { path: fromJson, root: jsonRoot, trust: jsonImportTrust({ trustFlag: options.trust }) }));
          // A dry run cannot see the store, so duplicate ids are the one refusal it cannot predict. Say so rather than let a clean plan imply the real import has nothing left to refuse.
          const duplicateNote =
            "note: duplicate-id conflicts are not checked in a dry run (that needs the store) -- they surface only on the real import.";
          process.stdout.write(`${formatImportResult(result, dryRun, dryRun ? duplicateNote : undefined)}\n`);
          return;
        }

        const fromMd = options.fromMd as string;
        // Validated once here rather than left to fail per candidate inside the import: a malformed flag is a usage error, and reporting it as N skipped candidates while exiting 0 would let a script read a typo'd date as a successful import of zero facts.
        if (options.capturedAt !== undefined) {
          parseCapturedAtOrThrow(options.capturedAt);
        }
        const root = resolveRoot(options.root);
        const scope = options.scope !== undefined ? parseFactScope(options.scope) : undefined;
        const kind = options.kind !== undefined ? parseFactKind(options.kind) : undefined;
        const result = dryRun
          ? planImportFromMarkdown({ path: fromMd, root })
          : await withDb((db) =>
              importFromMarkdown(db, {
                path: fromMd,
                root,
                ...(scope !== undefined ? { scope } : {}),
                ...(kind !== undefined ? { kind } : {}),
                ...(options.path !== undefined ? { boundPath: options.path } : {}),
                ...(options.capturedAt !== undefined ? { capturedAt: options.capturedAt } : {}),
                ...(options.host !== undefined ? { capturedHost: options.host } : {}),
              })
            );
        // A dry run cannot see the store, so a bullet matching an already-known fact is the one skip it cannot predict -- same limitation, same disclosure, as --from-json's duplicate-id note above.
        const knownFactNote =
          "note: matches against facts already in the store are not checked in a dry run (that needs the store) -- they surface only on the real import.";
        process.stdout.write(`${formatImportResult(result, dryRun, dryRun ? knownFactNote : undefined)}\n`);
      })
    );

  program
    .command("recall [query]")
    .description("Retrieve facts by relevance, with trust levels and freshness verdicts")
    .option("--kind <kind>", "Filter by kind")
    .option("--subject <key>", "Filter by subject")
    .option("--scope <scope>", "Filter by scope")
    .option(
      "--entity <value>",
      "Only facts carrying this extracted entity (file path, flag, constant, version, identifier), matched case-insensitively. Repeatable, and repeats AND together: --entity src/cli.ts --entity --hint-format keeps only facts mentioning both. See `mem facets --list-entities`",
      collectRepeated,
      [] as readonly string[]
    )
    .option("--hint-format", "Emit the TGMEM/2 wire format for the token-goat seam")
    .option("--context-files <files>", "Comma-separated file paths for scope=path matching (--hint-format only)")
    .option("--age-days <days>", "Only facts captured within this many days", (v) => parseInt(v, 10))
    .option("--limit <n>", "Limit non-withheld results (default 20; pending/contested/contradicted facts are never subject to this cap)", (v) => /^\s*\d+\s*$/.test(v) ? Number(v) : NaN)
    .option("--root <path>", "Project root (scopes which project's facts are returned; global facts always included) and root for anchor evaluation")
    .option("--stable", "Force deterministic id-sorted output ordering instead of relevance/recency order")
    .option(
      "--hint-style <full|terse>",
      "Display verbosity: full (default, unchanged) or terse (no CTA, short kind labels, long bodies elided with a `mem show <id>` marker)",
      "full"
    )
    .option("--since-epoch <n>", "Only include facts with epoch greater than n (see `mem epoch`)", (v) => parseInt(v, 10))
    .option("--hook-stdin", "Read a coding-tool hook's JSON envelope from stdin: its session_id becomes the session id and its prompt the query (--hint-format only; fails open to no query)")
    .option("--session-id <id>", "Session id to log surfaced facts under, and for --delta to filter against (--hint-format only; overrides the envelope's session_id)")
    .option("--delta", "Emit only facts not already surfaced to this session id; header becomes `TGMEM/2  delta=1` (--hint-format only; requires --hook-stdin or --session-id)")
    .action(
      guard(async (query: string | undefined, options: RecallCliOptions) => {
        const hintStyle = options.hintStyle !== undefined ? parseHintStyle(options.hintStyle) : "full";

        assertPositiveFlag("--limit", options.limit);

        assertPositiveFlag("--age-days", options.ageDays, "a positive number");

        assertNonNegativeFlag("--since-epoch", options.sinceEpoch);

        if (options.contextFiles !== undefined && options.hintFormat !== true) {
          throw new UsageError("--context-files requires --hint-format");
        }
        if (options.hintFormat !== true) {
          if (options.hookStdin === true) {
            throw new UsageError("--hook-stdin requires --hint-format");
          }
          if (options.sessionId !== undefined) {
            throw new UsageError("--session-id requires --hint-format");
          }
          if (options.delta === true) {
            throw new UsageError("--delta requires --hint-format");
          }
        }
        if (options.sessionId !== undefined && options.sessionId.trim().length === 0) {
          throw new UsageError("--session-id must not be empty");
        }
        // Delta is opt-in per call and needs a session to be relative to. Without one there is nothing to subtract, and silently answering with a full block would hand the caller a response whose header says what it is -- but not what it was asked for.
        if (options.delta === true && options.sessionId === undefined && options.hookStdin !== true) {
          throw new UsageError("--delta requires a session id: pass --hook-stdin (session_id from the hook envelope) or --session-id <id>");
        }

        if (options.hintFormat === true) {
          // A `mem` started under a host CLI by `mem dream` surfaces nothing, so the child never recalls into its own prompt.
          if (hooksSkipped(process.env)) {
            return;
          }
          const incompatibleFlags = [];
          if (options.kind !== undefined) {
            incompatibleFlags.push("--kind");
          }
          if (options.subject !== undefined) {
            incompatibleFlags.push("--subject");
          }
          if (options.scope !== undefined) {
            incompatibleFlags.push("--scope");
          }
          if (options.ageDays !== undefined) {
            incompatibleFlags.push("--age-days");
          }
          if (options.limit !== undefined) {
            incompatibleFlags.push("--limit");
          }
          if (options.sinceEpoch !== undefined) {
            incompatibleFlags.push("--since-epoch");
          }
          if (options.entity !== undefined && options.entity.length > 0) {
            incompatibleFlags.push("--entity");
          }

          if (incompatibleFlags.length > 0) {
            throw new UsageError(
              `--hint-format cannot be combined with ${incompatibleFlags.join("/")}; pass only --hint-format, an optional query, --root, --context-files, --stable, and --hint-style`
            );
          }

          if (typeof options.root !== "string" || options.root.trim().length === 0) {
            throw new UsageError("recall --hint-format requires --root <path>");
          }
          const contextFiles = parseContextFiles(options.contextFiles);
          const envelope: HookEnvelope = options.hookStdin === true ? await readHookEnvelope() : {};
          // The envelope's prompt is what the user just asked, so it outranks a positional query the hook command may have baked in; an explicit --session-id likewise outranks the envelope.
          const effectiveQuery = envelope.prompt ?? (query !== undefined && query !== "" ? query : undefined);
          const sessionId = options.sessionId ?? envelope.sessionId;
          if (options.delta === true && sessionId === undefined) {
            // Only reachable via --hook-stdin (the usage check above covers the rest): the envelope arrived without a session_id. A hook must not exit non-zero over that, and a full block is a superset of the delta the caller asked for, so degrade to it -- but say so.
            err("mem: --delta ignored: the hook envelope on stdin carried no session_id; returning the full hint set");
          }
          const hintOptions: HintFormatOptions = {
            root: options.root,
            ...(retrievalBudgetOverride() !== undefined ? { retrievalBudgetMs: retrievalBudgetOverride() } : {}),
            ...(effectiveQuery !== undefined ? { query: effectiveQuery } : {}),
            ...(contextFiles !== undefined ? { contextFiles } : {}),
            ...(options.stable === true ? { stable: true } : {}),
            ...(hintStyle !== "full" ? { hintStyle } : {}),
            ...(sessionId !== undefined ? { sessionId } : {}),
            ...(envelope.model !== undefined ? { model: envelope.model } : {}),
            ...(options.delta === true && sessionId !== undefined ? { delta: true } : {}),
          };
          // The hook path sends the memory block once per context window: a session start or a compaction opens one, its first prompt sends the block, and later prompts send nothing because the block is already in the host's context.
          const promptWindow = options.hookStdin === true && sessionId !== undefined ? { dbPath: resolveDbPath(), sessionId } : undefined;
          if (promptWindow !== undefined && options.delta !== true) {
            try {
              resetPromptBlock(promptWindow.dbPath, promptWindow.sessionId);
            } catch {
              // A marker this reset could not remove holds the block back until a later reset succeeds.
            }
          }
          if (promptWindow !== undefined && options.delta === true && promptBlockSent(promptWindow.dbPath, promptWindow.sessionId)) {
            return;
          }
          const result = await buildHintFormat(hintOptions);
          process.stdout.write(`${result.header}\n`);
          for (const line of result.lines) {
            process.stdout.write(`${line}\n`);
          }
          if (promptWindow !== undefined && options.delta === true && result.outcome === "ok") {
            try {
              markPromptBlockSent(promptWindow.dbPath, promptWindow.sessionId);
            } catch {
              // Fail open: without the marker the next prompt in this window sends the block again.
            }
          }
          // After the output is written, and never allowed to change it or the exit code: the log is a diagnostic, and a failure to write it is not worth a hook's run.
          try {
            appendHookOutcome(resolveDbPath(), {
              v: 1,
              at: new Date().toISOString(),
              hook: options.hookStdin !== true ? "other" : options.delta === true ? "prompt" : "session-start",
              outcome: result.outcome,
              ms: Math.round(result.elapsedMs),
              cut: result.anchorBudgetHits,
            });
          } catch {
            // Fail open, like the rest of the seam.
          }
          return;
        }

        const root = resolveRoot(options.root);
        // The whole store, unfiltered. `--since-epoch` is deliberately NOT applied here: `retrieve` resolves contradictions across its entire input pool before any filter runs, and a pre-filtered pool is a partial one -- the reinstatement pass then reads a rival's absence as "nothing left to contest this" and un-contests the survivor. Narrowing in SQL therefore surfaced a genuinely contested fact as clean ground truth. The bound now rides in `RetrievalOptions.epochAfter` with every other filter, applied after resolution. Both reads share one connection: `openStorage` is not free (WAL open plus the schema migrations `ensureStorageSchema` runs), and splitting them would pay that twice per recall.
        const wantedEntities = options.entity ?? [];
        const { facts, usefulness, embeddingMeta, entityKeys, entityOverlap, graphScores, anchorCacheSnapshot, screenHeldIds } = await withDb((db) => {
          // Unconditional, because it costs one indexed lookup per identifier the query actually contains -- nothing at all for a query with none. It is the signal BM25 cannot carry: stemming reduces `src/retrieval.ts` to `src`/`retriev`/`ts` and then ranks the fact naming that file no higher than one merely using those words. Computed once here, not inline per field below, so `graphScores` can reuse it instead of paying for the same lookup twice.
          const entityOverlap = getEntityOverlapForQuery(db, query ?? "");
          // Hoisted out of the literal below so the anchor-cache prefetch can see it: the roots anchors are evaluated against are derived from the facts, not from `root` alone.
          const allFacts = listFacts(db, {});
          return {
            facts: allFacts,
            usefulness: getUsefulnessCounts(db),
            embeddingMeta: getEmbeddingMeta(db) ?? null,
            // Read only when something asks for it: this is a full scan of `fact_terms`, and every recall that passes no `--entity` would pay for a map nothing reads.
            entityKeys: wantedEntities.length > 0 ? getEntityKeysByFact(db) : null,
            entityOverlap,
            // Propagated from the same entity-overlap seeds, one or two hops out over `fact_terms` (see `factgraph.getGraphScoresForQuery`) -- empty for the same no-entity queries `entityOverlap` above already costs nothing for.
            graphScores: getGraphScoresForQuery(db, query ?? "", {}, entityOverlap),
            // One indexed lookup per evaluation root on the connection already open, for the same reason as every read above: `retrieve()` below must not hold a DB handle across its embedding round trip, so whatever `anchor_cache` already knows has to be read now. Keyed on `anchorRootsFor`, not `root`: a `path` fact reached from an ancestor and a `project` fact bound elsewhere both evaluate against a root that is not this one.
            anchorCacheSnapshot: prefetchAnchorCache(db, anchorRootsFor(allFacts, root)),
            screenHeldIds: listScreenHeldIds(db),
          };
        });
        // Disconnected from storage by construction (see storage.ts's `BufferedAnchorCacheStore`): `retrieve()` can read and write anchor verdicts through it without ever touching SQLite.
        const anchorCacheStore = createBufferedAnchorCacheStore(anchorCacheSnapshot);
        // `null` unless the user configured an embeddings endpoint, in which case ranking fuses a dense list alongside BM25. `planEmbeddingRanking` withholds the backend when the store's vectors came from a different model, because `cosineSimilarity` would compare the two vector spaces without complaint and rank on noise.
        const embeddingPlan = planEmbeddingRanking(
          embeddingMeta,
          process.env,
          { timeoutMs: DEFAULT_EMBEDDING_TIMEOUT_MS },
          // Already-fetched `facts` carry `embedding`, so this costs nothing extra: a store with vectors but no recorded model (an interrupted `mem embed`, or an import of unknown provenance) is exactly as incomparable as one from a named different model.
          embeddingMeta === null && facts.some((fact) => fact.embedding !== null)
        );
        const retrievalOptions: RetrievalOptions = {
          screenHeldIds,
          // Past `mem used` confirmations, fused as a third RRF rank list (see RetrievalOptions.usefulness). Empty on a store nobody has ever run `mem used` against, in which case the ranking is byte-for-byte today's BM25 ordering.
          usefulness,
          query: query ?? "",
          root,
          // Facts bind to the project they were captured in. Without this, `--root` reached only anchor evaluation and `--scope project` matched the scope *label* rather than the binding, so `mem recall --root . --scope project` run in one project surfaced another project's decisions. `global` facts are unaffected; see RetrievalOptions.restrictToRoot for why this is a filter inside `retrieve` rather than a narrower `listFacts` query.
          restrictToRoot: true,
          secretAllowlist: loadAllowlist(root),
          anchorCacheStore,
          ...(options.kind !== undefined ? { kind: parseFactKind(options.kind) } : {}),
          ...(options.subject !== undefined ? { subject: options.subject } : {}),
          ...(options.scope !== undefined ? { scope: parseFactScope(options.scope) } : {}),
          ...(options.ageDays !== undefined && Number.isFinite(options.ageDays) ? { ageDays: options.ageDays } : {}),
          ...(options.limit !== undefined && Number.isFinite(options.limit) ? { limit: options.limit } : {}),
          ...(options.sinceEpoch !== undefined && Number.isFinite(options.sinceEpoch) ? { epochAfter: options.sinceEpoch } : {}),
          // Both halves ride into `retrieve` rather than narrowing `listFacts` above, for the reason `RetrievalOptions.entities` documents: an entity-narrowed pool hides a contested fact's rival from `resolveContradictions`, which then reinstates the survivor and surfaces it as clean ground truth.
          ...(wantedEntities.length > 0 && entityKeys !== null ? { entities: wantedEntities, factEntityKeys: entityKeys } : {}),
          ...(entityOverlap.size > 0 ? { entityOverlap } : {}),
          ...(graphScores.size > 0 ? { graphScores } : {}),
          ...(hintStyle !== "full" ? { hintStyle } : {}),
          // Default (full) output drops the per-line CTA in favor of one shared trailing footer line, printed below when results were shown (mirrors integration-seam.ts's TGMEM/2 footer precedent) -- terse already omits the CTA on its own, so nothing to override.
          ...(hintStyle !== "terse" ? { includeDisplayCta: false } : {}),
          ...(embeddingPlan.backend !== null ? { embeddingBackend: embeddingPlan.backend } : {}),
        };
        const { results, totalNonWithheld, shownNonWithheld, anchorBudgetHits } = await retrieve(facts, retrievalOptions);
        // Printed before the results rather than after: it is a caveat on the ranking that produced them, and it has to appear on the empty listing below too -- silently ranking lexically while the user believes their configured endpoint is in play is the failure this guards.
        if (embeddingPlan.incomparable !== null) {
          process.stdout.write(`note: embedding search skipped -- ${embeddingPlan.incomparable}\n`);
        }
        // --stable is a strictly-additive output-ordering override: same facts, same caps, just a deterministic id order instead of the default relevance/recency order.
        const ordered = options.stable === true ? [...results].sort((a, b) => compareFactIds(a.fact.id, b.fact.id)) : results;
        // Best-effort durability stamp: plain `mem recall` has no session id to log a `recall_log` row against, so stamp `facts.last_surfaced_at` directly for the facts actually shown -- otherwise a fact recalled only this way stays eligible for stale-supersede forever, however often it is actually surfaced. A stamping failure must never fail the recall.
        try {
          await withDb((db) => {
            markFactsSurfaced(db, ordered.map((result) => result.fact.id), new Date().toISOString());
            // Same connection, same fail-open contract: any anchor verdict `retrieve()` computed this call (a fresh evaluation, or a witness mismatch on a prefetched row) is flushed here rather than opening a second connection for it.
            persistAnchorVerdicts(db, anchorCacheStore.buffer);
          });
        } catch (error) {
          err(`mem: could not mark facts surfaced -- ${extractErrorMessage(error)}`);
        }
        if (results.length === 0) {
          process.stdout.write("no matching facts\n");
          return;
        }
        // A query is a *ranking* input, not a filter: BM25 orders the candidate set and never removes from it, so `results.length === 0` above cannot fire for a query that simply matched nothing -- only for one whose filters excluded everything. Without the line below, `mem recall xyzzy` on a three-fact store returns all three facts in an output byte-identical to `mem recall` with no query at all: the reader is shown unrelated facts with no cue that their query contributed nothing to the ordering. Every result scoring 0 is the exact signal, and it is the documented meaning of an empty query ("all candidates tie at score 0", src/retrieval.ts). It also covers the case of a term so common it appears in every fact -- zero discriminating power, so "did not narrow these results" is true there too, which is why the wording claims that rather than claiming the term is absent.
        if (query !== undefined && query !== "" && ordered.every((result) => result.score === 0)) {
          process.stdout.write("note: query matched no fact text -- showing most recent instead\n");
        }
        for (const result of ordered) {
          process.stdout.write(`${shortFactId(result.fact.id)}  ${escapeForTerminal(result.display)}\n`);
        }
        if (hintStyle !== "terse") {
          // The review clause only when something on screen actually needs resolving. Unlike the wire path, plain recall *shows* withheld facts (annotated), so the trigger is their presence in the output rather than a count of what was dropped -- but printing the CTA on every call regardless was the same defect: advice that is always on is not a signal, and a reader learns to skip the line exactly where it would have mattered.
          const needsReview = ordered.some((result) => result.trust === "withheld");
          process.stdout.write(`${FOLLOW_UP_SHOW_DETAIL}${needsReview ? `; ${FOLLOW_UP_REVIEW}` : ""}\n`);
        }
        if (shownNonWithheld < totalNonWithheld) {
          process.stdout.write(truncationNotice(shownNonWithheld, totalNonWithheld));
        }
        // Silent otherwise: a budget-limited "unverified" looks identical on the line above to a genuine one, and without this an affirmed fact that silently degraded to a hint (or a contradicted one withheld only by luck of the clock) gives no clue the verdict is a time-budget artifact rather than a real re-check of its anchor.
        if (anchorBudgetHits > 0) {
          process.stdout.write(`note: anchor budget exhausted; ${anchorBudgetHits} freshness verdict${anchorBudgetHits === 1 ? "" : "s"} reported as unverified\n`);
        }
      })
    );

  program
    .command("list")
    .description("List fact IDs and one-line summaries, filtered by status/kind")
    .option("--kind <kind>", "Filter by kind")
    .option("--status <status>", "Filter by status (comma-separated for multiple)")
    .option("--subject <key>", "Filter by subject")
    .option("--scope <scope>", "Filter by scope")
    .option("--limit <n>", "Limit results (default 20)", (v) => /^\s*\d+\s*$/.test(v) ? Number(v) : NaN)
    .option(
      "--json",
      "Output machine-readable JSON (unstable, pre-1.0 -- shape may change; mem export is the stable machine-readable surface)"
    )
    .action(
      guard(async (options: ListCliOptions) => {
        assertPositiveFlag("--limit", options.limit);
        const filter: FactFilter = {
          ...(options.kind !== undefined ? { kind: parseFactKind(options.kind) } : {}),
          ...(options.status !== undefined ? { status: parseFactStatusList(options.status) } : {}),
          ...(options.subject !== undefined ? { subject: options.subject } : {}),
          ...(options.scope !== undefined ? { scope: parseFactScope(options.scope) } : {}),
        };
        const { status: statusFilter, ...storedFilter } = filter;
        // Match the printed effective status, not the stored column, which can lag it.
        const facts = (await withDb((db) => listFacts(db, storedFilter))).filter(
          (fact) => factMatchesStatusFilter(fact, statusFilter)
        );
        const total = facts.length;
        const effectiveLimit = options.limit ?? DEFAULT_LIST_LIMIT;
        const shown = facts.slice(0, effectiveLimit);
        const truncated = total > shown.length;
        if (options.json === true) {
          const envelope = {
            schemaVersion: JSON_EXPORT_SCHEMA_VERSION,
            facts: shown.map((fact) => factToExportJson(fact, { includeEmbedding: false })),
            total,
            truncated,
          };
          process.stdout.write(`${formatJsonOrNull(envelope)}\n`);
          return;
        }
        if (facts.length === 0) {
          // "no facts stored" is a claim about the whole store, so it must not be printed for a run that only excluded everything with a filter -- `mem list --kind decision` on a store full of preferences would otherwise report the store as empty, which is false and is exactly the shape of failure this contract's "nothing found" outcomes exist to avoid.
          const filtered = Object.keys(filter).length > 0;
          process.stdout.write(filtered ? "no facts match these filters\n" : "no facts stored\n");
          return;
        }
        for (const fact of shown) {
          process.stdout.write(`${formatFactSummary(fact)}\n`);
        }
        if (truncated) {
          process.stdout.write(truncationNotice(shown.length, total));
        }
      })
    );

  registerLogCommand(program);
  registerReflectCommand(program);
  registerHookCommand(program, { dispatch: dispatchHookArgv });

  program
    .command("show <id>")
    .description("Show one fact in full, including provenance and anchor freshness")
    .option("--root <path>", "Project root for anchor freshness evaluation (default: a project-scoped fact's own scope root, else the current directory)")
    .option(
      "--related",
      "Also show the facts sharing the most entity/topic terms with this one, ranked with entity matches weighted above topic matches, target and superseded facts excluded, scope-contained to --root -- an association aid, not a ground-truth channel (pending/contested neighbours appear but stay labelled as such)"
    )
    .option(
      "--json",
      "Output machine-readable JSON (unstable, pre-1.0 -- shape may change; mem export is the stable machine-readable surface). Adds a freshness verdict, which mem export/mem list --json do not. Also carries a sources array: fed only by mem scan-session and mem import --from-md, each writing one screened, truncated excerpt of the raw material (a user turn, a markdown line) the fact was pulled from -- mem remember and mem suggest never write a source row, since there the caller's own text is the fact. So [] means either kind: no source was ever recorded for this fact, or the fact came from a path that deliberately never records one. Carries supersededBy: the fact that replaced this one, or null when no supersession edge is recorded -- which covers 'not superseded', 'superseded with no successor', and 'superseded by a winner id that does not resolve anywhere reachable (a genuine terminal retirement like mem forget, or an export/import whose named winner was never found)'; the fact's own status distinguishes the first from the other two, but not the other two from each other. Also carries history: every audit row for this fact, oldest first, which is where an edited fact's previous text is recorded -- `mem edit` overwrites in place, so nothing else in the store retains it. When --related is also passed, carries related: derived-at-read-time neighbours sharing entity/topic terms with this fact (see --related's own help), each with its status and a shared-term score; [] means this fact shares no term with anything else in scope, not that the field was skipped."
    )
    .action(
      guard(async (id: string, options: ShowCliOptions) => {
        const output = await withDb((db) => {
          const fact = resolveIdArgOrThrow(db, id);
          // `evaluateFactFreshness` rather than a bare `?? fact.scopeRoot` fallback. `scopeRoot` is documented as an absolute project root only for `scope="project"`; for `scope="path"` it holds a file, and handing a file path to an anchor predicate as its root is (in retrieval.ts's own words) strictly worse than the status quo. The old fallback did exactly that, so `mem show` and `mem recall` could report different freshness for the same fact -- on the surface the recall footer points the user to for detail. Falling back further to the fact's persisted `captureRoot` (and to `unverified` when that too is unknown, or when the query root does not exactly match it) is what keeps `mem show` from asserting a decisive verdict from an unrelated directory for a `path`-scoped fact.
          const root = resolveRoot(options.root);
          const freshnessReasonOut: UnverifiedReasonOut = {};
          const freshness = evaluateFactFreshness(fact, root, undefined, undefined, undefined, freshnessReasonOut);
          const freshnessReason = freshness === "unverified" ? freshnessReasonOut.reason : undefined;
          const sources = listSourcesForFact(db, fact.id);
          const history = listAuditLogForFact(db, fact.id);
          // Only for a superseded fact: the audit log's most recent row for an active fact says something else entirely (a promotion, a pin), and reading a winner id out of it would be reporting an edge that does not exist.
          const winnerId = fact.status === "superseded" ? findSupersedingFactId(db, fact.id) : null;
          const edge: SupersessionEdge | null =
            winnerId === null ? null : { winnerId, winner: getFactById(db, winnerId) };
          // Same scoping as winnerId: a forget reason only means something on a superseded fact, and an active fact's latest audit row is not a forget row.
          const forgetReason = fact.status === "superseded" ? findForgetReason(db, fact.id) : null;
          const related = options.related === true ? findRelatedFacts(db, fact, root) : null;
          if (options.json === true) {
            const envelope = {
              schemaVersion: JSON_EXPORT_SCHEMA_VERSION,
              // Reuses `winnerId` (computed above for the top-level `supersededBy` field) rather than a second `findSupersedingFactId` lookup for the same fact.
              fact: factToExportJson(fact, { includeEmbedding: false, supersededBy: winnerId }),
              freshness,
              ...(freshnessReason !== undefined ? { freshnessReason } : {}),
              sources,
              history,
              // null covers both "not superseded" and "superseded with no successor"; the fact's own status distinguishes them, so this stays one nullable field rather than two.
              supersededBy:
                edge === null
                  ? null
                  : { id: edge.winnerId, status: edge.winner?.status ?? null, text: edge.winner?.text ?? null },
              ...(forgetReason !== null ? { forgetReason } : {}),
              ...(related !== null
                ? {
                    related: related.map(({ fact: candidate, score }) => ({
                      id: candidate.id,
                      kind: candidate.kind,
                      status: candidate.status,
                      text: candidate.text,
                      sharedTerms: score,
                      // Same vocabulary as the text output's caveat, so a JSON consumer sees the exact wording a human reading `mem show`/`mem recall` output already sees for these two states; null for anything already ground-truth-eligible (active/pinned).
                      caveat: relatedTrustCaveat(candidate.status),
                    })),
                  }
                : {}),
            };
            return formatJsonOrNull(envelope);
          }
          return formatFactDetail(fact, freshness, sources, edge, {
            history,
            related,
            forgetReason,
            ...(freshnessReason !== undefined ? { freshnessReason } : {}),
          });
        });
        process.stdout.write(`${output}\n`);
      })
    );

  program
    .command("scan-session")
    .description(
      "Scan a session transcript for durable-statement sentences and file them as pending suggestions " +
        "-- deterministic sentence matching, no model; nothing reaches active without `mem review --promote`"
    )
    .option("--hook-stdin", "Read a Stop or PreCompact hook's JSON envelope from stdin and take transcript_path from it")
    .option("--transcript <path>", "Scan this transcript file instead of one named by a hook envelope")
    .option("--root <path>", "Project root the captured facts bind to (default: current directory)")
    .option("--scope <scope>", "global or project", "project")
    .option("--quiet", "Emit nothing on success -- the hook default, so a scan never writes into the session")
    .option("--host <name>", HOST_OPTION_HELP)
    .action(
      guard(async (options: ScanSessionCliOptions) => {
        if (hooksSkipped(process.env)) {
          return;
        }
        const envelope = options.hookStdin === true ? await readHookEnvelope() : {};
        // The PreCompact hook runs this: a compaction opens a new context window, so the next prompt sends the memory block again.
        if (options.hookStdin === true && envelope.sessionId !== undefined) {
          try {
            resetPromptBlock(resolveDbPath(), envelope.sessionId);
          } catch {
            // A session start resets the window too, so a failed reset only delays the block until then.
          }
        }
        const transcriptPath = options.transcript ?? envelope.transcriptPath;
        if (transcriptPath === undefined) {
          throw new UsageError("scan-session needs a transcript: pass --transcript <path> or --hook-stdin");
        }
        // Only when the caller named the transcript explicitly; the hook path fails open.
        if (options.transcript !== undefined) {
          assertTranscriptReadable("scan-session", transcriptPath);
        }
        const scope = parseFactScope(options.scope ?? "project");
        if (scope === "path") {
          throw new UsageError("scan-session cannot bind facts to a file: use `mem remember --scope path --path <file>` instead");
        }
        const root = resolveRoot(options.root);
        // The hook path reads incrementally like the Stop hook; a manual scan of a named file reads it whole.
        const incremental = options.hookStdin === true;
        const capturedHost = options.host;
        const stored = await withDb((db) =>
          fileTranscriptSuggestions(db, {
            transcriptPath,
            root,
            scope,
            incremental,
            ...(capturedHost !== undefined ? { capturedHost } : {}),
          })
        );
        if (options.quiet === true) {
          return;
        }
        process.stdout.write(
          stored.length === 0
            ? "no new durable statements found\n"
            : `filed ${stored.length} pending suggestion${stored.length === 1 ? "" : "s"}; mem review to resolve\n`
        );
      })
    );

  program
    .command("forget <id>")
    .description("Soft-delete a fact (marks superseded, kept for audit) and audit-log it")
    .option(
      "--by <winner-id>",
      "Record the live fact (active or pinned; id or unique prefix) that replaces this one, so mem show and mem export report superseded_by instead of an unknown edge"
    )
    .option(
      "--reason <reason>",
      `Why the fact is retired, recorded in its audit row: ${FORGET_REASONS.join(", ")} (optional)`
    )
    .action(
      guard(async (id: string, options: { readonly by?: string; readonly reason?: string }) => {
        let reason: ForgetReason | undefined;
        if (options.reason !== undefined) {
          if (!isForgetReason(options.reason)) {
            throw new UsageError(`--reason must be one of ${FORGET_REASONS.join(", ")}`);
          }
          reason = options.reason;
        }
        const resolved = await withDb((db) =>
          // The read, the --by checks and the write share one transaction, so a refused forget leaves both rows as they were.
          db.transaction((): string => {
            const existing = resolveIdArgOrThrow(db, id);
            const wasContested = existing.status === "contested";
            let detail = `forgot fact (was ${existing.status})`;
            if (options.by !== undefined) {
              const winner = resolveIdArgOrThrow(db, options.by);
              if (winner.id === existing.id) {
                throw new UsageError(`fact ${existing.id} cannot supersede itself -- name a different fact with --by`);
              }
              // A pending/contested/superseded winner is itself withheld from recall, so naming it would retire this fact in favour of one nothing can surface.
              if (winner.status !== "active" && winner.status !== "pinned") {
                throw new UsageError(
                  `fact ${winner.id} is not live (status: ${winner.status}) -- --by must name an active or pinned fact`
                );
              }
              const winnerEligibility = eligibilityOf(winner);
              if (!winnerEligibility.live) {
                throw new UsageError(
                  `fact ${winner.id} is held (${holdReasons(winnerEligibility.holds)}) -- --by must name a fact that is live`
                );
              }
              // Same `<prefix><id>: <reason>` shape reviewActions writes, so findSupersedingFactId reads it back for `mem show` and `mem export`. Status is already `superseded`, as for every other path that names a winner.
              detail = `${SUPERSEDED_BY_FACT_PREFIX}${winner.id}: ${detail}`;
            }
            if (reason !== undefined) {
              detail = `${detail}${FORGET_REASON_MARKER}${reason}`;
            }
            setStatusWithAudit(db, existing.id, "superseded", "forget", detail);
            releaseStaleNarrowingHolds(db);
            if (wasContested) {
              reconcileContradictions(db, "forget");
            }
            return existing.id;
          }).immediate()
        );
        process.stdout.write(`forgot ${resolved}\n`);
      })
    );

  program
    .command("pin <id>")
    .description("Exempt a fact from time-decay (still subject to contradiction/anchor suppression)")
    .action(
      guard(async (id: string) => {
        const resolved = await withDb((db) =>
          // The read, the status and eligibility checks, and the write share one transaction, so a held fact cannot be pinned on a stale read.
          db.transaction((): string => {
            const existing = resolveIdArgOrThrow(db, id);
            // Pinning is a promotion to decay-exempt ground truth, so it is gated exactly like `mem review --promote`. Without this it was a side door around every withheld status: an id copied out of `mem list` would launder a `pending` suggestion -- never reviewed by a human, which is the one invariant `captureSuggested` hardcodes its status to protect -- straight into maximal trust, and would equally resurrect a `superseded` or `contested` fact that recall is deliberately withholding.
            if (existing.status !== "active" && existing.status !== "pinned") {
              throw new UsageError(
                `fact ${existing.id} is ${existing.status}, not active -- only an active fact can be pinned. ` +
                  (existing.status === "pending" || existing.status === "contested"
                    ? `Resolve it first with \`mem review --promote ${existing.id}\`, then pin it.`
                    : `A ${existing.status} fact is withheld from ground truth; re-capture it with \`mem remember\` if it is still true.`)
              );
            }
            const eligibility = eligibilityOf(existing);
            if (!eligibility.live) {
              throw new UsageError(
                `fact ${existing.id} is held (${holdReasons(eligibility.holds)}) and cannot be pinned -- approve it with \`mem review\` first`
              );
            }
            setStatusWithAudit(db, existing.id, "pinned", "pin", `pinned fact (was ${existing.status})`);
            return existing.id;
          }).immediate()
        );
        process.stdout.write(`pinned ${resolved}\n`);
      })
    );

  program
    .command("used <id...>")
    .description("Record that facts recalled in a session were actually useful, feeding recall ranking")
    .option("--session-id <id>", "Session whose recall to mark (the same session id the facts were surfaced under)")
    .option("--all", "Confirm every fact one recall surfaced (3 or more) actually helped, instead of being refused as a rubber stamp")
    .action(
      guard(async (ids: string[], options: UsedCliOptions) => {
        // Required rather than defaulted. `recall_log` rows are keyed on the session they were surfaced under and mem holds no notion of a "current" session (it is a short-lived single-shot process with no daemon and no state between invocations), so any default here would be an invented session id matching no row -- reporting "0 marked" for every correct invocation, which reads as a broken command rather than a missing flag.
        const session = options.sessionId;
        if (session === undefined || session.trim().length === 0) {
          throw new UsageError("--session-id <id> is required: usefulness is recorded against the session a fact was surfaced in");
        }
        const { updated, resolvedIds, unsurfaced } = await withDb((db) => {
          // Resolve every id before writing anything: a typo in the third of three ids should not leave the first two marked, and prefix resolution is exactly where a typo shows up.
          const facts = ids.map((id) => resolveIdArgOrThrow(db, id));
          const factIds = [...new Set(facts.map((fact) => fact.id))];
          // Refused before any write when the named ids equal one recall's whole set (the footer pasted verbatim, which would make "used" mean "surfaced" and feed the ranking's rich-get-richer loop); exact equality, not coverage, so an honest superset of a small later recall is accepted. One or two surfaced facts are not worth the friction.
          if (options.all !== true && listRecallSets(db, session).some((set) => set.length >= RUBBER_STAMP_MIN_FACTS && set.length === factIds.length && set.every((id) => factIds.includes(id)))) {
            throw new UsageError(
              `these ids are exactly the facts one recall surfaced in session ${session}; pass only the facts that actually helped, or add --all to confirm they all did`
            );
          }
          const surfacedCount = db.prepare<[string, string], { c: number }>(
            "SELECT COUNT(*) AS c FROM recall_log WHERE session_id = ? AND fact_id = ?"
          );
          const tx = db.transaction(() => {
            // Counted per id, not inferred from the batch total: "0 rows updated" across a batch is ambiguous -- it could mean every id was never surfaced, or that all of them were already marked useful on an earlier run. Only the first needs telling.
            const neverSurfaced = factIds.filter((factId) => (surfacedCount.get(session, factId)?.c ?? 0) === 0);
            const marked = markRecallUsed(db, factIds, session, new Date().toISOString());
            // One row per fact, matching `forget`/`pin`, so the audit log stays queryable by `fact_id` -- a single batch row keyed to one arbitrary id of several would make the other facts' usefulness history invisible to exactly the query the column exists for.
            for (const factId of factIds) {
              insertAuditLog(db, {
                event: "used",
                factId,
                detail: neverSurfaced.includes(factId)
                  ? `not surfaced in session ${session}; nothing marked useful`
                  : `marked useful in session ${session}`,
              });
            }
            return { updated: marked, resolvedIds: factIds, unsurfaced: neverSurfaced };
          });
          // BEGIN IMMEDIATE for the same reason as `setStatusWithAudit`: this reads (the surfaced count, and `markRecallUsed`'s own `used_at IS NULL` predicate) before it writes, and the outer invocation is what decides the whole nest's locking mode -- `markRecallUsed`'s transaction degrades to a savepoint once this one is open.
          return tx.immediate();
        });
        process.stdout.write(`marked ${updated} recall row${updated === 1 ? "" : "s"} useful in session ${session}
`);
        // Not an error: naming a fact that was never surfaced in this session is a plausible mistake (wrong session id, or a fact the user read from `mem list` rather than from a recall), and failing the whole command over it would discard the marks that did land.
        for (const factId of unsurfaced) {
          process.stdout.write(`note: ${factId} was never surfaced in session ${session} -- nothing to mark
`);
        }
        if (unsurfaced.length === 0 && updated === 0) {
          process.stdout.write(`note: ${resolvedIds.length === 1 ? "it was" : "they were"} already marked useful in this session
`);
        }
      })
    );

  program
    .command("edit <id>")
    .description("Change a fact's text, subject/value, anchor, why, or scope")
    .option("--text <text>", "New fact text")
    .option("--subject <key>", "New normalized subject key (requires --value)")
    .option("--value <value>", "New value for the subject (requires --subject)")
    .option("--anchor <predicate>", "New anchor predicate: file-exists, file-absent, file-newer-than, file-contains, file-not-contains, glob-exists, git-branch-is, git-tracked, package-version, valid-until, newest-of")
    .option("--why <reason>", "New reason the fact holds; an empty string clears it")
    .option("--codified-by <ref>", "The rule file (CLAUDE.md, an agent persona, a skill) this fact is now written into; a codified fact is no longer injected. An empty string clears it and restores injection")
    .option("--scope <scope>", "New scope: global, project, or path")
    .option("--root <path>", "Project root for .mem/allowlist and (if --scope is given) scope binding (default: current directory)")
    .option("--path <file>", "File or directory to bind to, resolved against --root (required when --scope path, rejected otherwise)")
    .option("--force", "Edit a source_type=user fact anyway; the override is recorded in the audit log")
    .option("--undo", "Reverse the most recent edit to this fact, restoring the fields it touched")
    .action(
      guard(async (id: string, options: EditCliOptions) => {
        const fieldOptionsUsed = (["text", "subject", "value", "anchor", "why", "codifiedBy", "scope"] as const).filter(
          (name) => options[name] !== undefined
        );
        if (options.undo === true) {
          if (fieldOptionsUsed.length > 0) {
            throw new UsageError(`--undo cannot be used together with --${fieldOptionsUsed.join(", --")}`);
          }
          const restored = await withDb((db) => undoEdit(db, id, resolveRoot(options.root)));
          process.stdout.write(`restored ${restored}\n`);
          return;
        }

        const hasSubject = options.subject !== undefined;
        const hasValue = options.value !== undefined;
        if (hasSubject !== hasValue) {
          throw new UsageError("--subject and --value must be provided together");
        }
        validateScopePathPairing(options.scope, options.path);
        const root = resolveRoot(options.root);
        const scope = options.scope !== undefined ? parseFactScope(options.scope) : undefined;
        let pathScopeRoot: string | null = null;
        if (scope === "path") {
          const bound = anchorPathWithinRoot(root, options.path as string);
          if (bound === null) {
            throw new UsageError(`--path ${JSON.stringify(options.path)} resolves outside --root ${JSON.stringify(root)}`);
          }
          pathScopeRoot = bound;
        }
        const patch: FactUpdate = {
          ...(options.text !== undefined ? { text: options.text } : {}),
          ...(hasSubject ? { subject: options.subject } : {}),
          ...(hasValue ? { value: options.value } : {}),
          ...(options.anchor !== undefined ? { anchor: options.anchor } : {}),
          // An empty --why is how a reason is removed, the way an edit clears any optional field.
          ...(options.why !== undefined ? { why: options.why.trim() === "" ? null : options.why.trim() } : {}),
          ...(options.codifiedBy !== undefined ? { codified_by: parseCodifiedBy(options.codifiedBy) } : {}),
          ...(scope !== undefined ? { scope } : {}),
          ...(scope !== undefined
            ? { scopeRoot: scope === "global" ? null : scope === "path" ? pathScopeRoot : root }
            : {}),
          // Recomputed on every scope change, the same way capture does, rather than left at whatever `scopeRepo` the fact held under its previous scope/root: a rebind to a new project must drop the old repository's identity (or `isBoundToRoot`'s identity-match arm keeps serving the fact in the old repo's checkouts), and a rebind onto project scope from global/path must pick up an identity if one is now available.
          ...(scope !== undefined ? { scopeRepo: resolveScopeRepo(scope, root) } : {}),
          // A new anchor is validated against *this* command's `--root` a few lines below, and a scope change rebinds the fact outright -- either way the root the anchor must later be evaluated against is this one, not wherever the fact was first captured. Leaving the capture-time value would resolve a freshly written anchor against the original tree, which is the wrong-root evaluation `anchorRootFor` exists to prevent.
          ...(scope !== undefined || options.anchor !== undefined ? { captureRoot: root } : {}),
        };
        if (Object.keys(patch).length === 0) {
          throw new UsageError("nothing to edit -- provide at least one of --text, --subject/--value, --anchor, --why, --codified-by, --scope");
        }
        validateFactEditOrThrow(patch);

        const { fact: updated, held } = await withDb((db) => {
          const existing = resolveIdArgOrThrow(db, id);
          // Recording where a fact is codified changes none of what the user stated, so it needs no --force even on a user fact; any other field in the same edit still does.
          const touchesStatedFields = Object.keys(patch).some((field) => field !== "codified_by");
          if (touchesStatedFields) {
            guardUserFactEditOrThrow(existing, options.force);
          }
          screenMergedFactOrThrow(db, existing, patch, root, "edit");
          const allowlist = loadAllowlist(root);
          // The merged fact is the keyword context for the prior value too: a prior UUID that read as a plain identifier stops reading that way once the edit adds a credential word beside it.
          const priorScreenContext = mergedFactScreenContext(db, existing, patch);
          const createdHold = newEditHoldFor(existing, patch) !== null;
          const tx = db.transaction((): Fact => {
            const fact = updateFact(db, existing.id, patch);
            if (fact === undefined) {
              throw new UsageError(`no such fact: ${existing.id}`);
            }
            const detail =
              existing.source_type === "user" && touchesStatedFields
                ? `${describeEdit(existing, fact, patch, allowlist, priorScreenContext)} (--force override of a source_type=user fact)`
                : describeEdit(existing, fact, patch, allowlist, priorScreenContext);
            insertAuditLog(db, {
              event: "edit",
              factId: existing.id,
              detail,
              priorJson: buildEditPriorPayload(existing, patch, allowlist, priorScreenContext),
            });
            // An edit can end a hold this fact placed (new text, a rescope, a new anchor), so the holds it names are re-judged in the same transaction.
            releaseStaleNarrowingHolds(db);
            return fact;
          });
          // BEGIN IMMEDIATE: `updateFact` reads before writing; see storage.insertFact.
          return { fact: tx.immediate(), held: createdHold };
        });
        process.stdout.write(`edited ${updated.id}\n`);
        if (held) {
          process.stdout.write(HELD_EDIT_NOTICE);
        }
      })
    );

  program
    .command("review")
    .description("List pending, contested, anchor-contradicted, and unanchored-but-checkable facts for human resolution")
    .option("--promote <id>", "Promote a pending fact to active")
    .option("--reject <id>", "Reject a pending fact (marks superseded)")
    .option("--undo <id>", "Reverse a `--reject`, restoring the fact to the status it had before")
    .option("--reason <text>", "Why, recorded on the --promote/--reject/--undo audit row (shown by `mem log`)")
    .option("--subject <key>", "--promote only, with --value: key the pending fact for contradiction resolution as it activates")
    .option("--value <value>", "--promote only, with --subject: the value half of that key")
    .option("--root <path>", "Project root for anchor freshness evaluation (default: current directory)")
    .option("--summary", "Print counts per bucket (pending/contested/contradicted/pins/unanchored) instead of full listings")
    .option("--section <pending|contested|contradicted|pins|unanchored>", "Only show one bucket's full listing")
    .option("--since-epoch <n>", "Only include facts with epoch greater than n (see `mem epoch`)", (v) => parseInt(v, 10))
    .action(
      guard(async (options: ReviewCliOptions) => {
        const actions = (["promote", "reject", "undo"] as const).filter((name) => options[name] !== undefined);
        if (actions.length > 1) {
          throw new UsageError(`--${actions.join(" and --")} cannot be used together`);
        }

        assertNonNegativeFlag("--since-epoch", options.sinceEpoch);
        if (options.reason !== undefined && actions.length === 0) {
          throw new UsageError("--reason requires --promote, --reject, or --undo");
        }
        const reasonText = options.reason;
        const screenedReason = (db: Database.Database, id: string): string | undefined => {
          if (reasonText === undefined) {
            return undefined;
          }
          const root = resolveRoot(options.root);
          const fact = resolveIdArgOrThrow(db, id);
          const reason = screenReviewReasonOrThrow(db, reasonText, root, mergedFactScreenContext(db, fact));
          // The reason is keyword context for the fact it is recorded on, so a credential word in it vetoes a UUID the fact already holds, as on promote.
          screenMergedFactOrThrow(db, fact, {}, root, "review", reasonText);
          return reason;
        };

        const { subject, value } = options;
        if ((subject !== undefined || value !== undefined) && options.promote === undefined) {
          throw new UsageError("--subject and --value can only be used with --promote");
        }
        if ((subject === undefined) !== (value === undefined)) {
          throw new UsageError("--subject and --value must be provided together");
        }
        const key = subject !== undefined && value !== undefined ? { subject, value } : undefined;
        if (key !== undefined) {
          validateFactFieldsOrThrow(key);
        }

        if (options.promote !== undefined) {
          const id = options.promote;
          const outcome = await withDb((db) => {
            // The fact as it will be stored (its own fields, the key, the reason) is the keyword context for both screens below, so a field the promotion did not touch still counts.
            const fact = resolveIdArgOrThrow(db, id);
            const root = resolveRoot(options.root);
            const screenContext = [mergedFactScreenContext(db, fact, key ?? {}), reasonText].filter((part) => part !== undefined).join("\n");
            const reason = reasonText === undefined ? undefined : screenReviewReasonOrThrow(db, reasonText, root, screenContext);
            // Screened like `mem edit`: the fact as it will be stored, key included, with the reason as keyword context, refused before anything is written and attributed to the fact.
            screenMergedFactOrThrow(db, fact, key ?? {}, root, "review_promote", reasonText ?? "");
            return key === undefined ? promotePending(db, fact.id, reason) : promotePending(db, fact.id, reason, key);
          });
          if (outcome.landed === "active" || outcome.landed === "pinned") {
            process.stdout.write(`promoted ${outcome.id}\n`);
          } else {
            process.stdout.write(`${outcome.id} stays held as ${outcome.landed}, not promoted: ${escapeForTerminal(holdReasons(outcome.holds))}\n`);
          }
          if (outcome.note !== undefined) {
            process.stdout.write(`${outcome.note}\n`);
          }
          return;
        }
        if (options.reject !== undefined) {
          const id = options.reject;
          const resolved = await withDb((db) => rejectPending(db, id, screenedReason(db, id)));
          process.stdout.write(`rejected ${resolved}\n`);
          return;
        }
        if (options.undo !== undefined) {
          const id = options.undo;
          const resolved = await withDb((db) => undoReject(db, id, screenedReason(db, id)));
          process.stdout.write(`restored ${resolved}\n`);
          return;
        }

        const root = resolveRoot(options.root);
        const reviewOptions: ReviewOptions = {
          ...(options.summary === true ? { summary: true } : {}),
          ...(options.section !== undefined ? { section: parseReviewSection(options.section) } : {}),
          ...(options.sinceEpoch !== undefined && Number.isFinite(options.sinceEpoch) ? { sinceEpoch: options.sinceEpoch } : {}),
        };
        const output = await withDb((db) => formatReview(db, root, reviewOptions));
        process.stdout.write(`${output}\n`);
      })
    );

  program
    .command("dream")
    .description(
      "Report facts a configured model thinks follow from several stored facts together -- an evaluation " +
        "surface: it stores no candidates. By default it runs the installed `claude` CLI (else `copilot`); " +
        `setting ${DREAM_URL_ENV} sends to that OpenAI-compatible chat-completions endpoint instead, with ${DREAM_MODEL_ENV} required. ` +
        "Off when neither CLI is on PATH and no URL is set. Note: `mem dream` and `mem embed` both send fact text off this machine. " +
        "Premises are gated the same way `mem recall` gates ground truth: contradiction losers, pending/contested " +
        "facts, and anchor-contradicted facts are never sent. Freshness re-checks against the current working " +
        "directory (this command takes no root option -- see below), same as any other mem command given none."
    )
    // Deliberately no --root. Dreaming reasons over the whole live store, and a --root that changed nothing would repeat the sharpest edge on `mem recall`: a flag the user reads as scoping and that quietly is not. When per-project dreaming is wanted it should filter facts and say so. Freshness re-verification (see selectVerifiedFacts) still needs *a* root, so it uses `resolveRoot`'s own default of process.cwd() -- the same default every other command falls back to when its own --root is omitted, not a value picked for this command alone.
    .option("--timeout <ms>", "Wall clock for the request (default 60000)", (v) => parseInt(v, 10))
    .option("--json", "Output machine-readable JSON (unstable, pre-1.0)")
    .action(
      guard(async (options: DreamCliOptions & { readonly timeout?: number }) => {
        assertPositiveFlag("--timeout", options.timeout, "a positive integer (milliseconds)");
        const output = await withDb((db) =>
          runDream(db, { ...options, ...(options.timeout !== undefined ? { timeoutMs: options.timeout } : {}) })
        );
        process.stdout.write(`${output}\n`);
      })
    );

  program
    .command("consolidate")
    .description("Report near-duplicate facts (or, with --stale, live facts gone unread for the cutoff window); --apply supersedes the losers")
    .option("--apply", "Act on the report instead of only printing it: mark every loser superseded -- the same audited soft-delete `mem forget` uses, never a hard delete")
    .option("--threshold <0-1>", `Jaccard floor over topic terms for calling two facts duplicates (default ${DEFAULT_DUPLICATE_THRESHOLD})`)
    .option("--stale", "Run the stale pass instead: active facts unsurfaced since the cutoff and never marked used")
    .option("--stale-days <n>", `How old a fact must be to count as stale, in days (default ${DEFAULT_STALE_AGE_DAYS})`)
    .option(
      "--cross-project",
      "Report same-kind, same-text facts restated under two or more distinct projects -- report only, no --apply path"
    )
    .option(
      "--related",
      "Run the related pass instead: facts sharing topic terms below the duplicate threshold; --apply persists them to `fact_links`, no fact status ever changes"
    )
    .option("--narrowing", "Run the narrowing pass instead: older preferences a newer one restricts or reverses; report only, ids and structure, no fact text")
    .option("--dry-run", "With --narrowing, state explicitly that nothing is written (it never writes)")
    .option(
      "--include-graph-stale",
      "With --stale, also propose facts whose topic-graph neighbours are mostly already superseded -- opt-in, never widens the default --stale --apply set"
    )
    .action(
      guard(async (options: ConsolidateCliOptions) => {
        if (options.narrowing === true) {
          assertConsolidateOptions(options);
          process.stdout.write(`${narrowingReportReadOnly()}\n`);
          return;
        }
        const output = await withDb((db) => {
          const text = runConsolidate(db, options, new Date());
          // --apply supersedes facts, and one of them may be the newer fact a narrowing hold names.
          if (options.apply === true) {
            releaseStaleNarrowingHolds(db);
          }
          return text;
        });
        process.stdout.write(`${output}\n`);
      })
    );

  program
    .command("epoch")
    .description("Print the current write epoch (monotonic, bumped on every store write; covers store state only for efficient polling)")
    .option("--gc", "Run the retention pass first: persist contradiction resolutions, prune superseded facts/sources/audit log/recall bookkeeping/old anchor verdicts, report preference decay")
    .option("--json", "Output machine-readable JSON (unstable, pre-1.0)")
    .action(
      guard(async (options: EpochCliOptions) => {
        if (options.gc !== true) {
          const epoch = await withDb((db) => getEpoch(db));
          writeOutput(options.json, { epoch }, () => String(epoch));
          return;
        }
        if (options.json === true) {
          throw new UsageError("--json does not apply to --gc, whose report is prose");
        }
        const summary = await withDb((db) => runRetentionPass(db));
        process.stdout.write(`${summary}\n`);
      })
    );

  program
    .command("embed")
    .description("Compute and store embedding vectors for facts, using the endpoint named by TOKEN_GOAT_MEM_EMBED_URL")
    .option("--all", "Re-embed every fact, not just the ones missing a vector -- the model-migration path")
    .option("--limit <n>", "Stop after this many facts", (value: string) => /^\s*\d+\s*$/.test(value) ? Number(value) : NaN)
    .action(
      guard(async (options: EmbedCliOptions) => {
        // Before the config read on purpose: a malformed flag is a mistake in the invocation itself, and reporting the environment problem first hides it behind an error the user cannot act on until they have already fixed this one.
        assertPositiveFlag("--limit", options.limit);

        const config = readEmbeddingConfigForCommand();
        const backend = resolveConfiguredEmbeddingBackend(process.env);
        if (backend === null) {
          // Unreachable: `readEmbeddingConfigForCommand` already threw for every configuration the resolver rejects. Kept so the narrowing is real rather than asserted away.
          throw new UsageError(`embeddings are not configured; set ${EMBED_URL_ENV} and ${EMBED_MODEL_ENV}`);
        }
        const summary = await withDb(async (db) => {
          const recorded = getEmbeddingMeta(db);
          if (recorded !== undefined && recorded.model !== config.model && options.all !== true) {
            throw new UsageError(
              `stored vectors were produced by ${recorded.model}, not ${config.model}; run \`mem embed --all\` to re-embed the store under the new model`
            );
          }
          if (options.all === true) {
            // Unconditional under --all, not just when the recorded model name differs: the same model name does not guarantee the same dimension (a repointed LiteLLM/Ollama alias, or a provider that changed its output size), so leaving same-named vectors in place risks two dimensions under one recorded model, which nothing downstream could tell apart. Cleared before the first new vector is written, not after the last: an interrupted migration then leaves facts with no vector rather than a mixed-dimension store.
            clearAllEmbeddings(db);
          }
          const pending = listFactsNeedingEmbedding(db, {
            ...(options.all === true ? { all: true } : {}),
            ...(options.limit !== undefined ? { limit: options.limit } : {}),
          });
          if (pending.length === 0) {
            return {
              embedded: 0,
              skipped: 0,
              failed: 0,
              dimension: null as number | null,
              firstFailure: null as string | null,
              firstSkip: null as string | null,
              empty: true,
            };
          }
          let embedded = 0;
          let skipped = 0;
          let failed = 0;
          // Seeded from the recorded dimension only when continuing under the same model and NOT migrating: under --all the store was just cleared above, so the dimension is unknown until the endpoint actually answers, not assumed from whatever the old model produced.
          let dimension: number | null = options.all !== true && recorded !== undefined && recorded.model === config.model ? recorded.dimension : null;
          // Meta is written as soon as `dimension` is first learned, before that vector is written -- see the write site below -- so an interrupted run leaves a labelled store rather than vectors with no recorded model.
          let metaWritten = dimension !== null;
          let firstFailure: string | null = null;
          let firstSkip: string | null = null;
          for (let offset = 0; offset < pending.length; offset += EMBED_BATCH_SIZE) {
            const batch = pending.slice(offset, offset + EMBED_BATCH_SIZE);
            let vectors: Float32Array[];
            try {
              vectors = await backend.embedBatch(batch.map((row) => row.text));
            } catch (error) {
              // One bad batch costs that batch only. The batches already written stay written, and the run reports what it managed rather than throwing away completed work.
              failed += batch.length;
              firstFailure ??= extractErrorMessage(error);
              continue;
            }
            for (const [index, row] of batch.entries()) {
              const vector = vectors[index];
              if (vector === undefined) {
                failed += 1;
                continue;
              }
              dimension ??= vector.length;
              if (vector.length !== dimension) {
                // An endpoint that changed dimension mid-run (or, under a plain non---all run, an endpoint that now answers a different dimension than the store already holds). Writing it would put two vector spaces in one store, which is the corruption this command exists to undo.
                skipped += 1;
                firstSkip ??= `the endpoint returned ${vector.length}-dimension vectors, but the store holds ${dimension}-dimension vectors`;
                continue;
              }
              // Before the write, not after the loop: see `metaWritten`'s declaration above.
              if (!metaWritten) {
                setEmbeddingMeta(db, { model: config.model, dimension });
                metaWritten = true;
              }
              updateFact(db, row.id, { embedding: vector });
              embedded += 1;
            }
          }
          return { embedded, skipped, failed, dimension, firstFailure, firstSkip, empty: false };
        });

        if (summary.empty) {
          process.stdout.write("no facts need embedding\n");
          return;
        }
        if (summary.embedded === 0) {
          // Total failure: nothing was written, so this is not a success with a zero count. The message names the first cause rather than a bare count, which on its own would leave a user with no idea whether the endpoint was down, wrong, or answering nonsense. A dimension mismatch (`firstSkip`) is itself a real, nameable cause -- distinct from "no vector returned", which now means only that the batch produced fewer vectors than texts. `UsageError` (exit 1), not a bare `Error` (exit 2): every way this is reached is something about the user's environment -- an endpoint that is down, wrong, or answering a shape mem cannot read -- rather than a bug inside mem, and exit 2 is reserved for the latter.
          throw new UsageError(
            `embedded 0 facts; ${summary.failed} failed, ${summary.skipped} skipped -- ${summary.firstFailure ?? summary.firstSkip ?? "no vector returned"}`
          );
        }
        const dimensionNote = summary.dimension === null ? "" : `, dim ${summary.dimension}`;
        process.stdout.write(
          `embedded ${summary.embedded}, skipped ${summary.skipped}, failed ${summary.failed} (model ${config.model}${dimensionNote})\n`
        );
        if (summary.firstFailure !== null) {
          process.stdout.write(`note: some batches failed -- ${summary.firstFailure}; re-run \`mem embed\` to retry them\n`);
        }
      })
    );

  program
    .command("facets")
    .description("Extract, inspect, and list the structured entity/topic terms behind `mem recall --entity`")
    .option("--backfill", "Extract terms for facts that have none yet (the default when no other mode is given)")
    .option("--all", "Re-extract terms for every fact -- the path to take after an extraction-rule change")
    .option("--fact <id>", "Show the terms stored for one fact (full id or short prefix)")
    .option("--list-entities", "List the distinct entities in the store with fact counts, most frequent first")
    .option("--json", "Output machine-readable JSON (unstable, pre-1.0)")
    .action(
      guard(async (options: FacetsCliOptions) => {
        // Each mode answers a different question and they do not compose: `--fact` inspects one fact, `--list-entities` reads the whole index, `--all` writes. Silently letting one win would make the ignored flag look honoured.
        const modes = [options.all === true, options.fact !== undefined, options.listEntities === true, options.backfill === true].filter(Boolean).length;
        if (modes > 1) {
          throw new UsageError("--all, --backfill, --fact, and --list-entities are mutually exclusive");
        }

        if (options.fact !== undefined) {
          const id = options.fact;
          const { fact, terms } = await withDb((db) => {
            const existing = resolveIdArgOrThrow(db, id);
            return { fact: existing.id, terms: listTermsForFact(db, existing.id) };
          });
          const entities = terms.filter((term) => term.kind === "entity").map((term) => term.term);
          const topics = terms.filter((term) => term.kind === "topic").map((term) => term.term);
          writeOutput(options.json, { fact, entities, topics }, () =>
            [
              `fact: ${fact}`,
              // "none" rather than an empty line: a fact whose text names no identifier legitimately has no entities, and a blank value reads as a failed lookup instead of an answer.
              `entities: ${entities.length > 0 ? entities.map((term) => escapeForTerminal(term)).join(", ") : "none"}`,
              `topics: ${topics.length > 0 ? topics.map((term) => escapeForTerminal(term)).join(", ") : "none"}`,
              ...(terms.length === 0 ? ["note: no terms stored yet -- run `mem facets` to backfill"] : []),
            ].join("\n")
          );
          return;
        }

        if (options.listEntities === true) {
          const entities = await withDb((db) => listEntityCounts(db));
          writeOutput(options.json, entities.map(({ term, facts }) => ({ term, facts })), () =>
            entities.length === 0 ? "no entities extracted yet" : entities.map((entity) => `${String(entity.facts).padStart(5, " ")}  ${escapeForTerminal(entity.term)}`).join("\n")
          );
          return;
        }

        const summary = await withDb((db) => {
          const pending = listFactsNeedingTerms(db, { ...(options.all === true ? { all: true } : {}) });
          let entities = 0;
          let topics = 0;
          for (const row of pending) {
            const facets = extractFacets(row.text);
            replaceFactTerms(db, row.id, facets);
            entities += facets.entities.length;
            topics += facets.topics.length;
          }
          return { facts: pending.length, entities, topics };
        });
        // A backfill that found nothing is a success, so the exit code carries no signal and its line is the whole of it -- silence there is indistinguishable from a run that worked.
        writeOutput(options.json, summary, () =>
          summary.facts === 0
            ? "no facts need facet extraction"
            : `extracted facets for ${summary.facts} fact${summary.facts === 1 ? "" : "s"}: ${summary.entities} entities, ${summary.topics} topics`
        );
      })
    );

  registerDoctorCommand(program);
  registerBackupCommands(program);

  program
    .command("init <tool>")
    .description(
      `Wire mem into a coding tool's config (one of ${TOOL_NAMES.join(", ")}) -- automates what docs/integrations/*.md ` +
        "otherwise asks you to hand-copy. Idempotent: re-running upgrades mem's own entries in place, never duplicates them. " +
        "A tool with more than one managed file computes every file's next content before writing any of them, so a " +
        "hand-written entry that conflicts with mem's aborts the whole install before a single file is touched -- never a " +
        "partial write. Add `*.token-goat-mem.bak` to this project's .gitignore: install takes a one-time snapshot of any " +
        "pre-existing file before its first write. Each write is atomic (a temp file renamed into place) and, when a write is due, holds " +
        "`<file>.token-goat-mem.lock` beside the file so two mem processes cannot overwrite each other's update: the lock is removed when the write finishes, " +
        "a lock left by a process that is gone (or one with no pid and older than 5 s) is taken over safely, and a write that cannot get the lock within 10 s fails naming the file. " +
        "Installing both an AGENTS.md tool (codex/copilot-cli/copilot-vscode/opencode) and " +
        "a copilot-instructions.md tool (copilot-visual-studio/copilot-jetbrains) writes mem's block into both files, which " +
        "VS Code and Copilot CLI both read -- harmless, just redundant tokens. " +
        "For claude-code the hooks call `mem hook <event>`, so before writing them init probes the `mem` on PATH (or the installed bundle) with `--help` and refuses " +
        "when it has no `hook` command, naming that binary; a probe that gets no answer within the probe budget is reported as such (it could not probe), not as an old binary, and a binary that cannot run at all is reported with the remedy to reinstall token-goat-mem or fix PATH. " +
        "The probe budget is TOKEN_GOAT_MEM_PROBE_TIMEOUT_MS (integer 100-600000, default 10000); a probe that gets no answer is retried once at 3x that budget before init refuses. " +
        "Re-running `mem init claude-code` also rewrites hooks installed in the older shape, which carried recall flags in the settings file. " +
        "The SessionStart and UserPromptSubmit recall hooks get a 45 s timeout (the Stop and PreCompact hooks keep Claude Code's default), and a timeout already on an installed entry is kept."
    )
    .option("--root <path>", "Project root to write project-level config into (default: current directory)")
    .option("--user", "Write to the tool's user-level config instead of project-level, where the tool has both")
    .option("--dry-run", "Print what would be written without touching disk")
    .option(
      "--force",
      "Write Claude Code hooks even if the mem binary on PATH has no `hook` command or could not be probed in time (skips the pre-flight capability check)"
    )
    .action(
      guard((tool: string, options: InitCliOptions) => {
        const toolName = parseToolName(tool);
        const wiring = getToolWiring(toolName);
        const wiringOpts = toWiringOpts(options);
        // Only claude-code writes hooks a shell invokes unattended later, on whatever `mem` PATH resolves to at that later time -- a config text change here can be byte-perfect and the hooks it wrote can still fail every time, silently, if that binary can't run them. The other tools' wiring (AGENTS.md instructions, tasks.json) is read and invoked directly by an agent or a human, not delegated to a `command -v mem && mem ...` shell guard, so they have no equivalent failure mode this check would catch.
        if (toolName === "claude-code" && options.force !== true) {
          const refusal = describeHookHealthRefusal(preflightHookHealth(claudeHookEventsFor(wiringOpts)));
          if (refusal !== null) {
            process.stdout.write(`${refusal}\n`);
            process.exitCode = EXIT_USER_ERROR;
            return;
          }
        }
        if (options.dryRun === true) {
          process.stdout.write(`${formatWiringPlanForInit(wiring.describe(wiringOpts))}\n`);
          return;
        }
        process.stdout.write(`${formatWiringResult(wiring.install(wiringOpts))}\n`);
      })
    );

  program
    .command("uninstall [tool]")
    .description(
      `Remove mem's wiring from a coding tool's config, written by \`mem init\` (one of ${TOOL_NAMES.join(", ")}, or --all). ` +
        "Only removes mem-authored content; a no-op (not an error) if nothing to remove."
    )
    .option("--all", "Uninstall from every supported tool")
    .option("--root <path>", "Project root the project-level config lives under (default: current directory)")
    .option("--user", "Remove from the tool's user-level config instead of project-level, where the tool has both")
    .option("--dry-run", "Print what would be removed without touching disk")
    .action(
      guard((tool: string | undefined, options: UninstallCliOptions) => {
        if (options.all === true && tool !== undefined) {
          throw new UsageError("cannot combine a tool name with --all");
        }
        if (options.all !== true && tool === undefined) {
          throw new UsageError(`uninstall requires a tool name (${TOOL_NAMES.join(", ")}) or --all`);
        }
        const names: readonly ToolName[] = options.all === true ? TOOL_NAMES : [parseToolName(tool as string)];
        const wiringOpts = toWiringOpts(options);
        const lines: string[] = [];
        let hadFailure = false;
        for (const name of names) {
          const wiring = getToolWiring(name);
          try {
            if (options.dryRun === true) {
              lines.push(`${name}:`, formatWiringPlanForUninstall(wiring.describe(wiringOpts)));
            } else {
              lines.push(`${name}:`, formatWiringResult(wiring.uninstall(wiringOpts)));
            }
          } catch (error) {
            // Only --all catches and continues: a single named tool's uninstall keeps throwing so guard() reports its real exit code (1 user error, 2 internal). With --all, one tool's conflict must not hide that every tool before it already finished uninstalling.
            if (options.all !== true) {
              throw error;
            }
            if (options.user && error instanceof WiringUserUnsupportedError) {
              lines.push(`${name}: skipped (no user-level config for this tool)`);
            } else {
              hadFailure = true;
              lines.push(`${name}: failed -- ${extractErrorMessage(error)}`);
            }
          }
        }
        process.stdout.write(`${lines.join("\n")}\n`);
        if (hadFailure) {
          process.exitCode = EXIT_USER_ERROR;
        }
      })
    );

  return program;
}

/** Commander's exitOverride lets us catch its internal exits (help, version, unknown command) instead of letting it call process.exit() mid-flush. It is not inherited: a Command applies it to itself alone, so setting it only on the root left all 15 subcommands calling `process.exit()` directly on any parse error of their own -- exactly the mid-flush exit `run` exists to prevent, and the same class as the EPIPE truncation fixed in 0.3.0. It also made the `commander.`-prefixed branch in `run` unreachable for every subcommand: a subcommand parse failure surfaced there as a plain Error with no `code`, so it was classified as an internal bug (exit 2) rather than the usage error (exit 1) the contract specifies. Production masked this -- Commander's own `process.exit(1)` happened to produce the right code before our handler ran -- which is why only the in-process path could reveal it. */
function withExitOverride(program: Command): Command {
  program.exitOverride();
  for (const command of program.commands) {
    command.exitOverride();
  }
  return program;
}

/** Runs one argv (after `mem`) through a fresh copy of the whole program, which is how `mem hook <event>` reaches the handler behind its slug; a parse failure throws to the calling action's `guard`. */
async function dispatchHookArgv(argv: string[]): Promise<void> {
  // Measured: building the full CLI program for one hook dispatch costs about 0.16 ms, so dispatching hooks through it is not a latency concern.
  await withExitOverride(buildProgram()).parseAsync(argv, { from: "user" });
}

/** Parses `argv` and dispatches. Sets `process.exitCode`; callers (src/main.ts) should let the process exit naturally so buffered stdout flushes first, rather than calling `process.exit()`. */
export async function run(argv: string[] = process.argv): Promise<void> {
  const program = withExitOverride(buildProgram());
  try {
    await program.parseAsync(argv);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "commander.helpDisplayed" || code === "commander.version" || code === "commander.help") {
      process.exitCode = EXIT_SUCCESS;
      return;
    }
    if (code === "commander.unknownCommand" || code === "commander.missingArgument" || code === "commander.missingMandatoryOptionValue") {
      // Commander already wrote its diagnostic to stderr.
      process.exitCode = EXIT_USER_ERROR;
      return;
    }
    if (typeof code === "string" && code.startsWith("commander.")) {
      // Any other Commander parse failure (invalid option, excess arguments, ...) is still a usage error; Commander already wrote its diagnostic to stderr.
      process.exitCode = EXIT_USER_ERROR;
      return;
    }
    // Non-Commander errors escaping an action can only be bugs (guard() catches everything a handler throws), so classify per the contract rather than assuming user error.
    err(`mem: ${extractErrorMessage(error)}`);
    process.exitCode = exitCodeForError(error);
  }
}
