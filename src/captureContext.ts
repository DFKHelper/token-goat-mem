/** Where a fact was captured: the host that ran the capture, the model behind it, and the project it was captured in. Stored on `facts.captured_*` and read back by the "held in N projects / M hosts" display. Every field is `null` when it cannot be established, never a guess: a wrong value misstates how widely a rule holds, a null only withholds a claim. */

import { resolve } from "node:path";
import { resolveProjectIdentity } from "./projectIdentity.js";
import { checkCapturedHost } from "./storedValues.js";

export interface CaptureContext {
  readonly host: string | null;
  readonly model: string | null;
  readonly project: string | null;
}

/** The `TOOL_NAMES` member (src/wiring.ts) for Claude Code; tests/captureContext.test.ts pins that this stays one of them. */
export const CLAUDE_CODE_HOST = "claude-code";

/** The host this process runs under, or `null`. Only Claude Code is recognised: it documents `CLAUDECODE=1` in every subprocess it spawns, Bash tool and hook commands included (https://code.claude.com/docs/en/env-vars.md, read 2026-11-22). No marker for the other `TOOL_NAMES` hosts was read, so those captures store `null` rather than a guess. */
export function detectCaptureHost(env: NodeJS.ProcessEnv = process.env): string | null {
  return env["CLAUDECODE"] === "1" ? CLAUDE_CODE_HOST : null;
}

/** The project a capture rooted at `root` belongs to: the identity the scope code uses (`resolveScopeRepo`), and when none is available (no repository, no remote) the resolved root path, which is what scope comparison falls back to in that case. */
export function captureProjectFor(root: string): string {
  return resolveProjectIdentity(root) ?? resolve(root);
}

/** Builds a capture's context. `host` is explicit when the caller named it (`--host`) or read it from a real payload field: a name on the `TOOL_NAMES` list is stored, anything else stores `null` and never the raw string, and neither falls back to the environment, since an explicit value is the caller's own statement (a Copilot terminal can inherit `CLAUDECODE=1`). Without an explicit host it falls back to {@link detectCaptureHost}. `model` is explicit only when the caller read it from a real payload field and never falls back to anything: no mem command receives one. */
export function resolveCaptureContext(root: string, explicit: { readonly host?: string; readonly model?: string } = {}, env: NodeJS.ProcessEnv = process.env): CaptureContext {
  const nonEmpty = (value: string | undefined): string | null => (value !== undefined && value.trim().length > 0 ? value.trim() : null);
  const named = nonEmpty(explicit.host);
  const checked = named === null ? null : checkCapturedHost(named);
  return {
    host: named === null ? detectCaptureHost(env) : checked?.ok === true ? checked.value : null,
    model: nonEmpty(explicit.model),
    project: captureProjectFor(root),
  };
}
