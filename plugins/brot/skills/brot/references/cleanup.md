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

### Pre-tool raw-delete guard (`[guard] mode`) and non-blocking auto-close capture (`[close]`)

`[guard] mode` is `"off"` (default), `"warn"`, or `"block"`. A project config
may tighten it (`off` → `warn` → `block`) but never weaken it (`BROT203`). When
`warn` or `block` is active, `brot hook <harness> pre-tool` inspects raw shell
deletes (`rm`, `rmdir`, `unlink`, `git worktree remove`, `git branch -d/-D`,
`gh pr close`, etc.) targeting tracked objects or deny-listed paths and either
warns or blocks the tool call, pointing to `brot object clean <ids>`.

Independently of `[guard]`, on installations reporting the `auto-close-capture`
capability in `brot --version -o json`, **`[close]`** (`enabled = true` by
default; `user`/`system`-only) runs on `PostToolUse` and never blocks
execution (without that capability, external deletions leave stale records). When a
recognized delete, close, or merge tool call succeeds (`X101`–`X305` plus
user-defined `UX001`–`UX999`, including plain `gh pr merge` without
`--delete-branch`, excluding queued `--auto`/`--merge-queue` merges), `brot`
marks matching **already-tracked** objects `cleaned` with hook provenance
(`action = clean-hook`, nested CLI JSON `close.verified = "verified"` after
local disk/git absence confirmation or `"unverified"` for zero-network
remote/PR/custom closes, `close.rule`, `close.prior_status`, and
`close.bypass`). If an out-of-band close bypassed `keep`, open blockers
(`blocked`), unclaimed `cleaning`, or tampered with a live `quarantined` item,
reality still wins and `brot` records `close.bypass = true` +
`close.prior_status` as eval evidence (`brot object list --bypassed`,
`brot object list --unverified-close`). Claimed `cleaning` objects are left
intact for the active clean or `brot doctor --fix` claim recovery.

### Reconciliation and SLA reporting (`brot reconcile`, `[reconcile]`)

`brot reconcile` synchronizes registry state to reality in three passes. By
default it covers the calling session's scope (or the whole machine when no
session is set, or with `--all`). Use `--dry-run` (read-only; never creates or
migrates SQLite) to preview before applying writes, and `--local-only` or
`--network` to override `[reconcile] network` for one run:

1. **One-shot close verification (`--verify-only`):** Checks `unverified`
   remote/PR/local hook closes. Manual runs check all eligible `unverified`
   rows in scope immediately; background runs apply `[reconcile] verify-after`
   (`1m`) and `verify-window` (`24h`). Confirmed closes are stamped `verified`
   forever (`action = reconcile-verify`); false closes (still open) clear
   `close` metadata, re-derive status via the standard state machine (preserving
   `keep`, re-applying current open blockers as `blocked`, restoring `ready` or
   `active`, and restoring `needs_validation` — inspect `restored_status` in the
   report), and log `action = reconcile-reopen` (`false_close = true`).
   Inconclusive/offline probes stay `unverified` and can be retried later.
   `custom` and `cloud` objects are skipped by automated verification; verify
   them explicitly by hand.
2. **Stale-open reconciliation (`--open-only`):** Checks outstanding objects
   (`active`, `ready`, `blocked`, `keep`). Manual runs check all matching open
   items in scope; background runs follow split cadences (`local-interval = "6h"`
   vs user/system-only `network = true` with `network-interval = "24h"`), shared
   under `max-network-checks = 50`. Vanished local/remote items become `gone`
   and merged/closed PRs become `cleaned` (`action = reconcile`, recording
   `close.bypass = true` if `keep` or open blockers were bypassed); `custom`
   objects and cloud `--check-command` programs are never run by `reconcile`.
3. **Configurable SLA queries (`--older-than <dur>`, `--past-sla`):** Evaluates
   `[reconcile] sla` (`14d` default) and optional `[reconcile.sla-by-type]`
   overrides (`file`, `directory`, `worktree`, `branch`, `remote-branch`, `pr`,
   `cloud`, `custom`; project configs may tighten SLAs shorter only, `BROT203`
   on loosening or runner/network overrides). On `brot reconcile`, `--older-than`
   filters both Pass 2 open-object reconciliation and the Pass 3 age report,
   while `--past-sla` filters only the Pass 3 report (neither restricts Pass 1);
   use `brot reconcile --dry-run` or `brot object list --older-than` / `--past-sla`
   for reporting-only queries. Note that completing eligible CLI commands
   (including `brot object list`) can opportunistically trigger detached
   background reconcile (`[reconcile] mode = "background"`, default) or
   auto-purge (`[delete] auto-purge = "background"`) — or emit one `stderr`
   reminder under `mode = "notify"` when stderr is a TTY (or
   `notify-when-non-tty = true`, suppressed by `-q`); set `mode = "off"` /
   `auto-purge = "off"` in user config to suppress background jobs. `brot doctor`
   also surfaces a machine-wide read-only `reconcile` summary without extra
   network calls.

> For an `unverified` PR or remote-branch hook close (`close.verified = "unverified"`),
> use `brot reconcile --verify-only` instead of `brot object mark-cleaned` so
> verification and bypass metadata are preserved.

## The sequence

1. **Plan.** Run `brot object clean <obj> --dry-run` (or
   `brot object clean <obj> --dry-run -o json` — always keep `--dry-run` when
   planning; `-o json` alone executes cleanup!). It prints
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
| `worktree` | `archive` (default for live worktrees: HEAD backup ref + staged/unstaged binary patches + untracked files except ignored ones and symlinks in central quarantine, status `quarantined`; stale entries fall back automatically to `backup-ref`, while explicit `--mode archive` refuses stale entries) or `backup-ref` (lightweight HEAD backup ref). Git-ignored files (for example `.env`) are not archived: the clean deletes them with the worktree and restore cannot bring them back. The dry run lists each as `ignored, deleted`; report every one to the user before cleaning | `hard` (removes worktree with no backup ref or archive) | `archive`: `brot object restore <obj>` (live worktrees only); `backup-ref`: `brot object restore <obj>` |
| local `branch` | `backup-ref` (default; deletes `refs/heads/<name>` while retaining `refs/brot/backup/<id>/<n>`) | `hard` (deletes without backup ref) | `backup-ref`: `brot object restore <obj>`; `hard`: none |
| remote `branch` | `backup-ref` (GitHub default; saves `refs/brot/backup/<id>/<n>` and runs a leased remote delete), `print` (non-GitHub default; prints leased push command for human execution) | `hard` (leased remote delete without backup ref) | `backup-ref`: `brot object restore <obj>`; use `--mode print` when human execution is required |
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

Inspect `brot object view <obj>` first: if a post-tool hook already recorded
`status = cleaned` with `close` metadata (`close.rule` / `close.bypass` /
`close.verified`), do **not** run `brot object mark-cleaned <obj>`, because
`mark-cleaned` clears hook close metadata and bypass evidence. Only when the
object is still outstanding after external removal, record it with
`brot object mark-cleaned <obj> --note "…"`. `brot` checks existence where
verifiable (refusing if still present) and accepts unverifiable targets with
`verified = unverifiable`.

## Purging

By default, `brot` retains quarantined items and backup refs per
`delete.quarantine-retention` (`14d`) and `delete.quarantine-max-size`
(`10GiB`), and eligible CLI commands opportunistically run background purge
when `delete.auto-purge = "background"` (set `"notify"` or `"off"` in user
config to disable automatic purging). Do not guarantee indefinite retention
without checking `brot config view`, and never run `brot quarantine purge`
yourself unless the user asks. `brot quarantine list` shows what is currently
held.
