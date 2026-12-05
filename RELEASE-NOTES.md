# Release notes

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
