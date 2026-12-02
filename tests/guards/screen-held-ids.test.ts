/** Ruling 67: each production retrieve() / selectVerifiedFacts() call passes screenHeldIds (AST scan). */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src");
const GUARDED_CALLEES: ReadonlySet<string> = new Set(["retrieve", "selectVerifiedFacts"]);
const SET_NAME = "screenHeldIds";

function sourceFiles(dir: string): string[] {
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

/** True when the subtree names the set: a shorthand or keyed property, or any identifier reference. */
function namesSet(node: ts.Node): boolean {
  let found = false;
  const visit = (child: ts.Node): void => {
    if (ts.isIdentifier(child) && child.text === SET_NAME) {
      found = true;
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

/** retrieve() carries the set in its options (second) argument; selectVerifiedFacts() in any argument. */
function carriesSet(call: ts.CallExpression, declarations: ReadonlyMap<string, readonly ts.Expression[]>): boolean {
  const argsToCheck = calleeName(call) === "retrieve" ? call.arguments.slice(1, 2) : call.arguments;
  return argsToCheck.some((arg) => {
    if (namesSet(arg)) {
      return true;
    }
    if (!ts.isIdentifier(arg)) {
      return false;
    }
    const initializers = declarations.get(arg.text) ?? [];
    return initializers.length > 0 && initializers.every((initializer) => namesSet(initializer));
  });
}

/** Returns file:line for each guarded call in the text that does not carry the set. */
function uncarriedCalls(fileName: string, text: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const declarations = new Map<string, ts.Expression[]>();
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      declarations.set(node.name.text, [...(declarations.get(node.name.text) ?? []), node.initializer]);
    }
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      if (name !== undefined && GUARDED_CALLEES.has(name)) {
        calls.push(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls
    .filter((call) => !carriesSet(call, declarations))
    .map((call) => `${fileName}:${source.getLineAndCharacterOfPosition(call.getStart(source)).line + 1}`);
}

describe("every production retrieve() and selectVerifiedFacts() call passes screenHeldIds", () => {
  it("no src/ call site omits the set (a lapsed screen hold must never reinstate as active)", () => {
    const violations = sourceFiles(SRC_DIR).flatMap((file) =>
      uncarriedCalls(relative(SRC_DIR, file), readFileSync(file, "utf8"))
    );
    expect(violations).toEqual([]);
  });

  it("the scanner flags each omitted call shape and passes each carried one", () => {
    const omitted = [
      `retrieve(facts, { query: "" });`,
      `const opts = { query: "" };\nretrieve(facts, opts);`,
      `retrieve(facts, { ...base });`,
      `obj.retrieve(facts, { query: "" });`,
      `selectVerifiedFacts(facts, root);`,
    ];
    const carried = [
      `retrieve(facts, { query: "", screenHeldIds: ids });`,
      `const opts = { screenHeldIds };\nretrieve(facts, opts);`,
      `selectVerifiedFacts(facts, root, undefined, store, { screenHeldIds: ids });`,
      `// retrieve(facts, { query: "" });`,
      `const note = "selectVerifiedFacts(facts, root)";`,
    ];
    for (const text of omitted) {
      expect(uncarriedCalls("probe.ts", text), text).toHaveLength(1);
    }
    for (const text of carried) {
      expect(uncarriedCalls("probe.ts", text), text).toEqual([]);
    }
  });
});
