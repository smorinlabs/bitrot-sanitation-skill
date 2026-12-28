# bitrot-sanitation-skill

**Teach your coding agent to track what it creates and clean up safely with [`brot`](https://github.com/smorinlabs/bitrot-sanitation).**

8 harnesses (**Claude Code** · **Codex** · **Muse** · **OpenCode** · **Antigravity** · **Borg One** · **Pi** · **DeepSeek Harness**) · Thin hooks + disciplined Agent Skill · Install as **Hooks + Skill**, **Hooks only**, or **Skill only**

[Why](#why-this-layer) · [Hooks vs. Skill](#hooks-vs-skill) · [Agent Session](#see-it-in-an-agent-session) · [The Skill](#what-the-skill-teaches-your-agent) · [Harnesses](#supported-harnesses) · [Install Modes](#choose-how-to-install) · [Install](#installation) · [Verify](#3-verify) · [Docs](#documentation)

---

## Why This Layer?

[`brot`](https://github.com/smorinlabs/bitrot-sanitation) provides the per-machine SQLite cleanup registry, blockers, and safe-delete CLI—but a CLI on your `PATH` doesn't stop a coding agent from forgetting a worktree after `/compact`, skipping scratch files and cloud resources, or running raw `rm -rf`, `git worktree remove`, `git push --delete`, and `git branch -D`.

This repository is the **agent-facing layer** for `brot`. It connects Claude Code, Codex, Muse, OpenCode, Antigravity, Borg One, Pi, and DeepSeek Harness (`dsh`) to `brot` through two complementary pieces with distinct jobs:

- **Hooks** (`brot hook <harness> <event>`, plus the OpenCode V2 event-mapping module, Pi TypeScript extension, and DeepSeek Harness Cordis plugin) are the **deterministic, zero-token safety net**. They run automatically in the background to capture supported creations, maintain session/subagent lineage and post-compaction reminders, and run the optional linter-configurable pre-tool raw-delete guard.
- **The `brot` Agent Skill** ([`plugins/brot/skills/brot/SKILL.md`](plugins/brot/skills/brot/SKILL.md)) is the **judgment and workflow layer**. It teaches the agent how to fill every blind spot hooks cannot see, validate hook registrations, manage blockers, follow your cleanup policy and safety boundaries, restore soft-deleted items, adopt orphans safely, and write end-of-session reports.

---

## Hooks vs. Skill

**Hooks automate deterministic plumbing. The skill governs judgment and cleanup.** Install both together, or either one on its own.

- **Purpose of the hooks:** Catch the high-frequency, mechanically recognizable events without spending prompt tokens or relying on the model to remember—auto-capturing worktrees/branches/PRs/out-of-repo files (`C101`–`C401`), optionally intercepting raw deletes before execution (`G101`–`G306`, individually configurable or globally disabled via `[guard] enabled = false`), and keeping session/compaction context alive. Hooks never delete anything, always fail open, and intentionally skip dynamic command substitutions (`$(...)`), unknown env vars, custom scripts, cloud lifecycles, and harness-unobservable events.
- **Purpose of the skill:** Handle everything that requires context, intent, or human judgment—explicitly registering what hooks miss or cannot observe, validating `needs_validation` records, attaching checked/agent blockers, honoring `[clean] policy` and `--dry-run` refusals, never bypassing hard stops or deny lists, reporting exact `brot object restore` commands, and falling back cleanly to explicit CLI tracking when hooks are turned off.

| Responsibility | Hooks | `brot` Skill |
|---|---|---|
| **Worktrees, branches, PRs, new files** | Best-effort automatic capture from supported shell/file/native tool calls (`C101`–`C401`, normalized by `P101`–`P107`; excludes harness/scratch paths; Antigravity omits PR stdout; Muse omits file create-vs-update) | Validates hook registrations (`needs_validation`) before cleanup; explicitly registers everything hooks miss |
| **Scratch dirs, cloud resources, dynamic scripts, unhooked edits** | Not observable (or passive `C401` cloud hint only) | Registers explicitly with notes, blockers, and print-only cloud delete commands |
| **Preventing raw deletes** | Opt-in `[guard]` pre-tool check (`off` by default; `warn`/`block` per rule across `G101`–`G306`; turn off all guards with `[guard] enabled = false`; fail-open) | Enforces the iron law (*never raw-delete tracked objects; register unregistered items first*) even when `[guard]` is off |
| **Cleanup consent & risk handling** | None (hooks never delete anything) | Inspects effective `[clean] policy` and `brot object clean <id> --dry-run` before cleanup; honors confirmation rules, hard stops, `ignored, deleted` warnings, and `--force-agent` limits |
| **Reminders & session lineage** | Records session/subagent links; injects cleared/open agent blockers on `session-start` and bounded objects + blockers on `post-compact` *(except Antigravity; Borg One re-injects via `SessionStart` with `source: "compact"`)* | Manages checked & agent blockers, adopts dead-session orphans explicitly, hands off `brot session link`, and writes the end-of-session report |
| **Missing `brot` / inactive hooks** | Fail open without blocking tool calls *(Claude Code/Codex/Borg One exit `0`; Antigravity prints `{}`; OpenCode, Pi, and DeepSeek Harness catch spawn errors; Muse fails non-blockingly)* | If `brot` is missing: gives install instructions and **stops registering**. If `brot` works but hooks aren't firing: diagnoses via `brot doctor`, reports once per session, and continues registering manually |

---

## See It in an Agent Session

### What happens automatically (with hooks)

Every deterministic hook rule lives in `brot`'s central rule registry (`38` built-in rules plus user-defined `[[recognize.custom-rules]]` `UC001`–`UC999` and `[[guard.custom-rules]]` `UG001`–`UG999` in your user/system `brot_config.toml`) with both a Ruff-style fixed code (`C101`–`C401` capture, `G101`–`G306` guard, `P101`–`P107` parse) and a descriptive name. On **`brot 0.10+`** (when `brot --version -o json` reports `"rule-registry"` / `"custom-rules"`), run `brot rule list`, `brot rule list --source custom`, `brot rule view G104`, or `brot rule explain "<cmd>"` anytime to inspect exact matching criteria and effective states *(on `brot 0.9.x`, inspect settings via `brot config view --show-origin`)*.

- **Best-effort auto-capture (`C101`–`C401`, `[recognize.rules]`):** Default-on capture records `git worktree add` (`C101`/`C102`), Claude Code `EnterWorktree` (`C108`), `git branch` / `git checkout -b` / `git switch -c` (`C103`–`C105`), `gh pr create` (`C201`), REST `gh api .../pulls` (`C202`), Codex GitHub MCP PRs (`C203`), and new files outside a git repo (`C301`, Claude Code `Write`, Borg One `Write` when `file_created` is `true`, Codex `apply_patch`, OpenCode pre-stat, Antigravity `write_file`/`write_to_file`, and DeepSeek Harness `write` create & `str_replace_editor` create, subject to exclusions) as `needs_validation`. Opt-in rules also cover `git push` remote branches (`C106`), out-of-repo `git`/`gh repo` clones (`C107`), and shell file redirects/`mktemp` (`C302`), while `[recognize.parse]` (`P101`–`P107`) normalizes absolute binary paths, `sh -c`/`bash -lc` wrappers, multiline `gh` `hint:` blocks/upgrade banners/filter pipes, `set -e` & sequential `cd` chains, static `NAME=val` assignments, and transparent wrappers (`env`/`command`/`sudo`/subshells). Disable all auto-capture with `[recognize] enabled = false`.
- **Reminders across sessions & compaction:** `session-start` reminds the agent of newly cleared blockers and still-open agent blockers (when any exist), and on Claude Code `SessionStart(compact)`, Borg One `SessionStart(compact)`, and `post-compact` (Codex, Muse, OpenCode, Pi, DeepSeek Harness) re-injects a bounded summary of tracked objects, newly cleared blockers, and all open blockers from stored rows.
- **Opt-in raw-delete guard (`G101`–`G306`, `[guard.rules]`):** When `[guard] mode` is `warn` or `block` (default `off`) with a valid config and initialized database, `pre-tool` warns or blocks recognized raw deletes (`rm`/`rmdir`/`unlink` `G301`, `trash`/`mv … ~/.Trash` `G302`, `find … -delete`/`-exec rm` `G303`, inline Python/Node deletes `G305`, Codex `apply_patch` deletes `G306`, `git worktree remove` `G101`, `git worktree prune` `G102`, Claude `ExitWorktree` `G106`, `git branch -d/-D` `G103`, `git update-ref -d` `G105`, `git push --delete` `G104`, `gh pr close` `G201`, opt-in `gh pr merge --delete-branch` `G202`, `gh api` ref-delete & PR-close `G203`/`G204`, Codex MCP PR close `G205`, and `[deny]` paths `G304`). Configure any rule individually by code or name (`block` / `warn` / `ignore`), or turn off **all** guards in one line with `[guard] enabled = false`. *(On OpenCode and Pi, `deny` blocks immediately while `warn` queues a warning for the next context callback; on DeepSeek Harness, `deny` returns `{ kind: "deny" }` from `tools/pre-execute` and `warn` attaches an additional context message on `tools/post-execute`.)*

### What you ask your agent (with the `brot` skill)

| When you say… | What the `brot` skill makes the agent do |
|---|---|
| *"Track `./tmp/bench-out` until PR #42 merges or closes."* | Registers the directory via `brot object register` and attaches a machine-checked `--condition pr-merged-or-closed` blocker. |
| *"Don't delete `./tmp/bench-out` until PR #42 is actually merged (not just closed)."* | Uses an agent-checked blocker (`--text "keep until PR #42 is verified merged"`) because `pr-merged-or-closed` also clears on closed/unmerged PRs. |
| *"What's still open from this session?"* | Lists tracked objects, statuses, and blockers from `brot` (after session attribution is confirmed). |
| *"Clean up this worktree."* | Checks effective `[clean] policy` and runs `brot object clean <id> --dry-run -o json` first (live worktrees default to `--mode archive`; stale worktrees fall back to `backup-ref`); surfaces any refusals and every `ignored, deleted` file (Git-ignored files such as `.env` are **not** archived and are deleted permanently); confirms if policy requires; cleans and reports the exact undo/restore command (`brot object restore <id>`). |
| *"Restore the archived worktree."* | Runs `brot object restore <id>` to restore HEAD, staged/unstaged patches, and non-ignored untracked files *(supported for `archive` worktrees, `quarantine` files/dirs, and `backup-ref` branches/stale worktrees)*. |
| *"Pick up the leftover worktree from yesterday's crashed session."* | Lists orphaned objects in the directory, asks before running `brot object adopt` / `brot session adopt`, and never cleans an unadopted orphan. |
| *"Tie this off"* / *"Done for today."* | Produces the structured end-of-session report below. |

### Example end-of-session report

```text
Outstanding objects from this session:
- obj_1 (worktree) /work/app-fix — status: blocked
  Open blockers: blk_1 (pr-merged-or-closed: https://github.com/org/app/pull/42)
  Once unblocked: brot object clean obj_1
- obj_2 (file) /tmp/bench-out.json — status: blocked
  Open blockers: blk_2 (agent: "keep until benchmark numbers are reviewed")
  Once unblocked: brot object clean obj_2

Orphaned objects in this directory: 1 (obj_3, worktree /work/old-spike — ask to adopt before cleaning).
Quarantined / archived items waiting for purge: 2 (`brot quarantine list`; `[delete] auto-purge` defaults to `background` on `brot 0.11+`, and the skill never runs `brot quarantine purge` unasked).
```

---

## What the Skill Teaches Your Agent

The [`brot` skill](plugins/brot/skills/brot/SKILL.md) turns `brot` into a repeatable operating discipline:

- **Iron law against raw deletes + Red Flags table:** Agents never run raw `rm`, `git worktree remove`, `git branch -D`, or `gh pr close` on tracked objects, and register unregistered objects first so every delete runs `brot`'s checks. A Red Flags table counters common LLM shortcuts (*"it's just a scratch file"*, *"the user said clean up"*, *"the dry run looks fine"*).
- **Fills harness blind spots:** Registers artifacts hooks cannot capture—cloud resources (with print-only delete commands), scratch directories, custom objects, Muse and Pi file writes, and PRs created in Antigravity.
- **Obeys `[clean] policy` and safety boundaries:** Checks `brot config view --show-origin -o json` and `brot object clean <id> --dry-run -o json` before cleanup; waits for explicit approval when your policy requires it; never passes `--on-behalf-of user --yes` without explicit approval in the session; never bypasses `hard-stop` or deny-list (`BROT505`) refusals; never runs `--force-agent` unless you ask (passing your words as `--reason`); and never runs `brot quarantine purge` unasked.
- **Honest undo reporting:** Reports each cleaned object's actual mode, accepted soft risks, `preserved_branch` (for PRs), and exact undo/restore command returned by `brot`—never describing irreversible cloud deletes or ignored files as restorable.
- **Progressive disclosure & thin wrapper (`brot 0.11+`):** [`SKILL.md`](plugins/brot/skills/brot/SKILL.md) is a ≤25-line thin facade generated one-way from `brot skill generate` carrying harness trigger boundaries (`session-loose-ends` carved out), `brot-managed-by: "plugin"` ownership metadata, the iron law against raw deletes, the `brot skill view -o table` + `brot skill compat -o json` (`guide-v1`, `hook-v1`) bootstrap, and a safe fallback that withholds destructive cleanup if guidance cannot load. Detailed workflow topics (`registration`, `blockers`, `cleanup`, `degraded-modes`, `end-report`, `rules`, `cloud`) ship inside the `brot` binary and load on demand via `brot skill view <topic>`, so pure CLI upgrades keep agent guidance up to date without plugin re-trust churn.

For CLI flags, `brot skill install` / `status` / `uninstall`, full `brot_config.toml` configuration (`[clean] policy`, `[delete.mode-by-type]`, `[guard]` / `[guard.rules]` / `[[guard.custom-rules]]`, `[recognize]` / `[recognize.rules]` / `[[recognize.custom-rules]]` / `[recognize.parse]`), and `brot rule list|view|explain`, see [`smorinlabs/bitrot-sanitation`](https://github.com/smorinlabs/bitrot-sanitation#configuration).

---

## Supported Harnesses

| Harness | What ships | Hook coverage & key limits | Consent step |
|---|---|---|---|
| **Claude Code** | `plugins/brot/hooks/hooks.json` + skill | 8 events (`SessionStart` incl. `compact` FYI, `SessionEnd`, `PreToolUse` `Bash\|ExitWorktree`, `PostToolUse` `Bash\|Write\|EnterWorktree`, `PostToolUseFailure`, `SubagentStart`, `SubagentStop`, `PostCompact`) | Enable the plugin |
| **Codex** | `plugins/brot/hooks/codex-hooks.json` + skill | 7 events (no `PostToolUseFailure`); covers `Bash`, `apply_patch` create/delete (`C301`/`G306`), and GitHub MCP PR create/close (`C203`/`G205`) | Trust each hook in `/hooks` |
| **Muse** | `plugins/brot/.muse-plugin/plugin.json` (native hooks + skill) | 8 events (`bash` and `shell` tool surfaces; `pre-tool` runs on every tool call; direct binary argv, non-blocking failure if `brot` is absent); file writes require explicit registration | `muse plugins approve brot` |
| **OpenCode** | `plugins/brot/opencode/{package.json,brot.js}` + skill | V2 server plugin package (OpenCode 2.3.0+, audited on `v2.5.1`; event-mapping exception per `HC-06`; requires `brot` `0.13.0+` / `hook-v2`); installs via `opencode plugin add` or `~/.config/opencode/plugins/` symlink; emits `"v": 2` structured stdin envelopes (`instance_id`, `call_id`, `cwd`, `pid`, `evidence`, `harness_fields`) so `brot`/SQLite owns multi-instance dedup, `same-instance-clear` `/clear` lineage, and `InstanceShutdown`, while retaining `pre-tool` (`deny` blocks via `throw`, `warn` queues for next context), `write` pre-stat (`C301`), `post-compact`, subagents, live fork parent resolution (`ctx.session.get`), per-session `directory` tracking, and `PLUGIN_ROOT` version discovery | None (loads as code; disable via `"-brot"` in `opencode.json[c]`) |
| **Antigravity** | `plugins/brot/hooks.json` (from `hooks/antigravity-hooks.json`), `.antigravity-plugin/plugin.json`, `.agents/plugins.json`, + skill | 4 events (`SessionStart`, `PreToolUse`, `PostToolUse`, `Stop`); requires **Antigravity `>= 1.5.32`** for `v0.2.0+` `PreToolUse` (older `<= 1.5.24` processes treat `{}` as deny); no `SessionEnd`, `PostCompact`, or subagent hooks; PRs created via `gh pr create` must be registered manually; emits `{}` when `brot` is absent | None (runs when enabled; `agy plugin enable brot` if disabled) |
| **Borg One (`borg1`)** | `plugins/brot/hooks/borg1-hooks.toml` + skill | 4 events (`SessionStart` covering `startup`/`resume`/`fork`/`clear`/`compact` + subagents, `SessionEnd` with `matcher = "*"` for `subagent_complete`, `PreToolUse` on `Bash\|Monitor`, `PostToolUse` on `Bash\|Write` with `tool_ok`, `tool_stdout`, `file_created`); all `format = "claude"`; requires a `brot` build with native `borg1` support (post-`0.10.0`) | None for `~/.borg1/config.toml` (user hooks); repo trust (`borg1 trust allow` / `/trust on`) for `<repo>/.borg1/config.toml` |
| **Pi** | `plugins/brot/pi/brot.ts`, `plugins/brot/package.json` + skill | 5 events (`session_start`, `session_shutdown`, `tool_call`, `tool_result`, `session_compact`) + non-mutating `context` injection (requires `brot` `0.13.0+` / `hook-v2`); emits `"v": 2` structured stdin envelopes (`instance_id`, `call_id`, `cwd`, `pid`, `evidence`, `harness_fields`) so `brot`/SQLite owns multi-instance dedup, `same-instance-clear` fallback lineage, and sessionless `InstanceShutdown`, while retaining read-only header lineage (`/new`, `/fork`, CLI `--fork`), `post-compact`, bounded `< 1 s` shutdown, and `pre-tool` (`deny` blocks via `{ block: true, reason }`, `warn` queues for next `context`); `write` tool and `powershell` require explicit registration; no built-in subagent hooks | None globally; project-local `.pi/` requires project trust |
| **DeepSeek Harness (`dsh`)** | `plugins/brot/deepseek-harness/` (`brot.mjs`, `package.json`, `cordis.patch.yml` `dsh.bundle`) + skill | Native in-process Cordis plugin (`agent/created`, `agent/disposed`, `tools/pre-execute`, `tools/post-execute`, `tools/result`, `subagent/start`, `subagent/end`, `session/event` `compaction/end`; requires `brot` `0.13.0+` / `hook-v2`); runs outside `dsh`'s workspace shell sandbox and emits `"v": 2` structured stdin envelopes (`instance_id`, `call_id`, `cwd`, `pid`, `evidence`, `harness_fields`) so `brot`/SQLite owns multi-instance dedup, `same-instance-clear` lineage, and `InstanceShutdown` on plugin disposal, while handling `bash`/`pwsh` (one-shot, pending background, & PTY), structured `write` create/update, `str_replace_editor` create, skipping remote `host` calls, and `DSH_SESSION_ID` attribution | None (loads as code in `cordis.patch.yml` or profile bundle; disable via `disabled: true`) |

---

## Choose How to Install

You always install the **`brot` CLI** first, then pick your integration mode (letters match [`bitrot-sanitation/docs/setup.md`](https://github.com/smorinlabs/bitrot-sanitation/blob/main/docs/setup.md)):

| Mode | What you get | Best when… |
|---|---|---|
| **[Mode A: Hooks + Skill *(Recommended)*](#mode-a-hooks-and-skill-recommended)** | Full plugin: best-effort auto-capture, session/subagent lineage, reminders, opt-in `[guard]`, *plus* the `brot` skill's judgment and wrap-up workflows. | You use Claude Code, Codex, Muse, OpenCode, Antigravity, Borg One, Pi, or DeepSeek Harness and want the complete workflow. |
| **[Mode B: Hooks only (no skill)](#mode-b-hooks-only-no-skill)** | Passive auto-tracking, session/subagent lineage, reminders, and opt-in `[guard]` without adding the skill to agent context. | You prefer driving validation and cleanup yourself from the `brot` CLI. |
| **[Mode C: Skill only (no hooks)](#mode-c-skill-only-no-hooks)** | Full agent skill workflows (explicit registration, blockers, policy-compliant `--dry-run` cleanup, restore, orphan adoption, end reports) with zero hooks running. | Hooks are disabled/restricted, you want zero hook approval steps, or you use another Agent Skills client. |

---

## Installation

### 1. Prerequisite: Install `brot`

Installing this plugin does **not** install `brot`. Install the CLI from [`smorinlabs/bitrot-sanitation`](https://github.com/smorinlabs/bitrot-sanitation) first (required capabilities in [`plugins/brot/compat.toml`](plugins/brot/compat.toml)):

```sh
cargo install --git https://github.com/smorinlabs/bitrot-sanitation.git --locked
brot skill compat -o json  # verify required capabilities (guide-v1, hook-v1) and optional hook-v2
brot --version -o json     # inspect version, schema_version, and full capability list
brot doctor --fix          # on a fresh install, initialize brot.db before your first session
```

*(On an existing installation or after upgrading `brot`, run report-only `brot doctor` first—`brot doctor --fix` also updates statuses and recovers interrupted cleans/purges machine-wide.)*

### 2. Install Your Chosen Mode

#### Mode A: Hooks and Skill (Recommended)

**Claude Code** *(enable the plugin when prompted)*:

```sh
claude plugin marketplace add smorinlabs/bitrot-sanitation-skill
claude plugin install brot@bitrot-sanitation-skill
```

**Codex** *(then open `/hooks` in Codex and trust each `brot` hook)*:

```sh
codex plugin marketplace add smorinlabs/bitrot-sanitation-skill
codex plugin add brot@bitrot-sanitation-skill
```

**Muse**:

```sh
muse plugins marketplace add bitrot-sanitation-skill https://github.com/smorinlabs/bitrot-sanitation-skill.git
muse plugins install brot@bitrot-sanitation-skill
muse plugins approve brot
```

**OpenCode** *(requires OpenCode 2.3.0+; `opencode plugin add` verified on `v2.5.1`; OpenCode v2.5.1 discovers skills in both `~/.agents/skills` and `~/.config/opencode/skills`)*:

```sh
opencode plugin add 'github:smorinlabs/bitrot-sanitation-skill#main::path:plugins/brot/opencode'

CLONE_DIR="$PWD/bitrot-sanitation-skill"
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
mkdir -p ~/.config/opencode/skills
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.config/opencode/skills/brot
```

*(For a local checkout without `opencode plugin add`, symlink the plugin package directory into `~/.config/opencode/plugins/brot` instead; see [`docs/installation.md#opencode`](docs/installation.md#opencode).)*

**Antigravity** *(requires **Antigravity `>= 1.5.32`** for `v0.2.0+` hooks; if already cloned, skip `git clone` and set `CLONE_DIR` to the existing clone's path; repo also ships `.agents/plugins.json` for workspace discovery)*:

```sh
CLONE_DIR="$PWD/bitrot-sanitation-skill"
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
agy plugin install "$CLONE_DIR/plugins/brot"
```

*(Plugin `v0.2.0+` adds a `PreToolUse` hook on `run_command` whose pass-through and missing-`brot` fallback emit `{}`. Antigravity `>= 1.5.32` treats an omitted `decision` as allow on pass-through, whereas older `<= 1.5.24` processes treat `{}` as deny and block every `run_command`; upgrade and restart any long-lived session into Antigravity `1.5.32+`.)*

**Borg One (`borg1`)** *(requires a `brot` build with native `borg1` harness support, post-`0.10.0`; if already cloned, skip `git clone` and set `CLONE_DIR` to the existing clone's absolute path)*:

```sh
CLONE_DIR="$PWD/bitrot-sanitation-skill"
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
mkdir -p ~/.agents/skills ~/.borg1
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.agents/skills/brot
# Or symlink into ~/.borg1/skills/brot (Borg One's highest-precedence user skills dir).
```

Then merge the four `[[hooks.*]]` tables from [`plugins/brot/hooks/borg1-hooks.toml`](plugins/brot/hooks/borg1-hooks.toml) into `~/.borg1/config.toml` (user hooks, always loaded—or into `<repo>/.borg1/config.toml` for a trusted repository). If `~/.borg1/config.toml` does not exist yet, copy the snippet directly:

```sh
if [ ! -e ~/.borg1/config.toml ]; then
  cp "$CLONE_DIR/plugins/brot/hooks/borg1-hooks.toml" ~/.borg1/config.toml
fi
```

If `~/.borg1/config.toml` already exists, **merge** the four `brot-*` hook entries into your existing `[hooks]` / `[[hooks.*]]` arrays rather than appending blindly (replacing any existing `brot-*` entries so hook `name`s stay unique). In TOML, `[[hooks.<Event>]]` cannot extend an existing inline table (`hooks = { ... }`) or inline event array (`[hooks]` with `SessionStart = [...]`)—merge the entries into those existing arrays or convert them to `[[hooks.<Event>]]` array-of-tables first, then verify the file parses cleanly:

```sh
python3 -c 'import pathlib, tomllib; tomllib.loads(pathlib.Path("~/.borg1/config.toml").expanduser().read_text())'
```

**Pi** *(requires `brot` `0.13.0+` / `hook-v2`; if already cloned, skip `git clone` and set `CLONE_DIR` to the existing clone's absolute path)*:

```sh
CLONE_DIR="$PWD/bitrot-sanitation-skill"
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
mkdir -p ~/.pi/agent/extensions ~/.pi/agent/skills
ln -s "$CLONE_DIR/plugins/brot/pi/brot.ts" ~/.pi/agent/extensions/brot.ts
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.pi/agent/skills/brot
```

*(Or install as a Pi package directly: `pi install "$CLONE_DIR/plugins/brot"`.)*

**DeepSeek Harness (`dsh`)** *(requires `brot` `0.13.0+` / `hook-v2`; symlink the skill into `~/.dsh/skills/brot` or `~/.agents/skills/brot`, and mount the Cordis plugin globally in `~/.dsh/cordis.patch.yml` or per-profile via `dsh plugin --profile <name> add`)*:

```sh
CLONE_DIR="$PWD/bitrot-sanitation-skill"
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
mkdir -p ~/.dsh/skills
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.dsh/skills/brot
```

Add this entry to `~/.dsh/cordis.patch.yml` (global across all profiles), or run `dsh plugin --profile <name> add "$CLONE_DIR/plugins/brot/deepseek-harness"`:

```yaml
- insert:
    - id: brot
      name: /absolute/path/to/bitrot-sanitation-skill/plugins/brot/deepseek-harness/brot.mjs
```
#### Mode B: Hooks Only (No Skill)

Wire only the hook definitions from `plugins/brot/` into your harness, skipping `skills/brot`:

- **OpenCode:** run `opencode plugin add 'github:smorinlabs/bitrot-sanitation-skill#main::path:plugins/brot/opencode'` (or symlink [`plugins/brot/opencode`](plugins/brot/opencode) into `~/.config/opencode/plugins/brot`).
- **Pi:** symlink only [`plugins/brot/pi/brot.ts`](plugins/brot/pi/brot.ts) into `~/.pi/agent/extensions/brot.ts` *(requires `brot` `0.13.0+` / `hook-v2`)*.
- **DeepSeek Harness (`dsh`):** clone this repo (or point `CLONE_DIR` to an existing clone's absolute path), then add only the `"$CLONE_DIR/plugins/brot/deepseek-harness/brot.mjs"` entry in `${DSH_HOME:-~/.dsh}/cordis.patch.yml` (or run `dsh plugin --profile <name> add "$CLONE_DIR/plugins/brot/deepseek-harness"`), skipping `${DSH_HOME:-~/.dsh}/skills/brot` *(requires `brot` `0.13.0+` / `hook-v2`)*.
- **Claude Code / Codex / Antigravity:** merge [`plugins/brot/hooks/hooks.json`](plugins/brot/hooks/hooks.json), [`plugins/brot/hooks/codex-hooks.json`](plugins/brot/hooks/codex-hooks.json), or [`plugins/brot/hooks.json`](plugins/brot/hooks.json) into your harness's hooks config *(Antigravity `v0.2.0+` hooks require Antigravity `>= 1.5.32`)*.
- **Borg One (`borg1`):** merge [`plugins/brot/hooks/borg1-hooks.toml`](plugins/brot/hooks/borg1-hooks.toml) into `~/.borg1/config.toml` (user hooks, always loaded) or `<repo>/.borg1/config.toml` (project hooks, requires repo trust via `borg1 trust allow`).
- **Muse:** install a local plugin containing only `capabilities.hooks` from [`plugins/brot/.muse-plugin/plugin.json`](plugins/brot/.muse-plugin/plugin.json), then run `muse plugins approve brot`.

See **[`docs/installation.md#mode-b-hooks-only-no-skill`](docs/installation.md#mode-b-hooks-only-no-skill)** for exact paths, maintenance steps, and `needs_validation` handling.

#### Mode C: Skill Only (No Hooks)

Clone this repo (or point `CLONE_DIR` to an existing clone's absolute path) and **symlink** [`plugins/brot/skills/brot`](plugins/brot/skills/brot) so `git pull` updates the skill in place:

```sh
CLONE_DIR="$PWD/bitrot-sanitation-skill"
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git "$CLONE_DIR"
```

Then symlink into the skills directory your harness reads:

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
# OpenCode
mkdir -p ~/.config/opencode/skills
ln -s "$CLONE_DIR/plugins/brot/skills/brot" ~/.config/opencode/skills/brot
```

*(For Agent Skills clients outside the 8 recognized harnesses—and for Borg One, Pi, or DeepSeek Harness on `brot <= 0.10.0`, which predates native `BORG1_SESSION_ID` / `PI_SESSION_ID` / `DSH_SESSION_ID` support—export a stable `BROT_SESSION=other:<session-id>` in a persistent shell (e.g., `export BROT_SESSION="other:$BORG1_SESSION_ID"`, `export BROT_SESSION="other:$PI_SESSION_ID"`, or `export BROT_SESSION="other:$DSH_SESSION_ID"`) or pass `--session other:<session-id>` on each command so registrations are not recorded as `unattributed`. See [`docs/installation.md#mode-c-skill-only-no-hooks`](docs/installation.md#mode-c-skill-only-no-hooks) for Muse CLI skill options and copy caveats.)*

### 3. Verify

Run three independent checks—`brot doctor` alone cannot prove the *current* agent shell's session ID or that the skill loaded:

1. **Database & hooks (Modes A and B):** start a new session in your harness, then run `brot doctor` from a terminal to confirm the DB is healthy and your harness shows as declared with fresh events. *(Note: `brot doctor`'s `attribution` summary is machine-wide over 7 days and can report `working` from an earlier run.)*
2. **Current agent shell attribution (Modes A, B, and C):** run the disposable `custom`-object probe in **[`docs/installation.md#2-check-current-agent-shell-attribution-modes-a-b-and-c`](docs/installation.md#2-check-current-agent-shell-attribution-modes-a-b-and-c)** inside your agent's shell and confirm the session matches `brot session list` (e.g., via `BORG1_SESSION_ID` in Borg One) before relying on session-scoped `brot object list`.
3. **Skill discovery (Modes A and C):** confirm your harness lists the `brot` skill (e.g., `agy plugin list`, `borg1 skills list`, `muse skills list`, or `/skills`) and ask the agent *"Check `brot` status for this session."*

### Full-Plugin (Mode A) Upgrades, Re-Trust & Uninstall

Upgrading the **`brot` CLI binary alone** requires **zero** hook re-approval on any harness. Upgrading **this plugin bundle** requires re-trusting in Codex (`/hooks`) and re-approving in Muse whenever files under `plugins/brot/` change (outside Muse's `version`/`description`-only exception) because both fingerprint files inside `plugins/brot/`.

| Harness | Uninstall (Mode A) | Upgrade & re-trust (Mode A) |
|---|---|---|
| **Claude Code** | `claude plugin uninstall brot@bitrot-sanitation-skill` | `claude plugin marketplace update bitrot-sanitation-skill && claude plugin update brot@bitrot-sanitation-skill` |
| **Codex** | `codex plugin remove brot@bitrot-sanitation-skill` | `codex plugin marketplace upgrade bitrot-sanitation-skill && codex plugin add brot@bitrot-sanitation-skill`, then re-trust in `/hooks` |
| **Muse** | `muse plugins remove brot` | `muse plugins marketplace update bitrot-sanitation-skill && muse plugins remove brot && muse plugins install brot@bitrot-sanitation-skill && muse plugins approve brot` |
| **OpenCode** | `opencode plugin remove brot-opencode` (or remove `~/.config/opencode/plugins/brot` symlink) and remove `~/.config/opencode/skills/brot` | `opencode plugin update brot-opencode` and `git -C "$CLONE_DIR" pull` |
| **Antigravity** | `agy plugin uninstall brot` | `git -C "$CLONE_DIR" pull && agy plugin install "$CLONE_DIR/plugins/brot"` *(requires Antigravity `>= 1.5.32`; restart older `<= 1.5.24` sessions)* |
| **Borg One (`borg1`)** | Remove the `brot-*` hook entries from `~/.borg1/config.toml` (and any `<repo>/.borg1/config.toml` where project hooks were added) and remove the `~/.agents/skills/brot` (or `~/.borg1/skills/brot`) symlink | `git -C "$CLONE_DIR" pull` (re-merge `plugins/brot/hooks/borg1-hooks.toml` only if release notes flag a hook change) |
| **Pi** | Remove both symlinks in `~/.pi/agent/` (or `pi remove "$CLONE_DIR/plugins/brot"`) | `git -C "$CLONE_DIR" pull` |
| **DeepSeek Harness (`dsh`)** | Remove the `brot` entry from `~/.dsh/cordis.patch.yml` (or `dsh plugin --profile <name> remove brot-deepseek-harness`) and remove `~/.dsh/skills/brot` | `git -C "$CLONE_DIR" pull` (re-add if installed via `dsh plugin add`) |

For **Mode B (Hooks only)** and **Mode C (Skill only)** upgrade/uninstall steps—and full Codex/Muse hash-invalidation notes—see **[`docs/installation.md`](docs/installation.md)**. *(Do not use the Mode A Muse marketplace command on a Mode B local hooks-only bundle unless you intend to switch to Hooks + Skill.)*

---

## Documentation

- **[`docs/installation.md`](docs/installation.md)** — Full Mode A/B/C install, upgrade/re-trust caveats, uninstall, and 3-part verification guide
- **[`docs/skills/brot.md`](docs/skills/brot.md)** — Concise reference for the `brot` skill's triggers, enforced rules, and file layout
- **[`docs/design.md`](docs/design.md)** — Hook mappings, stability rules (`HC-06a`), Codex/Muse bundle-hashing findings, and verification log
- **[`docs/requirements.md`](docs/requirements.md)** — Functional requirements and decision log
- **[`RELEASE-NOTES.md`](RELEASE-NOTES.md)** — Release history and hook-change / re-approval notices
- **[`smorinlabs/bitrot-sanitation`](https://github.com/smorinlabs/bitrot-sanitation)** — The `brot` CLI, safe-delete engine, configuration reference, and terminal usage

---

## Development

```sh
just gen             # regenerate Claude Code, Codex, and Antigravity manifests (harness-kit)
just gen-check       # fail if any harness-kit generated manifest is stale
just gen-brot        # regenerate canonical SKILL.md, compat.toml, and declarative hooks one-way from brot CLI
just gen-brot-check  # fail if brot-generated plugin assets drift from brot CLI or git
just test            # hook text, thin-wrapper & CLI parity, Antigravity & Borg One structure, missing-brot guard, versions, OpenCode, Pi & DeepSeek Harness modules
BROT_FIXTURES=<brot-checkout>/tests/fixtures/hooks just test   # also replay captured payloads
agy plugin validate ./plugins/brot   # 0 errors (warns only on Claude's hooks/hooks.json)
borg1 skills validate ./plugins/brot/skills/brot  # validate Agent Skill frontmatter in Borg One (when borg1 is installed)
```

Hook text must stay byte-identical between releases unless the release notes explicitly flag a hook change (`HC-06a`): keeping hook commands unchanged preserves zero-re-approval upgrades for the `brot` CLI binary and keeps review diffs minimal. See [`docs/design.md`](docs/design.md) §3.3 for the observed Codex and Muse bundle-hashing rules.

This repository uses the standalone `harness-kit` marketplace layout (home 5); the repo name `bitrot-sanitation-skill` is an intentional deviation from `<purpose>-harness` to match the companion `bitrot-sanitation` CLI repository (see [`docs/requirements.md`](docs/requirements.md) OQ-02).

## License

MIT. See [`LICENSE`](LICENSE).
