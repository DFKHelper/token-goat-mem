// HAND-DERIVED: the allow-list reason was read off the named reader site by hand; the rowToFact column set is parsed from source.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { FACT_COLUMNS } from "../src/storage.js";

const REPO_ROOT = join(import.meta.dirname, "..");

/** Columns `rowToFact` reads that `queryAllFacts` deliberately leaves out, each with the code that needs it. */
const ALLOWED_OMISSIONS: Readonly<Record<string, string>> = {
  embedding: "appended by queryAllFacts only when withEmbeddings is set, so the hook path never pulls the blob",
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

/** Every column in the shared SELECT list that `queryAllFacts` and every other full-row reader use. */
function selectedColumns(): string[] {
  return FACT_COLUMNS.split(",").map((item) => item.trim());
}

describe("integration seam SELECT covers the columns rowToFact reads", () => {
  const storageSource = readFileSync(join(REPO_ROOT, "src", "storage.ts"), "utf8");
  const seamSource = readFileSync(join(REPO_ROOT, "src", "integration-seam.ts"), "utf8");

  it("derives non-empty column sets from both sources", () => {
    const read = readColumns(functionBody(storageSource, "rowToFact"));
    expect(read, "rowToFact reads no row columns").toEqual(expect.arrayContaining(["id", "status"]));
    expect(selectedColumns(), "FACT_COLUMNS names no columns").toEqual(expect.arrayContaining(["id", "status"]));
  });

  it("queryAllFacts selects through the shared FACT_COLUMNS list", () => {
    expect(seamSource, "queryAllFacts does not select FACT_COLUMNS, so its projection can drift from rowToFact").toContain("${FACT_COLUMNS}");
  });

  it("selects every column rowToFact reads, apart from the named omissions", () => {
    const read = readColumns(functionBody(storageSource, "rowToFact"));
    const selected = new Set(selectedColumns());
    const missing = read.filter((column) => !selected.has(column) && !Object.hasOwn(ALLOWED_OMISSIONS, column));
    expect(missing, "FACT_COLUMNS does not select these columns that rowToFact reads").toEqual([]);
  });

  it("keeps every allow-list entry a column that rowToFact still reads", () => {
    const read = new Set(readColumns(functionBody(storageSource, "rowToFact")));
    const stale = Object.keys(ALLOWED_OMISSIONS).filter((column) => !read.has(column));
    expect(stale, "allow-list names columns rowToFact no longer reads").toEqual([]);
  });
});
