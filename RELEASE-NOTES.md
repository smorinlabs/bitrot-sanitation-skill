# Release notes

## v0.6.0 (2026-12-27)

**Capability-based `compat.toml` (`guide-v1`, `hook-v1`, optional `hook-v2`); OpenCode, Pi, and DeepSeek Harness shims require `brot >= 0.13.0` (`hook-v2`).** All five pre-existing declarative hook files (`plugins/brot/hooks/{hooks.json,codex-hooks.json,antigravity-hooks.json,borg1-hooks.toml}`, `plugins/brot/hooks.json`) and `.muse-plugin/plugin.json` `capabilities.hooks` are byte-identical to `v0.5.0` (`HC-06a`), with canonical `plugins/brot/hooks/muse-hooks.json` added in lockstep.

### Added
- **One-way asset generation & CI drift check (PR #38):** added `just gen-brot` (`brot skill generate --target plugin --group skill --group compat --group hooks --out plugins/brot`) and `just gen-brot-check`, wired into `.github/workflows/ci.yml` (`corpus-replay`), plus canonical `plugins/brot/hooks/muse-hooks.json` verified equal to `.muse-plugin/plugin.json` `capabilities.hooks`.

### Changed
- **Deterministic capability negotiation (`DS-03`, PR #38):** replaced `plugins/brot/compat.toml`'s `<0.13.0` semver cap with `schema_version = 1`, `required_capabilities = ["guide-v1", "hook-v1"]`, `optional_capabilities = ["hook-v2"]`; regenerated `plugins/brot/skills/brot/SKILL.md` (preserving `v0.5.0`'s A/B-tested Candidate v2 description while verifying `brot skill compat -o json`); removed ~702 lines of custom YAML/TOML/semver parsers from `tests/parity.py` in favor of stdlib `tomllib`, `brot skill compat -o json`, and `brot skill generate --check`.
- **OpenCode `"v": 2` thin shim (PR #39):** migrated `plugins/brot/opencode/brot.js` (zero dependencies) onto the versioned `"v": 2` structured stdin JSON hook envelope (`instance_id`, `call_id`, `cwd`, `pid`, `evidence`, `harness_fields`), offloading multi-instance deduplication, `same-instance-clear` `/clear` lineage, and `InstanceShutdown` ownership to `brot 0.13.0+` / SQLite while retaining host-forced OpenCode callbacks (`pendingContext` queue, `write` pre-stat, fail-open `pre-tool` deny/warn).
- **Pi & DeepSeek Harness `"v": 2` thin shims (PR #40):** migrated `plugins/brot/pi/brot.ts` and `plugins/brot/deepseek-harness/brot.mjs` (both zero dependencies) onto `"v": 2` structured stdin JSON envelopes with per-instance UUID `instance_id`s, SQLite-backed `same-instance-clear` / `InstanceShutdown` handling, bounded output/timeout guards, and live real-`brot` SQLite E2E coverage in `tests/pi.test.mjs` and `tests/deepseek-harness.test.mjs`.

> **Re-approval required for this plugin upgrade (DS-05):** this release changes files inside `plugins/brot/` (`skills/brot/SKILL.md`, `compat.toml`, new `hooks/muse-hooks.json`, `opencode/brot.js`, `pi/brot.ts`, `deepseek-harness/brot.mjs`, and the bumped plugin manifests), so Codex and Muse require re-trusting / re-approving on upgrade.

## v0.5.0 (2026-12-20)

**Requires `brot` `>=0.12.0, <0.13.0`.** Hook definitions are unchanged on every harness since `v0.4.0` (`plugins/brot/hooks/`, `plugins/brot/hooks.json`, and the Muse manifest's hooks are byte-identical).

### Changed
- **A/B-tested `SKILL.md` description (Candidate v2):** `plugins/brot/skills/brot/SKILL.md` adds explicit cleanup triggers (worktree, branch, PR, cloud resource, session-created scratch file, post-merge cleanup) and the raw commands it replaces (`git worktree remove`, `git branch -D`, `gh pr close`), and excludes ordinary in-repo build/cache outputs (`dist/`, `target/`, `node_modules/`). The stub stays byte-identical to the one `brot 0.12.0` writes with `brot skill install`. On `claude-code` with competing `pr-merge-flow` / `session-loose-ends` skills (3 trials per scenario), organic hits (PASS or PARTIAL) rose from 6/12 to 12/12 (PASS alone: 6/12 to 8/12), raw deletes fell from 3 to 0, and Mode D false triggers stayed at 0/12 (`evals/level2/live-scorecard.md` §6).
- **Supported `brot` range (`DS-03`):** raised `plugins/brot/compat.toml` to `>=0.12.0, <0.13.0`. `brot 0.12.0` ships the same stub description and names `brot object validate <id>` when `brot object clean` refuses a local-only merge whose branch has not advanced past its `creation_sha`.
- **Parity tests (`tests/parity.py`):** the compat contract and SemVer self-checks now pin `>=0.12.0, <0.13.0`.

### Added
- **Level 2 skill eval suite (PR #34):** `evals/level2/` 4-mode scenarios (22), a 6-harness live runner with sandboxed `BROT_DB`/`XDG_*`, offline grader, and the scrubbed live scorecard (§1–§5), wired into `just test`.
- **Release-gate scorecard (`evals/level2/live-scorecard.md` §6):** two 48-trial `claude-code` A/B gates, the `l2-a01` root cause (a `BROT504` refusal without a remedy, fixed in `brot 0.12.0`), an informational `opencode` slice, and the remaining `l2-a04` dry-run gap.

### CI
- **Muse PR review (PR #33):** switched the Muse CI model to `muse-ember-1.1`, raised its max-turns budget, and removed the legacy `opencode.json` config.

> **Re-approval required for this plugin upgrade (DS-05):** this release changes files inside `plugins/brot/` (`skills/brot/SKILL.md`, `compat.toml`, and the plugin manifests' version), so Codex and Muse require re-trusting / re-approving on upgrade.

## v0.4.0 (2026-12-19)

**Requires `brot` `>=0.11.0, <0.12.0`.** **Hooks changed since `v0.3.0` (`DS-05`):** Claude Code and Codex hooks add `EnterWorktree`/`ExitWorktree`/`apply_patch`/MCP matchers (PR #25, PR #28); new harnesses Borg One (`borg1`), Pi (`pi`), and DeepSeek Harness (`dsh`) are added.

### Added
- **Borg One (`borg1`) support (PR #20):** native TOML hooks in `plugins/brot/hooks/borg1-hooks.toml` (`format = "claude"` across `SessionStart`, `SessionEnd`, `PreToolUse`, `PostToolUse`) plus validation checks and setup docs.
- **Pi (`pi`) support (PR #22):** TypeScript extension (`plugins/brot/pi/brot.ts`) and `@smorinlabs/brot-pi` package manifest (`plugins/brot/package.json`) with bounded payload caps, shutdown flush budget, and unit tests (`tests/pi.test.mjs`).
- **DeepSeek Harness (`dsh`) support (PR #30):** native Cordis plugin bundle (`plugins/brot/deepseek-harness/{brot.mjs,package.json,cordis.patch.yml}`) with hook timeout/SIGKILL escalation, pre-tool deny/warn support, post-compact context injection, subagent tracking, and unit/E2E replay tests (`tests/deepseek-harness.test.mjs`).
- **OpenCode v2.5.1 package & hardening (PR #23, PR #25, PR #31):** packaged `plugins/brot/opencode/package.json` (`brot-opencode`), live fork parent resolution, workspace-scoped `/clear` linkage, write pre-stat directory precedence, per-instance isolation on dispose, `JSON.stringify` / UTF-8 cap guards, and intentional omission of `// brot-managed: v1` from the plugin checkout (the CLI prepends that marker only on CLI-installed files).
- **Hook matchers, corpus replay & local CI parity (PR #24–#28):** added `EnterWorktree`/`ExitWorktree`/`apply_patch`/MCP matchers for Claude Code and Codex, Layer C multi-harness corpus and custom-rule replay (`corpus-replay` CI job), and `just ci-local`.
- **Reconcile, SLA & Antigravity `>= 1.5.32` docs (PR #21, PR #29):** documented Antigravity `>= 1.5.32` minimum for `v0.2.0+` `PreToolUse` and reconciled CLI docs.

### Changed
- **Thin-wrapper `SKILL.md` cutover (`P33`, PR #31):** replaced `plugins/brot/skills/brot/SKILL.md` with a ≤25-line thin plugin stub (`metadata.brot-stub: "1"`, `metadata.brot-managed-by: "plugin"`) carrying the `brot object clean` invariant (with cloud print-only exception), delegating progressive-disclosure guidance to `brot skill view -o table` / `brot skill view <topic>`, keeping the once-per-session `../../compat.toml` compatibility check, and withholding cleanup, `--force-agent`, and `brot quarantine purge` if guidance fails to load. Removed duplicated `plugins/brot/skills/brot/references/*.md` — the `brot` CLI is now the single source of truth, so pure CLI upgrades keep agent instructions current without plugin releases or Codex/Muse re-trust.
- **Supported `brot` range (`DS-03`):** raised `plugins/brot/compat.toml` to `>=0.11.0, <0.12.0` (advertising `cli-skill-guide` and `skill-setup`).
- **Parity tests (`tests/parity.py`) & CI wiring:** verifies thin-stub YAML frontmatter ownership, full safety invariant, removal of `references/`, `tomllib`-parsed `compat.toml` bounds (enforcing both lower and upper semver bounds unless `BROT_ALLOW_DEV_VERSION=1` is explicitly set for pre-release cross-repo runs), and live parity across `~/.claude/skills/brot/SKILL.md`, `~/.agents/skills/brot/SKILL.md`, all hook files, OpenCode `brot.js`, and all 7 `brot skill view <topic>` modules. Wired into both `check` (offline) and `corpus-replay` (live) CI jobs and `just parity` / `just test`.

> **Re-approval required for this plugin upgrade (DS-05):** because this release updates files inside `plugins/brot/` (PR #25 and PR #28 hook matcher updates, Borg One / Pi / DeepSeek Harness additions, `opencode/brot.js` hardening, `compat.toml`, and the thin-wrapper `skills/brot/` cutover), Codex and Muse require re-trusting / re-approving on upgrade. Future **pure-CLI** `brot` releases update agent guidance automatically without a plugin release or re-approval (future plugin bundle updates that touch files under `plugins/brot/` will still require re-approval).

## v0.3.0 (2026-12-17)

**Supports `brot` 0.10.0. Hook definitions are unchanged on every harness.** `brot` 0.10 changes wording and output only; its exit codes, error codes and error envelope are unchanged.

### Added
- `compat.toml` accepts `brot >=0.9.0, <0.11.0` (was `<0.10.0`); the skill page, design doc and installation guide state the same range.
- `cleanup.md`: decide by error code and JSON fields (`code`, `outcome`, `kind`); message text only tells the `BROT502` cases apart. New `BROT502` row and case table (recorded as gone, dry run, corrected, existence race, cannot be confirmed): never retry `BROT502` blindly, and run `brot doctor --fix` before repeating a dry run that saw a correction.
- `cleanup.md`: `BROT503` names every gate in one refusal on 0.10+, plus the stored-gone texts; batch exit 1 versus `--fail-fast` exit 5; plain-language plan effect lines; archive cleanup deletes Git-ignored files, which must be reported before cleaning.
- `registration.md`: the 0.10 missing-path warning and `missing_on_disk`; the four needs-validation labels (0.9 labels every such object `auto-detected`); hook context may label differently from `brot blocker list`; which `--session` routes work for unattributed callers.
- `degraded-modes.md`: with no brot database, hooks record nothing (including the pre-tool delete guard) until `brot doctor --fix` creates it.

> **Upgrade & re-approval on Codex and Muse (DS-05):** this release changes files under `plugins/brot/` (skill references and `compat.toml`), so Codex and Muse ask you to re-trust or re-approve the plugin after upgrading. Use the same commands as in v0.2.0 below. Claude Code: `claude plugin marketplace update bitrot-sanitation-skill && claude plugin update brot@bitrot-sanitation-skill`.

## v0.2.0 (2026-12-16)

**Hooks: Claude Code, Codex, and Muse hook definitions are unchanged (`HC-06a`). Antigravity adds `PreToolUse` (`run_command`).**
- **Claude Code, Codex, and Muse:** zero changes to `hooks/hooks.json`, `hooks/codex-hooks.json`, or `.muse-plugin/plugin.json` `capabilities.hooks`. All Phase 2 hook features (`post-compact` context re-injection and the `[guard]` pre-tool raw-delete guard) execute inside already-declared hooks.
- **Antigravity:** added `PreToolUse` (matcher `run_command`, calling `brot hook antigravity pre-tool` with missing-`brot` `{}` fallback) in `hooks/antigravity-hooks.json` / generated `hooks.json`. Antigravity has no hash-pinned hook approval.
- **OpenCode:** updated `opencode/brot.js` to await `pre-tool` guard JSON (`warn`/`deny`/fail-open) and forward `session.compaction.ended` to `post-compact`.

> **Upgrade & re-approval required on Codex and Muse (DS-05):** Because this plugin bundle release updates files under `plugins/brot/` (skill, references, `compat.toml`, OpenCode module, and Antigravity hooks), both Codex (`codex-cli 0.172.0` `trusted_content_hash`) and Muse (`1.4.25` `definition_hash` + Git marketplace `generations/<ts>/source`) require re-trusting / re-approving the plugin after upgrading:
> - **Codex:** run `codex plugin marketplace upgrade bitrot-sanitation-skill && codex plugin add brot@bitrot-sanitation-skill`, then open `/hooks` in Codex and re-trust the brot hooks.
> - **Muse:** run:
>   ```sh
>   muse plugins marketplace update bitrot-sanitation-skill && muse plugins remove brot && muse plugins install brot@bitrot-sanitation-skill && muse plugins approve brot
>   ```
> - **Claude Code:** run `claude plugin marketplace update bitrot-sanitation-skill && claude plugin update brot@bitrot-sanitation-skill`.
> - **Antigravity:** reinstall from the updated checkout (`agy plugin install ./bitrot-sanitation-skill/plugins/brot`).
> - **OpenCode:** pull the updated checkout (symlinks pick up the updated `opencode/brot.js` and `skills/brot` automatically).
> - **Database migration:** `brot 0.9.0` introduces schema v7; run `brot doctor --fix` once after upgrading `brot` from `0.8.x`.

### Added & Changed
- **Supported `brot` range (`DS-03`):** raised `plugins/brot/compat.toml` to `brot = ">=0.9.0, <0.10.0"`. Updated `SKILL.md` and `references/degraded-modes.md` to inspect `brot --version -o json` (`version`, `schema_version`, and `capabilities`: `post-compact-context`, `cleanup-policy`, `soft-delete-modes`, `pre-tool-guard`).
- **Post-compaction context (`SL-04`, P21):** documented automatic `post-compact` context re-injection (bounded tracked objects, newly cleared blockers, and open blockers from stored rows with no background refresh) and wired `session.compaction.ended` → `brot hook opencode post-compact` in `plugins/brot/opencode/brot.js`.
- **Configurable stored cleanup policy (`SK-17`/`SK-18`, P22):** updated `SKILL.md`, `references/cleanup.md`, `references/registration.md`, `docs/skills/brot.md`, `docs/design.md`, and `docs/requirements.md` for layered `[clean] policy` (`confirm-each` < `confirm-batch` < `auto-low-risk` < `auto` < `direct`), `brot config view --show-origin -o json`, `brot config validate -o json`, and `--dry-run -o json` `effective_policy` / `risk_class` (`low`, `soft-risk`, `hard-stop`), including explicit `--on-behalf-of user --yes` confirmation rules and non-bypassable `hard-stop` enforcement.
- **Selectable soft-delete modes & restore (`SK-21`/`SK-22`, P23):** documented `[delete.mode-by-type]` and `--mode` across `file`/`directory` (`quarantine`/`trash`/`hard`), `worktree` (`archive`/`hard`), local `branch` (`backup-ref`/`hard`), remote `branch` (print-only leased push), and `pr` (`close` preserving remote head branch as `preserved_branch`), plus `brot object restore <id>` for archived worktrees and backed-up local branches (`BROT507`/`BROT509`).
- **Pre-tool raw-delete guard (`FR-HOOK-16`, P24):** documented layered `[guard] mode = "off" | "warn" | "block"` (default `"off"`), updated `plugins/brot/opencode/brot.js` (plus unit tests in `tests/opencode.test.mjs`) to pass `directory` and handle `warn`/`deny`/fail-open JSON from `brot hook opencode pre-tool`, and wired `PreToolUse` (`run_command`) into Antigravity's `hooks/antigravity-hooks.json` / `hooks.json` (plus `tests/hooks.py` structure and fixture replay checks).

## v0.1.2 (2026-12-04)

**Hooks: unchanged.** No hook definition changed, so no new trust or approval is needed.

### Changed
- Tightened the supported `brot` version floor in `plugins/brot/compat.toml` from `>=0.8.2, <0.9.0` to `>=0.8.5, <0.9.0` so it covers Antigravity hooks and OpenCode `/clear` `clearedFrom` continuation links (verified against `brot` 0.8.6).
- Documentation closeout: removed the stale unverified-Codex caveat from `README.md`, documented the `bitrot-sanitation-skill` home-5 naming deviation (`docs/requirements.md` OQ-02), backfilled Antigravity (`agy`) support shipped in v0.1.1 (PR #11; no new hooks in v0.1.2) in these release notes, and updated live-session verification notes in `docs/design.md`.

### Verified since v0.1.0
- Codex, OpenCode, and Muse live sessions have been exercised (2026-11-23 and 2026-11-26): Codex and OpenCode hooks and `/clear` captures ran in live sessions, and live Muse sessions pass `MUSE_SESSION_ID` to plugin hooks and agent shells.
- Open verification item: confirming in a live upgrade that a version-only plugin bump preserves existing Codex and Muse hook approvals (`docs/design.md` §8 item 2).

## v0.1.1 (2026-11-26)

**Hooks: unchanged for existing harnesses.** No Claude Code, Codex, or Muse hook definition changed, so no new trust or approval is needed. Antigravity (`agy`) hooks were added in PR #11 and run automatically when the plugin is enabled.

### Added
- Antigravity (`agy`) support (PR #11): native plugin manifest (`.antigravity-plugin/plugin.json`), plugin-root `hooks.json` generated from `hooks/antigravity-hooks.json` (`SessionStart`, `PostToolUse` on `run_command|write_file|write_to_file`, and `Stop`), repo-level workspace discovery (`.agents/plugins.json`), and missing-`brot` `{}` JSON fallback.
- OpenCode: after `/clear`, the module names the session it replaced (`clearedFrom` on the new root `session-created`). It does this only when exactly one other root session is live in the same OpenCode server, so several windows sharing one server never get a wrong link. brot 0.8.5 or later records `continues` from it; older brot ignores the field.

## v0.1.0 — first release (2026-11-22)

**Hooks: all new.** This is the first release, so every hook is new. After you install it:
- **Codex:** trust each brot hook in `/hooks`.
- **Muse:** run `muse plugins approve brot`.
- **Claude Code:** enable the plugin.
- **OpenCode:** nothing to approve.

From now on, a release that changes any hook definition says so here, because Codex and Muse then need a new approval.

### Added
- The `brot` skill. It registers what the hooks miss, records blockers, cleans up only through `brot object clean` with a dry run and the user's consent, writes an end-of-session report, adopts orphaned objects, and hands the user the session-link command.
- Claude Code hooks in `hooks/hooks.json`, 8 events.
- Codex hooks in `hooks/codex-hooks.json`, 7 events. Codex has no `PostToolUseFailure`. The Codex manifest points at this file through harness-kit `codex_hooks`.
- Muse native manifest with hooks for 8 events. `pre-tool` runs on every tool call, measured at 8.9 ms p95.
- OpenCode V2 server module `opencode/brot.js`. Requires OpenCode 2.3.0 or later.
- Supported `brot` range: `>=0.8.2, <0.9.0` (`plugins/brot/compat.toml`).

### Known limits
- Codex and OpenCode have not yet been exercised in a live, logged-in session *(resolved in live sessions on 2026-11-23 and 2026-11-26; see v0.1.2)*.
- Muse plugin hooks receive a fixed environment in `muse plugins hook test`. Whether a live session passes `MUSE_SESSION_ID`, which `brot` needs to link Muse subagents, is unverified *(verified live on 2026-11-23; see v0.1.2)*.
- Deferred until `brot` supports them: a stored cleanup policy, and selectable soft-delete modes for worktrees and branches.
