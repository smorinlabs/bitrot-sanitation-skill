# Registration and status

## What the hooks register on their own

When the plugin's hooks run, `brot` registers, from each shell command:

- worktrees (`git worktree add`);
- branches (`git checkout -b`, `git switch -c`, `git branch <name>`);
- pull requests (`gh pr create`), except on Antigravity where `PostToolUse` omits
  command stdout (register PRs created in Antigravity by hand).

New files created outside any git work tree register automatically on Claude
Code (its `Write` tool), Borg One (its `Write` tool when `file_created` is
`true`), Antigravity (`write_file` without `Overwrite`/`Append`, and
`write_to_file` without `Overwrite`), and DeepSeek Harness (`write` create and
`str_replace_editor` create; harness paths such as `~/.gemini`, `~/.opencode`,
`~/.local/state/opencode`, `~/.pi`, and `~/.dsh` are excluded by default).
Files created inside a git work tree, Muse, OpenCode, and Pi file writes, Codex
`apply_patch`, Borg One `Write` overwrites, DeepSeek Harness `write` updates,
and Antigravity overwrites or appends register nothing: register those files by
hand when they matter.

Explicit `brot` commands in the agent shell attribute automatically to the
current session through each harness's environment variable
(`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `MUSE_SESSION_ID`,
`OPENCODE_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`, or `BORG1_SESSION_ID` /
`PI_SESSION_ID` / `DSH_SESSION_ID` on `brot` builds with native
`borg1`/`pi`/`deepseek-harness` support, post-`0.10.0`; on `brot <= 0.10.0` in
Borg One, Pi, or DeepSeek Harness, export
`export BROT_SESSION="other:$BORG1_SESSION_ID"` /
`export BROT_SESSION="other:$PI_SESSION_ID"` /
`export BROT_SESSION="other:$DSH_SESSION_ID"` in a persistent shell, or pass
`--session other:<id>` on each command).

A hook registration is marked "needs validation" until someone confirms it
(`brot object validate <obj>`). `brot blocker list` (JSON `needs_validation[]`) labels these objects. Recognize
them by `kind: "needs-validation"`, not by the label. On brot 0.10+ the label
names the origin; brot 0.9 labels every such object
`auto-detected; verify before cleanup`, whatever its origin:

| Label | Origin |
|---|---|
| `auto-detected; verify before cleanup` | registered by a hook |
| `registered outside any session; verify before cleanup` | unattributed registration |
| `imported; verify before cleanup` | from `brot db import` |
| `needs validation; verify before cleanup` | other rechecks, for example a worktree that reappeared |

Hook context (session-start and post-compact) keeps labelling every such
object `auto-detected; verify before cleanup`, so it may differ from
`brot blocker list`. That is expected.

Unattributed callers (no session in the environment) script through
`--session <id>` of a live session (`brot session list`). Exceptions: setting a
cloud check command needs a human in a terminal, and `brot db import` needs an
agent session or a terminal.

Codex reports no exit status, so a failed
command there may still register an object.

## Registering by hand

Register anything the hooks missed, and anything that is not a shell command or
file write: a cloud resource, a directory made by a tool, a custom object.

```sh
brot object register --type worktree ../repo-topic
brot object register --type branch feat/topic --repo .
brot object register --type pr https://github.com/<owner>/<repo>/pull/<n>
brot object register --type file ./scratch/out.json --note "probe output"
brot object register --type cloud --provider gcp --account <project> \
  --region us-central1 --resource-type run.service --resource-id <name> \
  --delete-command '["gcloud","run","services","delete","<name>","--region","us-central1","--project","<project>"]'
```

Registration is idempotent: registering an object twice adds a second
registration to the same record. Pass `--on-behalf-of user` only when the user
explicitly asked for that action in this session. A cloud delete command is
stored and shown in full, so it must not contain a credential. `brot` prints it
and never runs it.

Registering before creating is expected and legal. On brot 0.10+, registering
a path that does not exist prints on stderr
`warning: <path> does not exist; brot records it as gone when 'brot object clean' or 'brot doctor --fix' finds it missing`
(not when the object is quarantined), and JSON gains `"missing_on_disk": true`.
`-q` silences the warning.

Blockers can be set at registration time:
`--blocked-by-pr <url>`, `--blocked-by-path <path>`, `--blocked-by-object <obj>`.

## Status

- `brot object list` — outstanding objects of this session. `--all` covers the
  whole machine. `--status` and `--type` filter.
- `brot object view <obj>` — registrations, blockers, links, notes, history.
- `brot session list`, `brot session view <ses>` — sessions and their state.
- `brot config view --show-origin -o json`, `brot config validate -o json` —
  effective `[clean] policy`, `[delete.mode-by-type]`, `[guard] mode`, and
  layer validation.

Add `--json` (or `-o json`) when you need to read fields programmatically.
After context compaction (`post-compact` on Claude Code, Codex, Muse,
OpenCode, Pi, and DeepSeek Harness; `SessionStart` with `source: "compact"` on
Borg One), hooks automatically re-inject a bounded summary of tracked objects
and blockers from stored rows.

## Linking sessions

A link between two sessions is recorded by a human only, from a terminal. When
the user says "continue from yesterday's session" or a handoff names a prior
session, give the user the command to run, prefixed with `!` where the harness
supports it:

```sh
brot session link --help    # shows the exact arguments for this brot version
```
