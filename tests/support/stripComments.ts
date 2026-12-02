/** Blanks comments outside string literals, so a // or block-comment marker inside a string hides no code. */
const COMMENT_OR_LITERAL = /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu;

/** Blanks comments outside string literals for every source-scan guard: the one shared stripper. */
export function stripComments(source: string): string {
  return source.replace(COMMENT_OR_LITERAL, (match: string, literal: string | undefined) => literal ?? " ");
}
