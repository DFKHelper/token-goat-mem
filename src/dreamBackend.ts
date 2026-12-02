/** Host-CLI backends for `mem dream`: headless claude or copilot runs that read their prompt from stdin. */

import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SKIP_HOOKS_ENV } from "./hookGuard.js";
import {
  DREAM_MODEL_ENV,
  DreamConfigError,
  DreamRequestError,
  dreamEndpointLabel,
  isRecord,
  readDreamConfig,
  type DreamConfig,
} from "./dream.js";
import { CMD_UNSAFE_CHARS, isSafeProbeToken, needsWindowsShell } from "./probeSpawn.js";

/** What `mem dream` sends one backend: system instructions, the user turn, and the reply budget. */
export interface DreamRequest {
  readonly system: string;
  readonly user: string;
  readonly timeoutMs: number;
}

/** Where `mem dream` sends its prompt; `name`, `provider` and `model` label the output. */
export interface DreamBackend {
  readonly name: string;
  readonly provider: string;
  readonly model: string;
  complete(request: DreamRequest): Promise<string>;
}

/** A host CLI run headless: its binary, its argv (the prompt goes on stdin), and its output labels. */
export interface HostCliSpec {
  readonly name: string;
  readonly provider: string;
  readonly model: string;
  readonly binPath: string;
  readonly args: readonly string[];
}

/** The claude model unless `TOKEN_GOAT_MEM_DREAM_MODEL` overrides it: the Haiku id. */
const CLAUDE_DEFAULT_MODEL = "claude-haiku-5-5";

/** The fixed `-p` instruction copilot gets; the system prompt and the facts arrive on stdin. */
const COPILOT_INSTRUCTION = "Follow the instructions in the piped input and reply only with the JSON it asks for.";

/** The `TOKEN_GOAT_MEM_DREAM_MODEL` override, or undefined; a value that is not a plain token is refused. */
function modelOverride(env: NodeJS.ProcessEnv): string | undefined {
  const value = env[DREAM_MODEL_ENV]?.trim();
  if (value === undefined || value === "") {
    return undefined;
  }
  if (!isSafeProbeToken(value)) {
    throw new DreamConfigError(`${DREAM_MODEL_ENV} must be a plain model name (letters, digits, dot, underscore, hyphen)`);
  }
  return value;
}

/** The `claude` host CLI run headless: no tools, no saved session, no MCP servers; the prompt is stdin. */
export function claudeSpec(binPath: string, env: NodeJS.ProcessEnv): HostCliSpec {
  const model = modelOverride(env) ?? CLAUDE_DEFAULT_MODEL;
  return {
    name: "claude",
    provider: "Anthropic",
    model,
    binPath,
    args: [
      "-p",
      "--model",
      model,
      "--tools",
      "",
      "--no-session-persistence",
      "--strict-mcp-config",
      "--safe-mode",
      "--output-format",
      "text",
    ],
  };
}

/** The `copilot` host CLI run headless; its `-p` instruction is fixed and `--model` appears only on override. */
export function copilotSpec(binPath: string, env: NodeJS.ProcessEnv): HostCliSpec {
  const override = modelOverride(env);
  return {
    name: "copilot",
    provider: "GitHub",
    model: override ?? "default",
    binPath,
    args: [
      "-p",
      COPILOT_INSTRUCTION,
      "--output-format",
      "text",
      "--no-ask-user",
      "--no-custom-instructions",
      // Facts only: no shell, file writes or URL fetches, even if the parent sets COPILOT_ALLOW_ALL.
      "--disable-builtin-mcps",
      "--deny-tool",
      "shell",
      "--deny-tool",
      "write",
      "--deny-tool",
      "url",
      ...(override === undefined ? [] : ["--model", override]),
    ],
  };
}

/** Test seam for the HTTP backend: the `fetch` it calls. */
export interface HttpBackendOptions {
  readonly fetchImpl?: typeof fetch;
}

/** Pulls the assistant's message text out of an OpenAI-compatible chat-completions body, shape-checked at every level. */
function messageContentFrom(body: unknown, label: string): string {
  if (!isRecord(body) || !Array.isArray(body["choices"])) {
    throw new DreamRequestError(`dream endpoint ${label} returned a body with no choices array`);
  }
  const first: unknown = body["choices"][0];
  if (!isRecord(first) || !isRecord(first["message"])) {
    throw new DreamRequestError(`dream endpoint ${label} returned a choice with no message`);
  }
  const content = first["message"]["content"];
  if (typeof content !== "string" || content.trim().length === 0) {
    throw new DreamRequestError(`dream endpoint ${label} returned an empty message`);
  }
  return content;
}

/** Reads a reply body as text, or null once it passes the shared reply byte cap, cancelling the reader. */
async function readReplyText(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return "";
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let next = await reader.read();
  while (!next.done) {
    bytes += next.value.byteLength;
    if (bytes > MAX_HOST_CLI_STDOUT_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(next.value);
    next = await reader.read();
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** POSTs to an OpenAI-compatible chat-completions endpoint and returns the assistant's reply text. */
export function httpBackend(config: DreamConfig, options: HttpBackendOptions = {}): DreamBackend {
  const label = dreamEndpointLabel(config.url);
  const doFetch = options.fetchImpl ?? fetch;
  return {
    name: "http",
    provider: label,
    model: config.model,
    complete: async (request) => {
      let response: Response;
      try {
        response = await doFetch(config.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(config.apiKey !== undefined ? { authorization: `Bearer ${config.apiKey}` } : {}),
          },
          body: JSON.stringify({
            model: config.model,
            // Zero temperature will not make this deterministic, but it removes the one source of variation under our control.
            temperature: 0,
            messages: [
              { role: "system", content: request.system },
              { role: "user", content: request.user },
            ],
          }),
          // A promise the caller stopped awaiting still holds a socket open, which keeps Node alive past the command's end.
          signal: AbortSignal.timeout(request.timeoutMs),
        });
      } catch (error) {
        const timedOut = error instanceof Error && error.name === "TimeoutError";
        const reason = timedOut ? `timed out after ${request.timeoutMs}ms` : "could not be reached";
        throw new DreamRequestError(`dream endpoint ${label} ${reason}`);
      }
      if (!response.ok) {
        // Status only: a failing endpoint's body routinely echoes request headers, which would leak an API key.
        try {
          await response.body?.cancel();
        } catch {
          // Best effort: the status error below is the signal the caller needs, not a failed cancel.
        }
        throw new DreamRequestError(`dream endpoint ${label} returned HTTP ${response.status}`);
      }
      let text: string | null;
      try {
        text = await readReplyText(response);
      } catch (error) {
        const timedOut = error instanceof Error && error.name === "TimeoutError";
        const reason = timedOut ? `timed out after ${request.timeoutMs}ms` : "could not be read";
        throw new DreamRequestError(`dream endpoint ${label} ${reason}`);
      }
      if (text === null) {
        throw new DreamRequestError(`dream endpoint ${label} returned a body over ${MAX_HOST_CLI_STDOUT_BYTES} bytes`);
      }
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new DreamRequestError(`dream endpoint ${label} returned a body that is not JSON`);
      }
      return messageContentFrom(body, label);
    },
  };
}

/** What `resolveDreamBackend` reads: the environment and a PATH lookup for a host CLI binary. */
export interface ResolveDreamBackendOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly findOnPath: (name: string) => string | null;
}

/** HTTP when `TOKEN_GOAT_MEM_DREAM_URL` is set, else `claude`, else `copilot` on PATH, else null. */
export function resolveDreamBackend(options: ResolveDreamBackendOptions): DreamBackend | null {
  const { env, findOnPath } = options;
  const config = readDreamConfig(env);
  if (config !== null) {
    return httpBackend(config);
  }
  const claude = findOnPath("claude");
  if (claude !== null) {
    return hostCliBackend(claudeSpec(claude, env));
  }
  const copilot = findOnPath("copilot");
  if (copilot !== null) {
    return hostCliBackend(copilotSpec(copilot, env));
  }
  return null;
}

/** Launches `spec` once per call: prompt on stdin, stdout is the reply, and a timeout kills the tree first. */
export function hostCliBackend(spec: HostCliSpec): DreamBackend {
  return {
    name: spec.name,
    provider: spec.provider,
    model: spec.model,
    complete: (request) => runHostCli(spec, request),
  };
}

/** limit: 1 MiB of stdout per host CLI call, then the child is killed and the call rejects; revisit-when: a real reply nears it. */
export const MAX_HOST_CLI_STDOUT_BYTES = 1_048_576;

/** limit: 2 s for stdout to close after exit, then kill the tree; revisit-when: a real reply needs more. */
const HOST_CLI_EXIT_GRACE_MS = 2000;
/** limit: 2 s for a killed host CLI to exit, then reject; revisit-when: a killed CLI exits later than this. */
export const HOST_CLI_KILL_WAIT_MS = 2000;

/** Kills `pid` and its descendants: `taskkill /T /F` by absolute path on Windows, the process group on POSIX. */
export function killProcessTree(pid: number): boolean {
  if (process.platform === "win32") {
    const taskkill = join(process.env["SystemRoot"] ?? "C:/Windows", "System32", "taskkill.exe");
    const result = spawnSync(taskkill, ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    if (result.error === undefined && result.status === 0) {
      return true;
    }
  }
  try {
    process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
  } catch (error) {
    // ESRCH means the process is already gone, which is the outcome asked for.
    if (!(error instanceof Error) || Reflect.get(error, "code") !== "ESRCH") {
      throw error;
    }
  }
  // limit: failed taskkill signals only the direct pid; revisit-when: a Windows descendant survives.
  return process.platform !== "win32";
}

/** Test seams for runHostCli: production passes none and gets the real spawn and tree kill. */
export interface HostCliSeams {
  readonly spawnChild?: typeof spawn;
  readonly killProcessTree?: (pid: number) => boolean;
}

/** One host CLI call: resolves with stdout, or rejects once its tree is gone (exit status, timeout, output cap). */
export function runHostCli(spec: HostCliSpec, request: DreamRequest, seams: HostCliSeams = {}): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const shelled = needsWindowsShell(spec.binPath);
    const tokens = [spec.binPath, ...spec.args];
    if (shelled && tokens.some((token) => CMD_UNSAFE_CHARS.test(token))) {
      reject(new Error(`${spec.name} host CLI refused: an argument holds a character cmd.exe would interpret`));
      return;
    }
    const env: NodeJS.ProcessEnv = { ...process.env, [SKIP_HOOKS_ENV]: "1" };
    // Removed rather than set to "false": the child inherits no allow-all setting from the parent.
    delete env["COPILOT_ALLOW_ALL"];
    const options = { cwd: tmpdir(), env };
    const command = tokens.map((token) => `"${token}"`).join(" ");
    const launch = seams.spawnChild ?? spawn;
    const killTreeOf = seams.killProcessTree ?? killProcessTree;
    const child = shelled
      ? launch(command, { ...options, shell: true, stdio: ["pipe", "pipe", "ignore"] })
      : launch(spec.binPath, [...spec.args], { ...options, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      abort(`${spec.name} host CLI timed out after ${request.timeoutMs}ms`);
    }, request.timeoutMs);
    let treeKilled = false;
    const killTree = (): void => {
      if (child.pid !== undefined && !treeKilled) {
        // Set after the kill returns: a throw or an unconfirmed kill leaves the exit listener a retry.
        treeKilled = killTreeOf(child.pid);
      }
    };
    // A throw from an exit listener would replace the exit code, and nothing can be reported then.
    const killOnExit = (): void => {
      try {
        killTree();
      } catch {
        // Deliberately silent: the process is exiting.
      }
    };
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    // Kills the tree; the note names a kill that threw or was not confirmed, and is "" when the tree is stopped.
    const killReport = (): string => {
      let note = "";
      try {
        killTree();
      } catch (error) {
        note = `; killing its process tree failed: ${error instanceof Error ? error.message : String(error)}`;
      }
      return note + (child.pid === undefined || treeKilled ? "" : "; the process tree was not confirmed stopped");
    };
    // A signal kills the child tree too, then re-raises itself so the default action for it applies.
    const onSigint = (): void => {
      killOnExit();
      process.removeListener("SIGINT", onSigint);
      process.kill(process.pid, "SIGINT");
    };
    const onSigterm = (): void => {
      killOnExit();
      process.removeListener("SIGTERM", onSigterm);
      process.kill(process.pid, "SIGTERM");
    };
    let killWaitTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
      }
      if (killWaitTimer !== undefined) {
        clearTimeout(killWaitTimer);
      }
      process.removeListener("exit", killOnExit);
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
      settle();
    };
    // Kills the tree, drops our pipe ends (a grandchild may hold them), settles at exit or the kill bound.
    const abort = (message: string): void => {
      const killNote = killReport();
      child.stdout.destroy();
      child.stdin.destroy();
      const settleAborted = (note: string): void => {
        finish(() => reject(new Error(`${message}${note}`)));
      };
      // An unreaped child still answers kill(pid, 0): a killed child settles on exit, or at the kill bound.
      if (treeKilled && child.exitCode === null && child.signalCode === null) {
        const onKilledExit = (): void => {
          settleAborted(killNote);
        };
        child.once("exit", onKilledExit);
        killWaitTimer = setTimeout(() => {
          child.removeListener("exit", onKilledExit);
          settleAborted(`${killNote}; no exit event within ${HOST_CLI_KILL_WAIT_MS}ms of the kill`);
        }, HOST_CLI_KILL_WAIT_MS);
      } else {
        settleAborted(killNote);
      }
    };
    process.once("exit", killOnExit);
    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_HOST_CLI_STDOUT_BYTES) {
        abort(`${spec.name} host CLI wrote more than ${MAX_HOST_CLI_STDOUT_BYTES} bytes to stdout`);
        return;
      }
      chunks.push(chunk);
    });
    // EPIPE here means the child exited before reading stdin; its exit status decides the outcome.
    child.stdin.on("error", () => undefined);
    child.stdin.end(`${request.system}\n\n${request.user}`);
    child.on("error", (error: Error) => {
      finish(() => reject(error));
    });
    const settleWithStatus = (code: number | null): void => {
      finish(() => {
        if (code !== 0) {
          reject(new Error(`${spec.name} host CLI exited with status ${String(code)}`));
        } else {
          resolve(Buffer.concat(chunks).toString("utf8"));
        }
      });
    };
    // Close settles the call; a descendant holding stdout open past exit ends it at the grace instead.
    const settleAfterGrace = (code: number | null): void => {
      const killNote = killReport();
      child.stdout.destroy();
      finish(() => {
        if (code !== 0) {
          reject(new Error(`${spec.name} host CLI exited with status ${String(code)} and a process still held its output; its process tree was asked to stop${killNote}`));
          return;
        }
        process.stderr.write(`${spec.name} host CLI left a process holding its output open; its process tree was asked to stop${killNote}\n`);
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
    };
    child.on("exit", (code: number | null) => {
      graceTimer = setTimeout(() => {
        settleAfterGrace(code);
      }, HOST_CLI_EXIT_GRACE_MS);
    });
    child.on("close", settleWithStatus);
  });
}
