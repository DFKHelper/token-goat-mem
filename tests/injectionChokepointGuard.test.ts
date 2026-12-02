// Source guard at the injection-screen chokepoint (mem7 fixN, ruling 112). Every write in src/ that puts a fact into circulation (status active or pinned) or writes its text, why or anchor must sit in a function that calls a CHOKEPOINT_CALLS predicate, or be counted on ALLOW_LIST with a reason. Read with the TypeScript parser, so comments and strings never count as code. Fail closed where the scanner can tell: a status or patch it cannot resolve to a literal counts as a write. Blind spots, stated: a fact row built without a spread and with a computed status, and a write reached only through a helper not named in STATUS_SETTERS or WRITE_FUNCTIONS, are invisible here.
import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

/** The chokepoint predicates of ruling 112: a write site's function must call one of them. */
const CHOKEPOINT_CALLS: ReadonlySet<string> = new Set(["holdReasonFor", "editHoldFor", "liveStatusFor"]);

/** Helpers that set a fact's status, with the index of their status argument. */
const STATUS_SETTERS: ReadonlyMap<string, number> = new Map([
  ["setFactStatus", 2],
  ["setStatusWithAudit", 2],
]);

/** Every fact status (types.ts FACT_STATUSES). A literal outside this set is some other domain's status, not a fact's. */
const FACT_STATUSES: ReadonlySet<string> = new Set(["active", "pending", "superseded", "contested", "pinned"]);

/** Statuses that never put a fact back into circulation, so writing one is not a site. */
const INERT_STATUSES: ReadonlySet<string> = new Set(["pending", "superseded", "contested"]);

/** Fact columns the screen covers (rulings 110 and 114): text, subject and value under the tag, why, anchor and source_ref under the uncovered hold. `sourceRef` is the patch key for source_ref. */
const SCREENED_COLUMNS: ReadonlySet<string> = new Set(["text", "subject", "value", "why", "anchor", "source_ref", "sourceRef"]);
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
  { site: "cli.ts::undoEdit::update-patch", count: 1, reason: "restore: mem edit --undo (a user act) writes through updateFact, which screens via editHoldFor (storage.ts::updateFact)" },
  { site: "cli.ts::buildProgram::status-call", count: 1, reason: "user-only: mem pin pins only a fact the gate in cli.ts::buildProgram already admitted as active or pinned" },
  { site: "cli.ts::buildProgram::update-patch", count: 1, reason: "user-only: mem edit (a user act) writes through updateFact, which screens via editHoldFor (storage.ts::updateFact)" },
  { site: "probeSpawn.ts::parseHelperResult::object-status", count: 1, reason: "not a fact: the status is a probe helper's process exit code (probeSpawn.ts::parseHelperResult)" },
  { site: "reviewActions.ts::promotePending::status-call", count: 3, reason: "human review: mem review --promote (cli.ts::buildProgram), an explicit user act on a pending or contested fact" },
  { site: "reviewActions.ts::promotePending::update-patch", count: 1, reason: "human review: the promotion key is written through updateFact, which screens subject and value via editHoldFor" },
  { site: "reviewActions.ts::undoReject::status-call", count: 1, reason: "restore: mem review --undo (a user act) returns a rejected fact to the status its review_reject audit row recorded, or to prior_status (then pending) for a row written before that marker" },
  { site: "storage.ts::reaffirmFact::sql", count: 4, reason: "restatement: callers are capture.ts::captureExplicit, which checks eligibilityOf on the restated candidate before a restatement (a user source skips it); the sets in storage.ts::reaffirmFact write only anchor, source_ref (screened since ruling 114), why and source_type" },
  { site: "contradiction.ts::releaseLapsedHoldsIn::object-status", count: 1, reason: "read-time: an in-memory copy of a held row for recall; nothing is written here, the persisted release is narrowing.ts::releaseLapsedHolds" },
  { site: "contradiction.ts::applyContradictionUpdates::object-status", count: 1, reason: "in-memory: returns copies of the facts with the given statuses applied; the persisted write is transitions.ts::reconcileContradictions through setStatusWithAudit" },
  { site: "narrowing.ts::releaseLapsedHolds::object-status", count: 1, reason: "in-memory: the held row as it would read if active, used only to re-judge its pair; nothing is written from this object" },
  { site: "narrowing.ts::releaseLapsedHolds::status-call", count: 1, reason: "system release: setStatusWithAudit returns the held row to its pre-hold status (reinstatedStatus); the gate holds it again if it is ineligible" },
  { site: "transitions.ts::reconcileContradictions::status-call", count: 1, reason: "reconcile: each detection update lands through setStatusWithAudit, the gate applied per row, inside one BEGIN IMMEDIATE transaction" },
  { site: "storage.ts::buildFactFilterClause::sql", count: 1, reason: "read: a WHERE fragment for storage.ts::listFacts and storage.ts::countFacts, both SELECTs; no write" },
  { site: "storage.ts::insertScreenedFact::insert", count: 1, reason: "screened: storage.ts::insertFact applies liveStatusFor to the candidate before the row is written, and insertScreenedFact then records the eligibilityOf hold" },
  { site: "capture.ts::captureExplicit::object-status", count: 1, reason: "request: the NewFact captureExplicit builds asks for active; storage.ts::insertFact applies liveStatusFor before the row is written" },
  { site: "capture.ts::promoteRestatedRow::status-call", count: 1, reason: "gated: its only caller, capture.ts::captureExplicit, judges the restated candidate by eligibilityOf and returns early when held; transitions.ts::setStatusWithAudit applies liveStatusFor to the requested active" },
  { site: "exportImport.ts::approveImported::status-call", count: 1, reason: "gated: the landing status goes through transitions.ts::setStatusWithAudit, which applies liveStatusFor, and is written only when liveStatusFor(approved, requested) equals requested" },
  { site: "storage.ts::setFactStatus::sql", count: 1, reason: "primitive: its callers are transitions.ts::setStatusWithAudit and storage.ts::updateFact, which gates the status first" },
];

type SiteKind = "status-call" | "update-patch" | "insert" | "object-status" | "sql";

interface Site {
  readonly file: string;
  readonly line: number;
  readonly fn: string;
  readonly kind: SiteKind;
  readonly owner: ts.Node;
  readonly node: ts.Node;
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

/** The nearest function-like node around `node`, named or not: a declaration, a method, an accessor, or an arrow or function expression (a transaction callback or a call argument included). Its own decisions are the only ones that can control the write, so a closure cannot borrow a check from the function that holds it. Reaching the file means no function, and such a write is never covered. */
function owningFunction(node: ts.Node): ts.Node {
  for (let current: ts.Node | undefined = node.parent; current !== undefined; current = current.parent) {
    if (ts.isFunctionLike(current)) {
      return current;
    }
  }
  return node.getSourceFile();
}

/** The name a declaration carries when it is an identifier or a string literal, else undefined. */
function declaredName(node: ts.Node): string | undefined {
  if (!ts.isVariableDeclaration(node) && !ts.isPropertyAssignment(node) && !ts.isPropertyDeclaration(node) && !ts.isFunctionDeclaration(node) && !ts.isMethodDeclaration(node)) {
    return undefined;
  }
  const name = node.name;
  return name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : undefined;
}

/** The name a function-like node carries: its own, or the variable or property it is bound to. Unnamed closures carry none. */
function functionName(fn: ts.SignatureDeclaration): string | undefined {
  if (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) {
    return declaredName(fn);
  }
  return ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) ? declaredName(fn.parent) : undefined;
}

/** The name a write site is reported under: the nearest named function around its owner, so an unnamed closure keeps the name of the function that holds it and the allow-list keys stay put. */
function nameOf(owner: ts.Node): string {
  for (let current: ts.Node | undefined = owner; current !== undefined; current = current.parent) {
    const name = ts.isFunctionLike(current) ? functionName(current) : undefined;
    if (name !== undefined) {
      return name;
    }
  }
  return "<module>";
}

/** Whether a call is a chokepoint predicate, its callee resolved through `aliases`. */
function isChokepointCall(node: ts.CallExpression, aliases: ReadonlyMap<string, string>): boolean {
  return CHOKEPOINT_CALLS.has(resolveCallee(node, aliases) ?? "");
}

/** Whether a chokepoint call's result is thrown away: a bare statement, or a `void` operand. */
function isDiscarded(call: ts.CallExpression): boolean {
  let parent: ts.Node = call.parent;
  while (ts.isParenthesizedExpression(parent)) {
    parent = parent.parent;
  }
  return ts.isExpressionStatement(parent) || ts.isVoidExpression(parent);
}

/** Whether a node holds a decision: a name in `tainted`, or a chokepoint call whose result is used. */
function mentionsDecision(node: ts.Node, tainted: ReadonlySet<string>, aliases: ReadonlyMap<string, string>): boolean {
  if (ts.isIdentifier(node) && tainted.has(node.text)) {
    return true;
  }
  if (ts.isCallExpression(node) && isChokepointCall(node, aliases) && !isDiscarded(node)) {
    return true;
  }
  return ts.forEachChild(node, (child) => (mentionsDecision(child, tainted, aliases) ? true : undefined)) === true;
}

/** The names a function binds to a decision, transitively: `const hold = holdReasonFor(f)`, then `const demote = hold !== null`. */
function taintedNames(owner: ts.Node, aliases: ReadonlyMap<string, string>): ReadonlySet<string> {
  const bindings: { name: string; initializer: ts.Expression }[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      bindings.push({ name: node.name.text, initializer: node.initializer });
    }
    ts.forEachChild(node, collect);
  };
  collect(owner);
  const tainted = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const binding of bindings) {
      if (!tainted.has(binding.name) && mentionsDecision(binding.initializer, tainted, aliases)) {
        tainted.add(binding.name);
        grew = true;
      }
    }
  }
  return tainted;
}

/** Whether a statement always leaves its block: a return, throw, break or continue, or a block ending in one. */
function exits(stmt: ts.Statement): boolean {
  if (ts.isBlock(stmt)) {
    const last = stmt.statements[stmt.statements.length - 1];
    return last !== undefined && exits(last);
  }
  return ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt) || ts.isBreakStatement(stmt) || ts.isContinueStatement(stmt);
}

/** Whether an earlier statement in the same list is an `if` on a decision whose consequent leaves the block, so `child` runs only when the decision let it through. */
function followsExitGuard(statements: readonly ts.Statement[], child: ts.Node, tainted: ReadonlySet<string>, aliases: ReadonlyMap<string, string>): boolean {
  const index = statements.findIndex((stmt) => stmt === child);
  return index > 0 && statements.slice(0, index).some((stmt) => ts.isIfStatement(stmt) && exits(stmt.thenStatement) && impliesClear(stmt.expression, false, tainted, aliases));
}

/** Whether a node is the screen result itself: a tainted name, or a chokepoint call. Truthy means held. */
function isResultTerm(node: ts.Node, tainted: ReadonlySet<string>, aliases: ReadonlyMap<string, string>): boolean {
  return (ts.isIdentifier(node) && tainted.has(node.text)) || (ts.isCallExpression(node) && isChokepointCall(node, aliases));
}

/** Whether a result test is true only on a clear result: `result === null` is, `result !== null` is not, a bare result is not. Undefined for any other node. */
function clearWhenTrue(expr: ts.Expression, tainted: ReadonlySet<string>, aliases: ReadonlyMap<string, string>): boolean | undefined {
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    const equality = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken;
    const comparison = equality || op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken;
    const nullCompared = expr.left.kind === ts.SyntaxKind.NullKeyword || expr.right.kind === ts.SyntaxKind.NullKeyword;
    const resultCompared = isResultTerm(expr.left, tainted, aliases) || isResultTerm(expr.right, tainted, aliases);
    return comparison && nullCompared && resultCompared ? equality : undefined;
  }
  return isResultTerm(expr, tainted, aliases) ? false : undefined;
}

/** Ruling 125 and ruling 130: whether `expr` taking the value `want` implies a clear screen result. Each side of `&&` and `||` must take the truth that forces the result, and an `||` with any other term never does. */
function impliesClear(expr: ts.Expression, want: boolean, tainted: ReadonlySet<string>, aliases: ReadonlyMap<string, string>): boolean {
  if (ts.isParenthesizedExpression(expr)) {
    return impliesClear(expr.expression, want, tainted, aliases);
  }
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) {
    return impliesClear(expr.operand, !want, tainted, aliases);
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return want
      ? impliesClear(expr.left, true, tainted, aliases) || impliesClear(expr.right, true, tainted, aliases)
      : impliesClear(expr.left, false, tainted, aliases) && impliesClear(expr.right, false, tainted, aliases);
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
    return want
      ? impliesClear(expr.left, true, tainted, aliases) && impliesClear(expr.right, true, tainted, aliases)
      : impliesClear(expr.left, false, tainted, aliases) || impliesClear(expr.right, false, tainted, aliases);
  }
  return clearWhenTrue(expr, tainted, aliases) === want;
}

/** Whether a write is controlled by a decision in its function: it sits in a branch whose `if` or conditional tests one, follows an early exit guarded by one, or takes a value computed from one. A decision that only sits in the function (a discarded result, or an unrelated branch) controls nothing. */
function isControlled(site: ts.Node, owner: ts.Node, tainted: ReadonlySet<string>, aliases: ReadonlyMap<string, string>): boolean {
  let child: ts.Node = site;
  while (child !== owner && child.parent !== undefined) {
    const parent: ts.Node = child.parent;
    if (ts.isIfStatement(parent) && (parent.thenStatement === child || parent.elseStatement === child) && impliesClear(parent.expression, parent.thenStatement === child, tainted, aliases)) {
      return true;
    }
    if (ts.isConditionalExpression(parent) && (parent.whenTrue === child || parent.whenFalse === child) && impliesClear(parent.condition, parent.whenTrue === child, tainted, aliases)) {
      return true;
    }
    if ((ts.isBlock(parent) || ts.isCaseClause(parent) || ts.isSourceFile(parent)) && followsExitGuard(parent.statements, child, tainted, aliases)) {
      return true;
    }
    child = parent;
  }
  return mentionsDecision(site, tainted, aliases);
}

/** Whether a function holds a decision at all: a chokepoint call whose result is used outside a variable initializer, or a test (of an `if` or a conditional) that reads a decision. The rule for the sites that are not status calls: their values pass through builders (`finalSets`, a row literal decided later) that the per-site rule cannot follow. */
function ownerDecides(owner: ts.Node, aliases: ReadonlyMap<string, string>): boolean {
  const tainted = taintedNames(owner, aliases);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) {
      return;
    }
    if (ts.isCallExpression(node) && isChokepointCall(node, aliases) && !isDiscarded(node) && !ts.isVariableDeclaration(node.parent)) {
      found = true;
      return;
    }
    if ((ts.isIfStatement(node) && mentionsDecision(node.expression, tainted, aliases)) || (ts.isConditionalExpression(node) && mentionsDecision(node.condition, tainted, aliases))) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(owner);
  return found;
}

/** Whether a write site is covered. A status call must be controlled by a decision (the per-site rule); other sites are covered when their function decides at all. A write outside any function is never covered. */
function isCovered(site: Site, aliases: ReadonlyMap<string, string>): boolean {
  if (ts.isSourceFile(site.owner)) {
    return false;
  }
  if (site.kind === "status-call") {
    return isControlled(site.node, site.owner, taintedNames(site.owner, aliases), aliases);
  }
  return ownerDecides(decisionScope(site.owner), aliases);
}

/** The function whose body holds the decision for a write in `owner`: an anonymous closure (a transaction callback) takes its decision from the named function around it. */
function decisionScope(owner: ts.Node): ts.Node {
  for (let current: ts.Node | undefined = owner; current !== undefined; current = current.parent) {
    if (ts.isFunctionLike(current) && functionName(current) !== undefined) {
      return current;
    }
  }
  return owner;
}




/** Every write site in one parsed file, with each callee resolved through `aliases`. */
function collectSites(sf: ts.SourceFile, file: string, aliases: ReadonlyMap<string, string>): Site[] {
  const sites: Site[] = [];
  const sqlParts = new Set<ts.Node>();
  const consts = new Map<string, ts.Expression>();
  const bindConsts = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      consts.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, bindConsts);
  };
  bindConsts(sf);
  const add = (node: ts.Node, kind: SiteKind): void => {
    const owner = owningFunction(node);
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    sites.push({ file, line, fn: nameOf(owner), kind, owner, node });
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
    if (isSqlCandidate(node, consts)) {
      if (writesScreenedSql(joinedSql(node, sqlParts, consts))) {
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

/** Whether a node is the outermost `+` chain, template or `[...].join(sep)` of a string: the unit a SQL write is judged on. */
function isSqlCandidate(node: ts.Node, consts: ReadonlyMap<string, ts.Expression>): boolean {
  const plus = ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
  return (plus || ts.isTemplateExpression(node) || joinedArray(node, consts) !== undefined) && !isPlusOperand(node);
}

/** The array a `[...].join(sep)` or `parts.join(sep)` call joins (a const identifier is read through its initializer), or undefined for any other node. */
function joinedArray(node: ts.Node, consts: ReadonlyMap<string, ts.Expression>): ts.ArrayLiteralExpression | undefined {
  if (!ts.isCallExpression(node)) {
    return undefined;
  }
  const callee = node.expression;
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "join") {
    return undefined;
  }
  const joined = ts.isIdentifier(callee.expression) ? consts.get(callee.expression.text) : callee.expression;
  return joined !== undefined && ts.isArrayLiteralExpression(joined) ? joined : undefined;
}

/** Whether a node is an operand of a `+` chain, so the chain's outermost node judges it. */
function isPlusOperand(node: ts.Node): boolean {
  return ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken;
}

/** Chains of const-to-const reads deeper than this are cut off as a PLACEHOLDER, so a self-referencing const cannot loop the scan. */
const MAX_CONST_DEPTH = 16;

/** The text of a `+` chain, template or `[...].join(sep)` with each non-literal part shown as PLACEHOLDER. An identifier bound in the file to a string is read through its initializer (`const head = "UPDATE facts "`). Every string literal it reads is recorded, so the scan does not judge it again alone. */
function joinedSql(node: ts.Node, literals: Set<ts.Node>, consts: ReadonlyMap<string, ts.Expression>, depth = 0): string {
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
    return joinedSql(node.left, literals, consts, depth) + joinedSql(node.right, literals, consts, depth);
  }
  const array = joinedArray(node, consts);
  if (array !== undefined && ts.isCallExpression(node)) {
    const separator = node.arguments.length === 0 ? "," : (stringValue(node.arguments[0]) ?? PLACEHOLDER);
    return array.elements.map((element) => joinedSql(element, literals, consts, depth)).join(separator);
  }
  if (ts.isIdentifier(node) && depth < MAX_CONST_DEPTH) {
    const bound = consts.get(node.text);
    return bound === undefined ? PLACEHOLDER : joinedSql(bound, literals, consts, depth + 1);
  }
  return PLACEHOLDER;
}

/** The guard's verdict on one file: each uncovered site (its function calls no chokepoint predicate) is counted by `file::function::kind`, and a count that differs from `allowed` is reported, so a new site in a listed function and a removed site both fail. */
function offendersIn(source: string, file: string, allowed: ReadonlyMap<string, number>): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const aliases = aliasesOf(sf);
  const uncovered = collectSites(sf, file, aliases).filter((site) => !isCovered(site, aliases));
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

  it("every allow-list reason cites code by file::symbol, never by a line number", () => {
    expect(ALLOW_LIST.filter((entry) => /\.ts:\d/.test(entry.reason)).map((entry) => entry.site)).toEqual([]);
  });

  it("every file::symbol cite in an allow-list reason names a declaration in that src file", () => {
    expect(ALLOW_LIST.flatMap((entry) => missingCites(entry.reason))).toEqual([]);
  });

  it("a planted cite to a symbol the file does not declare is reported", () => {
    expect(missingCites("see storage.ts::noSuchSymbolHere and storage.ts::updateFact")).toEqual(["storage.ts::noSuchSymbolHere"]);
  });

  it("every CHOKEPOINT_CALLS name is declared in a src file, so a rename cannot blind the guard", () => {
    const declared = new Set(sourceFiles().flatMap((path) => [...declaredNamesIn(path)]));
    expect([...CHOKEPOINT_CALLS].filter((name) => !declared.has(name))).toEqual([]);
  });
});

/** The names each src file declares, parsed once per file. */
const DECLARED_BY_PATH = new Map<string, ReadonlySet<string>>();

function declaredNamesIn(path: string): ReadonlySet<string> {
  const cached = DECLARED_BY_PATH.get(path);
  if (cached !== undefined) {
    return cached;
  }
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    const name = declaredName(node);
    if (name !== undefined) {
      names.add(name);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true));
  DECLARED_BY_PATH.set(path, names);
  return names;
}

/** The `file.ts::symbol` cites in a reason that do not resolve to a declaration in the cited src file. */
function missingCites(reason: string): string[] {
  const missing: string[] = [];
  for (const match of reason.matchAll(/([\w-]+\.ts)::(\w+)/g)) {
    const cite = match[0];
    const path = sourceFiles().find((candidate) => basename(candidate) === match[1]);
    if (path === undefined || !declaredNamesIn(path).has(match[2] ?? "")) {
      missing.push(cite);
    }
  }
  return missing;
}

/** Negative controls: each shape the guard claims to see is caught, and each shape it claims to clear is not. `bites` is the offender count. */
const FIXTURES: readonly { readonly label: string; readonly source: string; readonly bites: number }[] = [
  { label: "an unscreened active status write", source: 'function bad(db: Db) { setFactStatus(db, "id", "active"); }', bites: 1 },
  { label: "the same write behind holdReasonFor", source: 'function good(db: Db, f: Fact) { if (holdReasonFor(f) !== null) return; setFactStatus(db, "id", "active"); }', bites: 0 },
  { label: "a status write consuming liveStatusFor", source: 'function go(db: Db, f: Fact) { const landed = liveStatusFor(f, "active"); setFactStatus(db, f.id, landed); }', bites: 0 },
  { label: "a literal status write beside an unused liveStatusFor", source: 'function go(db: Db, f: Fact) { liveStatusFor(f, "active"); setFactStatus(db, f.id, "active"); }', bites: 1 },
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
  { label: "a revive arrow in an object literal beside a screen in the file", source: 'export const ops = { revive: (db: Db, id: string) => setFactStatus(db, id, "active") };\nfunction screen(f: Fact) { return holdReasonFor(f); }', bites: 1 },
  { label: "a class-field arrow with a status write beside a screen", source: 'class Ops { revive = (db: Db, id: string) => setFactStatus(db, id, "active"); }\nfunction screen(f: Fact) { return holdReasonFor(f); }', bites: 1 },
  { label: "an aliased status setter", source: 'import { setFactStatus as activate } from "./storage.js";\nfunction go(db: Db, id: string) { activate(db, id, "active"); }\nfunction screen(f: Fact) { return holdReasonFor(f); }', bites: 1 },
  { label: "a screen result discarded with void", source: 'function drop(db: Db, f: Fact) { void holdReasonFor(f); setFactStatus(db, f.id, "active"); }', bites: 1 },
  { label: "a screen result left as a bare statement", source: 'function drop(db: Db, f: Fact) { holdReasonFor(f); setFactStatus(db, f.id, "active"); }', bites: 1 },
  { label: "a status write that calls no screen", source: 'function lift(db: Db, id: string) { setFactStatus(db, id, "active"); }', bites: 1 },
  { label: "a quoted-table raw SQL status write", source: 'function raw(db: Db) { db.prepare(\'UPDATE "facts" SET status = ? WHERE id = ?\'); }', bites: 1 },
  { label: "a concatenated raw SQL status write", source: 'function raw(db: Db) { db.prepare("UPDATE facts " + "SET status = ? WHERE id = ?"); }', bites: 1 },
  { label: "a computed-column raw SQL write", source: 'function raw(db: Db, col: string) { db.prepare(`UPDATE facts SET ${col} = ?`); }', bites: 1 },
  { label: "an INSERT OR REPLACE into facts", source: 'function seed(db: Db) { db.prepare("INSERT OR REPLACE INTO facts (id, status) VALUES (?, ?)"); }', bites: 1 },
  { label: "an updateFact subject write", source: 'function edit(db: Db, s: string) { updateFact(db, "id", { subject: s }); }', bites: 1 },
  { label: "an updateFact value write", source: 'function edit(db: Db, v: string) { updateFact(db, "id", { value: v }); }', bites: 1 },
  { label: "a const SQL head joined to a literal", source: 'function raw(db: Db) { const head = "UPDATE facts "; db.prepare(head + "SET status = ? WHERE id = ?"); }', bites: 1 },
  { label: "an array of SQL parts joined", source: 'function raw(db: Db) { db.prepare(["UPDATE facts", "SET status = ? WHERE id = ?"].join(" ")); }', bites: 1 },
  { label: "a memo-wrapped arrow revive beside a screen", source: 'export const lift = memo((db: Db, id: string) => setFactStatus(db, id, "active"));\nfunction screen(f: Fact) { return holdReasonFor(f); }', bites: 1 },
  { label: "a screen result read by an unrelated branch", source: 'function drop(db: Db, f: Fact) { const hold = holdReasonFor(f); if (hold) log(); setFactStatus(db, f.id, "active"); }', bites: 1 },
  { label: "a write inside a branch on the screen result", source: 'function good(db: Db, f: Fact) { if (!holdReasonFor(f)) setFactStatus(db, f.id, "active"); }', bites: 0 },
  { label: "a status argument computed from the screen result", source: 'function good(db: Db, f: Fact) { const hold = holdReasonFor(f); setFactStatus(db, f.id, hold === null ? "active" : "pending"); }', bites: 0 },
  { label: "a status write under a disjunction with a held result", source: 'function revive(db: Db, f: Fact, force: boolean) { const hold = holdReasonFor(f); if (force || hold === null) setFactStatus(db, f.id, "active"); }', bites: 1 },
  { label: "a status write under a clear result and a dry-run guard", source: 'function revive(db: Db, f: Fact, dryRun: boolean) { const hold = holdReasonFor(f); if (hold === null && !dryRun) setFactStatus(db, f.id, "active"); }', bites: 0 },
  { label: "a SQL write from an array const joined by join", source: 'function raw(db: Db) { const parts = ["UPDATE facts", "SET status = ? WHERE id = ?"]; db.prepare(parts.join(" ")); }', bites: 1 },
  { label: "the array-const SQL write under a clear result", source: 'function raw(db: Db, f: Fact, dryRun: boolean) { const hold = holdReasonFor(f); const parts = ["UPDATE facts", "SET status = ? WHERE id = ?"]; if (hold === null && !dryRun) db.prepare(parts.join(" ")); }', bites: 0 },
  { label: "a raw SQL write to source_ref", source: 'function raw(db: Db) { db.prepare("UPDATE facts SET source_ref = ? WHERE id = ?"); }', bites: 1 },
  { label: "a source_ref write under a clear result", source: 'function raw(db: Db, f: Fact, dryRun: boolean) { const hold = holdReasonFor(f); if (hold === null && !dryRun) db.prepare("UPDATE facts SET source_ref = ? WHERE id = ?"); }', bites: 0 },
  { label: "an updateFact patch with a sourceRef key", source: 'function edit(db: Db, ref: string) { updateFact(db, "id", { sourceRef: ref }); }', bites: 1 },
  { label: "an updateFact sourceRef patch under a clear result", source: 'function edit(db: Db, f: Fact, ref: string, dryRun: boolean) { const hold = holdReasonFor(f); if (hold === null && !dryRun) updateFact(db, "id", { sourceRef: ref }); }', bites: 0 },
  { label: "a status write after an exit on a conjunction with a held result", source: 'function exitOnHold(db: Db, f: Fact, extra: boolean) { const hold = holdReasonFor(f); if (hold !== null && extra) return; setFactStatus(db, f.id, "active"); }', bites: 1 },
  { label: "a status write after an exit on a disjunction with a held result", source: 'function exitOnHold(db: Db, f: Fact, extra: boolean) { const hold = holdReasonFor(f); if (hold !== null || extra) return; setFactStatus(db, f.id, "active"); }', bites: 0 },
  { label: "a status write in an else arm that runs on a clear result", source: 'function revive(db: Db, f: Fact) { const hold = holdReasonFor(f); if (hold === null) {} else { setFactStatus(db, f.id, "active"); } }', bites: 1 },
  { label: "a status write in an else arm that runs only on a clear result", source: 'function revive(db: Db, f: Fact) { const hold = holdReasonFor(f); if (hold !== null) {} else { setFactStatus(db, f.id, "active"); } }', bites: 0 },
  { label: "a status write in a then arm that runs on a held result", source: 'function revive(db: Db, f: Fact) { const hold = holdReasonFor(f); if (hold !== null) setFactStatus(db, f.id, "active"); }', bites: 1 },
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
