import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { insertFact, updateFact } from "../src/storage.js";
import type { NewFact } from "../src/types.js";
import { openTemplateStore } from "./support/templateStore.js";

let root: string;
let db: Database.Database;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mem-status-audit-"));
  db = openTemplateStore(join(root, "mem.db"));
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

function baseFact(overrides: Partial<NewFact> = {}): NewFact {
  return { text: "uses pnpm not npm", kind: "preference", scope: "global", source_type: "user", ...overrides };
}

function auditEvents(factId: string): string[] {
  const rows = db.prepare("SELECT event FROM audit_log WHERE fact_id = ? ORDER BY rowid").all(factId) as { event: string }[];
  return rows.map((row) => row.event);
}

describe("updateFact status audit", () => {
  it("writes one edit_status_changed row when an edit changes status", () => {
    const fact = insertFact(db, baseFact());
    const before = auditEvents(fact.id).length;
    updateFact(db, fact.id, { status: "pinned" });
    expect(auditEvents(fact.id).slice(before)).toEqual(["edit_status_changed"]);
  });

  it("writes no status row when an edit keeps the status", () => {
    const fact = insertFact(db, baseFact());
    const before = auditEvents(fact.id).length;
    updateFact(db, fact.id, { status: fact.status });
    expect(auditEvents(fact.id).slice(before)).toEqual([]);
  });

  it("writes eligibility_held, not edit_status_changed, when an edit to active lands on a hold", () => {
    const fact = insertFact(db, baseFact());
    db.prepare("UPDATE facts SET source_type = ? WHERE id = ?").run("derived", fact.id);
    const before = auditEvents(fact.id).length;
    expect(updateFact(db, fact.id, { status: "active" })?.status).toBe("pending");
    expect(auditEvents(fact.id).slice(before)).toEqual(["eligibility_held"]);
  });
});
