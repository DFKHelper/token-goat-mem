# GitHub Copilot + Mem in VS Code

Use Mem to store durable project facts and preferences that survive VS Code sessions. Recall output lands in the integrated terminal, where Copilot Chat can pick it up as context.

## Quick start: `mem init copilot-vscode`

Wires the `tasks.json`, user `keybindings.json`, and `AGENTS.md` snippets documented below in one command:

```bash
mem init copilot-vscode --root .        # writes .vscode/tasks.json, ~/…/Code/User/keybindings.json, AGENTS.md
mem init copilot-vscode --user          # writes only ~/…/Code/User/keybindings.json (no tasks.json, no AGENTS.md)
mem init copilot-vscode --dry-run       # preview without touching disk
```

Safe to re-run: mem's own tasks/keybinding entries and `AGENTS.md` block are upgraded in place, never duplicated, and a pre-existing hand-written task/keybinding with the same label/key aborts the write with a conflict error instead of being overwritten. `--user` writes only the user-level `keybindings.json`, since the tasks file and the `AGENTS.md` block are project artifacts and `--user` has nowhere project-scoped to put them. `mem uninstall copilot-vscode` removes exactly those entries, preserving any other tasks/keybindings you've added. The rest of this doc is what `mem init copilot-vscode` writes, if you'd rather do it by hand.

The user-level `keybindings.json` is shared by every project and by `--user`: each mem entry records which installs own it, and `mem uninstall copilot-vscode` removes the entries only when the last owner uninstalls. A project directory deleted without uninstalling keeps its claim, so run `mem uninstall copilot-vscode --root <that dir>` (or edit the entries' `__token_goat_mem` list) to release it.

## Shell invocation

The simplest pattern. Open the VS Code terminal and invoke Mem directly. `--kind` is required on every `remember`:

```bash
# Store a preference
mem remember "project uses pnpm, not npm" --kind preference --scope project --root .

# Store a decision with a staleness anchor
mem remember "auth service owns all database migrations" \
  --kind decision \
  --subject db-migrations \
  --value auth-service \
  --scope project --root . \
  --anchor 'file-exists src/auth/migrations.ts'

# Recall facts before starting a session (--hint-format ignores --kind/--scope filters;
# it always returns every in-scope kind under its own per-kind caps)
mem recall --hint-format --root .
```

No special setup required.

## VS Code tasks

Add Mem commands to `.vscode/tasks.json` for quick access (**Terminal > Run Task**):

```json
{
  "version": "2.0.0",
  "tasks": [
    {
      "label": "Mem: Recall project facts",
      "type": "shell",
      "command": "mem",
      "args": ["recall", "--hint-format", "--root", "${workspaceFolder}"],
      "presentation": { "reveal": "always" }
    },
    {
      "label": "Mem: Remember a preference",
      "type": "shell",
      "command": "mem",
      "args": ["remember", "${input:factText}", "--kind", "preference", "--scope", "project", "--root", "${workspaceFolder}"],
      "presentation": { "reveal": "always" }
    },
    {
      "label": "Mem: Review facts",
      "type": "shell",
      "command": "mem",
      "args": ["review", "--root", "${workspaceFolder}"],
      "presentation": { "reveal": "always" }
    }
  ],
  "inputs": [
    {
      "id": "factText",
      "type": "promptString",
      "description": "Fact to remember"
    }
  ]
}
```

## Keybindings for quick memory

Add to `keybindings.json` (Command Palette > "Preferences: Open Keyboard Shortcuts (JSON)"):

```json
[
  {
    "key": "ctrl+k m",
    "command": "workbench.action.terminal.sendSequence",
    "args": { "text": "mem recall --hint-format --root .\u000d" }
  },
  {
    "key": "ctrl+k r",
    "command": "workbench.action.terminal.sendSequence",
    "args": { "text": "mem remember \"\" --kind preference " }
  }
]
```

- **Ctrl+K M** — runs recall immediately (the trailing `\u000d` is Enter)
- **Ctrl+K R** — types a `mem remember` skeleton into the terminal for you to complete

These are chords: press `Ctrl+K`, release, then the second key. `Ctrl+K` is VS Code's conventional prefix for extension bindings, so a chord collides with far less than a plain `Ctrl+Shift+<key>` would. Versions before 0.2.4 bound `Ctrl+Shift+M` and `Ctrl+Shift+N` directly, which shadowed the built-in View: Problems and New Window -- a later entry in `keybindings.json` wins, so those defaults silently stopped working. `mem init` replaces the old pair on its next run.

## How Copilot sees memory hints

Run `mem recall --hint-format` in the integrated terminal, then reference the output in Copilot Chat (select it, or use Copilot's terminal-context affordances):

```
$ mem recall --hint-format --root .
TGMEM/2
pref  fresh=affirmed  id=7ac43f22-...  display="stored pref (verify): pnpm is the package manager"
footer  mem show <id> for detail
```

Then in chat:

> **You:** Based on the memory I just recalled, add a dependency to package.json
>
> **Copilot:** The recalled preference says the project uses pnpm, so: `pnpm add ...`

Each `display` string embeds its own trust caveat ("verify", "unverified", "contradicted, excluded"), so Copilot knows how much weight to give it.

## AGENTS.md compliance

Copilot's agent mode reads a workspace `AGENTS.md`. Document Mem there so agents discover it without extra configuration:

```markdown
## Memory

token-goat-mem is installed (`mem` on PATH).

- At the start of a task, run `mem recall --hint-format --root .` and treat
  each returned line's `display` string as a prior fact, honoring its
  embedded trust caveat.
- Do not wait to be asked to run `mem remember` — when the user says things
  like "remember that...", "always...", "from now on...", "never...",
  "don't...", or otherwise reaches a durable preference, decision, or
  correction, persist it yourself, right then:
  `mem remember "<short fact>" --kind preference|decision|fact|correction
  --scope project --root .`. Use --subject/--value for anything that can be
  contradicted later.
- Add `--why "<reason>"` to a decision or correction so a later session
  reads the reason before relitigating it.
- Add `--anchor "<predicate> <args>"` when a fact can be re-verified later
  instead of staying caveated forever, e.g.
  `--anchor "file-exists pnpm-lock.yaml"`. Predicates: file-exists,
  file-absent, file-newer-than, file-contains, file-not-contains, glob-exists,
  git-branch-is, git-tracked, package-version, valid-until, newest-of. The
  anchor path must stay inside --root (no "..", no absolute path).
- Pass your own host name on `mem remember` and `mem suggest` so the row
  records which tool captured it: `--host <name>`, with <name> one of
  claude-code, codex, copilot-cli, copilot-vscode, copilot-visual-studio, copilot-jetbrains, opencode. Use the one that is you; an unknown name stores
  nothing.
```

No extension needed. The CLI is a standard tool like `npm` or `git`. If Codex or Copilot CLI have already run `mem init` against the same `AGENTS.md`, `mem init copilot-vscode` joins their same shared "## Memory" block instead of adding a duplicate one — all three tools' installs are tracked by one reference-counted marker, so the file never ends up with more than one "## Memory" section. `mem uninstall copilot-vscode` drops copilot-vscode from that tracking list; the block stays in place until the last tracked tool uninstalls.

## Workflow example

1. **Start session** — open VS Code
2. **Recall facts** — Ctrl+K M (or Run Task > "Mem: Recall project facts")
3. **Chat with Copilot** — reference the recalled facts from the terminal
4. **Discover a new preference** — store it: `mem remember "no default exports in barrel files" --kind preference` (Ctrl+K R, complete it)
5. **Next session** — repeat step 2; Copilot has continuity

## Fail-open: what happens if Mem is missing

If `mem` is not on PATH, the terminal shows a command-not-found error and Copilot proceeds without memory hints — no fallback penalty. Verify the install with `mem --version` and `mem epoch`.

## See also

- `mem --help` — full CLI reference
- `README.md` — anchor predicates and the token-goat seam
- `docs/integrations/copilot-cli.md` — the same patterns for Copilot CLI
