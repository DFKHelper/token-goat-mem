/** Source guard: no test calls process.kill itself; it goes through support/processes.ts. */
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

/** The raw kill accesses in one source text, each located by its line. */
function rawKillSites(file: string, text: string): Finding[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const lines = text.split("\n");
  const found: Finding[] = [];
  walk(sf, (node) => {
    if (isRawKillAccess(node, sf)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      found.push({ file, line, lineText: (lines[line - 1] ?? "").trim() });
    }
  });
  return found;
}

describe("raw process.kill guard", () => {
  it("finds no raw process.kill outside support/processes.ts", () => {
    const sources = tsFiles(TESTS_DIR)
      .map((full) => ({ file: relative(TESTS_DIR, full).split(sep).join("/"), full }))
      .filter(({ file }) => file !== HELPER && !file.startsWith(GUARDS_DIR));
    expect(sources.length).toBeGreaterThan(0);
    const findings = sources
      .flatMap(({ file, full }) => rawKillSites(file, readFileSync(full, "utf8")))
      .filter((finding) => !ALLOWED_SITES.has(`${finding.file}:${String(finding.line)}`))
      .map((finding) => `${finding.file}:${String(finding.line)} ${finding.lineText}`);
    expect(findings).toEqual([]);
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
