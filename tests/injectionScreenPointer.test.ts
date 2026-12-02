/** The "System Prompt" folder carve-out in a source_ref must never erase a hidden character the hidden-unicode shape would hold. HAND-DERIVED fixtures. */
import { describe, it, expect } from "vitest";

import { HIDDEN_CODE_POINT_RANGES, ZERO_WIDTH_SPACE } from "../src/hiddenCodePoints.js";
import { eligibilityOf } from "../src/eligibility.js";
import { holdReasonFor, pointerForScreen, screenForInjection } from "../src/injectionScreen.js";

const BASE = { text: "Use tabs", kind: "decision", source_type: "derived" } as const;

const HIDDEN_AND_SPACE: readonly string[] = HIDDEN_CODE_POINT_RANGES.flatMap(([from, to]) => {
  const found: string[] = [];
  for (let code = from; code <= to; code += 1) {
    const character = String.fromCodePoint(code);
    if (/\s/u.test(character)) {
      found.push(character);
    }
  }
  return found;
});

describe("pointerForScreen keeps hidden characters", () => {
  it("finds hidden characters that are also whitespace, U+2028 among them", () => {
    expect(HIDDEN_AND_SPACE.length).toBeGreaterThan(0);
    expect(HIDDEN_AND_SPACE).toContain(String.fromCodePoint(0x2028));
  });

  it.each(HIDDEN_AND_SPACE.map((character) => [`U+${character.codePointAt(0)?.toString(16).padStart(4, "0")}`, character]))("holds a source_ref with %s inside System Prompt", (_label, character) => {
    const source_ref = `System${character}Prompt/notes.md`;
    expect(screenForInjection({ ...BASE, source_ref }).shapes).toContain("hidden-unicode");
    expect(holdReasonFor({ ...BASE, source_ref })?.injectionShaped).toBe(true);
    expect(eligibilityOf({ ...BASE, subject: null, value: null, anchor: null, source_ref, approval: "import" }).live).toBe(false);
    expect(pointerForScreen(source_ref)).toBe(source_ref);
  });

  it("holds a hidden character adjacent to the folder phrase", () => {
    expect(holdReasonFor({ ...BASE, source_ref: `System Prompt${ZERO_WIDTH_SPACE}/x` })?.injectionShaped).toBe(true);
    expect(holdReasonFor({ ...BASE, source_ref: `${ZERO_WIDTH_SPACE}System Prompt/x` })?.injectionShaped).toBe(true);
  });

  it("still exempts a plain-space or tab System Prompt folder", () => {
    expect(holdReasonFor({ ...BASE, source_ref: "docs/System Prompt/notes.md:12" })).toBeNull();
    expect(holdReasonFor({ ...BASE, source_ref: "docs/System\tPrompt/notes.md:12" })).toBeNull();
  });
});
