# T4 — `bitrot-sanitation-skill`: design

**Status:** design phase, draft 1, written 2026-11-22 against `brot` v0.8.2; updated for Antigravity support (v0.8.4+), v0.1.2 docs/compat closeout against `brot` v0.8.5+ (verified on v0.8.6), live 5-harness deployment / approval-persistence verification (2026-12-04 to 2026-12-16), `v0.2.0` Phase 2 sync against `brot` v0.9.0 (2026-12-16), native Borg One (`borg1`) hook declarations (`plugins/brot/hooks/borg1-hooks.toml`, coordinated with `Harness::Borg1` in `brot` post-`0.10.0`), Pi (`@earendil-works/pi`) harness support (2026-12-17, coordinated with `Harness::Pi` in `brot` post-`0.10.0`), and DeepSeek Harness (`dsh`) Cordis plugin support (2026-12-19, coordinated with `Harness::DeepSeekHarness` in `brot` post-`0.10.0`). It implements `docs/requirements.md` (draft 3) including all Phase 2 requirements (`SL-04`, `DS-03`/`DEP-08`, `SK-17`/`SK-18`, `SK-21`/`SK-22`, and `FR-HOOK-16` guard). The three decisions in §9 were settled on 2026-11-22; D-4 settled Antigravity manifest and hook generation; D-5 records the Borg One TOML and `format = "claude"` design; D-6 settled Pi extension packaging; D-7 settled DeepSeek Harness's native Cordis plugin over experimental command-hook bridges.
**Harness versions checked:** Claude Code 2.1.330, Codex `codex-cli 0.171.0` / `0.172.0`, Muse Code 1.4.25, OpenCode v2.3.0 / v2.5.1, Antigravity `1.5.16` / `1.5.24` (incompatible with `v0.2.0+` `PreToolUse`) / `1.5.32` (`>= 1.5.32` required for `v0.2.0+`), Borg One `borg1` (shared hook contract v1 / `borg1-hooks` TOML schema), Pi `1.10.0`, DeepSeek Harness `@deepseek-ai/dsh@0.3.0-rc.4` (`deepseek-ai/deepseek-harness@9e7a0955`), harness-kit `0.6.0` (with Antigravity support).
**Evidence labels** are as in requirements §0.4: **[O]** observed, **[D]** from the harness's official documentation, **[U]** unverified.

## 1. What v1 ships

One plugin named `brot`. It contains:

- one skill, also named `brot` (requirements OQ-07);
- hook declarations for Claude Code, Codex, Muse, Antigravity, and Borg One (`borg1`);
- an OpenCode plugin module (`opencode/package.json`, `opencode/brot.js`);
- a Pi TypeScript extension (`pi/brot.ts`) and Pi package manifest (`package.json`);
- a DeepSeek Harness Cordis plugin + `dsh.bundle` (`deepseek-harness/brot.mjs`, `deepseek-harness/package.json`, `deepseek-harness/cordis.patch.yml`).

Every hook calls `brot hook <harness> <event>` with the payload on stdin (HC-06). The hooks contain no logic beyond the missing-binary guard (DG-01).

### 1.1 Phase 2 sync (`v0.2.0` / `brot 0.9.0`) and remaining gaps

Most items deferred from v1 landed in `brot 0.9.0` (P21–P24) and plugin `v0.2.0`:

| Requirement | Status in `v0.2.0` / `brot 0.9.0` | Behaviour |
|---|---|---|
| `SK-17`, `SK-18`, `DEP-14`, `DEP-15` (stored cleanup policy & risk classes) | **Landed (P22)** | `brot` stores layered `[clean] policy` (`confirm-each` < `confirm-batch` < `auto-low-risk` < `auto` < `direct`; project config may tighten, never loosen, `BROT203`). The skill reads `brot config view --show-origin -o json` and `--dry-run -o json` (`effective_policy`, `risk_class`) and passes `--on-behalf-of user --yes` only after explicit user confirmation |
| `SK-21`, `SK-22`, `DEP-16` (selectable soft-delete modes & restore) | **Landed (P23)** | `brot` supports `[delete.mode-by-type]` and `--mode` for files/dirs (`quarantine`/`trash`/`hard`), worktrees (`archive`/`hard`), local branches (`backup-ref`/`hard`), and PRs (`close` preserving remote head branch as `preserved_branch`), plus `brot object restore <id>` for quarantined files, archived worktrees, and backed-up local branches (`BROT507`/`BROT509`) |
| `SL-04` (re-inject after compaction) | **Landed (P21, P32)** | `brot hook <harness> post-compact` emits bounded tracked objects, newly cleared blockers, and open blockers (4,096 B / 25 lines, no background refresh) inside the already-declared Claude Code, Codex, and Muse `post-compact` hooks (`HC-06a` unchanged). OpenCode forwards `session.compaction.ended` (`post-compact`) in `opencode/brot.js`, Borg One (`borg1`) re-injects via `SessionStart` with `source = "compact"` once `brot` ships `Harness::Borg1`, and Pi forwards `session_compact` (`post-compact`) in `pi/brot.ts` once `brot` ships `Harness::Pi` |
| `DEP-08`, `DS-03` (capabilities discovery) | **Landed in skill (P21–P24, #6); hook-level check deferred** | `brot skill compat -o json` and `brot --version -o json` negotiate deterministic capability tokens (`guide-v1`, `hook-v1`, optional `hook-v2`) with no hard semver upper-cap. `plugins/brot/compat.toml` (`schema_version = 1`) and `plugins/brot/skills/brot/SKILL.md` are generated one-way by `brot skill generate` (§6); hooks still call `brot` directly without a pre-check (`DG-02` hook no-op remains deferred) |
| `FR-HOOK-16`, `DEP-10` (pre-tool raw-delete guard) | **Landed (P24, P32)** | Layered `[guard] mode = "off" \| "warn" \| "block"` (default `"off"`). Runs inside already-declared Claude Code, Codex, and Muse `pre-tool` hooks unchanged (`HC-06a`); wired in OpenCode `opencode/brot.js` (`warn`/`deny` JSON handling), Antigravity `hooks/antigravity-hooks.json` (`PreToolUse`, matcher `run_command`), Borg One `hooks/borg1-hooks.toml` (`PreToolUse`, matcher `Bash\|Monitor`, `format = "claude"`), and Pi `pi/brot.ts` (`tool_call` on `bash`, returning `{ block: true, reason }` on `deny` and queueing `warn` context) |
| `SL-02` fork links for Claude Code and Codex | **Harness-limited (deferred)** | No harness sends a fork parent in hook payloads ([D] both harnesses' hook docs). The skill links sessions manually (`SL-03`) |

## 2. Repo layout (home 5, CV-06)

```
harness.toml                        marketplace identity (harness-kit)
plugins/brot/
  plugin.meta.toml                  plugin metadata (harness-kit)
  .claude-plugin/plugin.json        generated
  .codex-plugin/plugin.json         generated (see §9 D-1)
  .antigravity-plugin/plugin.json   generated (see §9 D-4)
  .muse-plugin/plugin.json          hand-maintained plugin metadata; `capabilities.hooks` mirrors generated `hooks/muse-hooks.json`
  hooks.json                        generated by `brot skill generate` / `harness-kit gen` from `hooks/antigravity-hooks.json` (Antigravity)
  hooks/hooks.json                  generated one-way by `brot skill generate`; Claude Code hooks
  hooks/codex-hooks.json            generated one-way by `brot skill generate`; Codex hooks
  hooks/antigravity-hooks.json      generated one-way by `brot skill generate`; Antigravity hooks source
  hooks/borg1-hooks.toml            generated one-way by `brot skill generate`; Borg One (`borg1`) hooks snippet
  hooks/muse-hooks.json             generated one-way by `brot skill generate`; canonical Muse `capabilities.hooks` fragment
  opencode/package.json             hand-maintained; OpenCode ESM plugin package manifest
  opencode/brot.js                  hand-maintained; OpenCode V2 server plugin module (no CLI ownership header)
  pi/brot.ts                        hand-maintained; Pi TypeScript extension
  package.json                      hand-maintained; Pi package manifest (pi.extensions, pi.skills)
  deepseek-harness/brot.mjs         hand-maintained; DeepSeek Harness Cordis plugin
  deepseek-harness/package.json     hand-maintained; DeepSeek Harness dsh.bundle manifest
  deepseek-harness/cordis.patch.yml hand-maintained; DeepSeek Harness bundle patch
  skills/brot/SKILL.md              generated one-way by `brot skill generate`; thin Layer 0 plugin wrapper (<=25 lines; topics live in brot CLI)
  compat.toml                       generated one-way by `brot skill generate`; deterministic capability contract (`schema_version = 1`, DS-03)
.claude-plugin/marketplace.json     generated
.agents/plugins/marketplace.json    generated (Codex)
.agents/plugins.json                generated (Antigravity workspace discovery)
tests/                              see §7
```

**Why the hooks are split into separate files:**

- Claude Code and Codex both load `hooks/hooks.json` by default ([D]). Each command names its harness, so the two harnesses cannot share that file. The Codex manifest therefore points at `hooks/codex-hooks.json` through its `hooks` key.
- When `.muse-plugin/` is missing, Muse falls back to the Claude manifest and imports `hooks/hooks.json`. It would then run `brot hook claude-code …` ([O] `muse plugins validate`). The native Muse manifest is therefore required.
- With `.muse-plugin/` present, Muse ignores `hooks/hooks.json` and the other manifests. It warns only `multiple-manifests` ([O]).
- Antigravity loads hooks strictly from `<plugin-root>/hooks.json` (never `hooks/hooks.json`) and uses a different schema: top-level named hook groups (`{"brot": …}`), flat handler arrays for `SessionStart`/`Stop`, and grouped matcher objects for `PreToolUse` and `PostToolUse` ([D], [O] `agy plugin validate`). Keeping the source at `hooks/antigravity-hooks.json` and declaring `antigravity_hooks = "./hooks/antigravity-hooks.json"` in `plugin.meta.toml` lets `harness-kit gen` render byte-stable `plugins/brot/hooks.json`, `plugins/brot/.antigravity-plugin/plugin.json`, and `.agents/plugins.json`. `agy plugin validate` reports 0 errors and only the expected multi-tool warning on Claude's `hooks/hooks.json` ([O]).
- Borg One (`borg1`) has no plugin-marketplace manifest; it discovers Agent Skills from `~/.borg1/skills/` and `~/.agents/skills/` and loads hooks from `[[hooks.<Event>]]` TOML tables in `~/.borg1/config.toml` (user hooks, always loaded) and `<repo>/.borg1/config.toml` (project hooks, gated on `~/.borg1/trust.toml`). Shipping the canonical TOML snippet at `plugins/brot/hooks/borg1-hooks.toml` leaves every existing harness hook file byte-identical (`HC-06a`) and gives Borg One users a validated, version-free block ready to merge into `config.toml`.
- Pi has no declarative JSON hook file; it loads TypeScript/JavaScript extensions from `~/.pi/agent/extensions/` or via a Pi package manifest (`package.json` with `"type": "module"`, `"pi": {"extensions": ["./pi/brot.ts"], "skills": ["./skills"]}`), which also passes `agy plugin validate` and `muse plugins validate` with zero errors and leaves Claude Code, Codex, Muse, and Antigravity hook files untouched ([O]).
- DeepSeek Harness (`dsh`) is built on `@deepseek-ai/cordis` and loads in-process ESM plugins via `~/.dsh/cordis.patch.yml` or per-profile `dsh.bundle` packages (`plugins/brot/deepseek-harness/{brot.mjs,package.json,cordis.patch.yml}`), leaving all existing declarative hook files byte-identical (`HC-06a`) and running outside `dsh`'s workspace shell sandbox (see §4.3 and §9 D-7).

## 3. Hook declarations

### 3.1 Events

| `brot` event | Claude Code | Codex | Muse | OpenCode module source | Antigravity | Borg One (`borg1`) | Pi extension source |
|---|---|---|---|---|---|---|---|
| `session-start` | `SessionStart` | `SessionStart` | `SessionStart` | the first event seen for a root session (`session-created`), and `session.created` for a child session | `SessionStart` (flat handler array) | `SessionStart` (`format = "claude"`; handles `startup`/`resume`/`fork`/`clear`/`compact`, child subagent `parent_session_id`/`is_subagent`, `forked_from`, `cleared_from`; emits `post_compact_fyi` on `source = "compact"`) | `session_start` (`reason`: `startup\|reload\|new\|resume\|fork`, plus read-only `forkedFrom` / `clearedFrom`) |
| `session-end` | `SessionEnd` | `SessionEnd` | `SessionEnd` | `session.deleted` (`session-deleted`); `session.execution.*` other than started (`execution-ended`) | — (no `SessionEnd` event; sessions age out via transcript staleness) | `SessionEnd`, matcher `"*"` (`format = "claude"`; `"*"` required so `subagent_complete` fires) | `session_shutdown` (`reason: "reload"` maps to `ExecutionEnded` so the session stays `active`; other reasons end the session) |
| `post-tool-use` | `PostToolUse`, matcher `Bash\|Write` | `PostToolUse` | `PostToolUse` | `tool.execute.after` (`tool-after`) | `PostToolUse`, matcher `run_command\|write_file\|write_to_file` | `PostToolUse`, matcher `Bash\|Write` (`format = "claude"`; additive `tool_ok`, `tool_stdout`, `tool_stderr`, `file_created`) | `tool_result` (filtered to `bash` and `write`, trimmed payload) |
| `post-tool-use-failure` | `PostToolUseFailure`, matcher `Bash\|Write` | **not declared**: Codex 0.171.0 has no such event ([O] binary, [D] event list) | `PostToolUseFailure` | — (part of `tool-after`) | — (reported via non-empty `error` in `PostToolUse`) | — (reported via `tool_ok: false` in `PostToolUse`) | — (reported via `isError` / `exitCode` in `tool_result`) |
| `subagent-start` | `SubagentStart` | `SubagentStart` | `SubagentStart` | `session.created` carrying `parentID` | — (not exposed by Antigravity 1.5.16) | — (folded into `SessionStart` with `parent_session_id` + `is_subagent: true`) | — (Pi core has no built-in subagent runtime) |
| `subagent-stop` | `SubagentStop` | `SubagentStop` | `SubagentStop` | — | — | — (folded into `SessionEnd` with `matcher = "*"` and `reason = "subagent_complete"`) | — |
| `post-compact` | `PostCompact` | `PostCompact` | `PostCompact` | `session.compaction.ended` (`post-compact`, [O] `v2.5.1`) | — | — (folded into `SessionStart` with `source = "compact"`) | `session_compact` (metadata only; queues `{"context": …}` for next `context` callback) |
| `pre-tool` (HC-07a, P24) | `PreToolUse`, matcher `Bash` | `PreToolUse`, matcher `Bash` | see §9 D-2 | `tool.execute.before`, filtered in code to the shell tool (handles `warn`/`deny` JSON; `deny` throw verified [O] `v2.5.1`) | `PreToolUse`, matcher `run_command` (added in `v0.2.0`; requires Antigravity `>= 1.5.32` — returns `{}` on pass-through and `allow` / `deny` protojson; `<= 1.5.24` treats `{}` as deny) | `PreToolUse`, matcher `Bash\|Monitor` (`format = "claude"`; checks `Bash` and `Monitor` `tool_input.command`) | `tool_call`, filtered in code to `bash` (returns `{ block: true, reason }` on `deny`, queues `warn` for next `context` callback) |
| (OpenCode) `session-forked` | — | — | — | `ctx.session.hook("fork")` (resolves `forkedFrom` + `directory` via `ctx.session.get`, [O] `v2.5.1`) and `session.forked` event (deduplicated) | — | — (folded into `SessionStart` with `source = "fork"` and `forked_from`) | — (`session_start` carries `forkedFrom`) |
| (Antigravity) `stop` | — | — | — | — | `Stop` (flat handler array; maps to `ExecutionEnded`, stamping `last_event_at` without closing the session) | — | — |

No `UserPromptSubmit` hook on any harness, and no `Stop` hook on Claude Code, Codex, Muse, OpenCode, Borg One, or Pi (T3 `FR-HOOK-19`). On Antigravity, `Stop` is declared because Antigravity has no `SessionEnd` event; `brot` maps it to `ExecutionEnded` and returns `{}` so the turn finishes normally while keeping the session `active`. As of `brot 0.9.0` (P24), `pre-tool` is handled across Claude Code, Codex, Muse, OpenCode, and Antigravity—and in Borg One and Pi once `brot` ships `Harness::Borg1` / `Harness::Pi`—defaulting to pass-through (`[guard] mode = "off"`), warning or blocking raw deletes only when `[guard] mode` is configured to `"warn"` or `"block"`. On Antigravity, `v0.2.0+`'s `PreToolUse` hook requires **Antigravity `>= 1.5.32`** ([D], [O]): `brot` intentionally emits `{}` on pass-through (not `{"decision":"allow"}`, which would auto-approve shell calls on `1.5.32+`). On Antigravity `1.5.32+`, `decision` is optional and defaults to `"allow"` (pass-through), whereas older processes (`<= 1.5.24`) treated `{}` / legacy `allowTool: false` as deny and blocked every `run_command` with `tool call denied by pre-tool hook: `. Long-lived sessions started on `<= 1.5.24` must restart into Antigravity `1.5.32+`.

### 3.2 Command text

- **Claude Code, Codex, and Borg One (`borg1`):** `if command -v brot >/dev/null 2>&1; then brot hook <harness> <event>; fi`. When `brot` is missing, the hook exits 0 and prints nothing (DG-01). `brot doctor` recognises this form; a form such as `sh -c '…'` would show as `unknown` (T3 `FR-HOOK-9`).
- **Borg One (`borg1`) `format = "claude"` and matchers:** Every table in `hooks/borg1-hooks.toml` sets `format = "claude"` (with unique `name = "brot-<event>"`) rather than Borg One's default `"simple"` line-oriented format. `format = "claude"` gives `brot` structured JSON stdin—Claude-compatible common fields (`session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`) plus Borg One's additive fields (`parent_session_id`, `is_subagent`, `forked_from`, `cleared_from`, `tool_ok`, `tool_stdout`, `tool_stderr`, `file_created`, and `SessionEnd` `reason`/`parent`/`log_path`/`repo_root`)—and lets `brot` reuse its standard Claude-style JSON `hookSpecificOutput` envelope on stdout (`additionalContext` for `SessionStart` and `PreToolUse` `warn` omitting `permissionDecision`, and `permissionDecision: "deny"` + `permissionDecisionReason` for `PreToolUse` `block`). Three matcher details are load-bearing:
  - `SessionStart` omits `matcher` so all sources (`startup`, `resume`, `fork`, `clear`, `compact`) and child subagent starts fire; on `source == "compact"`, `brot` emits `post_compact_fyi` (bounded tracked objects + cleared/open blockers, no background refresh) instead of `session_fyi`.
  - `SessionEnd` explicitly sets `matcher = "*"` because Borg One's hook engine skips `subagent_complete` when `matcher` is omitted.
  - `PreToolUse` sets `matcher = "Bash|Monitor"` so `[guard]` inspects both shell tools (both of which also receive `BORG1_SESSION_ID` for explicit command attribution), while `PostToolUse` sets `matcher = "Bash|Write"` for shell creations and `Write` new-file detection (`file_created: true`).
- **Antigravity:** `if command -v brot >/dev/null 2>&1; then brot hook antigravity <event>; else printf '{}\n'; fi`. Antigravity expects every command hook to emit a JSON object on stdout even when `brot` is not installed (`{}` is a no-op / allow response on `SessionStart`, `PostToolUse`, `Stop`, and — on Antigravity `>= 1.5.32` — `PreToolUse`, DG-01; older `<= 1.5.24` processes treat `{}` on `PreToolUse` as deny and must be restarted into `1.5.32+`, [O], [D]). `brot doctor` parses `if …; then brot hook antigravity <event>; else …; fi` and recognises it as declared (`docs/hook-contract.md` §8, [O]).
- **Muse:** the argument vector `["brot", "hook", "muse", "<event>"]`, with `timeoutMs` set. Observed on Muse 1.4.25 with `muse plugins hook test` in a throwaway Muse home ([O]):
  - Muse finds `brot` on `PATH`, and the hook completes with exit 0.
  - With `brot` missing, the hook ends `failed` with "No such file or directory", and Muse does not block the tool call (`should_block: false`). Muse has no shell guard, so this is the v1 behaviour for DG-01. Whether Muse shows the failure to the user in a live session is [U].
  - Muse treats any argv element that contains `/` as a file inside the plugin, so `sh -c '… >/dev/null …'` fails validation. It does not expand variables in argv either.
  - Muse passes hooks a fixed set of environment variables in `muse plugins hook test` (`HOME`, `PATH`, `USER`, `SHELL`, `TERM`, `TMPDIR`, `LANG`, `LOGNAME` and the plugin variables). `BROT_DB`, `BROT_CONFIG` and every `XDG_*` variable are dropped, so `brot` under Muse always uses its default paths under `HOME`. In a live Muse session (verified 2026-11-23, [O]), plugin hooks and the agent shell do receive `MUSE_SESSION_ID`, enabling Muse subagent linking and shell session attribution (§10).
- **No hook names a plugin path or a bundled script.** Codex asks for a new review when a bundled script changes, even if the hook definition stays the same ([D]).

### 3.3 Keeping the hook text unchanged (HC-06a)

Codex and Muse approve hooks one at a time, by hash ([D], [O]):

- **Codex** keys trust by plugin, hook file path, event, group index and hook index ([O]). The key contains no version.
- **Muse** keys approval as `plugin:<id>:hook:<hook-id>` ([O]).

Rules that keep approvals valid across releases:

1. Never change a command, even to reformat it.
2. Never rename a hook file.
3. Codex groups and hooks are append-only, in a fixed order.
4. Muse hook `id`s and Borg One hook `name`s never change. They are named `brot-<event>`.
5. CI compares every hook file, and the `hooks` part of the Muse manifest, against the previous release tag. CI fails when they differ, unless the release notes flag a hook change (DS-05). Note: this check guards against unintended hook command drift (preserving zero-re-approval upgrades for pure `brot` CLI releases and clean hook review diffs); it does **not** catch non-hook edits under `plugins/brot/` that also invalidate Codex/Muse bundle hashes below, so release notes for any plugin release touching `plugins/brot/` outside the Muse `version`/`description`-only exception **must** remind Codex and Muse users to re-trust/re-approve per DS-05.

**Verified boundary ([O], 2026-12-04; live 5-harness check completed 2026-12-16):** keeping hook text unchanged still avoids re-approval across pure `brot` CLI binary upgrades (which touch no files inside `plugins/brot/`) and keeps hook diffs auditable, **but** both Codex and Muse also fingerprint bundle contents inside `plugins/brot/`, so plugin releases touching files outside the Muse `version`/`description`-only exception still require re-approval (observed on Codex `0.172.0` for `0.1.1 -> 0.1.2` manifest, `plugin.meta.toml`, and `compat.toml` changes; bisected file-by-file on Muse `1.4.25` across `compat.toml`, `skills/brot/SKILL.md`, `opencode/brot.js`, `hooks/antigravity-hooks.json`, and added files):

- **Codex (`codex-cli 0.172.0`):** records both `trusted_hash` (hook definition) and `trusted_content_hash` (plugin bundle content fingerprint) per hook in `~/.codex/config.toml`. Upgrading `0.1.1 -> 0.1.2` (6 files / 7 lines changed under `plugins/brot/`: manifest versions, `plugin.meta.toml`, and `compat.toml`; zero changes to `hooks/codex-hooks.json`) invalidated all 7/7 hook entries (`Hooks need review: 7 hooks are new or changed`), skipping hooks until re-trusted in `/hooks`. (Whether editing only `version` in `.codex-plugin/plugin.json` without `compat.toml` changes `trusted_content_hash` was not separately bisected on Codex.)
- **Muse (`1.4.25`):** isolated bisection in throwaway XDG homes proved that editing only `version` or `description` inside `.muse-plugin/plugin.json` keeps all 8/8 hooks `trusted_enabled` on `muse plugins update brot`, whereas editing any other file under `plugins/brot/` (`compat.toml`, `skills/brot/SKILL.md`, `opencode/brot.js`, `hooks/antigravity-hooks.json`, or adding a file) changes every hook's `definition_hash` and marks all 8/8 hooks `modified` (observed on exact tag upgrades `v0.1.0 -> v0.1.1` and `v0.1.1 -> v0.1.2`). Separately, on Git marketplaces, `muse plugins marketplace update` clones into a new `generations/<timestamp>/source` directory, leaving `muse plugins update brot` on the old `source/` copy and causing `muse plugins install brot@bitrot-sanitation-skill` to fail with `plugin 'brot' is already installed from a different source`; upgrading requires `muse plugins remove brot && muse plugins install brot@bitrot-sanitation-skill && muse plugins approve brot` (`remove` also clears saved `runtime_capabilities`). §8 item 2 records the full check.

## 4. In-process extension modules (OpenCode, Pi & DeepSeek Harness)

### 4.1 OpenCode module (HC-05, HC-12)

- **API & packaging:** targets the V2 server plugin API (`export default { id: "brot", async setup(ctx) { … } }`) packaged with `plugins/brot/opencode/package.json` (`"name": "brot-opencode"`, `"type": "module"`, `"exports": { ".": "./brot.js" }`, zero dependencies, [O] `v2.5.1`).
- **Session ID in shells (`FR-HOOK-4`):** the module injects nothing. OpenCode 2.3.0+ sets `OPENCODE_SESSION_ID` in every agent shell ([O] `v2.3.0` & `v2.5.1`, also documented in the built-in `shell` tool description), and `brot` resolves it (T3 contract). v1 therefore requires OpenCode 2.3.0 or later. This departs from HC-12, which asks for the `BROT_SESSION=opencode:<id> ` prefix; see §9 D-3.
- **Mappings (HC-12, P21, P24, v2.5.1 parity):**
  - a root session's first event becomes `session-created` (carrying `directory` so `start_cwd` is recorded even on standalone runs where OpenCode omits the root `session.created` event);
  - `session.deleted` and an interrupted execution (`reason: "shutdown"`) become a session end; `session.deleted` also cleans up `liveRoots`, `startedRoots`, `pendingContext`, and `sessionDirs` for long-lived servers;
  - `session.idle` is not an end;
  - child sessions start through `session.created` carrying `parentID`;
  - `ctx.session.hook("fork")` resolves `forkedFrom` (`session.fork.sessionID`) and `directory` (`session.location.directory`) fail-open via `await ctx.session.get({ sessionID })` ([O] `v2.5.1`), and `session.forked` events are handled defensively (deduplicated with `startedRoots`);
  - `session.compaction.ended` forwards to `post-compact` ([O] `v2.5.1`, P21);
  - `tool.execute.before` on `shell` forwards to `pre-tool` and `tool.execute.after` forwards to `tool-after`, both attaching per-session `directory` (tracked from `session.created`, `session.compaction.ended`, and `ctx.session.get`, falling back to `ctx.location.directory`) because OpenCode `v2.5.1` omits `input.workdir` on default-cwd `shell` calls ([O] `v2.5.1`).
- **Calls & `PLUGIN_ROOT`:** `Bun.spawn(["brot", "hook", "opencode", event], opts)`, written as that literal array because `brot doctor` recognises only literal forms. Without Bun it uses `node:child_process`. Each spawn sets `PLUGIN_ROOT` to the module's resolved package directory (`dirname(realpathSync(fileURLToPath(import.meta.url)))`, unless already set) so `brot` records `hook_events.plugin_version` from `package.json`. The JSON payload goes on stdin. The module awaits stdout for root `session-created`, `session-forked`, `post-compact`, and `pre-tool` (the events where `brot` prints context or a guard decision). Every other call runs without waiting, so the agent is never blocked.
- **Context and guard decisions:**
  - `{"context": …}` text from `session-created`, `session-forked`, `post-compact`, or `pre-tool` `warn` is queued per session (appending rather than overwriting if multiple arrive before the next request) and injected once through `ctx.session.hook("context")`, where every `e.system` element is `{ type: "text", text }` ([O] `v2.5.1`).
  - On `pre-tool` (`tool.execute.before`), `{"decision":"deny","reason":…}` throws `new Error(reason)` into OpenCode to block the raw delete (`session.tool.failed` with `executed: false`, [O] `v2.5.1`); `{"decision":"warn","context":…,"reason":…}` queues the warning into `pendingContext` without blocking; empty stdout, non-JSON output, unknown decisions, and spawn errors fail open without throwing.
- **`/clear` (P18):** a delivered root `session.created` names the session it replaced as `clearedFrom`, only when exactly one other root is live in this server (several windows sharing a server send nothing). A root first seen through its tool events is counted as live, never linked. brot 0.8.5+ records `continues` from it.
- **Guard (DG-01):** a missing `brot`, failed spawn, or malformed stdout is caught and fails open. Only an explicit `pre-tool` `"deny"` decision from a configured `[guard] mode = "block"` throws into OpenCode.
- **Install:** `opencode plugin add 'github:smorinlabs/bitrot-sanitation-skill#main::path:plugins/brot/opencode'` (verified [O] `v2.5.1` via `git+file://`), or copy/symlink the package directory (`plugins/brot/opencode`) or `brot.js` into `~/.config/opencode/plugins/` (OQ-06). Skills are watched in `~/.agents/skills`, `~/.config/opencode/skills`, `~/.config/opencode/skill`, `~/.opencode/skills`, and `~/.opencode/skill` ([O] `v2.5.1` `opencode.log`).

### 4.2 Pi extension (HC-16)

- **API:** targets Pi's TypeScript extension factory API (`export default function brotExtension(pi: any) { … }`) using only Node built-ins (`node:child_process`, `node:fs`, `node:path`, `node:url`) with zero external dependencies (`NF-05`, [D], [O]).
- **Session ID in shells (`FR-HOOK-5`):** the extension injects nothing. Pi sets `PI_SESSION_ID` and `PI_SESSION_FILE` in `bash` and `powershell` tool calls automatically, and `brot` resolves `PI_SESSION_ID` ([D], [O] Pi 1.10.0).
- **Mappings (P32):**
  - `session_start` → `brot hook pi session-start`, passing `sessionId`, `cwd`, `sessionFile`, `reason`, and read-only `forkedFrom` / `clearedFrom` derived from line 1 (`SessionHeader.id`) of `header.parentSession` (for `/fork` or CLI `pi --fork`) or `event.previousSessionFile` (for `/new`), so lineage survives Pi's extension reloads;
  - `session_shutdown` → `brot hook pi session-end` (passing `reason`, so `brot` maps `reload` to `ExecutionEnded` and leaves the session `active` while ending the session on `quit`/`new`/`resume`/`fork`);
  - `tool_call` (filtered to `bash`) → `brot hook pi pre-tool`;
  - `tool_result` (filtered to `bash` and `write`) → `brot hook pi post-tool-use`, forwarding trimmed payloads (`input.path` only for `write`; `bash` output initially capped at 65,536 UTF-16 code units and further trimmed by serialized UTF-8 byte length so the complete JSON payload stays within `brot`'s 1 MiB stdin limit without truncating `input.command`);
  - `session_compact` → `brot hook pi post-compact` (metadata only, omitting `compactionEntry.systemMessage`).
- **Calls & version discovery:** `spawn("brot", ["hook", "pi", event], { stdio: ["pipe", "pipe", "ignore"], env })`, written in that literal form so `brot doctor` detects it (`docs/hook-contract.md` §8), closing stdin via `child.stdin.end(payload)` and setting `PLUGIN_ROOT` to `plugins/brot` (resolving symlinks via `realpathSync`) when `package.json` is present so `hook_events.plugin_version` is populated. `session_start`, `post-compact`, and `pre-tool` await stdout (up to 2 s); `session_shutdown` shares a single `< 1 s` (`850 ms`, NF-01) budget across flushing in-flight `tool_result` hooks and awaiting `session-end` so `quit` flushes promptly before process exit; `tool_result` runs fire-and-forget.
- **Context and guard decisions:**
  - `{"context": …}` text from `session-start`, `post-compact`, or `pre-tool` `warn` is queued per session (`pendingContext`, appending rather than overwriting) and injected once on the next `context` callback as a non-persisted `role: "custom"` (`customType: "brot"`, `display: false`) message so `session.jsonl` is never mutated and idle turns preserve prompt caching.
  - On `pre-tool` (`tool_call`), `{"decision":"deny","reason":…}` returns `{ block: true, reason }` to block the raw delete; `{"decision":"warn","context":…,"reason":…}` queues the warning without blocking; missing `brot`, spawn errors, timeouts, empty stdout, and malformed JSON all fail open (`DG-01`).
- **Install:** symlink `plugins/brot/pi/brot.ts` into `~/.pi/agent/extensions/` and `plugins/brot/skills/brot` into `~/.pi/agent/skills/` (or `~/.agents/skills/`), or install the Pi package directly via `pi install <checkout>/plugins/brot` (`plugins/brot/package.json` declares `"type": "module"`, `"pi.extensions"`, and `"pi.skills"`). Global installs need no consent; project-local `.pi/` extensions require trusting the project folder in Pi.

### 4.3 DeepSeek Harness (`dsh`) Cordis plugin

- **Why native Cordis instead of experimental command-hook bridges:** DeepSeek Harness ships `dsh-hooks-claude-code` and `dsh-hooks-codex` under `packages/experimental/`, not in `dsh-base`, and both execute hook subprocesses inside `dsh`'s workspace shell sandbox (which blocks writes to `$XDG_DATA_HOME/brot/brot.db` and strips `DSH_*`), omit `PostCompact`/`SessionEnd`/`PostToolUseFailure`, drop `parentSessionId`, and flatten structured `write` create/update fields.
- **API:** zero-dependency ESM Cordis plugin (`export const name = "brot"; export function apply(ctx)`) in `plugins/brot/deepseek-harness/brot.mjs`, also packaged as a `dsh.bundle` (`package.json` + `cordis.patch.yml`). Runs in-process in the `dsh` Host (outside workspace sandboxes).
- **Calls & version discovery:** `spawn("brot", ["hook", "deepseek-harness", event])` (literal form recognized by `brot doctor`), closing stdin immediately and passing `PLUGIN_ROOT = import.meta.dirname` so `brot` records `package.json`'s `version`.
- **Mappings (source-verified against `deepseek-ai/deepseek-harness@9e7a0955` / `@deepseek-ai/dsh@0.3.0-rc.4`, [D]/[U]):**
  - `agent/created` → `session-start` (computes deterministic JSONL `transcriptPath` unless `$DSH_HOME/sessions/.segments/sessions.sqlite` exists; injects `{"context": …}` as a frozen v4 `UserMessage` with `source: { kind: "brot" }` for non-subagent agents);
  - `agent/disposed` → `session-end` (`reason: "disposed"`);
  - `tools/pre-execute` → `pre-tool` for local (`!exec.host`) `bash`/`pwsh` (`deny` returns `{ kind: "deny", reason }`; `warn` stashes by `callId` for `tools/post-execute` to prepend onto `downstream.additionalContexts`);
  - `tools/result` → `tool-after` for local `bash`, `pwsh`, `write` (trims `content`/`before`/`after` to keep payloads well under `brot`'s 1 MiB cap), and `str_replace_editor` (`command: "create"`); caps giant shell stdout keeping head and tail;
  - `subagent/start` & `subagent/end` → `subagent-start` / `subagent-stop` (`parentSessionId` → `id`);
  - `session/event` (`compaction/end` without error) → asynchronous `post-compact` (scheduled via `queueMicrotask` so `agent.inject` never runs reentrantly inside `session/event`).
- **Session ID in shells (`FR-HOOK-4`):** DeepSeek Harness sets `DSH_SESSION_ID` in local `bash`/`pwsh` and persistent PTY shells, and `brot` reads it automatically.
- **Guard (DG-01):** missing `brot`, spawn errors, malformed stdout, and missing optional Cordis services fail open cleanly.

## 5. Skill (CV-02, thin-wrapper architecture)

`plugins/brot/skills/brot/SKILL.md` is a thin Layer 0 wrapper (≤25 lines) carrying:

- the action-scoped description (CV-03, 300–500 characters, carved against `session-loose-ends`, CV-04);
- ownership metadata (`metadata.brot-stub: "1"` and `metadata.brot-managed-by: "plugin"` so `brot skill install` / `uninstall` never conflate plugin checkouts or Mode C symlinks with CLI-installed stubs);
- the non-negotiable iron law ("never raw-delete a tracked object; use `brot object clean`, with the cloud print-only exception; register untracked items first");
- the bootstrap command (`brot skill view -o table`) plus the once-per-session capability check (`brot skill compat -o json` or `brot --version -o json`, verifying `guide-v1` and `hook-v1` and reporting any missing required capability);
- a safe failure fallback: if `brot` is missing, tell the user and stop registering; if `brot skill view -o table` fails (older binary or environment error), inspect `brot --version -o json` and `brot --help`, permit read-only checks and registration, and withhold cleanup, `--force-agent`, and `brot quarantine purge` until actual relevant guidance loads.

Canonical progressive-disclosure guidance lives inside the `brot` binary (`brot 0.11+`), so pure CLI upgrades keep agent instructions current without plugin releases or Codex/Muse re-trust:

| Surface | Holds |
|---|---|
| `brot skill view -o table` (Layer 1 overview) | Compact live environment snapshot (version, capabilities, `[clean] policy`, soft-delete defaults, `[guard] mode`, DB status, current harness hook status), iron law, Red Flags table (CV-07), first-use session/registration hook verification rule, workflow summary, and `-o table` topic routing table |
| `brot skill view registration -o table` | What hooks register automatically, trust levels, validation, and manual commands |
| `brot skill view blockers -o table` | How to add, evaluate, and resolve checked and agent blockers |
| `brot skill view cleanup -o table` | Cleanup policy (`SK-17`), `[close]` auto-close & `brot reconcile`, `--dry-run -o json` plans, soft-delete modes by type (`SK-21`), restore (`SK-22`), soft risks, hard stops, force rules (`SK-11`), and honest undo reporting |
| `brot skill view degraded-modes -o table` | `brot` missing, version out of range, uninitialized/behind DBs, and DG-06 hook diagnostics with fix commands |
| `brot skill view end-report -o table` | Structured end-of-session report, orphan adoption, and session linking |
| `brot skill view rules -o table` | Inspecting built-in and custom capture/close/guard/parse rules (`brot rule list\|view\|explain`) |
| `brot skill view cloud -o table` | Print-only cloud registration, `--check-command`, and `mark-cleaned` |

Harness setup and install/trust/verification guides (Claude Code, Codex, Muse, OpenCode, Antigravity, Borg One, Pi, DeepSeek Harness) remain in repo docs (`README.md` and `docs/installation.md`, not bundled inside `plugins/brot/`).

The skill never uses `--force-agent` unless the user asks for it, and then passes the user's request as `--reason` (OQ-15 (f)).

## 6. Capability compatibility & one-way asset generation (DS-03, #6)

`bitrot-sanitation` (`v0.13.0+`) is the single canonical source of truth for the plugin's thin `SKILL.md` stub, `compat.toml`, and declarative hook files (`hooks/hooks.json`, `hooks/codex-hooks.json`, `hooks/antigravity-hooks.json`, `hooks.json`, `hooks/borg1-hooks.toml`, and `hooks/muse-hooks.json` as the canonical `capabilities.hooks` fragment projected into `.muse-plugin/plugin.json` while `.muse-plugin/plugin.json` keeps release metadata from `plugin.meta.toml`). Regenerate them one-way via `just gen-brot` (`brot skill generate --target plugin --group skill --group compat --group hooks --out plugins/brot`) and verify zero drift via `just gen-brot-check` (`--check` plus `git diff --exit-code`), alongside `just gen` / `just gen-check` (`harness-kit gen`) for marketplace and plugin manifests.

`plugins/brot/compat.toml` uses deterministic capability negotiation instead of a hard semver upper-cap:

```toml
schema_version = 1
required_capabilities = ["guide-v1", "hook-v1"]
optional_capabilities = ["hook-v2"]
```

- `guide-v1` covers the built-in progressive-disclosure guide (`brot skill view -o table`, `brot skill list`) and read-only session/status surfaces.
- `hook-v1` covers the canonical `brot hook <harness> <event>` contract across all harnesses.
- `hook-v2` (optional) advertises the versioned `"v": 2` structured hook envelope with SQLite-backed `sessions.instance_id` lineage tracking.

The thin plugin stub directs the agent to verify `guide-v1` and `hook-v1` once per session via `brot skill compat -o json` (or `brot --version -o json`) and report any missing required capability (DG-02), eliminating semver upper-cap lockouts when newer `brot` versions remain capability-compatible. Hooks still call `brot` directly without a pre-check (§1.1).

## 7. Tests

| Layer | What | How |
|---|---|---|
| Manifests | Each harness accepts the plugin | `claude plugin validate`, `muse plugins validate --json` (zero errors), `agy plugin validate --json ./plugins/brot` (zero errors; warns only on Claude's `hooks/hooks.json`), `harness-kit gen --check` |
| Hook text | Every command matches the §3.1 table, Antigravity JSON, Borg One TOML (`tomllib`), and Muse `hooks/muse-hooks.json` vs `.muse-plugin/plugin.json` `capabilities.hooks` parity hold, `opencode/package.json`, Pi `package.json`, and `deepseek-harness/package.json` versions match `plugin.meta.toml`, and the stability check from §3.3 passes | `python3 -I tests/hooks.py` |
| Thin-wrapper, capabilities & one-way asset parity | Validates `compat.toml` via stdlib `tomllib` (`schema_version = 1`, `guide-v1`/`hook-v1`, optional `hook-v2`, no semver upper-cap), thin `SKILL.md` frontmatter/Candidate v2 description/safety invariant/`brot skill compat -o json` bootstrap, removal of `references/`, absence of `// brot-managed: v1` in `opencode/brot.js`, `hooks/muse-hooks.json` parity with `.muse-plugin/plugin.json`, and (with `BROT_BIN` or compatible `brot` on `PATH`) live `brot skill compat -o json` negotiation (positive + fail-closed negative), `brot skill generate --target plugin --group skill --group compat --group hooks --out plugins/brot --check`, and behavioral `brot skill view -o table` / `list` routing across all 7 topics under `BROT_OUTPUT=name` | `python3 -I tests/parity.py` (offline in `check` CI job; live in `corpus-replay` CI job alongside `just gen-brot-check`) |
| Shim replay | Each declared command, run with a payload on stdin and a throwaway `BROT_DB`, records the expected outcome in `brot`'s hook-event record (DEP-13), prints a JSON object on stdout with empty stderr for Antigravity, and prints empty or JSON-object stdout with empty stderr for Borg One | Fixtures come from `BROT_FIXTURES`, a path to brot's checkout. None are copied into this public repo (CV-09). Without `BROT_FIXTURES`, the test is skipped and says so; Borg One replay also skips cleanly if `BROT_FIXTURES/borg1` is absent or the installed `brot` does not yet support `borg1` |
| OpenCode module | The mappings in §4.1, absolute directory precedence, cross-directory disposal, UTF-8 byte boundary cap, eviction, and corpus replay against a fake `ctx` | `node --test tests/opencode.test.mjs`, no dependencies (NF-05) |
| Pi extension | The mappings in §4.2 (startup/lineage, `tool_call` `warn`/`deny`/fail-open, `tool_result` trimming, `session_compact`, non-mutating `context` injection, `session_shutdown`), against a fake Pi API | `node --test tests/pi.test.mjs`, no dependencies (NF-05) |
| DeepSeek Harness plugin | The mappings in §4.3 (`agent/created`, `agent/disposed`, `tools/pre-execute` `deny`/`warn`/fail-open, `tools/post-execute`, `tools/result` trimming, `subagent/start`/`end`, async `compaction/end`, plus real `brot` replay when `BROT_FIXTURES` is set and `brot` supports `deepseek-harness`) | `node --test tests/deepseek-harness.test.mjs`, no dependencies (NF-05) |
| Missing `brot` | Every shell-guarded shim exits 0 when `PATH` has no `brot` (empty stdout on Claude Code/Codex/Borg One; `{}` on Antigravity) | `python3 -I tests/hooks.py` |
| Skill | Fleet skill checks | `skill-quality` layers 1, 2, 3, 4 against the worktree (CV-01) |

## 8. Verification before v0.1.0

Each check runs in a throwaway harness home (`CODEX_HOME`, the Muse `XDG_*` variables, a temporary Claude config, a temporary `HOME` for Antigravity, or `--agent-dir`/`--session-dir` with `PI_OFFLINE=1` for Pi). None touches the user's live configuration.

1. Install the plugin from a local marketplace on each harness, and confirm the hooks fire, using `brot doctor` with a throwaway `BROT_DB`. Done so far ([O]):
   - Muse: installed and approved in a throwaway Muse home. Its `post-tool-use` hook ran `brot` through `muse plugins hook test`. Live Muse sessions verified 2026-11-23 ([O]): hooks and the agent shell receive `MUSE_SESSION_ID`, enabling Muse subagent linking and shell attribution.
   - OpenCode: the module ran against the real `brot` with a captured payload. `brot doctor` reported it `declared` and `firing` from a throwaway OpenCode config directory. Live OpenCode sessions verified 2026-11-23 (resume/fork) and 2026-11-26 (interactive `/clear`).
   - Claude Code 2.1.330: one headless session with `--plugin-dir` and a throwaway `BROT_DB` ran `git worktree add`. `brot` recorded `session-start` (ok), `pre-tool` (ignored), `post-tool-use` (ok) and `session-end` (ok), with plugin version `0.0.0`, and registered the worktree and its branch as hook registrations needing validation.
   - Codex 0.171.0: `codex plugin add` into a throwaway `CODEX_HOME` installed a manifest whose `hooks` entry is `./hooks/codex-hooks.json`. Live Codex sessions verified 2026-11-23 (subagents, compaction, resume, fork) and 2026-11-26 (interactive `/clear`, direct native `codex` parent PID).
   - Antigravity 1.5.16: `agy plugin validate --json ./plugins/brot` reported 0 errors (`components.hooks: 1`, `components.skills: 1`, only the expected multi-tool warning on Claude's `hooks/hooks.json`). Fixture replay against `brot` replayed all 11 declared Antigravity payloads cleanly (non-error outcomes, valid JSON stdout, empty stderr), and `brot doctor` detected the installed plugin under `~/.gemini/config/plugins/brot/hooks.json` as `declared` with `post-tool-use`, `session-start`, and `stop`.
   - Borg One (`borg1`): `plugins/brot/hooks/borg1-hooks.toml` verified via `tests/hooks.py` (`tomllib` structure, matchers, `format = "claude"`, unique `brot-*` names, guarded command text, missing-`brot` exit-0 silent check, and `v0.3.0` stability check showing zero changes to existing harness hook files), plus `just gen-check`, `agy plugin validate`, `claude plugin validate`, and `muse plugins validate --json`. Fixture replay (`BROT_FIXTURES/borg1/*.json`) and live `borg1` session + `brot doctor` verification remain [U] pending `brot` shipping `Harness::Borg1`.
   - Pi 1.10.0 (2026-12-17): live isolated smoke test (`--agent-dir` / `--session-dir` in temp dirs, `PI_OFFLINE=1`, all other harness session env vars cleared) loading `plugins/brot/pi/brot.ts` and `plugins/brot/skills/brot` against the compiled `brot` binary verified `skill:brot` discovery, `PI_SESSION_ID` shell attribution (`brot doctor` reported `pi`: `declared`, `not-applicable`, `firing: true`, `plugin_version: "0.3.0"`, `attribution: working`), automatic branch registration from `bash`, `[guard] mode = "block"` intercepting raw `rm -f` with `{ block: true, reason }`, and an empty `hook.log`. `just all` with `BROT_FIXTURES` passed `tests/hooks.py` (75 replay payloads, `v0.3.0` hook stability intact), `tests/opencode.test.mjs` (11/11), `tests/pi.test.mjs` (5/5), `agy plugin validate`, and `muse plugins validate`.
2. ~~On Codex and Muse, approve the hooks. Bump only the plugin version, reinstall, and confirm the hooks still run without a new approval. This tests the HC-06a premise.~~ **Done 2026-12-04 to 2026-12-16 ([O], Codex `0.172.0` & Muse `1.4.25` on `v0.1.0 -> v0.1.1 -> v0.1.2`, zero hook text changes):**
   - **Codex (`0.172.0`, live):** `codex plugin marketplace upgrade bitrot-sanitation-skill && codex plugin add brot@bitrot-sanitation-skill` (`0.1.1 -> 0.1.2`) left the prior `0.1.1` `[hooks.state]` entries in `~/.codex/config.toml` unchanged, so Codex's newly computed `0.1.2` bundle fingerprint no longer matched the stored `trusted_content_hash` values; `codex exec` skipped all `brot` hooks and interactive `codex` displayed `Hooks need review 7 hooks are new or changed.` After re-trusting in `/hooks`, Codex fired `plugin 0.1.2` (`brot doctor`: `declared, trust unknown`, 1,181 events in 24h; 1 `BROT201` from a > 1 MiB tool payload hitting `brot`'s stdin size guard).
   - **Muse (`1.4.25`, throwaway XDG homes & live):** In-place `muse plugins update brot` preserved 8/8 `trusted_enabled` approvals **only** when edits stayed strictly inside `.muse-plugin/plugin.json` (`version`/`description`). Upgrading exact tags `v0.1.0 -> v0.1.1` and `v0.1.1 -> v0.1.2` (or editing `compat.toml`, `skills/brot/SKILL.md`, `opencode/brot.js`, or `hooks/antigravity-hooks.json`) changed every hook's `definition_hash` and marked all 8/8 hooks `modified`. On Git marketplaces, `muse plugins marketplace update` creates `generations/<timestamp>/source`, requiring `muse plugins remove brot && muse plugins install brot@bitrot-sanitation-skill && muse plugins approve brot` (`remove` clears `runtime_capabilities`). After running that upgrade sequence live on `0.1.2`, Muse fired `plugin 0.1.2` cleanly (`brot doctor`: `declared, trusted`, `approval recorded for 8 of 8 brot hooks`, 6 events, 0 errors).
   - **5/5 live verification (`brot 0.8.6`, plugin `0.1.2`, 2026-12-16):** `brot doctor` confirmed all five harnesses (`claude-code`, `codex`, `muse`, `opencode`, `antigravity`) declared and firing on `0.1.2`. See §3.3 for the updated HC-06a boundary (CLI-only `brot` upgrades still require zero re-approval; plugin bundle releases require Codex `/hooks` re-trust and Muse re-approval).
   - **Phase 2 sync verification (`brot 0.9.0`, plugin `0.2.0`, 2026-12-16):** verified `just gen-check`, fixture replay across all 75 declared payloads (including Antigravity `PreToolUse.run-command.json`), OpenCode module unit tests (including `pre-tool` `warn`/`deny`/fail-open and `session.compaction.ended` `post-compact`), `agy plugin validate`, `muse plugins validate --json`, and `claude plugin validate`, with Claude Code, Codex, and Muse hook definitions kept byte-identical to `v0.1.2`.
   - **OpenCode `v2.5.1` parity audit (2026-12-17):** live isolated probes against `opencode v2.5.1` verified `session.deleted`, `session.execution.interrupted` (`reason: "user"`), `session.compaction.started`/`ended`, `tool.execute.before` throwing `new Error` (`session.tool.failed` with `executed: false`), `session.hook("context")` (`e.system` item `{ type: "text", text }`), `ctx.session.get({ sessionID })` returning `fork.sessionID` + `location.directory`, `OPENCODE_SESSION_ID` in agent shells, `opencode plugin add` subpath packaging (`plugins/brot/opencode/package.json`), and `~/.agents/skills` discovery. Added `plugins/brot/opencode/package.json`, `PLUGIN_ROOT` export, `ctx.session.get` fork linking, per-session `directory` tracking, and `session.deleted` map cleanup; all Claude Code, Codex, Muse, and Antigravity hook files remain untouched (`HC-06a`).
3. ~~Run Muse with `brot` missing~~ Done: the hook fails and does not block (§3.2).
4. ~~Measure Muse `pre-tool` latency~~ Done 2026-11-22: 8.9 ms p95 (D-2).

## 9. Open design decisions

| ID | Question | Options | Recommendation |
|---|---|---|---|
| D-1 | How does the Codex manifest get its `hooks` key? harness-kit 0.4.0 cannot write it, and `plugin.meta.toml` rejects unknown keys | A: add an optional `codex_hooks` path to harness-kit (a separate PR in that repo), then generate. B: set `codex = false` and hand-maintain `.codex-plugin/plugin.json` | **Decided 2026-11-22 (owner): A.** Shipped in harness-kit v0.5.0 (`codex_hooks`); `plugin.meta.toml` sets `codex_hooks = "./hooks/codex-hooks.json"` |
| D-2 | Muse rejects `matcher`, so a Muse `pre-tool` hook runs `brot` on every tool call | A: declare it. B: leave it out until Muse supports matchers | **Decided on evidence: A.** `brot hook muse pre-tool` measured 7.7 ms p50 and 8.9 ms p95 over 60 runs (2026-11-22, brot 0.8.2), far inside the 100 ms p95 budget of T3 `FR-HOOK-7` |
| D-3 | OpenCode session ID for `brot` commands the agent runs (HC-12, T3 `FR-HOOK-4`) | A: inject `BROT_SESSION` as env. B: prefix the command, as HC-12 says. C: inject nothing and require OpenCode 2.3.0 or later, which sets `OPENCODE_SESSION_ID` itself | **Decided 2026-11-22 (owner): C.** v1 requires OpenCode 2.3.0 or later. The prefix can be added later without changing any other hook |
| D-4 | How are Antigravity's `.antigravity-plugin/plugin.json`, plugin-root `hooks.json`, and repo-level `.agents/plugins.json` maintained? | A: extend harness-kit with Antigravity manifest + `antigravity_hooks` generation, then declare `antigravity_hooks = "./hooks/antigravity-hooks.json"` in `plugin.meta.toml`. B: hand-maintain all three Antigravity files alongside harness-kit | **Decided (A).** Shipped in `harness-kit` `v0.6.0`; `plugin.meta.toml` sets `antigravity_hooks = "./hooks/antigravity-hooks.json"` so `harness-kit gen --check` prevents drift across all generated manifests and `plugins/brot/hooks.json` |
| D-5 | How should Borg One (`borg1`) hooks be formatted and packaged? | A: ship `plugins/brot/hooks/borg1-hooks.toml` using `format = "claude"` (`[[hooks.*]]` tables ready to merge into `~/.borg1/config.toml`) and keep skill installation via `~/.agents/skills/brot` or `~/.borg1/skills/brot`. B: use Borg One's default `format = "simple"` line protocol | **Decided (A).** `format = "claude"` supplies structured JSON stdin (including additive `parent_session_id`, `is_subagent`, `forked_from`, `cleared_from`, `tool_ok`, `tool_stdout`, `tool_stderr`, and `file_created`) and supports Claude-style `hookSpecificOutput` JSON on stdout without adding a new line-protocol encoder in `brot`. Keeping `borg1-hooks.toml` as a standalone file preserves byte-identical existing hook files (`HC-06a`) |
| D-6 | How should the Pi extension and skill be packaged alongside the existing manifests without disturbing `HC-06a` or other harnesses? | A: ship `plugins/brot/pi/brot.ts` (zero-dep Node-builtin TypeScript extension) and `plugins/brot/package.json` (`"type": "module"`, `"pi": {"extensions": ["./pi/brot.ts"], "skills": ["./skills"]}`), supporting both symlink install into `~/.pi/agent/` and `pi install ./plugins/brot`. B: maintain a separate npm repository | **Decided (A, 2026-12-17).** Keeps all harnesses in one repo (`OQ-11`), leaves existing Claude/Codex/Muse/Antigravity/Borg One hook files byte-identical (`HC-06a`), passes `agy plugin validate` and `muse plugins validate` cleanly, and lets `tests/hooks.py` enforce `package.json` version parity with `plugin.meta.toml` |
| D-7 | Should DeepSeek Harness (`dsh`) use its experimental Claude/Codex command-hook bridges or a native in-process Cordis plugin? | A: ship a native zero-dependency Cordis plugin + `dsh.bundle` (`plugins/brot/deepseek-harness/{brot.mjs,package.json,cordis.patch.yml}`). B: configure `dsh-hooks-claude-code` or `dsh-hooks-codex` | **Decided (A, 2026-12-19).** The experimental bridges run hook subprocesses inside `dsh`'s workspace shell sandbox (blocking writes to `brot.db` and stripping `DSH_*`), omit `PostCompact`/`SessionEnd`/`PostToolUseFailure`, drop `parentSessionId`, and flatten structured `write` fields. A native Cordis plugin runs in the `dsh` Host, preserves full tool/subagent/compaction fidelity, leaves all declarative hook files untouched (`HC-06a`), and syncs its `package.json` version in `tests/hooks.py` |

## 10. Notes for T3 (`brot`)

- Codex 0.171.0 has no `PostToolUseFailure`. T3's hook contract lists it for Codex.
- An OpenCode module can set shell env through `shell.hook("create.before")` (D-3).
- Muse plugin hooks receive a fixed environment in `muse plugins hook test` (§3.2), without `MUSE_SESSION_ID`, `BROT_DB`, or `XDG_*`. Live Muse sessions (verified 2026-11-23, [O]) do pass `MUSE_SESSION_ID` to hooks and the agent shell, so Muse subagent linking and shell attribution work.
- Under Muse, `BROT_DB` and `XDG_*` never reach `brot hook` (§3.2), so a throwaway database cannot be used in a live Muse test.
- Claude Code's `WorktreeCreate` hook fires for harness-native worktrees. It is a possible source for registering those worktrees (T3's call).
- Borg One (`borg1`) v1 hook contract notes: `BORG1_SESSION_ID` is exported in both `Bash` and `Monitor` tool calls; `SessionEnd` uses `matcher = "*"` so `subagent_complete` fires; `SessionStart` (`source == "compact"`) expects `post_compact_fyi` (no background refresh) in `hookSpecificOutput.additionalContext`; `PostToolUse` adds `tool_ok`, `tool_stdout`, `tool_stderr`, and `file_created` alongside `tool_response`; and `brot doctor` inspects `~/.borg1/config.toml` and (when trusted via `~/.borg1/trust.toml`) `<repo>/.borg1/config.toml`.
