# `brot` skill

**Plugin:** `brot` · **Source:** `plugins/brot/skills/brot/` · **Needs:** the `brot` CLI in the range in `plugins/brot/compat.toml` (`>=0.9.0, <0.10.0`)

## What it does

Teaches a coding agent (Claude Code, Codex, Muse, OpenCode, or Antigravity) to
keep the `brot` registry complete and to clean up only through `brot`:

- register objects the hooks missed;
- record blockers;
- check status, effective cleanup policy (`[clean] policy`), delete modes
  (`[delete.mode-by-type]`), and pre-tool raw-delete guard (`[guard] mode`) via
  `brot config view --show-origin -o json` / `brot config validate -o json`;
- clean up through `brot object clean`, with a `--dry-run` plan
  (`effective_policy`, `risk_class`), policy-compliant consent, selectable
  soft-delete modes, and a report;
- restore quarantined files/directories, archived worktrees, and backed-up local
  branches via `brot object restore <obj>`;
- write an end-of-session report of outstanding objects;
- adopt orphaned objects;
- hand the user the command that links two sessions.

## When it fires

Registering an object, recording what blocks its cleanup, checking status or
cleanup policy, cleaning up, restoring soft-deleted objects, wrapping up a
session, adopting orphaned objects, or linking sessions. General loose ends,
such as unpushed commits or zombie jobs, belong to `session-loose-ends`.

## Rules it enforces

- Never delete a tracked object except through `brot object clean`.
- Always inspect `effective_policy` and `risk_class` (`low`, `soft-risk`,
  `hard-stop`) from `brot config view` and `brot object clean --dry-run`. Follow
  the stored `[clean] policy` (`confirm-each`, `confirm-batch`, `auto-low-risk`,
  `auto`, `direct`) and never pass `--on-behalf-of user --yes` without explicit
  user approval in the session.
- Hard stops are never bypassed under any policy (including `direct`).
- Never use `--force-agent` unless the user asks, and pass their words as
  `--reason`.
- Never purge quarantined items or archived worktrees unless the user asks.

## Files

| File | Holds |
|---|---|
| `SKILL.md` | The iron law, first-use checks (`brot --version -o json` capabilities), the workflow, cleanup policy rules, the end report, Red Flags |
| `references/registration.md` | Automatic and manual registration, status, config inspection, linking sessions |
| `references/blockers.md` | Checked and agent blockers, session-start and post-compaction context |
| `references/cleanup.md` | `[clean] policy`, `[guard] mode`, plan, modes by type, restore, refusals, force, orphans, purge |
| `references/degraded-modes.md` | `brot` missing or out of range, capabilities check, checking that hooks run, schema/config diagnostics |
