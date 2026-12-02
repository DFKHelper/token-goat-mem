# CLAUDE.md

This file provides guidance to Claude Code when working with code in this repository.

## Commands

```bash
npm install                          # Install dependencies
npm run build                        # Build the shipping bundle (dist/token-goat-mem.mjs)
npm test                             # Run all tests (vitest run)
npx vitest run tests/storage.test.ts # Run a single test file
npm run lint                         # Lint (eslint src tests eval)
npm run typecheck                    # Type check (tsc --noEmit on src, then on src + tests + eval via tsconfig.eslint.json)
npm run eval -- --check              # Fail on a ranking regression against eval/expected.json (CI runs it)
npm run eval -- --write-expected     # Regenerate eval/expected.json after an intended ranking change
npm run comments:write               # Join multi-line comments onto one line (the guards tier fails on any)
```

Every comment is a single line: a `/** */` block or a run of `//` lines is joined into one, however long. `tests/guards/single-line-comments.test.ts` enforces it, along with no doc comment stacked on another (a doc stranded above a helper inserted after it).

CI runs `npm run lint`, `npm run typecheck`, and `npm run test:coverage` on push and pull request (across ubuntu-latest and windows-latest, each on Node 22, the supported floor, and Node 24). The gate is the workflow status (`.github/workflows/ci.yml`), which also has a `secrets` job running the same gitleaks scan (`.gitleaks.toml`) as `.githooks/pre-commit`; the `prepare` script points `core.hooksPath` at `.githooks/` on `npm install`, the hook refuses the commit when `gitleaks` is not on `PATH`, and `git commit --no-verify` is never used.

## Architecture

Token-Goat Mem preserves durable conversational knowledge across AI coding sessions. It is a CLI tool (short-lived processes, no daemon) that stores facts in a local SQLite database with staleness detection via read-only filesystem/git anchors.

### Data flow

1. **Explicit capture**: user or agent says "remember that X". Fact is stored `active` after secret screening, or `pending` when eligibility holds it.
2. **Suggested capture** — `captureSuggested` (`src/capture.ts`, surfaced as `mem suggest`) stores candidates in `pending` status, always — no caller can request `active`. Pending facts never auto-promote; `mem review --promote <id>` / `--reject <id>` resolve them, and `mem pin` refuses a pending fact rather than promoting it by a side door.
3. **Staleness detection** — anchors are pure read-only predicates (file-newer-than, glob match, git-tracked) evaluated against an explicit `--root`. Three-valued verdict: `affirmed` (predicate confirms), `unverified` (can't confirm or deny), `contradicted` (predicate denies). Only `affirmed` surfaces as ground truth.
4. **Contradiction resolution**: deterministic `subject`+`value` keying. Two live facts (a held row, per `eligibilityOf`, takes no part), same subject + scope, different value = mark loser `superseded`, prefer higher provenance first, then newer. If genuinely ambiguous, mark `contested` and withhold from ground-truth surfacing. At recall, a narrower-scope in-scope fact overrides a broader same-subject fact with a different value (withheld from that recall only, never superseded).
5. **Recall** — BM25 ranking for relevance (`src/embeddings.ts` adds a dense rank list fused by RRF when `TOKEN_GOAT_MEM_EMBED_URL` + `TOKEN_GOAT_MEM_EMBED_MODEL` point at an OpenAI-compatible endpoint; unset, retrieval is BM25-only), then correctness gate (freshness re-validation, trust filtering, contradiction/contested exclusion). Output annotated with kind, trust level, freshness verdict, and date.

### Storage

- **facts** table — the primary store. Columns: id, text, kind, subject, value, scope, scope_root, source_type, source_ref, captured_at, anchor, status, confidence, embedding, approval (granted only by `approveFact`; cleared by an approval-bearing edit and by `mem restore`).
- **sources** table — schema, storage API (`insertSource`/`listSourcesForFact`/`deleteSourcesOlderThan`), `mem show --json` surfacing, and gc pruning all exist and are tested. Fed from exactly two capture paths where the raw material is genuinely larger than the fact -- `mem scan-session` (excerpt = the whole user turn) and `mem import --from-md` (excerpt = `<path>:<line>: <raw bullet line>`, with a wrapped bullet's continuation lines joined on with single spaces) -- each writing its source row in the same transaction as the fact. `mem remember`/`mem suggest <text>` never write one: there the caller's text is the fact, so a source row would just echo it back. Excerpts are secret-screened before storage and truncated to `MAX_SOURCE_EXCERPT_LENGTH` around the fact's own sentence, not from the head (`capture.ts`'s `buildScreenedExcerpt`), so the stored excerpt always contains the statement it evidences; a screened-positive excerpt is dropped and the fact is still captured. Never the full source content.
- SQLite WAL mode for durability. Short-lived CLI processes + transactional single-writer, with a 30 s busy timeout (`BUSY_TIMEOUT_MS` in `src/db.ts`) so a writer queued behind another mem process waits instead of failing with `SQLITE_BUSY`.
- **Backups** (`src/backup.ts`) — `openDb` snapshots an existing store into `resolveBackupDir()` (`~/.mem-backups`, outside the mem home) at most daily when changed -- only the open that creates `.auto-snapshot.claim` takes it -- and before a migration unless that store state already has a `pre-migration` copy; it never throws, and names each snapshot for the epoch read from the finished copy. `mem backup`/`mem restore` live in `src/backupCommands.ts`; the restore engine is `src/restore.ts` (stage a private copy, validate and migrate it, then swap rows in one immediate transaction on the live connection, retrying if the epoch or SQLite's `data_version` moved after the `pre-restore` snapshot; a live store that is not a readable database is first moved aside to `mem.db.unreadable-<timestamp>` and replaced by a fresh one, which the command output names). Every open it makes passes `autoSnapshot: false` (`OpenDbOptions`) so pruning never deletes the snapshot being restored. Tests point `TOKEN_GOAT_MEM_BACKUP_DIR` into their temp dir.

### Testing

Test setup via `tests/setup/` points to an isolated temp `TOKEN_GOAT_MEM_HOME` so tests never touch a real `~/.mem`. All end-to-end tests exercise the real DB and wiring, not mocks. A command with no E2E test coverage fails the gate by design.

### Tool wiring (`mem init` / `mem uninstall`)

`src/wiring.ts` installs/removes mem's integration block in a coding tool's own config (CLAUDE.md, AGENTS.md, `~/.claude/settings.json`, etc.) for a supported tool name. Install is atomic (temp file + rename) and takes a one-time `<file>.token-goat-mem.bak` snapshot of any pre-existing file before its first write; `*.token-goat-mem.bak` is gitignored in this repository only -- a target project has no reason of its own to ignore it, so `mem init --help` tells the user to add the pattern there. `mem uninstall` never takes a backup (there is nothing pre-existing to snapshot on the way out) and deletes a file whose entire content was mem's rather than leaving it empty; otherwise it reverses only what `mem init` wrote, via reference-counted markers, so it does not clobber unrelated edits to the same file.

`scripts/postinstall.mjs` (the package's npm `postinstall`, shipped in `files`) runs the installed bundle's `mem init claude-code --user` on a global install or upgrade only (`npm_config_global` or, for npm 11's `--location=global`, `npm_config_location`), keeps the PATH pre-flight (no `--force`), always exits 0, kills the init after `TOKEN_GOAT_MEM_POSTINSTALL_TIMEOUT_MS` (default 120000), and is skipped with `TOKEN_GOAT_MEM_SKIP_HOOKS=1` (or `true`, any case) or when the process uid is not the home directory's owner (POSIX; `sudo npm i -g`). npm-only: pnpm/yarn/bun and `--ignore-scripts` never run it. Its tests (`tests/postinstall.test.ts`) point `HOME`/`USERPROFILE` at a temp dir and share the fake `mem` shims in `tests/support/fakeMem.ts`.

### Token-goat integration

One-directional, pull-based, stateless. `token-goat` reads `mem epoch` (cache invalidation) and does not consume the `TGMEM/2` recall seam today; that seam is published for host tools, and the consumer that exists is mem itself -- `mem init claude-code` installs hooks running `mem recall --hint-format` on `SessionStart` and `UserPromptSubmit`. Returns self-caveating `display` strings the host surfaces verbatim. Fail-open if binary missing, timeout, or parse error. No shared state, no caching of results (live call = fresh freshness verdicts + instant forget/edit reflection).

### Reference

Shared agent conventions (commands, data model, integration seam) live in [AGENTS.md](AGENTS.md); this file adds only Claude-Code-specific guidance. For full design reasoning, adversarial review findings, and open questions, consult the memory-companion design plan (kept outside this repository).

<!-- token-goat-mem:claude-code:start -->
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

When a fact you recalled actually informed the work, mark it: a recall's
footer line carries a `mem used ... --session-id ...` invocation naming every
fact that recall surfaced and the session it logged under. Those ids are
candidates, not a verdict: run it with only the ids that actually informed the
work (and the same --session-id), not the whole list. Recall ranks partly on
this signal, and nothing else produces it.
<!-- token-goat-mem:claude-code:end -->
