# `brot` skill

**Plugin:** `brot` · **Source:** `plugins/brot/skills/brot/` · **Needs:** a `brot` CLI satisfying the capabilities in `plugins/brot/compat.toml` (`guide-v1`, `hook-v1`; optional `hook-v2`)

## Thin-wrapper architecture (`brot 0.11+`)

While `brot`'s thin hooks handle deterministic background plumbing (auto-capture `C101`–`C401`, auto-close `X101`–`X305`, opt-in per-rule raw-delete guard `G101`–`G306`, and session/compaction reminders), `plugins/brot/skills/brot/SKILL.md` is a thin wrapper (≤25 lines) across Claude Code, Codex, Muse, OpenCode, Antigravity, Borg One, and Pi that ships:

- Harness trigger metadata (`name`, `description`, `metadata.brot-stub: "1"`, `metadata.brot-managed-by: "plugin"`);
- The non-negotiable invariant (*never delete a tracked object except through `brot object clean`*, with the cloud print-only exception);
- Bootstrap instruction to run `brot skill view -o table`, verify `guide-v1` and `hook-v1` via `brot skill compat -o json` (or `brot --version -o json`) once per session (reporting any missing required capability), and drill into Layer 2 topics via `brot skill view <topic> -o table` (`registration`, `blockers`, `cleanup`, `degraded-modes`, `end-report`, `rules`, `cloud`);
- Safe failure fallback: if `brot` is missing, give install instructions and stop registering; if `brot skill view -o table` fails (older binary or environment error), permit read-only checks and registration while withholding cleanup, `--force-agent`, and `brot quarantine purge` until actual guide content loads.

All canonical workflow instructions and progressive-disclosure topics live inside the `brot` binary itself. Upgrading `brot` alone automatically updates what agents see without requiring a plugin release or Codex/Muse re-trust.

## What it covers (served by `brot skill view -o table` / `brot skill list`)

- Registering objects hooks missed and validating `needs_validation` captures (`brot skill view registration -o table`);
- Recording, evaluating, and resolving checked and free-text blockers (`brot skill view blockers -o table`);
- Running `--dry-run`, obeying `[clean] policy`, handling `[close]` / `brot reconcile` and refusals (`BROT502`–`BROT505`), restoring soft-deleted objects, adopting orphans, and purging (`brot skill view cleanup -o table`);
- Diagnosing missing `brot`, uninitialized/outdated DBs, and silent hook failures (`brot skill view degraded-modes -o table`);
- Writing the structured end-of-session report (`brot skill view end-report -o table`);
- Inspecting built-in and custom hook capture/close/guard rules (`brot skill view rules -o table`);
- Tracking and print-cleaning cloud resources (`brot skill view cloud -o table`).

## Files

| File | Holds |
|---|---|
| `SKILL.md` | Generated one-way by `brot skill generate`: thin Layer 0 plugin wrapper (`brot-stub: "1"`, `brot-managed-by: "plugin"`), iron law against raw deletes, `brot skill view -o table` + `brot skill compat -o json` bootstrap, and safe failure fallback |
