# Cleanup

## Cleanup policy and guard configuration

Inspect the effective layered configuration before assuming a cleanup policy,
delete mode, or pre-tool guard setting:

```sh
brot config view --show-origin -o json
brot config validate -o json
```

`config view -o json` returns `config.clean.policy`, `config.delete.mode`,
`config.delete.mode_by_type`, `config.guard.mode`, and
`config.origins["<key>"].{layer,path}`.

### Stored `[clean] policy`

Policies are ordered from strictest to most autonomous:
`confirm-each` < `confirm-batch` < `auto-low-risk` < `auto` (default) < `direct`.
A project config (`.brot/brot_config.toml`) may tighten the policy but never
loosen it past the effective user/system/default layer (`BROT203`).

| Policy | When user confirmation is required | How to run after user approves |
|---|---|---|
| `confirm-each` | Every object individually | Show `--dry-run`, get approval per object, run one object per command with `--on-behalf-of user --yes` |
| `confirm-batch` | Once for the whole run/batch | Show `--dry-run` for the batch, get one approval, run with `--on-behalf-of user --yes` |
| `auto-low-risk` | Any `soft-risk` item (overridable refusal or `--mode hard`); `low` items proceed autonomously | For `soft-risk`: show `--dry-run`, get approval, run with `--on-behalf-of user --yes` |
| `auto` (default) | Not required for non-TTY clean plans when checks pass (or overrides are approved) | Run normally; report every clean, mode, restore command, and accepted soft risk |
| `direct` | Promptless even on a TTY when checks pass (or overrides are approved) | Run normally; hard stops still apply and are never bypassed |

Never pass `--on-behalf-of user` unless the user explicitly approved that
cleanup in this session.

### Pre-tool raw-delete guard (`[guard] mode`)

`[guard] mode` is `"off"` (default), `"warn"`, or `"block"`. A project config
may tighten it (`off` → `warn` → `block`) but never weaken it (`BROT203`). When
`warn` or `block` is active, `brot hook <harness> pre-tool` inspects raw shell
deletes (`rm`, `rmdir`, `unlink`, `git worktree remove`, `git branch -d/-D`,
`gh pr close`) targeting tracked objects or deny-listed paths and either warns
or blocks the tool call, pointing to `brot object clean <ids>`.

## The sequence

1. **Plan.** Run `brot object clean <obj> --dry-run` (or `-o json`). It prints
   `effective_policy`, `risk_class` (`low`, `soft-risk`, `hard-stop`), `mode`,
   the paths/refs touched, `restore_command`, `preserved_branch` (for PRs), and
   every refusal with its key and `risk_class` (for example
   `BROT504:dirty-tree`). It changes nothing. On brot 0.10+, effect lines read
   in plain language (for example `effect: move to quarantine`,
   `effect: record as cleaned`); JSON keeps the raw effect names. A refusal line ends with a hint
   naming `--force-agent`: that hint is not permission to use it.
2. **Confirm when required.** If `effective_policy` is `confirm-each`,
   `confirm-batch`, or `auto-low-risk` with `risk_class == "soft-risk"`, show
   the user the `--dry-run` plan, risks, and available modes for each object,
   and wait for explicit approval.
3. **Clean.** Run `brot object clean <obj>` with the chosen `--mode` (if
   overriding the effective default). Add `--on-behalf-of user --yes` only
   after the user approved (and one object per command under `confirm-each`).
4. **Report.** Name each object cleaned, its `mode`, `effective_policy`, every
   soft risk accepted, `preserved_branch` (for PRs), and the exact restore
   command (`brot object restore <obj>`) for anything soft-deleted.

## Modes by object type (`[delete.mode-by-type]` and `--mode`)

| Type | Soft modes (`low` risk when checks pass) | Hard mode (`soft-risk`) | Undo / notes |
|---|---|---|---|
| `file`, `directory` | `quarantine` (default), `trash` (macOS Trash) | `hard` (deleted outright after verified capture) | `quarantine`: `brot object restore <obj>`; `trash`: restore from Trash; `hard`: none |
| `worktree` | `archive` (HEAD backup ref + staged/unstaged binary patches + untracked files (except ignored ones) and symlinks in central quarantine, status `quarantined`). Git-ignored files (for example `.env`) are not archived: the clean deletes them with the worktree and restore cannot bring them back. The dry run lists each as `ignored, deleted`; report every one to the user before cleaning | `hard` (removes worktree with no backup ref or archive) | `archive`: `brot object restore <obj>` (live worktrees only; stale entries refuse `BROT503`). Without `--mode` or `[delete.mode-by-type].worktree`, default clean pins HEAD under `refs/brot/backup/` and prints a `git worktree add` undo line |
| local `branch` | `backup-ref` (default; deletes `refs/heads/<name>` while retaining `refs/brot/backup/<id>/<n>`) | `hard` (deletes without backup ref) | `backup-ref`: `brot object restore <obj>`; `hard`: none |
| remote `branch` | — (print-only leased push; `--mode` is rejected with `BROT201`) | — | User runs printed `git push --force-with-lease=…` then `brot object mark-cleaned <obj>`; no backup ref |
| `pr` | `close` (sole valid mode; runs `gh pr close` without `--delete-branch`) | — | Preserves remote head branch and records `preserved_branch` in JSON and action log |
| `cloud` | — (never deleted by `brot`; prints stored delete command) | — | Irreversible (never describe as reversible); user runs printed command then `brot object mark-cleaned <obj>` |

A project config (`.brot/brot_config.toml`) may set soft modes in
`[delete.mode-by-type]` (`quarantine`, `trash`, `archive`, `backup-ref`,
`close`) and cannot set `hard` (`BROT203`). Always read `mode` from the
`--dry-run` plan rather than assuming it.

Decide by error **code** and JSON **fields** (`code`, `outcome`, `kind`,
`risk_class`), not by message text. The one exception is choosing between the
documented `BROT502` cases below, where the message tells them apart.

## Restoring soft-deleted objects

```sh
brot object restore <obj>
```

`brot object restore <obj>` restores:

- **quarantined files and directories** back to their original path;
- **archived worktrees** (`--mode archive`): recreates the worktree via
  `git worktree add`, restores private refs, reapplies staged and unstaged
  patches, restores untracked files (preserving permissions) and symlinks, and
  removes the archive directory;
- **backed-up local branches** (`--mode backup-ref`): atomically recreates
  `refs/heads/<name>` from its retained `refs/brot/backup/<id>/<n>` ref.

Restore refuses with `BROT507` if the target path is already occupied / parent
directory is missing or the local branch already exists, and `BROT509` if the
backup ref or archive fails verification.

## Refusals

| Kind (`risk_class`) | What it means | What you do |
|---|---|---|
| Overridable refusal (`soft-risk`) | A type check or sanity check failed: for example uncommitted files, unpushed commits, an unmerged branch, an escaping symlink, or a stale blocker answer | Show it to the user with the exact command that clears it: `brot object clean <obj> --force --override <key>` for the user to run at a terminal |
| Hard stop (`hard-stop`) | A locked worktree, hidden changes, an operation in progress, a checked-out branch, an unborn HEAD, a partial clone | Never bypassed under any policy (even `direct`). Report the reason verbatim and the step that clears it (for example "finish or abort the rebase"). Stop |
| Deny list (`BROT505`, `hard-stop`) | A protected path: a mount point, a brot-owned path, a worktree below the root | Final. Report it. Show no force command |
| Not cleanable (`BROT503`) | Open blockers, needs validation, pinned `keep`, already cleaned, already recorded as gone (`<id> is recorded as gone; nothing to clean`; hint: register it again if it is back on disk), a worktree git no longer lists (`<id> is gone and git no longer lists it`), or stale worktree entry with `--mode archive`. On brot 0.10+, one refusal names every gate at once (blocker and validation together, e.g. `…; it also needs validation: run 'brot object validate <id>'`) | Resolve every named cause first (validate, resolve the blocker, switch mode, register it again, or ask the user) |
| Stale state (`BROT502`, exit 5) | The target changed between planning and cleaning. Nothing destructive happened. See the cases below | Never retry blindly: the target may have reappeared. Act per the case below |

`BROT502` cases, told apart by message:

| Message contains | What you do |
|---|---|
| `…; recorded as gone; there is nothing left to clean` | Report that the target was already gone and brot recorded it. Nothing to restore. Do not retry |
| `…; a clean would record it as gone; nothing was written` (dry run) | Report it. A real clean will only record it as gone |
| `…; corrected, run the clean again` | brot corrected its record and the target still exists to clean. Run `--dry-run` again, re-apply `[clean] policy` consent, then clean |
| `…; dry run: nothing was written` | A dry run saw a correction but does not write it, so repeating the dry run returns the same `BROT502`. Run `brot doctor --fix` (it corrects brot's records and deletes nothing), then run the dry run again to see the corrected plan |
| `…; its existence changed while it was checked; nothing was written; check what is at its path, then run a dry run again` | Look at the path, tell the user, then start again from a dry run |
| any other text containing `nothing was written` (for example `its existence cannot be confirmed`) | Report it to the user. Do not retry |

In a batch clean, a vanished object is a row
(`{"code":"BROT502","outcome":"refused",…}`), not an envelope, and the batch
exits 1. With `--fail-fast`, the batch stops at that object and exits with its
code's exit status (5 for `BROT502`).

**`--force-agent`** clears overridable refusals without a terminal. Use it only
when the user explicitly asks you to, and pass their request as `--reason`:

```sh
brot object clean <obj> --force-agent --override BROT504:dirty-tree \
  --reason "user: 'yes, delete the worktree, the changes are scratch'"
```

## Orphaned objects

Objects whose session died show as orphaned. Never clean one before adopting it.
Ask the user first, then adopt one object or a whole session's objects:

```sh
brot object adopt <obj>
brot session adopt <ses>
```

## Cleaned outside brot

If something was already removed by other means, record it with
`brot object mark-cleaned <obj> --note "…"`. `brot` checks that it is really
gone and refuses when it still exists.

## Purging

Quarantined items and archived worktrees are kept until a human purges them.
Never run `brot quarantine purge` unless the user asks. `brot quarantine list`
shows what is held.
