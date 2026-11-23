// HAND-DERIVED: the allow-list reasons were read off the named reader sites by hand; both column sets are parsed from source.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "..");

/** Columns `rowToFact` reads that `queryAllFacts` deliberately leaves out, each with the code that needs it. */
const ALLOWED_OMISSIONS: Readonly<Record<string, string>> = {
  embedding: "selected only when withEmbeddings is set, through the ${...} span in queryAllFacts",
  epoch: "read only by retrieval.ts's epochAfter filter, which the seam never sets",
  status_changed_at: "read only by cli.ts statusChangedAt, the review and retention clock",
  last_surfaced_at: "stamped by the seam itself; read only by storage.ts stale-supersede SQL and cli.ts export",
  terms_checked_at: "read only by storage.ts facet backfill and coverage SQL",
  sightings: "read only by cli.ts review-queue display and its sort",
  captured_host: "read only by cli.ts fact export output",
  captured_model: "read only by cli.ts fact export output",
  captured_project: "read only by cli.ts fact export output",
};

/** The body of one top-level function, from its signature to the first closing brace at column zero. */
function functionBody(source: string, name: string): string {
  const start = source.indexOf(`function ${name}(`);
  expect(start, `${name} is not declared`).toBeGreaterThanOrEqual(0);
  const end = source.indexOf("\n}", start);
  expect(end, `${name} has no closing brace at column zero`).toBeGreaterThan(start);
  return source.slice(start, end + 2);
}

/** Every column `rowToFact` reads from its row argument. */
function readColumns(body: string): string[] {
  const names = Array.from(body.matchAll(/\brow\.(\w+)/g), (match) => match[1] ?? "");
  return [...new Set(names.filter((name) => name !== ""))];
}

/** Every column in the SELECT list of `queryAllFacts`. Whole-line comments and `${...}` spans are dropped first. */
function selectedColumns(body: string): string[] {
  const sql = body
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n")
    .replace(/\$\{[^}]*\}/g, " ");
  const list = /SELECT\s+([\s\S]*?)\s+FROM\s+facts\b/.exec(sql)?.[1] ?? "";
  expect(list, "queryAllFacts has no SELECT ... FROM facts").not.toBe("");
  return list
    .split(",")
    .map((item) => item.trim().split(/\s+/)[0] ?? "")
    .filter((name) => name !== "");
}

describe("integration seam SELECT covers the columns rowToFact reads", () => {
  const storageSource = readFileSync(join(REPO_ROOT, "src", "storage.ts"), "utf8");
  const seamSource = readFileSync(join(REPO_ROOT, "src", "integration-seam.ts"), "utf8");

  it("derives non-empty column sets from both sources", () => {
    const read = readColumns(functionBody(storageSource, "rowToFact"));
    const selected = selectedColumns(functionBody(seamSource, "queryAllFacts"));
    expect(read, "rowToFact reads no row columns").toEqual(expect.arrayContaining(["id", "status"]));
    expect(selected, "queryAllFacts selects no columns").toEqual(expect.arrayContaining(["id", "status"]));
  });

  it("selects every column rowToFact reads, apart from the named omissions", () => {
    const read = readColumns(functionBody(storageSource, "rowToFact"));
    const selected = new Set(selectedColumns(functionBody(seamSource, "queryAllFacts")));
    const missing = read.filter((column) => !selected.has(column) && !Object.hasOwn(ALLOWED_OMISSIONS, column));
    expect(missing, "queryAllFacts does not select these columns that rowToFact reads").toEqual([]);
  });

  it("keeps every allow-list entry a column that rowToFact still reads", () => {
    const read = new Set(readColumns(functionBody(storageSource, "rowToFact")));
    const stale = Object.keys(ALLOWED_OMISSIONS).filter((column) => !read.has(column));
    expect(stale, "allow-list names columns rowToFact no longer reads").toEqual([]);
  });
});
