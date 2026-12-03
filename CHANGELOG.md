# Changelog

All notable changes to Token-Goat Mem are documented in this file. **This file is the canonical version history** — `package.json` mirrors the latest release; if a version string anywhere disagrees with this file, this file wins. Format follows Keep a Changelog. Token-Goat Mem follows Semantic Versioning starting at 1.0.

## [Unreleased]

### Fixed

- **A first or cursor-less scan of a transcript over 16 MiB reads only its last 16 MiB.** An unusable cursor counts as no cursor.

## [0.6.1] - 2026-12-02

### Added

- **`mem dream` uses your installed `claude` or `copilot` CLI when no URL is set.** It names the backend on every run, in text and `--json` output. The README documents local-model setup for Ollama, LM Studio and llama.cpp.

### Changed

- **`mem doctor` names the dreaming backend.** Its `dreaming:` line reports the backend `mem dream` would pick: a URL's model and host, a `claude` or `copilot` CLI found on PATH, or `off` with what to install or set. Only PATH presence is checked, not login state.

- **`mem epoch --gc` counts held rows apart from contradictions.** A row the eligibility gate demotes to `pending` is reported as `held=N`; `contradictions_resolved=N` counts only contradictions. `mem review --promote` prints `<id> stays held as <status>, not promoted` with the hold reason when the gate keeps the row held, instead of `promoted`.
- **Stored-active rows the gate holds read as pending.** `mem review` lists them in the pending bucket, `mem show` prints their hold reason, and `mem doctor` counts recallable facts without them. `mem doctor` reports a pending migration as `schema: N migration(s) pending (applied the next time a command opens the store)`, since doctor opens the store read-only and runs no migration.
- **Derived rows from exports made before this version import as pending.** The export trust tag is now version 2 and covers `approved_by`, `why`, `anchor`, `source_ref`, `scope_root`, `captured_at` and `confidence`; `mem import --from-json` keeps a row's approval only when its version-2 tag verifies, so a version-1 export's derived preferences and imperatives land pending for `mem review`.
- **Previously reviewed derived rows need review again, and legacy unapproved derived preferences show as pending.** There is no backfill: every row written before this version has no approval, so a derived row approved under the old rules is held until `mem review` approves it again, and a legacy unapproved derived preference shows as `pending` in `mem list`/`mem show` even where its stored status still reads `active`.
- **`mem restore` clears every approval and re-screens the restored rows.** A restored derived preference, or a derived fact whose text reads as an imperative, lands pending until `mem review` approves it again, and a row the injection screen holds lands pending too (for a user row, only through its provenance fields). Each held row writes an `eligibility_held` audit row naming the hold, and the restore writes one `restore` audit row counting the cleared approvals and the held rows.
- **An unapproved derived fact never displaces a user-sourced or approved fact.** When an unapproved derived fact has a different value from such a fact on the same subject and scope, it is held as `pending` with a hold reason that names the subject. The existing fact is not superseded or contested by it. This applies when contradiction resolution runs, for example `mem epoch --gc`. Duplicate merge (`mem consolidate --apply`) also keeps the trusted fact over an identical unapproved derived copy.
- **Held facts never join a duplicate cluster.** Duplicate detection clusters live facts only, so a held fact cannot tie live duplicates into one cluster.

- **The hook sends the memory block once per context window, not on every prompt.** The UserPromptSubmit hook sends the block on the first prompt after a session start or a compaction and nothing on the prompts after it, since the block is already in the host's context. A session start, or the PreCompact hook, opens a new window.

- **Changing an approved fact's text, subject, value, kind or source type clears its approval.**

### Fixed

- **A hung host CLI is killed with its whole process tree at `--timeout`, and its output is capped.** `mem dream` kills the `claude` or `copilot` process and its descendants when a call times out, and rejects a call whose stdout passes 1 MiB.

- **A held fact no longer links two projects' facts, and an exported held fact verifies on re-import.** A held fact that matches two project scopes no longer links their facts for contradiction resolution. An exported held fact whose stored status lagged its effective status now verifies when the unchanged export is re-imported.
- **An explicit restatement of a held derived preference stays live, and `mem list --status` matches the status it prints.** An explicit `mem remember` of the same text, with no source ref, of a stored-`active` derived preference that the gate holds now reaffirms it as a live user-sourced fact instead of holding it pending. `mem list --status` filters on the effective status it prints, and `getGroundTruthFacts` withholds such a row. Consolidation no longer lets an unapproved derived global fact supersede a trusted project fact.
- **`mem export --status` matches the status each row prints, and a verified import keeps the signed `prior_status`.** A lag-held row now exports under the status it prints, so `--status active` omits it and `--status pending` includes it. An unchanged export of an approved derived preference re-imports with its signed `prior_status` instead of `pending`.
- **`mem dream` stops the host CLI and its children on Ctrl+C or SIGTERM.** The handlers kill the host CLI's process tree while a call runs, then re-raise the signal so its default action applies.
- **`mem edit` status changes are written to the audit log.** A status change on a held fact records the held event instead of a plain status change.
- **Restating a held fact matches the existing row instead of storing a duplicate.** A fact held by the secrets screen stays held.
- **`mem hook <event>` honors `TOKEN_GOAT_MEM_SKIP_HOOKS` and exits silently, even for an unknown event name.**
- **A new `audit_log` index on `(event, fact_id)` speeds the held-fact lookup.**
- **Plain recall shows a fact held by the injection screen as its id and a `held by the injection screen` note in place of its text.**
- **Every retrieval call must pass the injection screen's hold set, because `RetrievalOptions.screenHeldIds` is a required field.**
- **When a leftover child holds a host CLI's stdout open after the CLI exits, `mem dream` ends the call at a grace timer and writes a stderr line saying the process tree was asked to stop, and it says so when the tree was not confirmed stopped.**

### Security

- **`mem dream` restricts the tools of the CLI it launches.** `claude` runs with no tools (`--tools ""` and `--safe-mode`). `copilot` runs with `--deny-tool shell`, `--deny-tool write` and `--deny-tool url`, plus `--no-custom-instructions` and `--disable-builtin-mcps`.
- **`mem dream` removes `COPILOT_ALLOW_ALL` from the launched CLI's environment.** The child inherits no allow-all setting from the parent and runs with `TOKEN_GOAT_MEM_SKIP_HOOKS=1` set.
- **`mem dream` writes its destination to stderr.** The line reads `mem dream: facts may be sent to <provider> (<name>)`.
- **An `http://` `TOKEN_GOAT_MEM_DREAM_URL` is refused unless its host is loopback.** Loopback means `localhost`, `127.0.0.0/8` or `::1`.
- **The URL backend caps the reply body it reads and cancels the body of an error response.**

## [0.6.0] - 2026-10-21

### Added

- **`mem doctor` says how often hint runs ran out of time.** Every hint run (`mem hook session-start`, `mem hook user-prompt-submit` and `mem recall --hint-format`) appends one line recording how it ended (`ok`, `out-of-time`, `store-unreadable` or `internal-error`), its duration and how many anchor checks the retrieval budget cut short, to `hook-outcomes.log` beside the store. The file rotates to `hook-outcomes.log.1` at 256 KiB, and a write that fails never changes a hook's output or exit code. `mem doctor` reads both files and prints a `hint runs:` line with the run count, each outcome count, the cut-short anchor checks and the 95th-percentile duration; it warns when more than 1 run in 100 ran out of time. The programmatic `HintFormatResult` gained `outcome`, `elapsedMs` and `anchorBudgetHits`.
- **`mem show` and `mem review` say why a fact is `unverified`.** The freshness verdict now prints as `unverified (<reason>)`, where the reason is `no-anchor` (the fact carries no anchor), `root-missing` (the directory the anchor is checked against is gone), `out-of-scope` (the query root does not cover the fact's root, or the fact has no recorded root to check from, so the anchor cannot be checked from there), `undecidable` (the predicate could not decide, for example a missing tool or an unreadable input) or `out-of-time` (the time budget ran out before the check finished). `mem show --json` adds a `freshnessReason` field, present only when the verdict is `unverified`.
- **`npm run eval -- --check` fails on a ranking regression.** It compares the ranking-quality numbers against the committed `eval/expected.json`, and `npm run eval -- --write-expected` regenerates that file after an intended change. CI runs the check.

### Changed

- **A hint run that runs out of time still sends the pinned facts.** Instead of an empty block, a `--hint-format` response carries the pinned facts (the same reserve as a normal run) followed by the footer `pinned facts only; retrieval ran out of its time budget and the rest was cut for time -- mem recall shows them`. With no pinned fact the response is unchanged: no fact lines and the existing `hint set empty; ...` footer. `TGMEM/1`, which has no footer line, still returns nothing.
- **`mem epoch --gc` prunes old anchor verdicts.** It deletes `anchor_cache` rows verified more than 90 days ago, and rows stamped more than a day in the future, and reports the count as `pruned_anchor_cache_rows=N`. A pruned verdict costs one re-check on the next recall that needs it.

### Fixed

- **A hint-outcome log rotation killed half way no longer strands its history.** A `.1.<pid>.tmp` left by a process killed between claiming the live log and moving it was never read again, so `mem doctor` never counted it. The next rotation folds back any such file whose process is gone, into the live log or into `.1` when that is absent, and never touches a running process's file. A rotation that fails part way (the live log vanished before the claim) no longer drops the record that triggered it.
- **A `git-tracked` verdict is no longer cached from an index rewritten in the same timestamp tick.** The cache witness for `git-tracked` is the index's stat, which cannot tell two rewrites apart inside one tick at the same size on a filesystem whose ctime does not move. A verdict is now persisted only once `.git/index` is more than two seconds older than the check (git's own racy-index rule), so a rewrite inside the window is re-evaluated, never served from cache.
- **A stale-lock takeover can no longer let two `mem init` runs write one file at once.** A taker that judged a managed file's lock stale used to rename it aside and put it back if it turned out live, but a third writer could take the empty path in between, so the live holder lost its lock and the last write dropped the other tool's marker. The taker now re-judges the lock under a sibling `.takeover` lock and removes it only if it is still stale, never moving a lock out of its path.
- **A `.takeover` lock left by a killed `mem init` no longer blocks every later run.** A process killed while it held the sibling `.takeover` lock left it behind, so each later `mem init` or `mem uninstall` on that file waited out its budget and failed naming only the main lock. A takeover lock whose recorded process is gone (or that records none and is over 5 seconds old) is now cleared, and the wait-expired error also names the `.takeover` file when one stands.
- **`--stable` now orders the pins a timed-out hint run emits.** The time-out response kept rank order for its pinned facts while a healthy run sorted them by fact id.
- **The hint-run outcome log no longer loses its retained history to a concurrent rotation.** A process that read the live log as over 256 KiB could rename another process's fresh, small log over `hook-outcomes.log.1`; the live file is now claimed first and only promoted to `.1` if it is still over the cap, otherwise merged back.
- **A file rewritten at the same size and mtime no longer keeps its cached verdict.** The cache witness for `file-contains`, `file-not-contains` and `package-version` now includes a hash of the bytes evaluated, and the witness for the git index also includes ctime and inode, so content replaced with the same size and a restored mtime is re-checked instead of surfacing the old `affirmed`.
- **A restated fact is screened as a whole before it is kept.** `mem remember` of an existing sentence (or of a pending suggestion it promotes) now screens the text, subject, value, anchor, why and source excerpts the fact will hold afterwards, with the restated source ref, anchor or why laid over the stored ones. Two captures that each passed alone can no longer assemble a fact the single capture with both fields would refuse (for example a credential-worded why plus a high-entropy source ref); the second is refused the same way, with the same message and exit code, and the stored fact is left untouched.
- **Recall order is the same on every run.** Facts with equal scores and equal capture times were left in store order; ties now break on fact id, in plain code-unit order, so the same store always recalls in the same order.
- **`mem show --related` lists equally related facts in one order.** Related facts with the same score and capture time were left in store order; ties now break on fact id, the same plain code-unit order recall uses.
- **`mem dream`, `mem review` and `mem epoch --gc` order equal facts the same way on every run.** Facts with the same capture time (or, for `--gc`, the same time they were superseded) were left in store order, which decided which facts `mem dream` sent, how `mem review` listed pending facts, and which superseded facts the row cap removed; ties now break on fact id. `--stable` output (`mem recall` and the hint format) now sorts ids in plain code-unit order, the same as recall, instead of by locale.
- **A hint run keeps time for the work after the anchor checks, and cuts the right facts when time runs out.** Anchor checks used the whole remaining budget and left nothing for ranking, formatting and recording the result, so a slow filesystem could push a run past its budget. A fixed 25 ms is now held back, and freshness is checked in rank order (pinned facts first), so the facts cut short to `unverified` are the lowest-ranked ones. A run that times out also keeps the anchor verdicts it had already computed instead of discarding them.

## [0.5.5] - 2026-10-16

### Changed

- **The first open of a new store commits its schema once.** `facts`, `audit_log`, `meta` and the starting epoch were created as seven separate commits, each its own disk flush, on the first `mem` call that created a store; they now share one immediate transaction. Opening a store that already exists is unchanged: it takes no transaction and no extra write lock.
- **The pre-commit hook and CI scan for committed secrets.** `.githooks/pre-commit` now runs `gitleaks dir . --config=.gitleaks.toml --redact --exit-code 1 --no-banner` before lint, typecheck and the guards, and refuses the commit when `gitleaks` is not on `PATH` instead of skipping the scan. A `secrets` job in `.github/workflows/ci.yml` runs the same command with a pinned gitleaks release. `.gitleaks.toml` allowlists only the paths that hold fake secrets by design (`tests/`, build and dependency output), never `src/` or `scripts/`. See [CONTRIBUTING.md](CONTRIBUTING.md#test-tiers).

### Fixed

- **The pre-commit hook is now executable in the index, so the secret scan runs on Linux and macOS.** `.githooks/pre-commit` was tracked as mode 100644, and POSIX git skips a hook that is not executable, so the gitleaks scan never ran there. It is now 100755, the docs guard asserts the index mode, the `#!/bin/sh` line and LF endings, and a POSIX-only test runs the hook with no `gitleaks` on `PATH` and checks it exits 1.
- **A `mem init` lock file is never visible without its pid.** The lock was created empty and its pid written a moment later, so a second run reading it in between saw a lock with no owner. The pid is now written to a private file and hard-linked into place, so the lock appears already holding it; a filesystem that cannot hard-link creates it in place as before. The five-second takeover of a pidless lock stays only for one an older mem left.
- **A `npm i -g` whose hook install hangs no longer leaves the hang's helper processes running on Linux and macOS.** The postinstall stopped `mem init claude-code --user` after `TOKEN_GOAT_MEM_POSTINSTALL_TIMEOUT_MS`, but a process that init had started kept running after the install finished. Init now runs in its own process group on those systems, and the timeout stops the whole group. Windows already stopped them with init, and is unchanged. The group stop also refuses a pid that is not an integer above 1, which no current caller can pass.
- **Two `mem init` runs finding the same crashed run's lock no longer both take it over, and a lock file with no pid no longer blocks for ten seconds.** Taking over a lock whose process was gone removed it after checking it, so two runs that both judged it stale could both remove it and both write the file. The lock is now renamed aside, so only the run whose rename succeeds goes on; a run that renamed a lock another run had just recreated puts it back. A lock file holding no pid is taken over once it is five seconds old (a fresh one is still waited for, since its creator may be about to write its pid). A lock whose pid was reused by an unrelated live process is still waited for, since telling them apart needs a platform process query.
- **A crashed first open no longer leaves its seed file behind for good.** The private `mem.db.seed-<pid>-<uuid>` file a first open converts to WAL stayed in the mem home when the process died before cleaning it up, and a failure while removing it could fail a first open that had otherwise succeeded. Every open now removes seed files whose recorded process no longer exists (by liveness, never by age, so a seed a live opener is still writing is kept), and a seed that cannot be removed no longer fails the open.
- **A retrieval budget no longer depends on the wall clock.** The anchor, embedding and hint-seam deadlines read `Date.now`, so a wall-clock step (NTP, a manual change, a VM resume) could fire a budget early or stall it; they now read a monotonic clock. A budget timer given NaN or a negative budget treats it as exhausted instead of re-arming every millisecond, and an infinite budget never expires and arms no timer.
- **Opening a store that already exists no longer waits for the write lock.** Every open ran `INSERT OR IGNORE` of the epoch row, which takes the write lock even when the row is there, so a read-only command such as `mem epoch` or the open in front of a recall hook queued behind any writer for up to the 30 s busy timeout. The open now reads the epoch row first and inserts it only when it is missing, so a store that lost the row still gets it back.
- **The secret screen no longer lets a `:<n>` or `#turn<n>` suffix hide a mixed-case secret in `--source-ref`, or a titled multi-word name hide a credential label after a hex.** Under credential context a `--source-ref` ending in a pointer suffix keeps its entropy exemption only when its path is word-shaped (short capitalised or lowercase words, an acronym, or a UUID as a segment), so a labelled AWS secret access key with `:1`, `#turn3`, or `.md:1` appended is refused while `docs/security/notes.md:7` and a transcript path with an uppercase UUID still store. A name that mixes one short acronym, one single letter or a digit into its words (`MyAPIClient`, `OAuth2Client`, `XMLParserTools`, `iOSAppProject`) counts as words too, within a bound that lets at most 0.4% of random secrets through, and the pointer that `mem scan-session` and `mem import --from-md` stamp from a path they chose skips the entropy heuristic altogether (the named secret patterns still run), so a project directory with an unusual name no longer drops its credential statements; a ref typed with `--source-ref` never gets that, and neither does a stamped-shaped ref whose path is not an absolute regular file that exists when it is captured, which gets the normal screen; a `ghp_` token in a directory name of a stamped path is still refused, because the named patterns run on it. A title (`Mr.`, `Mrs.`, `Ms.`, `Dr.`, `Prof.`, or the same with no dot) is collapsed together with up to three capitalised name words or single-letter initials after it, so `Mr. John Smith's password` after a hex is refused, and `Mr. John Smith's password reset email was fixed` still stores; a name word that is itself a credential word (`Mr. Api Key`, `Dr. J. Smith Api Key`, `Prof. Smith Api Key`, `Mr Smith Api Key`, `Mrs. Smith Admin Password`) stays and still labels the hex. The word-shape test on a path segment no longer backtracks exponentially on a long run that fails it.
- **Two `mem init` or `mem uninstall` runs writing the same file no longer lose one run's change.** `mem init codex` and `mem init copilot-cli` both write `AGENTS.md`, and run at once each could replace the file with a result built from the old content, dropping the other's block or text you had added in between. A write now holds a `<file>.token-goat-mem.lock` file beside the target from its last read to the rename, removes it when done, waits up to ten seconds for another run's lock, and fails naming the lock file instead of writing without it. A lock left by a run that crashed is taken over once the process it names no longer exists.
- **`mem init claude-code` collapses a second stamped hook under one event, and `mem doctor` reads the hook init keeps.** With two mem hooks under one event, `mem doctor` checked the last one while the install kept and checked the first, so a doctor warning about an unsupported hook shape named a `mem init claude-code` remedy that changed nothing. The install now leaves one current mem hook per event, and doctor reads that same one. Unstamped hooks and your own hooks under the event are not touched, and `mem uninstall` still removes every mem hook.
- **A project `mem init claude-code` keeps its hook for every event the user-level hooks do not cover.** Any one mem hook in `~/.claude/settings.json` made the install treat all four events as covered, so a user file holding only the `Stop` hook left `SessionStart`, `UserPromptSubmit` and `PreCompact` with no hook anywhere, and the project settings file was deleted when it held only mem's hooks. The install now drops a project hook only for an event the user settings cover and writes or keeps the rest. A user file covering every event behaves as before. `mem doctor`'s `hook-divergence` check compares only the events both levels carry, since an event at one level runs once.
- **The secret screen no longer lets a credential label hide behind a title abbreviation, refuses ordinary prose after a commit hash, or passes a labelled AWS secret in `--source-ref`.** A hex value followed by `Mr. Smith's password.` is refused again, because `Mr.`, `Mrs.`, `Ms.` and `Dr.` no longer count as words of the label that follows. A sentence opening with `Said` after a hash only counts as a back-reference when a credential word is in its first clause, so `Merged <hash>. Said Alice, please fix the password form.` is stored. A `--source-ref` with a mixed-case slash value is no longer exempt from the entropy check when the fact names a credential, while `<path>:<line>` and transcript references still are.
- **Two `mem` processes creating the store at the same moment no longer fail with `database is locked`.** The first open of a store that does not exist yet switched the new file to WAL in place, and SQLite fails that switch at once, without waiting out the 30 s busy timeout, when another connection holds the write lock during it. The file is now switched to WAL under a private name and published at the store path only if nothing is there yet, so exactly one creator wins and the other opens the winner's store. The cross-process test shrinks to three workers and nine commands, and the same invariants plus the first-open race are covered by an in-process multi-connection test.

## [0.5.4] - 2026-10-14

### Fixed

- **The README `mem init` row and the doctor hook-health entry are complete.** The command table names the 45 s timeout the `claude-code` recall hooks get, and the doctor entry describes the warning for a hook whose command was not probed because it looks unsafe.
- **A hex followed by a credential label is refused across more abbreviations and back-references, and short sentence chains no longer keep the label window open.** A stop after `Mr.`, `Mrs.`, `Ms.`, `Dr.`, `approx.`, `cf.`, `no.`, `vol.`, `fig.`, `al.`, `st.` or `v.` is no longer read as the end of a sentence, and a sentence opening with `the above`, `the former`, `the latter` or `said` counts as describing the hex before it, so `<hex>. The above is my password` and `<hex> (approx. the token for staging)` are refused. The window now continues across at most one sentence boundary after the hex sentence, so `<hex> merged. Done. Tests green. Token refresh next` is stored. Two limits are deliberate: the bare abbreviations `no`, `st`, `v`, `al` and `vol` count as abbreviations everywhere, so `<hex>. No. Password` is refused (it fails closed, only when a credential word follows), and the window reaches only one sentence boundary past the hex sentence, so `Merged <hex>. Done. This is my API key` is stored while `<hex>. This is my API key` stays refused.
- **The `mem init claude-code` pre-flight keeps every remedy.** When the check refuses to probe a binary path and some other probe times out (or a hook is genuinely unsupported), the message lists each remedy once, the path-character one first, then the upgrade, then "re-run once the machine is less busy", followed by one `--force` option. Before, the timeout advice was dropped whenever a refusal or an unsupported hook was also reported. When a hook command was refused as unsafe, the `--force` option now says it writes mem's own hook commands over the unsafe ones.
- **`mem doctor` says when it did not probe a hook because its command looks unsafe.** A hook whose command carries a subcommand that is not a plain word is no longer reported as a `mem` without that command. The `hooks` finding is a warning that names the event and the command (cut at 80 characters), says the command was not run, and gives `mem init claude-code` (with `--user` or `--root` to match the settings file) as the remedy.

## [0.5.3] - 2026-10-13

### Added

- **`mem forget --reason`.** `mem forget <id> --reason wrong|outdated|duplicate|unwanted` records why a fact was retired, in the same audit row as the soft-delete. Any other value is refused before anything is written. `mem show` prints it as `forget_reason` (`forgetReason` under `--json`) on a superseded fact.
- **`mem doctor` reports the latest fact surfacing.** A `store` line gives when recall last put a fact in front of a session, so hooks that died silently show up. It warns, with `mem init claude-code` as the remedy, when active or pinned facts exist and either none was ever surfaced or the latest surfacing is over 7 days old. The time is a lower bound, because a recall that surfaced nothing leaves no record.
- **`mem doctor --probe-embeddings`.** Makes one real embed request with a tiny fixed input to the configured endpoint and reports whether it answered. Without the flag `mem doctor` still makes no network call.
- **The recall footer says when embedding ranking degraded.** When a backend is configured but the ranking fell back to text match alone, the `--hint-format` footer adds `embedding backend unavailable; ranked by text match only`, or, when the store's vectors came from another model, a clause pointing at `mem embed --all`. Neither names the endpoint. Such a footer is emitted even when the response carries no facts.

- **`mem hook <event>` is the one command installed Claude Code hooks call.** The hook strings `mem init claude-code` writes now carry only an event name (`session-start`, `user-prompt-submit`, `stop` or `pre-compact`) instead of `recall --hint-format ...` flags, so a `mem` on PATH that is older or newer than the one that wrote `settings.json` can no longer silently stop the hooks: the flags and the project root now live in the binary. The root is `CLAUDE_PROJECT_DIR`, else the `cwd` in the hook envelope, else the current directory. Output is unchanged (`TGMEM/2` for the two recall events). Re-running `mem init claude-code` rewrites an older flag-carrying hook in place and never writes one back; `mem init` checks that the `mem` on PATH has `mem hook` before writing, and `--force` skips that check.
- **`mem doctor` warns about the old hook shape.** A `hooks` finding named `legacy hook shape` lists the events whose command still carries flags. Those hooks keep running; the remedy is `mem init claude-code`.
- **`TOKEN_GOAT_MEM_PROBE_TIMEOUT_MS` sets the probe budget.** It is how long `mem doctor` and `mem init claude-code` wait on each probe of the `mem` on PATH, as an integer from 100 to 600000 milliseconds (default 10000 when unset or blank). Any other value is refused with an error naming the variable and the range, not replaced by the default.
- **Doctor and init share one probe cache.** Within one run an identical probe of the same binary is answered from the cache, and a binary that has left a probe unanswered is not probed again, so a hung `mem` costs one budget rather than one per hook. `mem init claude-code` retries a pre-flight that got no answer once, at three times the budget with a fresh cache, before it refuses.

### Changed

- **`mem used` treats recall ids as candidates.** The footer clause now reads `mark only the facts that informed the work: mem used <ids> --session-id <id>`. `mem used` refuses a command naming exactly the facts one recall surfaced (3 or more), since that makes "used" mean "surfaced" and feeds the ranking back into itself. `--all` confirms they all helped. The `## Memory` block `mem init` writes carries the same instruction, so re-run `mem init` to refresh an installed copy.
- **`mem consolidate` no longer clusters facts that disagree.** Two facts that share topic terms but differ in polarity (a negation, an `unless`/`except` exception) or in swapped `X over Y` preference roles are listed as `not clustered -- these look like a contradiction, not a duplicate`, each with a `mem edit <id> --subject <subject> --value <value>` hint (with `--force` for a user-stated fact). `--apply` never supersedes across such a pair.
- **`mem import --from-md` reads wrapped bullets whole.** An indented prose line under a bullet is joined onto it with a single space, and the stored source excerpt includes those continuation lines. A heading or an indented numbered item ends the bullet. A joined bullet over 500 characters is reported as skipped and not stored. Re-importing a file whose wrapped bullets were previously stored cut short creates the full-text versions as new `pending` facts and leaves the shorter ones as they are; clear them with `mem review --reject <id>`, or `mem forget <id>` if already promoted.
- **A bare UUID is stored only when it is labelled as an identifier.** An identifier word such as `id`, `session` or `uuid` must directly label it, and no credential keyword (`key`, `token`, `auth`, `password` and similar) may appear in the fact or its stored source ref. `token=<uuid>` and `user:<uuid>@host` are still refused. The transcript pointer `mem scan-session` stamps is exempt from the keyword check, and only when the fact's creation recorded that exact ref.

- **A UUID next to a credential keyword is refused at any entropy.** Some services issue API keys as UUIDs, so a UUID beside `key`, `token`, `auth`, `password` and similar words in the fact or its stored source ref is no longer let through for looking low-entropy. Hyphenated or underscored identifiers that contain short numbers (`2026`, `v2`, `1`) are no longer flagged as high-entropy tokens: at most two number words, and any letter word of five or more characters needs a vowel. The file path in a `mem import --from-md` source excerpt no longer counts as credential context.
- **A JSON re-import voids the stamped-ref exemption.** The credential-keyword exemption for a stamped source ref now ends once `mem import --from-json` recreates the fact under the same id, so re-importing a stamped fact that carries a credential keyword is refused instead of inheriting the old exemption.
- **A hex hash is refused when anything labels it as a credential.** A 32, 40 or 64 digit hex value (a commit sha, an md5 or sha-256 digest) is exempt from the entropy screen as a content hash, and that exemption now ends in three cases: a credential keyword (`key`, `token`, `secret`, `password` and similar) appears before it in its sentence or on the line before it, with no hash word such as `commit`, `sha` or `checksum` nearer to it; the hex is a fact's whole `--value` and the `--subject` or text carries a credential keyword; or zero-width characters split the hex or the keyword (they are removed before the screen runs). A bare UUID passed as an anchor argument is refused under credential text too. Still stored: a commit sha in prose with no credential keyword before it (`fixed in commit <40 hex>`), and a hashed directory name inside an anchor path. A genuine hash that trips the screen is let through by adding the exact value to `.mem/allowlist`.

### Fixed

- **`mem forget` no longer repeats a rejected `--reason`.** The error lists the allowed values but does not echo what was typed.
- **`mem doctor` warns on an unreadable last-surfacing time.** When active or pinned facts exist and the recorded time cannot be parsed, the `store` line is a warning that quotes the unreadable value, not a silent pass. The time is parsed strictly as an ISO timestamp, and control characters are stripped from the value before it is echoed, so a corrupted entry cannot drive the terminal.
- **A capability probe that times out is reported as such.** When the `mem` on PATH gives no answer within the probe budget (10 s by default), `mem init claude-code` and the `mem doctor` hook check say "could not probe `<bin>` within N s", N being the budget in seconds, instead of claiming the binary lacks `mem hook <event>`. `mem init claude-code` retries an unanswered probe once at three times the budget, then still refuses at its pre-flight and suggests re-running later or `--force`. Doctor's remedy is now "re-run mem doctor once the machine is less busy", not `npm install -g token-goat-mem`, which a slow launch does not call for. `mem doctor --help` no longer says "Read-only": it changes no fact or file, and lists every check it runs.
- **A relative `cwd` in a hook's stdin envelope is ignored.** `mem hook <event>` uses the envelope's `cwd` as the project root fallback only when it is an absolute path.
- **Capability probes wait up to 10 seconds.** The check `mem init claude-code` and `mem doctor` run against the `mem` on PATH shares one 10 s budget (it was 4 s for the hook-capability check), so a slow launch, for example under antivirus scanning, is not mistaken for a binary that cannot run the hooks.
- **`mem import --from-md` skips mem's own block.** A `token-goat-mem` integration block in the file (shared or per-tool) is no longer imported back as facts. A code fence that never closes is now ordinary text instead of hiding every bullet after it.
- **Endpoint URLs are redacted in config errors.** An invalid `TOKEN_GOAT_MEM_EMBED_URL` or `TOKEN_GOAT_MEM_DREAM_URL` is reported by host and port only, never the raw value, which could carry a `user:password@` credential.
- **A timed-out probe no longer leaves a process behind.** A probe of a Windows `.cmd` or `.bat` shim runs inside a helper that kills the shim's whole process tree when the budget expires; before, only the `cmd.exe` died and the real process kept running. Any other binary is launched directly, so the timeout kills the process itself.
- **A binary that cannot run is reported as such.** A probe that exits 126, 127 or 9009, or fails to spawn with `ENOENT` or `EACCES`, is a verdict, not a timeout: `mem doctor` says the hook's binary "cannot run at all" and `mem init claude-code` refuses naming that binary, both with the remedy "reinstall token-goat-mem or fix PATH". It is not retried.
- **A hook probe never runs text a settings file supplied.** A hook whose subcommand is not a plain word (letters, digits, `.`, `_`, `-`) is refused before any probe. On Windows a shim's arguments that contain `"`, `&`, `|`, `<`, `>`, `^`, `%`, `!` or a line break are refused instead of being passed to `cmd.exe`. A hook found in a project's `settings.json` is probed through the `mem` on PATH and never by running a bundle file the project names; a bundle is run only for mem's own hook commands (the `mem init claude-code` pre-flight) and for the user-level settings file.
- **The audit trail is ordered by insertion, and `created_at` is wall time.** Every audit walk (`mem show` history, `mem log`, the winner behind a `superseded_by` edge) orders by insertion, so a backward clock step cannot place a later event before an earlier one. Each row's `created_at` is the wall clock at insert, so `mem epoch --gc` still reaches rows written after a forward clock jump instead of leaving them pinned past the age cutoff. The same pass also prunes a row stamped more than a day ahead of now, which an older build could leave in a store after a forward clock jump and which the age cutoff never reaches; a row stamped a minute ahead is kept.
- **`mem show` and `mem log` hide the `stamped_ref` marker.** The ` [stamped_ref=...]` bookkeeping suffix on a capture's audit detail is left out of the text output. `--json` still carries it.
- **A writer queued behind another mem process waits.** The store opens with a 30 second SQLite busy timeout (the default is 5 seconds), so a command blocked by a stalled sibling process waits for the lock instead of failing with "database is locked".
- **The capture screen folds every invisible format character.** Directional marks and isolates, invisible operators and variation selectors (plus U+180E) are removed before screening, as zero-width characters and the soft hyphen already were, so inserting one into a credential no longer splits it below the screen's patterns. Stored text is unchanged.
- **A credential word after a hex hash now counts.** The hex content-hash exemption also reads the first 8 words after the value (its line and the next, up to the end of its sentence), so `<hex> is the production API key` is refused. The words are the credential keywords the before-the-hex check uses, matched as whole words (including `contrasena`, `passwort`, `totp` and `mfa`), plus compounds in any case (words are lowercased first) such as `refreshtoken`, `clientsecret`, `webhooksecret`, `passkey` and `apikey`, and their plurals such as `apikeys` and `refreshtokens`; a word that merely starts or ends with a short keyword does not count, so `<hex> fixed the monkey patch in the authors list` and `Fixed in <hex> by renaming the keyboard shortcut handler` are stored. Ordinary words such as `auth`, `login`, `cookie`, `salt`, `vault`, `api`, `access`, `private`, `reset` and `seed` do not label a hex on their own, so `<hex> fixed the login page`, `<hex> fixed the auth flow` and `<hex> moved the cookie banner` are stored; `auth`, `login`, `cookie`, `salt` and `vault` still count inside a lowercase compound such as `sessioncookie`, and `<hex> is the vault password` is refused through `password`. The window continues past a sentence end when the next sentence opens with `this`, `that`, `it`, `its`, `these`, `those` or `which`, or is a bare label of up to three words, and an abbreviation stop (`e.g.`, `i.e.`, `etc.`, `vs.`) is not a sentence end, so `Here's the value: <hex>. This is my API key.`, `<hex>. Password` and `<hex> (e.g. the token)` are refused, while `<hex> was reverted. The deploy key rotation is separate` is stored. A hash word before the credential word, or directly before the hex, still stores it: `commit <hex> fixed the token parser` and `<hex> is the commit that fixed the token parser`.
- **A `.cmd` or `.bat` probe whose path carries a shell-special character is refused.** The path is checked the way an argument already was, so a character cmd.exe treats specially (`&`, `|`, `<`, `>`, `^`, `%`, `!`, a quote or a line break) never reaches the shell, and no process is started. `mem init claude-code` and `mem doctor` then say the probe was skipped, name the path and the cmd.exe character problem (the line break included), and (for init) suggest `--force` or a path without those characters, instead of reporting a missing `mem hook <event>`. When the same pre-flight also has a probe that timed out, init still gives the path remedy rather than the busy-machine one.
- **`mem init claude-code` writes a 45 s `timeout` on the recall hooks.** The `SessionStart` and `UserPromptSubmit` entries carry `"timeout": 45` (seconds), above a slow node start plus the 30 s store busy wait and far below Claude Code's 600 s default. The `Stop` and `PreCompact` entries get none, because a transcript scan can run longer than any fixed bound. Re-running init adds the timeout to an older stamped entry in place, and a `timeout` already on an entry, a hand-set value included, is never replaced.
- **`mem doctor` warns about a recall hook timeout below 20 s.** A `SessionStart` or `UserPromptSubmit` mem hook with a `timeout` under 20 seconds, which can cut a recall off while it waits on the 30 s store busy timeout, is a `hooks` warning naming the event and the value, with the remedy of setting `"timeout": 45`. A recall hook whose `timeout` is not a number (a string such as `"45"`) is warned about too, with the same remedy. A hook with no `timeout` is not warned about, and neither are the `Stop` and `PreCompact` hooks.

## [0.5.2] - 2026-10-04

### Fixed

- **Project identity.** Credentials, query strings and inline config comments are stripped from a remote URL before it becomes an identity, so a token never reaches the store. Equivalent spellings of one remote (scp, `ssh://`, `https://`, trailing `/` or `.git`, case) reduce to the same identity. A relative local remote (`../upstream.git`, `.\x`) gives no identity, since it names a different repository from every clone that resolves it. A drive-letter remote (`C:\repos\x.git`) is read as a local path rather than an scp host named `C`. A path fact under a filesystem root (`C:\`, `/`) binds correctly.
- **Import.** An imported `scopeRepo` keeps its identity intact (port, subpath and a `.git`-suffixed subpath included) and has any credential stripped, so it still matches the live project. Imported scope roots are normalized. A `captured_at` in the future is rejected, `captured_at` and `last_surfaced_at` go through a strict ISO-8601 parser that accepts a bare date and refuses malformed or extended-year values, duplicate ids are flagged in the `--dry-run` plan, and `superseded_by` edges whose id is not 36 characters are kept.
- **Review and undo.** Undoing a rejection restores the fact's previous status, and undoing a rejection or an edit skips usage and refused-secret events rather than treating them as the change to undo.
- **Capture.** `mem remember` on text that matches a pending suggestion promotes it with `source_type` user. A repeated `mem suggest` counts as a sighting without writing a source row that only echoes the fact. Sighting excerpts keep the fact's own sentence. `mem scan-session` no longer scans the output that `!cmd` bash-mode turns wrap in the user turn.
- **Contradiction and consolidate.** A fact that agrees with the winner is never superseded, a pinned project fact is never superseded as a cross-scope duplicate, and `mem consolidate` compares normalized values, so two spellings of one value are not a conflict.
- **Anchors.** `valid-until` dates are parsed strictly, `git-tracked` answers for the repository root, and a non-UTF-8 file under `file-contains`, a reftable `HEAD` placeholder, and unsupported glob syntax read as `unverified` instead of `contradicted`.
- **Storage on Windows.** A `--root` that differs from the stored scope root only in case reaffirms the fact instead of missing it.
- **Backup and restore.** `mem restore` recovers from a live store that is not a readable database by moving it aside to `mem.db.unreadable-<timestamp>` and naming that file in its output, and retries the swap when a concurrent write leaves the epoch unchanged. The stale-temp sweep only touches mem's own snapshot files.
- **Wiring.** A project `mem init` run from the home directory keeps the user-level hooks, every duplicated shared `AGENTS.md` block is stripped and collapsed, shared Copilot keybindings survive until the last uninstall, and `mem uninstall --all --user` skips tools that have no user-level config. The postinstall script also treats `npm_config_location=global` as a global install.
- **CLI.** Malformed numeric options are rejected rather than coerced, and `daysAgoIso` clamps to the valid `Date` range. The hint footer leaves out a session id that is not safe to pass back on a command line. `mem reflect` matches session suggestions by the resolved transcript path. The package entry points match the shipped bundle.

## [0.5.1] - 2026-10-03

### Changed

- **Node.js 22.12 or later is now required.** Node 18 and Node 20 are both past end of life, and the current releases of mem's runtime dependencies (better-sqlite3, commander) no longer support them. `engines` is now `>=22.12.0` and the bundle is built for `node22`. CI runs the full suite, including the tests that drive the built bundle, on Node 22 and Node 24 on both Linux and Windows. This replaces the old Node 18 check, which could only smoke-test the bundle because the test toolchain no longer ran there.
- **better-sqlite3 13 (SQLite 3.53).** It ships its native binaries inside the npm package, so `npm i -g token-goat-mem` no longer downloads a prebuilt binary at install time or, when none matches the running Node, compiles one with node-gyp.

### Fixed

- **Unquoted multi-word text is refused instead of silently truncated.** `mem remember the build runs on node 22` stored the fact "the" and exited 0, and `mem recall build runs` searched for "build" alone: the argument parser (commander 12) dropped excess arguments without a word. With commander 15 both exit non-zero with `too many arguments`, and nothing is stored.
- **`mem doctor` reports hooks that run twice.** Claude Code merges project and user hooks and skips a duplicate only when its command text is identical. Since 0.5.0 a Windows user hook launches node on the bundle while a project hook still calls `mem`, so a project with its own mem hooks ran every event twice and received recall twice, while `hook-divergence` reported the two levels as matching. It is now `ok` only when the commands are identical, and warns on a launcher-only difference, naming the events and `mem init claude-code` as the fix (see below); `mem uninstall claude-code` would also have stripped the `CLAUDE.md` block.
- **A project `mem init claude-code` no longer adds hooks that user-level hooks already cover.** The user hooks run in every project, so once `~/.claude/settings.json` holds mem's hooks a project install writes only the `CLAUDE.md` block and removes mem's hooks from the project `.claude/settings.json`, deleting the file when nothing else is left in it. Without user hooks the project install writes its hooks as before. `mem doctor` counts a project settings file with no mem hooks as current in that case, and its `hook-divergence` remedies now name `mem init claude-code` rather than an uninstall.

## [0.5.0] - 2026-10-01

### Added

- **On Windows, `mem init claude-code --user` writes hooks that launch node on the installed bundle directly.** npm's `mem` shim is a shell wrapper that adds a noticeable delay to every hook event, so the user-level hook command is now `if [ -f "<bundle>" ]; then node "<bundle>" <subcommand> ... || <fallback>; elif command -v mem >/dev/null 2>&1; then mem <subcommand> ... || <fallback>; fi`, falling back to the plain `mem` guard when the bundle is gone. The bundle path comes from the running install, uses forward slashes, and is refused (plain shape kept) if it contains `"`, `$` or a backtick. Project hooks and non-Windows installs keep their exact commands. Re-running init upgrades an old-shape hook in place without duplicating it, uninstall removes either shape, and the PATH pre-flight probes the bundle itself when it is the launcher. `mem doctor` compares project and user hooks by subcommand and flags, so a launcher-only difference is no longer reported as divergence, and a new `launch-time` finding warns when `mem --version` takes over 300 ms, measured only when some installed hook would launch the PATH `mem` (on Windows it suggests re-running `mem init claude-code --user`).
- **`mem review --promote <id> --subject <key> --value <value>` keys a pending fact as it activates it.** Keying, activation, and the contradiction pass the new key makes the fact eligible for run in one transaction, and the audit row records `keyed <subject>=<value>`, so a suggested fact no longer needs a follow-up `mem edit` to become supersedable. Both flags are required together, only with `--promote`, and are validated and secret-screened like `mem remember`'s; a contested fact is already keyed and is refused with a pointer to `mem edit`.
- **`mem epoch --json` emits the current write epoch as JSON.** Outputs `{ epoch: <number> }`. The plain output remains unchanged byte-for-byte for cache invalidation.
- **`mem facets --json` emits structured facets data for each mode.** `--list-entities --json` emits an array of `{ term, facts }` objects; `--fact <id> --json` emits `{ fact, entities, topics }`; backfill/`--all` mode emits `{ facts, entities, topics }` summary. Plain output is unchanged.
- **`mem backup --list --json` emits snapshot records as JSON.** Outputs an array of snapshots, each with `path`, `name`, `takenAt` (ISO 8601), `epoch`, `reason`, and `size` fields. The plain output remains unchanged.
- **`mem doctor` checks wiring drift for every supported tool, and project-vs-user hook divergence.** For each tool in `mem init`'s list whose config exists under `--root` (new on `doctor`, default the current directory) or the home directory, a `wiring` finding is `ok` when the block matches exactly what `mem init <tool>` would write now, and `warn` (remedy `mem init <tool>`, with `--user` at user level) when it is outdated, hand-edited inside its markers, or a Claude Code hook lacks an expected event. Tools mem was never wired into are one informational `ok` line, and doctor still writes nothing. A new `hook-divergence` finding warns when project and user Claude Code hooks run different mem invocations (both run, so recall is duplicated or inconsistent) and names which to remove or re-init.
- **`mem forget <id> --by <winner-id>` records which fact replaced the forgotten one.** Plain `forget` retires a fact with no named successor, so `mem show` and `mem export` could only say `superseded_by: unknown`. `--by` takes the winner by id or unique prefix (same resolver and errors as the id argument), refuses the fact itself or a winner that is not `active`/`pinned`, and writes the same `Superseded by fact <id>` audit detail the contradiction and review paths use, in the same transaction as the forget. `mem review`'s pending `may contradict` line now ends with a paste-ready `mem forget <rival> --by <id>`.
- **Retrieval now indexes a decision's rationale for lexical search.** `computeBm25Scores` now appends `doc.why` to the tokenized document text, so queries matching only a decision's rationale (e.g., "staging memory") can find the decision that records it. This lets "why did we..." questions in a future session surface decisions before relitigating them, without waiting for embeddings to refresh.
- **`mem doctor --json` and `--strict`.** Every doctor line is now a structured finding
  (`{ check, status: ok|warn|fail, message, remedy? }`) drawn from a fixed list of check names, and
  the plain report is those messages printed unchanged. `--json` prints `{ findings, epoch }`.
  `--strict` exits 1 when any finding is `fail` (an installed hook whose `mem` binary is missing or
  too old to run it); without it doctor still exits 0, so a warning such as a store with facts and no
  backup never breaks a script that did not ask.
- **`npm i -g token-goat-mem` installs the Claude Code hooks.** A new `postinstall` script runs the freshly installed `mem init claude-code --user` on every global install and upgrade, so recall reaches every project without a manual step and an upgrade refreshes hooks an older mem wrote. It keeps `mem init`'s pre-flight check that the `mem` on PATH can run those hooks, never fails the install (anything short of success prints `mem init claude-code --user` as the fix), does nothing on a local install, and is skipped with `TOKEN_GOAT_MEM_SKIP_HOOKS=1`. It also leaves the hooks alone when run as someone other than the home directory's owner (root under `sudo npm i -g`, which would otherwise leave a root-owned `~/.claude/settings.json`), and stops an init that hangs after two minutes (`TOKEN_GOAT_MEM_POSTINSTALL_TIMEOUT_MS`). npm is the only package manager that runs it: pnpm, yarn, bun and `--ignore-scripts` installs need `mem init claude-code --user` by hand.
- **The store is backed up outside the mem home.** Snapshots land in `~/.mem-backups` (override: `TOKEN_GOAT_MEM_BACKUP_DIR`), so deleting `~/.mem` -- or `~/.claude`, which never held the store -- no longer loses every fact. Opening an existing store takes an automatic `VACUUM INTO` snapshot at most once a day and only when it has changed (the newest 14 are kept), and always before a pending schema migration (once per store state, so a migration that keeps failing does not copy the store on every open). Only the open that wins a claim file in the backup directory takes the daily snapshot, so hooks opening the store from several processes at once copy it once; a claim or partial copy left by a process that died is cleared after an hour. Each snapshot is named for the epoch of the copy itself, never a read taken before it. `mem backup` takes one by hand and `mem backup --list` lists them; `mem restore <snapshot>` checks and migrates a private copy of the snapshot first -- it must pass `integrity_check`, hold mem's own `facts` columns, and not come from a newer mem -- then saves the store it replaces as a `pre-restore` snapshot and swaps the rows in one transaction on the live connection, advancing the epoch past both stores. A write that lands between that snapshot and the swap is caught and the swap retried, so the `pre-restore` snapshot always holds exactly what was replaced, and the restore never prunes the automatic snapshot it is restoring from. A snapshot that cannot be written never fails the command that opened the store; `mem doctor` gains a `backups:` line that reports it instead.

- **`mem scan-session` can file a `correction`.** Its trigger table yielded `fact`, `preference` and
  `decision` and had no shape that produced a `correction`, while the block mem installs tells the
  agent to persist exactly those three kinds plus corrections. The scanner was structurally unable to
  find one. Two openers now do: an explicit `correction:` prefix, matching the existing `decision:`
  and `rule:` entries, and the reversal forms of `that's wrong` / `that's outdated` / `that's no
  longer true`. Bare `no,` and `actually,` are deliberately not among them. They open any negative
  answer -- "no, that test is fine" reverses nothing -- and the pending queue is sorted by sighting
  count, so a false positive restated across sessions would climb it. Only shapes that assert the
  reversal in their own words qualify; anything subtler is what `mem remember --kind correction` is
  for.
- **A cross-process concurrency test.** mem has no daemon: every command is a short-lived process
  contending for one WAL database under `BEGIN IMMEDIATE`, and no in-process test can exercise that,
  because a single `Database` handle serialises everything by construction.
  `tests/bundle/concurrency.test.ts` runs six workers of the built bundle against one store that does
  not exist yet, so schema creation races too. Each worker interleaves unique `remember`s, a
  `remember` of one shared sentence, and `recall`s. The test asserts no write is lost, the shared
  sentence stays one row with every later statement audited as a reaffirm, and nothing reports
  SQLITE_BUSY. Verified by opening the database with a zero busy timeout: recall's surfaced-marking
  write then reports a locked database, and the test fails.
- **`mem log`: the store-wide audit timeline.** `mem show <id>` could read one fact's audit trail,
  but only once you knew which fact to ask about; "what did the agent change in my memory this
  week?" had no answer. `mem log` lists every audit row newest first, each prefixed with a pasteable
  short fact id, with `--fact`, `--event` (exact name or `capture`-style family), `--age-days`,
  `--limit`, and `--json`. `--fact` also resolves ids `gc` has hard-deleted, because audit rows
  are kept for 180 days and superseded facts for 90, and it reports a prefix shared by a live and a
  deleted fact as ambiguous instead of showing only the live one. `mem show`'s history block now
  renders through the same formatter.
- **`mem reflect`: resolve pending suggestions while the agent still knows what it meant.**
  `mem scan-session` files every durable-sounding sentence as `pending` and stops there, so the
  queue only grew, and the one party that knew whether "never commit generated files" restated,
  changed, or added to a stored fact -- the agent that said it -- had moved on. `mem reflect` lists
  each pending suggestion beside the live facts it most resembles, with the resolutions in the order
  to try them: update the related fact first, promote as new only when nothing covers it, reject
  otherwise. `--transcript` files a transcript and lists only its suggestions; `--hook-stdin` is the
  new `Stop` hook (below).
- **`mem init opencode`.** opencode reads `AGENTS.md`, so a project install joins the shared,
  reference-counted "## Memory" block codex, copilot-cli and copilot-vscode already write there.
  Unlike those three, opencode also has a global rules file, so `--user` is supported: it writes
  `~/.config/opencode/AGENTS.md`. That path is the same on Windows, because opencode resolves its
  config directory through xdg-basedir, which has no `%APPDATA%` branch. See
  `docs/integrations/opencode.md`.
- **A fact can carry its reason.** A stored decision without its rationale is the one a later
  session is most tempted to relitigate: "the build uses esbuild" invites "why not tsc?", where the
  reason answers it before it is asked. `mem remember`/`mem suggest --why "<reason>"` records one
  (optional, at most 500 characters, secret-screened like every other stored field), `mem edit
  --why` changes it and `--why ""` clears it (both reversible with `--undo`), and restating a fact
  with a new reason replaces the stored one and logs `why updated`. The reason rides on the recalled
  display line as `(why: ...)` so the agent reading recall sees it too, except in terse mode, and
  survives `mem export`/`mem import --from-json`. The installed "## Memory" blocks now ask for a
  `--why` on decisions and corrections. Stored in a new nullable `why` column (schema v6); every
  existing fact reads as having no recorded reason.
- **A review decision can carry its reason.** `mem review --promote/--reject/--undo <id> --reason
  "<text>"` appends `; reason: <text>` to that transition's audit row (and, for a contested
  promotion, to each rival's supersession row), so `mem log --fact <id>` answers "why was this
  rejected?" later. Validated like `--why` (non-empty, at most 500 characters) and secret-screened
  against the same `.mem/allowlist`, since the audit log is as durable as the facts (a refusal is
  logged as `review_blocked_secret`, naming the pattern, never the value); `--reason` with no action
  to attach it to is refused.
- **`mem doctor` reports why coverage.** A new line counts the active or pinned decisions and
  corrections that carry a `--why` (`why coverage: 3/5 ...`) and, while any lack one, names
  `mem edit <id> --why "<reason>"` as the fix. Pending and superseded facts are left out: recall
  never surfaces them, so their missing reason costs nothing.

### Changed

- **A more specific same-subject fact now overrides a broader one at recall.** Contradiction
  resolution keys on subject + scope, so a global `package-manager = npm` and a project
  `package-manager = pnpm` both stayed active and recall surfaced both, which is conflicting
  guidance. `retrieve()` (shared by `mem recall` and the `TGMEM/2` hint seam) now withholds the
  broader fact from that recall when an in-scope narrower fact (path over project over global)
  has the same subject and a different value. The broader fact is not superseded or edited, so it
  still surfaces in other projects; a pin does not exempt it, and subject-less facts, equal
  values, and `contested`/`pending` facts are unaffected. A narrower fact whose anchor is
  contradicted is withheld itself, so it does not hide the broader one.

- **Releases publish only after the full CI matrix passes, with npm provenance.** The publish
  workflow now calls the CI workflow and waits for it, so a tag on a commit that fails lint,
  typecheck, or a test on either OS no longer reaches npm. The package is published with
  `--provenance`, which links each release on npm to the commit and workflow run that built it.

- **The Claude Code `Stop` hook runs `mem reflect` instead of `mem scan-session --quiet`.** It files
  the transcript exactly as before, then blocks the stop with the `mem reflect` worklist as the
  reason -- but only for suggestions that run filed, so a second stop over the same transcript is
  silent, and never while `stop_hook_active` is set. `PreCompact` keeps `scan-session --quiet`: a
  compaction has no agent turn to answer a worklist. Re-running `mem init claude-code` adopts an
  unstamped `scan-session` Stop hook from an older install and rewrites it in place rather than
  leaving both to run; `mem doctor` names `reflect` as the one subcommand an older PATH binary lacks.

### Fixed

- **`mem doctor` inspects the store read-only and keeps reporting when it is broken.** It used to open the store through the same path every write command does, so a health check created a missing database, ran pending migrations, took snapshots, and died with an exception on a corrupt file -- the one case it exists for. It now opens the file read-only (`openDbReadOnly`), runs the hooks, backups, embedding and dream checks regardless, and reports `store: none` (no file; nothing is created), `store: unreadable (<code>)` (a `fail`, so `--strict` exits 1), `schema: N migrations pending`, and `integrity` from `PRAGMA quick_check` as findings. `--json`'s `epoch` is `null` when a store exists but could not be read, and such a store reports only the embedding endpoint, never vector counts it did not read.

- **`mem doctor` no longer reports `does not support ?` for the earliest hook shape.** The first `mem init claude-code` stamped a bare, unguarded `mem recall --hint-format --root "$CLAUDE_PROJECT_DIR"`; the flag parser only knew the two guarded wrappers, so doctor read that hook as unparseable and printed a placeholder subcommand. Recognising a hook as mem's and reading its flags now share one list of wrapper shapes, so they cannot disagree, and a stamped command in no known shape names its remedy (`re-run mem init claude-code`) instead of `?`.
- **`mem scan-session` no longer blocks a Windows session's suggestions as a "secret".** It stamps
  each suggestion's `sourceRef` with the native transcript path, and Claude Code names a transcript
  after its session UUID. The generic high-entropy check exempts path-shaped tokens by their `/`,
  but a Windows `\` split the path into bare segments, so any session whose UUID scored above the
  entropy cutoff (about 40% of them) had every suggestion rejected as
  `capture_suggested_blocked_secret`. A `\` in `sourceRef` and `anchor` now counts as a path
  separator for that check; named secret patterns still run against the raw value.

- **Audit details no longer read "stored active fact fact".** The capture confirmations stopped
  doubling the noun for `--kind fact` in an earlier release, but the audit details capture writes
  (`stored active`, `stored pending`, `restated`) kept their own `<kind> fact` templates, so
  `mem show` and `mem log` still printed "fact fact". Both now render through one shared noun helper.
- **A rejected suggestion came back as `pending` once the garbage collector pruned its tombstone.**
  `mem review --reject` marks a fact `superseded`, and the retention pass hard-deletes superseded rows
  past 90 days or 1000 rows. Nothing distinguished a rejection from an ordinary contradiction loser.
  But the row is what keeps the sentence out of the queue: `mem scan-session` and `mem import
  --from-md` both dedup against stored text at any status, so deleting the tombstone deletes the only
  record that the question was ever asked. A stable CLAUDE.md re-imported each quarter refilled the
  queue with bullets a human had already declined, and the README's claim that rejected facts are
  "kept for audit" was false at the 91st day. A `superseded` fact whose prior status was `pending` is
  now exempt from both bounds, and does not consume a row-cap slot on the way past. The exemption is
  deliberately narrow: an ordinary loser, and anything reaching `superseded` from `active`, is pruned
  exactly as before. The honest cost is that rejection tombstones now grow without an upper bound;
  they are bounded in practice by how often a human rejects something, which is not often, and the
  `mem epoch --gc` documentation says so rather than leaving it to be discovered.
- **A value that agreed except in capitalization superseded the fact it agreed with.** `subject` is
  stored through `normalizeSubject`, `value` was stored and compared raw, and contradiction detection
  keys on both. Two facts on one subject recording `pnpm` and `Pnpm` therefore read as a disagreement
  about the same question, and the recall-time gate resolved it by withholding the loser. The damage
  was invisible from `mem show`, which reported every row `active` and healthy, while recall quietly
  surfaced one of them. Comparison now runs through a `normalizeValue` that mirrors `normalizeSubject`
  -- trim, collapse internal whitespace, lowercase -- in both contradiction detection and the reaffirm
  match. The raw value is still what gets stored and printed, because what the user typed is what they
  should see. Genuinely different values still contradict; a `default_branch` of `main` against
  `master` is unaffected, which is the case the normalization must not swallow.
- **Two of the recall seam's three failure modes were byte-identical to having nothing to say.** An
  unreadable store already emitted a footer saying so. A retrieval that exhausted its time budget, and
  any other internal fault, both returned an empty line set -- exactly the bare `TGMEM/2` header a
  project with no memory yet emits. The hook commands end in `|| true` and the warnings go to stderr,
  so nothing downstream distinguished them either: a slow disk on `UserPromptSubmit` told the agent
  this project had no memory while the store sat full and healthy. Each now carries its own footer
  clause. The budget clause says the hint set is empty because retrieval ran out of time rather than
  out of facts, and points at a plain `mem recall`; it promises no partial result, because a partial
  response is byte-indistinguishable from a complete one on this wire and emitting one would hand a
  consumer a subset its own contract says is everything. Neither clause needs a protocol bump: footer
  text and footer presence have always been outside that set.
- **`mem review` listed two buckets of facts and named no command that would accept them.**
  `--promote` and `--reject` take `pending` and `contested`; the anchor-contradicted and overdue-pin
  buckets hold `active` facts, so the two verbs their sibling buckets advertise exit 1 on everything
  listed there. Recall's own caveat pointed at `mem review` to resolve a contradicted fact, which
  delivered the user to exactly that dead end. Both buckets now print the commands that do work --
  `mem forget` for a fact that is no longer true, `mem edit --anchor` for one whose anchor is wrong,
  re-running `mem pin` to re-confirm a stale pin -- and the `mem edit` line carries `--force` when the
  fact is user-stated, because `mem edit` refuses those without it and a remedy that refuses is the
  defect this repeats. This is the same fix one release earlier applied to the contested bucket.
- **A decaying preference reported full confidence everywhere a human could look.** A non-pinned
  preference decays on a 180-day half-life and stops being ground truth below 0.5, but `mem show`
  printed the stored confidence of 1 with no hint that recall had already demoted it, and the garbage
  collector's `preferences_decayed_below_floor` count named no ids and no remedy. `mem show` now
  prints the effective value beside the stored one and, below the floor, the two things that fix it:
  restating the preference, or pinning it. Healthy preferences print nothing extra -- decay is
  continuous, so a note gated on any decay at all would appear on every preference seconds after
  capture and mean nothing.
- **The integration block mem installs advertised six of its eleven anchor predicates.** The agent
  reading that block is the one writing anchors, and it was never told `file-contains`,
  `file-not-contains`, `git-branch-is`, `package-version` or `valid-until` exist. `valid-until` is the
  natural anchor for the corrections the same block asks it to record, so the omission cost exactly
  the facts most likely to expire. All eleven are now listed in both installed block bodies, in the
  per-tool integration guides, and in the `--anchor` help on `remember`, `suggest` and `edit`, which
  previously named none at all.

## [0.4.1] - 2026-09-16

### Added

- **A repeated statement counts as evidence instead of being discarded.** `mem scan-session` skipped
  any candidate whose text the store already knew, and `mem import --from-md` reported the same skip
  -- correct for a fact already settled, but wasteful when the match is still `pending`. A preference
  the user had restated in four separate sessions sat in the review queue indistinguishable from one
  said once, and the evidence that would have told them apart was thrown away at the moment it was
  observed. A repeat now records a **sighting**: one more screened source excerpt and a counter on the
  fact, written in the same transaction. `mem review` sorts the pending bucket by it, so the thing
  said most often is the thing asked about first. A sighting is evidence for a human, never a
  mechanism: it does not promote, does not change status, and does not reach the ground-truth gate.
  The rule that a pending fact never auto-promotes -- not on time, not on repetition, not on
  confidence -- is unchanged and absolute. Double counting is prevented by excerpt equality rather
  than a transcript reference, because `sources` records no locator: the same transcript scanned at
  both `Stop` and `PreCompact` yields a byte-identical excerpt and counts once, while a genuine
  restatement arrives surrounded by different context and counts again. An excerpt that screens
  positive for a secret records nothing at all -- under-counting is the safe direction, and there is
  no excerpt left to compare against.

- **`mem review` names the fact a pending correction may contradict.** A correction filed by the
  scanner or by `mem suggest` carried no link to whatever it corrects, so promoting it left both
  claims live unless the user supplied `--subject` and `--value` by hand -- and nothing on screen said
  that was needed. Each pending correction, and any pending fact that does carry a subject, now prints
  the single live fact sharing the most entity and topic terms with it, labelled as one it may
  contradict. It reuses the same computation `mem show --related` already runs, so there is one notion
  of relatedness in the tool rather than two. Term overlap establishes that two facts are about the
  same thing, never that one negates the other, so this is a label and only a label: it supersedes
  nothing, promotes nothing, and changes no status. Only the best match prints, on the same reasoning
  the unanchored bucket offers only its first viable anchor -- a review queue is a queue, not a menu.

- **`mem consolidate` can see across scopes.** Its comparability rule puts global and project facts in
  structurally disjoint groups, which is right for near-duplicates -- the two surface in different
  places, so neither is redundant given the other -- but it also meant a project fact repeating a
  global one word for word was never compared to it. Both bind on recall to that root and there is no
  text-collision suppression anywhere in retrieval, so the pair double-surfaced on every query and
  double-spent the hint budget. A separate exact-text pass now runs beside the near-duplicate
  clustering, leaving that clustering and its reasoning untouched: relaxing the shared key would have
  let unrelated same-kind facts merge across every project. The global fact always survives, because
  widening a project fact's scope is a decision `mem edit --scope global` makes explicitly and not one
  this pass should invent. `--cross-project` reports the same shape across two or more projects and
  prints that command ready to paste, including the `--force` a user-stated fact requires; it is
  report-only and has no `--apply`, because which scope a fact belongs in is the user's judgement.
  Matching requires subject and value to agree as well as text: two facts can be worded identically
  and mean different things per scope -- a `default_branch` of `main` globally and `master` in one
  repository is an override, and collapsing it would destroy the override rather than a duplicate.

- **The `sources` table is fed.** Its schema, storage API, `mem show --json` surfacing and gc pruning
  have all existed and been tested since they were added, against zero rows: no capture path ever
  wrote one, so `sources: []` meant "mem records no sources at all", and a guard test existed only to
  keep that admission honest. Two paths now write a source row in the same transaction as the fact
  they explain -- `mem scan-session`, whose excerpt is the user turn the statement was lifted out of,
  and `mem import --from-md`, whose excerpt is `<path>:<line>: <raw bullet>`. Both are cases where the
  raw material is genuinely larger than the fact, so the row answers a question the fact cannot:
  where did this come from, and did mem read it right. `mem remember` and `mem suggest <text>` still
  write nothing, because there the caller's text *is* the fact and a source row would echo it back.
  Excerpts are truncated to 600 characters and secret-screened before storage; a screened-positive
  excerpt is dropped and the fact is still captured, since refusing to store provenance is not a
  reason to lose the knowledge. Never the full source content.

- **`mem review` shows where a pending fact came from.** The queue asked for a promote/reject decision
  while showing only mem's own paraphrase, which is the one thing a reviewer cannot check the
  paraphrase against. Each pending entry now carries its newest source excerpt, when one exists, under
  the fact. Facts captured before sources were fed, and those from paths that write none, print as
  they did -- the line is omitted rather than filled with a placeholder.

- **`mem review` prints a paste-ready `mem edit --anchor` command for facts it can already verify.**
  The `unanchored` bucket named the problem and left the fix as an exercise: an anchorless fact is
  caveated as `unverified` forever, and closing that needs a predicate the user has to compose by
  hand. When a fact's text mentions a path that resolves inside its own root and `file-exists`
  against it reads `affirmed` right now, the exact command is printed. A suggestion that would read
  `contradicted` or `unverified` is withheld -- teaching the user the feature is broken is worse than
  saying nothing -- and only the first viable candidate is offered, so the bucket stays a queue rather
  than a menu. The command carries `--force` for a user-stated fact, because `mem edit` refuses one
  without it and most of a real store is user-stated: the guard exists to stop an agent rewriting a
  user's own words unasked, and this is the user pasting it themselves with the text untouched.

- **`mem export --format md`** renders the store as a shareable, git-reviewable markdown document.
  `mem import --from-md` already read that shape from hand-written notes; nothing produced it. It is
  explicitly not a backup, and says so in its own `--help`: a markdown round trip preserves the fact
  *text* and nothing else -- id, status, confidence, anchor, subject and value are all lost, and
  every bullet lands back `pending`. `--format json` remains the full-fidelity path and remains the
  default, so the lossy surface is one a user has to ask for by name.

- **`mem show --related`** lists the facts sharing the most entity and topic terms with the one being
  shown, entity matches weighted above topic matches. The store already indexed those terms for
  retrieval and `mem consolidate` already compared them for near-duplicates; nothing let a person
  walk sideways from one fact to its neighbours. The target itself and superseded facts are excluded,
  results are scope-contained to `--root`, and it is an association aid rather than a ground-truth
  channel: pending and contested neighbours do appear, still labelled as such.

- **`mem init copilot-visual-studio` and `mem init copilot-jetbrains`.** Coverage of the Copilot hosts
  turned on one file rather than one config per IDE. Copilot CLI, Copilot chat in VS Code and Codex
  all read `AGENTS.md`, which existing writers already produce. Visual Studio does not read it at
  all, and JetBrains reads it only for the cloud agent -- local IntelliJ chat reads
  `.github/copilot-instructions.md`. Both new targets write that one shared path, through the same
  reference-counted markers, atomic temp-file-and-rename and one-time backup as every other target,
  so installing both and removing one leaves the other's block intact. Each ships its own integration
  doc, and the docs guard now derives the set of per-tool docs it demands from the tool list itself,
  so the next target cannot be added without one.

- **`mem dream`** reports what a configured model thinks follows from several stored facts taken
  together -- the one kind of consolidation `mem consolidate` structurally cannot do, since Jaccard
  over topic terms can tell that two facts restate each other but never that a third thing follows
  from both. It is an evaluation surface and nothing more: it writes nothing, there is no `--apply`,
  and the output is a report whose worthwhile lines are kept by typing `mem remember`. Off unless
  `TOKEN_GOAT_MEM_DREAM_URL` and `TOKEN_GOAT_MEM_DREAM_MODEL` are set, matching how `mem embed`
  already treats an optional model endpoint. It is the only command in the tool that sends fact text
  off the machine, so it says so in its own `--help`, in the error it prints when unconfigured, and
  in both docs. Only `active` and `pinned` facts are sent: a superseded fact is one the store has
  already decided is wrong, and an inference resting on it would carry the store's authority behind
  a retracted premise. The endpoint's reply is treated as untrusted input rather than an answer --
  every candidate must cite at least two facts that were actually sent, by an index that resolves,
  and must not restate a fact already stored; one that fails any check is dropped rather than
  printed, so every `from:` id is one `mem show` opens. A malformed element is dropped alone rather
  than failing the run. `mem doctor` gained a `dreaming:` line mirroring its `embeddings:` one,
  because the configuration lives in environment variables and a URL exported once in a shell
  profile is otherwise invisible to the person whose facts would be sent; it prints the endpoint
  host and never the URL or key, since doctor output is what users paste into an issue. Errors name
  the endpoint host and never its URL or key. No `--root`:
  dreaming reasons over the whole live store, and a flag that read as scoping while scoping nothing
  would repeat the sharpest edge on `mem recall`.

- **`mem review --undo <id>`** reverses a `--reject`. Review is a two-key decision made one key at a
  time, and reject was the only irreversible one: it marks the fact `superseded`, and `--promote`
  refuses anything that is not `pending` or `contested`, so a mistyped id could not be walked back
  through the CLI at all -- only by hand-editing the database or round-tripping a `mem export`. A
  review queue whose reject key is unrecoverable is one users are right to hesitate over, which
  defeats the queue. The fact returns to the status it actually had, so a rejected `contested` fact
  comes back `contested` rather than being quietly upgraded. Scoped to rejections by name: `mem
  forget` is a considered decision about a fact the user chose to keep, and reversing that is a
  different question, so a fact superseded any other way is refused with the mechanism that claimed
  it.


- **A pinned fact could fall off the recall it was pinned for.** With no query -- the shape of the
  `SessionStart` hook `mem init` installs -- every BM25 score ties at zero, the sort falls through to
  recency, and the default cap of 20 keeps the newest facts. A pinned fact behind 20 newer ones
  silently vanished from the one call the user pinned it for; only `withheld` results were ever
  cap-exempt. Pinned facts now sort first, but *only* in that zero-signal case: under a real query
  relevance still decides, since a pin that also won there would be a ranking cheat code and an
  irrelevant pinned fact would displace the one that answers the question.

- **Restating a fact reaffirms it instead of duplicating it.** `mem remember` had no dedup, so saying
  the same thing twice wrote a second row and left the first one's decay clock running -- the facts a
  user cared enough to repeat were exactly the ones drifting below the ground-truth floor, and recall
  showed one sentence twice at two confidences. A match now refreshes `captured_at` and confidence
  and prints `reaffirmed`. Matching is deterministic and conservative: same normalized text (case
  folded, whitespace collapsed, one trailing period dropped), same kind, same scope *binding* (not
  just the scope label), same subject and value -- identical text carrying a different value is a
  correction for contradiction resolution to key on, never a repeat to swallow. Only `active` and
  `pinned` facts are candidates: reaffirming a `pending` one would promote it without review, and a
  `superseded` one must not be resurrected by a matching sentence. `mem suggest` never reaffirms at
  all -- its candidates come from file and transcript content, and letting derived text refresh a
  user-stated fact's clock would hand a `CLAUDE.md` the power to keep alive a fact nobody restated.

- **`valid-until <ISO date>` anchor predicate**, for a fact that is true until a date rather than
  until a file changes ("until the v2 migration lands, keep the shim"). Such facts previously had no
  anchor available and stayed permanently `unverified` -- caveated forever and never surfaced in
  `mem review` as something to resolve. The only predicate that reads no filesystem or git state. A
  bare `YYYY-MM-DD` is read as the end of that day rather than its midnight start, so
  `valid-until 2026-12-31` is still affirmed during the 31st. An unparseable date is `unverified`
  rather than `contradicted` -- a typo must never read as "this fact expired" and suppress a true
  fact -- and is rejected outright at capture, since anchors.ts would otherwise accept the typo and
  caveat the fact forever.

- **`mem show` prints the fact's audit history**, and `mem edit` records what each field said before.
  The audit log had recorded every capture, edit, pin, and status change since the first release and
  nothing could read it back: the trail that exists so this tool's output can be trusted was
  write-only. It matters most for `mem edit`, which overwrites text in place -- the previous wording
  survived nowhere in the store, and the audit row said only which field names changed. Values are
  previewed rather than stored whole, so editing a long fact cannot turn one audit row into a second
  copy of the store. Deliberately not a version chain: that is a schema migration and a retention
  policy bought for a question the audit log can already answer.


- **Capture had no path that did not depend on an agent volunteering it** -- both hooks `mem init claude-code` installed (`SessionStart`, `UserPromptSubmit`) are recall paths, so unless the agent obeyed the `CLAUDE.md` instruction block or the user typed `mem remember` by hand, a session ended with everything it established forgotten. That made capture the weakest link in a tool whose entire purpose is not forgetting.

  `mem scan-session` closes it, wired as a third hook on `Stop` -- the only event that fires after the user has actually spoken, and the only one whose envelope carries `transcript_path`. It matches sentences against a fixed table of durable-statement openers (`remember that`, `from now on`, `always`/`never`, `don't`, `we decided`, `decision:`) and files each match as **pending**. No model is involved, so the same transcript always yields the same candidates; nothing it produces can be recalled until `mem review --promote` resolves it, and the dedup matches on fact text so a rejected suggestion is never re-filed by a later scan. Takes `--transcript <path>` as a manual/testing entry point and `--quiet` (the shape `mem init` installs, since a `Stop` hook's stdout lands in the session it just read).

  **Only the human's own text is scanned, which is narrower than it sounds.** A transcript stores tool results, `<system-reminder>` injections, slash-command payloads and their stdout, relayed subagent reports, and compaction summaries of the assistant's own prior output -- all under the user role, and all but the first as ordinary `text` blocks. Treating any of them as speech would let a file mem reads dictate what mem remembers. Each is rejected: tool-result blocks and `toolUseResult` envelopes, `isMeta`/`isCompactSummary`/`isVisibleInTranscriptOnly` entries, entries whose `origin.kind` is present and not `human`, and blocks carrying a `<command-name>`/`<command-message>`/`<local-command-stdout>`/`<task-notification>` wrapper; `<system-reminder>` spans are stripped out of otherwise genuine turns rather than discarding the turn. Both content shapes (bare string and block array) go through one sanitizer -- an earlier revision returned string content unfiltered, which exempted it from every check above.

  Dogfooded against a real 33 MB session transcript at each step: 28 proposed facts before these channels were excluded, 0 after, with every one of the 28 traced to a channel rather than to the user. Five separate guards, each independently revert-proved.

- **A project-scoped fact was bound to the absolute path it happened to be captured at**, so it
  vanished from a second clone of the same repository, from every git worktree (a different root by
  construction), and from an `mem export`/`mem import` onto another machine -- the three cases a
  memory tool exists to cover. A new `scope_repo` column records
  `<normalized git remote>#<root relative to the working tree>` alongside the path, and recall
  matches a fact whose path binding *or* identity binding holds.

  Identity is the remote **plus the subpath** on purpose: a monorepo has one remote and many project
  roots, so remote-only identity would leak `packages/a`'s decisions into `packages/b`. The remote is
  normalized so `git@github.com:acme/widget.git`, `https://github.com/acme/widget`, and
  `ssh://git@github.com/acme/widget.git` produce one string; several remotes with no `origin` is
  genuinely ambiguous and yields no identity rather than a guess. Nothing shells out -- `git` need
  not be installed, and only `.git`'s own files are read (including the `commondir` indirection,
  without which every worktree reads as remote-less). Identity only ever widens: the path comparison
  runs first and is unchanged, and a fact with no identity is matched by path exactly as before.
  `TOKEN_GOAT_MEM_PROJECT_IDENTITY=path` restores the path-only binding at both capture and recall,
  for two clones that are deliberately not the same project.

  Contradiction bucketing deliberately still keys on `scope_root`: that key decides the persisted
  `superseded`/`contested` transitions, no honest backfill exists for facts captured before this
  column, and widening it would rewrite facts across checkouts on the first `mem epoch --gc` after
  upgrade. The cost, stated rather than hidden: two facts on one subject captured in two clones are
  both in scope and are not detected as rivals.

- **`mem import --from-md --captured-at <iso>`** back-dates a whole import run instead of stamping
  everything with the moment of the import. A `CLAUDE.md` full of two-year-old conventions imported
  today otherwise reads as the newest thing in the store, and `captured_at` drives both time-decay
  and contradiction precedence, so those bullets outranked facts the user actually stated recently.
  There is no automatic default because no honest one exists: mtime is reset to checkout time by
  `git clone`, restored backups carry arbitrary ones, and the real answer is the file's last commit
  date -- which this codebase deliberately does not shell out to git for. Hence the one-liner in
  `--help`: `--captured-at "$(git log -1 --format=%aI -- CLAUDE.md)"`. A malformed or future value is
  rejected once at the CLI boundary with exit 1, rather than being reported once per candidate while
  the command still exits 0.

### Changed

- The `mem recall --hint-format` footer now says `N more in scope, not sent` rather than
  `N more matched, not sent`. `retrieve()` ranks the scoped pool, it does not filter it, so the
  count includes facts that never matched the query -- the old wording asserted something untrue.
- The transaction-mode guard now catches an inline `db.transaction(...)()` invocation. Its regex
  keyed on a `tx`-named variable, so the one call site that did not follow that convention was
  invisible to it and ran in deferred mode while the guard reported zero offenders.
- `CLAUDE.md` no longer claims there is no CI workflow, and `mem dream` no longer claims to be the
  only command that sends fact text off the machine (`mem embed` does too).

### Fixed

- **A store that could not be opened was reported as a project with no memory.** `buildHintFormat`
  wrapped the whole of `buildHintFormatUnsafe` in one catch, and `openStorage` is called inside it, so
  a permissions error, a WAL lock or a schema mismatch produced bytes identical to an empty store: the
  bare `TGMEM/2` header and nothing else. The hook commands mem installs end in `|| true`, so nothing
  downstream surfaced it either, and the failure mode of the one channel this tool exists to keep
  reliable was indistinguishable from its quietest success. The open now has its own catch and its own
  error type, so the three cases -- unreadable store, nothing to recall, some other internal fault --
  are told apart rather than collapsed. An unreadable store emits a footer clause saying so and still
  exits 0, because failing open is the right behaviour and silence about it was not. The clause points
  at `mem doctor`, which opens the same store and will fail the same way: that is deliberate, and the
  wording says only that doctor *shows the underlying error*, which is exactly what it does. Promising
  a command that fixes this would repeat the refusal loop this project fixed one release ago.
- **`mem scan-session` dated every fact from the moment of the scan.** The scanner read a transcript
  entry's text and never its `timestamp`, and the capture call omitted `capturedAt` entirely -- so a
  statement made in March and scanned in September was stored as having been said in September. Under
  the `Stop` and `PreCompact` hooks the drift is seconds and harmless, but `--transcript <path>` is a
  first-class flag, and a rescan of an archived session mis-dated everything it produced by the whole
  age of the transcript. That is not cosmetic: preference confidence decays from `captured_at`, the
  `--stale` cutoff is measured from it, recall breaks recency ties on it, and the review queue is
  ordered by it. `mem suggest` and `mem import --from-md` already distinguished when a thing was said
  from when mem stored it; the scanner was the one capture path that did not. It now reads the entry's
  timestamp through the same validator, which already refuses a future date. Anything absent,
  malformed or hostile falls back to the scan time without failing the run -- a transcript mem cannot
  date is the situation that existed until now, not an error. The source row's `stored_at` still
  records the scan: said-at and stored-at are genuinely different columns.
- **A source excerpt could omit the sentence it was evidence for.** Excerpts were truncated from the
  head at 600 characters, and for `mem scan-session` the raw material is the whole user turn --
  deliberately larger than the extracted sentence. A turn longer than the cap whose durable statement
  came last therefore produced a `sources` row that did not contain the fact at all, and `mem review`
  printed it under that fact as the reviewer's grounds for promoting or rejecting it. Evidence that
  does not contain the claim is worse than no evidence: it invites a decision on the strength of an
  unrelated fragment. The truncation window is now centred on the fact's own sentence, located through
  the same `normalizeFactText` the store uses everywhere else so collapsed whitespace cannot defeat
  the search, with a marker on whichever side was cut. A raw excerpt that does not contain the fact
  falls back to head truncation, and the screening order is untouched: the untruncated text is
  screened first, and a screened-positive excerpt still yields no source row and still captures the
  fact.
- **A query that matched nothing was answered with recent facts and no mention of it.** When a
  non-empty query produces no lexical hit and no other rank list has anything to say, every fact ties
  at zero and the caps fill with whatever is newest. The seam's own comment calls these filler. Under
  the installed hooks this is mostly masked, since `--delta` suppresses what was already sent, but a
  plain `mem recall` with a query and `--hint-format` is a documented command, and it handed a host a
  page of facts under a query none of them matched. The footer now says so. The condition is
  deliberately not "no result matched": `matchedQuery` is computed from BM25 alone by design, so a
  query carrying real embedding signal reads false on every row, and claiming nothing matched there
  would put a false statement into the wire output. Retrieval now reports whether any rank list ranked
  anything at all, and the clause is gated on that, on a non-empty query, and on there being a fact to
  qualify.
- **An exported supersession edge did not survive being imported.** `mem export` recorded that a fact
  was superseded but not what superseded it, so after a round trip `mem show` printed `superseded_by:
  unknown` -- a caveat about information the store had held and thrown away, given that fact ids
  survive import intact. Export now carries the edge for superseded facts, and import re-establishes
  it. The winner is resolved once the whole file has been inserted rather than row by row, so a file
  naming a successor that appears further down its own list still links; a per-row resolve would have
  silently dropped exactly that case. A named winner that resolves to nothing in the store is ignored
  without writing a dangling edge and without failing the import, and the existing caveat then stands
  -- now meaning a genuinely untraceable supersession rather than a limitation of the format. The
  field is optional in both directions, so the export schema version is unchanged and an older reader
  is unaffected.
- **Nothing mem ever printed told anyone how to say a fact helped.** `mem used` shipped, `recall_log`
  carried a `used_at` column for it, and no output on any path named the command -- so in a real store
  that column is null on every row, and every consumer of the signal was reading evidence that could
  not be produced. `mem consolidate --stale` gated on "never marked used" against a mark nobody could
  make; usefulness counts broke ranking ties that were never actually broken. The recall footer now
  carries a ready-to-run `mem used <ids> --session-id <id>` clause whenever the response is logged
  under a session and actually emitted a fact -- not when either is missing, since an invocation
  naming a row that was never written earns the exact "was never surfaced in session" refusal this is
  meant to stop producing. Footer text is free prose in the wire grammar precisely so a clause can be
  added here without bumping `TGMEM/2`: an unknown header version fails open to no hints at all, so
  paying a protocol bump for one footer clause would cost every consumer every fact-line. Separately,
  `--stable` no longer suppresses `recall_log` writes. It reorders output for reproducible tests,
  which is no reason for the store to forget what it showed.
- **`mem init` never upgraded an install that was already there.** It wrote its marker, saw a mem hook
  already in `settings.json` and left the entry as it found it -- so an install predating a hook flag
  or a hook event kept the older command string forever, and re-running `mem init` after upgrading mem
  did nothing to fix it. On this machine a July install carried only `SessionStart`, without
  `--hook-stdin`: no `recall_log` row had ever been written and `mem scan-session` had never run once,
  a dead feature that read as a code defect rather than an install-age symptom. `mem init` now
  recognises an unstamped hook as its own by matching mem's invocation *shape* -- same guard wrapper,
  same subcommand for that event, any flags in between -- and adopts it, rewriting the command to the
  current one and stamping it so uninstall still reverses exactly what install wrote. A hand-written
  entry that merely mentions `mem` does not match the shape and is left alone. An adoption is reported
  in the install output rather than performed silently, because absorbing another install's hook is
  the kind of thing a user should hear about from the command that did it.
- **`mem consolidate --stale` asked a lifetime question of evidence that rotates.** The gate read
  "never surfaced by recall", over a `recall_log` that `mem epoch --gc` prunes at 30 days. A fact
  surfaced steadily for a year and last read 31 days ago had no surviving row to prove it, so it
  qualified as never-read and was proposed for supersession on the strength of a deletion. The query
  now asks whether the fact was surfaced *since the cutoff*, which is a question the retained window
  can actually answer, and `--help` and the summary line say "unsurfaced since then" rather than
  "never surfaced". Usefulness decays with the same rows by the same design, everywhere it is read;
  permanence has its own mechanism, `mem pin`, which this query excludes by construction.
- **`mem import --from-md` re-filed facts the store already had.** Its dedup key is source location
  plus text, which correctly catches re-importing an unchanged file, and catches nothing about the
  same sentence arriving by another door. A statement captured by `mem scan-session`, or typed with
  `mem remember`, would be filed again as a fresh `pending` candidate the moment it also appeared in a
  markdown note -- so the two capture paths disagreed about what the store knew, and `mem review` got
  a question already answered. Import now also checks the store-wide text index, scope-gated by the
  same `isBoundToRoot` rule recall and scan-session use, so an identical fact bound to an unrelated
  project cannot suppress a candidate here. Such a bullet is reported as `skipped (already known)`,
  distinct from `skipped (duplicate)`, because "you imported this file before" and "mem learned this
  elsewhere" are different things to tell someone.
- **`mem init --user` quietly configured a project instead.** For a tool whose only target is a file
  in the repository -- `codex`, `copilot-cli` -- `--user` was accepted and ignored, and mem's block
  landed in the working directory's `AGENTS.md`. A user asking to set up their own machine got an
  edit to a repository they may not own, discovered later by `git status`. Those tools now exit with
  "has no user-level config; omit --user" and write nothing. `mem init copilot-vscode --user` had the
  same shape with a real answer available: VS Code's keybindings live in the editor's own user
  directory, so `--user` now installs those alone and leaves the project's `tasks.json` and
  `AGENTS.md` untouched.
- **`mem import --from-json --dry-run` promised imports the real run would refuse.** The plan skipped
  both the `--root` scope binding and secret screening, so a fact whose `scopeRoot` falls outside the
  import root, or whose text trips the screener, was reported as `would-import` and then rejected on
  the real pass. Both checks are pure -- file paths and the on-disk allowlist, no database -- so the
  dry run now runs them and reproduces the refusal reason verbatim. Duplicate-id detection is the one
  check it still cannot reproduce, since that needs the store, and the output says so rather than
  letting a clean-looking plan imply there is nothing left to find.
- **Promoting an unkeyed fact produced one nothing could ever replace.** Contradiction resolution keys
  on subject plus value, and its detection pass filters to facts that have a subject -- so a fact
  promoted without one is not merely unlikely to be superseded, it is structurally exempt from
  supersession for the rest of its life. `mem suggest`, `mem scan-session` and `mem import --from-md`
  all extract text and no subject, which makes this the ordinary promotion rather than an exotic one,
  and `promoted <id>` said nothing about it. `mem review --promote` now prints the consequence and the
  one command that undoes it, `mem edit <id> --subject <key> --value <value>`. A keyed promotion says
  nothing extra.
- **`mem review` named a resolution neither of its own commands would perform.** A pair of facts that
  tie on provenance and capture time is detected as contested live, in memory, while both rows are
  still persisted `active`. `mem review` listed them as contested and said "resolve with
  `--promote`/`--reject`"; `mem recall` withheld both as "contested, excluded" and said "mem review to
  resolve"; and both of those commands then exited 1 with "is not pending or contested
  (status=active)". Every instruction the tool gave led to a refusal, and the facts stayed
  unreachable, until an unrelated `mem epoch --gc` happened to persist the detection. `--promote` and
  `--reject` now ask the same question `mem review` asks, the same way -- one answer to "is this
  contested" instead of two. A fact that is contested by neither measure still gets the original
  refusal.
- **Stating a fact explicitly did not answer the suggestion that proposed it.** `mem suggest` files a
  candidate as `pending`; stating the same sentence with `mem remember` wrote a second row and left
  the suggestion queued, so `mem review` kept asking a question the user had already answered -- and
  the obvious response, `--promote`, then produced two identical active facts that `mem consolidate`
  went on to report as a duplicate cluster. An explicit restatement now resolves the queue for that
  sentence: the earliest matching suggestion is promoted in place (same id), and any further
  duplicates of it are superseded through the same status machinery, with audit entries, rather than
  stranded. Scope binding is respected -- an identical suggestion pending in another project is
  untouched. The invariant that a `pending` fact never promotes on its own is unchanged: passive
  signals (time, repetition, confidence) still cannot promote one, `mem suggest` and `mem
  scan-session` still cannot, and this path requires the user to state the fact themselves.
- **A UTF-8 BOM made `mem init` and `mem uninstall` refuse, and blame the user for it.** A
  `settings.json` (or VS Code `tasks.json` / `keybindings.json`) beginning with a byte-order mark --
  what Windows editors and PowerShell's default `Out-File`/`Set-Content` write, and what Claude Code
  itself reads without complaint -- was reported as "is not valid JSON/JSONC; refusing to modify a
  hand-edited config". The file was valid; the refusal named a cause that was not true, and there was
  no flag or workaround, so on an affected machine mem could neither install nor cleanly remove
  itself. The mark is now stripped for the validation parse only. The text mem edits and writes back
  still carries it, so a file that had a BOM keeps it byte-for-byte through an install/uninstall
  round trip and a file that never had one does not acquire one. A genuinely malformed config still
  gets the same refusal, with or without a BOM: this narrows a false positive rather than relaxing
  the guard.
- **`mem scan-session` threw away another project's knowledge and called it nothing new.** Its
  cross-scan duplicate check asked only "is this exact sentence already stored", across the whole
  store, with no regard for which project the stored copy belongs to. State a rule in project A,
  review it there, then state the same rule in project B, and B's scan silently skipped it --
  reporting "no new durable statements found", which is the one thing it must not say about a
  candidate it chose to drop. Worse with a rejection: a candidate rejected in A stays in the store
  as `superseded`, so A's decision about A suppressed the suggestion in B permanently. The check
  now narrows to facts bound to the scanning root via `isBoundToRoot` -- the same rule recall uses
  to decide what a root may surface -- so a global-scope fact still dedupes everywhere (it applies
  everywhere) while a project fact only dedupes within its own project.
- **The two dedup layers disagreed about case outside ASCII.** In-scan dedup keyed on
  `sentence.toLowerCase()` (Unicode-aware) while the cross-scan store check used SQL `LOWER()`
  (ASCII-only), so a sentence containing an uppercase non-ASCII letter -- "Émacs is the editor
  here" -- collapsed to one candidate within a scan but stored a second copy once the earlier
  occurrence aged out of the scan window. Both layers now key on one shared function. The store
  check reads the table once per scan and matches in JS rather than in SQL, because no
  `LOWER()`-based prefilter can be trusted not to drop the very row it is meant to find; building
  that index in a single pass, rather than rescanning per candidate, keeps the Stop hook from
  re-reading every fact (embedding blobs included) once per sentence -- measured at 2000 stored
  facts and a 40-sentence transcript, 1.10s per-candidate versus 0.20s indexed.
- **An unreadable `--transcript` exited 0 and reported success.** `mem scan-session --transcript
  /typo/path.jsonl` printed "no new durable statements found" and exited clean, which is a positive
  claim about a file it never opened. An explicitly named transcript that cannot be read is now a
  usage error (exit 1) naming the path and the reason. The hook path is deliberately unchanged: a
  `Stop`/`PreCompact` scan that cannot find its transcript still fails open and silently, because
  it is background convenience and must never interrupt a session.
- **`mem uninstall` left husks of its own making, and two paths read the same snapshot by different
  rules.** Init takes a one-time `<file>.token-goat-mem.bak` before its first write, and that snapshot
  is the only evidence of what existed beforehand. `writeManagedFile` treats a snapshot holding only
  mem's own content as no snapshot at all, so a file mem created gets deleted rather than left empty;
  `preInstallHooks` read the same file and counted any parseable `hooks` object as the user's. Two
  ordinary sequences fell through the gap. Re-running `mem init claude-code` after an upgrade that
  changed a hook command snapshotted mem's *own* settings and uninstalled to
  `{"hooks": {"SessionStart": []}}` plus a stale `.bak`. And an install/uninstall cycle, followed by
  the user deleting the files and installing again, uninstalled to `{}` and a zero-byte `CLAUDE.md` —
  which Claude Code loads as a real instruction file — because the first cycle's snapshot was still
  sitting there describing an era that had ended. Both now end with the file gone, which is what
  README's "removes exactly what `mem init` wrote" says. No user content was ever at risk in either
  sequence; what was left behind was mem's own residue, reported as a clean removal. The snapshot is
  also now discarded once uninstall has deleted the file or written it back with no mem markers left:
  at that point the file itself is the baseline, and keeping the old snapshot is what made the second
  sequence possible.
- **`mem uninstall --user` was documented as doing something broader than it does.** The help read
  "Also target the tool's user-level config", while the code targets only that level — so after
  installing at both, `--user` removed the user-level file and left the project's hooks firing.
  `mem init --user` already says "instead of" and means it; the help now matches the code on both
  commands rather than inviting a user to expect one command to clear both levels.
- **A `--path`-scoped fact could never reach the agent.** On the hook path a `path` fact was in scope
  only when the caller passed `--context-files` naming a file at or under it — and every hook and
  command `mem init` installs calls `mem recall --hint-format --root <dir>` with no context files at
  all. So `mem remember --path` stored facts that plain `mem recall` listed and the agent-facing path
  structurally could not deliver, for every integration mem ships. With no context files the seam now
  applies the same root-containment rule `mem recall` already used; a caller that does pass context
  files still gets the narrower match, because it told mem what it is looking at. The hint ceiling is
  unchanged, so widening scope changes which facts compete for the same slots rather than how many
  are emitted.
- **Two clones of one repository never contradicted each other, so mem served both answers as
  current.** Recall widens a `project` fact into scope by repository identity — that is how a fact
  captured in the main checkout reaches a worktree — but contradiction bucketing keyed on `scope_root`
  alone, so facts from two checkouts of the same repository were never compared. `--subject
  package-manager --value pnpm` captured in one clone and `--value npm` in the other left both
  `active`: recall from either root listed both as current, `mem review --summary` reported
  `contested: 0`, and `mem epoch --gc` resolved nothing, so no correction captured in a worktree ever
  superseded the decision it corrected. That is the failure P3 exists to prevent, in its sharpest
  form — not a caveated answer, but two mutually exclusive answers asserted at once with nothing
  marking the disagreement.

  Bucket membership is now a relation rather than a derived key: two facts share a bucket when they
  share a repository identity **or** a normalized root. Keying on the repository *instead of* the path
  was the obvious fix and is wrong — `scope_repo` has never shipped, so every fact in every existing
  store has it NULL, and a key that prefers it would put a fact captured before this release and its
  correction captured after it in different buckets **in the same directory**, breaking the ordinary
  single-checkout case for every upgrading store in order to fix a worktree one. Widening detection is
  safe; splitting it is not. `mem consolidate` now clusters through the same relation instead of its
  own copy of the rule.

  **On upgrade:** the first `mem epoch --gc` after installing this will supersede facts across clones
  and worktrees of one repository that were previously treated as independent. That is the correction
  this fixes, but it is a change to stored status that happens without being asked for. Nothing is
  deleted — a superseded fact keeps its `prior_status` and stays visible to `mem show` — so a
  resolution you disagree with can be inspected and reversed.
- **Four anchor predicates called a fact false from a check they never performed.** Each is the same
  P3 violation: `contradicted` is a positive claim that a fact has stopped being true, and reaching it
  by any route other than actually evaluating the predicate silently deletes knowledge the user
  stated.
  - `git-tracked <dir>` contradicted every directory. The git index stores files, never directories,
    so a directory target matched no entry and fell through to "not tracked" — while a sibling fact
    anchored to a file inside it was affirmed in the same repository. The README documents
    `git-tracked <path>`, with no file-only restriction. A directory is now affirmed when any tracked
    path lives under it, and `contradicted` stays reachable only for a directory that genuinely holds
    none.
  - `valid-until 2026-12-31` expired at UTC end-of-day. West of UTC the fact was withheld from
    16:00 local on the very day the anchor promised it would hold; the README says "still affirmed
    during the 31st" and meant it. The date is now read as the end of the machine's own local day,
    and both the README and the doc comment say so rather than leaving it to be inferred. Expiring
    late merely caveats a fact for a few more hours; expiring early destroys it.
  - A permission or I/O error read as "the file is not there". An unreadable subtree made
    `file-exists` contradict, `file-absent` affirm, and `file-newer-than` contradict for whichever
    side could not be stat'ed — and an unreadable directory mid-walk let `glob-exists` reach
    `contradicted` while skipping the one place a match could have been. Only `ENOENT`/`ENOTDIR` mean
    absence now; every other errno is `unverified`.
  - A casing-only mismatch contradicted off Windows. macOS supports both case-sensitive and
    case-insensitive APFS volumes and this process cannot tell which it is looking at, so neither
    `affirmed` nor `contradicted` is honest — a miss explainable purely by casing is now `unverified`
    on both `git-tracked` and the literal segments of `glob-exists`.
- **Three commands kept asking for work no command would ever do.** `mem doctor`'s embedding
  coverage counted every fact in its denominator while `mem embed` refuses to embed a `superseded`
  one, so a store that had ever superseded an unembedded fact reported a permanent shortfall that no
  amount of backfilling could close. Facet coverage had the same shape for a different reason: "needs
  extraction" was inferred from the absence of a `fact_terms` row, which cannot be told apart from
  "extracted, and the text is entirely stopwords" -- so `mem facets --backfill` ran, found nothing to
  write, and doctor asked again forever. A `facts.terms_checked_at` column now records that
  extraction happened rather than leaving it to be inferred from its output. Both denominators now
  describe work that exists.
- **`scan-session` stored the same rule twice when the restatement changed case.** Within one scan,
  duplicate sentences collapse on a lowercased key. Across scans the only guard is
  `factWithTextExists`, which compared `text = ?` under SQLite's binary collation -- so once the
  original turn aged past the 200-turn scan window, "Never commit generated files." came back as a
  second pending candidate alongside "never commit generated files." The two dedup layers now
  normalise the same way.
- **The session scanner's length floor measured the trigger word it was supposed to look past.** The
  constant is documented as the shortest candidate kept *past the trigger*, and the check read the
  whole sentence, so `"Remember that."` and `"We have decided."` cleared a floor that exists to reject
  exactly that: a matched trigger with no claim behind it. Both became pending candidates carrying no
  content, for a user to read and reject by hand.
- **`mem export` dropped which model wrote the vectors, so an import silently compared two vector
  spaces.** The `facts.embedding` blobs were exported; the `embedding_model`/`embedding_dimension`
  pair that says what they mean was not. A store restored from that export held vectors it could not
  attribute, and the one guard against comparing incomparable spaces — `planEmbeddingRanking`, which
  refuses to rank when the configured model differs from the recorded one — has nothing to compare
  against when the recording is missing, so it permitted ranking under whatever model the destination
  happened to configure. Cosine distance between two models' vectors is a number, not an error: recall
  came back ordered, plausible, and wrong. The envelope now carries `embeddingMeta`, validated on the
  way in; a fresh store adopts it, a store that already has one keeps its own and strips arriving
  vectors it cannot attribute rather than mixing them. Unlabelled vectors from an interrupted
  `mem embed` or an export written before this release are treated as incomparable and named as such,
  with `mem embed --all` as the stated way to relabel the store. `mem embed --all` now clears the
  recorded meta unconditionally instead of leaving the old model's name over the new model's vectors.
- **The hook path decided the embedding question differently from the CLI, for the fifth time.**
  `src/integration-seam.ts` keeps its own copy of the ranking decision, and that copy did not know
  about unlabelled vectors: `mem recall` skipped the endpoint and said why, while the same store
  behind `mem recall --hint-format` — the path that runs on every prompt — called out to the
  configured model and ranked against vectors of unknown provenance. Same store, same question, two
  answers, and only the silent one is on the hot path. This is the fifth column or decision the seam's
  hand-maintained copy has dropped; `tests/guards/fact-columns.test.ts` catches the column shape of
  the drift, and this one is now pinned by a test that drives the seam directly and asserts the
  endpoint is untouched.
- **`mem dream` reasoned from premises mem itself refuses to state.** Its pool was every `active` and
  `pinned` fact, with no correctness gate — no contradiction resolution, no freshness check. Because
  contradiction outcomes are resolved in memory on each recall but persisted only by `mem epoch --gc`
  and `mem review --reject`, two conflicting facts captured with `mem remember` are both still
  `active`, so both went to the model as premises while `mem recall` correctly withheld the loser;
  anchor-`contradicted` facts went too. The code comment claimed otherwise, describing the store as it
  would be after a gc rather than as it is. That is P3's failure one step removed: mem does not state
  the false thing itself, it asks a model to reason from it and reports the conclusion. The gate
  `retrieve()` already applies is now extracted as `selectVerifiedFacts` and shared by both, rather
  than reimplemented beside it — this codebase has been bitten repeatedly by a second hand-maintained
  copy drifting from the first. `unverified` is still not grounds for exclusion; only `contradicted`
  is. Freshness evaluates against the working directory, which is what every other command defaults
  to without `--root`, and the help text now says so instead of leaving it to be inferred.
- **`mem uninstall` deleted files that existed before `mem init` and said they held only mem's own
  content.** Uninstall removes a file rather than leaving it empty, which is right when mem created
  it — but emptiness alone cannot tell that from a file the user already had as empty or `{}`. A
  project with a hand-made empty `CLAUDE.md` and a `.claude/settings.json` containing `{}` lost both,
  against this repository's own stated guarantee that uninstall reverses only what init wrote. The
  evidence was already on disk: init snapshots any pre-existing file to `<file>.token-goat-mem.bak`
  before its first write, so a snapshot holding real outside content now blocks the delete and the
  emptied file stays. One wrinkle is handled deliberately: on a shared file like `AGENTS.md`, a
  second tool's install can be the write that first sees "existing content" and snapshots it — but
  that content is the first tool's own marker block, not user data, so a snapshot containing only
  mem's markers is read as no snapshot at all. A file mem created is still removed.
- **`mem consolidate --apply` reversed an explicit correction and filed it as a duplicate.** Its
  comparability key is kind + scope + scope root; subject and value were never consulted. So two facts
  that share a subject and *differ* in value — the definition of a live contradiction — clustered as
  near-duplicates as soon as their wording overlapped, and the survivor was then picked by
  consolidate's own rule (pinned, then confidence, then newest) rather than contradiction's
  (provenance, then newest, where a pin gets no protection, exactly as `mem pin`'s help says). Tell
  mem the database is postgres, pin it, later correct yourself to mysql, and one `consolidate --apply`
  superseded mysql "as a duplicate" and put postgres back as ground truth. Contradiction resolution
  now owns that pair: a candidate sharing a subject bucket with a different value is skipped by
  duplicate detection, using contradiction's own bucket function rather than a second normalization
  that could drift from it. Genuine duplicates — including unkeyed facts, which is what consolidate
  is actually for — cluster exactly as before.
- **Three commands disagreed with the commands next to them about the same fact.** Contradiction
  outcomes are resolved in memory on every recall but persisted by only two paths, so the rest of the
  CLI read stale statuses. `mem forget` on half of a contested pair left the survivor stranded at
  `contested`: `mem recall` surfaced it with no caveat while `mem show` called it contested, `mem list
  --status active` did not list it, and `mem pin` refused it as "contested, not active" — all at once.
  `mem review --undo` of a contested rejection restored the fact without undoing the rival's promotion
  that the rejection had performed, leaving two winners where there had been one. Both now reconcile,
  symmetrically with `mem review --reject`, which already did.
- **`mem show` named a cause of supersession it could not know.** Supersession edges live in the audit
  log, which `mem export` does not carry, so after an export/import round trip a superseded fact
  reported `superseded_by: (nothing -- retired by forget, reject, or staleness)` while the fact that
  actually superseded it sat in the same store. The line now says the edge is unknown and names both
  possibilities instead of asserting one; `mem show --json`'s help for `supersededBy` is corrected to
  match, since `null` there covers three cases and the fact's status separates only the first.
- **Three anchor predicates said your fact was wrong about a check they never performed.**
  `contradicted` is not a shrug: it tells the user their fact is false and drops it from recall. Three
  paths reached it without ever making the comparison. `package-version` matched the *prefix* of a
  compound range, so a manifest declaring `"foo": "1.0.0 - 2.0.0"` contradicted an anchor asking for
  major 2 — a range that plainly admits it — as did `"1.0.0 || 2.0.0"`, while the equivalent
  `"^1 || ^2"` correctly declined; the comparison is now gated on a positive allowlist for a single
  simple version, so any range syntax it does not genuinely understand yields `unverified`, which is
  what the README already promised. `glob-exists` deliberately skips `.git` and `node_modules` while
  walking a wildcard segment, then reported `contradicted` when the only thing that would have matched
  sat inside one — "no such file" about a file that is right there; a skipped candidate now yields
  `unverified`, and `contradicted` is reserved for a walk that completed and found nothing. And
  `file-newer-than`, `newest-of` and `package-version` returned `contradicted` when a comparison
  target turned out to be a symlink, which mem refuses to follow: every path predicate now answers
  `unverified` there. The old justification was that those three have no negated counterpart to turn
  the verdict into a lie — but the absence of a negated predicate *name* does not make a negated
  *verdict* honest. `file-newer-than a b` returning `contradicted` asserts "a is not newer than b",
  a positive claim about a filesystem mem declined to read. `git-tracked` already answered
  `unverified` in the same situation, so the policy is now uniform in the direction it already
  half-held. Simple versions are unaffected: `^1.2.3` still contradicts an anchor asking for major 2,
  and prerelease and build tags still compare.
- **The hook path dropped the column that had just been added to fix the anchor-root defect.** The
  recall seam keeps its own hand-written `SELECT` over `facts`, and it has silently omitted a needed
  column three separate times now: `prior_status`, then `scope_repo` (which made every
  project-scoped fact invisible from a worktree), and now `capture_root` — so the capture-root fix
  below worked from `mem recall` and not from the hook that runs on every prompt, which is the path that matters
  most. The same fact read `affirmed` when you asked for it and `unverified` when mem offered it.
  Each omission failed open: no error, no crash, just a different answer on one path, and each was
  preceded by a comment in the drifting file asking the next person to keep the list in step.
  `tests/guards/fact-columns.test.ts` now asserts it instead: every column of `facts` has to reach
  the seam's `SELECT` and its row mapper, `insertFact`, `EDITABLE_FACT_FIELDS`, and the export
  envelope, or be named in an allowlist with a sentence saying why it is deliberately absent.
- **`mem edit --undo` restored an anchor and left it pointed at the wrong tree.** `captureRoot` was
  missing from the list of fields an edit snapshots, so `mem edit --anchor` re-pointed the capture
  root while undo put back only the old anchor: the original predicate returned aimed at the tree
  its *replacement* had been written for, and the fact could never be affirmed anywhere again —
  after a command whose help promises to restore the fields it touched.
- **A filesystem anchor returned a decisive verdict about a directory that was not there.** Against
  a missing root, `file-absent` affirmed (nothing is absent from a directory that does not exist)
  and `file-exists` contradicted, both read off nothing at all, while `git-tracked` already said
  `unverified` — so the predicates disagreed with each other about the same absence. Reachable by
  moving a project, importing a fact from another machine, or handing the hook a stale `--root`.
  Filesystem predicates now yield `unverified` when the root they name is gone. Date-only
  predicates are deliberately unaffected: `valid-until` reads no path, so a missing root tells it
  nothing it needed.
- **A path-scoped fact's anchor was judged against whatever directory you happened to be in.** An
  anchor's target is validated at capture time to sit inside the `--root` it was captured under, but
  nothing on the fact recorded that root — a path-scoped fact's `scope_root` holds the file it is
  bound to, not the tree its anchor describes — so evaluation fell back to the caller's current
  directory. Asked from a parent directory, mem printed a `file-absent` fact as plain ground truth
  while the file plainly existed, and listed a `git-tracked` fact under the heading inviting the user
  to delete it while the file was tracked: confidently wrong in both directions on the same query.
  `mem show` had no root check at all and reported a decisive verdict from any directory on the
  machine. This is the case a monorepo hits on every prompt, since the recall hook runs at the
  repository root while the facts belong to packages inside it.

  Facts now record the root they were captured under, and an anchor is evaluated against that root
  from the capture directory or any ancestor of it — the two places that demonstrably hold the tree
  the predicate describes. Every other directory, and any fact whose capture root is unknown
  (captured before this release, or imported from an envelope carrying none), now yields
  `unverified` rather than a guess. That is the design's own rule: mem may decline to answer, but it
  must never assert the opposite of what it knows. `mem edit` re-points the capture root when it
  writes a new anchor, so an anchor is judged against the root it was validated against rather than
  the one the fact was first captured in.

  Global scope is deliberately unchanged: a global fact carries no location binding and its anchor is
  meant to be re-checked wherever you currently are, so a preference like "uses pnpm" anchored to a
  lockfile keeps answering about the project you are in rather than the one you first said it in.
- **A restored store deleted the facts you used most.** `mem export` calls itself a "full-fidelity
  JSON envelope" but omitted `last_surfaced_at`, while faithfully preserving `captured_at` — and
  those are precisely the two signals `mem consolidate --stale` reads to decide a fact is dead. So
  every fact came back from a backup looking old and never-recalled, and the first `--stale --apply`
  on the destination machine superseded the ones that had been surfacing daily on the source. The
  envelope now carries `last_surfaced_at` and `prior_status`, so a restored store reaches the same
  verdict as the store it came from; verified by running the stale pass on both sides of an export.
  Envelopes written before this release still import — both fields are optional, and a malformed
  value is rejected rather than coerced. Without `prior_status`, `mem review --undo` on a restored
  rejected fact also silently restored it to `pending` instead of the status it actually held.
- **`mem edit --scope project` bound the fact to the wrong repository.** The edit path wrote
  `scope_root` and never `scope_repo`, which only the capture path had ever set. Moving a fact from
  one repository to another left the first repository's identity attached, and because a fact is in
  scope when *either* its path or its identity matches, the fact went on surfacing in the repository
  you moved it away from while staying invisible in the one you moved it to. Rebinding a global fact
  to a project had the mirror-image failure: no identity was recorded, so worktrees and second clones
  could not see it, unlike an identical fact captured directly.
- **Restating a fact from a worktree duplicated it instead of reaffirming it.** Reaffirm matched on
  the capture-time path *and* the repository identity, while recall binds on either — so the same
  sentence restated from a second clone failed to match itself and inserted a second row, and every
  subsequent recall listed it twice, spending the hook path's line budget twice on one fact. Reaffirm
  now uses the same binding recall does. Contradiction bucketing is untouched: it keys on
  `scope_root` alone by an explicit, separately documented decision.
- **`mem edit --text` left the old text's embedding attached, and `mem embed` could not repair it.**
  Editing a fact's text re-extracted its search terms in the same transaction but kept the vector
  built from the text that no longer existed, so with embeddings configured, recall fused a dense
  rank computed from deleted words. The backfill selects on a null embedding and therefore reported
  nothing to do; only `mem embed --all`, documented as the model-migration path, would have fixed it.
  Changing the text now clears the vector, so the ordinary backfill picks it up.
- **`mem consolidate --stale --apply` deleted facts on the strength of a false claim.** Only the
  hook path ever recorded that a fact had been surfaced, so a fact recalled twenty times by plain
  `mem recall` still had `last_surfaced_at` unset and no `recall_log` row — and `--stale` reads
  exactly those two signals to decide a fact is dead. It reported "never surfaced by recall, never
  marked used" about a fact recall had just returned, and `--apply` superseded it; the next recall
  said "no matching facts". Both recall shapes now stamp `last_surfaced_at`, including
  `--hint-format --stable`, which previously suppressed the stamp along with the session log.
  Reproduced end to end against the shipping bundle before the fix and after. The stamp is
  best-effort: a write failure warns and never fails the recall.
- **`mem scan-session` reported "no new durable statements found" over a broken store.** Its
  per-candidate `catch` swallowed every error, not just the two that mean "this candidate is not
  worth storing" (validation and secret screening). A `SqliteError`, a full disk, or a read-only
  store produced a clean exit 0 and a message saying the session held nothing worth keeping — when
  in truth nothing could be kept at all. The two screening rejections are still swallowed by design;
  everything else now surfaces and exits non-zero.
- **`mem scan-session --scope path` silently stored facts bound to a directory.** `path` scope binds
  a fact to a single file, and a transcript scan has no file to bind to, so the flag was accepted and
  quietly produced a binding the user did not ask for. It is now rejected with the command that does
  work, and the help text offers only the two scopes that mean something here.
- **`mem doctor` told users to delete facts that still worked.** Its scope-placement check called a
  fact unreachable whenever its capture-time directory was gone, even when the fact was still
  reachable from every checkout by repository identity — the case `mem recall` handles correctly.
  Relocated and genuinely-unreachable facts are now reported separately, and only the latter suggests
  `mem forget`. Confirmed by recalling such a fact from a clone after deleting the original root.
- **The installed Codex and Copilot instructions prescribed a command that could not run.** The
  shared `AGENTS.md` block told the agent to run `mem used <id>... --session-id <session>` "passing
  the same session id you recalled under", but its own recall command supplies no session id and
  those tools have no hook mechanism that would — so the call always failed. The bullet is gone from
  the installer and the three integration docs, and a test now fails if the block ever promises
  `mem used` without a session id to reuse.
- Corrected two comments that described the code doing something it does not: `MAX_SCANNED_TURNS`
  caps how many transcript turns are screened, not how much of the file is read (the whole file is
  read and parsed first), and the `recall_log` retention window has two live readers rather than the
  zero its comment claimed.
- **The hook path returned no memory at all from a git worktree or second clone.** `mem recall`
  surfaced a project fact from any checkout of the same repository, but `mem recall --hint-format`
  returned an empty header — and that is the path `mem init claude-code` installs for `SessionStart`
  and `UserPromptSubmit`, so it is the one that runs unprompted. The seam's hand-written SELECT
  omitted `scope_repo`, leaving the identity check to compare `undefined` and always fail. It failed
  open and silently, against a README that promises the fact surfaces "from a git worktree". The same
  SELECT had already been fixed once for exactly this reason on a different column; its comment now
  states the general rule instead of the one instance.
- **`mem remember` said "reaffirmed" while discarding the `--anchor` you just gave it.** Restating a
  fact you had already stored refreshed its clock but dropped any anchor or source reference the
  restatement carried, so a fact you had just made re-verifiable stayed caveated forever and could
  never reach `contradicted` when the world changed. The latest statement now wins for those fields,
  as it already did for the timestamp, and the CLI says which ones it applied. Omitting a field still
  leaves the stored value alone rather than clearing it.
- **`mem review` run from an unrelated directory reported perfectly valid facts as contradicted.** It
  evaluated every fact's anchor against whatever root it happened to be run from, so a path-scoped
  fact bound elsewhere had its anchored file looked for in the wrong tree, not found, and listed under
  the heading that invites the user to forget it — while `mem recall` from the fact's own root
  affirmed the same fact. Anchors are now evaluated only for facts actually bound to the root being
  asked about. (Recalling a path-scoped fact from a directory *above* its binding is a related gap
  that needs a persisted capture root; it is not addressed here.)
- **`file-not-contains` through a symlink asserted the substring was present.** mem deliberately
  refuses to read through a symlink that escapes the root — but then returned `contradicted`, which
  for the negated predicate means "the substring is there", a claim it had no basis for because it
  never opened the file. Both forms now return `unverified`, matching the `file-exists`/`file-absent`
  precedent the file's own header already argued for. The security behaviour is unchanged: the file
  is still never read, and the fact is still withheld from ground truth.
- **README claimed the `TGMEM/2` seam had no consumer, and CLAUDE.md claimed token-goat was one.**
  Both were wrong in opposite directions: token-goat reads only `mem epoch`, while mem's own installed
  Claude Code hooks consume the recall seam on every session and every prompt. README also carried a
  literal U+FFFD replacement character in that sentence. The guard that exists to catch this class was
  scanning neither `AGENTS.md` nor `CLAUDE.md`, and its pattern missed the phrasing CLAUDE.md used; it
  now covers both files and allows for intervening words.
- Removed `isGroundTruthStatus`, an exported function with no callers; the constant behind it is used
  directly and already carries the distinction its comment described.
- **Six shipped claims said mem made no network calls while `mem recall` was sending every query
  to a third party.** README, AGENTS.md, `mem doctor`, and the `mem dream` error text all described
  `mem dream` as the only path that leaves the machine — one README paragraph contradicted itself in
  consecutive sentences. With `TOKEN_GOAT_MEM_EMBED_URL` set, semantic recall embeds the query, and
  because `mem init claude-code` installs a `UserPromptSubmit` hook that feeds each prompt in as that
  query, every prompt typed at the coding tool was being POSTed to the configured endpoint. The
  behaviour is legitimate and opt-in; describing it as impossible was not. Every one of those claims
  now states what actually leaves the machine, and `mem doctor`'s `embeddings:` line discloses it the
  way its `dreaming:` line already did.
- **A query containing a secret was sent to the embeddings endpoint verbatim.** Capture has always
  refused to store text that trips secret screening, but the recall path applied no such check to the
  query — so a pasted key reached the endpoint even though the same string could not have been stored.
  A query that trips screening now skips dense ranking entirely; BM25 still ranks it and results still
  come back, so the only thing lost is the outbound call.
- **A fact could report freshness read off a checkout the user was not in.** A project-scoped fact is
  in scope for any worktree or second clone of the same repository, but its anchor was still evaluated
  against the directory it was captured in. Asking from a worktree that had deleted the anchored file
  returned `affirmed` from the original tree. The anchor is now evaluated against the querying root
  whenever repository identity is what put the fact in scope.
- **`mem import` refused the cross-machine restore the docs promise.** Rejecting any fact whose
  recorded `scopeRoot` fell outside `--root` closed a real hole — an imported row could otherwise
  name an arbitrary directory and have anchors evaluated there — but it also rejected every fact in a
  legitimate export moved to another machine, where the recorded path does not exist and no `--root`
  could satisfy it. A project fact whose `scopeRepo` identifies the repository `--root` is a checkout
  of is now accepted with its `scopeRoot` rebound to that root. Everything else stays rejected.
- **`mem embed` sent the text of facts the user had deleted.** The query behind it filtered on
  missing embeddings but never on status, and `--all` filtered on nothing at all, so a fact retired
  by `mem forget` or `mem review --reject` had its text re-sent to the embeddings endpoint on every
  run. Superseded facts are now excluded from both.
- **`mem recall --root` was documented as affecting freshness only.** It also decides which project's
  facts are returned at all; the help text now says both.
- **`mem uninstall claude-code` could delete configuration a user wrote themselves.** Install
  creates `hooks` and `hooks.<event>` when a `settings.json` has neither, so uninstall pruned the
  containers its own removals had emptied. But an event array that is empty *after* mem's stamped
  entries are removed is indistinguishable from one the user wrote empty in the first place, and a
  hand-authored `"hooks": {"SessionStart": []}` was silently deleted along with the now-empty
  `hooks` object around it. Uninstall now reads the one-time `.token-goat-mem.bak` snapshot taken
  before mem's first write to answer the question emptiness cannot: did this key exist beforehand.
  A missing snapshot indicates mem created the file; an unparseable one is treated as "everything
  pre-existed", so pruning fails closed rather than deleting content mem cannot prove it owns.
- **`mem init` and `mem uninstall` rejected any `settings.json` containing a comment or a trailing
  comma.** Claude Code's own settings file commonly carries both, and this file already depends on
  `jsonc-parser` to preserve exactly that formatting on the VS Code path -- the Claude Code path was
  the one still going through a strict `JSON.parse`, so it refused to modify the configurations it
  most needed to handle. Both paths now share the JSONC parser.
- **`mem uninstall` left a duplicated marker block behind while reporting success.** A `CLAUDE.md`
  or `AGENTS.md` that ended up with two complete back-to-back blocks for one tool -- the realistic
  outcome of merging two branches that each ran `mem init` -- had only its first block stripped.
  Removal now loops until no resolvable pair remains.
- **A transient `.git/index` read error withheld a correctly-tracked fact.** Both catch blocks in
  the git-index reader returned "index parsed, definitively empty" for *any* stat or read failure,
  so a Windows file lock from a git GUI, antivirus, or a concurrent git command made `git-tracked`
  report `contradicted` -- the opposite of the truth -- and the fact was dropped from ground truth.
  Only `ENOENT` now means empty; every other error means unverified, matching `package-version`.
- **`mem show --json` reported no successor for a superseded fact that had one.** The lookup read
  the last audit row for the fact, and `mem used` appends one, so recording a use erased the
  supersession link from the payload. It now finds the superseding row specifically.
- **Two concurrent `mem remember` calls of the same sentence both inserted.** The
  "have I already stored this" read sat outside the transaction that reaffirms, so both callers saw
  nothing to reaffirm -- producing exactly the duplicate the reaffirm path exists to prevent. The
  read now happens inside the immediate transaction that acts on it.
- **`mem facets --backfill` was declared, never read, and absent from the mutual-exclusion guard,**
  so `--backfill --all` silently ran a full re-extract while the ignored flag looked honoured. The
  guard and its error message now name all four modes.
- **`mem import --from-md` had no file size cap** while the JSON path capped at 50 MB. Both now
  share the same constant.
- **`mem recall --hint-format` could not tell "nothing to say" from "held things back".** A
  response carrying two of six matching decisions was byte-identical to one carrying all six, and a
  response for a project with three facts sitting in the review queue was byte-identical -- a bare
  `TGMEM/2` header -- to a response for a project with no memory at all. Both absences are
  unfalsifiable from the wire, so a consumer could not distinguish a complete answer from a truncated
  one, and a queue could fill indefinitely behind a payload that looked like an empty store. The
  single footer line now carries only the clauses that apply: `mem show <id> for detail` when a fact
  line was emitted, `N more in scope, not sent` when the per-kind caps dropped results, and
  `N withheld; mem review to resolve contested/pending` when facts were held back. A response with
  nothing to follow up on has no footer at all, where before it always carried the same fixed
  sentence -- including the review call-to-action, on a store with nothing to review. The withheld
  count is store-scoped rather than query-scoped, because `retrieve()` ranks the whole scoped
  candidate pool rather than filtering it; that is the honest number for the question the clause
  answers ("is something waiting for you"), and the surrounding doc comment says so rather than
  leaving a reader to infer it. Footer text is deliberately outside the protocol's version-bump set:
  bumping would cost every consumer *all* hints to protect a line consumers are told not to parse.

- **`mem edit` truncated the one value it exists to preserve.** The audit `detail` line previewed
  both sides of each change at 120 characters, so editing a 223-character fact left 103 characters
  recorded nowhere in the store -- while AGENTS.md promised "an edited fact's previous text is
  recorded there and nowhere else". The preview is now asymmetric: the prior value is recorded whole,
  the new one is still previewed, because the new value is never lost (it is the fact's current text,
  one column away in the same row). Building on that, `mem edit <id> --undo` reverses the most recent
  edit -- `mem review --undo`'s pattern applied to a command that had none, where walking an edit back
  previously meant hand-editing SQLite. The reversal payload is a new nullable `audit_log.prior_json`
  column scoped to the fields that edit actually touched, so undoing a `--text` edit cannot clobber a
  `--scope` nobody asked to change back, and an edit row written before the column existed refuses
  cleanly instead of restoring nothing and reporting success.

- **`mem edit` treated a fact you typed yourself exactly like one mem inferred.** Promotion into
  ground truth was already gated hard -- `captureSuggested` caps a derived fact's confidence, and only
  `mem review --promote` activates a pending one -- but mutation of an already-active fact was not.
  Editing a `source_type=user` fact now requires `--force`, and the override is recorded in the audit
  log. It is a per-invocation override rather than a stored `read_only` column, which would be a
  second axis of a distinction `source_type` already makes. The tradeoff is stated rather than hidden:
  a derived fact has no equivalent protection through this guard, and there is currently no way to ask
  for one.

- **Plain `mem recall` told every user to run `mem review`, on every recall.** The trailing line was a
  fixed string, so a store with nothing pending, contested, or contradicted still advertised a command
  with nothing to do -- the shape of call-to-action that teaches a reader to ignore the line. It now
  names `mem review` only when a result in that recall is actually withheld.

- **`mem scan-session` recorded a turn number that was wrong and that moved.** `turnIndex` was
  numbered from the start of the scan window rather than the start of the transcript, and the window
  is the last `MAX_SCANNED_TURNS` turns. So a statement at true turn 249 was filed with
  `source_ref` `<transcript>#turn199`. Worse than wrong: *unstable*. The same sentence reported a
  different turn on every scan as the transcript grew past the cap, so a reviewer who checked a
  pending suggestion's provenance twice got two answers and neither located the sentence. That
  pointer is the only thing tying a suggestion back to what was actually said, which is what a
  reviewer needs in order to resolve it. `scanTranscript` now offsets the window's indices back to
  transcript coordinates.

- **`mem scan-session` missed durable statements that opened with a filler word.** Measured against
  seven ordinary phrasings of a preference, the `^`-anchored opener table matched exactly one. The
  anchors are right -- they are what keeps "I never got that to work" and "the linter always crashes
  on this file" out of the review queue -- but they also rejected "Please always run the linter" and
  "So never force-push to master", which say precisely what the anchored form says. Relaxing the
  anchor to a substring search would have recovered those and reinstated every false positive the
  anchor exists to prevent, so instead a *closed* list of discourse openers (`please`, `also`, `so`,
  `ok`, `note that`) may now precede a trigger: the trigger still has to be the very next thing
  said, and only those specific words may come before it. Two phrasings that had no trigger at all
  were added alongside -- `rule:` and `we should`/`let's` followed by `always`/`never`. The skip
  applies to matching only; the stored text stays the whole sentence, filler included, because a
  fact whose text was silently edited is a fact the user never said. Same transcript, same
  candidates, still no model: seven of seven where it had been one of seven.

- **`mem recall` ranked a fact naming an identifier below facts that merely shared its stems.**
  BM25 reduces `src/retrieval.ts` to `src`/`retriev`/`ts`, so against a three-fact store the fact
  that actually named the file came back *last*, behind two that used those three words in a
  sentence. The entity layer already knew the difference -- `mem facets --list-entities` extracts
  `src/retrieval.ts` as a single entity on exactly the right fact, and `mem recall --entity` returned
  it alone -- but nothing consulted that layer unless the caller passed `--entity`, which requires
  already knowing the answer. Recall now extracts entities from the query text with the same
  extractor that wrote them at capture time, and fuses an entity-overlap rank list alongside BM25,
  usefulness, and embeddings.

  It is a vote, not an override: a fact that merely carries the identifier does not displace one that
  carries it *and* matches the rest of the query. The list is empty whenever the query names no
  identifier, so it cannot vote on queries it has no signal for -- the rule the zero-score BM25 guard
  in `retrieval.ts` already encodes, after a rank list with no signal was found outvoting one with
  signal. Cost is one indexed `fact_terms` lookup per identifier in the query and nothing at all for
  a query with none, deliberately not the full-table scan `--entity` pays for, since this runs on
  every recall including the ~150 ms `--hint-format` budget. That agent-facing path is where it
  matters most: an agent gets one shot at the context it is handed and never sees what ranked below
  the cap, so a mis-ranked identifier is not a worse ordering but a fact the agent never learns.

### Security

- **`mem import --from-json` accepted a `scopeRoot` pointing anywhere on disk.** The field was
  copied verbatim after a bare non-empty-string check -- the validation error text claimed to
  expect an absolute path without ever verifying one -- and for a `project`-scoped fact it becomes
  the root that anchor predicates are evaluated against. A crafted import file could therefore turn
  every later `mem recall` into a file-existence and content-substring oracle for a directory
  outside `--root`. `scopeRoot` is now required to be absolute and contained by the import root,
  reusing the same containment check every anchor argument already goes through; a row that fails
  is skipped like any other invalid row rather than aborting the file.
- **`--path` was documented as "resolved against `--root`" and was not.** It used a bare
  `path.resolve`, so `--path "../../other-repo"` bound a fact to a tree outside the root it was
  captured under. All capture paths now enforce containment.
- **`SecretDetectedError` carried the raw credential.** The message was redacted, but the thrown
  object retained the full literal, so any caller logging or serializing it echoed the secret back.
  The error now carries only the pattern name, field, redacted preview, and length.
- **`mem edit` copied the prior field value into the audit log without re-screening it,** making a
  second at-rest copy of anything that got past capture screening. Prior values are now screened
  and redacted on the way in. Because the audit row is also what `--undo` restores from, undoing an
  edit whose prior value was redacted now refuses and says so, rather than restoring the redaction
  marker in as the fact's text and reporting success.
- **AWS STS session key ids (`ASIA...`) were stored verbatim** -- only `AKIA` was matched, and at 20
  characters they sit permanently below the generic entropy floor, so no fallback layer caught them.
- **The OpenAI key pattern could not match the current `sk-proj-` format,** stopping four characters
  in because `-` was absent from its character class.
- **`password-assignment` matched inside longer words,** flagging `notpassword=` and `mypwd=` as
  credentials. A screener that refuses ordinary text trains users into blanket allowlists, which is
  its own security failure.

## [0.4.0] - 2026-09-03

### Added

- **Recall's lexical ranking (`computeBm25Scores` / `tokenize`, `src/retrieval.ts`) did not stem terms, so a plural, gerund, or otherwise inflected query term shared no token with a differently-inflected document term** -- `tokenize` was a bare lowercase split on non-alphanumerics, so "commits" and "commit", or "test" and "testing", were entirely different terms to BM25 even though a human reader would call them the same word. This mattered more once `--hint-format` started honoring a real query (the entry above): a caller typing the natural form of a word it wants ("running the tests") could silently miss a fact phrased in a different inflection ("test runner") for no reason a caller could predict or work around, other than memorizing the store's exact wording.

  `tokenize` now runs every purely-alphabetic token through an inline Porter stemmer (M.F. Porter, "An algorithm for suffix stripping", 1980) before returning it, applied identically at index time (`computeBm25Scores` building each document's term frequencies) and query time (the same function scoring the query against them) -- there is no persisted index to go stale, since BM25 recomputes term statistics fresh over the candidate pool on every `retrieve()` call, so "stemmed index, unstemmed query" (or the reverse) cannot happen by construction. A token containing a digit (e.g. "es6") is left untouched, since the algorithm's vowel/consonant rules are meaningless applied to digits and mangling it would only lose information. Written inline rather than taken as a dependency: this project deliberately removed `zod` and `sqlite-vec` for being unreachable weight, and the algorithm is small and fully specified by Porter's paper. Verified against `porter-stemmer` (jedp/porter-stemmer, MIT), a long-established independent implementation, across the paper's own worked examples plus this project's own vocabulary (commits/commit, testing/test, running/run) -- every pair matched.

- **`mem recall --hook-stdin`: the recall is driven by what the user just asked, read from the hook's own stdin envelope** -- Claude Code hands every hook a JSON object on stdin (`session_id` on every event; the submitted text in `prompt` on `UserPromptSubmit`), not env vars, and the previous `SessionStart`-only wiring had no way to see a prompt at all. `--hook-stdin` (`--hint-format` only) reads and parses that envelope inside `mem` itself -- the installed hook stays a one-liner with no `jq` or other dependency on the user's PATH -- takes the envelope's `session_id` as the session id and probes `prompt`, then `user_prompt`, then `message` for the first non-empty string to use as the recall query (`src/hook-envelope.ts`). It fails open on every axis: a TTY, an unreadable or slow-to-close pipe, non-JSON, a non-object, or fields of the wrong type all degrade to "no query / no session" and the recall proceeds unranked with exit 0, because a hook that exits non-zero or prints a parse error into an agent's context is worse than one that returns unranked facts. An explicit `--session-id <id>` overrides the envelope's; the envelope's prompt outranks a positional query.

- **`recall_log` table and `--delta`: repeated recalls in one session no longer re-send facts the agent already has** -- every `--hint-format` recall that knows its session id (from `--hook-stdin` or `--session-id`) now records the ids it actually emitted in a new `recall_log(fact_id, session_id, surfaced_at)` table (`src/storage.ts`; `CREATE TABLE IF NOT EXISTS`, so a store created by 0.3.2 or earlier is migrated on first open with nothing else touched). The write is best-effort: a failure to log is reported on stderr and never fails the recall. Nothing is logged under `--stable`, which exists to make output deterministic for tests. `mem epoch --gc` prunes rows older than 30 days alongside its existing `audit_log` rotation, reported as a new `pruned_recall_log_rows=` field on its summary line.

  `--delta` (`--hint-format` only) then emits only facts not already logged for this session id -- plus any logged fact that matches the current query (non-zero retrieval score), because a session's host compacts context over time and a fact surfaced as filler on an early prompt must still arrive when it becomes the exact answer later; zero-vs-nonzero is used rather than a threshold because BM25 scores are unbounded and corpus-dependent, and the kind boost multiplies so it cannot lift a zero -- and the header becomes `TGMEM/2  delta=1`. Delta is opt-in per call, and that is the load-bearing constraint: TGMEM/2 is a closed grammar whose consumers drop off-grammar lines, and budget exhaustion already returns *empty, not partial*, precisely because a partial block is byte-indistinguishable from a complete one -- so a consumer that never asked for a delta never receives one, and the one that did can see from the header that it got one. `--delta` without a session id (no `--hook-stdin`, no `--session-id`) is a usage error, not a silent full response; under `--hook-stdin` an envelope that arrives without a `session_id` degrades to the full set with a stderr note, since a hook must not exit non-zero over that. The filter runs before the per-kind caps, so a session drains the next-best unseen facts across prompts rather than getting an empty block as soon as the top-ranked ones have all been sent once. `HintFormatResult` gains a `delta` boolean; the grammar comment in `src/integration-seam.ts` documents the optional header flag.

- **`mem init claude-code` now installs a `UserPromptSubmit` hook, and both hooks read the stdin envelope** -- the installer writes `mem recall --hint-format --hook-stdin --delta --root "$CLAUDE_PROJECT_DIR"` under `hooks.UserPromptSubmit`, behind the same `command -v mem ... || true` guard as the existing `SessionStart` hook, so it still exits 0 with no stderr on a machine without `mem`. The `SessionStart` command gains `--hook-stdin` too: it carries no prompt, so that recall stays query-less and recency-ordered exactly as before, but its `session_id` is now the same one the later prompt-time deltas subtract from -- without it the first prompt would have re-sent everything the session opener already surfaced. Both hooks are stamped and reference-counted like before (`src/wiring.ts`), so re-running `init` upgrades an existing stamped `SessionStart` command in place, a pre-existing hand-written hook with the same command still aborts with a conflict error, and `mem uninstall claude-code` removes exactly the two stamped entries and the containers it created, restoring a pre-existing `settings.json` byte-for-byte. `docs/integrations/claude-code.md` shows the new two-event block and the structural doc-mirror test now checks both events.

- **`tokenize` (`src/retrieval.ts`) now drops standard English function words before stemming, at both index and query time** -- with `--delta` re-sending any already-surfaced fact that scores non-zero for the current prompt, a prompt like "what is the plan for today" re-sent most of a store on `the`/`is`/`for`/`a` alone (measured on a 6-fact store: 4 of 7 realistic unrelated prompts re-sent 2/6 facts; a more function-word-heavy store leaked 5/6), which was the difference between delta working and not. The list (`STOPWORDS`, exported) is a small conventional set of articles, prepositions, auxiliaries, pronouns, conjunctions, and interrogatives; no domain terms, and deliberately not a long published list. Negations (`no`, `not`, `nor`, `never`, `none`, `neither`, `nothing`, `without`, `cannot`, `dont`, `cant`, `wont`) are kept as content words on purpose, because this store holds negative preferences and corrections, and `n't` contractions are expanded to `... not` before the apostrophe split so "don't"/"can't"/"won't" keep their negation. A prompt made entirely of stopwords leaves no query terms and falls through to the existing no-query behaviour (recency order, fully suppressible under `--delta`); a fact whose text is mostly stopwords is still indexed by its content words. Nothing is persisted from `tokenize` (scores are computed per call), so existing stores are unaffected. Plain `mem recall` ranking changes too: on the `npm run eval` fixture set (BM25 in isolation, not end-to-end) `query-stem` moved from p@8 74.7% / nDCG@8 95.6% to 77.3% / 98.7%, deterministic across runs. `mem recall --hint-format` additionally honours a `TOKEN_GOAT_MEM_RETRIEVAL_BUDGET_MS` test/advanced override for the 150 ms soft budget, so subprocess-level tests are not hostage to runner load.

### Fixed

- **`mem recall --hint-format` silently discarded a positional query, returning identical output for any two searches** -- `recall` is declared `.command("recall [query]")` (`src/cli.ts`), so the query is a positional, not a `--flag`. `buildHintFormat`/`buildHintFormatUnsafe` (`src/integration-seam.ts`) hardcoded `query: ""` in their call to `retrieve()`, so `mem recall "some query" --hint-format --root .` and `mem recall "zzzz nonexistent xyzzy" --hint-format --root .` produced byte-identical output on the same store, with nothing indicating the query had no effect. The plain (non-hint-format) recall path already treats this exact silence as a defect it refuses to ship -- it prints `note: query matched no fact text -- showing most recent instead` precisely so "the reader is shown unrelated facts with no cue that their query contributed nothing to the ordering" -- but that guard sat after the point where `--hint-format` already returned, so the same silence shipped on the agent-facing path, where it is worse: the consumer surfaces `display` strings verbatim into an LLM's context with no way to notice they are unrelated to what was asked.

  The positional now flows all the way through: `recall`'s action passes the query into the new `HintFormatOptions.query`, `buildHintFormatUnsafe` forwards it to `retrieve()` in place of the hardcoded `""`, and `retrieve()`'s existing BM25 ranking (previously dormant on this path, since a query-less call scores every candidate 0 and falls through to recency) now actually reorders the emitted TGMEM lines by relevance. A query is a ranking input, never a filter -- matching nothing reorders, it does not narrow, consistent with plain `recall`'s documented contract. An absent or empty query is unchanged byte-for-byte: `SessionStart`'s query-less call still gets the original recency-only behaviour, since BM25 ties every candidate at 0 with no query terms. The `incompatibleFlags` guard this file's previous entry added for the positional (`recall "<query>" --hint-format` exiting 1) is removed now that the query has a real effect to honor instead of an effect to error on.

- **Every installed memory-capture instruction taught agents to write facts that can never become ground truth** -- the "## Memory" prose `mem init` writes into `CLAUDE.md` (`CLAUDE_CODE_CLAUDE_MD_BODY`) and into the shared `AGENTS.md` block for Codex/Copilot CLI/Copilot VS Code (`AGENTS_MD_SHARED_BODY`, both in `src/wiring.ts`) told an agent to run `mem remember` with `--kind`/`--subject`/`--value`, but never mentioned `--anchor` at all. Three-valued freshness (`affirmed`/`unverified`/`contradicted`) is this project's most distinctive design idea, and an anchor is the only way a fact ever earns `affirmed` ground truth instead of surfacing caveated forever -- yet an agent following the installed instructions literally, which is the whole point of installing them, had no way to know the capability existed. Verified against a real store on this machine: 3 facts, 0 anchored, every recalled line reading `(unverified, YYYY-MM)`.

  Both constants now add a short `--anchor` line naming the real predicate set (`file-exists`, `file-absent`, `file-newer-than`, `glob-exists`, `git-tracked`, `newest-of`), one concrete example, and the constraint that the anchor path must stay inside `--root` (no `..`, no absolute path, which v0.3.2 already rejects at capture with exit 1). `docs/integrations/{claude-code,codex,copilot-cli,copilot-vscode}.md` and this repository's own `CLAUDE.md` are updated to match byte-for-byte, verified by the existing structural doc-consistency test that compares each doc's fenced block against what `install()` actually writes to disk.

- **A fully-consumed retrieval budget was reported as headroom, making the seam's one deterministic degradation handle depend on the clock** -- `buildHintFormat` (`src/integration-seam.ts`) computed `truncated = elapsed > budgetMs`, so a budget of N milliseconds counted as exceeded only *after* N had passed, never on reaching it. At the real 150ms budget that distinction is invisible, but `retrievalBudgetMs: 0` is the handle callers and tests use to force the budget-exhausted contract on purpose, and under a strict `>` a zero budget reported a healthy response whenever the work finished inside a single millisecond. A ten-fact, anchor-free retrieval on a fast runner does exactly that: `elapsed` reads `0`, `0 > 0` is false, and the caller that allotted no time at all was handed a full hint set as though the budget had been honored.

  This surfaced as an intermittent Linux-only CI failure of `tests/unit/integration-seam.test.ts`'s own budget test -- the one whose comment says forcing the budget to 0 exercises the degradation path "so the degradation contract is pinned rather than inferred from a flake". It failed on `ubuntu-latest` for commit `9fd6f2e` and passed on the next commit with the test code byte-identical, which is what identified it as a boundary condition rather than a regression: the assertion was a coin flip decided by how fast the runner completed the retrieval.

  `truncated` is now `elapsed >= budgetMs`: the budget is the time available, so having consumed all of it is already an overrun, and a zero budget is unconditionally exhausted regardless of platform or load. Nothing in production passes `0` (`options.retrievalBudgetMs ?? RETRIEVAL_BUDGET_MS` only substitutes for nullish, and the suite's non-truncating constant is an hour), so the change is confined to the boundary itself. The new regression test freezes `Date.now` so `elapsed` is pinned to exactly `0` on every platform, making this the boundary case rather than a race that happens to land on it -- it fails against the old `>` on Windows, where the original flake never reproduced.

## [0.3.2] - 2026-09-02

### Changed

- A row that previously imported with an unbound `scopeRoot` and silently could never be recalled now reports `skipped_error` at import time instead. It was unrecallable either way; this surfaces that at the point of import rather than after the fact.
- A `mem remember`/`suggest`/`edit`/`import --from-md` invocation with `--scope path` and no `--path` (or `--path` with no `--scope path`) now exits 1 where it previously succeeded and silently bound to the wrong root.
- `mem remember`/`edit`/`import --from-md` now reject a path-taking anchor argument that traverses above the root (`..`) or names an absolute path (e.g. `file-exists /etc/passwd`) at capture time, where it previously succeeded and stored an anchor that could only ever evaluate `unverified`. Already-stored anchors of this shape are unaffected; JSON import's validation path is unchanged.

### Fixed

- **Contradiction detection split one Windows project into two buckets, on the same machine, in the same session** -- `bucketKey` (`src/contradiction.ts`) keyed a fact's contradiction bucket on `subject` + `scope` + the raw `scopeRoot` string, and `scopeRoot` is `path.resolve(root)` at capture time, which preserves whatever drive-letter/segment case the invoking shell happened to report. On Windows, `cd /c/Projects/foo` and `cd /c/projects/foo` are the same directory but resolve to differently-cased strings, so two `mem remember` calls for the same project from two differently-cased shells produced two distinct bucket keys instead of one. Reproduced against the built bundle: recording `package-manager=pnpm` from `C:\Projects\token-goat-mem` and `package-manager=npm` from `C:\projects\token-goat-mem` left both facts `active` in `mem list` -- two directly contradictory facts about the same subject in the same project, neither superseded, both surfacing as ground truth simultaneously. That is the exact failure the contradiction layer exists to prevent, and every existing contradiction test used a consistently-cased root, so nothing exercised the mismatch.

  `bucketKey` now case-folds its root component through the same win32-only `normalizePath` that `retrieval.ts` already applies when comparing paths for scope binding (moved to `src/pathUtils.ts` so both modules import one definition instead of drifting comment-for-comment; `retrieval.ts` already imports `contradiction.ts`, so re-exporting the function from `retrieval.ts` itself would have created a cycle). The fold stays win32-only, matching `anchors.ts`'s `FS_CASE_INSENSITIVE`: macOS is case-insensitive by default but supports case-sensitive APFS volumes, so folding unconditionally would trade a missed match for a false one there.

- **A committed `.claude/settings.json` broke every session for a collaborator without mem on PATH** -- `mem init claude-code --root .` writes a `SessionStart` hook running `mem recall --hint-format --root "$CLAUDE_PROJECT_DIR"` into `.claude/settings.json`, and that file is not gitignored, so it is ordinarily committed and shared. A collaborator who clones the repo without `mem` installed hit `bash: line 1: mem: command not found` (exit 127) at the start of every Claude Code session -- the fail-open contract this seam otherwise guarantees (README: a missing or broken `mem` never blocks a session) had no effect here, because the failure happened one level up, in the hook invocation itself, before `mem` ever got a chance to fail open.

  The installed command is now `command -v mem >/dev/null 2>&1 && mem recall --hint-format --root "$CLAUDE_PROJECT_DIR" || true`: the `command -v` gate skips the call entirely when `mem` is missing, and the trailing `|| true` forces exit 0 either way, since a bare `&&` guard alone would still exit 1 (and could still be surfaced as a failed hook) when `mem` is absent. `docs/integrations/claude-code.md`'s hook example and the settings.json this installer writes are covered by a structural test that compares them directly, so the two cannot drift. Deliberately out of scope: switching the install target to `settings.local.json` would sidestep the sharing problem at the source, but that is a larger design decision left for a separate pass.

- **`mem import --from-json` silently accepted a scoped fact with no binding** -- `validateJsonFact` checked `scope` but never cross-checked `scopeRoot`, so a hand-edited export, an export from a version predating `scope_root`, or a trimmed migration file could import a `project`/`path`-scoped fact with a missing or empty-string `scopeRoot`, reported as `imported`. Downstream the two consumers disagreed about an empty string: `retrieval.ts`'s `isBoundToRoot` excluded it (so plain `mem recall` never returned it -- an invisible fact), while `integration-seam.ts`'s `isInScope` only excluded `null`, so `scopeRoot: ""` fell through to `resolvePath("")`, resolving to `process.cwd()` -- putting the fact in scope for `--hint-format` from **any** project whenever `--root` equaled the cwd, which is the normal case. A project fact could leak into every project's hint block.

  `validateJsonFact` now rejects a non-global fact with no non-empty-string `scopeRoot`, naming the index and the problem. A `global` fact's stray `scopeRoot` is normalized to `null` rather than rejected, since global ignores it everywhere it is read. `isInScope` now excludes an empty/whitespace-only `scopeRoot` the same way `isBoundToRoot` already did, closing the leak for facts already in a store today. Absolute paths are still not required: README already documents verbatim cross-machine `scopeRoot` behavior for `--from-json`, and requiring `isAbsolute` would break that contract.

- **`--scope path` was documented but unreachable** -- `capture.ts`'s `applyOptionalFields` set `scopeRoot = resolve(root)` for every non-global scope, so `mem remember "auth.ts owns migrations" --scope path --root .` -- the only invocation the README suggested -- bound the fact to the project directory, not the file. A `path` fact behaved exactly like a `project` fact: `mem recall --hint-format --root . --context-files src/other.ts` returned it for every file in the project, not just the one it was supposedly bound to. `remember`, `suggest`, `edit`, and `import --from-md` now accept `--path <file>`, resolved against `--root` and stored as `scopeRoot` when `--scope path` is given. `--scope path` without `--path`, or `--path` without `--scope path`, now exits 1 with a message naming the missing flag instead of silently binding to the wrong thing.

- **`mem list` could not tell projects apart** -- its summary line showed `[kind/status]` with no project/path binding, so in project B, `mem list --scope project` showed project A's decisions indistinguishably, and a user could run `mem forget`/`mem pin` against the wrong project's fact by id. The summary line (also used by `mem review`'s bucketed listings) now appends the binding for non-global facts (`[kind/status @scopeRoot]`); global facts and `--json` output are unchanged.

- **`file-absent` affirmed through a symlink, certifying a present file as removed** -- `existsFile` (`src/anchors.ts`) resolved a symlink refusal (`containsSymlink`, at the target or at any intermediate directory) to a plain `false`, and `file-absent` mapped that `false` straight to `affirmed`. Reproduced against the built bundle with a pnpm-style junction, `node_modules/foo -> node_modules/.pnpm/foo`, both inside the anchor root, with `node_modules/.pnpm/foo/package.json` present on disk: `mem remember "dependency foo was removed" --anchor "file-absent node_modules/foo"` showed `freshness=affirmed` on `mem show`, asserting as verified ground truth that the dependency was gone while it demonstrably was not. `file-absent node_modules/foo/package.json` affirmed the same way. Any project with a symlinked `node_modules`, `src`, or `packages` directory got this fabrication for every `file-absent` anchored beneath it -- and "we removed dependency X" anchored `file-absent node_modules/X` is precisely the anchor an agent writes. `file-exists` had the opposite-but-equally-wrong instinct: it mapped the same refusal to `contradicted`, asserting the file definitely does not exist, when the honest answer is that mem cannot see through the symlink either way.

  `evaluateTokens` now checks `containsSymlink` for both `file-exists` and `file-absent` *before* calling `existsFile`, and returns `unverified` for either predicate on a detected symlink escape, rather than letting a false `false` flow into `existsFile`'s own boolean. `existsFile` no longer does its own symlink check at all -- by the time it runs, the caller has already ruled that case out. This is a straightforward P3 read: a symlink means mem cannot safely resolve the path, so it can assert neither presence nor absence, and `contradicted`/`affirmed` were each a lie for one half of the `file-exists`/`file-absent` pair. Two existing tests encoded the bug as intended (asserting `contradicted`/`affirmed` for the outside-root symlink case) and are flipped to `unverified`; a new inside-root case covers the exact pnpm junction shape above.

- **`glob-exists` contradicted patterns that named files which plainly existed** -- three separate bugs stacked in the same function. First, `evaluateGlobExists` split a pattern only on `/`, so a leading `./` (`./src/*.ts`) left a stray `.` segment that never matches a real directory entry, and on Windows a pattern typed with backslashes (`src\*.ts`) was one opaque segment instead of two. Second, and worse, the walk refused to descend into a directory literally named `.git` or `node_modules` *even when the pattern named it directly* -- `glob-exists node_modules/pkg/index.js` and `glob-exists node_modules/**` both contradicted a file that existed, because the hardcoded skip did not distinguish "the wildcard happened to match this name" from "the pattern explicitly asked for this directory". Reproduced against the built bundle with `src/a.ts` and `node_modules/pkg/index.js` both present: `glob node_modules/pkg/index.js`, `glob node_modules/**`, and `glob ./src/*.ts` all recorded `contradicted` and were excluded from ground truth and flagged under `mem review` for the user to forget, while only the exact-syntax `glob src/*.ts` came back correct.

  Pattern splitting now also splits on `\` when `FS_CASE_INSENSITIVE` (win32) is set, and drops empty `.` segments rather than choking on them. The `.git`/`node_modules` skip now applies only when the segment that matched the entry was itself a wildcard (`*`, `?`, or the recursive segment): a literal segment naming `.git` or `node_modules` is treated as an explicit request to descend and is honored, while `*/pkg/target.txt` still refuses to walk into `node_modules` reached only by the wildcard `*`. The existing budget (`MAX_GLOB_ENTRIES_SCANNED`, yielding `unverified` on overrun) still bounds the cost of descending into a large tree the pattern explicitly names.

  Third, capture-time syntax validation (`validateAnchorSyntax`, `src/capture.ts`) checked only argument count and shell-metacharacter safety, so `--anchor "glob-exists ../x"` or `file-exists /etc/passwd` was accepted at `mem remember`/`mem edit` time and then read `unverified` forever -- a fact whose anchor could never possibly affirm, rotting silently instead of failing loudly. `anchorPathWithinRoot` (`src/anchors.ts`) was already exported for exactly this containment check but nothing called it. `validateAnchorSyntax` now runs it against every path-taking argument of every predicate (both operands of `file-newer-than`, every candidate of `newest-of`, the sole path argument of the rest) and raises `InvalidAnchorError` for a `..`-traversing or absolute argument, naming the offending argument. This is a released CLI behavior change: an anchor string that used to be silently accepted and permanently `unverified` is now rejected at capture time with exit 1. Facts that already stored such an anchor before this change are unaffected -- this only gates new `remember`/`edit`/`import --from-md` calls (JSON import's own validation path is unchanged).

- **`file-newer-than <a> <b>` affirmed forever once `b` was deleted** -- `evaluateFileNewerThan` (`src/anchors.ts`) returned `affirmed` whenever `b`'s mtime was `null`, on the reasoning that a missing comparison target trivially loses to an existing one. In practice this means a fact anchored `file-newer-than generated.ts schema.prisma` stays certified as ground truth forever after `schema.prisma` is deleted or moved -- exactly the moment the fact ("generated.ts is current with schema.prisma") stops being true, since there is no longer anything for `generated.ts` to be newer *than*. You cannot compare two files when one of them does not exist; affirming a one-sided comparison is exactly the fabrication P3 forbids. `evaluateFileNewerThan` now returns `unverified` when `b` is missing, regardless of whether `a` exists.

- **`git-tracked` returned a false `contradicted` under split index and sparse index** -- `readGitIndexPathsUncached` (`src/anchors.ts`) parsed `.git/index`'s header and entry table and stopped, never inspecting the trailing extension section, and `evaluateGitTracked` treated any path missing from the parsed entry table as `contradicted`. Git's index-extension format reserves a lowercase first signature letter to mean *mandatory*: a reader that does not understand the extension is supposed to refuse the index rather than proceed as if it were not there. `link` (split index -- the main index's entry table holds only paths that differ from a `sharedindex.*` file) and `sdir` (sparse index -- an entire directory outside the sparse-checkout cone collapses into one entry) are both lowercase, and this parser silently ignored that signal. Reproduced against the built bundle with a real repository under git 2.53 and `core.splitIndex`/`git update-index --split-index`: `git ls-files` listed both tracked files, while `git-tracked` returned `contradicted` for both, because neither survived in the main index's own entry table after the split.

  `readGitIndexPathsUncached` now walks the extension section after the entry loop, trying a 20-byte (SHA-1) then a 32-byte (SHA-256) trailer and accepting whichever walk lands exactly on the trailer boundary; it returns `{ paths, complete }`, where `complete` is `false` if any extension signature encountered began with a lowercase letter. `evaluateGitTracked` now returns `affirmed` on a hit as before (a listed path is genuinely tracked even in a delta index), but a miss is `contradicted` only when `complete` is `true` -- otherwise `unverified`, since "not listed in this partial entry table" is not evidence of "not tracked". An extension whose declared size cannot be reconciled with either trailer length aborts the whole parse (returns `null`, surfacing as `unverified`), consistent with every other anomaly this parser already refuses to guess through.

- **`mem uninstall` left an empty file behind and took a `.bak` snapshot of nothing but its own content** -- `writeManagedFile` always ran `backupIfNeeded` on the first write to any existing file, uninstall included, so removing the last tool from a file mem itself had created (nothing pre-existing to protect) still produced a `<file>.token-goat-mem.bak` snapshot of mem's own scaffold. Worse, when the computed next content collapsed to nothing -- an empty string, or `{}`/`[]` for a JSON-managed file -- uninstall wrote that empty husk back to disk instead of removing the file, so `mem uninstall claude-code` on a project where `mem init claude-code` was the only thing that had ever touched `.claude/settings.json` left a zero-byte-of-meaning `{}` sitting in the tree, reported as a normal `update`.

  `backupIfNeeded` moved out of `writeManagedFile`'s always-run path and is now opt-in per call (`{ backup: true }` on the install path only; uninstall passes `{ backup: false, deleteIfEmpty: true }`). A new `isEmptyManagedContent` predicate -- deliberately stricter than the existing whitespace-tolerant `isBlank`, requiring an exact `""` or an empty `{}`/`[]` -- decides when uninstall should unlink the file outright rather than write an empty husk; a new `"delete"` `WiringFileAction` reports that outcome distinctly from `"update"`/`"remove"`/`"noop"`. The stricter check matters: a pre-existing file containing only whitespace must survive uninstall byte-for-byte rather than being swept up as "empty" and deleted, and a regression test pins exactly that. `uninstallTasksJson` also now prunes the `version: "2.0.0"` key `mem init` itself scaffolds in a from-scratch `tasks.json` once it is the sole remaining key, so that file can actually reach the empty state the delete path checks for instead of getting stuck one key short forever. CLAUDE.md's description of the `.bak` behavior is corrected to match, and `mem init --help` now says to gitignore `*.token-goat-mem.bak`.

- **A multi-file `mem init`/`mem uninstall` could write some files, hit a conflict on a later one, and say nothing about the files it already changed** -- `runInstall` and `runUninstall` computed and wrote each managed file in sequence, so a `WiringConflictError` thrown while processing (for example) `keybindings.json` left `tasks.json` -- processed just before it in the same call -- already written to disk, with the command exiting non-zero and no indication anything had changed. A user seeing only the error had no way to know part of the operation had already happened without diffing the tree themselves.

  `runInstall` and `runUninstall` now compute every managed file's next content up front, against a consistent read of current disk state, before performing any actual write -- mirroring the dry-run shape `runDescribe` already used for exactly this reason. A conflict anywhere in that computation now aborts before a single byte is written, for both install and uninstall. `mem init --help` documents the guarantee. `mem uninstall --all` continues past a single tool's failure instead of aborting the whole batch, reporting `<tool>: failed` inline for the one that failed while still uninstalling and reporting the rest, and exits 1 if any tool failed -- so a broken `tasks.json` no longer hides the fact that `codex` and `copilot-cli` uninstalled cleanly.

- **`mem recall` gave no signal when its anchor time budget ran out** -- `retrieve()` gives every fact's anchor a shared `anchorTimeBudgetMs` deadline (default 100ms) and forces any anchor still unevaluated when that deadline passes to `unverified`, the same output a fact with a no-op anchor or a genuinely inconclusive predicate produces. A large store, a slow filesystem, or a query anchored heavily in `glob-exists`/`git-tracked` could silently degrade every remaining fact's freshness to `unverified` with nothing in the output to distinguish "mem checked and truly cannot tell" from "mem ran out of time and did not check." An `affirmed` fact silently downgrading to a hint, or a `contradicted` one silently stopping being withheld, looked identical to normal operation.

  `evaluateAnchor` now accepts an optional out-parameter set when its returned `unverified` is a time-budget bailout rather than a genuine predicate outcome (a budget-limited verdict is never memoized, so a later cache hit can never masquerade as a budget hit). `retrieve()` counts these per call and returns the total as `anchorBudgetHits` on its outcome; `mem recall` prints `note: anchor budget exhausted; N freshness verdict(s) reported as unverified` when that count is nonzero, and stays silent otherwise -- the ordinary small-store case that finishes well inside the deadline is unaffected.

## [0.3.1] - 2026-08-30

### Fixed

- **The agent-facing seam withheld facts while its output claimed to be complete** -- when `buildHintFormat` exceeded its 150 ms soft budget it dropped its emission caps from 8/4 to 2/1 and returned the smaller set. Measured against a real store: 500 facts returned 12 lines, 2,000 returned 12, 10,000 returned 8, and 40,000 returned 2. The payload at 40,000 was byte-shape-identical to a healthy one -- same `TGMEM/2` header, same line grammar, same footer -- so a consumer had no way to tell 2 facts from all of them. `HintFormatResult.truncated` was computed and returned, but `src/cli.ts` never read it, and the only other signal was a `logWarning` on stderr, which the documented consumer contract does not read: README describes exactly two consumer failure modes, a missing binary and a caller timeout, and this is neither. Truncation fires when mem overruns its *own* budget and still answers inside the caller's window, so the caller's fail-open path never engages. For a seam whose stated guarantee is self-caveating output, that is the one failure it is not allowed to have.

  There is no way to say "this is partial" in TGMEM/2. The grammar is closed: a conforming consumer drops an off-grammar line rather than guessing at it, `footer-text` is pinned to one exact string, and any grammar change bumps the version -- at which point consumers that have not upgraded fail open to no hints at all. So annotating a reduced response is not available, and a reduced response cannot be distinguished from a complete one. The budget-exhausted path now returns an empty hint set instead, which is already this module's shape for "I could not deliver" (`buildHintFormat`'s internal-failure catch returns the same thing) and which the consumer's fail-open path already handles. `TRUNCATED_AGGRESSIVE_CAP` and `TRUNCATED_PRECISION_CAP` are gone; no wire change and no version bump were needed.

  Verified end to end against the built bundle at 40,001 facts over six runs: output is now strictly binary -- 10 lines (header, 8 fact-lines, footer) or 1 line (bare `TGMEM/2`), never a subset. Both regression tests were confirmed failing before the fix, emitting 4 and 2 lines respectively. The in-process test asserts `lines` is exactly empty rather than merely shorter than a healthy response, because a `shorter-than` assertion would pass again the moment a reduced cap was reintroduced, which is the defect; the wire-level test asserts no fact-lines and no footer reach stdout, since TGMEM/2 emits a footer only alongside at least one fact-line and a lone footer would itself be off-grammar.

- **The seam starved one whole fact kind at trivially small store sizes** -- `buildHintFormat` splits results into an aggressive set (preferences and corrections, cap 8) and a precision set (everything else, cap 4), but it called `retrieve()` without a limit, so it received `DEFAULT_RECALL_LIMIT` (20) results and split *those*. That limit is a post-ranking slice applied before the kind-split, so whenever the top 20 shared one kind the other cap was starved to zero. It could never have bounded the output anyway -- the caps total 12, already under 20 -- so its only effect was to distort composition.

  Score ties break on `captured_at` descending, which makes the triggering shape an ordinary one rather than an extreme one: older decisions, newer preferences accumulating on top. Reproduced against the built bundle on a **33-fact** store (8 decisions recorded first, then 25 preferences): the pre-fix binary emitted 8 preference lines and zero decision lines, the post-fix binary emits 8 and 4, from the same database and the same command. Every decision the user had recorded was invisible to their agent, in a payload carrying the normal header, grammar and footer -- indistinguishable from "this project has no decisions."

  This is the third path in the class the entry above describes, and the one that reaches a real user first: it needs no timing pressure and no unusual scale, only more recent facts of one kind than the recall limit. `HINT_FORMAT_RECALL_LIMIT` now makes the seam's own caps the sole bound on what reaches the wire. Found by the new scale-invariant test rather than by hand -- the assertion that 500 seeded facts emit exactly 8 + 4 failed at 8 + 0.

- **Nothing exercised the seam at a store size where its caps bind** -- every existing test seeded a handful of facts, so the emission caps, the kind-split and the budget path were only ever tested where they could not interact. `tests/unit/integration-seam.test.ts` now seeds 500 facts and asserts the invariant directly: the fact-line count is the full cap set or zero, never a third size, with the wire-shape assertion that a complete set carries the footer and an empty one carries nothing. The third of those tests deliberately runs against the *default* budget so it exercises whichever path the runner takes, which is what makes it an invariant guard rather than a latency assertion -- recall is linear in store size, and a wall-clock assertion on a shared runner is the flake this file already carries a wrapper to prevent.

- **The budget-pinning convention was a convention, and one file had already missed it** -- `tests/unit/integration-seam.test.ts` gained a wrapper defaulting the retrieval soft budget in 0.3.0; `tests/integration-seam.test.ts` was never given one. That stayed survivable only while budget exhaustion *shrank* the result, since a content assertion could still pass against the smaller set. Once exhaustion emptied the result instead, the same latent flake turned two Windows CI jobs red. `tests/guards/seam-budget.test.ts` now fails if any test file imports `buildHintFormat` without defining a pin, and carries a second assertion that at least one file is being watched, so a rename cannot quietly reduce it to a test that asserts an empty list is empty.

- **26 tests asserted an error class where the class could not identify the failure** -- `expect(...).toThrow(SomeError)` passes for any instance of that class from any code path, so wherever one class covers several distinct failures the assertion silently weakens into "something went wrong." `WiringConflictError` carries 14 distinct messages and `CaptureValidationError` 19; a test named for one guard was free to pass on any of the others. This was not hypothetical: 0.3.0's own oversized-import test, named "throws JsonImportError before attempting to parse," was passing *on the parse* -- 50MB of filler is not valid JSON either, and raising the size limit tenfold left the test green, meaning the guard it existed for had never been covered.

  Every one of the 26 now pins the message alongside the class. Auditing them found no further live defects -- each was throwing what its name claimed -- but four sites in `tests/capture.test.ts` and `tests/unit/capture.test.ts` were missed by the manual sweep and caught only by the new guard, which is the argument for having one. `tests/guards/error-assertions.test.ts` fails when a bare class assertion names a class `src/` can raise with more than one message. Its ambiguity model counts construction sites rather than `throw` sites, because `readFileWithErrorMapping` (`src/fileUtils.ts`) constructs *the caller's* class across four message branches -- which is how `JsonImportError` reaches nine possible messages from five direct throws, and why `MarkdownImportError`, never thrown directly at all, would otherwise have counted as unambiguous. Classes defined inside a test file are exempt: `tests/unit/fileUtils.test.ts` passes `TestError` in to prove the mapper returns the class it was given, so there the class *is* the assertion.

  Verified in both directions. Stripping one message assertion makes the guard fail naming the file, class and message count -- while the 85-test `wiring` suite it came from stays entirely green, which is precisely the regression the guard exists to catch and the suite cannot see.

- **`mem recall <query>` returned the whole store for a query that matched nothing** -- byte-identical to `mem recall` with no query at all. A query is a *ranking* input, not a filter: BM25 orders the candidate set and never removes from it, so the `results.length === 0` branch that prints `no matching facts` could only ever fire when a `--kind`/`--scope` filter excluded everything, never when the query itself matched nothing. On a three-fact store, `mem recall xyzzyplughquux` returned all three facts, ordered by recency, presented exactly as a hit. The `no matching facts` outcome `src/cli.ts` documents was unreachable by the query path.

  Recall now says so and still shows the facts: the fix adds the missing signal rather than emptying the result. The condition is that every result scored 0, which is the documented meaning of an empty query ("all candidates tie at score 0", `src/retrieval.ts`) and also covers a term so common it appears in every fact -- zero discriminating power, so "did not narrow these results" is true there too, which is why the wording claims that rather than claiming the term is absent. The note is human-path only: `--hint-format` returns before it, so the closed TGMEM/2 grammar is untouched, and a regression test asserts no such line reaches the wire.

- **`mem list --kind decision` reported "no facts stored" on a store that was not empty** -- the message is a claim about the whole store, and a filter excluding everything is a different fact about the world. A user filtering a populated store was told it held nothing. It now distinguishes the two, and still says "no facts stored" when the store really is empty.

- **`exitOverride()` covered the root command only, so all 15 subcommands exited mid-flush** -- `run()` sets it so Commander cannot "call `process.exit()` mid-flush", per the comment that has always sat above the line. It is not inherited: a `Command` applies it to itself alone. Every subcommand therefore kept Commander's default behaviour and called `process.exit()` directly on any parse error or `--help` of its own -- the exact mid-flush exit the line exists to prevent, and the same class as the EPIPE truncation fixed in 0.3.0.

  It also made the handler's own `commander.`-prefixed branch -- which names "invalid option" in its comment -- unreachable for every subcommand. A subcommand parse failure surfaced as a plain `Error` with no `code`, so it was classified as an internal bug and exited **2** where the contract specifies **1** for a usage error. Production masked this completely: Commander's own `process.exit(1)` produced the correct code before mem's handler ran, so only the in-process path could reveal it, and `mem list --help` was returning a failure code there. Fixed by extending `exitOverride()` to every registered subcommand; verified that root and subcommand help and version still exit 0, on both the in-process path and the built bundle.

- **Nothing checked that a command which did nothing said so** -- `src/cli.ts` makes exit 0 normative for "nothing found" outcomes, which is a deliberate and correct position, but it means the exit code carries no signal for an empty result and the whole burden falls on stdout. Nothing tested that stdout actually carried it. `tests/no-signal-sweep.test.ts` now walks every registered command in a state where nothing succeeded and asserts the signal that makes that state legible -- the exit code where the outcome is a user error, a specific stdout line where the contract makes it a success. All three defects above were found by writing it, and 8 of its 24 tests were confirmed failing before the fixes.

- **`src/anchors.ts` had the suite's weakest coverage on its most adversarial code** -- 85.31% of statements and 83.38% of branches, the lowest of any `src/` module, on the one file whose whole job is to parse hostile input: a binary `.git/index` written by another program, glob patterns from a stored fact, and paths that may point anywhere. Every uncovered branch was a malformed-input or refusal path -- a truncated index header, an entry whose name length runs past the buffer, a `gitdir:` pointer that escapes the root, a symlinked `.git` -- so the untested set was precisely the set that decides whether a corrupt or adversarial repository yields `unverified` or a wrong verdict. Anchors are the input to freshness, and a wrong `affirmed` presents a stale fact as ground truth.

  `tests/anchors-branches.test.ts` covers them: 59 tests taking `src/anchors.ts` to 95.10% statements and 96.00% branches, with every function hit. It builds `.git/index` files byte by byte -- header magic, version, entry count, the 62-byte metadata block, the v3 extended-flag bit, the 8-byte padding -- so each malformed shape is a deliberate single deviation from a valid file rather than random noise, and asserts `unverified` for all of them. The budget-exhaustion tests drive a deterministic clock and additionally assert that a later unbudgeted call returns a real verdict, proving the bailout was not memoized into the verdict cache.

  **No production defect was found.** Every path already behaved correctly; this closes a test gap, not a bug. The remaining uncovered branches are individually accounted for rather than left unexplained: five symlink-refusal tests are `skipIf(isWindows)` and run on the Linux CI jobs, one branch is a per-platform ternary that only the CI matrix can cover both sides of, two are the 20,000-entry glob cap, and the rest are narrowing guards a preceding regex or arity check already makes unreachable. Whole-suite coverage rises to 94.23% statements / 87.89% branches / 98.31% functions / 94.10% lines.

- **`mem show --json` told every consumer a fact had no recorded sources, when mem records none for any fact** -- the envelope carries a `sources` array, and because nothing in the capture path ever writes a source row, that array is `[]` for every fact in every install. `[]` is the same value a fact with genuinely no sources would produce, so a consumer had no way to tell "this fact has none" from "mem has none, ever" -- a well-formed payload indistinguishable from a truthful one, the same class of defect as a seam that withholds facts while its output claims completeness. `mem show --help` made it worse by advertising the field as a capability: *"Includes freshness and sources, unlike mem export/mem list --json"*, naming an always-empty array alongside a verdict that is always real. The honest description existed, but only in `AGENTS.md` and `CLAUDE.md` -- the two agent-facing files. Both user-facing surfaces, the README table and the CLI's own help text, claimed the capability without the caveat.

  Both now say the array is reserved and always empty, and say what `[]` therefore means. The human `mem show` needed no change: it omits the `sources:` block entirely when there are none, so it never made the claim.

- **The `sources` table stays, and that is now a recorded decision rather than an unexplained gap** -- the table, its storage API and its gc pruning are fully implemented and tested with no caller, which invites deletion as dead code. Deleting it is a schema migration plus a break of three exports in `src/index.ts`, a one-way door bought for no correctness gain; feeding it is a new feature. Neither is worth doing, so it is kept as an explicitly unfed seam and `AGENTS.md` records why.

  `tests/guards/unfed-sources.test.ts` holds that state to the code in both directions: while no `src/` file calls `insertSource`, every surface mentioning `sources` must carry the "always empty" disclosure; the moment one does, the guard fails and names the disclosures that have just become false. Both directions were confirmed failing before being relied on -- stripping the README caveat fails the first test by name, adding a single `insertSource` call to the capture path fails the second with its file and line.

## [0.3.0] - 2026-08-29

### Added

- **A `tests/bundle/` tier that drives the built `dist/token-goat-mem.mjs` as a subprocess** -- CONTRIBUTING.md's own rule is that a command with no coverage against the built bundle fails the gate, and until now exactly one test in the suite executed it (`mem --version`); everything else drove `run()` in-process against transformed TypeScript. The new tier is deliberately small: an init/uninstall round trip asserting hand-formatted config files come back byte-identical (four-space indent, CRLF, no trailing newline, no empty containers left behind), and a remember/recall/forget smoke test guarding what only a real subprocess can see -- externals resolving at runtime, the esbuild `define`, native-module loading, exit codes, and stdout vs stderr. Verified by dropping `better-sqlite3` from esbuild's `external` list: 8 of the 9 new tests fail on that build while the in-process suite stays green.

- **The pre-commit gate CONTRIBUTING.md specifies is now a real hook** -- `npm run lint && npm run typecheck && npm run test:guards` was documented as the check to run before every commit, with no `.husky`, no `.git/hooks/pre-commit`, and no hook manager behind it; it was a convention someone had to remember to type, and a commit that skipped it was indistinguishable from one that passed. `.githooks/pre-commit` now runs it, enabled by a `prepare` script that points `core.hooksPath` at the directory on `npm install`. It stays deliberately narrow -- the guards tier is pure introspection with no I/O, so the hook is fast enough that nobody reaches for `--no-verify` out of habit, and `npm test` stays a pre-push concern. Verified by staging a deliberate type error and confirming the commit was refused.

### Changed

- **`mem recall` now binds facts to the project they were captured in** -- `--root` reached only anchor evaluation, so the store was searched whole: standing in one project and running `mem recall` surfaced another project's decisions as if they were local. `--scope project` did not help, because it matched the scope *label* rather than the binding, narrowing to "scoped to some project" instead of "scoped to this one" -- so even the README's own `mem recall --root . --scope project` example returned the wrong project's facts. A `project` fact now surfaces only from its own root, a `path` fact only from a root containing its file, and `global` facts from anywhere, unchanged. The filter runs inside `retrieve` alongside every other filter rather than narrowing the SQL query, because a pre-filtered pool hides a fact's rival from contradiction resolution, whose reinstatement pass then reads that absence as "nothing contests this" -- and scope binding is the filter most likely to separate two rivals, since a contradiction is keyed on subject + scope. `mem recall --hint-format` already scoped this way; the two paths now agree.

### Fixed

- **`mem recall | head -1` crashed instead of exiting** -- a reader that closes the pipe early, which is exactly what `head`, `grep -q`, and any `| less` the user quits out of do, left the next write failing with EPIPE. Nothing listened for `error` on stdout, so node promoted it to an unhandled `error` event: a stack trace and exit code 1 for a pipeline that did what the user asked. Terminating early is the reader's prerogative, not an error for the writer, so both output streams now exit quietly on EPIPE. Found by the new CI workflow on its first run -- the Node 18 Linux job's own `recall | grep -q` check is what died. Windows does not raise EPIPE for a closed pipe, so no amount of local testing on the development machine could have surfaced it.
- **Two seam tests asserted on wall-clock timing they did not control** -- `buildHintFormat` truncates its own output when it exceeds a 150 ms soft budget, dropping its caps from 8/4 to 2/1. A cold CI runner can spend longer than that just opening the database, so a test asserting *which* facts came back was really asserting how busy the machine was: the first Windows CI run reported truncation on an empty store and returned one of three facts where three were expected. Pinning the budget per-test only fixed the two tests that happened to go red -- the next CI run turned up a third, and forcing the override on reveals six truncation-sensitive tests in that file. Every call in the suite now routes through a wrapper that defaults `retrievalBudgetMs` (a test override alongside the existing `now` and `dbPath` ones) to a budget no machine can exceed, so a new test cannot acquire the flake by omission; the one test that is *about* truncation overrides it back down to 0. The truncated path also gains the first deterministic coverage it has ever had -- until now it was only reachable by being unlucky.
- **SECURITY.md described secret screening only by what it catches** -- "refuses to store secrets" reads as a guarantee, and the actual boundary is narrower: screening fires on named credential formats, a credential word joined to its value by a `:`/`=` separator or sitting within ~32 characters of a 32+ character hex run, and standalone high-entropy tokens of 32 characters or more. So `password = Xk9mP2vL8nQ4wR` is refused while `the staging password is Xk9mP2vL8nQ4wR` is stored verbatim -- no separator, not hex, under the entropy floor. That floor is what keeps ordinary project facts from being refused, so it is an accepted position rather than an open defect, and SECURITY.md now says so. The three worked examples are asserted in `tests/unit/capture.test.ts`, so the documented boundary cannot drift permissive without a test failing.
- **README used three terms before explaining them** -- "seam" appeared in the badge line and opening paragraph with no definition; `contested` (two facts disagree with each other, ambiguous winner) and `contradicted` (an anchor predicate tested reality and denied the fact) were used adjacently with no cue that they are different mechanisms; and "source reference" (the always-populated `source_ref` column) collided by name with the "sources" table, which is wired but not yet written to by any capture path. Each is now defined where it first appears.
- **Coverage was configured and could not run** -- `vitest.config.ts` had named the v8 provider and its reporters since the suite was created, with no `@vitest/coverage-v8` installed, no script to invoke it, and no thresholds, so `vitest run --coverage` failed on a missing dependency and nothing ever produced a report. The provider is now a devDependency, `npm run test:coverage` runs it scoped to `src/`, and CI runs that instead of a bare `npm test`. The floors are ratchets set a couple of points under what the suite actually reaches (92.5 / 85.0 / 98.8 / 92.3 at the time of writing), so a module losing its tests fails the build while ordinary branch-level noise does not. Verified by raising the statement floor to 99 and confirming the run fails.
- **`src/fileUtils.ts` had no test of its own** -- it is the boundary where a raw errno becomes a message a user reads, and its branches were only ever reached incidentally through whichever importer happened to hit a missing file, so the messages themselves were unpinned. It now has a test file covering each mapped code and the fallback branch that no filesystem state can produce.
- **A `mem import` that overlapped another by one fact lost every fact it was going to add** -- the duplicate-id check that decides whether to insert a fact ran in the classification pass, which is outside the transaction that takes the write lock. Two imports sharing one id could therefore both classify it as new; the loser then hit the `facts.id` primary key, and because that insert sits inside the batch transaction, the whole batch rolled back rather than the one row that was already there. The id is now re-checked under the write lock and recorded as an ordinary duplicate skip. Individual writers were always correctly serialized; it was the read backing the decision that sat outside the lock. The regression test reproduces the interleave exactly rather than racing two processes: `db` is proxied so the rival's insert lands on the first `db.transaction(...)` call, which is the line immediately after classification and immediately before the lock is taken.
- **Preservation tests could not see the formatting damage they existed to catch** -- the no-op and conflict-abort tests in `wiring.test.ts` asserted `toEqual` on parsed objects, which is blind to exactly the failure mode 0.2.6 shipped fixes for: an indent silently normalized from four spaces to two, a compact file exploded across lines, a trailing newline added or dropped. They now assert on bytes, and their fixtures are seeded non-canonically (four-space indent, compact and unterminated) so a reserialization is visible rather than incidentally equal.
- **Type-aware linting was being paid for and not collected** -- `eslint.config.js` set `parserOptions.project` for every `.ts` file, which is the expensive part, then extended the non-type-aware `recommended` preset. `recommendedTypeChecked` now runs on `src/**` (not `tests/**`, where the `no-unsafe-*` family fires ~57 times on fixtures that parse JSON into `any` and immediately assert on it -- a legitimate shape for a fixture). It found seven issues, all fixed: three type assertions the surrounding narrowing already made redundant, two `async` handlers with nothing to await (`guard` accepts `void | Promise<void>`, so the keyword bought nothing), and `new Array(n).fill(undefined)` inferring `any[]` and being silently assigned into a typed array in `importFromJson`. One rule is suppressed with its reasoning at the call site: `withTimeout` forwards a caller-supplied embedding backend's own rejection reason verbatim, and wrapping it in an `Error` would bury what the caller needs to diagnose it. The rule earning this on its own is `no-floating-promises`, which finds zero violations today -- verified biting on an unawaited database write.
- **Two runtime dependencies nobody used were installed on every machine** -- `zod@^4.4.3` sat in `dependencies` imported by zero lines of `src/` and absent from the shipped bundle, and `sqlite-vec@^0.1.9` sat in `optionalDependencies` referenced only by a comment, through six releases. Both are removed. `sqlite-vec` can return the day a concrete embedding backend actually loads it; nothing today can reach the `EmbeddingBackend` seam in `retrieval.ts`, so it was install weight for an unreachable path. Verified by installing the packed tarball into a clean prefix: neither package appears, and `--version`, `doctor`, and a remember/recall round trip all work.
- **CONTRIBUTING.md documented a runtime surface that was wrong in both directions** -- it named `zod`, which was unused, and omitted `jsonc-parser`, which is real, marked `external` in the esbuild config, and resolved from `node_modules` at runtime. A new guard (`tests/guards/dependencies.test.ts`) now fails when a declared runtime dependency is imported nowhere in `src/`, so an unused one cannot sit in the manifest unnoticed again.
- **Three integration docs told users to paste text `mem init` does not write** -- the doc/code consistency test added in 0.2.5 only ever matched ` ```json ` fences, so every markdown block mem writes went unchecked and drifted. `claude-code.md` appended an `(e.g. --subject package-manager --value pnpm)` example the installer never writes, directly under a line promising to show exactly what it writes; all three `AGENTS.md` docs opened with "This machine has token-goat-mem installed" where the installer writes "token-goat-mem is installed", and carried a parenthetical list of trust caveats the block does not contain. The check now compares each doc's markdown fence against the block `install()` actually wrote to disk, rather than against a source constant, so a defect in the marker wrapping cannot slip past it either.
- **`docs/integrations/copilot-vscode.md` contradicted itself about its own keybindings** -- its keybindings section correctly records the 0.2.4 move to the `Ctrl+K M` / `Ctrl+K R` chords and explains that the old pair was dropped for shadowing View: Problems and New Window, while its workflow walkthrough four sections later still told the reader to press `Ctrl+Shift+M` and `Ctrl+Shift+N`. The walkthrough is prose outside every fenced block, so neither the JSON nor the markdown consistency check could see it; a third check now asserts it names the keys the installer writes and not the superseded pair.
- **Nothing ran the checks on push, and nothing ran them on Windows** -- `.github/workflows/` held one file, triggered only by a `v*` tag or manual dispatch, whose steps were `npm ci` then `npm publish`; lint, typecheck, test and build ran only as a side effect of `prepublishOnly`, so a commit breaking any of them landed on `master` and surfaced at the next release, reported as "publish failed" without saying which check broke. The single job was `ubuntu-latest` only, while `src/` carries six explicit `process.platform === "win32"` branches and every platform-gated test in the suite is skipped on one platform or the other -- the four `db-permissions` tests never ran on the machine this project is developed on, and the one Windows-only wiring test never ran in CI. A new `ci.yml` runs lint, typecheck and the full suite as separate named steps on both platforms for every push and pull request.
- **`engines: { node: ">=18" }` was never exercised** -- and could not be, since vitest 4 requires Node 20 or newer, so the suite cannot run on 18 at all. That claim is about the shipped bundle, not the toolchain, so a second CI job builds the bundle on Node 18 on both platforms and drives it directly with no test runner: version, doctor, and a remember/recall round trip. It is the narrowest check that would catch a Node-20-only API reaching the artifact users install.
- **CONTRIBUTING.md described end-to-end coverage the suite did not have** -- it told contributors `npm test` "includes end-to-end tests that build and exercise the shipped `dist/token-goat-mem.mjs` bundle," which was true of a single test asserting `--version`. It now describes the three tiers that actually exist and says which one a new test belongs in.
- **The 0.2.6 note over-claimed comment preservation** -- "Comments and trailing commas survive in both directions" covered a paragraph spanning both config paths, but only `.vscode/*.json` is parsed as JSONC. `.claude/settings.json` is parsed as strict JSON, matching Claude Code's own format, and a commented one is refused with a conflict error rather than modified. The claim is now scoped to the path it holds for.

## [0.2.6] - 2026-08-29

Every fix in this release is in `mem init` / `mem uninstall`. The documented promise for those two
commands is that uninstall reverses exactly what init wrote and leaves everything else alone; five
separate defects broke it, one of them by deleting the user's own text.

### Added

- **Nine regression tests that assert on file bytes, not parsed structure** -- the formatting damage above was invisible to the existing suite because every assertion went through `JSON.parse`, and the round-trip leaks were worse than invisible: two tests had encoded the leftover empty containers as the expected result, one of them inside a test named "uninstall returns the file to its pre-install state". The new tests seed hand-formatted fixtures -- four-space, tab-indented, single-line, comment-carrying, CRLF -- and compare the file to itself after an install/uninstall cycle. Five were verified failing against the previous implementation before the fix landed.
- **Three regression tests for malformed and stale markers** -- an orphaned start marker ahead of a real block, a stray end marker before one, and a shared block whose body was written by an older version. Each was verified failing first.
- **A `## Line endings` section in CONTRIBUTING.md** -- explains what `.gitattributes` pins, when to run `git add --renormalize .`, and the distinction that matters here: files mem *edits* are the user's, and code that writes them must never hard-code `\n`.

### Fixed

- **`mem uninstall` could delete a block of the user's own file** -- the per-tool marked block was located with a bare `indexOf(start)` / `indexOf(end)` pair, which pairs the *first* start marker with the *first* end marker even when they do not belong together. A hand-edit, an interrupted write, or a merge conflict can leave an orphaned `<!-- token-goat-mem:<tool>:start -->` behind with no end of its own; uninstall then paired that orphan with the end marker of the real block further down and removed every byte in between. In a CLAUDE.md shaped `# My notes` / orphan / *user prose* / real block, the user prose went with it. The block is now located by scanning every start marker and taking the first one that resolves to a complete pair, which is how the shared `AGENTS.md` block has always been located -- the per-tool path simply never got the same rule. A stray *end* marker sitting ahead of the real block no longer makes install append a second copy, either.
- **A reinstall never upgraded the shared `AGENTS.md` block's body** -- `codex`, `copilot-cli`, and `copilot-vscode` share one reference-counted block, and the writer returned early as soon as the tool was already named in `tools=`. A body written by an older version of mem was therefore left in place forever: the per-tool blocks were replaced with current text on every reinstall and this one silently drifted away from them. It is now rebuilt from the same constant every time, and returns the file untouched only when the rebuild is byte-identical.
- **`mem init` rewrote the formatting of files it does not own** -- `.claude/settings.json` was round-tripped through `JSON.stringify(parsed, null, 2)`, so a config indented with four spaces came back indented with two, with its key layout and any non-canonical spacing gone. `.vscode/tasks.json` and `keybindings.json` went through jsonc-parser's `modify` with a `formattingOptions`, which reformats the *entire containing array*, so a hand-written one-line `{ "key": "ctrl+q", "command": "noop" }` came back exploded across five lines. Neither file is mem's to restyle. Both paths now edit text rather than reserialize an object: `modify` with no formatting options yields a genuinely surgical edit that touches nothing else, and mem re-renders only its own inserted payload, at the document's own indent unit (tabs included) and line ending. Comments and trailing commas survive in both directions on the `.vscode/*.json` path; `.claude/settings.json` is parsed as strict JSON, matching Claude Code's own format, and a commented one is refused with a conflict error rather than modified.
- **`mem uninstall` left behind the containers `mem init` had created** -- installing into a `settings.json` with no hooks at all, which is the common case, created `hooks` and `hooks.SessionStart`; uninstall removed the hook group and stopped, leaving a `"hooks": { "SessionStart": [] }` husk. `tasks.json` had the same shape via `"inputs": []`. Uninstall now prunes an array or object that its own removals emptied. An empty hook array is inert, so pruning one a user happened to have written by hand costs them nothing.
- **`mem init` wrote LF into files authored with CRLF, and `mem uninstall` grew a blank line each time** -- the marked block was assembled with hard-coded `\n`, so installing into a CRLF-authored CLAUDE.md produced a file with mixed line endings, and rewriting the shared block's `tools=` line dropped the `\r` from it. Uninstall then looked for a literal `"\n\n"` separator it would never find in such a file and left the surrounding blank lines in place, so each install/uninstall cycle added one. Every write now detects and preserves the file's own line ending, and the separator inserted by install is exactly the one removed by uninstall -- so a file with no trailing newline no longer gains one, and a whitespace-only file is no longer emptied.
- **The repository's own tracked files can no longer be checked out as CRLF** -- a `.gitattributes` with `* text=auto eol=lf` pins them. Under `core.autocrlf=true`, which is the Windows default, `docs/integrations/copilot-vscode.md` arrived with CRLF on all 161 lines, and the doc/code consistency test added in 0.2.5 parses that file with a `/```json\n/` regex that cannot match `\r\n`. That is a test that fails for a reason having nothing to do with what it tests, on a checkout that is otherwise correct.
- **The dry run described a shared-block install it was no longer doing** -- now that a reinstall refreshes a stale body, a tool already named in `tools=` can have work to do, and `mem init --dry-run` still reported it as "install would join existing shared block (adds `<tool>` to tools=)". That case now says it would refresh the body.
- **The `npm audit` note in CONTRIBUTING.md described advisories that no longer exist** -- it documented five dev-only advisories in the esbuild/vite/vitest chain and the reasoning for not forcing the fix. The toolchain upgrade that cleared all five landed before 0.2.5; `npm audit` has reported zero since, and the paragraph telling contributors otherwise outlived it.

## [0.2.5] - 2026-08-28

Documentation and CI only -- no runtime change. `mem` behaves identically to 0.2.4.

### Added

- **A test asserting that integration doc matches what the installer actually writes** -- the keybinding drift above shipped with a green suite, because the regression test for it compared code against code and nothing looked at the documentation. The new test installs into a temp fixture and deep-compares the result against the fenced JSON blocks in the doc, covering both the keybindings and the tasks/input block, so the doc's own promise is the assertion rather than a third restatement of the values. Verified against the real drift: with the doc reverted to its 0.2.4 state, it fails with the exact `ctrl+shift+m` to `ctrl+k m` diff.

### Changed

- **CI moved `actions/checkout` and `actions/setup-node` from v4 to v7** -- the v4 actions target Node 20, which the runners now force onto Node 24. The breaking changes across the two intervening majors were checked against this workflow: setup-node v5's automatic caching activates only on a `packageManager` field, which this package does not have, and `registry-url`/`NODE_AUTH_TOKEN` (which the publish step depends on) are unchanged throughout. `node-version: 20` is untouched -- it selects the Node that builds the package, not the action runtime the deprecation concerns.

### Fixed

- **The README no longer contradicts itself about installation** -- it carried two install sections, one saying `npm install -g token-goat-mem` and one saying "Not yet published to npm -- install from source". The claim was written at v0.1.0 when it was true; 0.2.0 updated the block at the top of the file and missed the `## Install` section further down, so the file has told readers both things at once through every release since. The duplication was the cause, so it is gone: `## Install` is now the single place carrying the npm command, the from-source steps, requirements and verification, and the top of the README is a one-line quick start that links to it. Published packages snapshot the README at publish time, so npmjs.com showed the stale text until this release.
- **The copilot-vscode integration doc documented the keybindings 0.2.4 replaced** -- that release moved `ctrl+shift+m`/`ctrl+shift+n` to the chords `ctrl+k m`/`ctrl+k r` because the originals shadowed View: Problems and New Window, but only `src/wiring.ts` was updated. The doc presents itself as "what `mem init copilot-vscode` writes, if you'd rather do it by hand", so anyone following it installed by hand the exact two shadowing bindings the release had just removed.

## [0.2.4] - 2026-08-28

### Changed

- **The VS Code keybindings `mem init` installs no longer shadow two editor defaults** — `ctrl+shift+m` (View: Problems) and `ctrl+shift+n` (New Window) were bound outright, and since a later entry in `keybindings.json` wins, installing mem quietly took both away. They are now the chords `ctrl+k m` and `ctrl+k r`: `ctrl+k` is VS Code's conventional extension prefix, so a second keystroke follows and the binding collides with far less. `mem uninstall` removes the old pair by its stamp, so an existing install is replaced rather than accumulated.

### Fixed

- **`mem review` and `mem show` now evaluate an anchor against the fact's own root, the way `mem recall` already did** — a project-scoped fact carries the root its anchor is meaningful relative to, but these two commands resolved the predicate against wherever they happened to be run. Running `mem review` from an unrelated checkout therefore produced a confident `contradicted` for a perfectly valid fact and listed it under the one heading that invites the user to forget it, while `mem recall` simultaneously affirmed the same fact. `mem show` had the mirror-image bug through a different door: with no `--root` it fell back to `fact.scopeRoot`, which for a `path`-scoped fact is a *file*, and resolving a predicate beneath a file path can only fail. Both now use the same `anchorRootFor` helper retrieval has used since the scope-root fix, so the three surfaces can no longer disagree about one fact.
- **`--since-epoch` no longer promotes a withheld fact to ground truth** — the epoch window was applied as a SQL filter on the candidate pool, before contradiction detection ran. Detection decides by comparing rivals, so a pool narrowed to one epoch left the surviving half of a contested pair standing alone, and the reinstatement pass read the absence of a rival as "nothing is left to contest this" and un-contested it. `mem recall --since-epoch N` surfaced as settled fact exactly what `mem recall` was withholding, and `mem review --since-epoch N` reported `contested: 0` for the same pair. Detection now runs over the whole store on both paths and the window is applied afterwards, as the display filter it was always meant to be.
- **A superseded fact restored from an old export is no longer deleted by the next `mem epoch --gc`** — the 90-day retention window is measured from `status_changed_at`, and a `mem export` envelope carries no status timestamp to restore. Starting that clock at the envelope's backdated `captured_at` meant every restored superseded fact arrived with its window already elapsed, so the first gc after a restore destroyed it: silent data loss on the one path the docs recommend for backups. A fact's status clock now starts at `captured_at` only when the status is `active` (where the two genuinely are the same moment, and where starting later would make a freshly-pinned fact instantly due for re-confirmation); every other status starts at the time of the write.
- **`mem recall` prints a fact id again** — 0.2.2 replaced the per-line CTA with a single footer, and the CTA was the only thing printing an id. The footer went on saying `mem show <id> for detail` while no `<id>` appeared anywhere in the output, so following the instruction required first running `mem list` to look up an id the command that asked for one had declined to print. Each result now leads with an 8-character prefix, the same git-style short form `mem show` already resolves.
- **`updateFact` now trims `text` and `value`, as `insertFact` always has** — the same content arrived normalized or not depending on which door it came through. Not cosmetic: `value` is half the contradiction key, so `" yarn "` and `"yarn"` were two distinct values to the detector and an edit that should have superseded a rival silently failed to match it.
- **The `--hint-format` seam now selects `prior_status`** — its row mapper had drifted from storage's. `resolveContradictions` reads that column to restore `pinned` when it reinstates a fact whose rival is gone, so on the hint path every reinstatement landed on `active`, stripping a pinned fact of its decay exemption. Latent today, since the TGMEM line encodes neither trust level nor pinned state, but it is real input to retrieval on the one surface another tool consumes programmatically.

## [0.2.3] - 2026-08-27

### Changed

- **`SECURITY.md` no longer claims outstanding dev-dependency advisories** — those were cleared in 0.2.2 (esbuild 0.24 to 0.28, vitest 2 to 4); `npm audit` reports zero across prod and dev.

### Security

- **The database and its home directory are no longer left to the umask** — `openDb` created `~/.mem` and `mem.db` with no explicit mode, so under a default umask of 022 they landed at 0755 and 0644: readable by every local account on a shared machine. Facts are exactly the data that must not be, since capture-time secret screening targets credentials and says nothing about the project internals and personal detail a fact legitimately contains. The home is now 0700 and the database 0600, applied before the WAL pragma runs so SQLite's `-wal`/`-shm` sidecars -- which hold the same rows -- inherit the restriction rather than the umask, and re-applied to an existing home so upgrading repairs a directory an earlier version created world-readable. Best-effort and POSIX-only: a chmod that is refused must not take the CLI down with it, and on Windows `chmod` toggles only the read-only bit while the profile ACL already restricts the file.
- **The `.git` machinery is no longer followed through a symlink** — every other file-touching anchor refuses a symlink at any path component, but the git predicates were exempt: a symlinked `.git`, or a `.git` file whose `gitdir:` pointer resolved to a symlink, redirected the subsequent `HEAD` and `index` reads to a path of the link's choosing. Root-containment is not available here -- submodules and worktrees legitimately keep their gitdir outside the working tree, so enforcing it would break real repositories -- but symlink refusal is, and it costs nothing a real layout depends on. A refused link yields `unverified`, never a fabricated verdict.
- **Both git reads are now size-capped before the read, not after** — `.git/index` was read whole into memory and only then checked against `MAX_GIT_INDEX_ENTRIES`, so the bound arrived after the allocation it was supposed to prevent; the `.git` pointer file had no bound at all. The index is now capped at 32 MB (a 100k-file tree indexes at roughly 10 MB, so no real repository is affected) and the pointer file at 4 KB, both from `statSync` before any `readFileSync`. Over the cap is `unverified`: the parse cannot be completed confidently, so no verdict is claimed.
- **The TGMEM emitter no longer trusts a fact id it did not write** — a line puts `id` in an unquoted, whitespace-delimited field, so an id carrying a newline could forge an entire second line in the consumer's parse. `display` is JSON-encoded and immune; `id` cannot be quoted without breaking the published wire contract, so the emitter drops any id containing whitespace or a control character and logs it, leaving well-formed neighbours untouched. No supported write path produces such an id (mem writes a `randomUUID`, and `import --from-json` validates), which is precisely why the check belongs at the emitter: it is the boundary that reads a database another version, or a person, may have written.
- **The atomic config write no longer widens a restrictive file's permissions** — `writeManagedFile` replaces the inode rather than updating it, so the replacement carried whatever the umask gave it. Adding mem's block to a `~/.claude/settings.json` the user had deliberately set to 0600 silently made it world-readable. The target's mode is now captured before the write and applied to the temp file before the rename.

## [0.2.2] - 2026-08-27

### Added

- **`mem review --promote` / `--reject` resolve contested facts, not just pending ones** — `contested` is a withheld status a human is expected to arbitrate, but the review loop only ever accepted `pending` ids, so the one command documented as the resolution path refused the very facts it was listing. Promoting a contested fact now declares it the winner of its ambiguous contradiction and supersedes exactly its bucket rivals (via a new exported `sameContradictionBucket`, so review and the detector agree on "same bucket" by construction rather than through a second, drifting definition) — without that, the next detection pass would find the same tie and re-contest the group, making the promotion silently self-undoing. Rejecting one side re-runs reconciliation immediately, so the survivor is reinstated without waiting for the next `mem epoch --gc`. A winner that was pinned before the contradiction returns to `pinned`, never quietly demoted to `active`.
- **`facts.status_changed_at` and `facts.prior_status`** — two nullable columns (idempotent `ALTER`, no backfill) recording when a fact entered its current status and what it held immediately before. `status_changed_at` advances on every status write, including a re-write to the same value, because re-pinning *is* the act of re-confirmation; `prior_status` moves only on a genuine transition, so re-pinning cannot erase the status a later reinstatement needs. Readers treat an absent value as unknown and fall back to `captured_at`, which is exactly what the affected clocks used before, so pre-existing rows are judged no differently than they already were.
- **`unanchored` review bucket** — `mem review` gained a fifth bucket listing ground-truth facts that carry no anchor but whose text names something an anchor could be written against (a path, a URL, or a conventionally-bare config filename such as `package.json`). Closes a real blind spot: an anchorless fact short-circuits to `unverified` in `evaluateAnchor`, so it could never reach the `contradicted` bucket, and no other bucket claimed it either — an environment-dependent fact captured without an anchor sat at `unverified` indefinitely, invisible to both `mem review` and `mem doctor`, however thoroughly the world had moved on beneath it. The bucket is a nudge, not a pending decision: nothing is withheld from ground truth and no status changes. `--section unanchored` and the `--summary` counts include it; `preference` facts are excluded by construction, since no filesystem predicate can confirm or deny a judgment claim that merely happens to mention a path. Backed by a new pure, IO-free `mentionsAnchorableTarget` predicate in `src/anchors.ts`, deliberately conservative so ordinary prose ("we standardised on Node.js", "use and/or sparingly", "runs 24/7") cannot flood the bucket — it nominates only what it can recognise with confidence, and misses a fact that names a bare directory rather than a path.

### Changed

- **`mem pin <id>` refuses any withheld status instead of laundering it into maximal trust** — pinning is a promotion to decay-exempt ground truth, so it is now gated exactly like `mem review --promote`. Previously an id copied out of `mem list` was a side door around every withheld state: a `pending` suggestion — never reviewed by a human, the one invariant `captureSuggested` hardcodes its status to protect — went straight to maximal trust, and a `superseded` or `contested` fact that recall was deliberately withholding could be resurrected the same way. The error names the status and points at the command that can actually resolve it. Pinning an already-pinned fact remains a success, since that is how the re-confirmation nudge is cleared.
- **Documentation corrected to match the code** — `captureSuggested` was described as "not yet exposed as a CLI command" although `mem suggest` has shipped since 0.2.1, and the `sources` table was documented as a live audit trail although nothing in the capture path writes to it (its schema, storage API, `mem show --json` surfacing, and gc pruning all exist and are tested; the table is simply empty in practice). Both now say what is true.

### Fixed

- **`contested` was a trapdoor, not a status** — `detectContradictions` excluded `contested` facts from its candidate pool, and `mem review` queried only `active`/`pinned`. Together those made the status unfalsifiable: the pass that wrote it could never see it again, so a fact stayed withheld from ground truth forever even after the rival that caused the contradiction was forgotten, edited into agreement, or superseded — and `mem review --summary` reported `contested: 0` while `mem recall` was still withholding the fact. Detection now includes `contested` (a cached outcome of this detector, not an independent lifecycle state), emits nothing new while the contradiction genuinely stands, and reinstates a fact once nothing is left to contest it — restoring `pinned` where `prior_status` says the fact was pinned. `mem epoch --gc` and review's contested resolution share one `reconcileContradictions` helper, so they cannot disagree about which facts are still contested.
- **Retention clocks measured the wrong age** — the 90-day superseded-fact GC window and the pin re-confirmation nudge both keyed on `captured_at`, which never moves. A fact captured 91 days ago and forgotten yesterday was pruned on the very next pass, destroying the audit trail the soft delete exists to preserve, and the 1000-row cap kept the most recently *authored* facts rather than the most recently superseded ones. The pin nudge was worse: nothing a user could do changed when a fact was captured, so once due it nagged forever. Both now key on `status_changed_at`.
- **Project-scoped anchors were evaluated against the caller's root** — a `scope="project"` fact carries the project root it is bound to in `scope_root`, but `retrieve` evaluated every anchor against the querying root. Recalling from any other directory turned a perfectly valid fact into `contradicted` — the strongest verdict, the one that actively withholds a fact as wrong — purely because the query came from elsewhere. Only `project` scope is redirected; `path` and `global` keep the caller's root, since `scope_root` is only documented as an absolute project root directory for `project`.
- **Read-then-write transactions could fail unretryably under WAL** — every `db.transaction()` that reads before writing was invoked with better-sqlite3's default deferred `BEGIN`, which takes the write lock at the first write rather than the first read. A concurrent writer landing in that window invalidates the snapshot and SQLite fails the transaction with `SQLITE_BUSY_SNAPSHOT`, which — unlike plain `SQLITE_BUSY` — `busy_timeout` does not retry. All such sites now use `tx.immediate()`. Because an inner `db.transaction()` degrades to a `SAVEPOINT` when an outer one is open, the outer invocation is what decides the whole nest's locking mode; a source-level guard test (`tests/guards/transactions.test.ts`) now fails on any bare `tx()` invocation, since a behavioural test would have to lose a real race to notice a regression here.
- **Secret screening missed a hex secret sitting next to its own keyword** — a 40-hex-character string is exactly a git SHA-1, so the entropy fallback deliberately allowed it, which meant an `api-key` or `signing_key` named in prose next to its hex value was stored verbatim. A new `secret-keyword-hex` pattern reads the surrounding keyword (`password`, `secret`, `api_key`, `access_token`, `auth_token`, `signing_key`, …) rather than the shape, since length alone cannot tell a commit hash from a hashed credential. Separately, the hash allowlist matched any all-hex token of any length; it is now restricted to the canonical digest lengths (32/40/64). A bare commit hash is still stored untouched.
- **Anchors ignored the case sensitivity of the filesystem they ran on** — `glob-exists` and `git-tracked` matched case-sensitively everywhere, so on Windows an anchor naming `readme.md` returned `contradicted` for a `README.md` that plainly exists. Folding is enabled on win32 only, deliberately: macOS ships case-sensitive APFS volumes too, and folding there would trade a false `contradicted` for a false `affirmed`, which is the worse error under the three-valued-verdict design.
- **The preference-decay curve had two implementations** — `cli.ts` reimplemented `retrieval.ts`'s private `decayedConfidence`/`isDecayedBelowGroundTruth` against the same constants for `mem epoch --gc`'s report. Two copies of a formula drift, and this one decides whether the reported count matches the facts `recall` will actually downgrade. The retrieval helpers are now exported and the duplicate is gone.
- **`mem import --from-json` accepted unaddressable ids** — an imported `id` was only checked for presence, so a fact could be written with an id containing spaces, path separators, SQL wildcards, or shell metacharacters, which no `mem show`/`forget`/`edit` invocation can then address. Ids are now validated against the same hex/dash shape `resolveFactIdOrPrefix` uses, with a 128-character ceiling; a malformed id is reported as `skipped_error` for that fact rather than aborting the file.
- **The atomic-write temp file could outlive a failed write** — `writeManagedFile` wrote `<file>.token-goat-mem.tmp-<n>` and renamed it into place, but a failure between the two left the scratch file next to the managed file — in the user's project, or in their `~/.claude` — where no later run removed it. The write is now wrapped in a `try`/`finally` whose cleanup is best-effort and can never mask the original failure.
- **The token-goat integration seam behaved as if it were a one-shot process** — `buildHintFormat` opened the database with the bare `openDb`, which does not guarantee the storage-owned columns or the `sources`/`meta` tables exist, so reading a fact through it worked only by accident of which columns that path happens to select; it now uses `openStorage`. It also inherited `evaluateAnchor`'s process-lifetime memo, which is exactly right for the `mem` CLI (one query per process) and unbounded for an embedder holding the module across calls — there, the first verdict was served forever regardless of what changed on disk. Each call now starts from a cleared cache (`clearAnchorCaches`, the memo reset's new public name).

## [0.2.1] - 2026-07-14

### Added

- **Default result limits on `mem list` and `mem recall`** — both now cap output at 20 by default, with a trailing `showing N of M -- use --limit to see more` line when truncated; `--limit <n>` overrides the default on either command. `mem recall`'s cap only ever applies to non-withheld results: a pending/contested/superseded/contradicted fact is never pushed out of the default output by unrelated clean facts outranking it, regardless of how many of those there are. `retrieve()` (`src/retrieval.ts`) now returns `{ results, totalNonWithheld, shownNonWithheld }` instead of a bare array, so callers can render the truncation trailer; `mem list --json`'s envelope gained `total`/`truncated` fields alongside its existing `facts`.
- **Short id prefixes (git-style)** — `mem show`, `mem forget`, `mem pin`, `mem edit`, `mem review --promote`, and `mem review --reject` all accept a prefix of a fact's id (minimum 4 characters) instead of the full id, as long as it uniquely identifies one fact. An ambiguous prefix errors and lists every matching id; a full id still resolves via the same fast exact-match path as before (`resolveFactIdOrPrefix` in `src/storage.ts`).
- **`--since-epoch <n>` on `mem recall`** — mirrors `mem review --since-epoch`: only includes facts written after write-epoch `n`, filtered at the SQL layer before ranking.
- **`mem suggest <text>`** — the suggested-capture counterpart to `mem remember`: same flags (`--kind`, `--subject`/`--value`, `--anchor`, `--scope`, `--source-ref`, `--root`), but goes through `captureSuggested` instead of `captureExplicit`, so the fact always lands `pending` and is never auto-promoted (same S9 trust path `mem import --from-md` already uses). Confirm with `mem review --promote <id>`.
- **`mem export`** — writes every stored fact (any status) to stdout as a JSON envelope (`{ schemaVersion, exportedAt, facts }`), for backup or full-fidelity re-import via `mem import --from-json`.
- **`mem import --from-json <path>`** — full-fidelity import of a `mem export` file: preserves each fact's original `id`, `status`, `confidence`, and `captured_at` exactly (unlike `--from-md`, which always imports as advisory `pending` candidates). Bypasses the capture pipeline's status/confidence defaulting (it calls `storage.insertFact` directly) but still runs the same secret screening before writing. Re-running the same import against the same store is idempotent: a fact whose `id` already exists is skipped as a duplicate, not re-inserted. `--from-md` and `--from-json` are mutually exclusive; exactly one is required.
- **`package-version <path> <name>@<version>` anchor predicate** — closes a real correctness gap: previously the only way to anchor a "we're on React 18" style fact was the brittle substring match `file-contains`. Deliberately fenced to a **declared-manifest check only**, never an installed/lockfile-resolved version check: it reads `path` (a `package.json`), looks up `name` in `dependencies` then `devDependencies`, and compares the declared range string against `expected` using only an exact-string match or a major-version-prefix match (e.g. declared `^18.2.0` affirms expected `18`) — no semver-range-satisfaction library, no lockfile parsing. Anything the comparison can't confidently resolve returns `unverified`, never a guessed `affirmed` (a predicate that can falsely affirm a version fact is worse than no predicate at all, per the anchor module's own three-valued-verdict design).
- **`mem export` filter flags** — `--kind`, `--status` (comma-separated), `--subject`, `--scope`, reusing `mem list`'s existing filter-parsing helpers verbatim. `mem export` now doubles as the stable, filtered, machine-readable query surface (previously it always dumped every fact regardless of status).
- **`--json` on `mem list` and `mem show`** — machine-readable output alongside the existing human-readable text (unchanged when `--json` is omitted). Shares the same fact projection `mem export` uses (`embedding` dropped, since it's large, usually null, and an internal retrieval-only detail). `mem show --json` additionally includes `freshness` (the anchor's current three-valued verdict) and `sources`, neither of which is part of the plain fact shape. **Stability policy: `--json` on `list`/`show` is explicitly unstable pre-1.0 — the shape may change without a major version bump. `mem export` is the stable, versioned (`schemaVersion`), machine-readable surface; prefer it for scripting.** `mem recall --json` is intentionally not included in this batch — its per-result annotations (freshness verdict, rank) are the genuinely volatile part of the data model.

### Changed

- **`mem recall`'s default (`--hint-style full`) output format** — each fact line no longer carries its own trailing CTA (`— mem show <id>` / `— resolve via mem review`); instead, one shared footer line (`mem show <id> for detail; mem review to resolve contested/pending`) is printed once after every fact line, when at least one fact was shown (mirrors the `--hint-format` TGMEM/2 wire format's existing footer-line precedent). `--hint-style terse` is unchanged (it already had neither CTA nor footer). **This is an intentional breaking change to `mem recall`'s default human-readable output text** — a script or human parsing the per-line CTA needs to adjust to the new footer line.

### Fixed

- **`mem remember --anchor`/`mem edit --anchor` rejected 6 of the 10 documented anchor predicates as "unknown predicate."** `capture.ts`'s `ANCHOR_ARITY` syntax-validation allowlist had drifted out of sync with `anchors.ts`'s actual predicate set, silently missing `file-contains`, `file-not-contains`, `newest-of`, `glob-exists`, `git-branch-is` — and would have shipped `package-version` (this release) with the same gap, reachable only via `mem import --from-json`, which bypasses this syntax gate. All ten predicates now validate correctly, including `newest-of`'s variable arity (`<expected> <candidate...>`, minimum 2 arguments).
- **`mem init` crashed with a raw error (not the `WiringConflictError` contract) on some hand-edited configs.** Two more spots that assumed well-formed input reached uncaught type errors instead of the documented "refusing to modify a hand-edited config" abort: (1) a `hooks.SessionStart` array element that is `null`, a primitive, or an object whose `hooks` isn't an array (`installClaudeSettings` threw `TypeError: Cannot read properties of null`; `uninstallClaudeSettings` likewise crashed instead of leaving the file untouched); (2) a `tasks.json` whose `tasks` or `inputs` key is present but not an array (`installTasksJson` reached jsonc-parser's raw `Can not add property to parent of type string`). Both now abort with `WiringConflictError` on install and are left untouched on uninstall, matching how the root/`hooks`/`SessionStart`-array checks already behaved.
- **`mem import --dry-run` created the database it claimed not to write.** The dry-run still opened mem's SQLite store, which runs `mkdirSync` + creates the db file, WAL sidecars, and schema on disk — so previewing an import in a project with no store yet silently created `~/.mem/mem.db`. The dry-run now runs entirely from the markdown file (`planImportFromMarkdown`) and opens no database, honoring the documented "nothing written".
- **Secret screening let unlabeled high-entropy secrets past through `anchor` and `sourceRef`.** A prior 0.2.0-era fix for the `sourceRef`/`anchor` path false-positive (see 0.2.0 below) overcorrected: `anchor` was exempted from the generic high-entropy heuristic field-wide instead of per-token, and `sourceRef` was excluded from screening entirely — including `SECRET_PATTERNS`. Since `mem remember --source-ref <ref>` accepts an arbitrary user/agent-supplied string (not just the programmatic `<path>:<line>` pointer `mem import` produces), a real credential placed in either field could be stored with zero screening. Both fields are now screened like any other: named `SECRET_PATTERNS` always run, and only a slash-containing token skips the generic entropy fallback (still avoiding the original path false-positive).
- **`mem edit` bypassed every field-level guard `mem remember` enforces.** Editing a fact's `--text`, `--subject`/`--value`, or `--anchor` went straight to storage with no length/emptiness checks and no anchor-syntax validation, so `mem edit` could store an over-length or empty text, or a malformed anchor (e.g. an unknown predicate) that `mem remember` would reject outright — the malformed anchor then permanently evaluates as "unverified" freshness. `mem edit` now runs the same validation `captureExplicit` does before writing. Also: a secret blocked by `mem edit` now writes an `edit_blocked_secret` audit_log entry, matching the audit trail both capture paths already wrote for a blocked secret.
- **`mem init copilot-vscode` crashed with a raw error on a `keybindings.json` containing literally `null`.** `installKeybindings` coerced the parsed root with `null ?? []`, which let a JSON `null` masquerade as an empty array, slip past the "not a JSON array" check, and reach jsonc-parser's `modify(text, [-1], …)` on a `null` root — throwing a raw `Can not add property to parent of type null` Error instead of the documented `WiringConflictError` contract. Every non-array root (`null`, number, string, boolean, object) now aborts with `WiringConflictError`, matching how `installTasksJson` rejects a non-object root. (This was the last JSON/JSONC wiring handler still carrying the coerce-instead-of-reject bug class.)
- **Contradiction detection collapsed same-subject facts from unrelated projects into one bucket.** `detectContradictions` keyed only on `subject` + `scope`, but mem's store is shared across every project, so `subject="package-manager" scope="project"` in project A (value `npm`) and the same subject/scope in project B (value `pnpm`) looked like a live contradiction. On the whole-store paths (`mem review`, `mem epoch --gc`, plain `mem recall`) this meant one project's fact was mislabeled — and, under `epoch --gc`, *persistently superseded* — because an unrelated project chose a different value. The bucket key now includes `scope_root` for non-global scopes (globals still share one bucket), so each project's facts stay independent. The `--hint-format` seam was already immune (it pre-filters to a single root before detection); this fixes every other caller.
- **`mem import --from-json` audit rows weren't written atomically with each fact insert.** A crash between the insert and its audit-log write could leave a fact with no audit trail. Every fact write in the import batch now happens in the same transaction as its audit row.
- **Markdown import let a stray closing fence marker leak fenced content into fact candidates.** A fenced block closed early by a mismatched marker was treated as ending the fence, letting subsequent fenced-block lines be scanned as bullet candidates. Fence tracking now remembers which marker opened the fence and only that marker can close it, per CommonMark/GFM.
- **`--age-days`/`--since-epoch` silently ignored non-numeric input instead of rejecting it**, and a missing/unreadable `mem import --from-md` file exited 2 (internal error) instead of 1 (user error). Both now fail loud with the correct exit code.
- **`mem import --from-json` crashed the whole transaction on an id duplicated within the same import file**, instead of skipping just that fact. Duplicate-within-file ids are now caught during planning and reported as `skipped_error`, matching how a duplicate against the existing store was already handled.
- **`mem import --from-json`'s structural-validation fix (this cycle) had regressed its own anchor-arity exemption**, rejecting multi-word substring anchors that had round-tripped correctly before. A narrower `validateFactFieldsOrThrow` (length/pairing checks only, no anchor-syntax gate) restores the exemption for JSON import while `mem edit`'s CLI-facing validation keeps the anchor-arity check.
- **A crash between a fact write and its audit-log write could leave any command's write with no audit trail**, not just `mem import`: `remember`, `suggest`, `edit`, `forget`, `pin`, `promote`, and `reject` all had the same gap. Every fact-write path now writes its status change and audit row in one transaction.
- **`updateFact`/`setFactStatus`/`deleteFact` bumped the global write epoch even when the target id didn't exist** (a no-op), producing a phantom epoch advance with nothing behind it. The epoch is now only bumped when a row actually changed.
- **`mem epoch --gc`'s contradiction-resolution status change and its audit-log row weren't written atomically**, the same gap already fixed elsewhere this cycle. Extracted a shared `setStatusWithAudit` helper (also now used by `forget`/`pin`/`promote`/`reject`, removing four near-duplicate implementations) so the fix and the dedup happened together.
- **A budget-exhausted anchor verdict could be cached and reused by a later, unbudgeted evaluation of the same anchor**, permanently downgrading a predicate that would otherwise have resolved. Anchor memoization no longer writes a memo entry when the evaluation hit its budget limit.
- **`file-exists`/`file-absent`/`file-contains`/`file-not-contains`/`package-version` followed symlinks pointing outside the project root**, the same class of gap `glob-exists` already guarded against — a symlinked path could affirm or contradict an anchor based on content outside `--root`. All five now refuse a target reached through an out-of-root symlink.
- **`mem recall --hint-format` silently ignored filter/limit options it doesn't support** (e.g. `--kind`, `--limit`) instead of erroring, which could make a caller believe an option took effect when it didn't. Combining `--hint-format` with an unsupported option now errors.
- **JSON import accepted any string as `captured_at`**, not just genuine ISO-8601 timestamps — and the first attempt at this exact validation was itself dead code (it checked the ISO round-trip against nothing, so it never actually rejected anything). Fixed with a real string comparison against the canonical ISO form, the only format this codebase ever produces.
- **`file-newer-than` and `newest-of` still followed symlinks pointing outside the project root**, a carry-over gap left when the other five path-based predicates were fixed earlier this cycle. `newest-of` hard-contradicts if any candidate is a symlink escaping root, rather than silently skipping it (skipping could mask a genuinely newer file outside the sandbox).
- **`mem recall --context-files` silently did nothing when passed without `--hint-format`**, contradicting its own documented requirement. It now errors instead.
- **A stale anchor-error message listed only 4 of the 10 supported anchor predicates**, understating what the CLI actually accepts.
- **Precedence-tied facts that actually agreed on value were force-marked `contested`** just because a clearly-outranked fact in the same tie group disagreed — losing an unambiguous winner to a manufactured ambiguity. Only genuine ties (tied-precedence facts holding different values) are marked `contested` now; a tied group that agrees on value resolves normally, superseding only the facts that actually disagree.
- **`mem init` (Claude Code) crashed with a raw type error instead of the documented conflict-error contract** when a hand-edited `settings.json`'s `SessionStart` hooks array contained a malformed element (`null`, a string, or an object missing `hooks`). Now surfaces the documented conflict error instead of crashing.

## [0.2.0] - 2026-07-13

### Added

- **`mem init <tool>` / `mem uninstall <tool>`** — automates the wiring docs/integrations/*.md previously asked a human to hand-copy, for `claude-code`, `codex`, `copilot-cli`, and `copilot-vscode`. `init` writes each tool's documented config exactly (Claude Code: `SessionStart` hook in `.claude/settings.json` project or `~/.claude/settings.json` user via `--user`, plus `CLAUDE.md`; Codex/Copilot CLI: `AGENTS.md`; Copilot VS Code: `.vscode/tasks.json`, user `keybindings.json`, plus `AGENTS.md`); `uninstall` reverses exactly what `init` wrote and nothing else. `--dry-run` on either command previews every file it would touch without writing. `--all` on `uninstall` removes every tool's wiring in one call (a safe no-op on tools that were never installed).
- Idempotent by construction: re-running `init` upgrades mem's own entries in place rather than duplicating them. `CLAUDE.md` (written only by `claude-code`) uses a single-owner HTML-comment marker pair. `codex`, `copilot-cli`, and `copilot-vscode` all write into the same `AGENTS.md`, so instead of three near-duplicate blocks they share one reference-counted marker (`<!-- token-goat-mem:start tools=<sorted,deduped,csv> -->` / `<!-- token-goat-mem:end -->`) — `init` adds the installing tool to the sorted `tools=` list (creating the block on the first tool, joining it on each subsequent one), and `uninstall` drops it from that list, only removing the block once the last tracked tool uninstalls. JSON/JSONC files (`settings.json` hooks, VS Code `tasks.json`/`keybindings.json`) stamp every object mem writes with an inert `__token_goat_mem` key, which install upgrades/skips and uninstall strips — surviving content drift across mem versions. An unstamped entry already occupying the same identity (hook command, task label, keybinding key) aborts the write with a conflict error instead of duplicating or silently overwriting hand-written config.
- Every write is atomic (temp file + rename), takes a one-time `.bak` snapshot of a pre-existing file before its first write (never overwritten on a later re-init), and retries once against freshly-read content if the file changed underneath the write.
- New dependency: `jsonc-parser` (zero transitive deps), used to edit `tasks.json`/`keybindings.json` via its `modify()`/`applyEdits()` API so a user's existing comments and formatting survive.
- Published to npm; CI (`.github/workflows/publish.yml`) publishes on `v*` tag push or manual dispatch, gated on the full `lint`/`typecheck`/`test`/`build` suite via `prepublishOnly`.

### Fixed

- **Secret screening false-positived on `sourceRef`** — capture's entropy screen was scanning the internal `<resolved path>:<line>` provenance pointer alongside actual fact content. Its generic-token pattern's alphabet includes `/` (needed to catch real base64 secrets, which legitimately contain `/`), so any long forward-slash-delimited path — any Linux/macOS path over ~32 characters, including `mem import --from-md`'s own dedup key — could be blocked as a "high-entropy secret" from directory-name entropy alone, with no secret present. Windows paths never triggered this (`\` isn't in the token alphabet), which is how it stayed latent until Linux CI was wired up. `sourceRef` is no longer screened.
- **`copilot-vscode` wiring tests hardcoded a Windows-only path** — verified against `~/.config/Code/User` (Linux) and `~/Library/Application Support/Code/User` (macOS) in addition to `%AppData%/Roaming/Code/User` (Windows); the installed code itself already branched correctly, only the tests assumed one OS.

## [0.1.0] - 2026-07-13

Initial release: a local-first, correctness-focused long-term memory CLI for AI coding agents (Claude Code, Copilot CLI, Copilot in VS Code, Codex).

### Added

- **Eleven CLI commands** (`mem`, bundled to `dist/token-goat-mem.mjs`): `remember`, `import` (`--from-md`, advisory-only markdown bullet import), `recall`, `list`, `show`, `forget` (soft delete, kept for audit), `pin`, `edit`, `review` (with `--promote`/`--reject` for pending facts, `--summary`/`--section`/`--since-epoch` filters), `epoch` (with `--gc` retention pass: persists contradiction resolutions, prunes superseded facts/sources/audit rows, applies preference decay), and `doctor` (read-only environment/DB health check).
- **SQLite storage** at `~/.mem/mem.db` (override via `TOKEN_GOAT_MEM_HOME`), WAL mode, three tables (`facts`, `sources`, `audit_log` + `meta`), a monotonic write epoch (with a `facts.epoch` column for `--since-epoch` filtering), zero network calls.
- **Anchor-based staleness detection** — nine pure read-only filesystem/git predicates (`file-exists`, `file-absent`, `file-newer-than`, `file-contains`, `file-not-contains`, `newest-of`, `glob-exists`, `git-branch-is`, `git-tracked`) evaluated per recall with three-valued verdicts: `affirmed` / `unverified` / `contradicted`. Only `affirmed` is ground-truth eligible; contradicted facts are excluded from recall and routed to `mem review`. No shell-out (git predicates read `.git/HEAD` and `.git/index` directly), bounded I/O, paths confined to `--root`.
- **Deterministic contradiction resolution** — `subject`+`value` keying; same subject + scope with a different value marks the loser `superseded` (newer + higher-provenance wins), or `contested` and withheld from ground truth when genuinely ambiguous.
- **Secret screening on capture** — named secret patterns plus a generic high-entropy screen; refused facts name a `.mem/allowlist` escape hatch. Suggested (derived) capture, including markdown import, exists as a library seam that can only ever store `pending` facts.
- **BM25 recall with a correctness gate** — relevance ranking, then freshness re-validation, trust filtering, and contradiction/contested exclusion. `--stable` forces deterministic id-sorted output when reproducible ordering matters more than relevance/recency. `--hint-style terse` trims the CTA and shortens kind labels for space-constrained callers. An embedding backend is an injectable seam; no concrete backend ships in v1 (BM25-only in practice).
- **`mem import --from-md <path>`** — advisory-only import: parses a markdown file (CLAUDE.md-style) for bullet-list lines that look like preference/decision-shaped statements and stores each as a **`pending`, `source_type: "derived"`** fact through the same `captureSuggested` trust path as any other suggested candidate — no code path writes `active`, and there is no bulk-promote shortcut; every imported fact still requires an explicit `mem review --promote <id>`. Bullets nested under an obviously structural heading (e.g. `Architecture`, `File Structure`) are skipped. Provenance (`<absolute file path>:<line>`) is recorded in the fact's `source_ref` field. `--dry-run` reports candidates without writing. Re-importing the same file skips bullets already imported at the same `source_ref` + text.
- **Token-goat seam** — `mem recall --hint-format --root <project-root>` emits the `TGMEM/2` wire format by default: per-fact `display` strings carry no per-line follow-up CTA; instead one shared footer line (`footer  mem show <id> for detail; mem review to resolve contested/pending`) is appended once, when at least one fact line was emitted. `TGMEM/1` (the original per-line-CTA, no-footer format) remains fully supported via `HintFormatOptions.protocolVersion: 1` on the programmatic seam (`buildHintFormat()`); the CLI itself always emits the current default. The seam is one-directional (Mem reads nothing from token-goat), stateless, and self-caveating.
- **Cheap polling via `mem epoch`** — a monotonic integer bumped by every write and left untouched otherwise, so a host tool can skip a full `mem recall` when nothing changed. Plain `mem epoch` never mutates state.
- **Test suite** — 232 vitest tests including fast I/O-free structural guards (`npm run test:guards`) and end-to-end tests against the shipped bundle, isolated from real user data via `TOKEN_GOAT_MEM_HOME`.
- **Docs** — README with a verified copy-paste walkthrough, integration guides for Claude Code / Copilot CLI / Copilot in VS Code / Codex, `AGENTS.md` + `CLAUDE.md`, `SECURITY.md`, `CONTRIBUTING.md`.
