/** Kills `pid` and its descendants: `taskkill /T /F` by absolute path on Windows, the process group on POSIX. */

import { spawnSync } from "node:child_process";
import { join } from "node:path";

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
