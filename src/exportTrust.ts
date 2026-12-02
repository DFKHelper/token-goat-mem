/** Trust tags for `mem export` rows: what lets `mem import --from-json` keep a row's trust fields without taking a file's word for them. The mechanism is an HMAC-SHA256 under a per-install secret (`export-trust.key` in the mem home, 32 random bytes as hex, created owner-only on first use and never written to any export). Each exported row carries `trust_tag`, the MAC of its id, text, kind, scope, subject, value, trust fields and hold fields (`source_type`, `status`, `prior_status`, `held_by`, `codified_by`, `approved_by`, `why`, `anchor`, `source_ref`, `scope_root`, `scope_repo`, `capture_root`, `captured_at`, `confidence`). A restore honours a row's trust fields only when the tag verifies under this install's key; a crafted, edited, foreign or legacy row does not verify and is treated as derived (src/exportImport.ts). Limit: the key's owner-only mode is enforced on POSIX; on Windows the file relies on the profile directory's ACL, as the database does. revisit-when: a key rotation or a shared-key export between installs is wanted. */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type Database from "better-sqlite3";

import { resolveMemHome } from "./db.js";
import { liveStatusFor } from "./eligibility.js";
import { MEM_DB_MODE, MEM_HOME_MODE, restrictPermissions } from "./fileUtils.js";
import type { Fact } from "./types.js";

/** The key file's name inside the mem home. */
export const EXPORT_TRUST_KEY_FILE = "export-trust.key";

/** Domain separator and format version, first element of every MAC input. */
const TAG_DOMAIN = "mem-export-trust/2";

/** The fields a tag covers, as they appear on an exported row. `approved_by` is the row's approval: `"review"` when a person promoted it in `mem review`, `"import"` when a verified tag approved it on import, else null. */
export interface TrustedRow {
  readonly id: string;
  readonly text: string;
  readonly kind: string;
  readonly scope: string;
  readonly subject: string | null;
  readonly value: string | null;
  readonly source_type: string;
  readonly status: string;
  readonly prior_status: string | null;
  readonly held_by: string | null;
  readonly codified_by: string | null;
  readonly approved_by: string | null;
  readonly why: string | null;
  readonly anchor: string | null;
  readonly source_ref: string | null;
  readonly scope_root: string | null;
  readonly scope_repo: string | null;
  readonly capture_root: string | null;
  readonly captured_at: string | null;
  readonly confidence: number | null;
}

/** The mem home a store lives in: the directory holding its database file, or the resolved home for an in-memory store. */
function homeOf(db: Database.Database): string {
  const name = db.name;
  return name === "" || name === ":memory:" ? resolveMemHome() : dirname(name);
}

/** The key stored at `path`, or `null` when the file is absent; a file that exists but is not 64 hex characters is an error, never silently replaced. */
function readKeyFile(path: string): Buffer | null {
  try {
    const text = readFileSync(path, "utf8").trim();
    if (!/^[0-9a-f]{64}$/u.test(text)) {
      throw new Error(`${path} is not a 64-character hex key; refusing to replace it (move it aside to start a new key, which orphans earlier exports' tags)`);
    }
    return Buffer.from(text, "hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** The key an install already has, read without a database and never created: what a dry run uses to check tags without touching the store. `null` when the home has no key. */
export function readExistingExportTrustKey(home: string = resolveMemHome()): Buffer | null {
  return readKeyFile(join(home, EXPORT_TRUST_KEY_FILE));
}

/** The install's MAC key, or `null` when none exists and `create` is false. With `create`, a missing key is made owner-only (`wx`, so two processes cannot overwrite each other's key); a key file that exists but is not 64 hex characters is an error, never silently replaced, since replacing it would orphan every earlier export. */
export function loadExportTrustKey(db: Database.Database, create: boolean): Buffer | null {
  const home = homeOf(db);
  const path = join(home, EXPORT_TRUST_KEY_FILE);
  const read = (): Buffer | null => readKeyFile(path);
  const existing = read();
  if (existing !== null || !create) {
    return existing;
  }
  mkdirSync(home, { recursive: true, mode: MEM_HOME_MODE });
  try {
    writeFileSync(path, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: MEM_DB_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  restrictPermissions(path, MEM_DB_MODE);
  return read();
}

/** The tag for `row` under `key`: hex HMAC-SHA256 over a JSON array of the fields in a fixed order, so no field boundary can be shifted into another. */
export function tagRow(key: Buffer, row: TrustedRow): string {
  const input = JSON.stringify([
    TAG_DOMAIN,
    row.id,
    row.text,
    row.kind,
    row.scope,
    row.subject,
    row.value,
    row.source_type,
    row.status,
    row.prior_status,
    row.held_by,
    row.codified_by,
    row.approved_by,
    row.why,
    row.anchor,
    row.source_ref,
    row.scope_root,
    row.scope_repo,
    row.capture_root,
    row.captured_at,
    row.confidence,
  ]);
  return createHmac("sha256", key).update(input).digest("hex");
}

/** Whether `tag` is the tag of `row` under `key`. A missing, non-string or wrong-length tag is false; the comparison is constant-time. */
export function verifyRowTag(key: Buffer | null, row: TrustedRow, tag: unknown): boolean {
  if (key === null || typeof tag !== "string" || !/^[0-9a-f]{64}$/u.test(tag)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(tagRow(key, row), "hex"), Buffer.from(tag, "hex"));
}

/** The export field `mem export` adds to a row: its tag over the covered fields, `approved_by` included (the row carries that field itself). */
export function trustFieldsFor(key: Buffer, fact: Fact): { readonly trust_tag: string } {
  return {
    trust_tag: tagRow(key, {
      id: fact.id,
      text: fact.text,
      kind: fact.kind,
      scope: fact.scope,
      subject: fact.subject ?? null,
      value: fact.value ?? null,
      source_type: fact.source_type,
      status: liveStatusFor(fact, fact.status),
      prior_status: fact.prior_status ?? null,
      held_by: fact.held_by ?? null,
      codified_by: fact.codified_by ?? null,
      approved_by: fact.approval,
      why: fact.why ?? null,
      anchor: fact.anchor ?? null,
      source_ref: fact.source_ref ?? null,
      scope_root: fact.scopeRoot ?? null,
      scope_repo: fact.scopeRepo ?? null,
      capture_root: fact.captureRoot ?? null,
      captured_at: fact.captured_at,
      confidence: fact.confidence,
    }),
  };
}
