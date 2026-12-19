# Installation, Upgrades & Verification

This plugin connects coding agents to the [`brot`](https://github.com/smorinlabs/bitrot-sanitation) CLI across **Claude Code**, **Codex**, **Muse**, **OpenCode**, and **Antigravity**.

Choose the integration mode that fits your workflow (mode letters match [`bitrot-sanitation/docs/setup.md`](https://github.com/smorinlabs/bitrot-sanitation/blob/main/docs/setup.md)):

| Mode | Automatic capture & reminders | Pre-tool `[guard]` | `brot` skill discipline | Harness consent step |
|---|---|---|---|---|
| **[Mode A: Hooks and Skill *(Recommended)*](#mode-a-hooks-and-skill-recommended)** | Best-effort capture; session-start + `post-compact` reminders *(Antigravity: `SessionStart`, `PostToolUse`, `Stop`; no `PostCompact` or subagent hooks)* | Opt-in (`[guard] mode = "warn" \| "block"`, default `"off"`, fail-open) | Yes | Per harness (Codex `/hooks`, Muse `approve`) |
| **[Mode B: Hooks Only (No Skill)](#mode-b-hooks-only-no-skill)** | Same as Mode A | Same as Mode A | No | Per harness (Codex `/hooks`, Muse `approve`) |
| **[Mode C: Skill Only (No Hooks)](#mode-c-skill-only-no-hooks)** | No *(agent registers explicitly)* | No | Yes | None |

> **CLI direct setup alternative (`brot 0.11+`):** If you prefer not to install via a marketplace plugin (or use OpenCode/Antigravity without cloning this repository), preview and install directly from the CLI:
> - `brot skill install --dry-run` — preview what would be installed across all detected harnesses (unqualified `brot skill install` targets every detected harness).
> - `brot skill install --harness opencode` — target a single harness (accepts `claude-code`, `codex`, `muse`, `opencode`, `antigravity`).
> - `brot skill install --skill-only` — install only the thin `SKILL.md` stubs (Mode C equivalent, no hooks).
>
> `brot skill status` detects installed plugins, Mode C symlinks, and existing hooks, and `brot skill install` skips plugin-managed harnesses and preserves Mode C symlinks and plugin-owned files (`brot-managed-by: "plugin"`). On Muse, `brot skill install` hands hook installation off to the native Muse plugin commands below.
>
> **Switching modes:** `brot skill uninstall` removes only exact CLI-installed stubs (`brot-managed-by: "cli"`) and exact CLI-owned hooks (`// brot-managed: v1` for OpenCode, exact CLI hook handlers for JSON configs), leaving marketplace plugins, Mode C symlinks, manual `brot.js` copies, and hand-edited files untouched. Remove any overlapping manual symlinks or plugin installs separately before switching channels so hooks do not fire twice.

---

## Prerequisite: Install `brot`

Installing this plugin does **not** install the `brot` binary. Install `brot` from [`smorinlabs/bitrot-sanitation`](https://github.com/smorinlabs/bitrot-sanitation) first (requires Rust 1.96+ to build from source and Git 2.45.0+ to clean worktrees and branches; `gh` is optional for PR checks and closing):

```sh
# Directly from GitHub (or `cargo install --path . --locked` from a local checkout)
cargo install --git https://github.com/smorinlabs/bitrot-sanitation.git --locked

# Confirm version, schema_version, and capabilities match plugins/brot/compat.toml
brot --version -o json

# On a fresh install, initialize brot.db before your first harness session
# (hooks never create or migrate brot.db)
brot doctor --fix
```

On an **existing installation** (for example after upgrading `brot` from `0.8.x` to `0.9.0`, which migrates schema `v6 → v7`), run report-only `brot doctor` first before running `brot doctor --fix`: in addition to migrating the schema, `brot doctor --fix` updates object/session statuses and recovers interrupted cleans or purges machine-wide.

---

## Mode A: Hooks and Skill (Recommended)

### Claude Code

```sh
claude plugin marketplace add smorinlabs/bitrot-sanitation-skill
claude plugin install brot@bitrot-sanitation-skill
```

- **Consent:** enable the plugin when prompted.
- **Upgrade (Mode A):**
  ```sh
  claude plugin marketplace update bitrot-sanitation-skill
  claude plugin update brot@bitrot-sanitation-skill
  ```
- **Verify:** run the [three verification checks](#verifying-your-setup) below. In `brot doctor`, `claude-code` shows as declared with recent events once a session starts.
- **Uninstall (Mode A):** `claude plugin uninstall brot@bitrot-sanitation-skill`.

### Codex

```sh
codex plugin marketplace add smorinlabs/bitrot-sanitation-skill
codex plugin add brot@bitrot-sanitation-skill
```

- **Consent / Trust:** open `/hooks` in Codex and trust each `brot` hook. Codex skips an untrusted hook. Hooks are on by default; `features.hooks = false` disables them, and a managed `requirements.toml` can restrict which hooks are allowed to run (for example, `allow_managed_hooks_only = true`).
- **Upgrade (Mode A):** upgrading the `brot` CLI binary alone requires **no** re-trust. On `codex-cli 0.172.0`, upgrading the plugin bundle:
  ```sh
  codex plugin marketplace upgrade bitrot-sanitation-skill
  codex plugin add brot@bitrot-sanitation-skill
  ```
  changed Codex's bundle fingerprint (`trusted_content_hash`) on `0.1.1 → 0.1.2` even with unchanged hooks (manifest-only version bumps were not separately bisected), so open `/hooks` and re-trust the `brot` hooks after a plugin release.
- **Verify:** run the [three verification checks](#verifying-your-setup) below. In `brot doctor`, `codex` shows as `declared, trust unknown` (because `brot` does not recompute Codex's hook hashes) with recent events once the hooks are trusted and fire.
- **Uninstall (Mode A):** `codex plugin remove brot@bitrot-sanitation-skill`.

### Muse

```sh
muse plugins marketplace add bitrot-sanitation-skill https://github.com/smorinlabs/bitrot-sanitation-skill.git
muse plugins install brot@bitrot-sanitation-skill
muse plugins approve brot
```

- **Consent / Approve:** Muse runs a plugin hook only after it is approved. Approval is per hook. Upgrading the `brot` CLI binary alone requires **no** re-approval. On Muse `1.4.25`, upgrading the plugin bundle invalidates Muse's hook definition hashes whenever files under `plugins/brot/` change outside `version`/`description` in `.muse-plugin/plugin.json` (including `compat.toml` and `skills/brot/SKILL.md`).
- **Upgrade (Mode A):** on Muse `1.4.25` Git marketplaces, `marketplace update` creates a new generation path, so upgrade and re-approve with:
  ```sh
  muse plugins marketplace update bitrot-sanitation-skill \
    && muse plugins remove brot \
    && muse plugins install brot@bitrot-sanitation-skill \
    && muse plugins approve brot
  ```
  *(Note: `muse plugins remove brot` clears saved `runtime_capabilities` entries before `approve` recreates them.)*
- **Verify:** run the [three verification checks](#verifying-your-setup) below. In `brot doctor`, `muse` shows as `declared, trusted` (with approval recorded for 8 of 8 `brot` hooks) and recent events once the hooks fire.
- **Uninstall (Mode A):** `muse plugins remove brot`.

### OpenCode

Requires **OpenCode 2.3.0+** (which sets `OPENCODE_SESSION_ID` in agent shells). OpenCode loads plugin modules and skills from its config directories. Clone the repository (or skip `git clone` and set `CLONE_DIR` to your existing clone's absolute path) and symlink both:

```sh
CLONE_DIR="$PWD/bitrot-sanitation-skill"
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
mkdir -p ~/.config/opencode/plugins ~/.config/opencode/skills
ln -s "$CLONE_DIR/plugins/brot/opencode/brot.js" ~/.config/opencode/plugins/brot.js
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.config/opencode/skills/brot
```

- **Consent:** none (plugin modules load as code).
- **Upgrade (Mode A):** `git -C "$CLONE_DIR" pull` (symlinks pick up updated `opencode/brot.js` and `skills/brot` automatically).
- **Verify:** run the [three verification checks](#verifying-your-setup) below. In `brot doctor`, `opencode` shows as declared with recent events once a session runs.
- **Uninstall (Mode A):** remove both symlinks (`~/.config/opencode/plugins/brot.js` and `~/.config/opencode/skills/brot`).

### Antigravity

Requires **Antigravity `>= 1.5.32`** for plugin `v0.2.0+` hooks: `PreToolUse` emits `{}` on pass-through and when `brot` is missing, which Antigravity `1.5.32+` treats as allow while older `<= 1.5.24` processes treat `{}` as deny on every `run_command` (restart any long-lived session into `1.5.32+`). Install the plugin from a local checkout (if already cloned, skip `git clone` and set `CLONE_DIR` to the existing clone's path; this repository also ships [`.agents/plugins.json`](../.agents/plugins.json), so Antigravity discovers `plugins/brot` automatically when this repo is opened as a workspace):

```sh
CLONE_DIR="$PWD/bitrot-sanitation-skill"
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
agy plugin install "$CLONE_DIR/plugins/brot"
```

- **Consent / Enablement:** enabled plugin hooks run on install without a separate per-hook trust step. Run `agy plugin list` (or `/hooks` inside Antigravity CLI) to confirm the plugin is enabled and its hooks loaded; if disabled, run `agy plugin enable brot`.
- **Upgrade (Mode A):** ensure Antigravity is `>= 1.5.32` (restart any long-lived `<= 1.5.24` session so `v0.2.0+`'s `PreToolUse` pass-through `{}` is not denied), then pull the updated checkout and reinstall:
  ```sh
  git -C "$CLONE_DIR" pull
  agy plugin install "$CLONE_DIR/plugins/brot"
  ```
- **Verify:** run the [three verification checks](#verifying-your-setup) below. In `brot doctor`, `antigravity` shows as declared with recent events once a session starts.
- **Uninstall (Mode A):** `agy plugin uninstall brot`.

---

## Mode B: Hooks Only (No Skill)

Use this mode if you want best-effort automatic object registration, session/subagent lineage, reminders, and opt-in `[guard]` raw-delete interception—without adding the `brot` skill to your agent's instructions.

Every hook file in `plugins/brot/` uses the exact command form recognized by `brot doctor`. When `brot` is missing from `PATH`:
- **Claude Code & Codex** hooks exit `0` silently.
- **Antigravity** hooks exit `0` and print `{}` to satisfy its JSON stdout contract.
- **OpenCode** (`brot.js`) catches spawn failures and fails open silently.
- **Muse** executes `["brot", "hook", "muse", "<event>"]` directly without a shell guard; the hook reports a non-blocking failure (`should_block: false`) and does not interrupt the tool call.

Wire only the hook definitions for your harness:

- **Claude Code:** merge the `hooks` object from [`plugins/brot/hooks/hooks.json`](../plugins/brot/hooks/hooks.json) into `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`).
  - *Upgrade / Uninstall:* re-merge updated hook JSON if a release notes a hook change; remove the `brot` entries from `settings.json` to uninstall.
- **Codex:** merge the `hooks` object from [`plugins/brot/hooks/codex-hooks.json`](../plugins/brot/hooks/codex-hooks.json) into `~/.codex/hooks.json` (or `$CODEX_HOME/hooks.json`), then open `/hooks` in Codex to trust each hook.
  - *Upgrade / Uninstall:* re-merge updated hook JSON and re-trust in `/hooks` if hooks change; remove the `brot` entries from `hooks.json` to uninstall.
- **OpenCode:** clone (or skip `git clone` and set `CLONE_DIR` to your existing clone's absolute path) and symlink only the plugin module (skip `skills/brot`):
  ```sh
  CLONE_DIR="$PWD/bitrot-sanitation-skill"
  git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
  mkdir -p ~/.config/opencode/plugins
  ln -s "$CLONE_DIR/plugins/brot/opencode/brot.js" ~/.config/opencode/plugins/brot.js
  ```
  - *Upgrade / Uninstall:* `git -C "$CLONE_DIR" pull` to upgrade; remove `~/.config/opencode/plugins/brot.js` to uninstall.
- **Antigravity:** requires Antigravity `>= 1.5.32` for `v0.2.0+`'s `PreToolUse` hook (older `<= 1.5.24` processes treat `{}` as deny; restart into `1.5.32+`). Merge the `"brot"` hook group from [`plugins/brot/hooks.json`](../plugins/brot/hooks.json) into `~/.gemini/config/hooks.json` (global) or `<repo>/.agents/hooks.json` (workspace).
  - *Upgrade / Uninstall:* re-merge updated hook JSON if hooks change; remove the `"brot"` group from `hooks.json` to uninstall.
- **Muse:** Muse loads verified hooks from native plugin manifests. Create a local plugin directory containing `.muse-plugin/plugin.json` with `capabilities.hooks` copied from [`plugins/brot/.muse-plugin/plugin.json`](../plugins/brot/.muse-plugin/plugin.json) (omitting `capabilities.skills`), then install and approve it:
  ```sh
  muse plugins install ./path/to/brot-hooks-only
  muse plugins approve brot
  ```
  - *Upgrade / Uninstall:* update your local `brot-hooks-only/.muse-plugin/plugin.json`, run `muse plugins remove brot && muse plugins install ./path/to/brot-hooks-only && muse plugins approve brot` (do **not** run the Mode A marketplace install command unless you want to switch to Hooks + Skill); run `muse plugins remove brot` to uninstall.

For complete inline JSON blocks ready to copy-paste, see [`bitrot-sanitation`'s `docs/setup.md`](https://github.com/smorinlabs/bitrot-sanitation/blob/main/docs/setup.md#mode-b-hooks-only-no-skill).

> **Tip:** Hook-registered objects start as `needs_validation` because hooks carry lower trust than explicit calls. In hooks-only mode, run `brot object validate <id>` before cleaning them—or `brot object validate <id> --keep` to pin an object you want to retain.

---

## Mode C: Skill Only (No Hooks)

Use this mode if hooks are restricted in your environment, you want zero hook approval steps, or you use an Agent Skills client without a `brot` hook adapter.

Clone this repo (or skip `git clone` and point `CLONE_DIR` to your existing clone's absolute path) and **symlink** [`plugins/brot/skills/brot`](../plugins/brot/skills/brot) into your agent's skills directory. Symlinking (rather than copying) keeps [`plugins/brot/compat.toml`](../plugins/brot/compat.toml) resolvable at `../../compat.toml` when the skill checks `brot`'s version range, and ensures `git pull` updates the skill in place:

```sh
CLONE_DIR="$PWD/bitrot-sanitation-skill"
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
```

Then run only the snippet(s) for the harness(es) you use:

```sh
# Shared Agent Skills dir (Antigravity, Codex, Muse, and tools reading ~/.agents/skills)
mkdir -p ~/.agents/skills
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.agents/skills/brot
```

```sh
# Claude Code
mkdir -p ~/.claude/skills
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.claude/skills/brot
```

```sh
# OpenCode
mkdir -p ~/.config/opencode/skills
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.config/opencode/skills/brot
```

*(Muse also supports `muse skills install` / `muse skills list` in addition to shared `~/.agents/skills` discovery.)*

> **If you copy instead of symlink:** copying only `plugins/brot/skills/brot` removes `../../compat.toml`, so the stub's once-per-session `compat.toml` version-range check will not find `compat.toml`, and `git pull` will not update your copy. Keep `compat.toml` two levels above the copied `skills/brot/` directory (or verify `brot --version -o json` manually against `>=0.11.0, <0.12.0`) and re-copy after pulling updates. (Or use `brot skill install --skill-only` to let the CLI manage thin stubs directly.)

**What changes without hooks:**
- The agent registers objects explicitly with `brot object register` instead of relying on automatic post-tool capture.
- Session-start / `post-compact` context injection and the `[guard]` pre-tool raw-delete guard do not run.
- `brot doctor` reports no hooks declared for the harness (expected in skill-only mode).
- **Session attribution on unsupported harnesses:** `brot` automatically reads session IDs from the five recognized harnesses (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `MUSE_SESSION_ID`, `OPENCODE_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`). If you use another Agent Skills client without one of those variables, set a stable `BROT_SESSION=other:<session-id>` (or pass `--session other:<session-id>`) so non-interactive registrations do not record as `unattributed`.
- Run `brot doctor --discover` periodically to spot unregistered worktrees or branches near tracked repos.

- **Upgrade (Mode C):** `git -C "$CLONE_DIR" pull` (for symlinked installs; re-copy for copied installs).
- **Uninstall (Mode C):** remove the `brot` symlink (or copied directory) from your skills folder.

---

## Verifying Your Setup

Verification requires **three separate checks**: `brot doctor` checks database health and hook events, a disposable registration probe confirms the **current** agent shell's session attribution, and a quick discovery check confirms the `brot` skill itself loaded.

### 1. Check database and hooks (`brot doctor`)

If you installed hooks (Modes A or B), start a new session in your harness first. Then run `brot doctor` from a terminal:

```sh
brot doctor
```

- **Database:** confirms `brot.db` exists on a local filesystem and is at the current schema version. If missing or behind, inspect the output and run `brot doctor --fix`, then restart the agent session.
- **Hooks (Modes A and B):** confirms your harness is `declared`, shows its consent/approval state, and lists recent events (last 24 hours). Check `$XDG_STATE_HOME/brot/hook.log` for any error codes.
- **Attribution caveat:** `brot doctor`'s `attribution` section summarizes explicit registrations **machine-wide over the last 7 days**. An earlier successful registration can display `working` even if your *current* agent shell lost its session ID—and when no session resolves, `brot object list` returns objects across the whole machine rather than just the current session. Always run Check 2 below to confirm the live shell.

### 2. Check current agent shell attribution (Modes A, B, and C)

Ask your agent to run this disposable probe in **one shell command** (without overriding `--session` or session environment variables, except `BROT_SESSION=other:<id>` if you are using an unrecognized harness):

```sh
probe_name=$(uuidgen 2>/dev/null || cat /proc/sys/kernel/random/uuid 2>/dev/null || printf '%s-%s' "$(date +%s)" "$$") &&
probe_id=$(brot object register -o name --type custom \
  --subtype setup-check "$probe_name") &&
brot object view "$probe_id" &&
brot object mark-cleaned "$probe_id" &&
brot session list
```

Under `registrations:`, find the `agent` row and note its `brot` session ID (for example `ses_7`), then find that same ID in `brot session list`. Its harness and native session ID must match the conversation that ran the command (the `[not verifiable]` note is expected for a `custom` object).

If the registration has no session ID or points to a different session, inspect which environment variable reaches the agent shell (`BROT_SESSION` takes precedence over `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `MUSE_SESSION_ID`, `OPENCODE_SESSION_ID`, and `ANTIGRAVITY_CONVERSATION_ID`). Do not treat `brot object list` as scoped to the current session until this probe matches.

### 3. Check skill discovery (Modes A and C)

`brot doctor` does not check whether your harness loaded the `brot` skill. Confirm discovery explicitly:
- Inspect your harness's loaded plugins/skills (for example `agy plugin list`, `muse skills list`, or your harness's skill/plugin menu).
- Start a session and ask the agent: *"Check `brot` status for this session."* Confirm the agent runs `brot skill view -o table` (verifying full guide content loads, not just a slug), compares `brot --version -o json` against `compat.toml` (`>=0.11.0, <0.12.0`), and uses `brot` commands rather than inspecting the filesystem raw.

### 4. Check merged configuration (optional)

Verify your merged `[clean] policy`, `[delete.mode-by-type]`, and `[guard] mode` settings and check for invalid project-config overrides (`BROT203`):

```sh
brot config view --show-origin
brot config validate
```
