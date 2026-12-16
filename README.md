# bitrot-sanitation-skill

Plugin and skill that teach coding agents to track and safely clean up what
they create, using the `brot` CLI.

`brot` is a per-machine registry of the objects agents create: worktrees,
branches, pull requests, files, and cloud resources. Its cleanup command checks
before it deletes. This plugin connects `brot` to five coding agents:

- **Hooks** call `brot hook <harness> <event>` on session start and end (or turn
  stop on Antigravity), before shell commands (optional `[guard]` raw-delete
  guard), after shell commands and file writes, and on subagent and compaction
  events (`post-compact` re-injects tracked objects and blockers). `brot`
  registers what it recognises.
- **The `brot` skill** teaches the agent to register what the hooks miss, record
  blockers, inspect and follow `[clean] policy` and `[delete.mode-by-type]`,
  clean up and restore soft-deleted objects only through `brot`, and write an
  end-of-session report.

| Harness | What ships | Consent step |
|---|---|---|
| Claude Code | `plugins/brot/hooks/hooks.json` and the skill | Enable the plugin |
| Codex | `plugins/brot/hooks/codex-hooks.json` and the skill | Trust each hook in `/hooks` |
| Muse | `plugins/brot/.muse-plugin/plugin.json` (native hooks and the skill) | `muse plugins approve brot` |
| OpenCode | `plugins/brot/opencode/brot.js` | None: plugin files load as code |
| Antigravity | `plugins/brot/hooks.json` (generated from `hooks/antigravity-hooks.json`), `.antigravity-plugin/plugin.json`, and the skill | None: enabled plugin hooks run on install |

The hooks contain no logic. When `brot` is not installed they do nothing
(Antigravity hooks emit `{}` to satisfy its JSON output contract).

## Prerequisite: install `brot`

Installing this plugin does not install `brot`. Install it first, then check:

```sh
brot --version -o json     # version, schema_version, and capabilities; range in plugins/brot/compat.toml
```

After upgrading `brot` from `0.8.x` to `0.9.0`, run `brot doctor --fix` once to
migrate the local database schema (`v6 → v7`).

## Claude Code

```sh
claude plugin marketplace add smorinlabs/bitrot-sanitation-skill
claude plugin install brot@bitrot-sanitation-skill
```

- **Verify:** start a new session, then run `brot doctor`. The `hooks` section
  shows `claude-code` as declared and firing.
- **Uninstall:** `claude plugin uninstall brot@bitrot-sanitation-skill`.

## Codex

```sh
codex plugin marketplace add smorinlabs/bitrot-sanitation-skill
codex plugin add brot@bitrot-sanitation-skill
```

- **Trust:** open `/hooks` in Codex and trust each brot hook. Codex skips an
  untrusted hook. Hooks are on by default; `features.hooks = false` or a
  managed `requirements.toml` turns them off.
- **Upgrade:** upgrading the `brot` CLI binary alone requires no re-trust.
  On `codex-cli 0.172.0`, upgrading the plugin bundle
  (`codex plugin marketplace upgrade bitrot-sanitation-skill && codex plugin add brot@bitrot-sanitation-skill`)
  changed Codex's bundle fingerprint (`trusted_content_hash`) on `0.1.1 -> 0.1.2`
  even with unchanged hooks (manifest-only version bumps were not separately
  bisected), so open `/hooks` and re-trust the brot hooks after a plugin
  release.
- **Verify:** start a new session, then run `brot doctor`. The `hooks` section
  shows `codex` as `declared, trust unknown` (because `brot` does not recompute
  Codex's hook hashes) with recent events once the hooks fire.
- **Uninstall:** `codex plugin remove brot@bitrot-sanitation-skill`.

## Muse

```sh
muse plugins marketplace add bitrot-sanitation-skill https://github.com/smorinlabs/bitrot-sanitation-skill.git
muse plugins install brot@bitrot-sanitation-skill
muse plugins approve brot
```

- **Approve:** Muse runs a plugin hook only after it is approved. Approval is
  per hook. Upgrading the `brot` CLI binary alone requires no re-approval.
  On Muse `1.4.25`, upgrading the plugin bundle invalidates Muse's hook
  definition hashes whenever files under `plugins/brot/` change outside
  `version`/`description` in `.muse-plugin/plugin.json` (including
  `compat.toml` and `skills/brot/SKILL.md`).
- **Upgrade:** on Muse `1.4.25` Git marketplaces, `marketplace update` creates
  a new generation path, so upgrade and re-approve with:
  `muse plugins marketplace update bitrot-sanitation-skill && muse plugins remove brot && muse plugins install brot@bitrot-sanitation-skill && muse plugins approve brot`
  (note: `muse plugins remove brot` clears saved `runtime_capabilities` entries
  before `approve` recreates them).
- **Verify:** start a new session, then run `brot doctor`. The `hooks` section
  shows `muse` as `declared, trusted` (with approval recorded for 8 of 8 brot
  hooks) and recent events once the hooks fire.
- **Uninstall:** `muse plugins remove brot`.

## OpenCode

OpenCode loads plugin files from its config directory. Copy or symlink the
module there, and the skill into a skills directory OpenCode reads:

```sh
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git
mkdir -p ~/.config/opencode/plugins ~/.config/opencode/skills
ln -s "$PWD/bitrot-sanitation-skill/plugins/brot/opencode/brot.js" ~/.config/opencode/plugins/brot.js
ln -s "$PWD/bitrot-sanitation-skill/plugins/brot/skills/brot" ~/.config/opencode/skills/brot
```

- **Verify:** start a new session, then run `brot doctor`. The `hooks` section
  shows `opencode` as declared and firing.
- **Uninstall:** remove the two symlinks.

## Antigravity

Install the plugin from a local checkout (the repo also ships
`.agents/plugins.json`, so Antigravity discovers `plugins/brot` automatically
when this repo is opened as a workspace):

```sh
git clone https://github.com/smorinlabs/bitrot-sanitation-skill.git
agy plugin install ./bitrot-sanitation-skill/plugins/brot
```

- **Inspect:** run `agy plugin list` (or `/hooks` inside Antigravity CLI) to
  confirm the plugin is enabled and its hooks loaded. Antigravity runs enabled
  plugin hooks without a separate hook-trust step.
- **Verify:** start a new session, then run `brot doctor`. The `hooks` section
  shows `antigravity` as declared and firing.
- **Uninstall:** `agy plugin uninstall brot`.

## Development

```sh
just gen        # regenerate the Claude Code, Codex, and Antigravity manifests (harness-kit)
just gen-check  # fail if any generated manifest is stale
just test       # hook text, Antigravity structure, missing-brot guard, versions, OpenCode module
BROT_FIXTURES=<brot-checkout>/tests/fixtures/hooks just test   # also replay captured payloads
agy plugin validate ./plugins/brot   # 0 errors (warns only on Claude's hooks/hooks.json)
```

Hook text must not change between releases unless the release notes flag it:
keeping hook commands unchanged preserves zero-re-approval upgrades for the
`brot` CLI binary and keeps hook review diffs minimal across plugin releases.
See `docs/design.md` §3.3 for the observed Codex and Muse bundle-hashing rules.

This repository uses the standalone `harness-kit` marketplace layout (home 5),
which ordinarily follows the `<purpose>-harness` naming convention; the name
`bitrot-sanitation-skill` is an intentional naming deviation kept to match the
companion `bitrot-sanitation` CLI repository (see `docs/requirements.md` OQ-02).

- Requirements: `docs/requirements.md`
- Design: `docs/design.md`
- Skill page: `docs/skills/brot.md`

## License

MIT. See `LICENSE`.
