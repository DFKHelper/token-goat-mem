/** Tells a `mem` started under a host CLI to skip hook-driven work, so the child never recurses. */
export const SKIP_HOOKS_ENV = "TOKEN_GOAT_MEM_SKIP_HOOKS";

/** Whether env asks this process to skip hook-driven work: the value 1 or true, any case, trimmed. */
export function hooksSkipped(env: NodeJS.ProcessEnv): boolean {
  const value = (env[SKIP_HOOKS_ENV] ?? "").trim().toLowerCase();
  return value === "1" || value === "true";
}
