/** Source guard: no test calls process.kill or taskkill itself; both go through support/processes.ts. */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const TESTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const HELPER = "support/processes.ts";
const GUARDS_DIR = "guards/";
/** No exemptions: every raw call moves into the shared helper. Keys are `file:line`. */
const ALLOWED_SITES: ReadonlySet<string> = new Set<string>();
/** Matches the object `process`, or a member path ending in `.process` such as `globalThis.process`. */
const PROCESS_OBJECT = /(^|\.)process$/u;

interface Finding {
  readonly file: string;
  readonly line: number;
  readonly lineText: string;
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

/** Every `.ts` file under `dir`, recursively. */
function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      return tsFiles(full);
    }
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

/** Whether `node` reads `kill` off the process object: a call, a bare reference or a computed key. */
function isRawKillAccess(node: ts.Node, sf: ts.SourceFile): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text === "kill" && PROCESS_OBJECT.test(node.expression.getText(sf));
  }
  if (ts.isElementAccessExpression(node) && PROCESS_OBJECT.test(node.expression.getText(sf))) {
    // A computed key that is not a plain "kill" literal could name it, so it is flagged too.
    return !ts.isStringLiteral(node.argumentExpression) || node.argumentExpression.text === "kill";
  }
  return false;
}

/** The nodes in one source text that `matches`, each located by its line. */
function findSites(
  file: string,
  text: string,
  matches: (node: ts.Node, sf: ts.SourceFile) => boolean,
): Finding[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const lines = text.split("\n");
  const found: Finding[] = [];
  walk(sf, (node) => {
    if (matches(node, sf)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      found.push({ file, line, lineText: (lines[line - 1] ?? "").trim() });
    }
  });
  return found;
}

/** The raw kill accesses in one source text, each located by its line. */
function rawKillSites(file: string, text: string): Finding[] {
  return findSites(file, text, isRawKillAccess);
}

/** Spawn and exec entry points whose first argument is the program or the command line. */
const SPAWN_CALLEES: ReadonlySet<string> = new Set([
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
]);
/** Matches the taskkill program name in any case, bare or inside a command line. */
const TASKKILL_TEXT = /taskkill/iu;

/** Literal text an argument spells out: a string or a template's fixed parts; undefined when computed. */
function literalText(node: ts.Expression | undefined): string | undefined {
  if (node === undefined) {
    return undefined;
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join("");
  }
  return undefined;
}

/** The callee's name for `f()` and `obj.f()`; undefined for any other callee shape. */
function calleeName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) {
    return expression.text;
  }
  if (ts.isPropertyAccessExpression(expression)) {
    return expression.name.text;
  }
  return undefined;
}

/** Whether `node` is a spawn or exec whose first argument literally names taskkill. */
function isRawTaskkillCall(node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) {
    return false;
  }
  const callee = calleeName(node.expression);
  if (callee === undefined || !SPAWN_CALLEES.has(callee)) {
    return false;
  }
  const command = literalText(node.arguments[0]);
  return command !== undefined && TASKKILL_TEXT.test(command);
}

/** The raw taskkill spawns and execs in one source text, each located by its line. */
function rawTaskkillSites(file: string, text: string): Finding[] {
  return findSites(file, text, isRawTaskkillCall);
}

interface TestSource {
  readonly file: string;
  readonly full: string;
}

type SiteFinder = (file: string, text: string) => Finding[];

/** Every test source except the shared helper, with its path relative to the tests directory. */
function testSources(): TestSource[] {
  return tsFiles(TESTS_DIR)
    .map((full) => ({ file: relative(TESTS_DIR, full).split(sep).join("/"), full }))
    .filter(({ file }) => file !== HELPER);
}

/** The findings of `sitesIn` across `sources` that are not allowlisted, as `file:line text` strings. */
function unallowed(sources: TestSource[], sitesIn: SiteFinder): string[] {
  return sources
    .flatMap(({ file, full }) => sitesIn(file, readFileSync(full, "utf8")))
    .filter((finding) => !ALLOWED_SITES.has(`${finding.file}:${String(finding.line)}`))
    .map((finding) => `${finding.file}:${String(finding.line)} ${finding.lineText}`);
}

describe("raw process.kill guard", () => {
  it("finds no raw process.kill outside support/processes.ts", () => {
    const sources = testSources().filter(({ file }) => !file.startsWith(GUARDS_DIR));
    expect(sources.length).toBeGreaterThan(0);
    expect(unallowed(sources, rawKillSites)).toEqual([]);
  });

  it("finds no raw taskkill spawn or exec outside support/processes.ts", () => {
    const sources = testSources();
    expect(sources.length).toBeGreaterThan(0);
    expect(unallowed(sources, rawTaskkillSites)).toEqual([]);
  });

  it.each([
    { label: "a literal spawnSync", source: 'spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)]);' },
    { label: "an execSync command line", source: 'execSync("taskkill /F /PID 1");' },
    { label: "a template command line", source: "exec(`taskkill /F /IM node.exe`);" },
    { label: "an execFile in capitals", source: 'execFile("TASKKILL", ["/F"]);' },
  ])("flags $label", ({ source }) => {
    expect(rawTaskkillSites("fixture.ts", source)).not.toEqual([]);
  });

  it.each([
    { label: "a node spawn of the test runtime", source: "spawnSync(process.execPath, [script]);" },
    { label: "a taskkill name in a comment", source: "// taskkill belongs in support/processes.ts" },
    { label: "a taskkill name in a plain const", source: 'const program = "taskkill";' },
    { label: "a spawn of another program", source: 'spawnSync("git", ["status"]);' },
  ])("allows $label", ({ source }) => {
    expect(rawTaskkillSites("fixture.ts", source)).toEqual([]);
  });

  it.each([
    { label: "a liveness probe", source: "process.kill(pid, 0);" },
    { label: "a named signal", source: 'process.kill(pid, "SIGKILL");' },
    { label: "a variable signal", source: "process.kill(pid, signal);" },
    { label: "a computed string key", source: 'process["kill"](pid, 0);' },
    { label: "a computed variable key", source: "process[name](pid, 0);" },
    { label: "a bare reference", source: "const kill = process.kill;" },
    { label: "a globalThis path", source: 'globalThis.process.kill(pid, "SIGTERM");' },
    { label: "Reflect.apply", source: "Reflect.apply(process.kill, process, [pid, 0]);" },
  ])("flags $label", ({ source }) => {
    expect(rawKillSites("fixture.ts", source)).not.toEqual([]);
  });

  it.each([
    { label: "a vi.spyOn mock", source: 'vi.spyOn(process, "kill").mockImplementation(() => true);' },
    { label: "a child process kill", source: 'child.kill("SIGKILL");' },
    { label: "another process property", source: 'const argv = process["argv"];' },
    { label: "a string literal", source: 'const text = "process.kill(pid, 0)";' },
    { label: "a comment", source: "// process.kill(pid, 0) is wrapped by killIfRunning" },
  ])("allows $label", ({ source }) => {
    expect(rawKillSites("fixture.ts", source)).toEqual([]);
  });
});
