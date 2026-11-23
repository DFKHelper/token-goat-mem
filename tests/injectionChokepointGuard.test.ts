// Source guard at the injection-screen chokepoint (mem7 fixN, ruling 112). Every write in src/ that puts a fact into circulation (status active or pinned) or writes its text, why or anchor must sit in a function that calls injectionHoldFor or reinstatementStatus, or be counted on ALLOW_LIST with a reason. Read with the TypeScript parser, so comments and strings never count as code. Fail closed where the scanner can tell: a status or patch it cannot resolve to a literal counts as a write. Blind spots, stated: a fact row built without a spread and with a computed status, and a write reached only through a helper not named in STATUS_SETTERS or WRITE_FUNCTIONS, are invisible here.
import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

/** The chokepoint predicates of ruling 112: a write site's function must call one of them. */
const CHOKEPOINT_CALLS: ReadonlySet<string> = new Set(["injectionHoldFor", "reinstatementStatus", "editHoldFor"]);

/** Helpers that set a fact's status, with the index of their status argument. */
const STATUS_SETTERS: ReadonlyMap<string, number> = new Map([
  ["setFactStatus", 2],
  ["setStatusWithAudit", 2],
]);

/** Every fact status (types.ts FACT_STATUSES). A literal outside this set is some other domain's status, not a fact's. */
const FACT_STATUSES: ReadonlySet<string> = new Set(["active", "pending", "superseded", "contested", "pinned"]);

/** Statuses that never put a fact back into circulation, so writing one is not a site. */
const INERT_STATUSES: ReadonlySet<string> = new Set(["pending", "superseded", "contested"]);

/** Fact columns the screen covers (ruling 110): text, subject and value under the tag, why and anchor under the uncovered hold. */
const SCREENED_COLUMNS: ReadonlySet<string> = new Set(["text", "subject", "value", "why", "anchor"]);
const SQL_COLUMNS = [...SCREENED_COLUMNS, "status"].join("|");
/** The stand-in for a part of a SQL string the scan cannot read (a span or a non-literal operand). */
const PLACEHOLDER = "\u0000";
const INSERT_INTO_FACTS = /\b(?:INSERT(?:\s+OR\s+\w+)?|REPLACE)\s+INTO\s+["'`[]?facts\b/i;
const UPDATE_FACTS = /\bUPDATE\s+["'`[]?facts\b/i;
const COMPUTED_SET = new RegExp(`\\bUPDATE\\s+["'\`[]?facts\\b[\\s\\S]*?\\bSET\\s+${PLACEHOLDER}`, "i");
const SET_COLUMN = new RegExp(`\\b(?:${SQL_COLUMNS})\\s*=`);
const FRAGMENT = new RegExp(`^\\s*(?:${SQL_COLUMNS})\\s*=\\s*\\?`);

/** The write function that takes a patch object as its third argument. */
const PATCH_WRITER = "updateFact";

/** The raw insert primitive. Every insert writes text, so every call is a site. */
const RAW_INSERT = "insertFact";

/** Write sites the chokepoint check cannot see, keyed `file::function::kind`, with how many there are and why each is safe. A count that no longer matches fails the guard, so a new site in a listed function is still caught. */
const ALLOW_LIST: readonly { readonly site: string; readonly count: number; readonly reason: string }[] = [
  { site: "cli.ts::undoEdit::update-patch", count: 1, reason: "restore: mem edit --undo (a user act) writes through updateFact, which screens via editHoldFor (storage.ts:658)" },
  { site: "cli.ts::buildProgram::status-call", count: 1, reason: "user-only: mem pin pins only a fact the cli.ts:2476-2482 gate already admitted as active or pinned" },
  { site: "cli.ts::buildProgram::update-patch", count: 1, reason: "user-only: mem edit (a user act) writes through updateFact, which screens via editHoldFor (storage.ts:658)" },
  { site: "probeSpawn.ts::parseHelperResult::object-status", count: 1, reason: "not a fact: the status is a probe helper's process exit code (probeSpawn.ts:111)" },
  { site: "reviewActions.ts::setStatusWithAudit::status-call", count: 1, reason: "user acts: its src/cli.ts callers are mem forget (cli.ts:2457), mem pin (cli.ts:2484) and mem review (cli.ts:2715 promote, 2725 reject, 2731 undo); reconcileContradictions (reviewActions.ts:46) is automated, not a user act, and is covered by reinstatementStatus" },
  { site: "reviewActions.ts::promotePending::status-call", count: 3, reason: "human review: mem review --promote (cli.ts:2715), an explicit user act on a pending or contested fact" },
  { site: "reviewActions.ts::promotePending::update-patch", count: 1, reason: "human review: the promotion key is written through updateFact, which screens subject and value via editHoldFor" },
  { site: "reviewActions.ts::undoReject::status-call", count: 1, reason: "restore: mem review --undo (a user act) returns a rejected fact to the status its review_reject audit row recorded, or to prior_status (then pending) for a row written before that marker" },
  { site: "storage.ts::reaffirmFact::sql", count: 3, reason: "restatement: callers are capture.ts:1421 (after the injectionHoldFor check at 1412) and capture.ts:1451 (user source); the computed SET at storage.ts:259 writes only anchor, source_ref, why, source_type" },
  { site: "storage.ts::buildFactFilterClause::sql", count: 1, reason: "read: a WHERE fragment for listFacts (storage.ts:598) and countFacts (storage.ts:614), both SELECTs; no write" },
  { site: "storage.ts::insertFact::sql", count: 1, reason: "primitive: the only caller is insertScreenedFact (storage.ts:428), which runs screenOnInsert first" },
  { site: "storage.ts::insertScreenedFact::insert", count: 1, reason: "screened: screenOnInsert (storage.ts:426) applies holdReasonFor or uncoveredFieldHold before this insert" },
  { site: "storage.ts::setFactStatus::sql", count: 1, reason: "primitive: callers capture.ts:1414, 1455 (after the check at 1447), 1460, narrowing.ts:254, 295 and reviewActions.ts:22" },
];

type SiteKind = "status-call" | "update-patch" | "insert" | "object-status" | "sql";

interface Site {
  readonly file: string;
  readonly line: number;
  readonly fn: string;
  readonly kind: SiteKind;
  readonly owner: ts.Node;
}

/** Every TypeScript file under `dir`, at any depth. */
function sourceFiles(dir: string = SRC_DIR): readonly string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(path);
    }
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

function calleeName(call: ts.CallExpression): string | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) {
    return callee.text;
  }
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
}

/** The name a call's callee stands for: a local alias replaced by the function it names. */
function resolveCallee(call: ts.CallExpression, aliases: ReadonlyMap<string, string>): string | undefined {
  const name = calleeName(call);
  return name === undefined ? undefined : (aliases.get(name) ?? name);
}

/** The local names an import or a const gives a guarded function, each mapped to the name it stands for (`import { setFactStatus as activate }`, `const revive = setFactStatus`). Syntactic: a re-export or a namespace object is not followed. */
function aliasesOf(sf: ts.SourceFile): ReadonlyMap<string, string> {
  const aliases = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node)) {
      aliases.set(node.name.text, (node.propertyName ?? node.name).text);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && ts.isIdentifier(node.initializer)) {
      aliases.set(node.name.text, node.initializer.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return aliases;
}

function stringValue(node: ts.Node | undefined): string | undefined {
  return node !== undefined && ts.isStringLiteralLike(node) ? node.text : undefined;
}

/** The key of an object-literal property: its name, `?` when computed (fail closed), or undefined for a spread. */
function keyOf(prop: ts.ObjectLiteralElementLike): string | undefined {
  if (ts.isShorthandPropertyAssignment(prop)) {
    return prop.name.text;
  }
  if (ts.isPropertyAssignment(prop)) {
    return ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : "?";
  }
  return undefined;
}

/** Whether a `status` property of a patch can put the fact in circulation: a shorthand or non-literal value can (fail closed); a literal only when it is active or pinned. */
function patchStatusCirculates(prop: ts.ObjectLiteralElementLike): boolean {
  if (!ts.isPropertyAssignment(prop)) {
    return true;
  }
  const value = stringValue(prop.initializer);
  return value === undefined || !INERT_STATUSES.has(value);
}

/** Whether an `updateFact` patch writes a screened column or can circulate a status. A spread or computed key counts (fail closed). */
function patchWrites(obj: ts.ObjectLiteralExpression): boolean {
  return obj.properties.some((prop) => {
    if (ts.isSpreadAssignment(prop)) {
      return true;
    }
    const key = keyOf(prop);
    if (key === undefined) {
      return false;
    }
    return key === "?" || SCREENED_COLUMNS.has(key) || (key === "status" && patchStatusCirculates(prop));
  });
}

/** Whether an object literal outside a call builds a fact row that circulates: a literal active or pinned status, or a non-literal status on an object that spreads another row. A copy of another row's status (`status: row.status`) is a read, not a write. */
function rowWritesStatus(obj: ts.ObjectLiteralExpression): boolean {
  const spreadsRow = obj.properties.some((prop) => ts.isSpreadAssignment(prop));
  return obj.properties.some((prop) => {
    if (keyOf(prop) !== "status") {
      return false;
    }
    const value = ts.isPropertyAssignment(prop) ? prop.initializer : undefined;
    if (value !== undefined && ts.isPropertyAccessExpression(value)) {
      return false;
    }
    const literal = stringValue(value);
    if (literal !== undefined) {
      return FACT_STATUSES.has(literal) && !INERT_STATUSES.has(literal);
    }
    return spreadsRow;
  });
}

/** Whether a SQL string writes a screened column: an INSERT or REPLACE into `facts`, an UPDATE of it (table quoted or not) that sets one, a computed column in its SET list, or a bare `column = ?` fragment. */
function writesScreenedSql(text: string): boolean {
  if (INSERT_INTO_FACTS.test(text) || COMPUTED_SET.test(text)) {
    return true;
  }
  return (UPDATE_FACTS.test(text) && SET_COLUMN.test(text)) || FRAGMENT.test(text);
}

/** The nearest named function around `node`: a declaration, a method, a class field, or an arrow or function expression bound to a variable or object property. An unnamed closure (a transaction callback) is transparent. Reaching the file means no function. */
function owningFunction(node: ts.Node): ts.Node {
  for (let current: ts.Node | undefined = node.parent; current !== undefined; current = current.parent) {
    if (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current) || ts.isPropertyDeclaration(current)) {
      return current;
    }
    if ((ts.isArrowFunction(current) || ts.isFunctionExpression(current)) && isNamingParent(current.parent)) {
      return current.parent;
    }
  }
  return node.getSourceFile();
}

/** Whether a node names the function it holds: a variable, an object property, or a class field. */
function isNamingParent(parent: ts.Node): boolean {
  return ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent);
}

function nameOf(owner: ts.Node): string {
  if (ts.isSourceFile(owner)) {
    return "<module>";
  }
  const name = ts.isFunctionDeclaration(owner) || ts.isMethodDeclaration(owner) || ts.isVariableDeclaration(owner) || ts.isPropertyAssignment(owner) || ts.isPropertyDeclaration(owner) ? owner.name : undefined;
  return name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : "<anonymous>";
}

/** Whether a write site's function calls a chokepoint predicate whose result is used (a discarded result does not count). */
function callsChokepoint(owner: ts.Node, aliases: ReadonlyMap<string, string>): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) {
      return;
    }
    if (ts.isCallExpression(node) && CHOKEPOINT_CALLS.has(resolveCallee(node, aliases) ?? "") && screenResultUsed(node, owner)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(owner);
  return found;
}

/** Whether a chokepoint call's result is used: a bare or `void` statement discards it; a bound variable counts only when a decision in the same function reads it. The gap: the scan does not check which write that decision gates. */
function screenResultUsed(call: ts.CallExpression, owner: ts.Node): boolean {
  let parent: ts.Node = call.parent;
  while (ts.isParenthesizedExpression(parent)) {
    parent = parent.parent;
  }
  if (ts.isExpressionStatement(parent) || ts.isVoidExpression(parent)) {
    return false;
  }
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    return readsAsDecision(parent.name.text, owner);
  }
  return true;
}

/** Whether a name, or a local bound from it (transitively, `const demote = hold !== null`), is read in the test of an `if` or a conditional in `owner`. */
function readsAsDecision(name: string, owner: ts.Node): boolean {
  const bindings: { name: string; initializer: ts.Expression }[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      bindings.push({ name: node.name.text, initializer: node.initializer });
    }
    ts.forEachChild(node, collect);
  };
  collect(owner);
  const tainted = new Set<string>([name]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const binding of bindings) {
      if (!tainted.has(binding.name) && mentionsAny(binding.initializer, tainted)) {
        tainted.add(binding.name);
        grew = true;
      }
    }
  }
  let decided = false;
  const visit = (node: ts.Node): void => {
    if (decided) {
      return;
    }
    if (ts.isIdentifier(node) && tainted.has(node.text) && decidesAbove(node)) {
      decided = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(owner);
  return decided;
}

/** Whether any identifier under `node` is one of `names`. */
function mentionsAny(node: ts.Node, names: ReadonlySet<string>): boolean {
  if (ts.isIdentifier(node) && names.has(node.text)) {
    return true;
  }
  return ts.forEachChild(node, (child) => (mentionsAny(child, names) ? true : undefined)) === true;
}

/** Whether a node sits in the test of an `if` or a conditional, climbing only through expressions. */
function decidesAbove(node: ts.Node): boolean {
  for (let child: ts.Node = node; child.parent !== undefined; child = child.parent) {
    const parent = child.parent;
    if (ts.isIfStatement(parent)) {
      return parent.expression === child;
    }
    if (ts.isConditionalExpression(parent)) {
      return parent.condition === child;
    }
    if (ts.isExpressionStatement(parent) || ts.isVariableStatement(parent) || ts.isReturnStatement(parent) || ts.isBlock(parent)) {
      return false;
    }
  }
  return false;
}

/** Every write site in one parsed file, with each callee resolved through `aliases`. */
function collectSites(sf: ts.SourceFile, file: string, aliases: ReadonlyMap<string, string>): Site[] {
  const sites: Site[] = [];
  const sqlParts = new Set<ts.Node>();
  const add = (node: ts.Node, kind: SiteKind): void => {
    const owner = owningFunction(node);
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    sites.push({ file, line, fn: nameOf(owner), kind, owner });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = resolveCallee(node, aliases) ?? "";
      const statusIndex = STATUS_SETTERS.get(name);
      if (statusIndex !== undefined) {
        const value = stringValue(node.arguments[statusIndex]);
        if (value === undefined || !INERT_STATUSES.has(value)) {
          add(node, "status-call");
        }
      } else if (name === PATCH_WRITER) {
        const patch = node.arguments[2];
        if (patch === undefined || !ts.isObjectLiteralExpression(patch) || patchWrites(patch)) {
          add(node, "update-patch");
        }
      } else if (name === RAW_INSERT) {
        add(node, "insert");
      }
    } else if (ts.isObjectLiteralExpression(node) && !ts.isCallExpression(node.parent) && rowWritesStatus(node)) {
      add(node, "object-status");
    }
    if (isSqlCandidate(node)) {
      if (writesScreenedSql(joinedSql(node, sqlParts))) {
        add(node, "sql");
      }
    } else if (ts.isStringLiteralLike(node) && !sqlParts.has(node) && writesScreenedSql(node.text)) {
      add(node, "sql");
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return sites;
}

/** Whether a node is the outermost `+` chain or template of a string: the unit a SQL write is judged on. */
function isSqlCandidate(node: ts.Node): boolean {
  const plus = ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
  return (plus || ts.isTemplateExpression(node)) && !isPlusOperand(node);
}

/** Whether a node is an operand of a `+` chain, so the chain's outermost node judges it. */
function isPlusOperand(node: ts.Node): boolean {
  return ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken;
}

/** The text of a `+` chain or template with each non-literal part shown as PLACEHOLDER. Every string literal it reads is recorded, so the scan does not judge it again alone. */
function joinedSql(node: ts.Node, literals: Set<ts.Node>): string {
  if (ts.isStringLiteralLike(node)) {
    literals.add(node);
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    literals.add(node.head);
    return node.templateSpans.reduce((text, span) => {
      literals.add(span.literal);
      return `${text}${PLACEHOLDER}${span.literal.text}`;
    }, node.head.text);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return joinedSql(node.left, literals) + joinedSql(node.right, literals);
  }
  return PLACEHOLDER;
}

/** The guard's verdict on one file: each uncovered site (its function calls no chokepoint predicate) is counted by `file::function::kind`, and a count that differs from `allowed` is reported, so a new site in a listed function and a removed site both fail. */
function offendersIn(source: string, file: string, allowed: ReadonlyMap<string, number>): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const aliases = aliasesOf(sf);
  const uncovered = collectSites(sf, file, aliases).filter((site) => !callsChokepoint(site.owner, aliases));
  const byKey = new Map<string, Site[]>();
  for (const site of uncovered) {
    const key = `${site.file}::${site.fn}::${site.kind}`;
    byKey.set(key, [...(byKey.get(key) ?? []), site]);
  }
  const offenders: string[] = [];
  for (const [key, group] of byKey) {
    const expected = allowed.get(key) ?? 0;
    if (group.length > expected) {
      offenders.push(...group.map((site) => `${site.file}:${site.line} ${site.kind} in ${site.fn} (not on the allow-list)`));
    }
  }
  for (const [key, expected] of allowed) {
    if (!key.startsWith(`${file}::`)) {
      continue;
    }
    const found = byKey.get(key)?.length ?? 0;
    if (found !== expected) {
      offenders.push(`${key} allow-list count ${expected} but ${found} site(s) found; update the entry`);
    }
  }
  return offenders;
}

const ALLOWED_COUNTS: ReadonlyMap<string, number> = new Map(ALLOW_LIST.map((entry) => [entry.site, entry.count]));

describe("the injection chokepoint guard (ruling 112)", () => {
  it("every write that circulates a status or writes text, why or anchor in src/ is screened or on the allow-list", () => {
    const offenders = sourceFiles().flatMap((file) => offendersIn(readFileSync(file, "utf8"), basename(file), ALLOWED_COUNTS));
    expect(offenders).toEqual([]);
  });

  it("sourceFiles reads nested src directories", () => {
    const dir = mkdtempSync(join(tmpdir(), "guard-src-"));
    try {
      mkdirSync(join(dir, "nested"));
      writeFileSync(join(dir, "nested", "deep.ts"), "");
      expect(sourceFiles(dir)).toContain(join(dir, "nested", "deep.ts"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("every allow-list entry gives a reason", () => {
    expect(ALLOW_LIST.filter((entry) => entry.reason.trim() === "").map((entry) => entry.site)).toEqual([]);
  });
});

/** Negative controls: each shape the guard claims to see is caught, and each shape it claims to clear is not. `bites` is the offender count. */
const FIXTURES: readonly { readonly label: string; readonly source: string; readonly bites: number }[] = [
  { label: "an unscreened active status write", source: 'function bad(db: Db) { setFactStatus(db, "id", "active"); }', bites: 1 },
  { label: "the same write behind injectionHoldFor", source: 'function good(db: Db, f: Fact) { if (injectionHoldFor(f) !== null) return; setFactStatus(db, "id", "active"); }', bites: 0 },
  { label: "a non-literal status argument", source: "function unknown(db: Db, s: FactStatus) { setFactStatus(db, \"id\", s); }", bites: 1 },
  { label: "an inert status literal", source: 'function park(db: Db) { setFactStatus(db, "id", "superseded"); }', bites: 0 },
  { label: "a status filter in a call argument", source: 'function list(db: Db) { return listFacts(db, { status: "active" }); }', bites: 0 },
  { label: "a returned row with an active status", source: 'function restore(f: Fact) { return { ...f, status: "active" }; }', bites: 1 },
  { label: "a spread row with a computed status", source: "function lift(f: Fact, s: FactStatus) { return { ...f, status: s }; }", bites: 1 },
  { label: "a copy of another row's status", source: "function copy(f: Fact, g: Fact) { return { ...f, status: g.status }; }", bites: 0 },
  { label: "a non-fact status literal", source: 'function outcome() { return { status: "dry_run" }; }', bites: 0 },
  { label: "a raw SQL status write", source: 'function raw(db: Db) { db.prepare("UPDATE facts SET status = ? WHERE id = ?"); }', bites: 1 },
  { label: "a SQL read of status", source: "function read(db: Db) { db.prepare(\"SELECT id FROM facts WHERE status = 'active'\"); }", bites: 0 },
  { label: "an updateFact patch held in a variable", source: 'function edit(db: Db, patch: FactUpdate) { updateFact(db, "id", patch); }', bites: 1 },
  { label: "an updateFact embedding-only patch", source: 'function vector(db: Db, v: number[]) { updateFact(db, "id", { embedding: v }); }', bites: 0 },
  { label: "a raw insert", source: "function seed(db: Db, row: NewFact) { insertFact(db, row); }", bites: 1 },
  { label: "a screened insert", source: "function seed(db: Db, row: NewFact) { insertScreenedFact(db, row); }", bites: 0 },
  { label: "a revive arrow in an object literal beside a screen in the file", source: 'export const ops = { revive: (db: Db, id: string) => setFactStatus(db, id, "active") };\nfunction screen(f: Fact) { return injectionHoldFor(f); }', bites: 1 },
  { label: "a class-field arrow with a status write beside a screen", source: 'class Ops { revive = (db: Db, id: string) => setFactStatus(db, id, "active"); }\nfunction screen(f: Fact) { return injectionHoldFor(f); }', bites: 1 },
  { label: "an aliased status setter", source: 'import { setFactStatus as activate } from "./storage.js";\nfunction go(db: Db, id: string) { activate(db, id, "active"); }\nfunction screen(f: Fact) { return injectionHoldFor(f); }', bites: 1 },
  { label: "a screen result discarded with void", source: 'function drop(db: Db, f: Fact) { void injectionHoldFor(f); setFactStatus(db, f.id, "active"); }', bites: 1 },
  { label: "a screen result left as a bare statement", source: 'function drop(db: Db, f: Fact) { injectionHoldFor(f); setFactStatus(db, f.id, "active"); }', bites: 1 },
  { label: "a quoted-table raw SQL status write", source: 'function raw(db: Db) { db.prepare(\'UPDATE "facts" SET status = ? WHERE id = ?\'); }', bites: 1 },
  { label: "a concatenated raw SQL status write", source: 'function raw(db: Db) { db.prepare("UPDATE facts " + "SET status = ? WHERE id = ?"); }', bites: 1 },
  { label: "a computed-column raw SQL write", source: 'function raw(db: Db, col: string) { db.prepare(`UPDATE facts SET ${col} = ?`); }', bites: 1 },
  { label: "an INSERT OR REPLACE into facts", source: 'function seed(db: Db) { db.prepare("INSERT OR REPLACE INTO facts (id, status) VALUES (?, ?)"); }', bites: 1 },
  { label: "an updateFact subject write", source: 'function edit(db: Db, s: string) { updateFact(db, "id", { subject: s }); }', bites: 1 },
  { label: "an updateFact value write", source: 'function edit(db: Db, v: string) { updateFact(db, "id", { value: v }); }', bites: 1 },
];

describe("the guard bites on each shape it claims to see", () => {
  it.each(FIXTURES)("$label", ({ source, bites }) => {
    expect(offendersIn(source, "fixture.ts", new Map())).toHaveLength(bites);
  });

  it("clears a site its allow-list counts, and fails when the count is wrong", () => {
    const source = 'function bad(db: Db) { setFactStatus(db, "id", "active"); }';
    expect(offendersIn(source, "fixture.ts", new Map([["fixture.ts::bad::status-call", 1]]))).toEqual([]);
    expect(offendersIn(source, "fixture.ts", new Map([["fixture.ts::bad::status-call", 0]]))).toHaveLength(2);
  });
});
