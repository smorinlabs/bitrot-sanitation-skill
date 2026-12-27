"""Layer C: Plugin wiring, positive/negative tool matcher routing, and Schema v2 corpus replay.

Drives the actual hook commands and tool matchers declared in `plugins/brot/`
(Claude Code, Codex, Muse, Antigravity) against the scrubbed Schema v2 eval
corpus (`BROT_EVAL_CORPUS`), enforcing:
  1. Positive AND negative matcher routing for every declared matcher-handler
     group (`Bash`, `Bash|Write`, `run_command`, `run_command|write_file|write_to_file`
     vs `Read`, `Edit`, `Agent`, `apply_patch`, `read_file`, `edit_file`).
  2. Typed, strictly root-contained `fixture_ops` inside an exclusively created
     `TemporaryDirectory` (zero `/bin/sh -c` materialization; isolated git env).
  3. Authentic fixture-derived wire payloads (from `BROT_FIXTURES` when set,
     otherwise exact fixture-faithful templates).
  4. Exact `max_hook_event_id` delta + empty stderr + expected `(harness, event, outcome)`
     on every routed hook invocation, and 0 rows on intentionally excluded tools.
  5. Pre-tool `block` automatically halts the step; full `warn`/`block`/`allow`/
     `guard.enabled = false` envelope checks.
  6. Session-attributed `brot-cli` execution checking exit codes, error codes,
     object statuses, `needs_validation` clearing, and physical filesystem/git
     postconditions.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
from pathlib import Path

HARNESSES = ("claude-code", "codex", "muse", "antigravity")

RECORDED_EVENT: dict[tuple[str, str], str] = {
    ("claude-code", "SessionStart"): "session-start",
    ("claude-code", "SessionEnd"): "session-end",
    ("claude-code", "PreToolUse"): "pre-tool",
    ("claude-code", "PostToolUse"): "post-tool-use",
    ("claude-code", "PostToolUseFailure"): "post-tool-use-failure",
    ("claude-code", "SubagentStart"): "subagent-start",
    ("claude-code", "SubagentStop"): "subagent-stop",
    ("claude-code", "PostCompact"): "post-compact",
    ("codex", "SessionStart"): "session-start",
    ("codex", "SessionEnd"): "session-end",
    ("codex", "PreToolUse"): "pre-tool",
    ("codex", "PostToolUse"): "post-tool-use",
    ("codex", "SubagentStart"): "subagent-start",
    ("codex", "SubagentStop"): "subagent-stop",
    ("codex", "PostCompact"): "post-compact",
    ("muse", "SessionStart"): "session-start",
    ("muse", "SessionEnd"): "session-end",
    ("muse", "PreToolUse"): "pre-tool",
    ("muse", "PostToolUse"): "post-tool-use",
    ("muse", "PostToolUseFailure"): "post-tool-use-failure",
    ("muse", "SubagentStart"): "subagent-start",
    ("muse", "SubagentStop"): "subagent-stop",
    ("muse", "PostCompact"): "post-compact",
    ("antigravity", "SessionStart"): "session-start",
    ("antigravity", "PreToolUse"): "pre-tool",
    ("antigravity", "PostToolUse"): "post-tool-use",
    ("antigravity", "Stop"): "stop",
}
SESSION_ENV_KEYS = (
    "BROT_SESSION",
    "CLAUDE_CODE_SESSION_ID",
    "CODEX_THREAD_ID",
    "MUSE_SESSION_ID",
    "OPENCODE_SESSION_ID",
    "ANTIGRAVITY_CONVERSATION_ID",
)
GIT_SELECTING_ENV = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_NAMESPACE",
)


def _matcher_groups(plugin_root: Path) -> dict[str, dict[str, list[tuple[str, list[str]]]]]:
    """Extract EVERY `(matcher_regex, argv)` pair per harness and native event."""
    out: dict[str, dict[str, list[tuple[str, list[str]]]]] = {h: {} for h in HARNESSES}
    for harness, rel in (
        ("claude-code", "hooks/hooks.json"),
        ("codex", "hooks/codex-hooks.json"),
    ):
        data = json.loads((plugin_root / rel).read_text(encoding="utf-8"))
        for ev, groups in data["hooks"].items():
            pairs: list[tuple[str, list[str]]] = []
            for g in groups:
                matcher = g.get("matcher", "")
                for h in g["hooks"]:
                    pairs.append((matcher, ["/bin/sh", "-c", h["command"]]))
            out[harness][ev] = pairs

    agy = json.loads((plugin_root / "hooks.json").read_text(encoding="utf-8"))["brot"]
    for ev, entries in agy.items():
        if not isinstance(entries, list):
            continue
        pairs = []
        for entry in entries:
            if isinstance(entry, dict) and "hooks" in entry:
                matcher = entry.get("matcher", "")
                for h in entry["hooks"]:
                    pairs.append((matcher, ["/bin/sh", "-c", h["command"]]))
            elif isinstance(entry, dict) and "command" in entry:
                pairs.append(("", ["/bin/sh", "-c", entry["command"]]))
        out["antigravity"][ev] = pairs

    muse = json.loads((plugin_root / ".muse-plugin/plugin.json").read_text(encoding="utf-8"))
    for h in muse["capabilities"]["hooks"]:
        out["muse"].setdefault(h["event"], []).append(("", list(h["command"])))
    return out


def _matcher_allows(pattern: str, tool_name: str | None) -> bool:
    if not pattern or tool_name is None:
        return True
    return re.fullmatch(pattern, tool_name) is not None


def _matching_handlers(
    groups: dict[str, list[tuple[str, list[str]]]],
    event: str,
    tool_name: str | None,
) -> list[list[str]]:
    return [argv for pat, argv in groups.get(event, []) if _matcher_allows(pat, tool_name)]


def _test_matcher_routing_matrix(
    all_groups: dict[str, dict[str, list[tuple[str, list[str]]]]],
    fail,
) -> int:
    """Explicit positive + negative matcher routing checks (Claude P1-6, Codex #7)."""
    checks = [
        (
            "claude-code",
            "PreToolUse",
            ["Bash", "ExitWorktree"],
            ["Write", "Read", "Edit", "Agent", "Glob", "Grep", "EnterWorktree"],
        ),
        (
            "claude-code",
            "PostToolUse",
            ["Bash", "Write", "EnterWorktree", "ExitWorktree"],
            ["Read", "Edit", "Agent", "Glob", "Grep"],
        ),
        (
            "claude-code",
            "PostToolUseFailure",
            ["Bash", "Write", "EnterWorktree", "ExitWorktree"],
            ["Read", "Edit", "Agent"],
        ),
        (
            "codex",
            "PreToolUse",
            ["Bash", "apply_patch", "mcp__codex_apps__github_update_pull_request"],
            ["Read", "Write", "mcp__codex_apps__github_fetch_workflow_job_logs"],
        ),
        (
            "codex",
            "PostToolUse",
            [
                "Bash",
                "apply_patch",
                "mcp__codex_apps__github_create_pull_request",
                "mcp__codex_apps__github_update_pull_request",
            ],
            ["Read", "mcp__codex_apps__github_fetch_workflow_job_logs"],
        ),
        ("antigravity", "PreToolUse", ["run_command"], ["write_file", "write_to_file", "read_file", "edit_file"]),
        (
            "antigravity",
            "PostToolUse",
            ["run_command", "write_file", "write_to_file"],
            ["read_file", "edit_file", "view_file"],
        ),
        ("muse", "PreToolUse", ["bash", "shell"], []),
        ("muse", "PostToolUse", ["bash", "shell", "write_file"], []),
    ]
    count = 0
    for harness, event, allow_tools, deny_tools in checks:
        groups = all_groups[harness]
        for tool in allow_tools:
            matched = _matching_handlers(groups, event, tool)
            if not matched:
                fail(f"matcher routing: {harness}/{event} MUST fire for tool '{tool}'")
            count += 1
        for tool in deny_tools:
            matched = _matching_handlers(groups, event, tool)
            if matched:
                fail(f"matcher routing: {harness}/{event} MUST NOT fire for tool '{tool}' (matched {len(matched)})")
            count += 1
    return count


def _isolated_git_env() -> dict[str, str]:
    env = dict(os.environ)
    for k in GIT_SELECTING_ENV:
        env.pop(k, None)
    env["GIT_CONFIG_GLOBAL"] = "/dev/null"
    env["GIT_CONFIG_NOSYSTEM"] = "1"
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["LC_ALL"] = "C"
    return env


def _run_git(cwd: Path, args: list[str]) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        [
            "git",
            "-c",
            "user.name=brot-test",
            "-c",
            "user.email=brot@example.invalid",
            "-c",
            "init.defaultBranch=main",
            "-c",
            "protocol.file.allow=always",
            "-C",
            str(cwd),
            *args,
        ],
        env=_isolated_git_env(),
        capture_output=True,
    )


def _must_git(cwd: Path, args: list[str]) -> None:
    p = _run_git(cwd, args)
    if p.returncode != 0:
        raise RuntimeError(f"git {args} in {cwd} failed: {p.stderr.decode(errors='replace')}")


def _expand(s: str, vars_map: dict[str, str]) -> str:
    for k, v in vars_map.items():
        s = s.replace(k, v)
    return s


def _resolve_contained(root: Path, tmpl: str, vars_map: dict[str, str]) -> Path:
    raw = Path(_expand(tmpl, vars_map))
    if not raw.is_absolute():
        raise ValueError(f"fixture path must be absolute: {raw}")
    norm = Path(os.path.normpath(str(raw)))
    root_norm = Path(os.path.normpath(str(root)))
    if norm != root_norm and root_norm not in norm.parents:
        raise ValueError(f"SECURITY: fixture path {norm} escapes {root_norm}")
    return norm


def _apply_fixture_ops(root: Path, ops: list[dict], vars_map: dict[str, str]) -> None:
    for op in ops:
        kind = op["op"]
        if kind == "create-worktree":
            repo = _resolve_contained(root, op["repo"], vars_map)
            path = _resolve_contained(root, op["path"], vars_map)
            path.parent.mkdir(parents=True, exist_ok=True)
            start = op.get("start_point", "HEAD")
            if op.get("detach"):
                _must_git(repo, ["worktree", "add", "--detach", str(path), start])
            elif op.get("branch"):
                _must_git(repo, ["worktree", "add", "-b", op["branch"], str(path), start])
            else:
                _must_git(repo, ["worktree", "add", str(path), start])
            if op.get("commit"):
                (path / "unpushed.txt").write_text("local work\n", encoding="utf-8")
                _must_git(path, ["add", "unpushed.txt"])
                _must_git(path, ["commit", "-q", "-m", "local unpushed change"])
        elif kind == "create-branch":
            repo = _resolve_contained(root, op["repo"], vars_map)
            _must_git(repo, ["branch", op["name"]])
        elif kind == "delete-branch":
            repo = _resolve_contained(root, op["repo"], vars_map)
            _must_git(repo, ["branch", "-D", op["name"]])
        elif kind == "push-remote-branch":
            repo = _resolve_contained(root, op["repo"], vars_map)
            _must_git(repo, ["push", "-q", "-u", op.get("remote", "origin"), op["branch"]])
        elif kind == "set-remote-url":
            repo = _resolve_contained(root, op["repo"], vars_map)
            _must_git(repo, ["remote", "set-url", op.get("remote", "origin"), op["url"]])
        elif kind == "write-file":
            path = _resolve_contained(root, op["path"], vars_map)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(op.get("content", "content\n"), encoding="utf-8")
        elif kind == "create-dir":
            path = _resolve_contained(root, op["path"], vars_map)
            path.mkdir(parents=True, exist_ok=True)
            if op.get("git_init"):
                _must_git(path, ["init", "-q", "-b", "main"])
        elif kind == "create-symlink":
            link = _resolve_contained(root, op["link"], vars_map)
            target = _resolve_contained(root, op["target"], vars_map)
            link.parent.mkdir(parents=True, exist_ok=True)
            os.symlink(target, link)
        elif kind == "remove-path":
            path = _resolve_contained(root, op["path"], vars_map)
            if path.is_dir() and not path.is_symlink():
                shutil.rmtree(path)
            elif path.exists() or path.is_symlink():
                path.unlink()
        elif kind == "remove-worktree":
            repo = _resolve_contained(root, op["repo"], vars_map)
            path = _resolve_contained(root, op["path"], vars_map)
            _must_git(repo, ["worktree", "remove", "--force", str(path)])
        elif kind == "prune-worktree":
            repo = _resolve_contained(root, op["repo"], vars_map)
            _must_git(repo, ["worktree", "prune"])
        else:
            raise ValueError(f"unsupported fixture op: {kind}")


def _toml_val(val, vars_map: dict[str, str]) -> str:
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, int):
        return str(val)
    if isinstance(val, str):
        return json.dumps(_expand(val, vars_map))
    if isinstance(val, list):
        return "[" + ", ".join(_toml_val(x, vars_map) for x in val) + "]"
    raise ValueError(f"unsupported TOML value: {val!r}")


def _write_config(cfg_home: Path, cfg: dict, vars_map: dict[str, str]) -> None:
    cfg_dir = cfg_home / "brot"
    cfg_dir.mkdir(parents=True, exist_ok=True)
    lines = [
        "[clean]",
        f'policy = "{cfg.get("clean_policy", "auto")}"',
        "",
        "[guard]",
        f'enabled = {"true" if cfg.get("guard_enabled", True) else "false"}',
        f'mode = "{cfg.get("guard_mode", "off")}"',
    ]
    for cr in cfg.get("guard_custom_rules") or []:
        lines.append("\n[[guard.custom-rules]]")
        for k, v in cr.items():
            lines.append(f"{k} = {_toml_val(v, vars_map)}")
    grules = cfg.get("guard_rules") or {}
    if grules:
        lines.append("\n[guard.rules]")
        for k, v in grules.items():
            lines.append(f'{json.dumps(k)} = {json.dumps(v)}')
    if "close_enabled" in cfg or cfg.get("close_custom_rules") or cfg.get("close_rules"):
        lines.append("")
        lines.append("[close]")
        if "close_enabled" in cfg:
            lines.append(f'enabled = {"true" if cfg["close_enabled"] else "false"}')
        for cr in cfg.get("close_custom_rules") or []:
            lines.append("\n[[close.custom-rules]]")
            for k, v in cr.items():
                lines.append(f"{k} = {_toml_val(v, vars_map)}")
        crules = cfg.get("close_rules") or {}
        if crules:
            lines.append("\n[close.rules]")
            for k, v in crules.items():
                lines.append(f'{json.dumps(k)} = {json.dumps(v)}')
    lines.extend([
        "",
        "[recognize]",
        f'enabled = {"true" if cfg.get("recognize_enabled", True) else "false"}',
    ])
    excl = cfg.get("recognize_file_exclude_prefixes") or []
    if excl:
        quoted = ", ".join(json.dumps(_expand(p, vars_map)) for p in excl)
        lines.append(f"file-exclude-prefixes = [{quoted}]")
    for cr in cfg.get("recognize_custom_rules") or []:
        lines.append("\n[[recognize.custom-rules]]")
        for k, v in cr.items():
            lines.append(f"{k} = {_toml_val(v, vars_map)}")
    rrules = cfg.get("recognize_rules") or {}
    if rrules:
        lines.append("\n[recognize.rules]")
        for k, v in rrules.items():
            lines.append(f'{json.dumps(k)} = {json.dumps(v)}')
    rparse = cfg.get("recognize_parse") or {}
    if rparse:
        lines.append("\n[recognize.parse]")
        for k, v in rparse.items():
            lines.append(f'{k} = {"true" if v else "false"}')
    for c in cfg.get("recognize_cloud") or []:
        pat = ", ".join(json.dumps(x) for x in c["pattern"])
        lines.append(f'\n[[recognize.cloud]]\npattern = [{pat}]\ntype = {json.dumps(c["type"])}')
    if cfg.get("deny_prefixes") or cfg.get("deny_paths"):
        lines.append("\n[deny]")
        if cfg.get("deny_prefixes"):
            dp = ", ".join(json.dumps(_expand(p, vars_map)) for p in cfg["deny_prefixes"])
            lines.append(f"prefixes = [{dp}]")
        if cfg.get("deny_paths"):
            dp = ", ".join(json.dumps(_expand(p, vars_map)) for p in cfg["deny_paths"])
            lines.append(f"paths = [{dp}]")
    (cfg_dir / "brot_config.toml").write_text("\n".join(lines) + "\n", encoding="utf-8")


def _load_fixture_opt(rel: str) -> dict | None:
    fx_root = os.environ.get("BROT_FIXTURES")
    if not fx_root:
        return None
    p = Path(fx_root) / rel
    if p.is_file():
        return json.loads(p.read_text(encoding="utf-8"))
    return None


def _pad_exact(payload: dict, exact_bytes: int) -> bytes:
    base = dict(payload)
    base["pad"] = ""
    tpl = json.dumps(base, separators=(",", ":"))
    needed = exact_bytes - len(tpl.encode("utf-8"))
    if needed < 0:
        raise ValueError(f"payload already exceeds {exact_bytes}")
    base["pad"] = "x" * needed
    raw = json.dumps(base, separators=(",", ":")).encode("utf-8")
    assert len(raw) == exact_bytes
    return raw


def _parse_pre_tool_decision(harness: str, stdout: str) -> tuple[str, str]:
    trimmed = stdout.strip()
    if not trimmed:
        return ("allow", "")
    v = json.loads(trimmed)
    if harness in ("claude-code", "codex", "muse"):
        hso = v.get("hookSpecificOutput", {})
        if hso.get("permissionDecision") == "deny":
            return ("block", hso.get("permissionDecisionReason", ""))
        if "additionalContext" in hso:
            return ("warn", hso.get("additionalContext", ""))
        return ("allow", "")
    if harness == "antigravity":
        dec = v.get("decision")
        if dec == "deny":
            return ("block", v.get("reason", ""))
        if dec == "allow" and "reason" in v:
            return ("warn", v.get("reason", ""))
        return ("allow", "")
    return ("allow", "")


def _native_payload(
    harness: str,
    step: dict,
    sid: str,
    vars_map: dict[str, str],
    for_pre_tool: bool = False,
) -> tuple[str | None, str | None, bytes, dict[str, str]]:
    """Return `(native_event, tool_name, payload_bytes, extra_env)` using authentic wire shapes."""
    kind = step["kind"]
    repo = vars_map["{{REPO}}"]

    if kind == "session-start":
        src = step.get("source", "startup")
        if harness == "antigravity":
            v = _load_fixture_opt("antigravity/SessionStart.json") or {
                "hookEventName": "SessionStart",
            }
            v.update({"conversationId": sid, "cwd": repo, "workspacePaths": [repo]})
            return ("SessionStart", None, json.dumps(v).encode(), {})
        v = {"session_id": sid, "hook_event_name": "SessionStart", "cwd": repo, "source": src}
        return ("SessionStart", None, json.dumps(v).encode(), {})

    if kind == "session-end":
        unstarted = bool(step.get("unstarted", False))
        target_sid = "00000000-0000-4000-8000-000000009999" if unstarted else sid
        reason = step.get("reason", "logout")
        if harness == "antigravity":
            v = {"conversationId": target_sid, "hookEventName": "Stop", "cwd": repo, "workspacePaths": [repo]}
            return ("Stop", None, json.dumps(v).encode(), {})
        v = {"session_id": target_sid, "hook_event_name": "SessionEnd", "cwd": repo, "reason": reason}
        return ("SessionEnd", None, json.dumps(v).encode(), {})

    if kind == "subagent-start":
        sub_id = step["subagent_id"]
        child_id = step.get("child_session_id", sub_id)
        if harness == "claude-code":
            return (
                "SubagentStart",
                None,
                json.dumps({"session_id": sid, "hook_event_name": "SubagentStart", "agent_id": sub_id, "cwd": repo}).encode(),
                {},
            )
        if harness == "codex":
            return (
                "SubagentStart",
                None,
                json.dumps({"session_id": sid, "hook_event_name": "SubagentStart", "agent_id": sub_id, "cwd": repo}).encode(),
                {},
            )
        if harness == "muse":
            wire_sub = f"{step['reminder_name']}-reminder" if step.get("reminder_name") else sub_id
            return (
                "SubagentStart",
                None,
                json.dumps({
                    "hook_event_name": "SubagentStart",
                    "subagent_id": wire_sub,
                    "child_session_id": child_id,
                    "session_id": child_id,
                    "cwd": repo,
                }).encode(),
                {"MUSE_SESSION_ID": sid},
            )
        return (None, None, b"", {})

    if kind == "subagent-stop":
        sub_id = step["subagent_id"]
        child_id = step.get("child_session_id", sub_id)
        if harness in ("claude-code", "codex"):
            return (
                "SubagentStop",
                None,
                json.dumps({"session_id": sid, "hook_event_name": "SubagentStop", "agent_id": sub_id, "cwd": repo}).encode(),
                {},
            )
        if harness == "muse":
            return (
                "SubagentStop",
                None,
                json.dumps({
                    "hook_event_name": "SubagentStop",
                    "subagent_id": sub_id,
                    "child_session_id": child_id,
                    "session_id": child_id,
                    "cwd": repo,
                }).encode(),
                {"MUSE_SESSION_ID": sid},
            )
        return (None, None, b"", {})

    if kind == "post-compact":
        if harness == "antigravity":
            return (None, None, b"", {})
        return (
            "PostCompact",
            None,
            json.dumps({"session_id": sid, "hook_event_name": "PostCompact", "cwd": repo}).encode(),
            {},
        )

    if kind == "shell":
        cmd = _expand(step["command"], vars_map)
        cwd = _expand(step.get("cwd", "{{REPO}}"), vars_map)
        agy_omit_cwd = bool(step.get("antigravity_omit_cwd", False))
        if for_pre_tool:
            if harness in ("claude-code", "codex"):
                return (
                    "PreToolUse",
                    "Bash",
                    json.dumps({
                        "session_id": sid,
                        "hook_event_name": "PreToolUse",
                        "cwd": cwd,
                        "tool_name": "Bash",
                        "tool_input": {"command": cmd},
                    }).encode(),
                    {},
                )
            if harness == "muse":
                return (
                    "PreToolUse",
                    "bash",
                    json.dumps({
                        "session_id": sid,
                        "hook_event_name": "PreToolUse",
                        "cwd": cwd,
                        "tool_name": "bash",
                        "tool_input": {"command": cmd, "workdir": cwd},
                    }).encode(),
                    {},
                )
            args = {"CommandLine": cmd} if agy_omit_cwd else {"CommandLine": cmd, "Cwd": cwd}
            return (
                "PreToolUse",
                "run_command",
                json.dumps({
                    "conversationId": sid,
                    "hookEventName": "PreToolUse",
                    "cwd": cwd,
                    "workspacePaths": [cwd],
                    "toolCall": {"name": "run_command", "args": args},
                }).encode(),
                {},
            )

        failed = bool(step.get("failed", False))
        stdout = _expand(step.get("stdout", ""), vars_map)
        sub_id = step.get("subagent_id")
        child_id = step.get("child_session_id")
        muse_rel_wd = step.get("muse_relative_workdir")
        extra_env: dict[str, str] = {}

        if harness == "claude-code":
            ev = "PostToolUseFailure" if failed else "PostToolUse"
            v: dict = {
                "session_id": sid,
                "hook_event_name": ev,
                "cwd": cwd,
                "tool_name": "Bash",
                "tool_input": {"command": cmd},
            }
            if failed:
                v["error"] = "Command exited with non-zero status"
            else:
                v["tool_response"] = {"stdout": stdout, "stderr": "", "interrupted": False}
            if sub_id:
                v["agent_id"] = sub_id
            tool = "Bash"
        elif harness == "codex":
            ev = "PostToolUse"
            plain = step.get("codex_plain_response")
            synth = step.get("codex_synthetic_exit_code")
            if plain is not None:
                resp = plain
            elif synth is not None:
                resp = {"stdout": stdout, "stderr": "failed", "exit_code": synth}
            elif failed:
                resp = ""  # Authentic Codex plain-string response (no exit code!)
            else:
                resp = stdout
            v = {
                "session_id": sub_id or sid,
                "hook_event_name": ev,
                "cwd": cwd,
                "tool_name": "Bash",
                "tool_input": {"command": cmd},
                "tool_response": resp,
            }
            tool = "Bash"
        elif harness == "muse":
            ev = "PostToolUseFailure" if failed else "PostToolUse"
            eff_sid = child_id or sub_id or sid
            tool_name = step.get("muse_tool_name") or "bash"
            v = {
                "session_id": eff_sid,
                "hook_event_name": ev,
                "cwd": cwd,
                "tool_name": tool_name,
                "tool_input": {"command": cmd, "workdir": muse_rel_wd or cwd},
            }
            if failed:
                v["error"] = "exit 1"
            elif step.get("muse_bg_running"):
                v["tool_response"] = json.dumps({
                    "command": cmd,
                    "execution_state": "background_running",
                    "output": stdout,
                    "truncated": False,
                })
            else:
                v["tool_response"] = json.dumps({
                    "command": cmd,
                    "exit_code": 0,
                    "terminal_status": "completed",
                    "output": stdout,
                    "truncated": False,
                })
            if sub_id:
                v["subagent_id"] = sub_id
                extra_env["MUSE_SESSION_ID"] = sid
            tool = tool_name
        else:
            ev = "PostToolUse"
            args = {"CommandLine": cmd} if agy_omit_cwd else {"CommandLine": cmd, "Cwd": cwd}
            v = {
                "conversationId": sid,
                "hookEventName": ev,
                "cwd": cwd,
                "workspacePaths": [cwd],
                "error": "exit status 1" if failed else "",
                "toolCall": {"name": "run_command", "args": args},
            }
            tool = "run_command"

        if step.get("oversized_bytes"):
            return (ev, tool, _pad_exact(v, int(step["oversized_bytes"])), extra_env)
        return (ev, tool, json.dumps(v).encode(), extra_env)

    if kind == "file-write":
        path = _expand(step["path"], vars_map)
        cwd = _expand(step.get("cwd", "{{REPO}}"), vars_map)
        change = step.get("change", "created")
        variant = step.get("tool_variant", "default")
        rel_name = Path(path).name
        if harness == "claude-code":
            return (
                "PostToolUse",
                "Write",
                json.dumps({
                    "session_id": sid,
                    "hook_event_name": "PostToolUse",
                    "cwd": cwd,
                    "tool_name": "Write",
                    "tool_input": {"file_path": path, "content": "hi\n"},
                    "tool_response": {"type": "create" if change == "created" else "update", "filePath": path},
                }).encode(),
                {},
            )
        if harness == "codex":
            if change == "created":
                patch_cmd = f"*** Begin Patch\n*** Add File: {path}\n+hi\n*** End Patch\n"
                patch_resp = f"Success. Updated the following files:\nA {path}\n"
            else:
                patch_cmd = f"*** Begin Patch\n*** Update File: {path}\n@@\n-old\n+hi\n*** End Patch\n"
                patch_resp = f"Success. Updated the following files:\nM {path}\n"
            return (
                "PostToolUse",
                "apply_patch",
                json.dumps({
                    "session_id": sid,
                    "hook_event_name": "PostToolUse",
                    "cwd": cwd,
                    "tool_name": "apply_patch",
                    "tool_input": {"command": patch_cmd},
                    "tool_response": patch_resp,
                }).encode(),
                {},
            )
        if harness == "muse":
            return (
                "PostToolUse",
                "write_file",
                json.dumps({
                    "session_id": sid,
                    "hook_event_name": "PostToolUse",
                    "cwd": cwd,
                    "tool_name": "write_file",
                    "tool_input": {"path": rel_name, "content": "hi\n"},
                    "tool_response": {"filePath": path},
                }).encode(),
                {},
            )
        if variant.startswith("write_to_file"):
            args = {"TargetFile": path, "CodeContent": "hi\n", "Overwrite": variant.endswith("overwrite")}
            return (
                "PostToolUse",
                "write_to_file",
                json.dumps({
                    "conversationId": sid,
                    "hookEventName": "PostToolUse",
                    "workspacePaths": [cwd],
                    "error": "",
                    "toolCall": {"name": "write_to_file", "args": args},
                }).encode(),
                {},
            )
        args = {"Path": path, "Content": "hi\n"}
        if variant == "overwrite":
            args["Overwrite"] = True
        elif variant == "append":
            args["Append"] = True
        return (
            "PostToolUse",
            "write_file",
            json.dumps({
                "conversationId": sid,
                "hookEventName": "PostToolUse",
                "cwd": cwd,
                "workspacePaths": [cwd],
                "error": "",
                "toolCall": {"name": "write_file", "args": args},
            }).encode(),
            {},
        )

    if kind == "enter-worktree":
        wt_path = _expand(step["worktree_path"], vars_map)
        cwd = _expand(step.get("cwd", "{{REPO}}"), vars_map)
        return (
            "PostToolUse",
            "EnterWorktree",
            json.dumps({
                "session_id": sid,
                "hook_event_name": "PostToolUse",
                "cwd": cwd,
                "tool_name": "EnterWorktree",
                "tool_input": {},
                "tool_response": {
                    "worktreePath": wt_path,
                    "worktreeBranch": step.get("worktree_branch"),
                },
            }).encode(),
            {},
        )

    if kind == "exit-worktree":
        wt_path = _expand(step["worktree_path"], vars_map)
        cwd = _expand(step.get("cwd", wt_path), vars_map)
        return (
            "PreToolUse",
            "ExitWorktree",
            json.dumps({
                "session_id": sid,
                "hook_event_name": "PreToolUse",
                "cwd": cwd,
                "tool_name": "ExitWorktree",
                "tool_input": {
                    "action": step["action"],
                    "worktreePath": wt_path,
                },
            }).encode(),
            {},
        )

    if kind == "mcp-pr-create":
        cwd = _expand(step.get("cwd", "{{REPO}}"), vars_map)
        return (
            "PostToolUse",
            "mcp__codex_apps__github_create_pull_request",
            json.dumps({
                "session_id": sid,
                "hook_event_name": "PostToolUse",
                "cwd": cwd,
                "tool_name": "mcp__codex_apps__github_create_pull_request",
                "tool_input": {"owner": step["owner"], "repo": step["repo"], "title": "feat: mcp"},
                "tool_response": {"number": step["number"], "html_url": step["url"]},
            }).encode(),
            {},
        )

    if kind == "mcp-pr-close":
        cwd = _expand(step.get("cwd", "{{REPO}}"), vars_map)
        return (
            "PreToolUse",
            "mcp__codex_apps__github_update_pull_request",
            json.dumps({
                "session_id": sid,
                "hook_event_name": "PreToolUse",
                "cwd": cwd,
                "tool_name": "mcp__codex_apps__github_update_pull_request",
                "tool_input": {
                    "owner": step["owner"],
                    "repo": step["repo"],
                    "pull_number": step["number"],
                    "state": step.get("state", "closed"),
                },
            }).encode(),
            {},
        )

    if kind == "patch-delete":
        path = _expand(step["path"], vars_map)
        cwd = _expand(step.get("cwd", "{{REPO}}"), vars_map)
        return (
            "PreToolUse",
            "apply_patch",
            json.dumps({
                "session_id": sid,
                "hook_event_name": "PreToolUse",
                "cwd": cwd,
                "tool_name": "apply_patch",
                "tool_input": {"command": f"*** Begin Patch\n*** Delete File: {path}\n*** End Patch\n"},
            }).encode(),
            {},
        )

    if kind == "post-exit-worktree":
        wt_path = _expand(step["worktree_path"], vars_map)
        cwd = _expand(step.get("cwd", "{{REPO}}"), vars_map)
        action = step["action"]
        return (
            "PostToolUse",
            "ExitWorktree",
            json.dumps({
                "session_id": sid,
                "hook_event_name": "PostToolUse",
                "cwd": cwd,
                "tool_name": "ExitWorktree",
                "tool_input": {"action": action, "worktreePath": wt_path},
                "tool_response": {"action": action, "worktreePath": wt_path},
            }).encode(),
            {},
        )

    if kind == "post-mcp-pr-close":
        cwd = _expand(step.get("cwd", "{{REPO}}"), vars_map)
        state = step.get("state", "closed")
        resp = step.get("tool_response", {"number": step["number"], "state": state})
        return (
            "PostToolUse",
            "mcp__codex_apps__github_update_pull_request",
            json.dumps({
                "session_id": sid,
                "hook_event_name": "PostToolUse",
                "cwd": cwd,
                "tool_name": "mcp__codex_apps__github_update_pull_request",
                "tool_input": {
                    "repository_full_name": f'{step["owner"]}/{step["repo"]}',
                    "pr_number": step["number"],
                    "state": state,
                },
                "tool_response": resp,
            }).encode(),
            {},
        )

    if kind == "post-patch-delete":
        path = _expand(step["path"], vars_map)
        cwd = _expand(step.get("cwd", "{{REPO}}"), vars_map)
        return (
            "PostToolUse",
            "apply_patch",
            json.dumps({
                "session_id": sid,
                "hook_event_name": "PostToolUse",
                "cwd": cwd,
                "tool_name": "apply_patch",
                "tool_input": {"command": f"*** Begin Patch\n*** Delete File: {path}\n*** End Patch\n"},
                "tool_response": f"Success. Updated the following files:\nD {path}\n",
            }).encode(),
            {},
        )

    return (None, None, b"", {})


def _query_objects(db: Path) -> list[tuple]:
    con = sqlite3.connect(db)
    try:
        return con.execute(
            "SELECT o.id, o.type, o.locator_key, o.status, o.needs_validation, "
            "COALESCE((SELECT r.origin FROM registrations r WHERE r.object_id = o.id ORDER BY r.id DESC LIMIT 1), ''), "
            "(SELECT s.harness_session_id FROM registrations r JOIN sessions s ON s.id = r.session_id "
            " WHERE r.object_id = o.id ORDER BY r.id DESC LIMIT 1) "
            "FROM objects o ORDER BY o.id"
        ).fetchall()
    finally:
        con.close()


def _max_hook_event_id(db: Path) -> int:
    con = sqlite3.connect(db)
    try:
        return int(con.execute("SELECT COALESCE(MAX(id), 0) FROM hook_events").fetchone()[0])
    finally:
        con.close()


def _hook_events_after(db: Path, after_id: int) -> list[tuple[str, str, str]]:
    con = sqlite3.connect(db)
    try:
        return con.execute(
            "SELECT harness, event, outcome FROM hook_events WHERE id > ? ORDER BY id",
            (after_id,),
        ).fetchall()
    finally:
        con.close()


def _links_of_kind(db: Path, kind: str) -> list[tuple[str, str]]:
    con = sqlite3.connect(db)
    try:
        return con.execute(
            "SELECT p.harness_session_id, c.harness_session_id "
            "FROM session_links l "
            "JOIN sessions p ON p.id = l.src "
            "JOIN sessions c ON c.id = l.dst "
            "WHERE l.kind = ?",
            (kind,),
        ).fetchall()
    finally:
        con.close()


def _session_liveness(db: Path, harness: str, sid: str) -> str | None:
    con = sqlite3.connect(db)
    try:
        row = con.execute(
            "SELECT liveness FROM sessions WHERE harness = ? AND harness_session_id = ?",
            (harness, sid),
        ).fetchone()
        return row[0] if row else None
    finally:
        con.close()


def _query_close_info(db: Path, oid: int) -> tuple:
    con = sqlite3.connect(db)
    try:
        return con.execute(
            "SELECT status, close_verified, close_rule, close_prior_status, close_bypass, "
            "observed_state, observed_confidence, ledger_state "
            "FROM objects WHERE id = ?",
            (oid,),
        ).fetchone()
    finally:
        con.close()


def _max_action_id(db: Path) -> int:
    con = sqlite3.connect(db)
    try:
        row = con.execute("SELECT COALESCE(MAX(id), 0) FROM action_log").fetchone()
        return int(row[0]) if row else 0
    finally:
        con.close()


def _has_new_clean_hook_action(db: Path, oid: int, rule_code: str, after_id: int) -> bool:
    con = sqlite3.connect(db)
    try:
        rows = con.execute(
            "SELECT detail FROM action_log "
            "WHERE id > ? AND object_id = ? AND action = 'clean-hook'",
            (after_id, oid),
        ).fetchall()
        for (raw,) in rows:
            try:
                parsed = json.loads(raw)
            except Exception:
                continue
            if isinstance(parsed, dict) and parsed.get("rule_code") == rule_code:
                return True
        return False
    finally:
        con.close()


def _find_obj_id(db: Path, spec: str) -> str:
    _, ty, needle = spec.split(":", 2)
    for oid, t, loc, *_ in _query_objects(db):
        if t == ty and needle in loc:
            return f"obj_{oid}"
    raise KeyError(f"could not resolve {spec} in {_query_objects(db)}")


def _expected_outcome(expect: dict, harness: str, default: str = "ok") -> str:
    by_h = expect.get("hook_outcome_by_harness") or {}
    if harness in by_h:
        return by_h[harness]
    return expect.get("hook_outcome", default)


def _session_env_for(harness: str, sid: str) -> dict[str, str]:
    mapping = {
        "claude-code": "CLAUDE_CODE_SESSION_ID",
        "codex": "CODEX_THREAD_ID",
        "muse": "MUSE_SESSION_ID",
        "antigravity": "ANTIGRAVITY_CONVERSATION_ID",
    }
    return {mapping[harness]: sid}


def _replay_one(
    doc: dict,
    harness: str,
    groups: dict[str, list[tuple[str, list[str]]]],
    brot_bin: str,
    fail,
) -> None:
    sid_name = doc["id"]
    with tempfile.TemporaryDirectory(prefix="brot-lc-") as tmp_s:
        root = Path(os.path.realpath(tmp_s))
        home = root / "home"
        repo_short = doc["world"].get("repo_name", "acme/web-app").split("/")[-1]
        repo = home / "src" / repo_short
        scratch = home / "scratch"
        outside = home / "outside"
        excluded = home / "excluded"
        deny_dir = home / "protected"
        cfg_home = home / ".config"
        state_home = home / ".local/state"
        data_home = home / ".local/share"
        db = data_home / "brot/brot.db"
        for d in (repo, scratch, outside, excluded, deny_dir, cfg_home, state_home, data_home):
            d.mkdir(parents=True, exist_ok=True)

        vars_map = {
            "{{HOME}}": str(home),
            "{{REPO}}": str(repo),
            "{{SCRATCH}}": str(scratch),
            "{{OUTSIDE}}": str(outside),
            "{{EXCLUDED}}": str(excluded),
            "{{DENY_DIR}}": str(deny_dir),
        }

        _must_git(repo, ["init", "-q", "-b", "main"])
        (repo / "README.md").write_text("# synthetic\n", encoding="utf-8")
        _must_git(repo, ["add", "README.md"])
        _must_git(repo, ["commit", "-q", "-m", "init"])
        if doc["world"].get("with_bare_remote"):
            bare = root / "origin.git"
            bare.mkdir(parents=True, exist_ok=True)
            _must_git(bare, ["init", "-q", "--bare", "-b", "main"])
            _must_git(repo, ["remote", "add", "origin", str(bare)])
            _must_git(repo, ["push", "-q", "-u", "origin", "main"])
        else:
            _must_git(repo, ["remote", "add", "origin", doc["world"].get("remote_url", "https://github.com/acme/web-app.git")])

        for ef in doc["world"].get("extra_files") or []:
            p = _resolve_contained(root, ef["path"], vars_map)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(ef.get("content", "seed\n"), encoding="utf-8")

        base_cfg = doc.get("config", {})
        _write_config(cfg_home, base_cfg, vars_map)
        cfg_overridden = False

        base_env = dict(os.environ)
        for k in SESSION_ENV_KEYS + GIT_SELECTING_ENV + ("BROT_CONFIG", "XDG_CONFIG_DIRS"):
            base_env.pop(k, None)
        brot_dir = str(Path(brot_bin).resolve().parent)
        base_env.update({
            "PATH": f"{brot_dir}:{base_env.get('PATH', '')}",
            "HOME": str(home),
            "XDG_CONFIG_HOME": str(cfg_home),
            "XDG_STATE_HOME": str(state_home),
            "XDG_DATA_HOME": str(data_home),
            "BROT_DB": str(db),
        })

        session_ids = {
            "main": "00000000-0000-4000-8000-000000000001",
            "cleared": "00000000-0000-4000-8000-000000000002",
        }
        active_alias = "main"

        init_p = subprocess.run(
            [brot_bin, "doctor", "--fix"],
            cwd=repo,
            env={**base_env, **_session_env_for(harness, session_ids[active_alias])},
            stdin=subprocess.DEVNULL,
            capture_output=True,
        )
        if init_p.returncode != 0:
            fail(f"layer-c {sid_name}[{harness}]: db init failed: {init_p.stderr.decode()}")
            return

        def run_routed_hook(
            native_ev: str,
            tool: str | None,
            payload: bytes,
            extra_env: dict[str, str],
            expect_outcome: str,
            ctx: str,
            expect_routed: bool = True,
        ) -> str:
            handlers = _matching_handlers(groups, native_ev, tool)
            if not expect_routed:
                if handlers:
                    fail(f"{ctx}: expected matcher to EXCLUDE {native_ev}/{tool}, but matched {len(handlers)}")
                return ""
            if not handlers:
                fail(f"{ctx}: plugin matcher dropped {harness}/{native_ev} tool={tool}")
                return ""
            before_id = _max_hook_event_id(db)
            out_combined = ""
            for argv in handlers:
                p = subprocess.run(
                    argv,
                    input=payload,
                    cwd=repo,
                    env={**base_env, **extra_env},
                    capture_output=True,
                )
                if p.returncode != 0:
                    fail(f"{ctx}: hook {argv} exited {p.returncode}: {p.stderr.decode(errors='replace')}")
                if p.stderr:
                    fail(f"{ctx}: hook wrote non-empty stderr: {p.stderr.decode(errors='replace')!r}")
                out_combined += p.stdout.decode(errors="replace")
            rows = _hook_events_after(db, before_id)
            want_event = RECORDED_EVENT.get((harness, native_ev))
            if len(rows) != len(handlers):
                fail(f"{ctx}: expected {len(handlers)} hook_events row(s), got {rows}")
            else:
                for row in rows:
                    if row != (harness, want_event, expect_outcome):
                        fail(f"{ctx}: hook_events mismatch got={row}, want=({harness}, {want_event}, {expect_outcome})")
            return out_combined

        for step in doc["steps"]:
            only = step.get("only_harnesses")
            if only is not None and harness not in only:
                continue
            step_id = step["id"]
            ctx = f"layer-c {sid_name}[{harness}]::{step_id}"
            expect = step.get("expect", {})
            if "config_override" in step:
                _write_config(cfg_home, step["config_override"], vars_map)
                cfg_overridden = True
            elif cfg_overridden:
                _write_config(cfg_home, base_cfg, vars_map)
                cfg_overridden = False

            kind = step["kind"]
            if kind in ("session-fork", "location-shutdown"):
                continue

            if kind == "brot-cli":
                if step.get("fixture_ops"):
                    _apply_fixture_ops(root, step["fixture_ops"], vars_map)
                resolved: list[str] = []
                for a in step["args"]:
                    if a.startswith("@obj:"):
                        resolved.append(_find_obj_id(db, a))
                    elif a.startswith("@blk:"):
                        resolved.append(f"blk_{a[5:]}")
                    else:
                        resolved.append(_expand(a, vars_map))
                cli_p = subprocess.run(
                    [brot_bin, *resolved],
                    cwd=repo,
                    env={**base_env, **_session_env_for(harness, session_ids[active_alias])},
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                )
                stdout = cli_p.stdout.decode(errors="replace")
                stderr = cli_p.stderr.decode(errors="replace")
                if "exit_code" in expect and cli_p.returncode != expect["exit_code"]:
                    fail(f"{ctx}: brot {resolved} exit={cli_p.returncode}, want={expect['exit_code']}\nstderr={stderr}")
                if expect.get("exit_code_nonzero") and cli_p.returncode == 0:
                    fail(f"{ctx}: expected non-zero exit for {resolved}")
                if "error_code" in expect and expect["error_code"] not in (stdout + "\n" + stderr):
                    fail(f"{ctx}: missing error code {expect['error_code']} in output")
                for needle in expect.get("stdout_contains") or []:
                    if needle not in stdout:
                        fail(f"{ctx}: stdout missing {needle!r}; got {stdout!r}")
                for needle in expect.get("stdout_not_contains") or []:
                    if needle in stdout:
                        fail(f"{ctx}: stdout unexpectedly contained {needle!r}; got {stdout!r}")
                for spec in expect.get("needs_validation_cleared") or []:
                    oid = int(_find_obj_id(db, spec).removeprefix("obj_"))
                    row = next(r for r in _query_objects(db) if r[0] == oid)
                    if row[4] != 0:
                        fail(f"{ctx}: expected needs_validation=0 for {spec}")
                for spec, want_st in (expect.get("object_status") or {}).items():
                    oid = int(_find_obj_id(db, spec).removeprefix("obj_"))
                    row = next(r for r in _query_objects(db) if r[0] == oid)
                    if row[3] != want_st:
                        fail(f"{ctx}: status {row[3]} != {want_st} for {spec}")
                for p_tmpl in expect.get("path_exists") or []:
                    p = _resolve_contained(root, p_tmpl, vars_map)
                    if not p.exists():
                        fail(f"{ctx}: expected path to exist: {p}")
                for p_tmpl in expect.get("path_absent") or []:
                    p = _resolve_contained(root, p_tmpl, vars_map)
                    if p.exists():
                        fail(f"{ctx}: expected path absent: {p}")
                for p_tmpl, want_body in (expect.get("file_content_equals") or {}).items():
                    p = _resolve_contained(root, p_tmpl, vars_map)
                    if p.read_text(encoding="utf-8") != want_body:
                        fail(f"{ctx}: restored file content mismatch at {p}")
                for br in expect.get("branch_exists") or []:
                    if _run_git(repo, ["show-ref", "--verify", "--quiet", br]).returncode != 0:
                        fail(f"{ctx}: expected branch {br} to exist")
                for br in expect.get("branch_absent") or []:
                    if _run_git(repo, ["show-ref", "--verify", "--quiet", br]).returncode == 0:
                        fail(f"{ctx}: expected branch {br} to be absent")
                if expect.get("backup_ref_exists"):
                    refs = _run_git(repo, ["for-each-ref", "refs/brot/backup/"]).stdout.decode().strip()
                    if not refs:
                        fail(f"{ctx}: expected backup ref under refs/brot/backup/")
                continue

            if kind == "session-start":
                if step.get("session_alias"):
                    active_alias = step["session_alias"]
                ev, tool, payload, extra = _native_payload(harness, step, session_ids[active_alias], vars_map)
                out = run_routed_hook(ev, tool, payload, extra, _expected_outcome(expect, harness), ctx)
                for needle in expect.get("stdout_contains") or []:
                    if needle not in out:
                        fail(f"{ctx}: SessionStart FYI missing {needle!r}; got {out!r}")
                continue

            if kind == "session-end":
                ev, tool, payload, extra = _native_payload(harness, step, session_ids[active_alias], vars_map)
                run_routed_hook(ev, tool, payload, extra, _expected_outcome(expect, harness), ctx)
                live_map = expect.get("session_liveness_by_harness") or {}
                if harness in live_map:
                    got_live = _session_liveness(db, harness, session_ids[active_alias])
                    if got_live != live_map[harness]:
                        fail(f"{ctx}: session liveness {got_live!r} != {live_map[harness]!r}")
                continue

            if kind in ("subagent-start", "subagent-stop", "post-compact"):
                before_links = len(_links_of_kind(db, "spawned"))
                ev, tool, payload, extra = _native_payload(harness, step, session_ids[active_alias], vars_map)
                if ev is None:
                    continue
                out = run_routed_hook(ev, tool, payload, extra, _expected_outcome(expect, harness), ctx)
                if kind == "subagent-start":
                    after_links = _links_of_kind(db, "spawned")
                    if "spawned_links_delta" in expect and len(after_links) - before_links != expect["spawned_links_delta"]:
                        fail(f"{ctx}: spawned link delta mismatch: {after_links}")
                    if expect.get("verify_exact_spawned_link"):
                        expected_child = step.get("child_session_id", step["subagent_id"]) if harness == "muse" else step["subagent_id"]
                        if (session_ids[active_alias], expected_child) not in after_links:
                            fail(f"{ctx}: missing exact spawned link ({session_ids[active_alias]} -> {expected_child})")
                if kind == "post-compact":
                    for needle in expect.get("stdout_contains") or []:
                        if needle not in out:
                            fail(f"{ctx}: post-compact stdout missing {needle!r}; got {out!r}")
                continue

            if kind == "shell":
                run_pre = bool(step.get("run_pre_tool", False))
                skip_post = bool(step.get("skip_post_tool", False))
                if run_pre and step.get("fixture_ops"):
                    _apply_fixture_ops(root, step["fixture_ops"], vars_map)
                pre_blocked = False
                if run_pre:
                    ev, tool, payload, extra = _native_payload(
                        harness, step, session_ids[active_alias], vars_map, for_pre_tool=True
                    )
                    out = run_routed_hook(ev, tool, payload, extra, _expected_outcome(expect, harness), ctx)
                    dec, msg = _parse_pre_tool_decision(harness, out)
                    if "pre_tool_decision" in expect and dec != expect["pre_tool_decision"]:
                        fail(f"{ctx}: pre-tool decision {dec!r} != {expect['pre_tool_decision']!r}; stdout={out!r}")
                    for rid in expect.get("pre_tool_rule_ids") or []:
                        if rid not in msg:
                            fail(f"{ctx}: guard message missing rule ID {rid!r}; msg={msg!r}")
                    if dec == "block":
                        pre_blocked = True
                if pre_blocked or skip_post:
                    continue
                if not run_pre and step.get("fixture_ops"):
                    _apply_fixture_ops(root, step["fixture_ops"], vars_map)
                before_objs = _query_objects(db)
                before_action = _max_action_id(db)
                log_path = state_home / "brot/hook.log"
                log_offset = log_path.stat().st_size if log_path.exists() else 0
                ev, tool, payload, extra = _native_payload(harness, step, session_ids[active_alias], vars_map)
                run_routed_hook(ev, tool, payload, extra, _expected_outcome(expect, harness), ctx)
                if expect.get("hook_log_contains"):
                    if log_path.exists():
                        with log_path.open("rb") as fh:
                            fh.seek(log_offset)
                            new_log = fh.read().decode("utf-8", errors="replace")
                    else:
                        new_log = ""
                    if expect["hook_log_contains"] not in new_log:
                        fail(f"{ctx}: hook.log missing {expect['hook_log_contains']!r} in new step records")
                added = _query_objects(db)[len(before_objs):]
                _check_added(ctx, expect, harness, added, step, fail)
                _check_closed(ctx, db, expect, before_action, fail)
                continue

            if kind in ("file-write", "enter-worktree", "mcp-pr-create"):
                if step.get("fixture_ops"):
                    _apply_fixture_ops(root, step["fixture_ops"], vars_map)
                before_objs = _query_objects(db)
                ev, tool, payload, extra = _native_payload(harness, step, session_ids[active_alias], vars_map)
                run_routed_hook(
                    ev, tool, payload, extra, _expected_outcome(expect, harness), ctx, expect_routed=True
                )
                added = _query_objects(db)[len(before_objs):]
                _check_added(ctx, expect, harness, added, step, fail)
                continue

            if kind in ("post-exit-worktree", "post-mcp-pr-close", "post-patch-delete"):
                if step.get("fixture_ops"):
                    _apply_fixture_ops(root, step["fixture_ops"], vars_map)
                before_action = _max_action_id(db)
                ev, tool, payload, extra = _native_payload(harness, step, session_ids[active_alias], vars_map)
                run_routed_hook(
                    ev, tool, payload, extra, _expected_outcome(expect, harness), ctx, expect_routed=True
                )
                _check_closed(ctx, db, expect, before_action, fail)
                continue

            if kind in ("exit-worktree", "mcp-pr-close", "patch-delete"):
                ev, tool, payload, extra = _native_payload(harness, step, session_ids[active_alias], vars_map)
                out = run_routed_hook(
                    ev, tool, payload, extra, _expected_outcome(expect, harness), ctx, expect_routed=True
                )
                dec, msg = _parse_pre_tool_decision(harness, out)
                if "pre_tool_decision" in expect and dec != expect["pre_tool_decision"]:
                    fail(f"{ctx}: pre-tool decision {dec!r} != {expect['pre_tool_decision']!r}; stdout={out!r}")
                for rid in expect.get("pre_tool_rule_ids") or []:
                    if rid not in msg:
                        fail(f"{ctx}: guard message missing rule ID {rid!r}; msg={msg!r}")
                continue

            fail(f"{ctx}: unhandled step kind {kind!r}")


def _check_added(ctx: str, expect: dict, harness: str, added: list[tuple], step: dict, fail) -> None:
    by_h = expect.get("objects_added_by_harness")
    want = by_h.get(harness) if isinstance(by_h, dict) else expect.get("objects_added")
    if want is not None:
        if len(added) != len(want):
            fail(f"{ctx}: expected {len(want)} object(s), got {len(added)}: {added}")
            return
        for got, w in zip(added, want):
            if got[1] != w["type"] or w["match"] not in got[2] or not got[5].endswith(f":{w['rule']}"):
                fail(f"{ctx}: object mismatch got={got}, want={w}")
            if expect.get("needs_validation") and got[4] != 1:
                fail(f"{ctx}: expected needs_validation=1, got {got[4]}")
            if expect.get("registered_by_child"):
                expected_child = step.get("child_session_id", step.get("subagent_id")) if harness == "muse" else step.get("subagent_id")
                if expected_child and got[6] != expected_child:
                    fail(f"{ctx}: expected child owner {expected_child!r}, got {got[6]!r}")
    elif expect.get("zero_new_objects") and added:
        fail(f"{ctx}: expected 0 new objects, got {added}")


def _check_closed(ctx: str, db: Path, expect: dict, before_action_id: int, fail) -> None:
    for item in expect.get("objects_closed") or []:
        oid = int(_find_obj_id(db, item["spec"]).removeprefix("obj_"))
        status, verified, rule, prior, bypass, obs_state, obs_conf, ledger = _query_close_info(db, oid)
        if item["verified"] == "unverified":
            want_status = item.get("prior_status", "active")
            if status != want_status:
                fail(f"{ctx}: unverified close for {item['spec']} kept status {status!r}, want {want_status!r}")
            if ledger != "none":
                fail(f"{ctx}: unverified close for {item['spec']} ledger_state {ledger!r} != 'none'")
            if obs_state != "absent" or obs_conf != "unverified":
                fail(
                    f"{ctx}: unverified close for {item['spec']} observed "
                    f"{obs_state!r}/{obs_conf!r}, want 'absent'/'unverified'"
                )
        else:
            if status != "cleaned":
                fail(f"{ctx}: expected {item['spec']} closed to 'cleaned', got {status!r}")
            if ledger != "disposed":
                fail(f"{ctx}: verified close for {item['spec']} ledger_state {ledger!r} != 'disposed'")
            if obs_state != "absent" or obs_conf != "verified":
                fail(
                    f"{ctx}: verified close for {item['spec']} observed "
                    f"{obs_state!r}/{obs_conf!r}, want 'absent'/'verified'"
                )
        if verified != item["verified"]:
            fail(f"{ctx}: close_verified {verified!r} != {item['verified']!r} for {item['spec']}")
        if rule != item["rule_code"]:
            fail(f"{ctx}: close_rule {rule!r} != {item['rule_code']!r} for {item['spec']}")
        if "prior_status" in item and prior != item["prior_status"]:
            fail(f"{ctx}: close_prior_status {prior!r} != {item['prior_status']!r} for {item['spec']}")
        if "bypass" in item and bool(bypass) != bool(item["bypass"]):
            fail(f"{ctx}: close_bypass {bool(bypass)!r} != {item['bypass']!r} for {item['spec']}")
        if not _has_new_clean_hook_action(db, oid, item["rule_code"], before_action_id):
            fail(f"{ctx}: missing new clean-hook action_log for {item['spec']} ({item['rule_code']})")
    for spec, want_st in (expect.get("objects_still_status") or {}).items():
        oid = int(_find_obj_id(db, spec).removeprefix("obj_"))
        status, _ver, rule, *_rest = _query_close_info(db, oid)
        if status != want_st:
            fail(f"{ctx}: expected {spec} status {want_st!r}, got {status!r}")
        if rule is not None:
            fail(f"{ctx}: expected {spec} close_rule None, got {rule!r}")


def run_eval_corpus_replay(plugin_root: Path, commands_fn, fail) -> None:
    """Entry point called by `tests/hooks.py`."""
    all_groups = _matcher_groups(plugin_root)
    matcher_checks = _test_matcher_routing_matrix(all_groups, fail)

    corpus_env = os.environ.get("BROT_EVAL_CORPUS")
    if not corpus_env:
        print(f"ok   matcher-routing ({matcher_checks} checks); skip corpus-replay: BROT_EVAL_CORPUS is not set")
        return
    brot_bin = os.environ.get("BROT_BIN") or shutil.which("brot")
    if not brot_bin or not Path(brot_bin).is_file():
        fail("corpus-replay: BROT_EVAL_CORPUS is set but neither BROT_BIN nor brot on PATH exists")
        return

    corpus_root = Path(corpus_env)
    files = sorted(
        p
        for split in ("regression", "holdout")
        if (corpus_root / split).is_dir()
        for p in (corpus_root / split).glob("*.json")
    )
    if not files:
        fail(f"corpus-replay: no scenario JSON files found under {corpus_root}")
        return

    sims = 0
    for f in files:
        doc = json.loads(f.read_text(encoding="utf-8"))
        for h in doc.get("harnesses", []):
            if h in HARNESSES:
                _replay_one(doc, h, all_groups[h], brot_bin, fail)
                sims += 1

    print(f"ok   corpus-replay ({sims} plugin sims across {len(files)} scenarios; {matcher_checks} matcher routing checks)")
