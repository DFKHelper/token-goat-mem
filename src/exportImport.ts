/** `mem import --from-json <path>` -- the full-fidelity counterpart to `mem import --from-md` (src/import.ts). Where the markdown importer extracts *candidate* facts from prose and always quarantines them as `pending` (S9), this module imports the literal output of `mem export`: a JSON envelope of already-decided facts (any status, any source_type) produced by `listFacts(db, {})`. Round-tripping through export/import must reproduce each fact exactly -- same `id`, same `status`, same `confidence`, same `captured_at` -- so this module does NOT go through `capture.ts`'s `captureSuggested`/`captureExplicit` (both of those force their own status/ confidence/captured_at, which would silently corrupt a re-import). It calls `insertFact` (src/storage.ts) directly instead, relying on `NewFact.id` (src/types.ts) to preserve the original id. Despite bypassing the capture pipeline's status/confidence handling, every import still goes through the same secret-screening gate (`screenForSecrets`, design principle 7) before a fact is written -- a hand-edited or tampered JSON export is still untrusted input at this module's boundary. Reuses `import.ts`'s `ImportResult`/`ImportOutcome`/`ImportCandidate` types rather than defining a parallel shape: the CLI's `formatImportResult` (src/cli.ts) is already generic over `{ filePath, outcomes }`, so both import modes render through the same summary/line formatting. */

import { isAbsolute, resolve } from "node:path";
import type Database from "better-sqlite3";

import { anchorPathWithinRoot } from "./anchors.js";
import { CaptureValidationError, InvalidAnchorError, loadAllowlist, screenFactFields, validateFactFieldsOrThrow } from "./capture.js";
import { insertAuditLog, SUPERSEDED_BY_FACT_PREFIX } from "./db.js";
import { loadExportTrustKey, readExistingExportTrustKey, verifyRowTag, type TrustedRow } from "./exportTrust.js";
import type { EmbeddingMeta } from "./embeddings.js";
import type { ImportCandidate, ImportOutcome, ImportResult } from "./import.js";
import { readFileWithErrorMapping, statFileWithErrorMapping } from "./fileUtils.js";
import { identityMatches, normalizeProjectIdentity } from "./projectIdentity.js";
import { MS_PER_DAY, parseStrictIsoTimestamp } from "./timeUtils.js";
import {
  checkCapturedHost,
  checkCodifiedBy,
  checkHeldBy,
  checkPlainText,
  MAX_CAPTURED_MODEL_LENGTH,
  MAX_CAPTURED_PROJECT_LENGTH,
} from "./storedValues.js";
import { approveFact, countEmbeddedFacts, getEmbeddingMeta, getFactById, ID_PREFIX_PATTERN, insertScreenedFact, setEmbeddingMeta, setFactHeldBy } from "./storage.js";
import { eligibilityOf, holdReasons, insertCandidate, liveStatusFor } from "./eligibility.js";
import { setStatusWithAudit } from "./transitions.js";
import { FACT_KINDS, FACT_SCOPES, FACT_STATUSES } from "./types.js";
import type { Fact, FactKind, FactScope, FactSourceType, FactStatus, NewFact } from "./types.js";

/** The only envelope shape this module reads. Bumping this is a breaking change to the export format -- there is deliberately no migration path for older/newer envelopes today. */
export const JSON_EXPORT_SCHEMA_VERSION = 1;

/** Maximum JSON export file size (50 MB). Files larger than this are rejected as DoS protection. */
export const MAX_IMPORT_FILE_SIZE_BYTES = 50_000_000;

const FACT_SOURCE_TYPES: readonly FactSourceType[] = ["user", "derived"];

/** Thrown for a whole-file problem (malformed JSON, missing/mismatched `schemaVersion`, missing `facts` array) -- distinct from a single bad fact within an otherwise-valid envelope, which is a per-item `skipped_error` outcome instead (see module doc comment). Registered in `cli.ts`'s `exitCodeForError` as a user error (exit 1): a malformed `--from-json` file is bad input, not an internal bug. */
export class JsonImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JsonImportError";
  }
}

// ─────────────────────────────────────────────────────────────────────────── Envelope + per-fact validation ───────────────────────────────────────────────────────────────────────────

interface ParsedEntry {
  readonly candidate: ImportCandidate;
  /** The fully-formed insert-ready fact, or `null` if this entry failed shape validation. */
  readonly newFact: (NewFact & { id: string }) | null;
  /** Set only when `newFact` is `null`. */
  readonly reason: string | null;
  /** The `superseded_by` id this entry's export row named, or `null` when absent or not a non-empty string. Not a `NewFact` field (there is no `superseded_by` fact column) so it travels alongside the parsed fact rather than inside it, to be resolved against the post-import store once every fact in the file has landed (`importFromJson`) -- see that function for why per-row resolution during this parse would drop a winner named later in the same file. */
  readonly supersededByRaw: string | null;
  /** The row as the file states its trust fields, with the tag the file carries, for `verifyRowTag`. Absent when `newFact` is `null`. */
  readonly trust?: { readonly row: TrustedRow; readonly tag: unknown };
  /** Applied by trustedCandidate to every row it lands, verified or not; newFact keeps the file's paths until then. */
  readonly rebind?: { readonly scopeRoot: string | null; readonly captureRoot: string | null };
}

/** The optional text columns an export row may carry beyond the core fields, all `string | null` on the wire and absent on an export written before they existed. */
const OPTIONAL_TEXT_FIELDS = ["held_by", "codified_by", "captured_host", "captured_model", "captured_project"] as const;

/** `text.guess` for a structurally-invalid entry, used only so its `ImportCandidate.text` isn't empty in the reported outcome line -- never used for anything that reaches storage. */
function textGuess(obj: Record<string, unknown> | null, index: number): string {
  if (obj !== null && typeof obj["text"] === "string" && obj["text"].trim().length > 0) {
    return obj["text"];
  }
  return `<invalid fact at index ${index}>`;
}

/** Generous ceiling on an imported fact id: a uuid is 36 characters, so this leaves room for any reasonable external id scheme while refusing an unbounded string as a primary key. */
const MAX_IMPORTED_ID_LENGTH = 128;

/** Validates one `facts[]` entry against the minimum `NewFact`-shaped requirements (text, kind, scope, source_type, id) plus the optional fields' types, and -- when valid -- converts it into an insert-ready `NewFact` (including the JSON `embedding: number[] | null` -> `Float32Array | null` conversion, the exact inverse of `mem export`'s `Array.from(embedding)` in cli.ts). Pure: does not touch the DB or screen for secrets (that is `importFromJson`'s job, since it needs `root` for `.mem/allowlist`). `root` is used here only to bound a non-global fact's `scopeRoot` (`undefined` when the caller has no root -- e.g. `planImportFromJson`'s dry run -- in which case only the absolute-path shape is checked, not containment). */
function validateJsonFact(raw: unknown, index: number, root: string | undefined): ParsedEntry {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    const candidate: ImportCandidate = { text: textGuess(null, index), line: index + 1, sourceRef: `#${index}` };
    return { candidate, newFact: null, reason: `facts[${index}] is not an object`, supersededByRaw: null };
  }
  const obj = raw as Record<string, unknown>;
  const candidateText = textGuess(obj, index);
  const fail = (reason: string): ParsedEntry => ({
    candidate: { text: candidateText, line: index + 1, sourceRef: `#${index}` },
    newFact: null,
    reason,
    supersededByRaw: null,
  });

  if (typeof obj["id"] !== "string" || obj["id"].trim().length === 0) {
    return fail(`facts[${index}] is missing a valid "id"`);
  }
  // `--from-json` preserves each fact's exported id verbatim, so an id that does not look like the uuid-shaped ids mem generates is accepted into the store and then unreachable: every id-taking command resolves a prefix through storage's `ID_PREFIX_PATTERN`, which rejects anything outside `[0-9a-f-]` before it ever queries. The fact would exist, list, and recall, but could never be shown, edited, pinned, or forgotten -- with no diagnostic anywhere explaining why.
  if (!ID_PREFIX_PATTERN.test(obj["id"]) || obj["id"].length > MAX_IMPORTED_ID_LENGTH) {
    return fail(
      `facts[${index}] has a malformed "id" ${JSON.stringify(obj["id"])} ` +
        `(expected hex/dash characters, at most ${MAX_IMPORTED_ID_LENGTH} long -- ids outside this shape cannot be addressed by any mem command)`
    );
  }
  if (typeof obj["text"] !== "string" || obj["text"].length === 0) {
    return fail(`facts[${index}] is missing a valid "text"`);
  }
  if (!FACT_KINDS.includes(obj["kind"] as FactKind)) {
    return fail(`facts[${index}] has invalid "kind" ${JSON.stringify(obj["kind"])}`);
  }
  if (!FACT_SCOPES.includes(obj["scope"] as FactScope)) {
    return fail(`facts[${index}] has invalid "scope" ${JSON.stringify(obj["scope"])}`);
  }
  const scopeForBindingCheck = obj["scope"] as FactScope;
  const hasBoundScopeRoot = typeof obj["scopeRoot"] === "string" && obj["scopeRoot"].trim().length > 0;
  if (scopeForBindingCheck !== "global" && !hasBoundScopeRoot) {
    return fail(
      `facts[${index}] has scope ${JSON.stringify(scopeForBindingCheck)} but no "scopeRoot" binding (expected an absolute path)`
    );
  }
  // Set below only for a project fact whose own `scopeRoot` falls outside `--root` but whose `scopeRepo` identifies the same repository `--root` is a checkout of (an export restored onto another machine, or into a second clone/worktree) -- rebinding to the caller's own `--root` rather than rejecting, since AGENTS.md/CHANGELOG.md promise export/import survives a move to another machine, where the fact's recorded `scopeRoot` path does not exist and there is no `--root` the user could otherwise pass. The oracle concern this whole check exists for (`anchorRootFor` using an imported `scopeRoot` verbatim as an anchor-evaluation root) does not apply to the rebound value -- it IS the caller's own `--root`.
  let rebindScopeRootTo: string | null = null;
  if (scopeForBindingCheck !== "global" && hasBoundScopeRoot) {
    // `anchorRootFor` (src/retrieval.ts) uses a project-scoped fact's `scopeRoot` verbatim as the anchor-evaluation root, so an imported row that smuggles in an arbitrary directory becomes a file-existence/content-substring oracle against any path on disk, not just the caller's `--root`. Reject at import time unless `scopeRepo` identifies the import root, in which case the row is rebound to it (`trustedCandidate` applies that to unverified rows too).
    const scopeRootValue = obj["scopeRoot"] as string;
    if (!isAbsolute(scopeRootValue)) {
      return fail(`facts[${index}] has a "scopeRoot" that is not an absolute path: ${JSON.stringify(scopeRootValue)}`);
    }
    if (root !== undefined && anchorPathWithinRoot(root, scopeRootValue) === null) {
      const scopeRepoValue = typeof obj["scopeRepo"] === "string" ? obj["scopeRepo"] : null;
      if (scopeForBindingCheck === "project" && identityMatches(scopeRepoValue, root)) {
        rebindScopeRootTo = root;
      } else {
        return fail(
          `facts[${index}] has a "scopeRoot" ${JSON.stringify(scopeRootValue)} outside the import root ${JSON.stringify(root)}`
        );
      }
    }
  }
  // Same containment discipline as `scopeRoot` just above, and for the same reason: `anchorRootFor` (src/retrieval.ts) uses a `path`/`global`-scoped fact's `captureRoot` verbatim as the anchor-evaluation root, so an imported row that smuggles in an arbitrary directory becomes a file-existence/content-substring oracle against any path on disk. Unlike `scopeRoot`, there is no forced-null branch for `scope="global"` here -- `captureRoot` is exactly what makes a global fact's anchor evaluable at all (item 4 of the fix this comment describes), so nulling it on import would silently regress every re-imported anchored global fact back to `unverified`. Also unlike `scopeRoot`, there is no `scopeRepo`-identity rebind path for anything but `project` scope (path/global carry no repository identity) -- so a `captureRoot` outside `root` with no identity match is rejected rather than guessed at.
  let rebindCaptureRootTo: string | null = null;
  if (typeof obj["captureRoot"] === "string") {
    const captureRootValue = obj["captureRoot"];
    if (!isAbsolute(captureRootValue)) {
      return fail(`facts[${index}] has a "captureRoot" that is not an absolute path: ${JSON.stringify(captureRootValue)}`);
    }
    if (root !== undefined && anchorPathWithinRoot(root, captureRootValue) === null) {
      const scopeRepoValue = typeof obj["scopeRepo"] === "string" ? obj["scopeRepo"] : null;
      if (scopeForBindingCheck === "project" && identityMatches(scopeRepoValue, root)) {
        rebindCaptureRootTo = root;
      } else {
        return fail(
          `facts[${index}] has a "captureRoot" ${JSON.stringify(captureRootValue)} outside the import root ${JSON.stringify(root)}`
        );
      }
    }
  } else if (obj["captureRoot"] !== undefined && obj["captureRoot"] !== null) {
    return fail(`facts[${index}] has a non-string, non-null "captureRoot"`);
  }
  if (!FACT_SOURCE_TYPES.includes(obj["source_type"] as FactSourceType)) {
    return fail(`facts[${index}] has invalid "source_type" ${JSON.stringify(obj["source_type"])}`);
  }
  if (obj["status"] !== undefined && !FACT_STATUSES.includes(obj["status"] as FactStatus)) {
    return fail(`facts[${index}] has invalid "status" ${JSON.stringify(obj["status"])}`);
  }
  if (
    obj["prior_status"] !== undefined &&
    obj["prior_status"] !== null &&
    !FACT_STATUSES.includes(obj["prior_status"] as FactStatus)
  ) {
    return fail(`facts[${index}] has invalid "prior_status" ${JSON.stringify(obj["prior_status"])}`);
  }
  for (const field of OPTIONAL_TEXT_FIELDS) {
    if (obj[field] !== undefined && obj[field] !== null && typeof obj[field] !== "string") {
      return fail(`facts[${index}] has a non-string, non-null "${field}"`);
    }
  }
  // Stored values are printed back by `mem show` and `mem review`, so each is checked at this boundary: a fact id, a known host name, single-line bounded text, a codified-by reference by the one rule `--codified-by` uses.
  const checkedFields: readonly (readonly [string, (value: string) => { readonly ok: boolean; readonly reason?: string }])[] = [
    ["held_by", checkHeldBy],
    ["captured_host", checkCapturedHost],
    ["captured_project", (value) => checkPlainText(value, MAX_CAPTURED_PROJECT_LENGTH)],
    ["captured_model", (value) => checkPlainText(value, MAX_CAPTURED_MODEL_LENGTH)],
    ["codified_by", checkCodifiedBy],
  ];
  for (const [field, check] of checkedFields) {
    const value = obj[field];
    if (typeof value === "string") {
      const checked = check(value);
      if (!checked.ok) {
        return fail(`facts[${index}] has an invalid "${field}" ${JSON.stringify(value.slice(0, 80))} (expected ${checked.reason ?? "a valid value"})`);
      }
    }
  }
  if (obj["confidence"] !== undefined && typeof obj["confidence"] !== "number") {
    return fail(`facts[${index}] has a non-numeric "confidence"`);
  }
  if (obj["confidence"] !== undefined && !Number.isFinite(obj["confidence"])) {
    return fail(`facts[${index}] has a non-finite "confidence" (NaN or Infinity)`);
  }
  if (obj["confidence"] !== undefined && (obj["confidence"] < 0 || obj["confidence"] > 1)) {
    return fail(`facts[${index}] has out-of-range "confidence" ${obj["confidence"]} (expected 0-1)`);
  }
  if (obj["captured_at"] !== undefined && typeof obj["captured_at"] !== "string") {
    return fail(`facts[${index}] has a non-string "captured_at"`);
  }
  if (obj["captured_at"] !== undefined && typeof obj["captured_at"] === "string") {
    const capturedAtStr = obj["captured_at"];
    if (parseStrictIsoTimestamp(capturedAtStr) === null) {
      return fail(`facts[${index}] has an invalid ISO-8601 "captured_at" ${JSON.stringify(capturedAtStr)}`);
    }
    // Stricter validation: ensure the string round-trips back to the exact canonical ISO-8601 form produced by `new Date().toISOString()` (the only form this codebase ever writes for captured_at — see capture.ts/storage.ts). This catches JavaScript's lenient Date.parse behavior (e.g., "2026/07/14" or "July 14 2026" parse but are not ISO-8601) while still guaranteeing captured_at remains lexicographically comparable for chronological ordering (design principle: contradiction-resolution, GC cutoff).
    const roundTrip = new Date(capturedAtStr).toISOString();
    if (roundTrip !== capturedAtStr) {
      return fail(`facts[${index}] has an invalid ISO-8601 "captured_at" ${JSON.stringify(capturedAtStr)}: expected canonical form ${JSON.stringify(roundTrip)}`);
    }
    // A future captured_at would outrank every real fact as "newest" in contradiction resolution forever; one day of slack absorbs clock skew between machines.
    if (Date.parse(capturedAtStr) > Date.now() + MS_PER_DAY) {
      return fail(`facts[${index}] has "captured_at" in the future ${JSON.stringify(capturedAtStr)}`);
    }
  }
  if (obj["last_surfaced_at"] !== undefined && obj["last_surfaced_at"] !== null && typeof obj["last_surfaced_at"] !== "string") {
    return fail(`facts[${index}] has a non-string "last_surfaced_at"`);
  }
  if (typeof obj["last_surfaced_at"] === "string") {
    const lastSurfacedAtStr = obj["last_surfaced_at"];
    if (parseStrictIsoTimestamp(lastSurfacedAtStr) === null) {
      return fail(`facts[${index}] has an invalid ISO-8601 "last_surfaced_at" ${JSON.stringify(lastSurfacedAtStr)}`);
    }
    // Same canonical-form check as `captured_at` above, for the same reason: `last_surfaced_at` is compared lexicographically (storage.ts's `markFactsSurfaced` MAXes it against itself), so a non-canonical but Date.parse-able string would silently corrupt that comparison.
    const roundTrip = new Date(lastSurfacedAtStr).toISOString();
    if (roundTrip !== lastSurfacedAtStr) {
      return fail(
        `facts[${index}] has an invalid ISO-8601 "last_surfaced_at" ${JSON.stringify(lastSurfacedAtStr)}: expected canonical form ${JSON.stringify(roundTrip)}`
      );
    }
  }

  let embedding: Float32Array | null = null;
  const rawEmbedding = obj["embedding"];
  if (rawEmbedding !== undefined && rawEmbedding !== null) {
    if (!Array.isArray(rawEmbedding) || !rawEmbedding.every((value) => typeof value === "number")) {
      return fail(`facts[${index}] has an invalid "embedding" (expected number[] or null)`);
    }
    embedding = Float32Array.from(rawEmbedding);
  }

  // Plain conditional assignment (not spreading possibly-`undefined` values into the literal), same discipline as capture.ts's applyOptionalFields: tsconfig's exactOptionalPropertyTypes rejects writing `undefined` into NewFact's optional fields.
  const newFact: NewFact & { id: string } = {
    id: obj["id"],
    text: obj["text"],
    kind: obj["kind"] as FactKind,
    scope: obj["scope"] as FactScope,
    source_type: obj["source_type"] as FactSourceType,
    embedding,
  };
  if (typeof obj["subject"] === "string") {
    newFact.subject = obj["subject"];
  } else if (obj["subject"] === null) {
    newFact.subject = null;
  }
  if (typeof obj["value"] === "string") {
    newFact.value = obj["value"];
  } else if (obj["value"] === null) {
    newFact.value = null;
  }
  if (newFact.scope === "global") {
    // Global ignores scopeRoot everywhere it is read (isBoundToRoot, isInScope both short-circuit on scope before ever looking at it) -- normalize rather than fail so a stray binding on a global fact round-trips cleanly instead of becoming a per-item error.
    newFact.scopeRoot = null;
  } else if (typeof obj["scopeRoot"] === "string") {
    newFact.scopeRoot = resolve(obj["scopeRoot"]);
  } else if (obj["scopeRoot"] === null) {
    newFact.scopeRoot = null;
  }
  // No global-forced-null branch here, unlike `scopeRoot` above -- see the validation comment for why. Otherwise the same three cases: rebound (project, identity match, outside root), preserved verbatim (already inside root, or `root` undefined so no containment check ran), or absent entirely (an export written before this column existed).
  if (typeof obj["captureRoot"] === "string") {
    newFact.captureRoot = obj["captureRoot"];
  } else if (obj["captureRoot"] === null) {
    newFact.captureRoot = null;
  }
  // Preserved verbatim rather than recomputed from the importing machine's checkout: the identity describes the project the fact was captured in, and re-deriving it here would silently rebind an imported fact to whatever repository the importer happens to be standing in. Absent on any export written before identities existed, which correctly leaves the fact path-bound.
  if (newFact.scope !== "project") {
    newFact.scopeRepo = null;
  } else if (typeof obj["scopeRepo"] === "string") {
    // An exported scopeRepo is already an identity and must round-trip unchanged; a hand-written raw remote is normalized the way capture would compute it, so it can match the live identity and never stores a token.
    newFact.scopeRepo = normalizeProjectIdentity(obj["scopeRepo"]);
  } else if (obj["scopeRepo"] === null) {
    newFact.scopeRepo = null;
  }
  if (typeof obj["source_ref"] === "string") {
    newFact.source_ref = obj["source_ref"];
  } else if (obj["source_ref"] === null) {
    newFact.source_ref = null;
  }
  // Absent on any export written before the column existed, which leaves the fact with no recorded reason -- the same as a capture that never passed --why.
  if (typeof obj["why"] === "string") {
    newFact.why = obj["why"];
  } else if (obj["why"] === null) {
    newFact.why = null;
  }
  if (typeof obj["captured_at"] === "string") {
    newFact.captured_at = obj["captured_at"];
  }
  if (typeof obj["anchor"] === "string") {
    newFact.anchor = obj["anchor"];
  } else if (obj["anchor"] === null) {
    newFact.anchor = null;
  }
  if (typeof obj["status"] === "string") {
    newFact.status = obj["status"] as FactStatus;
  }
  if (typeof obj["confidence"] === "number") {
    newFact.confidence = obj["confidence"];
  }
  if (typeof obj["last_surfaced_at"] === "string") {
    newFact.last_surfaced_at = obj["last_surfaced_at"];
  } else if (obj["last_surfaced_at"] === null) {
    newFact.last_surfaced_at = null;
  }
  if (typeof obj["prior_status"] === "string") {
    newFact.prior_status = obj["prior_status"] as FactStatus;
  } else if (obj["prior_status"] === null) {
    newFact.prior_status = null;
  }
  // `held_by` is kept here as the export named it and verified against the target store after the whole file is inserted (`importFromJson`): the newer fact may sit later in the same file.
  for (const field of OPTIONAL_TEXT_FIELDS) {
    const value = obj[field];
    if (typeof value === "string") {
      newFact[field] = field === "codified_by" ? (checkCodifiedBy(value) as { value: string | null }).value : value;
    } else if (value === null) {
      newFact[field] = null;
    }
  }

  // Apply the same structural guards every other write path enforces (capture.ts's `validateFactFieldsOrThrow` -- text/subject length limits, subject/value pairing). This is reused, not redefined, so the limits/rules can never drift out of sync with captureExplicit/captureSuggested/mem edit. Deliberately does NOT touch status/confidence: this module's full-fidelity round-trip contract (see header comment) is unaffected -- only structural shape is gated here, not trust level. Deliberately does NOT call `validateFactEditOrThrow` (which additionally enforces `validateAnchorSyntax`'s CLI-facing arity check): that check exists only because `mem remember`/ `mem edit` parse the anchor out of a flat CLI string with a fixed delimiter scheme, where a multi-word `file-contains`/`file-not-contains` substring would be ambiguous to parse. A JSON `anchor` field is already a structured, unambiguous string -- there's no parsing step for a multi-word substring to be ambiguous in -- so the arity check does not apply here, and skipping it restores json-import's original documented exemption (a previously-exported fact with a multi-word substring anchor must round-trip back in). `anchors.ts`'s `evaluateAnchor` never throws on a malformed or unrecognized anchor regardless of arity -- it safely returns `"unverified"` -- so this exemption carries no crash risk at evaluation time.
  try {
    // Plain conditional assignment (not spreading possibly-`undefined` values into the literal), same discipline as this file's own newFact construction above: tsconfig's exactOptionalPropertyTypes rejects writing `undefined` into an optional `string | null` field.
    const fieldsPatch: { text?: string; subject?: string | null; value?: string | null; why?: string | null } = {
      text: newFact.text,
    };
    if (newFact.why !== undefined) {
      fieldsPatch.why = newFact.why;
    }
    if (newFact.subject !== undefined) {
      fieldsPatch.subject = newFact.subject;
    }
    if (newFact.value !== undefined) {
      fieldsPatch.value = newFact.value;
    }
    validateFactFieldsOrThrow(fieldsPatch);
  } catch (error) {
    if (error instanceof CaptureValidationError || error instanceof InvalidAnchorError) {
      return fail(`facts[${index}] failed structural validation: ${error.message}`);
    }
    throw error;
  }

  // Optional, and not checked by any exhaustive-keys guard against JSON_EXPORT_SCHEMA_VERSION: an export written before this field existed simply omits it, and one written by a newer mem with fields of its own still parses. A wrong type or an explicit `null` (the exporting store already knew of no winner) both collapse to the same "nothing to resolve" case as absent.
  const supersededByRaw =
    typeof obj["superseded_by"] === "string" && obj["superseded_by"].trim().length > 0 ? obj["superseded_by"] : null;

  const candidate: ImportCandidate = { text: candidateText, line: index + 1, sourceRef: `${newFact.id}` };
  const asText = (value: unknown): string | null => (typeof value === "string" ? value : null);
  const trustRow: TrustedRow = {
    id: newFact.id,
    text: newFact.text,
    kind: newFact.kind,
    scope: newFact.scope,
    subject: asText(obj["subject"]),
    value: asText(obj["value"]),
    source_type: newFact.source_type,
    status: asText(obj["status"]) ?? "",
    prior_status: asText(obj["prior_status"]),
    held_by: asText(obj["held_by"]),
    codified_by: asText(obj["codified_by"]),
    approved_by: asText(obj["approved_by"]),
    why: asText(obj["why"]),
    anchor: asText(obj["anchor"]),
    source_ref: asText(obj["source_ref"]),
    scope_root: asText(obj["scopeRoot"]),
    scope_repo: asText(obj["scopeRepo"]),
    capture_root: asText(obj["captureRoot"]),
    captured_at: asText(obj["captured_at"]),
    confidence: typeof obj["confidence"] === "number" ? obj["confidence"] : null,
  };
  return {
    candidate,
    newFact,
    reason: null,
    supersededByRaw,
    trust: { row: trustRow, tag: obj["trust_tag"] },
    rebind: { scopeRoot: rebindScopeRootTo, captureRoot: rebindCaptureRootTo },
  };
}

/** Validates the envelope-level `embeddingMeta` field written by `mem export` (the model/dimension `facts[].embedding` vectors were produced by, or `null` when the exporting store never recorded one). Distinguishes three states, matching `EmbeddingMeta | null`'s own null-is-meaningful shape plus "the field does not exist at all": - absent (`undefined`): an envelope written before this field existed. The vectors it carries, if any, have unknown provenance -- never treated as if they came from the model importing them. - `null`: the exporting store had no recorded model (nothing was ever embedded there, or that store was itself already in the unlabelled state) -- also unknown provenance. - `{ model, dimension }`: known provenance, importable as-is into a store recorded under the same model/dimension, or adoptable by a store that has never recorded one of its own. A malformed value is rejected outright, same discipline as every per-fact field in `validateJsonFact`: never coerced into a shape that would make an unknown-provenance vector look labelled. */
function validateEmbeddingMetaField(envelope: Record<string, unknown>, filePath: string): EmbeddingMeta | null | undefined {
  const raw = envelope["embeddingMeta"];
  if (raw === undefined) {
    return undefined;
  }
  if (raw === null) {
    return null;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new JsonImportError(`${filePath} has an invalid "embeddingMeta" (expected { model: string, dimension: number } or null)`);
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj["model"] !== "string" ||
    obj["model"].length === 0 ||
    typeof obj["dimension"] !== "number" ||
    !Number.isInteger(obj["dimension"]) ||
    obj["dimension"] <= 0
  ) {
    throw new JsonImportError(`${filePath} has an invalid "embeddingMeta" (expected { model: string, dimension: number } or null)`);
  }
  return { model: obj["model"], dimension: obj["dimension"] };
}

/** Reads and validates `path` into per-entry results (`ParsedEntry`), without touching the DB. Shared by `planImportFromJson` and `importFromJson` so envelope/shape validation only lives in one place. Throws `JsonImportError` for a whole-file problem (bad JSON, wrong `schemaVersion`, missing `facts` array); an individual bad fact is instead reflected per-entry (`newFact: null`). */
function parseJsonFacts(
  path: string,
  root: string | undefined
): { readonly filePath: string; readonly entries: readonly ParsedEntry[]; readonly embeddingMeta: EmbeddingMeta | null | undefined } {
  const filePath = resolve(path);

  // Wrap file operations to reclassify filesystem errors (ENOENT, EACCES, etc.) as user errors rather than internal errors: a missing or unreadable file is a user error (bad input path), not a bug.
  const stat = statFileWithErrorMapping(filePath, JsonImportError);

  if (stat.size > MAX_IMPORT_FILE_SIZE_BYTES) {
    throw new JsonImportError(
      `${filePath} is too large (${stat.size} bytes, max ${MAX_IMPORT_FILE_SIZE_BYTES} bytes)`
    );
  }

  const raw = readFileWithErrorMapping(filePath, JsonImportError);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new JsonImportError(`invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new JsonImportError(`${filePath} does not contain a mem export envelope object`);
  }
  const envelope = parsed as Record<string, unknown>;
  if (envelope["schemaVersion"] !== JSON_EXPORT_SCHEMA_VERSION) {
    throw new JsonImportError(
      `${filePath} has unsupported schemaVersion ${JSON.stringify(envelope["schemaVersion"])} (expected ${JSON_EXPORT_SCHEMA_VERSION})`
    );
  }
  if (!Array.isArray(envelope["facts"])) {
    throw new JsonImportError(`${filePath} is missing a "facts" array`);
  }

  const entries = (envelope["facts"] as readonly unknown[]).map((rawFact, index) => validateJsonFact(rawFact, index, root));
  const embeddingMeta = validateEmbeddingMetaField(envelope, filePath);
  return { filePath, entries, embeddingMeta };
}

// ─────────────────────────────────────────────────────────────────────────── Import orchestration ───────────────────────────────────────────────────────────────────────────

/** Reads and validates `options.path` into import candidates and their outcomes *without opening a database* -- the entire body of a `--dry-run` import, same rationale as `planImportFromMarkdown` (src/import.ts): opening mem's SQLite store does `mkdirSync` + creates the db file/WAL sidecars/schema on disk, which would contradict `--dry-run`'s "nothing written" contract. Unlike `planImportFromMarkdown`, a structurally invalid fact is already reported as `skipped_error` here (not deferred to the real import), since shape validation needs no DB access either. */
export function planImportFromJson(options: { readonly path: string; readonly root?: string | undefined; readonly trust?: ImportTrust | undefined; readonly home?: string | undefined }): ImportResult {
  const root = resolve(options.root ?? process.cwd());
  // Same `root` the real import parses under, so the "scopeRoot outside the import root" rejection runs here too: a dry run that reports `would-import` for a fact the real run refuses is a promise the command cannot keep.
  const { filePath, entries } = parseJsonFacts(options.path, root);
  const allowlist = loadAllowlist(root);
  const trustKey = readExistingExportTrustKey(options.home);
  const candidates = entries.map((entry) => entry.candidate);
  const seenIds = new Set<string>();
  const outcomes: ImportOutcome[] = entries.map((entry) => {
    if (entry.newFact === null) {
      return { status: "skipped_error", candidate: entry.candidate, reason: entry.reason ?? "invalid fact" };
    }
    if (seenIds.has(entry.newFact.id)) {
      return {
        status: "skipped_error",
        candidate: entry.candidate,
        reason: `duplicate id within import file: ${entry.newFact.id}`,
      };
    }
    seenIds.add(entry.newFact.id);
    // Secret screening is pure (fact text plus the on-disk allowlist, no database), so the dry run can reproduce the real import's refusal reason verbatim. A duplicate id within the file is caught above exactly as the real import catches it; a duplicate against the store is the one check it cannot reproduce -- that needs the store -- and `formatImportResult` says so rather than letting a clean-looking plan imply there is nothing left to find.
    const matches = screenFactFields({ ...entry.newFact, sourceRef: entry.newFact.source_ref }, allowlist);
    if (matches.length > 0) {
      return {
        status: "skipped_error",
        candidate: entry.candidate,
        reason: `refusing to import fact: possible secret detected -- ${matches.map((match) => `${match.field}: ${match.patternName}`).join("; ")}`,
      };
    }
    // The same tag check, distrust and screen the real import runs, so the report names what it would drop or hold. The key is read from the home without opening or creating a store; no key means no row verifies.
    const trusted = trustedCandidate({
      newFact: entry.newFact,
      trust: entry.trust,
      trustKey,
      trustOption: options.trust,
      rebind: entry.rebind,
    });
    const candidate = insertCandidate(trusted.landing, trusted.approval);
    const requested = trusted.landing.status ?? "active";
    const landed = liveStatusFor(candidate, requested);
    const eligibility = eligibilityOf(candidate);
    return {
      status: "dry_run",
      candidate: entry.candidate,
      forecast: {
        dropped: trusted.distrusted?.dropped ?? [],
        heldReason: landed !== requested && !eligibility.live ? holdReasons(eligibility.holds) : null,
        untagged: trusted.distrusted !== null,
      },
    };
  });
  return { filePath, candidates, outcomes };
}

/** Tag-mismatch policy: "verified-only" distrusts the row, "trust-file" keeps the file's provenance. */
export type ImportTrust = "verified-only" | "trust-file";

export interface ImportFromJsonOptions {
  /** Path to the JSON export file to import. Resolved to an absolute path before reading. */
  readonly path: string;
  /** Project root used to resolve `.mem/allowlist` for secret screening, and to bound every non-global fact's `scopeRoot`: an entry whose `scopeRoot` does not resolve inside `root` is rejected as `skipped_error` rather than imported verbatim (an unbounded `scopeRoot` would let a later `mem recall`/`mem review` evaluate that fact's anchor predicate against an attacker-chosen directory outside `root`). Defaults to the current working directory. */
  readonly root?: string;
  /** When true, behaves exactly like `planImportFromJson` (no DB access, nothing written). */
  readonly dryRun?: boolean;
  /** "trust-file": the user vouches for the whole file: keep each row's `source_type`, `status`, `prior_status`, `held_by` and `codified_by` as it states them, tag or no tag. For a legacy or foreign export, which carries no trust tag. A derived row still passes the injection screen. Absent or "verified-only": only a row whose tag verifies under this install keeps them. */
  readonly trust?: ImportTrust | undefined;
}

/** What a restore changed on a row it did not trust: the trust fields the file named that were not kept. */
export interface UntrustedRow {
  readonly dropped: readonly string[];
  readonly requestedStatus: FactStatus | null;
}

/** `fact` treated as derived: `source_type` becomes derived, a pin or a contested status becomes active (both are decisions a person makes), and `prior_status` and `codified_by` are cleared; `held_by` is kept, since the hold belongs to the newer fact. Returns the fact and the names of the fields it changed, for the report. */
function distrustFact(fact: NewFact & { id: string }): { readonly fact: NewFact & { id: string }; readonly dropped: readonly string[] } {
  const dropped: string[] = [];
  const next: NewFact & { id: string } = { ...fact };
  if (next.source_type !== "derived") {
    dropped.push(`source_type ${next.source_type}`);
    next.source_type = "derived";
  }
  if (next.status === "pinned" || next.status === "contested") {
    dropped.push(`status ${next.status}`);
    next.status = "active";
  }
  if (next.prior_status !== undefined && next.prior_status !== null) {
    dropped.push(`prior_status ${next.prior_status}`);
    next.prior_status = null;
  }
  if (typeof next.codified_by === "string") {
    dropped.push("codified_by");
    next.codified_by = null;
  }
  return { fact: next, dropped };
}

/** Trust-file: verified review or import tags earn "import"; otherwise verified review tags earn "review". */
function approvalEarnedOnImport(options: { readonly taggedApproval: string | null; readonly trustOption: ImportTrust | undefined }): "review" | "import" | null {
  const { taggedApproval, trustOption } = options;
  if (trustOption === "trust-file") {
    return taggedApproval === "review" || taggedApproval === "import" ? "import" : null;
  }
  return taggedApproval === "review" ? "review" : null;
}

/** The row an import lands and the approval its tag earns, shared by the dry run and the real import so the report and the write cannot disagree. The row is distrusted unless its tag verifies or `trust` is set; `trust` alone keeps the fields and earns no approval. */
function trustedCandidate(options: {
  readonly newFact: NewFact & { id: string };
  readonly trust: ParsedEntry["trust"];
  readonly trustKey: Parameters<typeof verifyRowTag>[0];
  readonly trustOption: ImportTrust | undefined;
  readonly rebind: ParsedEntry["rebind"];
}): { readonly landing: NewFact & { id: string }; readonly distrusted: ReturnType<typeof distrustFact> | null; readonly approval: "review" | "import" | null } {
  const { newFact, trust, trustKey, trustOption, rebind } = options;
  const verified = trust !== undefined && verifyRowTag(trustKey, trust.row, trust.tag);
  const trusted = verified || trustOption === "trust-file";
  // Rebind every landing row, verified or not: validateJsonFact confines each file path to the import root or marks an identity-matched one for rebinding.
  const rebound: NewFact & { id: string } =
    rebind !== undefined
      ? {
          ...newFact,
          ...(rebind.scopeRoot === null ? {} : { scopeRoot: rebind.scopeRoot }),
          ...(rebind.captureRoot === null ? {} : { captureRoot: rebind.captureRoot }),
        }
      : newFact;
  const distrusted = trusted ? null : distrustFact(rebound);
  return {
    landing: distrusted === null ? rebound : distrusted.fact,
    distrusted,
    approval: approvalEarnedOnImport({ taggedApproval: trust !== undefined && verified && newFact.source_type === "derived" ? trust.row.approved_by : null, trustOption }),
  };
}

/** Records the approval a verified tag earned on a row just inserted, then lands its requested status through the gate: the insert held it pending, and approval is what lifts that hold (src/eligibility.ts). Returns the row as stored. */
function approveImported(
  db: Database.Database,
  options: { readonly inserted: Fact; readonly requested: FactStatus; readonly approval: "review" | "import" | null; readonly signedPriorStatus: FactStatus | null }
): Fact {
  const { inserted, requested, approval, signedPriorStatus } = options;
  if (approval === null) {
    return inserted;
  }
  const approved = approveFact(db, inserted.id, approval);
  if (approved === undefined) {
    throw new Error(`exportImport: approveFact failed to read back fact ${inserted.id}`);
  }
  if (approved.status !== requested && liveStatusFor(approved, requested) === requested) {
    // Passes the signed prior_status: unset, the transition would record the held pending row instead.
    setStatusWithAudit(db, approved.id, requested, "json_import_approved", "approved by a verified export trust tag", {
      priorStatus: signedPriorStatus,
    });
  }
  return getFactById(db, approved.id) ?? approved;
}

/** A pre-decided skip outcome (duplicate or secret) whose audit row is deferred into the import transaction so it can never outlive a rollback of that same transaction. */
interface PlannedSkip {
  readonly index: number;
  readonly event: string;
  readonly factId: string | null;
  readonly detail: string;
  readonly outcome: ImportOutcome;
}

/** Imports every valid, non-duplicate fact from `options.path` via `insertFact` directly (not `capture.ts`), preserving each fact's original `id`/`status`/`confidence`/`captured_at`/ `source_type` exactly as exported. A fact whose `id` already exists in the target store is `skipped_duplicate` -- this is what makes re-running an import against the same store idempotent. A fact that fails shape validation or secret screening is `skipped_error`, not fatal to the rest of the import. Every DB write for this import -- both the skip-audit rows for duplicates/secrets and each successful `insertFact` paired with its own `json_import` audit row -- runs inside a single `db.transaction()`. This guarantees an unexpected exception anywhere in the batch rolls back every write together: a crash mid-import can never leave a fact without its audit row, nor an audit row (skip or import) that outlives a rollback of the work it describes. Per-fact validation/secret/duplicate detection happens beforehand (pure reads and checks, no writes), so it does not itself trigger or need that rollback -- only the writes it decides on are deferred into the transaction. */
export function importFromJson(db: Database.Database, options: ImportFromJsonOptions): ImportResult {
  if (options.dryRun === true) {
    return planImportFromJson(options);
  }
  const root = resolve(options.root ?? process.cwd());
  const { filePath, entries, embeddingMeta: envelopeEmbeddingMeta } = parseJsonFacts(options.path, root);

  const allowlist = loadAllowlist(root);

  // Vectors are only ever carried into the target store when their provenance is known AND comparable to whatever is already there -- P3 (mem may decline, never assert the opposite of what it knows). An envelope with no `embeddingMeta` (written before this field existed) or an explicit `null` (the exporting store never recorded one) both count as unknown provenance, same as a target store that already holds vectors nobody recorded a model for (`targetHasUnlabelledVectors`): none of these may be treated as compatible with anything.
  const targetEmbeddingMeta = getEmbeddingMeta(db) ?? null;
  const targetHasUnlabelledVectors = targetEmbeddingMeta === null && countEmbeddedFacts(db) > 0;
  const importCompatibleWithTarget =
    envelopeEmbeddingMeta !== undefined &&
    envelopeEmbeddingMeta !== null &&
    targetEmbeddingMeta !== null &&
    targetEmbeddingMeta.model === envelopeEmbeddingMeta.model &&
    targetEmbeddingMeta.dimension === envelopeEmbeddingMeta.dimension;
  // A target with no recorded model at all -- and none of its own unlabelled vectors to protect -- adopts the envelope's model rather than discarding vectors that would otherwise be perfectly usable, e.g. restoring an export onto a fresh machine.
  const adoptableEmbeddingMeta: EmbeddingMeta | null =
    envelopeEmbeddingMeta !== undefined && envelopeEmbeddingMeta !== null && targetEmbeddingMeta === null && !targetHasUnlabelledVectors
      ? envelopeEmbeddingMeta
      : null;
  const stripImportedEmbeddings = !importCompatibleWithTarget && adoptableEmbeddingMeta === null;

  // Read-only: a restore never creates the key. No key means no row can verify, which is the right answer for a store that has never exported.
  const trustKey = loadExportTrustKey(db, false);
  const candidates = entries.map((entry) => entry.candidate);
  const outcomes: (ImportOutcome | undefined)[] = Array.from({ length: entries.length }, () => undefined);
  const toInsert: {
    readonly index: number;
    readonly newFact: NewFact & { id: string };
    readonly supersededByRaw: string | null;
    readonly untrusted?: UntrustedRow;
    readonly approval: "review" | "import" | null;
  }[] = [];
  const skips: PlannedSkip[] = [];
  const seenIds = new Set<string>();

  entries.forEach((entry, index) => {
    if (entry.newFact === null) {
      outcomes[index] = { status: "skipped_error", candidate: entry.candidate, reason: entry.reason ?? "invalid fact" };
      return;
    }
    if (seenIds.has(entry.newFact.id)) {
      outcomes[index] = {
        status: "skipped_error",
        candidate: entry.candidate,
        reason: `duplicate id within import file: ${entry.newFact.id}`,
      };
      return;
    }
    seenIds.add(entry.newFact.id);
    const existing = getFactById(db, entry.newFact.id);
    if (existing !== undefined) {
      skips.push({
        index,
        event: "json_import_skipped_duplicate",
        factId: entry.newFact.id,
        detail: `skipped: fact ${entry.newFact.id} already exists`,
        outcome: { status: "skipped_duplicate", candidate: entry.candidate },
      });
      return;
    }
    const matches = screenFactFields({ ...entry.newFact, sourceRef: entry.newFact.source_ref }, allowlist);
    if (matches.length > 0) {
      skips.push({
        index,
        event: "json_import_skipped_secret",
        factId: null,
        detail: `blocked: ${matches.map((match) => `${match.field}/${match.patternName}`).join(", ")}`,
        outcome: {
          status: "skipped_error",
          candidate: entry.candidate,
          reason: `refusing to import fact: possible secret detected -- ${matches.map((match) => `${match.field}: ${match.patternName}`).join("; ")}`,
        },
      });
      return;
    }
    const requestedStatus = entry.newFact.status ?? null;
    const trusted = trustedCandidate({
      newFact: entry.newFact,
      trust: entry.trust,
      trustKey,
      trustOption: options.trust,
      rebind: entry.rebind,
    });
    const landing = trusted.landing;
    toInsert.push({
      index,
      newFact: stripImportedEmbeddings && landing.embedding !== null ? { ...landing, embedding: null } : landing,
      supersededByRaw: entry.supersededByRaw,
      ...(trusted.distrusted !== null ? { untrusted: { dropped: trusted.distrusted.dropped, requestedStatus } } : {}),
      approval: trusted.approval,
    });
  });

  const insertedFacts = new Map<number, Fact>();
  // Imported holds whose newer fact is not in the target store, keyed by row index: the hold is dropped and the outcome reports it.
  const droppedHolds = new Map<number, string>();
  // Ids that were absent during classification above but present by the time the write lock was taken -- i.e. a concurrent import inserted them in between. See the re-check inside the transaction for why they are recorded rather than allowed to fail.
  const lateDuplicates = new Set<number>();
  const tx = db.transaction((): void => {
    for (const skip of skips) {
      insertAuditLog(db, { event: skip.event, factId: skip.factId, detail: skip.detail });
    }
    let insertedAnyEmbedding = false;
    for (const { index, newFact, untrusted, approval } of toInsert) {
      // The dedupe check in the classification pass ran before this transaction took the write lock, so a concurrent import can have inserted the same id in between. Re-checking under the lock keeps that case a per-row skip: without it the insert hits the `facts.id` primary key and rolls back this entire batch, so an import that overlaps another by one fact loses every fact it was going to add rather than the one that was already there.
      if (getFactById(db, newFact.id) !== undefined) {
        lateDuplicates.add(index);
        insertAuditLog(db, {
          event: "json_import_skipped_duplicate",
          factId: newFact.id,
          detail: `skipped: fact ${newFact.id} already exists`,
        });
        continue;
      }
      const fact = approveImported(db, { inserted: insertScreenedFact(db, newFact), requested: newFact.status ?? "active", approval, signedPriorStatus: newFact.prior_status ?? null });
      if (fact.embedding !== null) {
        insertedAnyEmbedding = true;
      }
      insertedFacts.set(index, fact);
      insertAuditLog(db, {
        event: "json_import",
        factId: fact.id,
        detail:
          `imported ${fact.status} ${fact.kind} fact from JSON export (id preserved)` +
          (untrusted !== undefined ? `; no verified trust tag, treated as derived${untrusted.dropped.length > 0 ? ` (not kept: ${untrusted.dropped.join(", ")})` : ""}` : ""),
      });
    }

    // Second pass, run only after every fact in this file has been inserted above -- not per-row during that loop -- because a file can name a winner id that appears later in its own list, and per-row resolution would silently drop that edge. `getFactById` here reads the post-import store, so a forward reference within this same file already resolves, and so does a winner that already existed in the target store before this import ran. A winner id absent from both the file and the store is left alone: no audit row, no throw -- the store's own `superseded_by: unknown` caveat (`findSupersedingFactId`, `formatSupersessionLine` in cli.ts) then stands, honestly, instead of asserting an edge nothing ever recorded.
    for (const { index, newFact, supersededByRaw } of toInsert) {
      // `lateDuplicates` means this row lost its concurrent-insert race (see the re-check above) and was never actually written this run -- nothing here for this loop to attach an edge to.
      if (newFact.status !== "superseded" || supersededByRaw === null || lateDuplicates.has(index)) {
        continue;
      }
      if (getFactById(db, supersededByRaw) === undefined) {
        continue;
      }
      insertAuditLog(db, {
        event: "json_import_supersession",
        factId: newFact.id,
        detail: `${SUPERSEDED_BY_FACT_PREFIX}${supersededByRaw}: supersession edge restored from JSON export.`,
      });
    }

    // A hold only means something while the fact that narrows the held one exists here, so a `held_by` naming an id this store does not have is cleared and reported rather than imported as a hold nothing can ever explain or lift.
    for (const { index, newFact } of toInsert) {
      const claimed = newFact.held_by;
      if (typeof claimed !== "string" || lateDuplicates.has(index) || getFactById(db, claimed) !== undefined) {
        continue;
      }
      setFactHeldBy(db, newFact.id, null);
      droppedHolds.set(index, claimed);
      insertAuditLog(db, {
        event: "json_import_hold_dropped",
        factId: newFact.id,
        detail: `dropped held_by ${claimed}: that fact is not in this store`,
      });
      const refreshed = getFactById(db, newFact.id);
      if (refreshed !== undefined) {
        insertedFacts.set(index, refreshed);
      }
    }

    // Adopting the envelope's model only when a fact carrying one of its vectors actually landed: recording a model for a store that ended up with zero vectors from this import would claim provenance for nothing.
    if (adoptableEmbeddingMeta !== null && insertedAnyEmbedding) {
      setEmbeddingMeta(db, adoptableEmbeddingMeta);
    }
  });
  // BEGIN IMMEDIATE: `insertFact` reads the epoch before writing and degrades to a savepoint inside this outer transaction, so the outer variant decides concurrency safety. See storage.insertFact.
  tx.immediate();

  for (const skip of skips) {
    outcomes[skip.index] = skip.outcome;
  }
  for (const { index } of toInsert) {
    if (lateDuplicates.has(index)) {
      outcomes[index] = { status: "skipped_duplicate", candidate: candidates[index] as ImportCandidate };
      continue;
    }
    const fact = insertedFacts.get(index);
    if (fact === undefined) {
      throw new Error(`exportImport: importFromJson failed to read back an inserted fact at index ${index}`);
    }
    const droppedHeldBy = droppedHolds.get(index);
    const untrusted = toInsert.find((planned) => planned.index === index)?.untrusted;
    outcomes[index] = {
      status: "imported",
      candidate: candidates[index] as ImportCandidate,
      fact,
      ...(droppedHeldBy !== undefined ? { droppedHeldBy } : {}),
      ...(untrusted !== undefined ? { untrusted } : {}),
    };
  }

  return { filePath, candidates, outcomes: outcomes as ImportOutcome[] };
}
