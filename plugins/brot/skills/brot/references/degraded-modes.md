# Degraded modes

## `brot` is not installed

`command -v brot` finds nothing. The hooks then do nothing, by design.

Tell the user, give the install command, and stop registering. Do not keep a
substitute registry in notes or files.

```sh
# from a checkout of the brot repository
cargo install --path <brot-checkout> --locked
```

## No `brot` database yet

On a machine with no database, `brot doctor` reports
`no database at <path> yet: run 'brot doctor --fix' to create it; hooks record nothing until it exists`.
Hooks, including the pre-tool delete guard, record nothing until then. Tell the
user to run `brot doctor --fix`.

## `brot` is outside the supported range

Read the range from `../../../compat.toml` and check `brot --version -o json`,
which reports `version`, `schema_version`, and `capabilities`
(`post-compact-context`, `cleanup-policy`, `soft-delete-modes`,
`pre-tool-guard`, `rule-registry`, `custom-rules`, `auto-close-capture`,
`reconcile`). Report the installed
version, reported capabilities, and required range, then continue. Commands or
flags this skill uses may behave differently outside the range.

## Are hooks running?

Hooks fail silently: the plugin is disabled, a Codex hook is not trusted, a
Muse hook is not approved, an Antigravity hook group has `"enabled": false`,
Borg One hooks are missing from `~/.borg1/config.toml` (or project hooks are in
an untrusted repo), a Pi project-local extension lacks project trust, or a
harness update renamed an event. Check once per session, and again after a
command the hooks should have registered.

1. **Start check.** `brot session view <harness>:<session-id>` (for example
   `antigravity:$ANTIGRAVITY_CONVERSATION_ID`, `borg1:$BORG1_SESSION_ID`,
   `pi:$PI_SESSION_ID`, or `deepseek-harness:$DSH_SESSION_ID`, recorded by
   `brot hook <harness> session-start`). A
   session that `brot` first saw through an explicit command, not a
   session-start hook, is a sign the start hook is not running.
2. **Tool check.** After `git worktree add <path>`, `brot object list --json`
   should list `<path>` registered by a hook. Missing means the tool hook is
   not running.
3. **Diagnose.** Run `brot doctor`. Its `hooks` section shows, per harness
   (`claude-code`, `codex`, `muse`, `opencode`, `antigravity`, `borg1`, `pi`,
   `deepseek-harness`),
   whether a brot hook is declared, its consent or enablement state, the last
   event seen, and errors in the last 24 hours. Its `attribution` section
   summarizes explicit registrations **machine-wide over the last 7 days**, so
   it can report `working` from an earlier registration even if the current
   shell lost its session variable (such as `ANTIGRAVITY_CONVERSATION_ID` on
   Antigravity, `BORG1_SESSION_ID` on Borg One, `PI_SESSION_ID` on Pi, or
   `DSH_SESSION_ID` on DeepSeek Harness). When
   no session resolves in the current shell, `brot object list` returns
   machine-wide objects instead of only this session's—so before relying on
   `brot object list` for an end report, verify live attribution in the current
   shell with a disposable `custom` probe
   (`probe_name=$(uuidgen 2>/dev/null || cat /proc/sys/kernel/random/uuid 2>/dev/null || printf '%s-%s' "$(date +%s)" "$$") && probe_id=$(brot object register -o name --type custom --subtype setup-check "$probe_name") && brot object view "$probe_id" && brot object mark-cleaned "$probe_id" && brot session list`,
   matching the `agent` registration's session ID against `brot session list`;
   see `docs/installation.md` Check 2). If `brot doctor` reports the
   database schema is behind (for example after upgrading `brot`), tell the
   user to run `brot doctor --fix` to migrate it (hooks never migrate the
   database). If configuration errors (`BROT203`) appear, run
   `brot config validate -o json` to check for an invalid project config trying
   to loosen `clean.policy`, weaken `guard.mode`, or set a `hard` delete mode.
4. **Report the cause** once per session, in this order: `brot` missing,
   version out of range (or lacking native `borg1`/`pi`/`deepseek-harness`
   support on Borg One, Pi, or DeepSeek Harness), plugin not installed or
   disabled (for Antigravity,
   `agy plugin enable brot` or `"enabled": true` in `hooks.json`; for OpenCode,
   remove any `"-brot"` / `"-brot-opencode"` entry in `opencode.json` or
   `opencode.jsonc`; for Borg One, merge `hooks/borg1-hooks.toml` into
   `~/.borg1/config.toml` or trust the repo with `borg1 trust allow` for
   project hooks; for Pi, symlink `plugins/brot/pi/brot.ts` into
   `~/.pi/agent/extensions/` or install the package globally with `pi install`;
   for DeepSeek Harness, mount `plugins/brot/deepseek-harness/brot.mjs` in
   `~/.dsh/cordis.patch.yml` without `disabled: true` or install via
   `dsh plugin --profile <name> add`),
   Codex hook not trusted, Muse hook not approved, Pi project-local `.pi/`
   folder not trusted. Give the fix from the harness's install page.
5. **Keep working.** Register the missed object by hand
   (`references/registration.md`), so the record is still complete.

## A `brot` command fails while registering

Registration fails open. Continue the user's work, and report the failure with
the command and its error.
