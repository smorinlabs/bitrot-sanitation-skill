---
name: brot
description: "Track what this session creates (worktrees, branches, PRs, files, cloud resources) in the brot registry and clean it up safely through brot's checks. Use when registering an object, recording what blocks its cleanup, checking status or cleanup policy, cleaning up, restoring soft-deleted objects, writing the end-of-session report of outstanding objects, adopting orphaned objects, or linking sessions. Not for general session loose ends such as unpushed commits or zombie jobs (session-loose-ends)."
---

# brot

`brot` is a per-machine registry of the objects coding agents create, with a
cleanup command that checks before it deletes. Hooks and this skill have
distinct jobs:

- **What hooks do (deterministic background plumbing):** Thin harness callbacks
  (`brot hook <harness> <event>` across Claude Code, Codex, Muse, OpenCode,
  Antigravity, Borg One (`borg1`), Pi, and DeepSeek Harness (`dsh`))
  auto-capture supported creations as `needs_validation` (`C101`–`C401` plus
  user-defined `UC001`–`UC999`), non-blockingly auto-close already-tracked
  objects when a delete/close/merge command succeeds on installations reporting
  the `auto-close-capture` capability (`X101`–`X305` plus user-defined
  `UX001`–`UX999`, enabled by default under `[close]` even when `[guard]` is
  off, recording out-of-band bypasses on `keep`/`blocked`/`cleaning`/
  `quarantined`; without `auto-close-capture`, external deletions leave stale
  records), optionally warn or block raw deletes targeting tracked or denied
  items (`G101`–`G306` plus user-defined `UG001`–`UG999`, configurable per rule
  or disabled globally with `[guard] enabled = false`), and keep
  session/subagent lineage and post-compaction reminders alive. Hooks never
  delete anything and skip dynamic, cloud, or harness-unobservable artifacts.
- **What this skill does (judgment and safe cleanup):** Registers what hooks
  miss, validates hook-captured objects, manages blockers and `[clean] policy`,
  runs `--dry-run` checks and reversible clean/restore, adopts orphans safely,
  writes the end-of-session report, and carries on explicitly when hooks are off
  or degraded.

> **NEVER DELETE A TRACKED OBJECT EXCEPT THROUGH `brot object clean`.** No raw
> `rm`, `git worktree remove`, `git branch -D`, `gh pr close` or cloud delete
> for anything `brot` tracks. An object `brot` does not track yet is registered
> first, then cleaned through `brot`.
>
> No exceptions: not "it's only a temp dir", not "brot is slow", not "the user
> said clean up". Violating the letter is violating the spirit: a raw delete
> skips the checks that protect unpushed work.

## First use in a session

1. Run `brot --version -o json`. Missing → tell the user `brot` is not
   installed, give the install command from `references/degraded-modes.md`, and
   stop registering. Do not keep a registry in notes or files.
2. Compare `version` with the range in `../../compat.toml` and check reported
   `capabilities` (`post-compact-context`, `cleanup-policy`,
   `soft-delete-modes`, `pre-tool-guard`, plus newer optional capabilities
   `rule-registry`, `custom-rules`, `auto-close-capture`, and `reconcile`).
   Gate each workflow below on the reported capability rather than version
   numbers alone. Out of range or missing an expected capability → report the
   installed version, range, and capabilities, then continue.
3. Check that hooks are running (`references/degraded-modes.md`, "Are hooks
   running?"). Report a problem once per session per cause.

## Workflow

| The user or the work needs to… | Do | Details |
|---|---|---|
| Track something the hooks missed | `brot object register --type <type> <locator>` | `references/registration.md` |
| Say what must happen before it can go | `brot blocker add <obj> --condition … --ref …` or `--text …` | `references/blockers.md` |
| See what is outstanding | `brot object list`, `brot object view <obj>` | `references/registration.md` |
| Check cleanup policy, delete modes, or guard | `brot config view --show-origin -o json`, `brot config validate -o json` | `references/cleanup.md` |
| Inspect or explain hook capture/close/guard rules *(requires `rule-registry` capability)* | `brot rule list`, `brot rule list --family close`, `brot rule view <code\|full-id>`, `brot rule explain "<cmd>"` *(otherwise use `brot config view --show-origin`)* | `brot rule --help` |
| Audit out-of-band bypasses, unverified closes, or SLA age *(requires `auto-close-capture` / `reconcile`)* | `brot object list --bypassed`, `--unverified-close`, `--older-than <dur>`, `--past-sla` | `references/cleanup.md` |
| Reconcile drifted open items and verify hook closes *(requires `reconcile` capability)* | `brot reconcile --dry-run`, `brot reconcile` (`--local-only`, `--network`, `--verify-only`, `--open-only`, `--all`) | `references/cleanup.md` |
| Clean up | `brot object clean <obj> --dry-run` first, follow `[clean] policy`, then clean | `references/cleanup.md` |
| Restore a soft-deleted object | `brot object restore <obj>` | `references/cleanup.md` |
| Take over a dead session's objects | `brot object adopt <obj>` or `brot session adopt <session>` | `references/cleanup.md` |
| Link to an earlier session | Give the user the `brot session link` command; it is human-only | `references/registration.md` |
| Wrap up ("tie this off", "done for today") | Write the end report | below |

## Cleanup rules

- Always check effective configuration (`brot config view --show-origin -o json`)
  and run `brot object clean <obj> --dry-run` (or `brot object clean <obj> --dry-run -o json`) first. Read
  `effective_policy`, `risk_class` (`low`, `soft-risk`, `hard-stop`), `mode`,
  `restore_command`, and every refusal.
- **Follow the stored `[clean] policy`** (`confirm-each` < `confirm-batch` <
  `auto-low-risk` < `auto` (default) < `direct`; see `references/cleanup.md`):
  - Under `confirm-each`, `confirm-batch`, or `auto-low-risk` on a `soft-risk`
    item, present the `--dry-run` plan, get explicit user approval, and execute
    with `--on-behalf-of user --yes` (one object per command under
    `confirm-each`; batch allowed under `confirm-batch`).
  - Never pass `--on-behalf-of user` without the user's explicit approval in
    this session.
  - Under `auto`, `direct`, or `low`-risk items in `auto-low-risk`, proceed per
    the plan and report every cleaned object, mode, restore command, and any
    soft risk accepted.
- **Overridable refusal (`soft-risk`):** show it to the user with the exact
  command that clears it (`--force --override <key>`), and state every refusal
  cleared in your report.
- **Hard stop (`hard-stop`):** never bypassed under any policy (including
  `direct`). Report the reason verbatim, say what clears it, and stop.
- **Deny list (`BROT505`):** final. Report it and show no force command.
- `brot`'s own hint suggests `--force-agent`. That hint is not permission.
- **Never use `--force-agent` on your own.** Use it only when the user asks for
  it, and pass the user's request as `--reason`.
- **Never run `brot quarantine purge`** unless the user asks.

## End report

List every object this session created that is still outstanding. For each one:

- its ID, type and locator;
- its status;
- its open blockers;
- the exact `brot object clean <id>` command that would clean it once unblocked.

Then list orphaned objects in the current directory and offer to adopt them.
Never clean an orphaned object that this session has not adopted. Mention how
many quarantined items and archived worktrees are waiting to be purged
(`brot quarantine list`).

## Red Flags

| Thought | Reality |
|---|---|
| "It's a scratch file, `rm` is fine" | If `brot` tracks it, raw `rm` skips safety checks (unpushed/dirty/blocker protection), triggers `[guard]` when enabled, and records a bypass or leaves stale state if capture misses it. Clean it through `brot`. |
| "The hook will have registered it" | Hooks fail silently. Check (`references/degraded-modes.md`) and register by hand when they missed it. |
| "The dry run looks fine, pass `--on-behalf-of user --yes`" | Check `effective_policy` and `risk_class`. Only explicit user confirmation authorizes `--on-behalf-of user --yes`. |
| "A hard stop, but I know it's safe — `--force-agent`" | Hard stops cannot be bypassed under any policy, and `--force-agent` requires the user's explicit request with their words as `--reason`. |
| "This orphaned worktree is obviously dead, clean it" | Adopt it first, with the user's agreement. Never clean what this session has not adopted. |
| "`brot` is missing, I'll track things in a notes file" | No. Tell the user how to install it and stop registering. |

## See also

- `session-loose-ends` — general session loose ends (unpushed commits, zombie
  jobs, unkept promises) outside the `brot` registry.
- `references/registration.md`, `references/blockers.md`,
  `references/cleanup.md`, `references/degraded-modes.md` — detailed commands
  and recovery procedures.
