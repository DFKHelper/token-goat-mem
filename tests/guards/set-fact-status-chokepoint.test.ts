/** Only ALLOWED_SITES may name the raw setFactStatus, and status or approval SQL stays at its owners. */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src");
const RAW_WRITE = "setFactStatus";
/** Keys (`file::site`): a site is its enclosing function, or `import` / `export` for a clause. */
const ALLOWED_SITES: ReadonlySet<string> = new Set([
  "storage.ts::setFactStatus", // the raw writer's own declaration
  "storage.ts::updateFact", // the edit path that lands its own status under the write lock
  "transitions.ts::setStatusWithAudit", // the transition gate: the raw write runs in its audit transaction
  "transitions.ts::import", // the gate's import of the raw write
  "index.ts::export", // the package re-export of the raw write, with no call site
]);

/** A guarded column write: `status`, an approval clear (`= NULL`), or an approval grant (any other value). */
type Assignment = "status" | "approval-clear" | "approval-grant";
/** Owning sites: status only in setFactStatus; approval cleared by content writers, granted by approveFact. */
const SITES_FOR: Readonly<Record<Assignment, ReadonlySet<string>>> = {
  status: new Set(["storage.ts::setFactStatus"]),
  "approval-clear": new Set(["storage.ts::updateFact", "storage.ts::reaffirmFact", "storage.ts::clearApprovals"]),
  "approval-grant": new Set(["storage.ts::approveFact"]),
};
/** A status or approval assignment at a string's start, or after `UPDATE facts SET` and earlier columns. */
const SQL_ASSIGNMENT = /(?:^\s*|UPDATE\s+facts\s+SET\s+(?:[^;]*?,\s*)?)(status|approval)\s*=\s*(NULL\b)?/giu;

/** The guarded writes a SQL text or fragment makes, in order. */
function assignmentsIn(sqlText: string): Assignment[] {
  return [...sqlText.matchAll(SQL_ASSIGNMENT)].map(([, column, nullLiteral]): Assignment => {
    if (column === "status") {
      return "status";
    }
    return nullLiteral === undefined ? "approval-grant" : "approval-clear";
  });
}

/** One setFactStatus identifier: its allowance key (`file::site`) and its location (`file:line`). */
interface RawUse {
  readonly key: string;
  readonly at: string;
}

/** setFactStatus identifier uses, and status or approval SQL written outside its owning sites. */
interface RawUses {
  readonly calls: RawUse[];
  readonly sql: string[];
}

/** A node's site: its enclosing function, or `import` / `export` for an import or re-export clause. */
function siteOf(node: ts.Node): string {
  for (let current: ts.Node | undefined = node; current !== undefined; current = current.parent) {
    if (ts.isFunctionDeclaration(current)) {
      return current.name?.text ?? "anonymous";
    }
    if (ts.isImportDeclaration(current)) {
      return "import";
    }
    if (ts.isExportDeclaration(current)) {
      return "export";
    }
  }
  return "module";
}

/** setFactStatus identifiers, and SQL writing a guarded column outside its owner; comments skipped. */
function rawWriteUses(source: string, file: string): RawUses {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const calls: RawUse[] = [];
  const sql: string[] = [];
  const at = (node: ts.Node): string => `${file}:${sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1}`;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === RAW_WRITE) {
      calls.push({ key: `${file}::${siteOf(node)}`, at: at(node) });
    }
    const sqlText = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : ts.isTemplateExpression(node) ? node.head.text : undefined;
    if (sqlText !== undefined && assignmentsIn(sqlText).some((assignment) => !SITES_FOR[assignment].has(`${file}::${siteOf(node)}`))) {
      sql.push(at(node));
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { calls, sql };
}

/** The setFactStatus uses whose site is not named in ALLOWED_SITES, as file:line. */
function strayCalls(uses: RawUses): string[] {
  return uses.calls.filter((call) => !ALLOWED_SITES.has(call.key)).map((call) => call.at);
}

/** Every file under src, keyed by its forward-slash name, with its setFactStatus uses. */
function srcUses(): ReadonlyMap<string, RawUses> {
  const names = readdirSync(SRC_DIR, { encoding: "utf8", recursive: true }).filter((name) => name.endsWith(".ts"));
  return new Map(
    names.map((name): [string, RawUses] => {
      const file = name.replace(/\\/g, "/");
      return [file, rawWriteUses(readFileSync(join(SRC_DIR, name), "utf8"), file)];
    }),
  );
}

describe("the raw setFactStatus write is reachable only from the named sites", () => {
  it("no src call or import of setFactStatus outside a named site", () => {
    const offenders = [...srcUses().values()].flatMap((uses) => strayCalls(uses));
    expect(offenders).toEqual([]);
  });

  it("every named site still names the raw write, so an allowance with no use fails", () => {
    const used = new Set([...srcUses().values()].flatMap((uses) => uses.calls.map((call) => call.key)));
    expect([...ALLOWED_SITES].filter((key) => !used.has(key))).toEqual([]);
  });

  it("status and approval SQL is written only at the sites that own each column, in no other file", () => {
    const offenders = [...srcUses().values()].flatMap((uses) => uses.sql);
    expect(offenders).toEqual([]);
  });

  it("the scanner flags an aliased import of the write, and skips a comment that names it", () => {
    const fixture = 'import { setFactStatus as activate } from "./storage.js";\n// setFactStatus in a comment\nfunction go(db: Db) { activate(db, "id", "active"); }';
    expect(rawWriteUses(fixture, "fixture.ts").calls.map((call) => call.at)).toEqual(["fixture.ts:1"]);
  });

  it("the scanner flags a raw SQL status write, plain or after another column, and passes a write to other columns", () => {
    const flagged = 'const a = db.prepare("UPDATE facts SET status = ? WHERE id = ?");\nconst b = db.prepare(`UPDATE facts SET text_hash = ?,\n  status = ? WHERE id = ?`);';
    expect(rawWriteUses(flagged, "fixture.ts").sql).toEqual(["fixture.ts:1", "fixture.ts:2"]);
    const other = 'db.prepare("UPDATE facts SET text_hash = ? WHERE id = ?");\ndb.prepare("UPDATE facts SET held_by = ?, epoch = ? WHERE status = \'active\'");';
    expect(rawWriteUses(other, "fixture.ts").sql).toEqual([]);
  });

  it("flags a status or approval fragment a builder assigns outside its owner", () => {
    const fragments = `function updateFact(db: Db) {\n  sets.push("status = ?");\n  sets.push("approval = 'review'");\n}`;
    expect(rawWriteUses(fragments, "storage.ts").sql).toEqual(["storage.ts:2", "storage.ts:3"]);
    const grantOutside = `function updateFact(db: Db) {\n  db.prepare("UPDATE facts SET approval = ? WHERE id = ?");\n}`;
    expect(rawWriteUses(grantOutside, "storage.ts").sql).toEqual(["storage.ts:2"]);
    const clearOutside = `function clearApprovals(db: Db) {\n  db.prepare("UPDATE facts SET approval = NULL WHERE approval IS NOT NULL");\n}`;
    expect(rawWriteUses(clearOutside, "transitions.ts").sql).toEqual(["transitions.ts:2"]);
  });

  it("allows each owner's own status-column and approval writes, and leaves the near misses unflagged", () => {
    const owned = `function updateFact(db: Db) {\n  finalSets.push("approval = NULL");\n}\nfunction reaffirmFact(db: Db) {\n  sets.push("approval = NULL");\n}\nfunction approveFact(db: Db) {\n  db.prepare("UPDATE facts SET approval = ?, epoch = ? WHERE id = ?");\n}\nfunction clearApprovals(db: Db) {\n  db.prepare("UPDATE facts SET approval = NULL WHERE approval IS NOT NULL");\n}`;
    expect(rawWriteUses(owned, "storage.ts").sql).toEqual([]);
    const nearMiss = `const names = ["last_status = ?", "status_changed_at = ?", "SELECT id FROM facts WHERE status = 'active' AND approval IS NOT NULL"];\nconst update = "UPDATE facts SET status_changed_at = ? WHERE id = ?";`;
    expect(rawWriteUses(nearMiss, "fixture.ts").sql).toEqual([]);
  });

  it("keys each call by its enclosing function, so a stray call in an allowed file is flagged", () => {
    const stray = 'function updateFact(db: Db) { setFactStatus(db, "a", "active"); }\nfunction otherWriter(db: Db) { setFactStatus(db, "b", "active"); }';
    expect(strayCalls(rawWriteUses(stray, "storage.ts"))).toEqual(["storage.ts:2"]);
    const reExport = 'import { setFactStatus } from "./storage.js";\nexport { setFactStatus } from "./storage.js";';
    expect(strayCalls(rawWriteUses(reExport, "transitions.ts"))).toEqual(["transitions.ts:2"]);
  });

  it("allows the raw status write only inside storage.ts's setFactStatus, and flags the same write anywhere else", () => {
    const writeIn = (name: string): string => `function ${name}(db: Db) { db.prepare("UPDATE facts SET status = ? WHERE id = ?"); }`;
    expect(rawWriteUses(writeIn("setFactStatus"), "storage.ts").sql).toEqual([]);
    expect(rawWriteUses(writeIn("otherWriter"), "storage.ts").sql).toEqual(["storage.ts:1"]);
    expect(rawWriteUses(writeIn("setFactStatus"), "transitions.ts").sql).toEqual(["transitions.ts:1"]);
  });
});
