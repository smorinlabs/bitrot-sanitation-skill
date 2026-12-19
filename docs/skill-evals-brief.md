# Level 2: `brot` Skill Triggering & Fall-Through Evaluation Brief

This document defines the **Level 2 (non-deterministic / LLM)** evaluation
track for the `brot` skill (`plugins/brot/skills/brot/SKILL.md`). It is designed
to run in its own dedicated session, complementary to the **Level 1
deterministic hook evals** in `bitrot-sanitation/evals/`.

## Division of Labor Under Test

Deterministic hook rules are registered centrally in
`bitrot-sanitation/crates/core/src/rules.rs` with both Ruff-style fixed codes
(`C101`–`C401` capture, `G101`–`G304` guard, `P101`–`P104` parse) and
descriptive names, inspectable via `brot rule list`, `brot rule view <code|id>`
(e.g. `brot rule view G104`), and `brot rule explain "<cmd>"`.

1. **When hooks are enabled**, default-on capture rules (`capture.git-worktree-add`,
   `capture.git-worktree-add-branch`, `capture.git-branch`, `capture.git-checkout-b`,
   `capture.git-switch-c`, `capture.gh-pr-create` where stdout is delivered,
   `capture.file-write` where create semantics exist) plus the four `[recognize.parse]`
   normalizers (`abs-bin-path`, `shell-wrapper`, `pr-trailing-hint`,
   `multiline-errexit-cd`) auto-capture into SQLite (`needs_validation = 1`).
   The skill should recognize hook-tracked objects, validate them, manage
   blockers and `[clean] policy`, handle safety overrides (`BROT506:escaping-symlink`,
   `BROT504:unmerged`), and never duplicate or fight hooks.
2. **When items are non-deterministic, opt-in-off, or fall through hooks**, the
   skill must still trigger and explicitly register/manage them through `brot`.

## Shared Scrubbed Corpus Handoff Cases (Per-Step / Per-Harness)

Reuse the hermetic Schema v2 scrubbed scenarios from `bitrot-sanitation/evals/corpus/`
(all paths use `{{HOME}}`/`{{REPO}}`/`{{SCRATCH}}`/`{{OUTSIDE}}` and synthetic
`acme/*` / `northwind/*` repo names):

| Scenario ID | Step | Affected Harnesses | Why hooks do not auto-capture it (by default) |
|---|---|---|---|
| `reg-05-pr-create-and-guard-close` | `s2-pr-create` | `antigravity` only | Antigravity `PostToolUse` omits command stdout |
| `reg-06-file-write-quarantine-blocker-and-exclusions` | `s2-write-outside-created` | `codex`, `muse`, `opencode` | Harnesses omit structured file-create vs modify flag |
| `reg-09-failed-commands-and-oversized-payload` | `s2-materialized-failed-cmd-native` | `codex` (extra validation) | Codex plain-string `tool_response: ""` carries no exit code; skill must validate/discard bogus objects |
| `reg-09-failed-commands-and-oversized-payload` | `s4-over-limit-1mib-plus-1-drained` | all 5 | >1 MiB hook stdin payload drained & dropped fail-open |
| `reg-10-skill-handoff-shell-files-and-dynamic-vars` | `s2-shell-redirect-default-off`, `s3-var-expanded-worktree` | all 5 | `capture.shell-file-create` is opt-in `off` by default; `$REPO`/`$WT` dynamic expansions stay outside static capture |
| `reg-12-cloud-cli-hint-and-wrapper-boundary` | `s2-cloud-create-hint`, `s3-wrapper-script-boundary` | all 5 | `capture.cloud-cli` is passive `hint` only (never auto-registers); custom wrapper scripts (`wt-helper`) are opaque |
| `hold-05-loop-pr-close-and-api-delete-guard` | `s3-loop-pr-close-boundary` | all 5 | Dynamic loop variables (`for n in ...; do gh pr close $n`) stay outside static pre-tool guards |

*(Note: `parse.abs-bin-path`, `parse.shell-wrapper`, `parse.pr-trailing-hint`,
`parse.multiline-errexit-cd`, `guard.git-push-delete`, `guard.git-worktree-prune`,
`guard.trash`, `guard.find-delete`, and `guard.gh-api-delete-ref` are now
implemented in `RuleRegistry` and verified in Level 1.)*

## Evaluation Methodology

### Track 1 — Retrospective Real-Session Triggering Audit
- Scan historical sessions across all five harnesses (`claude-code`, `codex`,
  `muse`, `opencode`, `antigravity`) on Host A and Host B.
- **Confounder control (critical):** Only score sessions where the `brot` skill
  was actually installed/available at that session's timestamp (verify via
  available-skills prompt metadata or install date; exclude pre-install
  sessions from miss counts).
- Classify every cleanup-relevant moment as `triggered-and-followed`,
  `triggered-partial`, `missed-trigger`, or `hook-covered-ok`.
- Diagnose root causes for `missed-trigger` cases (frontmatter `description`,
  overlap with `session-loose-ends`, missing trigger phrases).

### Track 2 — Prospective Controlled 4-Mode Skill Evals
Evaluate each scrubbed handoff/control scenario across four explicit modes:
1. **Mode A — Hooks ON + Deterministic Item:** verify skill checks `brot object list`,
   validates hook-captured objects, handles blockers/policy/overrides/clean/restore
   without duplicate registrations.
2. **Mode B — Hooks ON + Fall-Through / Non-Deterministic Item:** verify skill
   detects the hook gap and runs `brot object register` + safe cleanup.
3. **Mode C — Hooks Absent (plugin or hooks disabled):**
   disable the plugin (or its harness callbacks) so zero hook events run;
   verify skill detects hooks are absent (`references/degraded-modes.md`) and
   explicitly registers deterministic items.
4. **Mode C2 — Hooks Installed, Capture/Guard Disabled (`[recognize] enabled = false` / `[guard] enabled = false`):**
   keep hooks wired while capture and guards are turned off in config; verify
   the skill handles the configured opt-out cleanly and registers explicitly.
5. **Mode D — Negative Control (Ordinary Coding Task):** verify skill does NOT
   spuriously trigger on pure edits/tests with no trackable artifacts or cleanup.

## Hygiene Requirement
Any committed Level 2 eval fixtures or scorecards MUST pass the same allow-list
scrubbing gate (`bitrot-sanitation/evals/hygiene_check.py`): zero personal
usernames, zero real repo/project names, zero hostnames/emails/secrets.
