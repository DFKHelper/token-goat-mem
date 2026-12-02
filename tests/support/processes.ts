import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

/** Whether pid still runs; on Linux a zombie (state Z/X), vsize 0 or a reaped /proc entry means gone. */
export function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  let stat: string;
  try {
    stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
  } catch {
    // Without procfs (macOS) signal 0 is the only probe; a vanished entry means the pid was reaped.
    return !existsSync("/proc/self");
  }
  // Fields after the parenthesised comm start at field 3 (state); vsize is field 23, so index 20 here.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return !(fields[0] === "Z" || fields[0] === "X" || fields[20] === "0");
}

/** Signals pid, never throws: true if delivered, false if gone or on another error (logged to stderr). */
export function killIfRunning(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (!(error instanceof Error && Reflect.get(error, "code") === "ESRCH")) {
      process.stderr.write(`could not signal pid ${String(pid)} with ${signal}: ${String(error)}\n`);
    }
    return false;
  }
}

export interface KillTarget {
  readonly pid: number;
  readonly detached: boolean;
}

/** Kills a test child's tree: taskkill /T /F on win32, else its group when detached, else the pid. */
export function killTree(target: KillTarget): void {
  if (!Number.isInteger(target.pid) || target.pid <= 1) {
    return;
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/T", "/F", "/PID", String(target.pid)], { stdio: "ignore" });
    return;
  }
  killIfRunning(target.detached ? -target.pid : target.pid, "SIGKILL");
}

/** Probes pid with signal 0: true on success or EPERM, false on ESRCH; any other error counts as alive. */
export function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && Reflect.get(error, "code") === "ESRCH");
  }
}
