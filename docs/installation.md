# Installation, Upgrades & Verification

This plugin connects coding agents to the [`brot`](https://github.com/smorinlabs/bitrot-sanitation) CLI across **Claude Code**, **Codex**, **Muse**, **OpenCode**, **Antigravity**, **Borg One (`borg1`)**, **Pi**, and **DeepSeek Harness (`dsh`)**.

Choose the integration mode that fits your workflow (mode letters match [`bitrot-sanitation/docs/setup.md`](https://github.com/smorinlabs/bitrot-sanitation/blob/main/docs/setup.md)):

| Mode | Automatic capture & reminders | Pre-tool `[guard]` | `brot` skill discipline | Harness consent step |
|---|---|---|---|---|
| **[Mode A: Hooks and Skill *(Recommended)*](#mode-a-hooks-and-skill-recommended)** | Best-effort capture; session-start + `post-compact` reminders *(Antigravity: `SessionStart`, `PostToolUse`, `Stop`; no `PostCompact` or subagent hooks; Borg One: post-compact via `SessionStart` `source = "compact"`)* | Opt-in (`[guard] mode = "warn" \| "block"`, default `"off"`, fail-open) | Yes | Per harness (Codex `/hooks`, Muse `approve`, Borg One project trust) |
| **[Mode B: Hooks Only (No Skill)](#mode-b-hooks-only-no-skill)** | Same as Mode A | Same as Mode A | No | Per harness (Codex `/hooks`, Muse `approve`, Borg One project trust) |
| **[Mode C: Skill Only (No Hooks)](#mode-c-skill-only-no-hooks)** | No *(agent registers explicitly)* | No | Yes | None |

> **CLI direct setup alternative (`brot 0.11+`):** If you prefer not to install via a marketplace plugin (or use OpenCode/Antigravity without cloning this repository), preview and install directly from the CLI:
> - `brot skill install --dry-run` — preview what would be installed across all detected harnesses (unqualified `brot skill install` targets every detected harness).
> - `brot skill install --harness opencode` — target a single harness (accepts `claude-code`, `codex`, `muse`, `opencode`, `antigravity`, `borg1`, `pi`).
> - `brot skill install --skill-only` — install only the thin `SKILL.md` stubs (Mode C equivalent, no hooks).
>
> `brot skill status` detects installed plugins, Mode C symlinks, and existing hooks, and `brot skill install` skips plugin-managed harnesses and preserves Mode C symlinks and plugin-owned files (`brot-managed-by: "plugin"`). On Muse, `brot skill install` hands hook installation off to the native Muse plugin commands below; on Borg One it leaves `~/.borg1/config.toml` untouched, and on Pi it leaves extensions to `pi install` / `~/.pi/agent/extensions/`.
>
> **Switching modes:** `brot skill uninstall` removes exact CLI-installed stubs (`brot-managed-by: "cli"`), CLI-owned OpenCode files (`// brot-managed: v1`), and recognized canonical JSON hook handlers (regardless of whether those canonical handlers were originally installed by `brot skill install` or manually merged via Mode B), while preserving unrelated settings, modified handlers, marketplace plugins, Mode C symlinks, manual `brot.js` copies, and disabled Antigravity preferences (`"enabled": false`). Always preview with `brot skill uninstall --dry-run` before switching modes, and remove any overlapping manual symlinks or plugin installs separately so hooks do not fire twice.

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

Requires **OpenCode 2.3.0+** (which sets `OPENCODE_SESSION_ID` in agent shells; verified on **OpenCode v2.5.1**). Install the packaged `brot-opencode` server plugin via `opencode plugin add`, and symlink the `brot` skill (OpenCode v2.5.1 discovers skills in both `~/.agents/skills` and `~/.config/opencode/skills`):

```sh
opencode plugin add 'github:smorinlabs/bitrot-sanitation-skill#main::path:plugins/brot/opencode'

CLONE_DIR="$PWD/bitrot-sanitation-skill"
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
mkdir -p ~/.config/opencode/skills
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.config/opencode/skills/brot
```

Alternatively, for local development from a checkout without `opencode plugin add`, symlink the plugin package directory (or `brot.js` directly) into `~/.config/opencode/plugins/`:

```sh
CLONE_DIR="$PWD/bitrot-sanitation-skill"
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
mkdir -p ~/.config/opencode/plugins ~/.config/opencode/skills
ln -s "$CLONE_DIR/plugins/brot/opencode" ~/.config/opencode/plugins/brot
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.config/opencode/skills/brot
```

- **Consent:** none (plugin modules load as code). To temporarily disable the plugin without uninstalling it, add `"-brot"` (or `"-brot-opencode"`) to `"plugins"` in `~/.config/opencode/opencode.json` / `opencode.jsonc`; `brot doctor` detects negative entries and reports `not-trusted`.
- **Upgrade (Mode A):** `opencode plugin update brot-opencode` (or `git -C "$CLONE_DIR" pull` for symlinked installs) and `git -C "$CLONE_DIR" pull` for the skill symlink.
- **Verify:** run the [three verification checks](#verifying-your-setup) below. In `brot doctor`, `opencode` shows as declared (with `brot-opencode` and its `package.json` version once cached/symlinked) and firing with recent events once a session runs.
- **Uninstall (Mode A):** `opencode plugin remove brot-opencode` (or remove the `~/.config/opencode/plugins/brot` symlink) and remove `~/.config/opencode/skills/brot`.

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

### Borg One (`borg1`)

Requires a `brot` build with native `borg1` harness support (post-`0.10.0`; `brot` versions through `0.10.0` do not yet recognize `brot hook borg1`). Borg One discovers Agent Skills from `~/.borg1/skills/` (precedence #1) and `~/.agents/skills/` (precedence #2, enabled by default via `[skills] include_agents_dir = true`), and loads hooks from `~/.borg1/config.toml` (user hooks) and `<repo>/.borg1/config.toml` (project hooks).

Clone the repository (or skip `git clone` and set `CLONE_DIR` to your existing clone's absolute path), symlink the skill, and merge [`plugins/brot/hooks/borg1-hooks.toml`](../plugins/brot/hooks/borg1-hooks.toml) into `~/.borg1/config.toml` (user hooks, always loaded—or into `<repo>/.borg1/config.toml` for a trusted repository):

```sh
CLONE_DIR="$PWD/bitrot-sanitation-skill"
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
mkdir -p ~/.agents/skills ~/.borg1
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.agents/skills/brot
# Or symlink into ~/.borg1/skills/brot (Borg One's highest-precedence user skills dir).

# If ~/.borg1/config.toml does not exist yet, copy the snippet directly:
if [ ! -e ~/.borg1/config.toml ]; then
  cp "$CLONE_DIR/plugins/brot/hooks/borg1-hooks.toml" ~/.borg1/config.toml
fi
```

If `~/.borg1/config.toml` (or `<repo>/.borg1/config.toml`) already exists, **merge** the four `brot-*` hook entries from `plugins/brot/hooks/borg1-hooks.toml` into your existing hook arrays instead of appending blindly (replacing any existing `brot-*` entries in place so hook `name`s remain unique). Because TOML forbids extending an existing inline table (`hooks = { ... }`) or inline event array (`[hooks]` with `SessionStart = [...]`) with `[[hooks.<Event>]]`, merge into those existing arrays or convert them to `[[hooks.<Event>]]` array-of-tables first, then validate the resulting TOML (Python 3.11+):

```sh
python3 -c 'import pathlib, tomllib; tomllib.loads(pathlib.Path("~/.borg1/config.toml").expanduser().read_text())'
```

- **Consent / Trust:** user hooks in `~/.borg1/config.toml` load automatically with no per-hook approval step. Project hooks placed in `<repo>/.borg1/config.toml` load only after trusting the repository (`borg1 trust allow` or `/trust on`, recorded in `~/.borg1/trust.toml`).
- **Upgrade (Mode A):** `git -C "$CLONE_DIR" pull` updates the symlinked skill automatically; re-merge `plugins/brot/hooks/borg1-hooks.toml` only when release notes flag a hook change. Upgrading the `brot` CLI binary alone requires no config edits.
- **Verify:** run the [three verification checks](#verifying-your-setup) below—confirm `borg1 skills list` (or `/skills` in the TUI) lists `brot` (you can also run `borg1 skills validate "$CLONE_DIR/plugins/brot/skills/brot"`), `brot doctor` reports `borg1` as declared with recent events once a session starts, and the shell attribution probe attributes to your session via `BORG1_SESSION_ID` (exported in both `Bash` and `Monitor`).
- **Uninstall (Mode A):** remove the four `brot-*` hook entries from `~/.borg1/config.toml` (and from any `<repo>/.borg1/config.toml` where you added project hooks) and remove the `~/.agents/skills/brot` (or `~/.borg1/skills/brot`) symlink.

### Pi

Requires a `brot` build with native `pi` (`Harness::Pi`) harness support (post-`0.10.0`; until a `brot` release includes it, install from the `feat/pi-harness-support` branch, e.g. `cargo install --git https://github.com/smorinlabs/bitrot-sanitation.git --branch feat/pi-harness-support --locked`). Builds without `Harness::Pi` ignore `brot hook pi` and `PI_SESSION_ID`, leaving auto-capture, session attribution, and the `[guard]` pre-tool check silently inactive.

Pi loads global extensions from `~/.pi/agent/extensions/` and skills from `~/.pi/agent/skills/` (or `~/.agents/skills/`), and also supports installing local Pi packages via `pi install`. Clone the repository (or set `CLONE_DIR` to your existing clone's absolute path) and either symlink both:

```sh
CLONE_DIR="$PWD/bitrot-sanitation-skill"
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
mkdir -p ~/.pi/agent/extensions ~/.pi/agent/skills
ln -s "$CLONE_DIR/plugins/brot/pi/brot.ts" ~/.pi/agent/extensions/brot.ts
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.pi/agent/skills/brot
```

or install the Pi package directly:

```sh
pi install "$CLONE_DIR/plugins/brot"
```

- **Consent:** none for global extensions (`~/.pi/agent/extensions/` or global `settings.json` `packages`). Project-local installations under `<repo>/.pi/` require trusting the project folder in Pi.
- **Upgrade (Mode A):** `git -C "$CLONE_DIR" pull` (both symlinks and local `pi install` paths pick up updated `pi/brot.ts` and `skills/brot` automatically).
- **Verify:** start a Pi session, then run the [three verification checks](#verifying-your-setup) below. Confirm `brot doctor` reports `pi` as `declared, not-applicable` (globally) with recent events (`firing: true`)—if `pi` shows zero events, verify your `brot` binary includes `Harness::Pi`—and confirm Check 2 attributes via `PI_SESSION_ID`.
- **Uninstall (Mode A):** remove both symlinks (`~/.pi/agent/extensions/brot.ts` and `~/.pi/agent/skills/brot`), or run `pi remove "$CLONE_DIR/plugins/brot"`.

### DeepSeek Harness (`dsh`)

Requires a `brot` build with native `deepseek-harness` (`Harness::DeepSeekHarness`) support (post-`0.10.0`; `brot <= 0.10.0` does not yet recognize `brot hook deepseek-harness` or `DSH_SESSION_ID`). DeepSeek Harness loads Cordis plugins in-process from `~/.dsh/cordis.patch.yml` (global across all profiles) or per-profile `dsh.bundle` packages, and discovers skills under `~/.dsh/skills` and `~/.agents/skills`. Clone the repository (or point `CLONE_DIR` to an existing clone's absolute path) and symlink the skill:

```sh
CLONE_DIR="$PWD/bitrot-sanitation-skill"
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
mkdir -p ~/.dsh/skills
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.dsh/skills/brot
```

Then mount the Cordis plugin using **one** of these two methods:

- **Global (recommended, applies to every profile):** append this block to `~/.dsh/cordis.patch.yml` (or `$DSH_HOME/cordis.patch.yml`, creating it if absent):
  ```yaml
  - insert:
      - id: brot
        name: /absolute/path/to/bitrot-sanitation-skill/plugins/brot/deepseek-harness/brot.mjs
  ```
- **Per-profile (`dsh.bundle`):**
  ```sh
  dsh plugin --profile <name> add "$CLONE_DIR/plugins/brot/deepseek-harness"
  ```

- **Consent:** none (Cordis plugins load as code; `disabled: true` on `id: brot` in `cordis.patch.yml` disables it).
- **Upgrade (Mode A):** `git -C "$CLONE_DIR" pull` (if installed via `dsh plugin add`, re-run `dsh plugin --profile <name> add` or `update`).
- **Verify:** run the [three verification checks](#verifying-your-setup) below. In `brot doctor`, `deepseek-harness` shows as `declared` with `plugin_version` from `plugins/brot/deepseek-harness/package.json` and recent events once a session starts.
- **Uninstall (Mode A):** remove the `id: brot` entry from `~/.dsh/cordis.patch.yml` (or `dsh plugin --profile <name> remove brot-deepseek-harness`) and remove `~/.dsh/skills/brot`.

---

## Mode B: Hooks Only (No Skill)

Use this mode if you want best-effort automatic object registration, session/subagent lineage, reminders, and opt-in `[guard]` raw-delete interception—without adding the `brot` skill to your agent's instructions.

Every hook file in `plugins/brot/` uses the exact command form recognized by `brot doctor`. When `brot` is missing from `PATH`:
- **Claude Code, Codex & Borg One** hooks exit `0` silently.
- **Antigravity** hooks exit `0` and print `{}` to satisfy its JSON stdout contract.
- **OpenCode, Pi & DeepSeek Harness** (`brot.js` / `brot.ts` / `brot.mjs`) catch spawn failures and fail open silently.
- **Muse** executes `["brot", "hook", "muse", "<event>"]` directly without a shell guard; the hook reports a non-blocking failure (`should_block: false`) and does not interrupt the tool call.

Wire only the hook definitions for your harness:

- **Claude Code:** merge the `hooks` object from [`plugins/brot/hooks/hooks.json`](../plugins/brot/hooks/hooks.json) into `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`).
  - *Upgrade / Uninstall:* re-merge updated hook JSON if a release notes a hook change; remove the `brot` entries from `settings.json` to uninstall.
- **Codex:** merge the `hooks` object from [`plugins/brot/hooks/codex-hooks.json`](../plugins/brot/hooks/codex-hooks.json) into `~/.codex/hooks.json` (or `$CODEX_HOME/hooks.json`), then open `/hooks` in Codex to trust each hook.
  - *Upgrade / Uninstall:* re-merge updated hook JSON and re-trust in `/hooks` if hooks change; remove the `brot` entries from `hooks.json` to uninstall.
- **OpenCode:** install only the plugin package (skip `skills/brot`):
  ```sh
  opencode plugin add 'github:smorinlabs/bitrot-sanitation-skill#main::path:plugins/brot/opencode'
  ```
  Or, from a local checkout, symlink only the plugin package directory:
  ```sh
  CLONE_DIR="$PWD/bitrot-sanitation-skill"
  git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
  mkdir -p ~/.config/opencode/plugins
  ln -s "$CLONE_DIR/plugins/brot/opencode" ~/.config/opencode/plugins/brot
  ```
  - *Upgrade / Uninstall:* `opencode plugin update brot-opencode` / `opencode plugin remove brot-opencode` (or `git -C "$CLONE_DIR" pull` / remove `~/.config/opencode/plugins/brot` for symlinked installs).
- **Pi:** requires a `brot` build with native `pi` (`Harness::Pi`) support, which landed in `0.11.0` (`brot <= 0.10.0` silently ignores `brot hook pi`); this plugin release also requires `compat.toml`'s `>=0.12.0, <0.13.0`. Clone (or skip `git clone` and set `CLONE_DIR` to your existing clone's absolute path) and symlink only the extension module (skip `skills/brot`):
  ```sh
  CLONE_DIR="$PWD/bitrot-sanitation-skill"
  git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
  mkdir -p ~/.pi/agent/extensions
  ln -s "$CLONE_DIR/plugins/brot/pi/brot.ts" ~/.pi/agent/extensions/brot.ts
  ```
  - *Verify:* start a Pi session and confirm `brot doctor` reports `pi` as `declared` with recent events (`firing: true`).
  - *Upgrade / Uninstall:* `git -C "$CLONE_DIR" pull` to upgrade; remove `~/.pi/agent/extensions/brot.ts` to uninstall.
- **Antigravity:** requires Antigravity `>= 1.5.32` for `v0.2.0+`'s `PreToolUse` hook (older `<= 1.5.24` processes treat `{}` as deny; restart into `1.5.32+`). Merge the `"brot"` hook group from [`plugins/brot/hooks.json`](../plugins/brot/hooks.json) into `~/.gemini/config/hooks.json` (global) or `<repo>/.agents/hooks.json` (workspace).
  - *Upgrade / Uninstall:* re-merge updated hook JSON if hooks change; remove the `"brot"` group from `hooks.json` to uninstall.
- **Borg One (`borg1`):** merge the `[[hooks.*]]` tables from [`plugins/brot/hooks/borg1-hooks.toml`](../plugins/brot/hooks/borg1-hooks.toml) into `~/.borg1/config.toml` (user hooks, always loaded) or `<repo>/.borg1/config.toml` (project hooks, loaded when the repo is trusted via `borg1 trust allow` or `/trust on`). Requires a `brot` build with native `borg1` support (post-`0.10.0`).
  - *Upgrade / Uninstall:* re-merge `plugins/brot/hooks/borg1-hooks.toml` if a release notes a hook change (merging into existing inline hook arrays rather than blindly appending `[[hooks.*]]`); remove the `brot-*` hook entries from `~/.borg1/config.toml` (and any `<repo>/.borg1/config.toml` where project hooks were added) to uninstall.
- **DeepSeek Harness (`dsh`):** requires a `brot` build with native `deepseek-harness` support (post-`0.10.0`). Clone (or skip `git clone` and set `CLONE_DIR` to your existing clone's absolute path), then add only the `id: brot` entry pointing at `"$CLONE_DIR/plugins/brot/deepseek-harness/brot.mjs"` in `${DSH_HOME:-~/.dsh}/cordis.patch.yml` — or install per-profile as a `dsh.bundle` — skipping the `${DSH_HOME:-~/.dsh}/skills/brot` symlink:
  ```sh
  CLONE_DIR="$PWD/bitrot-sanitation-skill"
  git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
  # Per-profile bundle install (hooks only):
  dsh plugin --profile <name> add "$CLONE_DIR/plugins/brot/deepseek-harness"
  ```
  - *Upgrade / Uninstall:* `git -C "$CLONE_DIR" pull` to upgrade; remove the `id: brot` entry (or `dsh plugin --profile <name> remove brot-deepseek-harness`) to uninstall.
- **Muse:** Muse loads verified hooks from native plugin manifests. Create a local plugin directory containing `.muse-plugin/plugin.json` with `capabilities.hooks` copied from [`plugins/brot/.muse-plugin/plugin.json`](../plugins/brot/.muse-plugin/plugin.json) (omitting `capabilities.skills`), then install and approve it:
  ```sh
  muse plugins install ./path/to/brot-hooks-only
  muse plugins approve brot
  ```
  - *Upgrade / Uninstall:* update your local `brot-hooks-only/.muse-plugin/plugin.json`, run `muse plugins remove brot && muse plugins install ./path/to/brot-hooks-only && muse plugins approve brot` (do **not** run the Mode A marketplace install command unless you want to switch to Hooks + Skill); run `muse plugins remove brot` to uninstall.

For complete inline JSON/TOML blocks ready to copy-paste, see [`plugins/brot/hooks/borg1-hooks.toml`](../plugins/brot/hooks/borg1-hooks.toml) (for Borg One) and [`bitrot-sanitation`'s `docs/setup.md`](https://github.com/smorinlabs/bitrot-sanitation/blob/main/docs/setup.md#mode-b-hooks-only-no-skill).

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
# Shared Agent Skills dir (Antigravity, Borg One, Codex, DeepSeek Harness, Muse, OpenCode v2.5.1+, Pi, and tools reading ~/.agents/skills)
mkdir -p ~/.agents/skills
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.agents/skills/brot
```

```sh
# Borg One (optional user-native skills dir, takes precedence over ~/.agents/skills)
mkdir -p ~/.borg1/skills
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.borg1/skills/brot
```

```sh
# DeepSeek Harness (dsh-specific skills directory)
mkdir -p ~/.dsh/skills
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.dsh/skills/brot
```

```sh
# Claude Code
mkdir -p ~/.claude/skills
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.claude/skills/brot
```

```sh
# OpenCode (alternative OpenCode-specific skills directory)
mkdir -p ~/.config/opencode/skills
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.config/opencode/skills/brot
```

*(Muse also supports `muse skills install` / `muse skills list` in addition to shared `~/.agents/skills` discovery.)*

> **If you copy instead of symlink:** copying only `plugins/brot/skills/brot` removes `../../compat.toml`, so the stub's once-per-session `compat.toml` version-range check will not find `compat.toml`, and `git pull` will not update your copy. Keep `compat.toml` two levels above the copied `skills/brot/` directory (or verify `brot --version -o json` manually against `>=0.12.0, <0.13.0`) and re-copy after pulling updates. (Or use `brot skill install --skill-only` to let the CLI manage thin stubs directly.)

**What changes without hooks:**
- The agent registers objects explicitly with `brot object register` instead of relying on automatic post-tool capture.
- Session-start / `post-compact` context injection and the `[guard]` pre-tool raw-delete guard do not run.
- `brot doctor` reports no hooks declared for the harness (expected in skill-only mode).
- **Session attribution on unsupported harnesses (and `brot <= 0.10.0` on Borg One / Pi / DeepSeek Harness):** `brot` `0.11+` automatically reads session IDs from all eight recognized harnesses (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `MUSE_SESSION_ID`, `OPENCODE_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`, `BORG1_SESSION_ID`, `PI_SESSION_ID`, and `DSH_SESSION_ID`). Users of other Agent Skills clients without a recognized variable (or Borg One / Pi / DeepSeek Harness users running `brot <= 0.10.0`) should export a stable `BROT_SESSION=other:<session-id>` in a persistent shell (for example `export BROT_SESSION="other:$BORG1_SESSION_ID"`, `export BROT_SESSION="other:$PI_SESSION_ID"`, or `export BROT_SESSION="other:$DSH_SESSION_ID"`) or pass `--session other:<session-id>` on each `brot` command so non-interactive registrations do not record as `unattributed`.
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

If the registration has no session ID or points to a different session, inspect which environment variable reaches the agent shell (`BROT_SESSION` takes precedence over `CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `MUSE_SESSION_ID`, `OPENCODE_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`, `BORG1_SESSION_ID`, `PI_SESSION_ID`, and `DSH_SESSION_ID`). Do not treat `brot object list` as scoped to the current session until this probe matches.

### 3. Check skill discovery (Modes A and C)

`brot doctor` does not check whether your harness loaded the `brot` skill. Confirm discovery explicitly:
- Inspect your harness's loaded plugins/skills (for example `agy plugin list`, `borg1 skills list`, `muse skills list`, or your harness's skill/plugin menu).
- **Plugin-managed or Mode C symlinked installs (`brot-managed-by: "plugin"`):** start a session and ask the agent: *"Check `brot` status for this session."* Confirm the agent runs `brot skill view -o table` (verifying full guide content loads, not just a slug), compares `brot --version -o json` against `../../compat.toml` (`>=0.12.0, <0.13.0`), and uses `brot` commands rather than inspecting the filesystem raw.
- **CLI-managed installs (`brot skill install` / `--skill-only`, `brot-managed-by: "cli"`):** start a session and ask *"Check `brot` status for this session."* Confirm the agent runs `brot skill view -o table` (loading full guide content directly from the installed `brot` binary — CLI-managed stubs intentionally omit the `../../compat.toml` check) and uses `brot` commands rather than inspecting the filesystem raw.

### 4. Check merged configuration (optional)

Verify your merged `[clean] policy`, `[delete.mode-by-type]`, and `[guard] mode` settings and check for invalid project-config overrides (`BROT203`):

```sh
brot config view --show-origin
brot config validate
```
