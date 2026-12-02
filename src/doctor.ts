/** `mem doctor`: the read-only environment and store health check. Each report line has its own `describe*` builder so the policy behind it (what counts as healthy, what to run when it is not) sits beside the doc comment that justifies it, and the command itself only gathers counts. */

import type Database from "better-sqlite3";
import type { Command } from "commander";
import { existsSync } from "node:fs";
import { dirname } from "node:path";

import { AUTO_SNAPSHOT_INTERVAL_MS, listSnapshots } from "./backup.js";
import { EXIT_USER_ERROR, extractErrorMessage, guard, writeOutput } from "./cliRuntime.js";
import { openDbReadOnly, resolveBackupDir, resolveDbPath } from "./db.js";
import { MIGRATIONS } from "./migrations.js";
import { DREAM_MODEL_ENV, DREAM_URL_ENV } from "./dream.js";
import { resolveDreamBackend } from "./dreamBackend.js";
import { EMBED_MODEL_ENV, EMBED_URL_ENV, endpointLabelFor, readEmbeddingConfig, createHttpEmbeddingBackend, type EmbeddingConfig, type EmbeddingMeta } from "./embeddings.js";
import { summarizeHookOutcomes, type HookOutcomeSummary } from "./hookOutcomes.js";
import { HINT_LINE_CEILING, HINT_PINNED_RESERVE } from "./integration-seam.js";
import { countEffectiveLive, countEmbeddedFacts, countFacts, countFactsWithTerms, countRationaleCoverage, getEmbeddingMeta, getEpoch } from "./storage.js";
import { formatAge, MS_PER_DAY, parseStrictIsoTimestamp } from "./timeUtils.js";
import { FACT_STATUSES } from "./types.js";
import { createProbeBudget, describeHookDivergence, describeLaunchTime, describeWiringDrift, wiringHomeFromEnv, type ProbeBudget } from "./doctorWiring.js";
import { checkClaudeHookHealth, claudeHookTimeoutSeconds, describeHookGap, installedClaudeHookCommands, isLegacyHookShape, MIN_RECALL_HOOK_TIMEOUT_SECONDS, resolveBinaryOnPath, type HookCapabilityResult, type WiringOpts } from "./wiring.js";

/** The fixed set of `check` names a finding can carry. Closed on purpose: `--json` consumers key off these strings, so a new check is a deliberate, tested addition here rather than a string typed at one call site. One name covers every line a topic prints (`hooks` is a header plus one line per event), and the order is the order the report prints in. */
export const DOCTOR_CHECKS = ["store", "schema", "integrity", "facts", "embeddings", "dream", "facets", "why", "hints", "scope", "backups", "hooks", "hook-divergence", "launch-time", "wiring"] as const;

export type DoctorCheck = (typeof DOCTOR_CHECKS)[number];

export type FindingStatus = "ok" | "warn" | "fail";

/** One line of the doctor report, structured. `fail` is a condition that makes mem silently not do its job (an installed hook that cannot run, a store that cannot be opened) and is what `--strict` turns into exit 1; `warn` is worth acting on but loses nothing yet; `ok` is everything else. `message` is the text line exactly as the plain report prints it; `remedy` is the command to run, when there is one, so a script need not scrape it out of the prose. */
export interface Finding {
  readonly check: DoctorCheck;
  readonly status: FindingStatus;
  readonly message: string;
  readonly remedy?: string;
}

function finding(check: DoctorCheck, status: FindingStatus, message: string, remedy?: string): Finding {
  return remedy === undefined ? { check, status, message } : { check, status, message, remedy };
}

/** The plain report: one `message` per line, exactly what `mem doctor` printed before findings were structured. */
function renderFindings(findings: readonly Finding[]): string {
  return findings.map((entry) => entry.message).join("\n");
}

/** `mem doctor`'s term-coverage line. Worth a line of its own because a store captured before terms existed carries none, and the only symptom is `mem recall --entity` quietly matching nothing -- indistinguishable, from the outside, from a store that genuinely has no fact mentioning that entity. Naming the shortfall here points at `mem facets --backfill` instead of leaving the user to conclude the filter is broken. */
function describeFacets(factsWithTerms: number, totalFacts: number): Finding[] {
  const line = `term coverage: ${factsWithTerms}/${totalFacts} facts`;
  return factsWithTerms < totalFacts
    ? [finding("facets", "warn", `${line} (run \`mem facets --backfill\` -- \`mem recall --entity\` cannot match the rest)`, "mem facets --backfill")]
    : [finding("facets", "ok", line)];
}

/** `mem doctor`'s why-coverage line. A decision or correction recalled without its reason is the one a later session argues with, and no other command says how many of them there are. Only what recall can surface is counted: a pending or superseded fact's missing reason costs nothing. */
function describeWhyCoverage(withWhy: number, total: number): Finding[] {
  if (total === 0) {
    return [finding("why", "ok", "why coverage: n/a -- no active or pinned decisions or corrections")];
  }
  const line = `why coverage: ${withWhy}/${total} active or pinned decisions and corrections carry a reason`;
  return withWhy < total
    ? [finding("why", "warn", `${line} (add one with \`mem edit <id> --why "<reason>"\`)`, 'mem edit <id> --why "<reason>"')]
    : [finding("why", "ok", line)];
}

/** The age past which the last recorded surfacing counts as stale: doctor warns about it only while recallable facts exist, so an empty store stays quiet. */
export const LAST_SURFACED_WARN_AFTER_MS = 7 * MS_PER_DAY;

/** C0 and C1 control characters (ESC included), stripped from a stored value before it is echoed so it cannot drive the terminal. */
const CONTROL_CHARACTERS = /\p{Cc}/gu;

/** `mem doctor`'s last-surfacing line: when recall last put a fact in front of a session, a lower bound only -- a recall that surfaced nothing, or took a path that does not log, leaves no record. Silent hook death (every hook exiting 0 with empty output) is otherwise invisible; a store full of facts with no recent surfacing is the symptom. It warns when active or pinned facts exist and either nothing was ever surfaced or the last surfacing is older than LAST_SURFACED_WARN_AFTER_MS (7 days); a timestamp in the future (clock skew) is reported as such and stays ok. */
export function describeLastSurfaced(latest: string | null, recallableFacts: number, now: Date): Finding[] {
  const parsed = latest === null ? null : parseStrictIsoTimestamp(latest);
  const at = parsed ?? Number.NaN;
  if (latest !== null && !Number.isFinite(at)) {
    return recallableFacts === 0
      ? [finding("store", "ok", "recall: last surfacing timestamp is unreadable (the store has no active or pinned facts)")]
      : [
          finding(
            "store",
            "warn",
            `recall: last surfacing timestamp is unreadable ("${latest.replace(CONTROL_CHARACTERS, "").slice(0, 40)}"), though the store has active or pinned facts (the recall hooks may not be running; run mem doctor after the next recall)`
          ),
        ];
  }
  if (!Number.isFinite(at)) {
    return recallableFacts === 0
      ? [finding("store", "ok", "recall: no fact has been surfaced yet (the store has no active or pinned facts)")]
      : [
          finding(
            "store",
            "warn",
            "recall: no fact has been surfaced yet, though the store has active or pinned facts (the recall hooks may not be running; see the hooks lines above or run `mem init claude-code`)",
            "mem init claude-code"
          ),
        ];
  }
  const iso = new Date(at).toISOString();
  const elapsed = now.getTime() - at;
  if (elapsed < 0) {
    return [finding("store", "ok", `recall: last fact surfaced ${iso} (recorded in the future; check the system clock)`)];
  }
  if (elapsed > LAST_SURFACED_WARN_AFTER_MS && recallableFacts > 0) {
    return [
      finding(
        "store",
        "warn",
        `recall: last fact surfaced ${iso} (${formatAge(elapsed)} ago), though the store has active or pinned facts (the recall hooks may not be running; run mem init claude-code)`,
        "mem init claude-code"
      ),
    ];
  }
  return [finding("store", "ok", `recall: last fact surfaced ${iso} (${formatAge(elapsed)} ago; recalls that surfaced nothing leave no record)`)];
}

/** `mem doctor`'s hint-budget line: how much of what a store holds can actually reach a session. Worth a line because the ceiling is otherwise invisible from every command a user has. `mem list` shows every fact, `mem doctor`'s own status counts show how many are active, and neither hints that a single `--hint-format` block carries at most `HINT_LINE_CEILING` of them -- so a store that has grown past the cap looks healthy right until someone notices a fact they can plainly see in `mem list` is never in context. The fix is not a bigger cap (the cap is what keeps the block from becoming filler); it is pinning the handful that must always arrive, so the remediation named here is `mem pin`. Pins are reported against the reserve rather than the ceiling because over-pinning is the failure on the other side: past `HINT_PINNED_RESERVE`, extra pins compete on relevance like anything else, so a store with twenty pins has not bought twenty guaranteed slots and should not believe it has. */
function describeHintBudget(recallable: number, pinned: number): Finding[] {
  const line = `hint budget: ${recallable} recallable fact${recallable === 1 ? "" : "s"}, at most ${HINT_LINE_CEILING} per recall; ${pinned} pinned of ${HINT_PINNED_RESERVE} reserved slots`;
  if (pinned > HINT_PINNED_RESERVE) {
    return [finding("hints", "warn", `${line} (only ${HINT_PINNED_RESERVE} pins are guaranteed a slot -- the rest compete on relevance)`)];
  }
  if (recallable > HINT_LINE_CEILING) {
    return [finding("hints", "warn", `${line} (pin the facts that must always arrive: \`mem pin <id>\`)`, "mem pin <id>")];
  }
  return [finding("hints", "ok", line)];
}

/** `mem doctor`'s hook-outcome line: how the recorded hook runs ended (the log is `hook-outcomes.log` beside the store). A hook that runs out of time only ever logged a warning, so nothing else says how often it happens; this warns when more than 1 run in 100 ran out of time. No log, or one with no readable record, prints nothing. */
export function describeHookOutcomes(summary: HookOutcomeSummary): Finding[] {
  const { runs, outOfTime, storeUnreadable, internalErrors, cut, p95Ms } = summary.total;
  if (runs === 0) {
    return [];
  }
  const line = `hint runs: ${runs} run${runs === 1 ? "" : "s"}, ${outOfTime} out of time, ${storeUnreadable} store unreadable, ${internalErrors} internal error${internalErrors === 1 ? "" : "s"}, ${cut} anchor check${cut === 1 ? "" : "s"} cut short, p95 about ${Math.round(p95Ms)} ms`;
  return outOfTime * 100 > runs ? [finding("hints", "warn", `${line} (more than 1 run in 100 ran out of time)`)] : [finding("hints", "ok", line)];
}

/** `mem doctor`'s scope-placement line: project- and path-scoped facts whose `scope_root` is gone. A fact bound to a directory that has since been renamed, moved, or deleted is not stale, contested, or decayed -- every status column calls it healthy. Nothing else in `doctor` would show it: the status counts include it as active, and term coverage and embedding coverage both count it as covered. `relocated*` counts the subset that still carries a `scope_repo`: recall binds a project fact by `scope_root` OR repository identity (`retrieval.ts`'s `identityMatches`), so these are still reachable from any checkout of that repository -- the directory moved or was re-cloned, not lost. `unreachable*` is the rest: a root-less fact with no `scope_repo`, which is genuinely unreachable from anywhere, because no session will ever run with that root again. Re-scoping is a human decision (the fact may belong to the moved directory's new path or may have been about the old one), so this names `mem list --scope` to find them and leaves the call to the user rather than guessing a root. */
function describeScopePlacement(unreachableRoots: number, unreachableFacts: number, relocatedRoots: number, relocatedFacts: number): Finding[] {
  if (unreachableFacts === 0 && relocatedFacts === 0) {
    return [finding("scope", "ok", "scope placement: every project/path-scoped fact's root still exists")];
  }
  const lines: Finding[] = [];
  if (relocatedFacts > 0) {
    // Still reachable by repository identity, so informational: nothing is lost, hence `ok`.
    lines.push(
      finding(
        "scope",
        "ok",
        `scope placement: ${relocatedFacts} fact${relocatedFacts === 1 ? "" : "s"} bound to ${relocatedRoots} moved ` +
          `root${relocatedRoots === 1 ? "" : "s"} -- still reachable by repository identity from any checkout`
      )
    );
  }
  if (unreachableFacts > 0) {
    lines.push(
      finding(
        "scope",
        "warn",
        `scope placement: ${unreachableFacts} fact${unreachableFacts === 1 ? "" : "s"} bound to ${unreachableRoots} missing ` +
          `root${unreachableRoots === 1 ? "" : "s"} -- unreachable from any session ` +
          "(`mem list --scope project` / `--scope path` to review, then re-capture or `mem forget`)",
        "mem list --scope project"
      )
    );
  }
  return lines;
}

/** The remedy for an installed hook that cannot run: upgrading fixes a real capability gap, but a probe that timed out says nothing about the mem version, so it gets a retry hint instead. */
export function hookGapRemedy(hook: { readonly probeFailure?: string; readonly probeRefusal?: string; readonly commandRefusal?: string; readonly notRunnable?: true }): string {
  if (hook.commandRefusal !== undefined) {
    return "re-run `mem init claude-code` (with --user or --root to match the settings file) to restore mem's own command for this hook";
  }
  if (hook.notRunnable === true) {
    return "reinstall token-goat-mem or fix PATH (the mem this hook launches could not run at all)";
  }
  if (hook.probeRefusal !== undefined) {
    return "install mem under a path without & % ! ^ | < >, a quote or a line break (the hook was not judged; only its probe was skipped)";
  }
  return hook.probeFailure === undefined ? "npm install -g token-goat-mem" : "re-run mem doctor once the machine is less busy (a probe that times out says nothing about the mem version)";
}

/** The doctor line for one installed hook that is not capable: why, and the remedy. `binFound` is whether a mem binary resolved on PATH. */
export function describeIncapableHook(hook: HookCapabilityResult, binFound: boolean): Finding {
  const why = !binFound ? "would be inert" : hook.notRunnable === true ? "cannot run at all (the binary it launches did not start)" : hook.commandRefusal ?? hook.probeFailure ?? hook.probeRefusal ?? `does not support ${describeHookGap(hook.command, hook.missing)}`;
  return finding("hooks", hook.commandRefusal === undefined ? "fail" : "warn", `  ${hook.event}: ${why}`, hookGapRemedy(hook));
}

/** `doctor` section for Claude Code hooks: the `mem` binary that actually resolves on PATH (which may be a different build than the one running this `doctor`), and whether each installed hook command -- read from disk, not from what this build would write -- can run against it. Checks both project-level (cwd) and user-level (`--user` install) settings.json, since either or both may exist and `doctor` takes no `--root`/`--user` of its own. This is the check that would have surfaced the 219-hook-failure incident on day one: a stale PATH binary rejecting a newer install's flags produces a `capable: false` line here on the very first `mem doctor` run, instead of five days of silent `|| true` swallowing. */
function describeHookHealth(opts: WiringOpts, probe: ProbeBudget): Finding[] {
  const project = installedClaudeHookCommands(opts);
  const user = installedClaudeHookCommands({ ...opts, user: true });
  if (project.length === 0 && user.length === 0) {
    // No hooks installed is a choice, not a fault: nothing is inert, so it is `ok`.
    return [finding("hooks", "ok", "hooks: no Claude Code hooks installed here (`mem init claude-code` to add them)")];
  }
  // Installed hooks that cannot run (no binary, or one too old for their flags) are `fail`: they are the silent-no-op incident this check exists for, and the one thing `--strict` must catch.
  const lines: Finding[] = [];
  for (const [label, hooks] of [
    ["project", project],
    ["user", user],
  ] as const) {
    if (hooks.length === 0) {
      continue;
    }
    const health = checkClaudeHookHealth(hooks, { ...probe, trustBundles: label === "user" });
    // A direct-launch hook runs its own bundle, so no mem on PATH is only a fault when some hook cannot run that way either.
    const allCapable = health.hooks.every((hook) => hook.capable);
    lines.push(
      health.bin === null
        ? allCapable
          ? finding("hooks", "ok", `hooks (${label}): no mem on PATH, but the hooks launch the installed bundle directly`)
          : finding("hooks", "fail", `hooks (${label}): no mem binary found on PATH -- these hooks are inert`, "npm install -g token-goat-mem")
        : finding("hooks", "ok", `hooks (${label}): PATH resolves mem to ${health.bin.path} (${health.bin.version ?? "unknown version"})`)
    );
    for (const hook of health.hooks) {
      lines.push(hook.capable ? finding("hooks", "ok", `  ${hook.event}: ok`) : describeIncapableHook(hook, health.bin !== null));
    }
    for (const hook of hooks) {
      const recommended = claudeHookTimeoutSeconds(hook.event);
      if (recommended !== undefined && hook.timeoutNotNumber === true) {
        lines.push(
          finding(
            "hooks",
            "warn",
            `hooks (${label}): ${hook.event} has a timeout that is not a number of seconds -- Claude Code may ignore it, and recall can be cut off or left unbounded`,
            `set "timeout": ${recommended} (a number, not a string) on the ${hook.event} mem hook in the ${label} settings.json (mem init claude-code does not replace a timeout already there)`
          )
        );
      }
      if (recommended !== undefined && hook.timeout !== undefined && hook.timeout < MIN_RECALL_HOOK_TIMEOUT_SECONDS) {
        lines.push(
          finding(
            "hooks",
            "warn",
            `hooks (${label}): ${hook.event} has a timeout of ${hook.timeout} s, below ${MIN_RECALL_HOOK_TIMEOUT_SECONDS} s -- recall can be cut off while it waits on the store's 30 s busy timeout`,
            `set "timeout": ${recommended} on the ${hook.event} mem hook in the ${label} settings.json (mem init claude-code does not replace a timeout already there)`
          )
        );
      }
    }
    const legacy = hooks.filter((hook) => isLegacyHookShape(hook.command)).map((hook) => hook.event);
    if (legacy.length > 0) {
      lines.push(
        finding(
          "hooks",
          "warn",
          `hooks (${label}): legacy hook shape on ${legacy.join(", ")} -- these still run, but carry flags in the settings file (\`mem init claude-code\` rewrites them to \`mem hook <event>\`)`,
          "mem init claude-code"
        )
      );
    }
  }
  return lines;
}

/** One `doctor` line for `mem dream`, mirroring the embeddings line above. Reported here because both `mem dream` and `mem embed` send fact text off this machine, and their configuration lives in environment variables -- so a URL exported once in a shell profile is otherwise invisible to the person whose facts would be sent. `doctor` is where someone checks what the tool is currently set up to do, and "is anything configured to leave this machine" is the question that most deserves an answer there. Host only, never the URL and never the key: the same rule the request path follows, for the same reason -- `mem doctor` output is the thing users paste into an issue. */
function describeDream(): Finding[] {
  let backend;
  try {
    backend = resolveDreamBackend({ env: process.env, findOnPath: (name) => resolveBinaryOnPath(name) });
  } catch (error) {
    return [finding("dream", "warn", `dreaming: misconfigured -- ${extractErrorMessage(error)}`)];
  }
  if (backend === null) {
    return [
      finding(
        "dream",
        "ok",
        `dreaming: off -- install and log in to claude or copilot, or set ${DREAM_URL_ENV} and ${DREAM_MODEL_ENV}`
      ),
    ];
  }
  if (backend.name === "http") {
    return [
      finding(
        "dream",
        "ok",
        `dreaming: ${backend.model} via ${backend.provider} -- \`mem dream\` sends fact text to this endpoint`
      ),
    ];
  }
  return [
    finding(
      "dream",
      "ok",
      `dreaming: ${backend.name} (${backend.provider}), found on PATH -- \`mem dream\` sends fact text to this CLI`
    ),
  ];
}

/** What the store says about its vectors: the recorded model, and how many of the embeddable facts carry one. */
interface EmbeddingCounts {
  readonly recorded: EmbeddingMeta | null;
  readonly embeddedFacts: number;
  readonly totalFacts: number;
}

/** The fixed input of the opt-in embeddings probe: one tiny string, so the request costs the endpoint nothing and carries no user text. */
const EMBEDDING_PROBE_INPUT = "mem doctor probe";

/** The `--probe-embeddings` finding: ONE real embed request against the configured backend, reported as ok or as a failure with the error message; skipped, with no request, when no backend is configured. Only runs when the flag asks for it, so plain `mem doctor` stays free of network calls. */
async function probeEmbeddings(): Promise<Finding> {
  let config: EmbeddingConfig | null;
  try {
    config = readEmbeddingConfig();
  } catch (error) {
    return finding("embeddings", "fail", `embedding probe: not run, the embeddings configuration is unusable -- ${extractErrorMessage(error)}`);
  }
  if (config === null) {
    return finding("embeddings", "ok", "embedding probe: skipped, no embedding backend is configured");
  }
  const backend = createHttpEmbeddingBackend(config);
  try {
    const vector = await backend.embed(EMBEDDING_PROBE_INPUT);
    return finding("embeddings", "ok", `embedding probe: ok, ${backend.endpointLabel} answered with a ${vector.length}-dim vector`);
  } catch (error) {
    return finding("embeddings", "fail", `embedding probe: failed -- ${extractErrorMessage(error)}`, "recall is ranking by text match only until the endpoint answers");
  }
}

/** The embedding lines of `mem doctor`'s report. `counts` is `null` when the store could not be read, and then only the endpoint line prints. Unconfigured is a healthy state and reads like one -- "off", with the two variables that would turn it on -- because the overwhelming majority of installs never configure an endpoint and a health check that flags the default as a problem trains people to ignore it. The API key is reported as configured or absent and never printed, echoed, or hinted at by length. So is the endpoint: only its host reaches stdout, so a URL carrying userinfo cannot leak through a health check someone pastes into an issue. */
function describeEmbeddings(counts: EmbeddingCounts | null): Finding[] {
  const embed = (status: FindingStatus, message: string, remedy?: string): Finding => finding("embeddings", status, message, remedy);
  let config: EmbeddingConfig | null = null;
  let endpoint: Finding;
  try {
    config = readEmbeddingConfig();
    endpoint =
      config === null
        ? embed("ok", `embeddings: off (set ${EMBED_URL_ENV} and ${EMBED_MODEL_ENV} to enable)`)
        : embed(
            "ok",
            `embeddings: ${endpointLabelFor(config.url)}, model ${config.model}, api key ${config.apiKey === undefined ? "absent" : "configured"} ` +
              "-- `mem remember`/`mem suggest`/`mem embed` send fact text to this endpoint, and `mem recall` sends the query text (every prompt, if wired via a hook)"
          );
  } catch (error) {
    endpoint = embed("warn", `embeddings: misconfigured -- ${extractErrorMessage(error)}`);
  }
  // The endpoint is environment, not store: it is all that can be said when the store was not read, and a "nothing embedded yet" or "0/0" line there would report a count nobody took.
  if (counts === null) {
    return [endpoint];
  }
  const { recorded, embeddedFacts, totalFacts } = counts;
  const coverage = `embedding coverage: ${embeddedFacts}/${totalFacts} facts`;
  // `recorded === null` alone does not mean nothing is embedded: an interrupted `mem embed` or an import of unknown provenance can leave vectors on disk with no recorded model, and that state must not read as "nothing embedded yet" right above a coverage line reporting otherwise.
  const stored =
    recorded !== null
      ? embed("ok", `embedding store: model ${recorded.model}, dim ${recorded.dimension}`)
      : embeddedFacts > 0
        ? embed("warn", `embedding store: ${embeddedFacts} vector(s) with no recorded model -- provenance unknown; run \`mem embed --all\` to relabel`, "mem embed --all")
        : embed("ok", "embedding store: nothing embedded yet");
  if (config === null) {
    // Coverage is only a shortfall once an endpoint could close it: with embeddings off (or misconfigured), 0/N is not something to act on, and flagging it would train people to ignore the line.
    return [endpoint, stored, embed("ok", coverage)];
  }
  const lines = [endpoint, stored];
  if (recorded !== null && recorded.model !== config.model) {
    lines.push(embed("warn", `embedding ranking: disabled -- stored vectors are ${recorded.model}'s; run \`mem embed --all\` to re-embed`, "mem embed --all"));
  } else if (recorded === null && embeddedFacts > 0) {
    lines.push(embed("warn", "embedding ranking: disabled -- stored vectors have no recorded model; run `mem embed --all` to relabel", "mem embed --all"));
  }
  lines.push(embeddedFacts < totalFacts ? embed("warn", coverage, "mem embed --all") : embed("ok", coverage));
  return lines;
}

/** `mem doctor`'s backups line. Automatic snapshots are taken silently and fail silently (a backup that cannot be written must not stop recall), so this line is the only place a broken backup directory shows up -- before the day the store is lost, not after. A store never written to has nothing to back up, so an empty directory is only a warning once there is something to lose. */
function checkBackups(dir: string, epoch: number | null, now: Date): Finding {
  let snapshots;
  try {
    snapshots = listSnapshots(dir);
  } catch (error) {
    return finding("backups", "warn", `backups: cannot read ${dir} (${extractErrorMessage(error)})`);
  }
  const [newest] = snapshots;
  if (newest === undefined) {
    // Facts with no snapshot is the one backup state worth a warning: there is something to lose. An unknown epoch (`null`, a store that could not be read) counts as something to lose.
    return epoch === 0
      ? finding("backups", "ok", `backups: none in ${dir} (nothing written yet)`)
      : finding(
          "backups",
          "warn",
          `backups: none in ${dir} -- snapshots are not being written; check that ${dir} is a writable directory, then run \`mem backup\``,
          "mem backup"
        );
  }
  const age = now.getTime() - newest.takenAt.getTime();
  const line = `backups: ${dir} -- ${String(snapshots.length)} snapshot${snapshots.length === 1 ? "" : "s"}, newest ${formatAge(age)} ago (epoch ${String(newest.epoch)})`;
  // A day past the interval with writes since means an automatic snapshot was due and did not land.
  return age > 2 * AUTO_SNAPSHOT_INTERVAL_MS && newest.epoch !== epoch
    ? finding("backups", "warn", `${line} -- automatic snapshots may be failing; check that ${dir} is writable, then run \`mem backup\``, "mem backup")
    : finding("backups", "ok", line);
}

/** The backups line as plain text, for callers (and `tests/unit/backup.test.ts`) that want only the message. */
export function describeBackups(dir: string, epoch: number, now: Date = new Date()): string {
  return checkBackups(dir, epoch, now).message;
}

/** What the store-dependent part of the report found; each list is empty when the store could not be read. */
interface StoreDetail {
  readonly store: readonly Finding[];
  readonly embeddings: readonly Finding[];
  readonly trailing: readonly Finding[];
  readonly epoch: number;
}

interface StoreInspection {
  /** The store lines plus the `schema` and `integrity` checks -- everything that prints before the embedding lines. */
  readonly before: readonly Finding[];
  readonly embeddings: readonly Finding[];
  /** The facet, why, hint-budget, and scope-placement lines, which only a readable, current store can answer. */
  readonly trailing: readonly Finding[];
  /** The store's epoch; 0 with no store yet; null when a store exists but could not be read. */
  readonly epoch: number | null;
}

function unreadableStore(error: unknown): Finding {
  const code = (error as { code?: unknown }).code;
  const detail = typeof code === "string" ? code : extractErrorMessage(error);
  return finding("store", "fail", `store: unreadable (${detail}) -- see mem backup --list / mem restore`, "mem backup --list");
}

/** Opens the store read-only (`openDbReadOnly`: never creates, migrates, or snapshots it) and runs `inspect` against it, turning every way that can go wrong into a finding rather than an exception so the rest of the report still prints. Three states are told apart on purpose: no file (healthy -- `mem remember` creates it), a file that will not open or read (`fail`), and a readable store behind the newest schema, which is a `warn` (the next write migrates it) and has its detail lines attempted anyway but dropped if a table a later migration adds is missing. */
function inspectStoreFile(dbPath: string, inspect: (db: Database.Database) => StoreDetail): StoreInspection {
  const absent: StoreInspection = {
    before: [],
    embeddings: describeEmbeddings({ recorded: null, embeddedFacts: 0, totalFacts: 0 }),
    trailing: [],
    epoch: 0,
  };
  // A store that would not open or read says nothing about its vectors: only the endpoint line prints.
  const unread: StoreInspection = { ...absent, embeddings: describeEmbeddings(null) };
  if (!existsSync(dbPath)) {
    return { ...absent, before: [finding("store", "warn", `store: none at ${dbPath} (mem remember creates it)`, "mem remember")] };
  }
  let db: Database.Database;
  try {
    db = openDbReadOnly(dbPath);
  } catch (error) {
    return { ...unread, before: [unreadableStore(error)], epoch: null };
  }
  try {
    const userVersion = db.pragma("user_version", { simple: true }) as number;
    const pending = MIGRATIONS.filter((step) => step.version > userVersion).length;
    const checks: Finding[] = [];
    if (pending > 0) {
      checks.push(finding("schema", "warn", `schema: ${pending} migration${pending === 1 ? "" : "s"} pending (applied the next time a command opens the store)`));
    }
    // quick_check, not integrity_check: it skips the index-content cross-check, so it stays fast on a big store.
    const [first] = db.pragma("quick_check") as { quick_check: string }[];
    checks.push(
      first?.quick_check === "ok"
        ? finding("integrity", "ok", "integrity: ok")
        : finding("integrity", "fail", `integrity: failed -- ${first?.quick_check ?? "no result"}`, "mem restore")
    );
    try {
      const detail = inspect(db);
      return { before: [...detail.store, ...checks], embeddings: detail.embeddings, trailing: detail.trailing, epoch: detail.epoch };
    } catch (error) {
      if (pending > 0) {
        // The pending migration names the cause; a second "unreadable" line would blame the file for being old.
        let epoch: number | null = null;
        try {
          epoch = getEpoch(db);
        } catch {
          // `meta` is in the baseline schema, so this is a damaged store, which the quick_check above already reported.
        }
        return { ...unread, before: checks, epoch };
      }
      throw error;
    }
  } catch (error) {
    return { ...unread, before: [unreadableStore(error)], epoch: null };
  } finally {
    db.close();
  }
}

/** Registers `mem doctor` on the CLI program. */
export function registerDoctorCommand(program: Command): void {
  program
    .command("doctor")
    .description(
      "Environment/DB health check that changes no fact or file: db path, WAL mode, foreign keys, schema tables and pending migrations, integrity, epoch, fact counts by status, source and audit_log row counts, " +
        "embedding configuration and coverage, dream configuration, how many decisions and corrections carry a why, term coverage, how much of the store fits in one recall block, when recall last surfaced a fact, how recorded prompt-hint runs ended (out of time, store unreadable, internal error), " +
        "project/path-scoped facts whose root is gone, backup snapshots, installed Claude Code hooks (can the mem on PATH run each one, is a hook in the legacy shape that `mem init claude-code` rewrites to `mem hook <event>`, " +
        "or did a probe of that mem time out), project-versus-user hook divergence, mem launch time, and wiring drift per tool. " +
        "The one network call is --probe-embeddings, which makes a single embed request to the configured embedding endpoint. " +
        "TOKEN_GOAT_MEM_PROBE_TIMEOUT_MS (integer, 100-600000, default 10000) sets how long doctor waits on each probe of the mem on PATH"
    )
    .option("--json", "Output the findings as machine-readable JSON: { findings: [{ check, status, message, remedy? }], epoch } (unstable, pre-1.0)")
    .option("--root <dir>", "Project root whose Claude Code hooks and tool config files doctor inspects (default: the current directory)")
    .option("--strict", "Exit 1 when any finding has status fail (an installed hook that cannot run, an unreadable store); without it doctor always exits 0 so a warning never breaks a script")
    .option("--probe-embeddings", "Make ONE real embed request with a tiny fixed input to the configured embeddings endpoint and report whether it answered (off by default: without this flag doctor makes no network call)")
    .action(
      guard(async (options: { json?: boolean; strict?: boolean; root?: string; probeEmbeddings?: boolean }) => {
        const homeDir = wiringHomeFromEnv();
        const wiringOpts: WiringOpts = { ...(options.root === undefined ? {} : { root: options.root }), ...(homeDir === undefined ? {} : { homeDir }) };
        const dbPath = resolveDbPath();
        // The environment checks first: none of them needs the store, so a store that is missing, corrupt, or on an older schema cannot take them down with it.
        const dream = describeDream();
        // One budget and one cache for the whole run: an identical probe runs once, and a binary that gave no answer is not probed again.
        const probeBudget = createProbeBudget();
        const hooks = [...describeHookHealth(wiringOpts, probeBudget), ...describeHookDivergence(wiringOpts), ...describeLaunchTime(wiringOpts, undefined, undefined, probeBudget), ...describeWiringDrift(wiringOpts)];
        const inspection = inspectStoreFile(dbPath, (db) => {
          const journalMode = db.pragma("journal_mode", { simple: true }) as string;
          const foreignKeys = db.pragma("foreign_keys", { simple: true }) as number;
          const tables = db
            .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .all()
            .map((row) => row.name)
            .filter((name) => !name.startsWith("sqlite_"));
          const statusCounts = FACT_STATUSES.map((status) => `${status}=${countFacts(db, { status })}`).join("  ");
          const totalFacts = countFacts(db, {});
          // Same scope as `listFactsNeedingEmbedding`: a superseded fact is never backfilled, so it must not count against the coverage denominator either -- see `countEmbeddedFacts`.
          const embeddableFacts = totalFacts - countFacts(db, { status: "superseded" });
          const sourceRows = db.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM sources").get()?.c ?? 0;
          const auditRows = db.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM audit_log").get()?.c ?? 0;
          const epoch = getEpoch(db);
          const rationale = countRationaleCoverage(db);
          // The same status pair the hint-format recall pool loads (see `--hint-format`'s `listFacts` call): anything else is withheld, so counting it here would overstate what a session can actually receive.
          const live = countEffectiveLive(db);
          const pinnedFacts = live.pinned;
          const recallableFacts = live.active + live.pinned;
          // `last_surfaced_at` outlives the `recall_log` rotation and the log can hold a row a pre-column fact lacks, so the later of the two is the latest recorded surfacing; ISO timestamps compare lexicographically, and the aggregate over both maxima skips a NULL on either side (the scalar two-argument `MAX` would return NULL).
          const latestSurfacing =
            db
              .prepare<[], { latest: string | null }>(
                "SELECT MAX(at) AS latest FROM (SELECT MAX(last_surfaced_at) AS at FROM facts UNION ALL SELECT MAX(surfaced_at) AS at FROM recall_log)"
              )
              .get()?.latest ?? null;
          // Grouped by root so one renamed directory holding forty facts reports as one missing root, not forty -- and so each root is stat'd once however many facts hang off it.
          const scopedRoots = db
            .prepare<[], { scope_root: string; scope_repo: string | null; c: number }>(
              "SELECT scope_root, scope_repo, COUNT(*) AS c FROM facts WHERE scope IN ('project','path') AND scope_root IS NOT NULL GROUP BY scope_root, scope_repo"
            )
            .all();
          const orphaned = scopedRoots.filter((row) => !existsSync(row.scope_root));
          // `scope_repo IS NULL` split: recall binds a project fact by `scope_root` OR repository identity (see `describeScopePlacement`'s doc comment), so an orphaned root with a `scope_repo` is still reachable and must not be reported as unreachable.
          const relocated = orphaned.filter((row) => row.scope_repo !== null);
          const unreachable = orphaned.filter((row) => row.scope_repo === null);
          return {
            store: [
              finding("store", "ok", `db: ${dbPath}`),
              finding("store", "ok", `journal_mode: ${journalMode}`),
              finding("store", "ok", `foreign_keys: ${foreignKeys === 1 ? "on" : "off"}`),
              finding("store", "ok", `tables: ${tables.join(", ")}`),
              finding("store", "ok", `epoch: ${epoch}`),
              finding("facts", "ok", `facts: ${statusCounts}  (total ${totalFacts})`),
              finding("store", "ok", `sources: ${sourceRows}`),
              finding("store", "ok", `audit_log rows: ${auditRows}`),
            ],
            embeddings: describeEmbeddings({
              recorded: getEmbeddingMeta(db) ?? null,
              embeddedFacts: countEmbeddedFacts(db, { excludeSuperseded: true }),
              totalFacts: embeddableFacts,
            }),
            trailing: [
              ...describeFacets(countFactsWithTerms(db), totalFacts),
              ...describeWhyCoverage(rationale.withWhy, rationale.total),
              ...describeLastSurfaced(latestSurfacing, recallableFacts, new Date()),
              ...describeHintBudget(recallableFacts, pinnedFacts),
              ...describeScopePlacement(
                unreachable.length,
                unreachable.reduce((sum, row) => sum + row.c, 0),
                relocated.length,
                relocated.reduce((sum, row) => sum + row.c, 0)
              ),
            ],
            epoch,
          };
        });
        const probe = options.probeEmbeddings === true ? [await probeEmbeddings()] : [];
        const findings: Finding[] = [
          ...inspection.before,
          ...inspection.embeddings,
          ...probe,
          ...dream,
          ...inspection.trailing,
          // Read from the file beside the store, not the store, so an unreadable store still shows how many hook runs met it.
          ...describeHookOutcomes(summarizeHookOutcomes(dirname(dbPath))),
          checkBackups(resolveBackupDir(), inspection.epoch, new Date()),
          ...hooks,
        ];
        // `epoch` is the store's, 0 when there is no store yet, and null when a store exists but could not be read.
        const report = { findings, epoch: inspection.epoch };
        writeOutput(options.json, report, () => renderFindings(report.findings));
        // Exit 1 is the user-error code of the CLI contract (see cli.ts): "your setup needs attention".
        if (options.strict === true && report.findings.some((entry) => entry.status === "fail")) {
          process.exitCode = EXIT_USER_ERROR;
        }
      })
    );
}
