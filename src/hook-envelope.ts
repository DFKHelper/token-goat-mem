/** Parsing for the JSON envelope a coding tool's hook hands `mem recall --hook-stdin` on stdin. Claude Code delivers every hook's input as one JSON object on stdin (not env vars). `session_id` is a common field present on every event; a `UserPromptSubmit` hook additionally carries the submitted text in `prompt` (hooks reference, "UserPromptSubmit input"). Other tools, and the plugin-authoring guide's own `$USER_PROMPT` naming, suggest `user_prompt`, so a short ordered probe list is used rather than one hard-coded key. Everything here fails open. A hook that exits non-zero, or prints a parse error into an agent's context, is worse than a hook that returns unranked facts -- so an unexpected shape, a truncated pipe, or a non-string field degrades to "no query / no session", never to an error. */

import { isAbsolute } from "node:path";

/** Keys probed, in order, for the submitted prompt text; the first non-empty string wins. */
export const HOOK_PROMPT_KEYS: readonly string[] = ["prompt", "user_prompt", "message"];

/** Key carrying the hook's session identifier. */
export const HOOK_SESSION_KEY = "session_id";

/** Key carrying the path to the session transcript. Present on Claude Code's `Stop` envelope, which carries no `prompt` -- the turn is already over. The transcript is the only thing a Stop hook gets that says what was said, so it is what `mem scan-session` reads. */
export const HOOK_TRANSCRIPT_KEY = "transcript_path";

/** Key Claude Code sets to `true` on a `Stop` envelope when the agent is already continuing because a Stop hook blocked. A Stop hook that blocks again on it never lets the session end, so `mem reflect` stands down whenever it is set. */
export const HOOK_STOP_ACTIVE_KEY = "stop_hook_active";

export interface HookEnvelope {
  /** Session identifier, when the envelope carried a non-empty string under `session_id`. */
  readonly sessionId?: string;
  /** Submitted prompt text, when one of {@link HOOK_PROMPT_KEYS} held a non-empty string. */
  readonly prompt?: string;
  /** Session transcript path, when the envelope carried a non-empty string under `transcript_path`. */
  readonly transcriptPath?: string;
  /** Whether a Stop hook already continued this agent, when the envelope carried a real boolean under `stop_hook_active`. */
  readonly stopHookActive?: boolean;
  /** The working directory the host reported, when the envelope carried an absolute path under `cwd` (a relative one is ignored, as if absent); `mem hook` falls back to it when `CLAUDE_PROJECT_DIR` is unset. */
  readonly cwd?: string;
  /** The active model id, when a `SessionStart` envelope carried a non-empty string under `model`. Absent for every other event. */
  readonly model?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** Extracts the session id and prompt from raw stdin text. Never throws: anything that is not a JSON object with the expected string fields yields an envelope with the corresponding field absent. */
export function parseHookEnvelope(raw: string): HookEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const record = parsed as Record<string, unknown>;
  const sessionId = nonEmptyString(record[HOOK_SESSION_KEY]);
  let prompt: string | undefined;
  for (const key of HOOK_PROMPT_KEYS) {
    prompt = nonEmptyString(record[key]);
    if (prompt !== undefined) {
      break;
    }
  }
  const transcriptPath = nonEmptyString(record[HOOK_TRANSCRIPT_KEY]);
  const stopHookActive = record[HOOK_STOP_ACTIVE_KEY];
  const reportedCwd = nonEmptyString(record["cwd"]);
  const cwd = reportedCwd !== undefined && isAbsolute(reportedCwd) ? reportedCwd : undefined;
  // Claude Code documents `model` on a SessionStart payload only, and even there it can be omitted (https://code.claude.com/docs/en/hooks.md, "SessionStart input", read 2026-11-22). Any other event's `model` key is not that field, so it is ignored.
  const model = record["hook_event_name"] === "SessionStart" ? nonEmptyString(record["model"]) : undefined;
  return {
    ...(model !== undefined ? { model: model.trim() } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(transcriptPath !== undefined ? { transcriptPath } : {}),
    ...(typeof stopHookActive === "boolean" ? { stopHookActive } : {}),
  };
}

/** Upper bound on how long `--hook-stdin` waits for stdin to close before giving up on it. */
export const HOOK_STDIN_TIMEOUT_MS = 1000;

/** Reads all of `stream` as UTF-8, resolving to the empty string when the stream is a TTY (nothing was piped), when it errors, or when it has not ended within `timeoutMs` -- a hook host always writes the envelope and closes the pipe promptly, so a stall means there is no envelope coming and the recall should proceed without one rather than hang the host. */
export function readStreamWithTimeout(
  stream: NodeJS.ReadStream,
  timeoutMs: number = HOOK_STDIN_TIMEOUT_MS
): Promise<string> {
  if (stream.isTTY === true) {
    return Promise.resolve("");
  }
  return new Promise<string>((resolve) => {
    const chunks: string[] = [];
    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      stream.removeListener("data", onData);
      stream.removeListener("end", finish);
      stream.removeListener("error", finish);
      stream.removeListener("close", finish);
      // Leave the stream paused so a still-open pipe cannot keep the process alive.
      stream.pause();
      resolve(chunks.join(""));
    };
    const onData = (chunk: Buffer | string): void => {
      chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    };
    const timer = setTimeout(finish, timeoutMs);
    stream.setEncoding("utf8");
    stream.on("data", onData);
    stream.once("end", finish);
    stream.once("error", finish);
    stream.once("close", finish);
    stream.resume();
  });
}

let primedStdin: string | undefined;

/** Hands the next `readHookEnvelope` call stdin text something already consumed: `mem hook` reads stdin once to find the host's `cwd`, then dispatches to a handler that reads the envelope itself, and a pipe cannot be read twice. */
export function primeHookStdin(raw: string): void {
  primedStdin = raw;
}

/** `--hook-stdin`: the hook envelope from stdin, or an empty envelope when stdin is a TTY, unreadable, not JSON, or simply slow to close. Never throws -- see this module's header for why a hook that errors is worse than one that returns unranked facts. */
export async function readHookEnvelope(): Promise<HookEnvelope> {
  try {
    if (primedStdin !== undefined) {
      const raw = primedStdin;
      primedStdin = undefined;
      return parseHookEnvelope(raw);
    }
    return parseHookEnvelope(await readStreamWithTimeout(process.stdin));
  } catch {
    return {};
  }
}
