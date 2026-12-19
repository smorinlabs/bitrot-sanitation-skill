# `brot` skill

**Plugin:** `brot` · **Source:** `plugins/brot/skills/brot/` · **Needs:** the `brot` CLI in the range in `plugins/brot/compat.toml` (`>=0.11.0, <0.12.0`)

## Thin-wrapper architecture (`brot 0.11+`)

`plugins/brot/skills/brot/SKILL.md` is a thin wrapper (~20 lines) that ships:

- Harness trigger metadata (`name`, `description`, `metadata.brot-stub: "1"`);
- The non-negotiable invariant (*never delete a tracked object except through `brot object clean`*);
- Bootstrap instruction to run `brot skill view` and drill into Layer 2 topics via `brot skill view <topic>` (`registration`, `blockers`, `cleanup`, `degraded-modes`, `end-report`, `rules`, `cloud`);
- A `--help` fallback if the installed `brot` binary predates `brot skill view`.

All canonical workflow instructions and progressive-disclosure topics live inside the `brot` binary itself. Upgrading `brot` automatically updates what agents see without requiring a plugin release or Codex/Muse re-trust.

## What it covers (served by `brot skill view` / `brot skill list`)

- Registering objects hooks missed and validating `needs_validation` captures (`brot skill view registration`);
- Recording, evaluating, and resolving checked and free-text blockers (`brot skill view blockers`);
- Running `--dry-run`, obeying `[clean] policy`, handling refusals (`BROT502`–`BROT505`), restoring soft-deleted objects, adopting orphans, and purging (`brot skill view cleanup`);
- Diagnosing missing `brot`, uninitialized/outdated DBs, and silent hook failures (`brot skill view degraded-modes`);
- Writing the structured end-of-session report (`brot skill view end-report`);
- Inspecting built-in and custom hook capture/guard rules (`brot skill view rules`);
- Tracking and print-cleaning cloud resources (`brot skill view cloud`).

## Files

| File | Holds |
|---|---|
| `SKILL.md` | Thin Layer 0 wrapper (`brot-stub: "1"`), iron law against raw deletes, `brot skill view` entrypoint, and fallback for `brot` < `0.11.0` |
