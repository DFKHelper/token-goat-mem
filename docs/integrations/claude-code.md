# Claude Code + Token-Goat Mem Integration

Shell-out patterns and hook wiring for Claude Code.

## Quick start: `mem init claude-code`

Once `mem` is on PATH (see Installation below), wire it into Claude Code in one command:

```bash
mem init claude-code --root .          # writes .claude/settings.json + CLAUDE.md (only CLAUDE.md once user hooks cover every event; a hook for an event they do not cover stays in the project file)
mem init claude-code --user            # writes ~/.claude/settings.json instead (no CLAUDE.md)
mem init claude-code --dry-run         # preview what would be written, without touching disk
mem init claude-code --force           # write hooks even if the PATH mem binary can't run them
```

This writes exactly the `SessionStart`, `UserPromptSubmit`, `Stop`, and `PreCompact` hooks and the `CLAUDE.md` instructions documented below (as marked blocks/stamped entries), so it's safe to re-run: re-running upgrades mem's own entries in place instead of duplicating them, and a pre-existing hand-written entry with the same identity aborts the write with a conflict error instead of being silently overwritten -- except a hook whose command matches mem's own invocation shape for that event, an orphan left by an install that predates stamping, which is adopted in place and stamped instead of treated as a conflict. `mem uninstall claude-code` reverses exactly what `init` wrote and nothing else. Claude Code runs project and user hooks both, skipping a duplicate only when the command text is identical, so a project `init` removes mem's hook from the project `.claude/settings.json` for each event the user-level hooks already carry, rather than doubling that event. An event the user-level hooks do not carry keeps its project hook, and the `CLAUDE.md` block is written either way. Once the user-level hooks carry all four events, `CLAUDE.md` is the only file `init` writes (the project settings file is deleted if mem's hooks were all it held). `mem uninstall claude-code` is unaffected: it removes the project hooks and the `CLAUDE.md` block regardless of what the user-level hooks cover. See `mem init --help` / `mem uninstall --help` for the full flag reference.

Before writing anything, `mem init claude-code` resolves whatever `mem` binary is actually on PATH (which may not be this same install -- PATH is looked up fresh, not assumed) and checks it against the hooks it's about to write. If that binary can't run them -- missing entirely, or missing the `mem hook` command or one of its event names -- `init` refuses and names the binary's path and version instead of writing hooks that would fail silently at session time; pass `--force` to write them anyway. A probe that gets no answer within 10 seconds is reported as "could not probe" that binary, not as an old binary; `init` still refuses, and the message suggests re-running later or `--force`. `mem doctor` runs the same check against whatever hooks are already installed, any time you want to re-verify.

The rest of this doc is the manual version -- what `mem init claude-code` does under the hood, and useful if you want to wire it by hand or understand exactly what changed.

## Installation

Mem must be on PATH for Claude Code to invoke it:

```bash
npm install -g token-goat-mem
mem --version   # verify installation
mem epoch       # confirms the CLI and SQLite store are wired (prints a number)
```

**Which mode to pick.** `--root` writes `.claude/settings.json` inside the project, which most repos
commit -- so the hook is shared with everyone who clones. That is safe (the hook is guarded and exits
0 for anyone without mem on PATH, see below), and it is what you want when the whole team uses mem.
`--user` writes `~/.claude/settings.json`, which never leaves your machine: pick it when mem is your
personal tool rather than a project convention. Either way each user reads their own store at
`~/.mem/mem.db` -- installing the hook does not share facts.

## Direct invocation from Bash

Use `mem` as a regular CLI in Bash tool calls. `--kind` is required on every `remember`:

**Remember a preference:**
```bash
mem remember "uses pnpm not npm" --kind preference --scope project --root . \
  --anchor "file-newer-than pnpm-lock.yaml package-lock.json"
```

**Recall project facts:**
```bash
mem recall --hint-format --root .
```

(`--hint-format` ignores `--kind`/`--scope` filters -- it always returns every in-scope kind under its own per-kind caps. Use `--kind`/`--scope` only on plain `mem recall`, without `--hint-format`.)

**Show one fact / list all facts:**
```bash
mem show <id>
mem list
```

See `mem --help` and the README for the full CLI reference.

## Fail-open behavior

If `mem` is missing, times out, or returns unparseable output, Claude Code continues without memory hints. No exceptions, no halts. Wire memory as a convenience layer, not a dependency.

## Hook integration via settings.json

Claude Code's `SessionStart` hook runs a command when a session starts, and its `UserPromptSubmit` hook runs one before each prompt is processed; both add their stdout to Claude's context, which makes them exactly the injection points memory hints need. Every hook receives a JSON envelope on stdin carrying a `session_id` (and, for `UserPromptSubmit`, the submitted text in `prompt`); `mem hook <event>` parses that envelope itself, so no `jq` or other helper is needed on PATH. Add to `.claude/settings.json` (project) or `~/.claude/settings.json` (user):

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "if command -v mem >/dev/null 2>&1; then mem hook session-start || printf 'TGMEM/2\\nfooter  mem recall failed (exit %s); run mem doctor\\n' \"$?\"; fi",
            "timeout": 45
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "if command -v mem >/dev/null 2>&1; then mem hook user-prompt-submit || printf 'TGMEM/2\\nfooter  mem recall failed (exit %s); run mem doctor\\n' \"$?\"; fi",
            "timeout": 45
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "if command -v mem >/dev/null 2>&1; then mem hook stop || echo \"mem reflect failed (exit $?); run mem doctor\"; fi"
          }
        ]
      }
    ],
    "PreCompact": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "if command -v mem >/dev/null 2>&1; then mem hook pre-compact || echo \"mem scan-session failed (exit $?); run mem doctor\"; fi"
          }
        ]
      }
    ]
  }
}
```

Each command names only the event: `mem hook <event>` with `<event>` one of `session-start`, `user-prompt-submit`, `stop` or `pre-compact`. The flags and the project root live in the binary, not in the settings file, so a `mem` on PATH that is newer or older than the one that wrote the file still runs the right handler. Each event runs the handler a flag-carrying hook used to name: `session-start` is `mem recall --hint-format --hook-stdin`, `user-prompt-submit` adds `--delta`, `stop` is `mem reflect --hook-stdin`, and `pre-compact` is `mem scan-session --hook-stdin --quiet`, each with `--root` set to the project root. That root is `CLAUDE_PROJECT_DIR` when Claude Code sets it, else the `cwd` in the hook envelope, else the current directory. An event name `mem hook` does not know is a usage error.

A settings file written by an older mem carries the flag-carrying form instead (`mem recall --hint-format --hook-stdin ... --root "$CLAUDE_PROJECT_DIR"`). Those hooks keep running. `mem doctor` reports them as a `legacy hook shape` warning that names the events, and re-running `mem init claude-code` (add `--user` for the user-level file) rewrites them in place to `mem hook <event>`. An install never rewrites a `mem hook` command back to the flag-carrying form.

`mem init claude-code` also writes a `timeout` of 45 seconds on the two recall hooks, `SessionStart` and `UserPromptSubmit`, as the JSON above shows. The bound sits above a loaded machine's node start (5 to 11 seconds) plus most of the 30 second store busy wait, so a recall that queues behind a writer still finishes, yet it is far below Claude Code's 600 second default, so a recall stalled for longer is cut off instead of holding up the session. The `Stop` and `PreCompact` hooks get no `timeout` field and keep Claude Code's default: they scan a transcript that can take longer than any fixed bound, and a cut-off scan would lose captures. A `timeout` already on an entry, a value you set by hand included, is never replaced. Re-running `mem init claude-code` adds the 45 seconds to a recall entry an older mem wrote without one, in place and without a second entry.

Every new session then opens with the `TGMEM/2` hint block (or just the bare `TGMEM/2` header line on an empty store), which Claude simply ignores when there are no fact lines. The `SessionStart` envelope carries no prompt, so that recall is ordered by recency as before; what it surfaced is logged under the session's id.

Each prompt then gets a `TGMEM/2  delta=1` block ranked by what was just asked. The `user-prompt-submit` event runs `mem recall` with `--hook-stdin` and `--delta`: `--hook-stdin` takes the envelope's `prompt` as the recall query, and `--delta` leaves out every fact already surfaced to this `session_id` (by `SessionStart` or an earlier prompt) that does not match the current prompt, so repeated recalls in one session never re-send filler Claude already has. A fact that does match the prompt is re-sent even if it was surfaced before: Claude Code compacts context over a long session, and a fact that was sent as filler early on must still arrive when it becomes the answer. A prompt whose relevant facts have all been sent gets just the `TGMEM/2  delta=1` header line. `--delta` is opt-in per call: a plain `mem recall --hint-format` in the same session still returns the full set, and the `delta=1` header marks the partial one so no consumer can mistake it for a complete block. The log is kept in the store's `recall_log` table and pruned by `mem epoch --gc` after 30 days; `mem recall --stable` never writes to it. If the envelope is missing, malformed, or has no `session_id`, the recall falls back to an unranked full response and still exits 0, because a hook that fails is worse than a hook that returns unranked facts.

The last two hooks are the capture half, and the only ones that run after the user has actually said something. `Stop` and `PreCompact` are also the only events whose envelopes carry `transcript_path`, which is what their capture reads -- `mem reflect` under `Stop`, `mem scan-session` under `PreCompact`, over the same scanner. It matches sentences against a fixed table of durable-statement openers -- `remember that`, `from now on`, `always`/`never`, `don't`, `we decided`, `we should`/`let's` followed by `always`/`never`, `decision:`, `rule:` -- and files each match as a **pending** suggestion. The opener has to be the first thing said, past a closed list of discourse fillers (`please`, `also`, `so`, `ok`, `note that`) that may precede it: "Please always run the linter" is the same instruction as "Always run the linter", while "I never got that to work" is narration and stays out. What gets stored is the whole sentence, filler and all -- a fact whose text was quietly edited is a fact you never said. No model is involved, so the same transcript always yields the same candidates, and nothing it produces can be recalled until you resolve it with `mem review --promote <id>` or `--reject <id>`. A rejected suggestion stays rejected: the dedup matches on the fact's text, so a later scan of the same session will not re-file a decision you already made.

Only text the human typed is considered, and that is a narrower set than it sounds. A transcript stores a great deal under the user role, because that is how the protocol carries it: tool results, `<system-reminder>` injections (often a verbatim copy of this very file), slash-command payloads and their stdout, relayed subagent reports, and compaction summaries of Claude's own earlier output. A scan that treated any of those as user speech would let a file mem reads dictate what mem remembers. `mem scan-session` rejects each channel: tool-result blocks and envelopes, entries flagged as meta or as a compaction summary, entries the host attributes to a non-human origin, and blocks carrying a command or task-notification wrapper -- and it strips `<system-reminder>` spans out of otherwise genuine turns. Run against a real 33 MB session, that is the difference between 28 proposed facts and none: every candidate the first version found came from one of these channels rather than from the user.

`Stop` then asks the agent that said those sentences to resolve them while it still knows what it meant. When the scan filed something new, `mem reflect` answers the hook with `{"decision":"block"}` and a worklist as the reason: each new suggestion beside the live facts it most resembles, and the three resolutions in the order to try them -- update the related fact (then reject the suggestion as merged into it), promote it as new, or reject it. Update comes first because a restated preference filed as a second fact is two facts to keep in sync. The block is keyed to what *this run* filed, not to a remembered "already asked" flag: a sentence already in the store is a sighting and files nothing, so a second stop over the same transcript is silent. It never blocks while the envelope's `stop_hook_active` is set, since the agent is then already continuing because of a Stop hook and blocking again would loop. Run `mem reflect --root .` yourself for the same worklist over everything pending in the project.

`PreCompact` runs `mem scan-session --quiet` and stays quiet because a compaction has no agent turn to answer a worklist. Whatever it files is a sighting by the time `Stop` scans the same turns, so `Stop` does not prompt for it either -- the agent past the compaction boundary no longer holds the context to judge it; it waits in `mem reflect` / `mem review`. Turn capture off by deleting those entries -- capture through the CLAUDE.md block below still works without them.

`PreCompact` scans the same transcript as `Stop` for a reason `Stop` alone cannot cover: `Stop` fires when a turn ends, so a session long enough to be compacted mid-task has had everything before the compaction boundary summarized away by the time the next `Stop` reads the transcript -- and a session that is killed, closed, or interrupted rather than ending a turn cleanly never fires `Stop` at all, leaving the whole transcript captured by nothing. `PreCompact` is the one event guaranteed to fire while the pre-compaction transcript still exists on disk. Scanning the overlap twice is free: every candidate whose text is already stored is skipped before capture, so the second scan files nothing the first one already did.

`.claude/settings.json` is typically committed and shared, so these hooks also have to work for a collaborator who has never installed mem. The `command -v mem >/dev/null 2>&1` guard skips the call entirely when `mem` isn't on PATH -- the `if` body never runs, so a machine with no mem stays silent, matching the fail-open contract described above. That is a different case from mem being on PATH and exiting nonzero, which now falls through to a fallback instead of being swallowed the same way: the recall hooks' fallback is a `printf` emitting a bare `TGMEM/2` response with a `footer` line naming the failed exit code, and the capture hooks' (`Stop`/`PreCompact`) fallback is a plain one-line `echo` notice, since those two aren't on the TGMEM wire. Collapsing "present but broken" into "absent" behind a bare `|| true` is what let a stale PATH binary's hooks fail silently for days with nothing to show for it; this fallback is the fix, run `mem doctor` to see which binary PATH actually resolves `mem` to and whether it supports what's installed.

On Windows, `mem init claude-code --user` writes a different shape into `~/.claude/settings.json`, because npm's `mem` shim is a shell wrapper that slows every hook event. Each command becomes `if [ -f "<bundle>" ]; then node "<bundle>" hook <event> || <fallback>; elif command -v mem >/dev/null 2>&1; then mem hook <event> || <fallback>; fi`, where `<bundle>` is the installed `token-goat-mem.mjs` (forward slashes, taken from the running install) and the fallback is the same one described above. If the bundle is gone, for example after an uninstall, the hook drops to the plain `mem` guard. A bundle path containing `"`, `$` or a backtick is refused and the plain shape is written instead. Project hooks (`.claude/settings.json` in a repo) and every non-Windows install keep the plain `command -v mem` command, since the former is shared with collaborators on other machines. Re-running `mem init claude-code --user` upgrades an old-shape hook in place, `mem uninstall claude-code --user` removes either shape, and `mem doctor` treats the two launchers as the same invocation when comparing project and user hooks. Its `launch-time` finding times one `mem --version` launch and warns above 300 ms, suggesting that re-run on Windows; it measures nothing when no hook is installed or every installed hook launches an existing bundle directly.

## Instruction wiring via CLAUDE.md

The complement to the hook: tell Claude *when to write*. Add to your project's `CLAUDE.md`:

```markdown
## Memory

This machine has token-goat-mem installed. Do not wait to be asked to run
`mem remember` — when I say things like "remember that...", "always...",
"from now on...", "never...", "don't...", or otherwise state a durable
preference, decision, or correction, persist it yourself, right then:
`mem remember "<short fact>" --kind preference|decision|fact|correction --scope project --root .`
Use --subject/--value for anything that can be contradicted later.
Add `--why "<reason>"` to a decision or correction so a later session reads the
reason before relitigating it.
Add `--anchor "<predicate> <args>"` when a fact can be re-verified later instead
of staying caveated forever, e.g. `--anchor "file-exists pnpm-lock.yaml"`.
Predicates: file-exists, file-absent, file-newer-than, file-contains, file-not-contains, glob-exists,
git-branch-is, git-tracked, package-version, valid-until, newest-of.
The anchor path must stay inside --root (no "..", no absolute path).
Pass `--host claude-code` on `mem remember` and `mem suggest` so the row
records which tool captured it.

When a fact you recalled actually informed the work, mark it: a recall's
footer line carries a `mem used ... --session-id ...` invocation naming every
fact that recall surfaced and the session it logged under. Those ids are
candidates, not a verdict: run it with only the ids that actually informed the
work (and the same --session-id), not the whole list. Recall ranks partly on
this signal, and nothing else produces it.
```

## Embedding memory into Claude Code

Memory hints reach Claude Code through the `SessionStart` and `UserPromptSubmit` hooks that `mem init claude-code` writes to your `.claude/settings.json`. The first reads facts from the local store at session start and surfaces them at the top of context, each annotated with a freshness verdict; the second surfaces, before each prompt, only the facts relevant to that prompt that the session has not seen yet. No separate wiring or setup is needed beyond `mem init`.

When token-goat is also installed, it reads `mem epoch` (a monotonic integer) and folds the value into its compaction manifest as a cache-invalidation key, but does not consume hints from `mem recall`. Token-goat *can* call `--hint-format` to request `TGMEM/2` formatted output; the format is documented and published so a future host tool can adopt it, but no tool consumes it today.

To verify the wire format is understood:
```bash
mem recall --hint-format --root .
```

Returns a `TGMEM/2` header, one line per fact plus a shared `footer` line when at least one fact was returned, or just the bare `TGMEM/2` header line with nothing else on an empty store (`--hint-format` never prints `no matching facts` -- that string is only emitted by plain `mem recall`).

## Typical workflow

1. **Start of session:** the `SessionStart` hook surfaces prior facts at the top of context, each with a freshness verdict.
2. **Each prompt:** the `UserPromptSubmit` hook adds a `delta=1` block of facts ranked against the prompt text -- those matching it plus any not yet surfaced this session -- or just its header line when there is nothing new.
3. **During work:** Claude writes facts as decisions land: `mem remember "chose Postgres for JOIN semantics" --kind decision --scope project`.
4. **End of a turn, and before each compaction:** the `Stop` and `PreCompact` hooks scan the transcript for durable-statement sentences and file them as **pending** suggestions -- nothing they find is recallable until it is resolved. When a turn's `Stop` filed something new, Claude is handed the `mem reflect` worklist and resolves each suggestion before stopping, updating an existing fact before creating one.
5. **End of session:** optional `mem review --root .` to audit what's stored and resolve pending or anchor-contradicted facts.
6. **Next session:** the same facts re-surface, with verdicts telling Claude which ones to re-verify.

## Shell quoting

Fact text is a single positional argument. Single-quote it to avoid shell expansion; double-quote when you *want* expansion:

```bash
mem remember 'uses pnpm not npm' --kind preference
mem remember "Picked $FRAMEWORK for perf" --kind decision
```

Anchor predicates take multiple space-separated arguments, so quote the whole predicate:

```bash
mem remember "auth schema is indexed" --kind fact --root . \
  --anchor 'file-exists schema.sql'
```

## Debugging

```bash
mem epoch       # store reachable? prints the write epoch
mem list        # everything stored, one line each
mem review      # pending / contested / anchor-contradicted facts
mem show <id>   # full provenance of one fact
mem forget <id> # soft-delete a stale fact
mem doctor      # includes hook health: which mem PATH resolves hooks to, and whether it can run them
```

If a `remember` is rejected with `possible secret detected`, the fact matched Mem's secret/entropy screen. If it is genuinely not a secret, add the exact value to `.mem/allowlist` in the project root, as the error message instructs.

The same refusal can hit editing or promoting a fact `mem scan-session` captured, when a credential word in the transcript path (a directory named for a password, say) makes the session id in its source ref look like a secret. Such a fact is exempt only while its own creation record proves the ref was stamped; after a `mem import --from-json` re-import, after `mem epoch --gc` pruned that record, or on a store from before the marker, the screen fails closed. Add the session id to `.mem/allowlist` and the same edit is accepted.

`mem init claude-code` and `mem doctor` check that the `mem` on PATH can run each hook by probing it, and wait up to 10 seconds per probe by default. Set `TOKEN_GOAT_MEM_PROBE_TIMEOUT_MS` (an integer from 100 to 600000 milliseconds; any other value is refused) to change that. A probe that gets no answer is reported as "could not probe", and `mem init claude-code` retries it once at three times the budget before refusing. A binary that cannot run at all is reported with the remedy "reinstall token-goat-mem or fix PATH". A hook found in the project's `.claude/settings.json` is probed through the `mem` on PATH, never by running a bundle file the project names.

## See also

- `README.md`: full CLI and anchor-predicate reference
- `AGENTS.md`: agent-facing command and data-model summary
- `docs/integrations/codex.md`: the same patterns for Codex
