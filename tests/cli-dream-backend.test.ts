import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DREAM_MODEL_ENV, DREAM_URL_ENV } from "../src/dream.js";
import { HOST_CLI_KILL_WAIT_MS, MAX_HOST_CLI_STDOUT_BYTES, runHostCli } from "../src/dreamBackend.js";
import { SKIP_HOOKS_ENV } from "../src/hookGuard.js";
import { openStorage } from "../src/storage.js";
import { runCli } from "./support/cli.js";
import { isProcessRunning, killIfRunning } from "./support/processes.js";

/** Copilot's auto-approve-all variable; test (i) sets it true, then expects copilot to start without it. */
const COPILOT_ALLOW_ALL_ENV = "COPILOT_ALLOW_ALL";

/** Argv the claude host CLI receives for `mem dream` on its default model. */
const CLAUDE_ARGS = [
  "-p",
  "--model",
  "claude-haiku-5-5",
  "--tools",
  "",
  "--no-session-persistence",
  "--strict-mcp-config",
  "--safe-mode",
  "--output-format",
  "text",
];

/** Argv the copilot host CLI receives when no model is named. */
const COPILOT_ARGS = [
  "-p",
  "Follow the instructions in the piped input and reply only with the JSON it asks for.",
  "--output-format",
  "text",
  "--no-ask-user",
  "--no-custom-instructions",
  "--disable-builtin-mcps",
  "--deny-tool",
  "shell",
  "--deny-tool",
  "write",
  "--deny-tool",
  "url",
];

/** A reply citing both seeded facts by number, wrapped in prose the parser must find past. */
const CANDIDATE_REPLY =
  'Here it is: {"candidates":[{"text":"Deploys are gated by a manual checklist.","kind":"fact","supports":[1,2]}]}';

interface HostCallLog {
  readonly argv: readonly string[];
  readonly stdin: string;
  readonly cwd: string;
}

let scratch = "";
let binDir = "";
let savedPath: string | undefined;
let hangingPid: number | undefined;

beforeEach(async () => {
  scratch = mkdtempSync(join(tmpdir(), "mem-dream-backend-"));
  binDir = join(scratch, "bin");
  mkdirSync(binDir);
  savedPath = process.env["PATH"];
  process.env["PATH"] = binDir;
  delete process.env[DREAM_URL_ENV];
  delete process.env[DREAM_MODEL_ENV];
  await runCli(["remember", "Deploys are manual.", "--kind", "fact"]);
  await runCli(["remember", "Releases go through a checklist.", "--kind", "fact"]);
});

afterEach(() => {
  if (hangingPid !== undefined) {
    killIfRunning(hangingPid, "SIGKILL");
  }
  hangingPid = undefined;
  if (savedPath === undefined) {
    delete process.env["PATH"];
  } else {
    process.env["PATH"] = savedPath;
  }
  delete process.env[DREAM_URL_ENV];
  delete process.env[DREAM_MODEL_ENV];
  delete process.env[SKIP_HOOKS_ENV];
  delete process.env[COPILOT_ALLOW_ALL_ENV];
  rmSync(scratch, { recursive: true, force: true });
});

/** Writes a fake host CLI as a POSIX shell shim and a Windows .cmd shim, both exec-ing node on `body`. */
function writeHostCli(name: string, body: string): void {
  const script = join(scratch, `${name}-fake.cjs`);
  writeFileSync(script, body, "utf8");
  writeFileSync(join(binDir, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, "utf8");
  chmodSync(join(binDir, name), 0o755);
  writeFileSync(join(binDir, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
}

/** A fake that records its argv, stdin and cwd to `logPath`, then prints `reply`. */
function recordingCli(logPath: string, reply: string): string {
  return `const fs = require("node:fs");
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { stdin += chunk; });
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv: process.argv.slice(2), stdin, cwd: process.cwd() }));
  process.stdout.write(${JSON.stringify(reply)});
});
`;
}

/** A fake that writes its own pid to `pidFile` and never answers. */
function hangingCli(pidFile: string): string {
  return `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 60000);
`;
}

/** A fake that records the hooks-skip variable it was started with to `logPath`, then prints `reply`. */
function envRecordingCli(logPath: string, reply: string): string {
  return `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(logPath)}, String(process.env[${JSON.stringify(SKIP_HOOKS_ENV)}]));
process.stdout.write(${JSON.stringify(reply)});
`;
}

/** A fake that writes its pid, then prints `bytes` bytes of stdout and never exits. */
function floodingCli(pidFile: string, bytes: number): string {
  return `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdout.write("x".repeat(${bytes}));
setInterval(() => {}, 60000);
`;
}

function readLog(logPath: string): HostCallLog {
  const parsed: unknown = JSON.parse(readFileSync(logPath, "utf8"));
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("host CLI log is not an object");
  }
  const argv = Reflect.get(parsed, "argv");
  const stdin = Reflect.get(parsed, "stdin");
  const cwd = Reflect.get(parsed, "cwd");
  if (!Array.isArray(argv) || typeof stdin !== "string" || typeof cwd !== "string") {
    throw new Error("host CLI log has the wrong shape");
  }
  return { argv: argv.filter((item): item is string => typeof item === "string"), stdin, cwd };
}

describe("mem dream host CLI backend", () => {
  it("(a) runs the claude host CLI headless on Haiku and parses its reply", async () => {
    const logPath = join(scratch, "claude.json");
    writeHostCli("claude", recordingCli(logPath, CANDIDATE_REPLY));
    const result = await runCli(["dream"]);
    expect(result.stdout).toContain("claude-haiku-5-5 via claude (Anthropic)");
    expect(result.stdout).toContain("[fact] Deploys are gated by a manual checklist.");
    const log = readLog(logPath);
    expect(log.argv).toEqual(CLAUDE_ARGS);
    expect(log.stdin).toContain("Deploys are manual.");
    expect(log.cwd).not.toBe(process.cwd());
  });

  it("(b) falls back to the copilot host CLI, on its own default model, when claude is absent", async () => {
    const logPath = join(scratch, "copilot.json");
    writeHostCli("copilot", recordingCli(logPath, CANDIDATE_REPLY));
    const result = await runCli(["dream"]);
    expect(result.stdout).toContain("via copilot (GitHub)");
    expect(readLog(logPath).argv).toEqual(COPILOT_ARGS);
  });

  it("(c) TOKEN_GOAT_MEM_DREAM_MODEL overrides the claude model", async () => {
    const logPath = join(scratch, "claude-model.json");
    writeHostCli("claude", recordingCli(logPath, CANDIDATE_REPLY));
    process.env[DREAM_MODEL_ENV] = "sonnet";
    await runCli(["dream"]);
    expect(readLog(logPath).argv.slice(0, 3)).toEqual(["-p", "--model", "sonnet"]);
  });

  it("(d) reports not configured when neither a host CLI nor a URL is available", async () => {
    process.env["PATH"] = "";
    const result = await runCli(["dream"]);
    expect(result.stderr).toContain("dreaming is not configured");
    expect(result.stderr).toContain("claude");
    expect(result.stderr).toContain(DREAM_URL_ENV);
  });

  it("(e) kills a hanging host CLI at --timeout and leaves no process behind", async () => {
    const pidFile = join(scratch, "hang.pid");
    writeHostCli("claude", hangingCli(pidFile));
    const result = await runCli(["dream", "--timeout", "2000"]);
    expect(result.stderr).toContain("timed out after 2000ms");
    hangingPid = Number(readFileSync(pidFile, "utf8"));
    expect(isProcessRunning(hangingPid)).toBe(false);
  });

  it("(g) starts the host CLI with the hooks-skip variable set, so it never recurses into mem", async () => {
    const logPath = join(scratch, "claude-env.txt");
    writeHostCli("claude", envRecordingCli(logPath, CANDIDATE_REPLY));
    await runCli(["dream"]);
    expect(readFileSync(logPath, "utf8")).toBe("1");
  });

  it("(g2) recall --hint-format prints nothing under the hooks-skip variable and a block without it", async () => {
    const control = await runCli(["recall", "--hint-format", "--root", scratch]);
    expect(control.stdout).toContain("TGMEM/2");
    process.env[SKIP_HOOKS_ENV] = "1";
    const skipped = await runCli(["recall", "--hint-format", "--root", scratch]);
    expect(skipped.stdout).toBe("");
  });

  it("(i) starts copilot with its deny rules and no COPILOT_ALLOW_ALL, even when the parent sets it true", async () => {
    const logPath = join(scratch, "copilot-allow.json");
    writeHostCli(
      "copilot",
      `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv: process.argv.slice(2), allowAll: process.env[${JSON.stringify(COPILOT_ALLOW_ALL_ENV)}] }));
process.stdout.write(${JSON.stringify(CANDIDATE_REPLY)});
`,
    );
    process.env[COPILOT_ALLOW_ALL_ENV] = "true";
    await runCli(["dream"]);
    const recorded: unknown = JSON.parse(readFileSync(logPath, "utf8"));
    expect(recorded).toEqual({ argv: COPILOT_ARGS });
  });

  it("(j) names the facts it sends, and to whom, on stderr and never on stdout", async () => {
    writeHostCli("claude", recordingCli(join(scratch, "claude-disclose.json"), CANDIDATE_REPLY));
    const result = await runCli(["dream"]);
    expect(result.stderr).toContain("mem dream: facts may be sent to Anthropic (claude)");
    expect(result.stdout).not.toContain("mem dream: facts may be sent");
  });

  it("(k) turns an unsafe TOKEN_GOAT_MEM_DREAM_MODEL into a usage error that names the variable", async () => {
    writeHostCli("claude", recordingCli(join(scratch, "claude-bad-model.json"), CANDIDATE_REPLY));
    process.env[DREAM_MODEL_ENV] = "bad model!";
    const result = await runCli(["dream"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(DREAM_MODEL_ENV);
  });

  const FAKE_SPEC = { name: "fake", provider: "fake", model: "fake-model", binPath: "fake-cli", args: [] };
  const FAKE_REQUEST = { system: "system", user: "user", timeoutMs: 60000 };

  // A child stand-in: runHostCli drives its stdio and exit events, so no real process starts.
  class FakeChild extends EventEmitter {
    readonly pid = 987654;
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly exitCode: number | null = null;
    readonly signalCode: NodeJS.Signals | null = null;
  }

  it("settles a timed-out host CLI only after its exit event, once the child is reaped", async () => {
    const child = new FakeChild();
    let markKilled = (): void => undefined;
    const killed = new Promise<void>((resolve) => {
      markKilled = (): void => resolve();
    });
    let settled = false;
    const pending = runHostCli(FAKE_SPEC, { ...FAKE_REQUEST, timeoutMs: 1 }, {
      spawnChild: (() => child) as unknown as typeof spawn,
      killProcessTree: () => {
        markKilled();
        return true;
      },
    }).then(
      () => {
        settled = true;
      },
      (error: unknown) => {
        settled = true;
        throw error;
      },
    );
    await killed;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(settled).toBe(false);
    child.emit("exit", null, "SIGKILL");
    await expect(pending).rejects.toThrow("timed out after 1ms");
  });

  it("settles a killed host CLI at the kill bound when its child never emits exit", async () => {
    vi.useFakeTimers();
    try {
      const child = new FakeChild();
      let settledAs: string | undefined;
      const settled = runHostCli(FAKE_SPEC, FAKE_REQUEST, {
        spawnChild: (() => child) as unknown as typeof spawn,
        killProcessTree: () => true,
      });
      settled.then(
        () => {
          settledAs = "resolved";
        },
        () => {
          settledAs = "rejected";
        },
      );
      await vi.advanceTimersByTimeAsync(FAKE_REQUEST.timeoutMs + HOST_CLI_KILL_WAIT_MS - 1);
      expect(settledAs, "the killed CLI must not settle before the kill bound").toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(settledAs, "the killed CLI must settle once the kill bound passes").toBe("rejected");
      await expect(settled).rejects.toThrow(`no exit event within ${HOST_CLI_KILL_WAIT_MS}ms`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves with the reply only once the CLI has exited and its stdout has closed", async () => {
    const child = new FakeChild();
    const pending = runHostCli(FAKE_SPEC, FAKE_REQUEST, {
      spawnChild: (() => child) as unknown as typeof spawn,
      killProcessTree: () => true,
    });
    child.stdout.end(CANDIDATE_REPLY);
    await new Promise<void>((resolve) => {
      child.stdout.once("end", resolve);
    });
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    expect(await pending).toBe(CANDIDATE_REPLY);
  });

  it("refuses a command-script argument cmd.exe would interpret, before spawning anything", async () => {
    const spawnChild = vi.fn();
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      await expect(
        runHostCli({ ...FAKE_SPEC, binPath: "fake-cli.cmd", args: ["a&b"] }, FAKE_REQUEST, {
          spawnChild: spawnChild as unknown as typeof spawn,
        }),
      ).rejects.toThrow("host CLI refused: an argument holds a character cmd.exe would interpret");
      expect(spawnChild).not.toHaveBeenCalled();
    } finally {
      if (platform !== undefined) {
        Object.defineProperty(process, "platform", platform);
      }
    }
  });

  it("says the process tree was not confirmed stopped when its kill reports failure", async () => {
    const child = new FakeChild();
    const pending = runHostCli(FAKE_SPEC, FAKE_REQUEST, {
      spawnChild: (() => child) as unknown as typeof spawn,
      killProcessTree: () => false,
    });
    child.stdout.write(Buffer.alloc(MAX_HOST_CLI_STDOUT_BYTES + 1));
    await expect(pending).rejects.toThrow("the process tree was not confirmed stopped");
  });

  it("retries the tree kill at exit after the first kill throws EPERM", async () => {
    const child = new FakeChild();
    let kills = 0;
    const killTreeStub = vi.fn((): boolean => {
      kills += 1;
      if (kills === 1) {
        throw Object.assign(new Error("kill failed"), { code: "EPERM" });
      }
      return true;
    });
    const exitBefore = process.listeners("exit");
    const pending = runHostCli(FAKE_SPEC, FAKE_REQUEST, {
      spawnChild: (() => child) as unknown as typeof spawn,
      killProcessTree: killTreeStub,
    });
    try {
      const added = process.listeners("exit").filter((listener) => !exitBefore.includes(listener));
      expect(added).toHaveLength(1);
      const exitCleanup = added[0] as () => void;
      exitCleanup();
      exitCleanup();
      expect(killTreeStub).toHaveBeenCalledTimes(2);
    } finally {
      child.emit("close", 0, null);
    }
    await expect(pending).resolves.toBe("");
  });

  function keepFirstFacts(count: number): void {
    const store = openStorage();
    try {
      store.prepare("DELETE FROM facts WHERE id NOT IN (SELECT id FROM facts ORDER BY id LIMIT ?)").run(count);
    } finally {
      store.close();
    }
  }

  for (const stored of [0, 1]) {
    it(`(j2) prints the backend line on stderr exactly once with ${stored} stored fact(s)`, async () => {
      keepFirstFacts(stored);
      expect(storedFactCount(), "the fixture stores the number of facts the row names").toBe(stored);
      writeHostCli("claude", recordingCli(join(scratch, `claude-once-${stored}.json`), CANDIDATE_REPLY));
      const result = await runCli(["dream"]);
      const announcements = result.stderr.split("mem dream: facts may be sent to").length - 1;
      expect(announcements, "the backend line prints exactly once on stderr, before dream() runs").toBe(1);
    });
  }

  // Fake timers drive the exit grace: the descendant keeps stdout open, so only the grace can settle the call.
  it("(j3) settles at the exit grace with the output read so far when a descendant holds stdout open", async () => {
    vi.useFakeTimers();
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const child = new FakeChild();
      const killTree = vi.fn((): boolean => true);
      const pending = runHostCli(FAKE_SPEC, FAKE_REQUEST, {
        spawnChild: (() => child) as unknown as typeof spawn,
        killProcessTree: killTree,
      });
      const received = new Promise<void>((resolve) => {
        child.stdout.once("data", () => resolve());
      });
      child.stdout.write(CANDIDATE_REPLY);
      await received;
      child.emit("exit", 0, null);
      await vi.advanceTimersByTimeAsync(1999);
      expect(killTree, "the tree is not stopped before the 2000 ms grace ends").not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending, "the reply read before the grace is returned").toBe(CANDIDATE_REPLY);
      expect(killTree, "the tree is stopped when the grace ends").toHaveBeenCalledWith(987654);
      expect(stderrWrite, "the grace path says the tree was asked to stop").toHaveBeenCalledWith(
        expect.stringContaining("left a process holding its output open"),
      );
    } finally {
      stderrWrite.mockRestore();
      vi.useRealTimers();
    }
  });

  it("(h) kills a host CLI that floods stdout past the cap and rejects with a clear error", async () => {
    const pidFile = join(scratch, "flood.pid");
    writeHostCli("claude", floodingCli(pidFile, MAX_HOST_CLI_STDOUT_BYTES + 1024));
    const result = await runCli(["dream", "--timeout", "20000"]);
    expect(result.stderr).toContain(`wrote more than ${MAX_HOST_CLI_STDOUT_BYTES} bytes to stdout`);
    // The fake wrote its pid before it printed, so the cap can only have fired after the file existed.
    hangingPid = Number(readFileSync(pidFile, "utf8"));
    expect(isProcessRunning(hangingPid)).toBe(false);
  });

  function storedFactCount(): number {
    const store = openStorage();
    try {
      return (store.prepare("SELECT COUNT(*) AS n FROM facts").get() as { n: number }).n;
    } finally {
      store.close();
    }
  }

  function writeSessionTranscript(): string {
    const transcriptPath = join(scratch, "session.jsonl");
    const turn = { type: "user", message: { role: "user", content: "Always use pnpm, never npm, in this repository." } };
    writeFileSync(transcriptPath, `${JSON.stringify(turn)}\n`);
    return transcriptPath;
  }

  for (const value of ["1", "true"]) {
    it(`mem reflect --hook-stdin files nothing and prints nothing with TOKEN_GOAT_MEM_SKIP_HOOKS=${value}`, async () => {
      const transcriptPath = writeSessionTranscript();
      process.env[SKIP_HOOKS_ENV] = value;
      const before = storedFactCount();
      const result = await runCli(["reflect", "--hook-stdin", "--transcript", transcriptPath, "--root", scratch]);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
      expect(storedFactCount()).toBe(before);
    });

    it(`mem scan-session files nothing and prints nothing with TOKEN_GOAT_MEM_SKIP_HOOKS=${value}`, async () => {
      const transcriptPath = writeSessionTranscript();
      process.env[SKIP_HOOKS_ENV] = value;
      const before = storedFactCount();
      const result = await runCli(["scan-session", "--transcript", transcriptPath, "--root", scratch]);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
      expect(storedFactCount()).toBe(before);
    });
  }

  it("mem hook stop prints nothing and files nothing with TOKEN_GOAT_MEM_SKIP_HOOKS=1", async () => {
    process.env[SKIP_HOOKS_ENV] = "1";
    const before = storedFactCount();
    const result = await runCli(["hook", "stop"]);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(storedFactCount()).toBe(before);
  });

  it("mem hook with an unknown slug exits 0 and prints nothing with TOKEN_GOAT_MEM_SKIP_HOOKS=1", async () => {
    process.env[SKIP_HOOKS_ENV] = "1";
    const result = await runCli(["hook", "not-a-mem-hook-event"]);
    expect(result.exitCode ?? 0).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });

  it("(f) keeps the HTTP path when TOKEN_GOAT_MEM_DREAM_URL is set", async () => {
    const logPath = join(scratch, "claude-http.json");
    writeHostCli("claude", recordingCli(logPath, CANDIDATE_REPLY));
    process.env[DREAM_URL_ENV] = "http://127.0.0.1:9/v1/chat/completions";
    process.env[DREAM_MODEL_ENV] = "test-model";
    const result = await runCli(["dream", "--timeout", "2000"]);
    expect(result.stderr).toMatch(/127\.0\.0\.1:9/);
    expect(existsSync(logPath)).toBe(false);
  });
});
