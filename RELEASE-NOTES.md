# Release notes

## Unreleased (target v0.4.0)

**Requires `brot` `>=0.11.0, <0.12.0`.** P32 makes no hook declaration changes (PR #25 since `v0.3.0` added `EnterWorktree`/`ExitWorktree`/`apply_patch`/MCP matchers to Claude Code and Codex hooks).

### Changed
- **Thin-wrapper `SKILL.md` cutover (`P32`):** replaced `plugins/brot/skills/brot/SKILL.md` with a ~20-line thin stub (`metadata.brot-stub: "1"`) carrying the `brot object clean` invariant and delegating progressive-disclosure guidance to `brot skill view` / `brot skill view <topic>` (with a `--help` fallback for older `brot` binaries). Removed duplicated `plugins/brot/skills/brot/references/*.md` — the `brot` CLI is now the single source of truth, so future CLI upgrades automatically update agent instructions without plugin releases or Codex/Muse re-trust.
- **Supported `brot` range (`DS-03`):** raised `plugins/brot/compat.toml` floor to `>=0.11.0, <0.12.0` (advertising `cli-skill-guide` and `skill-setup`).
- **OpenCode ownership header:** added `// brot-managed: v1` line 1 header to `plugins/brot/opencode/brot.js` for byte-for-byte parity with `brot skill install --harness opencode`.
- **Parity tests (`tests/parity.py`):** verifies thin-stub line budget, removal of `references/`, `compat.toml` range, and (when a `brot >=0.11` binary is present via `BROT_BIN` or `PATH`) end-to-end parity between plugin files and `brot skill install`.

> **Final re-approval on Codex and Muse (DS-05):** because this release shrinks `plugins/brot/skills/brot/` and updates `compat.toml` / `opencode/brot.js`, Codex and Muse ask to re-trust/re-approve once on upgrade. Future pure-CLI `brot` releases will update agent guidance automatically without requiring another plugin release.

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
