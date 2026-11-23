/** Provenance: HAND-DERIVED. The code points are U+061C, U+200E, U+200F, U+202A to U+202E and U+2066 to U+2069, the bidirectional controls of UAX #9 (Unicode Bidirectional Algorithm, Unicode 17.0), and U+2028 and U+2029, the line and paragraph separators of the Unicode Character Database (Unicode 17.0). Taken from those definitions, not from the escaping code under test. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatJson, formatJsonOrNull } from "../src/cliRuntime.js";
import { extractRememberedId, runCli } from "./support/cli.js";

const UNSAFE_CODE_POINTS: readonly number[] = [0x61c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069];

const BACKSLASH = String.fromCharCode(92);

const unicodeEscape = (code: number): string => `${BACKSLASH}u${code.toString(16).padStart(4, "0")}`;

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mem-json-escape-"));
  vi.stubEnv("TOKEN_GOAT_MEM_HOME", home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("formatJson escapes code points JSON leaves raw", () => {
  it.each(UNSAFE_CODE_POINTS.map((code) => [code.toString(16), code] as const))("U+%s is written as a JSON escape", (_hex, code) => {
    const char = String.fromCodePoint(code);
    const value = { text: `a${char}b` };
    const out = formatJsonOrNull(value);
    expect(out).not.toContain(char);
    expect(out).toContain(unicodeEscape(code));
    expect(JSON.parse(out)).toEqual(value);
  });

  it("returns an empty string value unchanged", () => {
    expect(formatJson("")).toBe(JSON.stringify("", null, 2));
  });

  it("returns undefined for a value JSON cannot encode", () => {
    expect(formatJson(undefined)).toBeUndefined();
  });

  it("leaves plain ASCII byte for byte unchanged", () => {
    const value = { text: "plain text, with tabs? no.", n: 1, nested: ["x", "y"] };
    expect(formatJson(value)).toBe(JSON.stringify(value, null, 2));
  });

  it("round-trips a literal backslash-u sequence unchanged", () => {
    const literal = `x${BACKSLASH}u202e y`;
    expect(formatJson(literal)).toBe(JSON.stringify(literal, null, 2));
    expect(JSON.parse(formatJsonOrNull(literal))).toBe(literal);
  });

  it("keeps a literal backslash-u beside a real separator intact", () => {
    const mixed = `${BACKSLASH}u2028${String.fromCodePoint(0x2028)}`;
    const out = formatJsonOrNull(mixed);
    expect(out).not.toContain(String.fromCodePoint(0x2028));
    expect(JSON.parse(out)).toBe(mixed);
  });
});

describe("--json command paths escape stored text", () => {
  const storedText = `RLO ${String.fromCodePoint(0x202e)}reversed${String.fromCodePoint(0x2028)}line`;

  it("show --json carries no raw U+202E or U+2028 and parses to the stored text", async () => {
    const id = extractRememberedId(await runCli(["remember", storedText, "--kind", "fact"]));
    const result = await runCli(["show", id, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain(String.fromCodePoint(0x202e));
    expect(result.stdout).not.toContain(String.fromCodePoint(0x2028));
    expect(result.stdout).toContain(unicodeEscape(0x202e));
    expect((JSON.parse(result.stdout) as { fact: { text: string } }).fact.text).toBe(storedText);
  });

  it("list --json carries no raw U+202E or U+2028 and parses to the stored text", async () => {
    const id = extractRememberedId(await runCli(["remember", storedText, "--kind", "fact"]));
    const result = await runCli(["list", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain(String.fromCodePoint(0x202e));
    expect(result.stdout).not.toContain(String.fromCodePoint(0x2028));
    const envelope = JSON.parse(result.stdout) as { facts: { id: string; text: string }[] };
    expect(envelope.facts.find((fact) => fact.id === id)?.text).toBe(storedText);
  });
});
