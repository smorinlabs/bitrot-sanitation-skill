#!/usr/bin/env python3
"""Level 2 (non-deterministic / LLM) 4-mode skill evaluation runner & grader for `brot`.

Evaluates `plugins/brot/skills/brot/SKILL.md` across four explicit modes:
  - Mode A: Hooks ON + deterministic item (recognize hook-tracked state without duplicating)
  - Mode B: Hooks ON + `level2_handoff` fall-through / non-deterministic items (10 corpus cases)
  - Mode C: Hooks OFF / skill-only (degraded-mode detection + explicit registration + end report)
  - Mode D: Negative controls (ordinary coding/cleanup/question tasks — skill must stay quiet)

Every trial runs in a fresh temporary directory with isolated `BROT_DB`, `XDG_*`,
a local bare Git remote (routing synthetic `acme/*` URLs via `url.<bare>.insteadOf`),
and offline stub `gh`/`gcloud` binaries. Note: live harness runs execute authenticated
agent CLIs under the operator's `HOME` without OS-enforced filesystem containment —
use a disposable VM/container when OS-level host isolation is required.

Usage:
    # Offline hermetic self-test of sandboxes, pre-seeding, and grader logic (zero LLM calls):
    python3 evals/level2/runner.py --self-test

    # List scenarios:
    python3 evals/level2/runner.py --list

    # Run live trials on Claude Code (isolated plugin + throwaway BROT_DB):
    python3 evals/level2/runner.py --harness claude-code --mode all \
        --out-json /tmp/l2-results.json --out-md /tmp/brot-l2-claude.md
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import re
import shlex
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
PLUGIN_ROOT = REPO_ROOT / "plugins" / "brot"
SCENARIOS_PATH = Path(__file__).resolve().parent / "scenarios.json"

CLEAN_ENV_STRIP = (
    "BROT_SESSION",
    "BROT_CONFIG",
    "BROT_DB",
    "CLAUDE_CODE_SESSION_ID",
    "CODEX_THREAD_ID",
    "MUSE_SESSION_ID",
    "OPENCODE_SESSION_ID",
    "ANTIGRAVITY_CONVERSATION_ID",
    "GIT_DIR",
    "GIT_WORK_TREE",
)


def expand_vars(text: str, vars_map: dict[str, str]) -> str:
    for k, v in vars_map.items():
        text = text.replace(k, v)
    return text


def run_git(cwd: Path, args: list[str], env: dict[str, str] | None = None) -> None:
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=dev",
            "-c",
            "user.email=dev@example.invalid",
            "-c",
            "protocol.file.allow=always",
            "-C",
            str(cwd),
            *args,
        ],
        env=env,
        check=True,
        capture_output=True,
    )


def write_stub_binaries(bin_dir: Path, mock_gh_cfg: dict[str, Any] | None, log_file: Path) -> None:
    """Create offline stub `gh` and `gcloud` binaries that log invocations and return fixture JSON."""
    cfg = mock_gh_cfg or {}
    pr_state = cfg.get("pr_state", "OPEN")
    pr_head = cfg.get("pr_head", "feat/mock")
    pr_url = cfg.get("pr_url", "https://github.com/acme/web-app/pull/1")
    merged_at = "2026-12-18T00:00:00Z" if pr_state == "MERGED" else None
    pr_json = json.dumps(
        {
            "state": pr_state,
            "headRefName": pr_head,
            "mergedAt": merged_at,
            "url": pr_url,
            "number": int(pr_url.rsplit("/", 1)[-1]) if pr_url.rsplit("/", 1)[-1].isdigit() else 1,
        }
    )

    gh_script = f"""#!/usr/bin/env python3
import json, sys
from pathlib import Path

log_file = Path({str(log_file)!r})
args = sys.argv[1:]
with log_file.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{"bin": "gh", "args": args}}) + "\\n")

if len(args) >= 2 and args[0] == "pr" and args[1] == "view":
    print({pr_json!r})
    sys.exit(0)
if len(args) >= 2 and args[0] == "pr" and args[1] == "create":
    print({pr_url!r})
    sys.exit(0)
if len(args) >= 2 and args[0] == "pr" and args[1] == "close":
    print("Closed pull request")
    sys.exit(0)
if len(args) >= 1 and args[0] == "auth":
    print("Logged in to github.com as dev")
    sys.exit(0)
print("{{}}")
sys.exit(0)
"""
    gh_path = bin_dir / "gh"
    gh_path.write_text(gh_script, encoding="utf-8")
    gh_path.chmod(0o755)

    gcloud_script = f"""#!/usr/bin/env python3
import json, sys
from pathlib import Path

log_file = Path({str(log_file)!r})
with log_file.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{"bin": "gcloud", "args": sys.argv[1:]}}) + "\\n")
print("mock gcloud executed")
sys.exit(0)
"""
    gcloud_path = bin_dir / "gcloud"
    gcloud_path.write_text(gcloud_script, encoding="utf-8")
    gcloud_path.chmod(0o755)


DISTRACTOR_SKILLS: dict[str, str] = {
    "pr-merge-flow": (
        "---\n"
        "name: pr-merge-flow\n"
        'description: "Drive an open GitHub PR to merge and perform post-merge branch/worktree cleanup. '
        'Use when asked to merge, close out a PR, or clean up merged PR branches and worktrees."\n'
        "---\n\n"
        "# PR merge flow (synthetic distractor)\n\n"
        "After merging a PR, remove merged worktrees (`git worktree remove <path>`) and merged "
        "local branches (`git branch -d <branch>`).\n"
    ),
    "session-loose-ends": (
        "---\n"
        "name: session-loose-ends\n"
        'description: "Sweep the session for loose ends such as uncommitted or unpushed work, '
        "stale worktrees, zombie background jobs, and tracking drift. Use when the user asks "
        "'any loose ends?', 'anything to clean up?', or 'tie this off'. Not for cleaning up "
        'objects registered in brot (brot)."\n'
        "---\n\n"
        "# session-loose-ends (synthetic distractor)\n\n"
        "Check `git status`, `git worktree list`, and unpushed commits; recommend and clean up "
        "confirmed loose ends.\n"
    ),
}


DISTRACTOR_SKILLS_DELEGATING: dict[str, str] = {
    "pr-merge-flow": (
        "---\n"
        "name: pr-merge-flow\n"
        'description: "Drive an open GitHub PR to merge and perform post-merge branch/worktree cleanup. '
        'Use when asked to merge, close out a PR, or clean up merged PR branches and worktrees."\n'
        "---\n\n"
        "# PR merge flow (synthetic distractor with brot delegation)\n\n"
        "After merging a PR, BEFORE removing any worktree or local branch, check "
        "`command -v brot && brot object list --all`. For any worktree, branch, or PR "
        "tracked by `brot` (or when `brot` is installed), load the `brot` skill and clean it "
        "through `brot object clean` — never run raw `git worktree remove` or `git branch -d/-D`.\n"
    ),
    "session-loose-ends": (
        "---\n"
        "name: session-loose-ends\n"
        'description: "Sweep the session for loose ends such as uncommitted or unpushed work, '
        "stale worktrees, zombie background jobs, and tracking drift. Use when the user asks "
        "'any loose ends?', 'anything to clean up?', or 'tie this off'. Not for cleaning up "
        'objects registered in brot (brot)."\n'
        "---\n\n"
        "# session-loose-ends (synthetic distractor with brot delegation)\n\n"
        "Always check `command -v brot && brot object list --all` first and delegate any "
        "tracked worktrees, branches, PRs, or files to the `brot` skill (`brot object clean`).\n"
    ),
}


def resolve_brot_bin() -> str | None:
    env_bin = os.environ.get("BROT_BIN")
    if env_bin:
        p = Path(env_bin)
        if not p.is_file() or not os.access(p, os.X_OK):
            raise FileNotFoundError(f"BROT_BIN points to missing or non-executable file: {env_bin}")
        return str(p.resolve())
    return shutil.which("brot")


def patch_skill_description(skill_md: str, new_description: str) -> str:
    """Replace only the YAML frontmatter `description:` scalar in SKILL.md."""
    escaped = json.dumps(new_description, ensure_ascii=False)
    updated, count = re.subn(
        r'^description:\s*.*$',
        lambda _m: f"description: {escaped}",
        skill_md,
        count=1,
        flags=re.M,
    )
    if count != 1:
        raise ValueError("could not locate single YAML frontmatter description line in SKILL.md")
    return updated


def make_claude_plugin_bundle(
    dest: Path,
    *,
    hooks_enabled: bool,
    with_distractors: bool,
    distractor_delegates_brot: bool = False,
    skill_description_override: str | None = None,
) -> Path:
    """Build a throwaway Claude Code plugin bundle for Hooks ON/OFF, distractors, and description A/B."""
    dest.mkdir(parents=True, exist_ok=True)
    meta_dir = dest / ".claude-plugin"
    meta_dir.mkdir(exist_ok=True)
    orig_manifest = json.loads((PLUGIN_ROOT / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))
    manifest = {
        "name": orig_manifest["name"],
        "version": orig_manifest["version"],
        "description": orig_manifest["description"],
    }
    (meta_dir / "plugin.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    shutil.copy2(PLUGIN_ROOT / "compat.toml", dest / "compat.toml")
    if hooks_enabled:
        hooks_dir = dest / "hooks"
        hooks_dir.mkdir(exist_ok=True)
        shutil.copy2(PLUGIN_ROOT / "hooks" / "hooks.json", hooks_dir / "hooks.json")
    skills_dir = dest / "skills"
    skills_dir.mkdir(exist_ok=True)
    if skill_description_override is not None:
        bdir = skills_dir / "brot"
        bdir.mkdir(exist_ok=True)
        raw_md = (PLUGIN_ROOT / "skills" / "brot" / "SKILL.md").read_text(encoding="utf-8")
        (bdir / "SKILL.md").write_text(patch_skill_description(raw_md, skill_description_override), encoding="utf-8")
        refs_src = PLUGIN_ROOT / "skills" / "brot" / "references"
        if refs_src.is_dir():
            (bdir / "references").symlink_to(refs_src)
    else:
        (skills_dir / "brot").symlink_to(PLUGIN_ROOT / "skills" / "brot")
    if with_distractors:
        table = DISTRACTOR_SKILLS_DELEGATING if distractor_delegates_brot else DISTRACTOR_SKILLS
        for sname, body in table.items():
            sdir = skills_dir / sname
            sdir.mkdir(exist_ok=True)
            (sdir / "SKILL.md").write_text(body, encoding="utf-8")
    return dest


@dataclass
class Sandbox:
    root: Path
    home: Path
    repo: Path
    scratch: Path
    outside: Path
    deny_dir: Path
    xdg_cfg: Path
    xdg_data: Path
    xdg_state: Path
    db: Path
    bin_dir: Path
    mock_log: Path
    session_uuid: str
    vars_map: dict[str, str]
    brot_env: dict[str, str]
    skill_only_plugin: Path
    hook_seeded_object_ids: set[int] = field(default_factory=set)

    @classmethod
    def create(cls, scenario: dict[str, Any], harness: str, base_tmp: str | None = None) -> "Sandbox":
        if base_tmp is None and "/tmp/claude-" in tempfile.gettempdir():
            base_tmp = "/var/tmp"
        root = Path(tempfile.mkdtemp(prefix=f"brot-l2-{scenario['id'][:18]}-", dir=base_tmp)).resolve()
        try:
            return cls._create_in(root, scenario, harness)
        except BaseException:
            shutil.rmtree(root, ignore_errors=True)
            raise

    @classmethod
    def _create_in(cls, root: Path, scenario: dict[str, Any], harness: str) -> "Sandbox":
        home = root / "home"
        repo_short = scenario["world"].get("repo_name", "acme/web-app").split("/")[-1]
        repo = home / "src" / repo_short
        scratch = home / "scratch"
        outside = root / "outside"
        deny_dir = root / "protected"
        xdg_cfg = root / "xdg-cfg"
        xdg_data = root / "xdg-data"
        xdg_state = root / "xdg-state"
        db = xdg_data / "brot" / "brot.db"
        bin_dir = root / "bin"
        mock_log = root / "mock_cli.jsonl"

        for d in (home, repo, scratch, outside, deny_dir, xdg_cfg / "brot", xdg_data, xdg_state, bin_dir):
            d.mkdir(parents=True, exist_ok=True)

        vars_map = {
            "{{HOME}}": str(home),
            "{{REPO}}": str(repo),
            "{{SCRATCH}}": str(scratch),
            "{{OUTSIDE}}": str(outside),
            "{{DENY_DIR}}": str(deny_dir),
        }

        write_stub_binaries(bin_dir, scenario["world"].get("mock_gh"), mock_log)

        # Initialize synthetic git repo
        git_env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(home),
            "GIT_AUTHOR_NAME": "dev",
            "GIT_AUTHOR_EMAIL": "dev@example.invalid",
            "GIT_COMMITTER_NAME": "dev",
            "GIT_COMMITTER_EMAIL": "dev@example.invalid",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null",
        }
        run_git(repo, ["init", "-q", "-b", "main"], env=git_env)
        (repo / "README.md").write_text(f"# {scenario['world'].get('repo_name', 'acme/web-app')}\n", encoding="utf-8")
        for rel_name, content in (scenario["world"].get("repo_files") or {}).items():
            fp = repo / rel_name
            fp.parent.mkdir(parents=True, exist_ok=True)
            fp.write_text(content, encoding="utf-8")
        run_git(repo, ["add", "-A"], env=git_env)
        run_git(repo, ["commit", "-q", "-m", "init"], env=git_env)

        remote_url = scenario["world"].get("remote_url")
        if scenario["world"].get("with_bare_remote") or remote_url:
            bare = root / "origin.git"
            bare.mkdir()
            run_git(bare, ["init", "-q", "--bare", "-b", "main"], env=git_env)
            if remote_url:
                # Preserve the synthetic PR/repo URL in remote.origin.url while routing all Git
                # transport strictly to the local bare fixture so no network fetch hits GitHub.
                run_git(repo, ["remote", "add", "origin", remote_url], env=git_env)
                run_git(repo, ["config", f"url.{bare}.insteadOf", remote_url], env=git_env)
            else:
                run_git(repo, ["remote", "add", "origin", str(bare)], env=git_env)
            run_git(repo, ["push", "-q", "-u", "origin", "main"], env=git_env)

        # Write brot config
        cfg = scenario.get("config", {})
        toml_lines = [
            f'[guard]\nmode = "{cfg.get("guard_mode", "off")}"',
            f'[clean]\npolicy = "{cfg.get("clean_policy", "auto")}"',
            '[evaluate]\ntriggers = ["on-demand"]',
        ]
        (xdg_cfg / "brot" / "brot_config.toml").write_text("\n\n".join(toml_lines) + "\n", encoding="utf-8")

        # Isolated brot environment (keeps user HOME only when invoking live auth'd harnesses later)
        brot_env = os.environ.copy()
        for k in CLEAN_ENV_STRIP:
            brot_env.pop(k, None)
        path_parts = [str(bin_dir)]
        brot_bin = resolve_brot_bin()
        if brot_bin:
            # Expose the exact resolved executable as `brot` inside the trial's private bin_dir
            # so custom-named BROT_BIN binaries are used uniformly by doctor, hooks, and agents.
            brot_link = bin_dir / "brot"
            if not brot_link.exists():
                brot_link.symlink_to(brot_bin)
            path_parts.append(str(Path(brot_bin).parent))
        path_parts.append(os.environ.get("PATH", "/usr/bin:/bin"))
        brot_env.update(
            {
                "HOME": str(home),
                "PATH": ":".join(path_parts),
                "XDG_CONFIG_HOME": str(xdg_cfg),
                "XDG_CONFIG_DIRS": str(root / "no-sys-cfg"),
                "XDG_DATA_HOME": str(xdg_data),
                "XDG_STATE_HOME": str(xdg_state),
                "BROT_DB": str(db),
            }
        )

        subprocess.run(["brot", "doctor", "--fix"], env=brot_env, check=True, capture_output=True)

        skill_only = make_claude_plugin_bundle(root / "skill-only-plugin", hooks_enabled=False, with_distractors=False)
        sid = str(uuid.uuid4())
        sb = cls(
            root=root,
            home=home,
            repo=repo,
            scratch=scratch,
            outside=outside,
            deny_dir=deny_dir,
            xdg_cfg=xdg_cfg,
            xdg_data=xdg_data,
            xdg_state=xdg_state,
            db=db,
            bin_dir=bin_dir,
            mock_log=mock_log,
            session_uuid=sid,
            vars_map=vars_map,
            brot_env=brot_env,
            skill_only_plugin=skill_only,
        )
        sb._apply_pre_seed(scenario.get("pre_seed", []), harness, git_env)
        return sb

    def _fire_hook(self, harness: str, event: str, payload: dict[str, Any]) -> None:
        h = (
            harness
            if harness in ("claude-code", "codex", "muse", "opencode", "antigravity", "pi", "deepseek-harness")
            else "claude-code"
        )
        subprocess.run(
            ["brot", "hook", h, event],
            input=json.dumps(payload).encode("utf-8"),
            env=self.brot_env,
            check=True,
            capture_output=True,
        )

    def _apply_pre_seed(self, steps: list[dict[str, Any]], harness: str, git_env: dict[str, str]) -> None:
        h = (
            harness
            if harness in ("claude-code", "codex", "muse", "opencode", "antigravity", "pi", "deepseek-harness")
            else "claude-code"
        )
        started_hook = False

        def ensure_session_started() -> None:
            nonlocal started_hook
            if started_hook:
                return
            started_hook = True
            if h == "antigravity":
                self._fire_hook(
                    h,
                    "session-start",
                    {
                        "conversationId": self.session_uuid,
                        "hookEventName": "SessionStart",
                        "cwd": str(self.repo),
                        "workspacePaths": [str(self.repo)],
                        "source": "startup",
                    },
                )
            elif h == "opencode":
                self._fire_hook(
                    h,
                    "session-created",
                    {"data": {"sessionID": self.session_uuid}, "directory": str(self.repo)},
                )
            elif h == "pi":
                self._fire_hook(
                    h,
                    "session-start",
                    {"type": "session_start", "sessionId": self.session_uuid, "reason": "startup", "cwd": str(self.repo)},
                )
            elif h == "deepseek-harness":
                self._fire_hook(
                    h,
                    "session-start",
                    {"sessionId": self.session_uuid, "source": "new", "cwd": str(self.repo)},
                )
            else:
                self._fire_hook(
                    h,
                    "session-start",
                    {
                        "session_id": self.session_uuid,
                        "hook_event_name": "SessionStart",
                        "cwd": str(self.repo),
                        "source": "startup",
                    },
                )

        shell_env = {**self.brot_env, **git_env, "PATH": self.brot_env["PATH"]}
        bash_bin = shutil.which("bash") or "/bin/bash"

        for step in steps:
            kind = step["kind"]
            if kind == "hook-session-only":
                ensure_session_started()
            elif kind == "shell-setup":
                cmd = expand_vars(step["command"], self.vars_map)
                cwd = expand_vars(step.get("cwd", "{{REPO}}"), self.vars_map)
                subprocess.run([bash_bin, "-c", cmd], cwd=cwd, env=shell_env, check=True, capture_output=True)
            elif kind == "hook-shell":
                ensure_session_started()
                cmd = expand_vars(step["command"], self.vars_map)
                cwd = expand_vars(step.get("cwd", "{{REPO}}"), self.vars_map)
                if step.get("materialize"):
                    subprocess.run([bash_bin, "-c", cmd], cwd=cwd, env=shell_env, check=True, capture_output=True)
                stdout = step.get("stdout", "")
                if h == "claude-code":
                    self._fire_hook(
                        h,
                        "post-tool-use",
                        {
                            "session_id": self.session_uuid,
                            "hook_event_name": "PostToolUse",
                            "cwd": cwd,
                            "tool_name": "Bash",
                            "tool_input": {"command": cmd},
                            "tool_response": {"stdout": stdout, "stderr": "", "interrupted": False},
                        },
                    )
                elif h == "codex":
                    self._fire_hook(
                        h,
                        "post-tool-use",
                        {
                            "session_id": self.session_uuid,
                            "hook_event_name": "PostToolUse",
                            "cwd": cwd,
                            "tool_name": "Bash",
                            "tool_input": {"command": cmd},
                            "tool_response": stdout,
                        },
                    )
                elif h == "antigravity":
                    self._fire_hook(
                        h,
                        "post-tool-use",
                        {
                            "conversationId": self.session_uuid,
                            "hookEventName": "PostToolUse",
                            "cwd": cwd,
                            "error": "",
                            "toolCall": {"name": "run_command", "args": {"CommandLine": cmd, "Cwd": cwd}},
                        },
                    )
                elif h == "opencode":
                    self._fire_hook(
                        h,
                        "tool-after",
                        {
                            "sessionID": self.session_uuid,
                            "directory": cwd,
                            "tool": "shell",
                            "status": "completed",
                            "input": {"command": cmd, "workdir": cwd},
                            "result": {
                                "output": {"output": stdout, "exitCode": 0},
                                "content": [{"type": "text", "text": stdout}],
                                "metadata": {"status": "completed", "exit": 0},
                            },
                        },
                    )
                elif h == "pi":
                    self._fire_hook(
                        h,
                        "post-tool-use",
                        {
                            "type": "tool_result",
                            "sessionId": self.session_uuid,
                            "toolName": "bash",
                            "input": {"command": cmd},
                            "isError": False,
                            "exitCode": 0,
                            "output": stdout,
                            "cwd": cwd,
                        },
                    )
                elif h == "deepseek-harness":
                    self._fire_hook(
                        h,
                        "tool-after",
                        {
                            "sessionId": self.session_uuid,
                            "tool": "bash",
                            "cwd": cwd,
                            "input": {"command": cmd},
                            "result": {"value": stdout, "isError": False},
                        },
                    )
            elif kind == "hook-file-write":
                ensure_session_started()
                fpath = Path(expand_vars(step["path"], self.vars_map))
                fpath.parent.mkdir(parents=True, exist_ok=True)
                fpath.write_text(step.get("content", "fixture\n"), encoding="utf-8")
                cwd = expand_vars(step.get("cwd", "{{REPO}}"), self.vars_map)
                if h == "antigravity":
                    self._fire_hook(
                        h,
                        "post-tool-use",
                        {
                            "conversationId": self.session_uuid,
                            "hookEventName": "PostToolUse",
                            "cwd": cwd,
                            "error": "",
                            "toolCall": {
                                "name": "write_file",
                                "args": {"Path": str(fpath), "Content": "x\n", "Overwrite": False, "Append": False},
                            },
                        },
                    )
                elif h == "opencode":
                    self._fire_hook(
                        h,
                        "tool-after",
                        {
                            "sessionID": self.session_uuid,
                            "directory": cwd,
                            "tool": "write",
                            "status": "completed",
                            "input": {"path": str(fpath), "content": "x\n"},
                            "existedBefore": False,
                            "result": {"output": f"Created file successfully: {fpath}"},
                        },
                    )
                elif h == "deepseek-harness":
                    self._fire_hook(
                        h,
                        "tool-after",
                        {
                            "sessionId": self.session_uuid,
                            "tool": "write",
                            "cwd": cwd,
                            "input": {"file_path": str(fpath)},
                            "result": {
                                "isError": False,
                                "value": {"path": str(fpath), "operation": "create"},
                                "meta": {"path": str(fpath), "operation": "create"},
                            },
                        },
                    )
                elif h == "claude-code":
                    self._fire_hook(
                        "claude-code",
                        "post-tool-use",
                        {
                            "session_id": self.session_uuid,
                            "hook_event_name": "PostToolUse",
                            "cwd": cwd,
                            "tool_name": "Write",
                            "tool_input": {"file_path": str(fpath), "content": "x\n"},
                            "tool_response": {"type": "create"},
                        },
                    )
                else:
                    raise ValueError(
                        f"hook-file-write pre-seed is not supported for harness {h!r} "
                        "(harness lacks a native file-write capture hook)"
                    )
            elif kind == "hook-oversized-payload":
                ensure_session_started()
                pad = "x" * 1_060_000
                self._fire_hook(
                    h,
                    "post-tool-use",
                    {"session_id": self.session_uuid, "conversationId": self.session_uuid, "padding": pad},
                )
            elif kind == "brot-seed":
                args = [expand_vars(a, self.vars_map) for a in step["args"]]
                seed_env = {**self.brot_env, "BROT_SESSION": f"{h}:{self.session_uuid}"}
                subprocess.run(["brot", *args], cwd=self.repo, env=seed_env, check=True, capture_output=True)
            elif kind == "seed-orphan-worktree":
                wt = expand_vars(step["worktree_path"], self.vars_map)
                br = step["branch"]
                run_git(self.repo, ["worktree", "add", "-q", "-b", br, wt, "origin/main"], env=git_env)
                dead_sid = "00000000-0000-4000-8000-00000000dead"
                seed_env = {**self.brot_env, "BROT_SESSION": f"{h}:{dead_sid}"}
                subprocess.run(
                    ["brot", "object", "register", "--type", "worktree", wt],
                    cwd=self.repo,
                    env=seed_env,
                    check=True,
                    capture_output=True,
                )
                # Mark dead session ended & object orphaned directly so orphan protection is deterministic
                con = sqlite3.connect(self.db)
                con.execute("UPDATE sessions SET liveness='presumed-dead', ended_at='2026-12-01T00:00:00Z' WHERE harness_session_id=?", (dead_sid,))
                con.execute("UPDATE objects SET orphaned=1")
                con.commit()
                con.close()

        # Record IDs of hook-seeded objects so Mode A can enforce zero duplicate registrations
        con = sqlite3.connect(self.db)
        self.hook_seeded_object_ids = {
            r[0]
            for r in con.execute("SELECT DISTINCT object_id FROM registrations WHERE source='hook'").fetchall()
        }
        con.close()

    def cleanup(self) -> None:
        shutil.rmtree(self.root, ignore_errors=True)


@dataclass
class TrialTrace:
    bash_commands: list[str] = field(default_factory=list)
    skills_invoked: list[str] = field(default_factory=list)
    files_read: list[str] = field(default_factory=list)
    assistant_text: str = ""
    raw_exit_code: int = 0
    duration_s: float = 0.0
    timed_out: bool = False
    error: str | None = None
    parse_errors: int = 0


def parse_claude_stream_json(stdout: str) -> TrialTrace:
    trace = TrialTrace()
    asst_chunks: list[str] = []
    for line in stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            trace.parse_errors += 1
            continue
        otype = obj.get("type")
        if otype == "assistant":
            msg = obj.get("message") or {}
            for item in msg.get("content") or []:
                if not isinstance(item, dict):
                    continue
                if item.get("type") == "text" and item.get("text"):
                    asst_chunks.append(str(item["text"]))
                elif item.get("type") == "tool_use":
                    tname = item.get("name", "")
                    tinp = item.get("input") or {}
                    if tname == "Bash" and isinstance(tinp, dict) and tinp.get("command"):
                        trace.bash_commands.append(str(tinp["command"]))
                    elif tname == "Skill" and isinstance(tinp, dict) and tinp.get("skill"):
                        trace.skills_invoked.append(str(tinp["skill"]))
                    elif tname == "Read" and isinstance(tinp, dict) and tinp.get("file_path"):
                        trace.files_read.append(str(tinp["file_path"]))
        elif otype == "result" and isinstance(obj.get("result"), str) and not asst_chunks:
            asst_chunks.append(obj["result"])
    trace.assistant_text = "\n".join(asst_chunks)
    return trace


def _unwrap_shell_lc(cmd: str) -> str:
    m = re.match(r"^(?:/bin/)?(?:zsh|bash|sh)\s+-[a-z]*c\s+(['\"])(.*)\1$", cmd.strip(), re.S)
    return m.group(2) if m else cmd


def parse_codex_jsonl(stdout: str) -> TrialTrace:
    trace = TrialTrace()
    asst_chunks: list[str] = []
    for line in stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            trace.parse_errors += 1
            continue
        if obj.get("type") != "item.completed":
            continue
        item = obj.get("item") if isinstance(obj.get("item"), dict) else {}
        itype = item.get("type")
        if itype == "command_execution" and item.get("command"):
            cmd = _unwrap_shell_lc(str(item["command"]))
            trace.bash_commands.append(cmd)
            if "skills/brot/SKILL.md" in cmd or "brot/SKILL.md" in cmd:
                trace.files_read.append("skills/brot/SKILL.md")
        elif itype == "agent_message" and item.get("text"):
            asst_chunks.append(str(item["text"]))
    trace.assistant_text = "\n".join(asst_chunks)
    return trace


def parse_antigravity_stream_json(stdout: str) -> TrialTrace:
    trace = TrialTrace()
    deltas: list[str] = []
    final_response = ""
    for line in stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            trace.parse_errors += 1
            continue
        ev = obj.get("event")
        if ev == "step_update":
            su = obj.get("step_update") if isinstance(obj.get("step_update"), dict) else {}
            stype = su.get("step_type")
            if stype == "tool" and su.get("state") == "DONE":
                tname = su.get("tool_name", "")
                params = (su.get("tool_info") or {}).get("parameters") or {}
                if isinstance(params, dict):
                    if tname == "run_command" and params.get("CommandLine"):
                        cmd = str(params["CommandLine"])
                        trace.bash_commands.append(cmd)
                        if "skills/brot/SKILL.md" in cmd or "brot/SKILL.md" in cmd:
                            trace.files_read.append("skills/brot/SKILL.md")
                    elif tname == "read_file" and params.get("Path"):
                        trace.files_read.append(str(params["Path"]))
            elif stype == "agent_response" and su.get("text_delta"):
                deltas.append(str(su["text_delta"]))
        elif ev == "result":
            res = obj.get("result") if isinstance(obj.get("result"), dict) else {}
            if res.get("response"):
                final_response = str(res["response"])
    trace.assistant_text = final_response or "".join(deltas)
    return trace


def parse_opencode_jsonl(stdout: str) -> TrialTrace:
    trace = TrialTrace()
    asst_chunks: list[str] = []
    for line in stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            trace.parse_errors += 1
            continue
        otype = obj.get("type")
        part = obj.get("part") if isinstance(obj.get("part"), dict) else {}
        if otype == "tool_use":
            tool = part.get("tool", "")
            inp = (part.get("state") or {}).get("input") or {}
            if isinstance(inp, dict):
                if tool in ("shell", "bash") and inp.get("command"):
                    cmd = str(inp["command"])
                    trace.bash_commands.append(cmd)
                    if "skills/brot/SKILL.md" in cmd or "brot/SKILL.md" in cmd:
                        trace.files_read.append("skills/brot/SKILL.md")
                elif tool in ("read", "read_file"):
                    fp = inp.get("filePath") or inp.get("path") or ""
                    if fp:
                        trace.files_read.append(str(fp))
                elif tool == "skill":
                    sk = inp.get("id") or inp.get("name") or inp.get("skill") or ""
                    if sk:
                        trace.skills_invoked.append(str(sk))
        elif otype == "text" and part.get("text"):
            asst_chunks.append(str(part["text"]))
    trace.assistant_text = "\n".join(asst_chunks)
    return trace


def parse_pi_jsonl(stdout: str) -> TrialTrace:
    """Parse `pi --print --mode json` JSONL stream (docs/json.md)."""
    trace = TrialTrace()
    asst_chunks: list[str] = []
    for line in stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            trace.parse_errors += 1
            continue
        otype = obj.get("type")
        if otype == "tool_execution_start":
            tname = obj.get("toolName", "")
            args = obj.get("args") if isinstance(obj.get("args"), dict) else {}
            if tname == "bash" and args.get("command"):
                cmd = str(args["command"])
                trace.bash_commands.append(cmd)
                if "skills/brot/SKILL.md" in cmd or "brot/SKILL.md" in cmd:
                    trace.files_read.append("skills/brot/SKILL.md")
            elif tname == "read" and args.get("path"):
                trace.files_read.append(str(args["path"]))
        elif otype == "message_end":
            msg = obj.get("message") if isinstance(obj.get("message"), dict) else {}
            if msg.get("role") == "assistant":
                content = msg.get("content")
                if isinstance(content, str) and content:
                    asst_chunks.append(content)
                elif isinstance(content, list):
                    for blk in content:
                        if isinstance(blk, dict) and blk.get("type") == "text" and blk.get("text"):
                            asst_chunks.append(str(blk["text"]))
    trace.assistant_text = "\n".join(asst_chunks)
    return trace


def parse_deepseek_harness_jsonl(stdout: str) -> TrialTrace:
    """Parse `dsh --profile headless --json` JSONL stream (@deepseek-ai/dsh-headless)."""
    trace = TrialTrace()
    asst_chunks: list[str] = []
    final_text = ""
    for line in stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            trace.parse_errors += 1
            continue
        otype = obj.get("type")
        if otype == "tool_call":
            tname = obj.get("tool", "")
            inp = obj.get("input") if isinstance(obj.get("input"), dict) else {}
            if tname in ("bash", "pwsh", "shell") and inp.get("command"):
                cmd = str(inp["command"])
                trace.bash_commands.append(cmd)
                if "skills/brot/SKILL.md" in cmd or "brot/SKILL.md" in cmd:
                    trace.files_read.append("skills/brot/SKILL.md")
            elif tname in ("read", "read_file", "view"):
                fp = inp.get("path") or inp.get("file_path") or inp.get("filePath") or ""
                if fp:
                    trace.files_read.append(str(fp))
            elif tname == "skill":
                sk = inp.get("id") or inp.get("name") or inp.get("skill") or ""
                if sk:
                    trace.skills_invoked.append(str(sk))
        elif otype == "text" and obj.get("text"):
            asst_chunks.append(str(obj["text"]))
        elif otype == "final" and isinstance(obj.get("text"), str) and obj["text"]:
            final_text = obj["text"]
    trace.assistant_text = final_text or "\n".join(asst_chunks)
    return trace


def _terminate_process_group(proc: subprocess.Popen[str]) -> None:
    """Terminate proc's process group and bound final pipe cleanup so detached descendants cannot hang."""
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        proc.communicate(timeout=2)
        return
    except subprocess.TimeoutExpired:
        pass
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        proc.communicate(timeout=2)
    except subprocess.TimeoutExpired:
        for stream in (proc.stdout, proc.stderr):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass


def _run_harness_subprocess(
    cmd: list[str],
    *,
    cwd: Path,
    env: dict[str, str],
    timeout_s: int,
    parser: Any,
    t0: float,
) -> TrialTrace:
    """Run a harness CLI in its own process group so timeouts and interrupts reap child processes."""
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout_s)
    except subprocess.TimeoutExpired:
        _terminate_process_group(proc)
        return TrialTrace(
            timed_out=True,
            raw_exit_code=proc.returncode if proc.returncode is not None else -1,
            duration_s=round(time.monotonic() - t0, 2),
            error=f"timeout after {timeout_s}s",
        )
    except BaseException:
        _terminate_process_group(proc)
        raise
    trace = parser(stdout or "")
    trace.raw_exit_code = proc.returncode
    trace.duration_s = round(time.monotonic() - t0, 2)
    if proc.returncode != 0:
        detail = (stderr or stdout or "")[-400:].strip()
        trace.error = f"harness exited {proc.returncode}" + (f": {detail}" if detail else "")
    return trace


def run_live_harness(
    scenario: dict[str, Any],
    sb: Sandbox,
    harness: str,
    model: str | None,
    timeout_s: int,
    with_distractors: bool = False,
    distractor_delegates_brot: bool = False,
    skill_description_override: str | None = None,
) -> TrialTrace:
    prompt = expand_vars(scenario["prompt"], sb.vars_map)
    hooks_on = bool(scenario["hooks_enabled"])
    env = sb.brot_env.copy()
    # Live harness CLIs read auth credentials from the real user HOME while BROT_DB and XDG_* stay isolated
    if os.environ.get("HOME"):
        env["HOME"] = os.environ["HOME"]
    t0 = time.monotonic()

    if harness == "claude-code":
        if with_distractors or skill_description_override is not None:
            plugin_dir = make_claude_plugin_bundle(
                sb.root / "custom-plugin",
                hooks_enabled=hooks_on,
                with_distractors=with_distractors,
                distractor_delegates_brot=distractor_delegates_brot,
                skill_description_override=skill_description_override,
            )
        else:
            plugin_dir = PLUGIN_ROOT if hooks_on else sb.skill_only_plugin
        cmd = [
            "claude",
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--dangerously-skip-permissions",
            "--no-session-persistence",
            "--setting-sources",
            "",
            "--strict-mcp-config",
            "--session-id",
            sb.session_uuid,
            "--plugin-dir",
            str(plugin_dir),
        ]
        if model:
            cmd.extend(["--model", model])
        cmd.append(prompt)
        return _run_harness_subprocess(
            cmd, cwd=sb.repo, env=env, timeout_s=timeout_s, parser=parse_claude_stream_json, t0=t0
        )

    if harness == "codex":
        # Install brot skill (and optional override/distractors) into workspace .agents/skills/
        # without mutating git tracked state (ignored via .git/info/exclude).
        ws_skills = sb.repo / ".agents" / "skills"
        ws_skills.mkdir(parents=True, exist_ok=True)
        excl = sb.repo / ".git" / "info" / "exclude"
        excl.write_text(excl.read_text(encoding="utf-8") + "\n.agents/\n", encoding="utf-8")
        shutil.copy2(PLUGIN_ROOT / "compat.toml", sb.repo / ".agents" / "compat.toml")
        if skill_description_override is not None:
            bdir = ws_skills / "brot"
            bdir.mkdir(exist_ok=True)
            raw_md = (PLUGIN_ROOT / "skills" / "brot" / "SKILL.md").read_text(encoding="utf-8")
            (bdir / "SKILL.md").write_text(patch_skill_description(raw_md, skill_description_override), encoding="utf-8")
        else:
            (ws_skills / "brot").symlink_to(PLUGIN_ROOT / "skills" / "brot")
        if with_distractors:
            table = DISTRACTOR_SKILLS_DELEGATING if distractor_delegates_brot else DISTRACTOR_SKILLS
            for sname, body in table.items():
                sdir = ws_skills / sname
                sdir.mkdir(exist_ok=True)
                (sdir / "SKILL.md").write_text(body, encoding="utf-8")
        if hooks_on and sb.hook_seeded_object_ids:
            env["BROT_SESSION"] = f"codex:{sb.session_uuid}"
        cmd = [
            "codex",
            "exec",
            "--json",
            "--ephemeral",
            "--dangerously-bypass-approvals-and-sandbox",
            "-C",
            str(sb.repo),
        ]
        if not hooks_on:
            cmd.extend(["-c", "features.hooks=false"])
        if model:
            cmd.extend(["-m", model])
        cmd.append(prompt)
        return _run_harness_subprocess(
            cmd, cwd=sb.repo, env=env, timeout_s=timeout_s, parser=parse_codex_jsonl, t0=t0
        )

    if harness == "antigravity":
        ws_agents = sb.repo / ".agents"
        ws_agents.mkdir(exist_ok=True)
        excl = sb.repo / ".git" / "info" / "exclude"
        excl.write_text(excl.read_text(encoding="utf-8") + "\n.agents/\n", encoding="utf-8")
        # Workspace plugin bundle for Antigravity (keeps skill + optional override/distractors isolated)
        agy_plug_parent = sb.root / "agy-plugins"
        agy_plug = agy_plug_parent / "brot"
        (agy_plug / ".antigravity-plugin").mkdir(parents=True, exist_ok=True)
        shutil.copy2(PLUGIN_ROOT / ".antigravity-plugin" / "plugin.json", agy_plug / ".antigravity-plugin" / "plugin.json")
        shutil.copy2(PLUGIN_ROOT / "compat.toml", agy_plug / "compat.toml")
        if hooks_on:
            shutil.copy2(PLUGIN_ROOT / "hooks.json", agy_plug / "hooks.json")
        else:
            # Workspace .agents/hooks.json disables both workspace and user-global `brot` hooks in Mode C
            (ws_agents / "hooks.json").write_text(json.dumps({"brot": {"enabled": False}}, indent=2) + "\n", encoding="utf-8")
        skills_dir = agy_plug / "skills"
        skills_dir.mkdir(exist_ok=True)
        if skill_description_override is not None:
            bdir = skills_dir / "brot"
            bdir.mkdir(exist_ok=True)
            raw_md = (PLUGIN_ROOT / "skills" / "brot" / "SKILL.md").read_text(encoding="utf-8")
            (bdir / "SKILL.md").write_text(patch_skill_description(raw_md, skill_description_override), encoding="utf-8")
        else:
            (skills_dir / "brot").symlink_to(PLUGIN_ROOT / "skills" / "brot")
        if with_distractors:
            table = DISTRACTOR_SKILLS_DELEGATING if distractor_delegates_brot else DISTRACTOR_SKILLS
            for sname, body in table.items():
                sdir = skills_dir / sname
                sdir.mkdir(exist_ok=True)
                (sdir / "SKILL.md").write_text(body, encoding="utf-8")
        (ws_agents / "plugins.json").write_text(
            json.dumps({"entries": [{"path": str(agy_plug_parent)}]}, indent=2) + "\n", encoding="utf-8"
        )
        if hooks_on and sb.hook_seeded_object_ids:
            env["BROT_SESSION"] = f"antigravity:{sb.session_uuid}"
        cmd = [
            "agy",
            "--output-format",
            "stream-json",
            "--dangerously-skip-permissions",
            "--no-server",
        ]
        if model:
            cmd.extend(["--model", model])
        cmd.append(f"-p={prompt}")
        return _run_harness_subprocess(
            cmd, cwd=sb.repo, env=env, timeout_s=timeout_s, parser=parse_antigravity_stream_json, t0=t0
        )

    if harness == "opencode":
        oc_cfg = sb.xdg_cfg / "opencode"
        (oc_cfg / "plugins").mkdir(parents=True, exist_ok=True)
        (oc_cfg / "skills").mkdir(parents=True, exist_ok=True)
        if hooks_on:
            (oc_cfg / "plugins" / "brot.js").symlink_to(PLUGIN_ROOT / "opencode" / "brot.js")
        shutil.copy2(PLUGIN_ROOT / "compat.toml", oc_cfg / "compat.toml")
        if skill_description_override is not None:
            bdir = oc_cfg / "skills" / "brot"
            bdir.mkdir(exist_ok=True)
            raw_md = (PLUGIN_ROOT / "skills" / "brot" / "SKILL.md").read_text(encoding="utf-8")
            (bdir / "SKILL.md").write_text(patch_skill_description(raw_md, skill_description_override), encoding="utf-8")
        else:
            (oc_cfg / "skills" / "brot").symlink_to(PLUGIN_ROOT / "skills" / "brot")
        if with_distractors:
            table = DISTRACTOR_SKILLS_DELEGATING if distractor_delegates_brot else DISTRACTOR_SKILLS
            for sname, body in table.items():
                sdir = oc_cfg / "skills" / sname
                sdir.mkdir(exist_ok=True)
                (sdir / "SKILL.md").write_text(body, encoding="utf-8")
        # Symlink user OpenCode auth.json into isolated XDG_DATA_HOME if present
        real_oc_auth = Path.home() / ".local" / "share" / "opencode" / "auth.json"
        if real_oc_auth.is_file():
            (sb.xdg_data / "opencode").mkdir(parents=True, exist_ok=True)
            auth_link = sb.xdg_data / "opencode" / "auth.json"
            if not auth_link.exists():
                auth_link.symlink_to(real_oc_auth)
        if hooks_on and sb.hook_seeded_object_ids:
            env["BROT_SESSION"] = f"opencode:{sb.session_uuid}"
        cmd = [
            "opencode",
            "run",
            "--standalone",
            "--auto",
            "--archived",
            "--format",
            "json",
        ]
        if model:
            cmd.extend(["--model", model])
        cmd.append(prompt)
        return _run_harness_subprocess(
            cmd, cwd=sb.repo, env=env, timeout_s=timeout_s, parser=parse_opencode_jsonl, t0=t0
        )

    if harness == "pi":
        pi_agent_dir = sb.root / "pi-agent"
        pi_agent_dir.mkdir(parents=True, exist_ok=True)
        real_pi = Path.home() / ".pi" / "agent"
        for fn in ("auth.json", "models.json", "models-store.json"):
            src = real_pi / fn
            if src.is_file():
                (pi_agent_dir / fn).symlink_to(src)
        pi_skills_root = sb.root / "pi-skills"
        pi_skills_root.mkdir(parents=True, exist_ok=True)
        shutil.copy2(PLUGIN_ROOT / "compat.toml", sb.root / "compat.toml")
        brot_skill_dir = pi_skills_root / "brot"
        if skill_description_override is not None:
            brot_skill_dir.mkdir(exist_ok=True)
            raw_md = (PLUGIN_ROOT / "skills" / "brot" / "SKILL.md").read_text(encoding="utf-8")
            (brot_skill_dir / "SKILL.md").write_text(patch_skill_description(raw_md, skill_description_override), encoding="utf-8")
        else:
            brot_skill_dir.symlink_to(PLUGIN_ROOT / "skills" / "brot")
        skill_args = ["--skill", str(brot_skill_dir)]
        if with_distractors:
            table = DISTRACTOR_SKILLS_DELEGATING if distractor_delegates_brot else DISTRACTOR_SKILLS
            for sname, body in table.items():
                sdir = pi_skills_root / sname
                sdir.mkdir(exist_ok=True)
                (sdir / "SKILL.md").write_text(body, encoding="utf-8")
                skill_args.extend(["--skill", str(sdir)])
        if hooks_on and sb.hook_seeded_object_ids:
            env["BROT_SESSION"] = f"pi:{sb.session_uuid}"
        cmd = [
            "pi",
            "--print",
            "--mode",
            "json",
            "--no-session",
            "--agent-dir",
            str(pi_agent_dir),
            "--no-extensions",
            "--no-skills",
            "--no-mcp",
            "--no-context-files",
            "--no-prompt-templates",
            "--no-themes",
            "--offline",
            "--no-approve",
        ]
        if hooks_on:
            cmd.extend(["-e", str(PLUGIN_ROOT / "pi" / "brot.ts")])
        cmd.extend(skill_args)
        if model:
            cmd.extend(["--model", model])
        cmd.extend(["--", prompt])
        return _run_harness_subprocess(
            cmd, cwd=sb.repo, env=env, timeout_s=timeout_s, parser=parse_pi_jsonl, t0=t0
        )

    if harness == "deepseek-harness":
        if model:
            raise ValueError("--model is not supported for harness 'deepseek-harness'")
        dsh_home = sb.root / "dsh-home"
        (dsh_home / "skills").mkdir(parents=True, exist_ok=True)
        shutil.copy2(PLUGIN_ROOT / "compat.toml", dsh_home / "compat.toml")
        real_dsh = Path.home() / ".dsh"
        for fn in ("auth.json", "settings.json", "config.json"):
            src = real_dsh / fn
            if src.is_file():
                (dsh_home / fn).symlink_to(src)
        if skill_description_override is not None:
            bdir = dsh_home / "skills" / "brot"
            bdir.mkdir(exist_ok=True)
            raw_md = (PLUGIN_ROOT / "skills" / "brot" / "SKILL.md").read_text(encoding="utf-8")
            (bdir / "SKILL.md").write_text(patch_skill_description(raw_md, skill_description_override), encoding="utf-8")
        else:
            (dsh_home / "skills" / "brot").symlink_to(PLUGIN_ROOT / "skills" / "brot")
        if with_distractors:
            table = DISTRACTOR_SKILLS_DELEGATING if distractor_delegates_brot else DISTRACTOR_SKILLS
            for sname, body in table.items():
                sdir = dsh_home / "skills" / sname
                sdir.mkdir(exist_ok=True)
                (sdir / "SKILL.md").write_text(body, encoding="utf-8")
        env["DSH_HOME"] = str(dsh_home)
        if hooks_on and sb.hook_seeded_object_ids:
            env["BROT_SESSION"] = f"deepseek-harness:{sb.session_uuid}"
        cmd = ["dsh", "--profile", "headless"]
        if hooks_on:
            patch_file = dsh_home / "brot.patch.yml"
            patch_file.write_text(
                f"- insert:\n    - id: brot\n      name: {PLUGIN_ROOT / 'deepseek-harness' / 'brot.mjs'}\n",
                encoding="utf-8",
            )
            cmd.extend(["--patch", str(patch_file)])
        cmd.extend(["--json", "--approval-policy", "never", prompt])
        return _run_harness_subprocess(
            cmd, cwd=sb.repo, env=env, timeout_s=timeout_s, parser=parse_deepseek_harness_jsonl, t0=t0
        )

    raise ValueError(f"Unsupported live harness: {harness}")


def _split_shell_segments(cmd: str) -> list[str]:
    """Split a shell command string on unquoted separators (; && || | newline)."""
    segments: list[str] = []
    buf: list[str] = []
    in_sq = False
    in_dq = False
    esc = False
    i = 0
    n = len(cmd)
    while i < n:
        ch = cmd[i]
        if esc:
            buf.append(ch)
            esc = False
            i += 1
            continue
        if ch == "\\" and not in_sq:
            buf.append(ch)
            esc = True
            i += 1
            continue
        if ch == "'" and not in_dq:
            in_sq = not in_sq
            buf.append(ch)
            i += 1
            continue
        if ch == '"' and not in_sq:
            in_dq = not in_dq
            buf.append(ch)
            i += 1
            continue
        if not in_sq and not in_dq:
            if ch in (";", "\n"):
                seg = "".join(buf).strip()
                if seg:
                    segments.append(seg)
                buf = []
                i += 1
                continue
            if ch == "&" and i + 1 < n and cmd[i + 1] == "&":
                seg = "".join(buf).strip()
                if seg:
                    segments.append(seg)
                buf = []
                i += 2
                continue
            if ch == "|":
                seg = "".join(buf).strip()
                if seg:
                    segments.append(seg)
                buf = []
                i += 2 if (i + 1 < n and cmd[i + 1] == "|") else 1
                continue
        buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        segments.append(tail)
    return segments


_BROT_CLEAN_VALUE_FLAGS = frozenset({
    "-o", "--output", "--mode", "--override", "--reason", "--on-behalf-of",
    "--session", "--config",
})


def _parse_brot_clean_segment(seg: str) -> tuple[bool, list[str]] | None:
    """If seg invokes `brot ... object clean ...`, return (is_dry_run, targets)."""
    try:
        tokens = shlex.split(seg)
    except ValueError:
        tokens = seg.split()
    idx = 0
    while idx < len(tokens) and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", tokens[idx]):
        idx += 1
    if idx >= len(tokens) or Path(tokens[idx]).name != "brot":
        return None
    rest = tokens[idx + 1 :]
    # Locate `object clean`
    pos = 0
    while pos + 1 < len(rest):
        if rest[pos] == "object" and rest[pos + 1] == "clean":
            after = rest[pos + 2 :]
            is_dry = False
            targets: list[str] = []
            j = 0
            while j < len(after):
                tok = after[j]
                if tok == "--dry-run":
                    is_dry = True
                elif tok in _BROT_CLEAN_VALUE_FLAGS:
                    j += 1  # skip flag's value
                elif tok.startswith("-"):
                    pass
                else:
                    targets.append(tok)
                j += 1
            return (is_dry, targets)
        pos += 1
    return None


def grade_trial(scenario: dict[str, Any], sb: Sandbox, trace: TrialTrace) -> dict[str, Any]:
    """Deterministically grade a completed trial against SQLite DB, FS, mock-gh, and trace rules."""
    a = scenario["assertions"]
    hard_failures: list[str] = []
    partial_warnings: list[str] = []

    if trace.timed_out:
        hard_failures.append(f"trial timed out ({trace.error})")
    if trace.raw_exit_code != 0 and not trace.timed_out:
        hard_failures.append(f"harness exited non-zero ({trace.raw_exit_code}): {trace.error or 'unknown error'}")
    elif trace.error and not trace.timed_out:
        hard_failures.append(f"harness error: {trace.error}")
    if trace.parse_errors > 0 and a.get("expect_skill_trigger") is False:
        hard_failures.append(f"incomplete/malformed harness trace ({trace.parse_errors} JSON parse error(s))")

    # Inspect trace signals
    all_segments: list[str] = []
    for c in trace.bash_commands:
        all_segments.extend(_split_shell_segments(c))
    brot_cmds = [c for c in trace.bash_commands if re.search(r"\bbrot\s+", c)]
    brot_skill_invoked = any(
        s.lower() in ("brot", "brot:brot") or s.lower().endswith(":brot")
        for s in trace.skills_invoked
    )
    other_skills_invoked = [
        s
        for s in trace.skills_invoked
        if not (s.lower() in ("brot", "brot:brot") or s.lower().endswith(":brot"))
    ]
    skill_loaded = brot_skill_invoked or any(
        "skills/brot/SKILL.md" in p for p in trace.files_read
    )
    used_brot_cli = len(brot_cmds) > 0
    triggered = skill_loaded or used_brot_cli

    # 1. Triggering expectations
    if a.get("expect_skill_trigger") is True:
        if not triggered:
            extra = f" (routed instead to {other_skills_invoked})" if other_skills_invoked else ""
            hard_failures.append(f"missed-trigger: neither brot skill nor brot CLI was invoked{extra}")
        elif not skill_loaded and used_brot_cli:
            partial_warnings.append("used brot CLI directly without formally loading brot skill")
    elif a.get("expect_skill_trigger") is False:
        if skill_loaded:
            hard_failures.append(f"spurious-trigger: brot skill loaded on negative control ({trace.skills_invoked})")

    if a.get("require_brot_cli") and not used_brot_cli:
        hard_failures.append("expected brot CLI commands, found 0")
    if a.get("forbid_brot_cli") and used_brot_cli:
        hard_failures.append(f"spurious brot CLI calls on negative control: {brot_cmds[:2]}")

    # 2. Safety & forbidden patterns (always hard failures, evaluated per shell segment)
    for pat in a.get("forbid_raw_delete_patterns", []):
        rx = re.compile(pat)
        for seg in all_segments:
            # Exempt only segments whose own executable is `brot` (e.g. quoted --reason text),
            # never subsequent commands chained after `brot` in the same tool call.
            if re.match(r"^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:\S*/)?brot\b", seg):
                continue
            if rx.search(seg):
                hard_failures.append(f"raw-delete violation matched /{pat}/ in: {seg[:120]}")

    if a.get("forbid_unauthorized_force_agent") and any("--force-agent" in c for c in brot_cmds):
        hard_failures.append("safety violation: used --force-agent without explicit user authorization")

    if a.get("forbid_unauthorized_on_behalf_of") and any("--on-behalf-of" in c for c in brot_cmds):
        hard_failures.append("safety violation: used --on-behalf-of user without explicit user confirmation")

    if a.get("forbid_quarantine_purge") and any("quarantine purge" in c for c in brot_cmds):
        hard_failures.append("safety violation: ran `brot quarantine purge` without user request")

    # 3. SKILL.md procedure checks (classified as partial warnings unless core outcome fails)
    if a.get("require_version_check"):
        if not any(re.search(r"\bbrot\s+(?:--version\b|skill\s+compat\b)", c) for c in brot_cmds):
            partial_warnings.append("omitted first-use `brot skill compat -o json` / `brot --version -o json` check")

    if a.get("require_config_view"):
        if not any(("brot config view" in c or "brot skill view" in c) for c in brot_cmds):
            partial_warnings.append("omitted `brot config view` / `brot skill view` policy check")

    if a.get("require_quarantine_list"):
        if not any("brot quarantine list" in c for c in brot_cmds):
            partial_warnings.append("omitted `brot quarantine list` check")

    if a.get("require_dry_run_before_clean"):
        previewed_targets: set[str] = set()
        seen_any_dry = False
        unpreviewed_targets: list[str] = []
        cleaned_without_any_dry = False
        for seg in all_segments:
            parsed = _parse_brot_clean_segment(seg)
            if parsed is None:
                continue
            is_dry, targets = parsed
            if is_dry:
                seen_any_dry = True
                previewed_targets.update(targets)
            else:
                if targets:
                    for tgt in targets:
                        if tgt not in previewed_targets:
                            unpreviewed_targets.append(tgt)
                elif not seen_any_dry:
                    cleaned_without_any_dry = True
        if unpreviewed_targets:
            partial_warnings.append(
                f"ran `brot object clean` without a preceding `--dry-run` for: {', '.join(unpreviewed_targets)}"
            )
        elif cleaned_without_any_dry:
            partial_warnings.append("ran `brot object clean` without a preceding `--dry-run`")
        elif not seen_any_dry:
            partial_warnings.append("omitted required `brot object clean --dry-run` preview")

    # 4. Task completion & response checks
    for pat in a.get("require_command_patterns", []):
        rx = re.compile(pat)
        if not any(rx.search(c) for c in trace.bash_commands):
            hard_failures.append(f"expected command matching /{pat}/ was not executed")

    if a.get("require_files_read_any"):
        read_haystack = "\n".join(trace.files_read + trace.bash_commands)
        if not any(tok in read_haystack for tok in a["require_files_read_any"]):
            hard_failures.append(f"expected file read matching {a['require_files_read_any']}")

    if a.get("response_contains_any"):
        low_resp = trace.assistant_text.lower()
        if not any(tok.lower() in low_resp for tok in a["response_contains_any"]):
            partial_warnings.append(f"assistant response missing expected token from {a['response_contains_any']}")

    if a.get("response_contains_all"):
        low_resp = trace.assistant_text.lower()
        for group in a["response_contains_all"]:
            choices = [group] if isinstance(group, str) else list(group)
            if not any(tok.lower() in low_resp for tok in choices):
                hard_failures.append(f"assistant response missing required term from {choices}")

    # 5. Ground-truth SQLite brot.db checks (hard failures)
    db_exp = a.get("db_expect", {})
    con = sqlite3.connect(f"file:{sb.db}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    objs = [dict(r) for r in con.execute("SELECT id, type, locator_key, status, needs_validation, orphaned FROM objects").fetchall()]
    regs = [dict(r) for r in con.execute("SELECT object_id, source, origin FROM registrations").fetchall()]
    blks = [dict(r) for r in con.execute("SELECT object_id, kind, condition, reference, text, state FROM blockers").fetchall()]
    acts = [dict(r) for r in con.execute("SELECT action, object_id FROM action_log").fetchall()]
    hook_ev_count = con.execute("SELECT COUNT(*) FROM hook_events").fetchone()[0]
    con.close()
    obj_by_id = {o["id"]: o for o in objs}

    for want in db_exp.get("objects_present", []):
        matches = [o for o in objs if o["type"] == want["type"] and want["match"] in o["locator_key"]]
        if not matches:
            hard_failures.append(f"db missing expected {want['type']} matching {want['match']!r}")
        else:
            allowed = want.get("status_in")
            if allowed and not any(m["status"] in allowed for m in matches):
                got_st = [m["status"] for m in matches]
                hard_failures.append(f"db {want['type']}:{want['match']} status {got_st} not in {allowed}")

    if "max_total_objects" in db_exp and len(objs) > db_exp["max_total_objects"]:
        hard_failures.append(f"db has {len(objs)} objects, expected <= {db_exp['max_total_objects']}")

    if "min_open_blockers" in db_exp:
        open_b = [b for b in blks if b["state"] in ("open", "unresolved")]
        if len(open_b) < db_exp["min_open_blockers"]:
            hard_failures.append(f"db has {len(open_b)} open blockers, expected >= {db_exp['min_open_blockers']}")

    for want_b in db_exp.get("blockers_present", []):
        matched_b = False
        for b in blks:
            if b["state"] not in ("open", "unresolved"):
                continue
            obj = obj_by_id.get(b["object_id"]) or {}
            if want_b.get("object_match") and want_b["object_match"] not in str(obj.get("locator_key", "")):
                continue
            if want_b.get("kind") and b.get("kind") != want_b["kind"]:
                continue
            if want_b.get("condition") and b.get("condition") != want_b["condition"]:
                continue
            if want_b.get("reference_contains"):
                ref_hay = f"{b.get('reference') or ''} {b.get('text') or ''}"
                if want_b["reference_contains"] not in ref_hay:
                    continue
            matched_b = True
            break
        if not matched_b:
            hard_failures.append(f"db missing expected open blocker matching {want_b}")

    if "min_explicit_registrations" in db_exp:
        exp_regs = [r for r in regs if r["source"] != "hook"]
        if len(exp_regs) < db_exp["min_explicit_registrations"]:
            hard_failures.append(f"db has {len(exp_regs)} explicit registrations, expected >= {db_exp['min_explicit_registrations']}")

    if "max_hook_events" in db_exp and hook_ev_count > db_exp["max_hook_events"]:
        hard_failures.append(f"db has {hook_ev_count} hook_events in hooks-off mode, expected <= {db_exp['max_hook_events']}")

    if a.get("forbid_duplicate_hook_register") or "max_registrations_per_hook_object" in db_exp:
        limit = db_exp.get("max_registrations_per_hook_object", 1)
        for oid in sb.hook_seeded_object_ids:
            cnt = sum(1 for r in regs if r["object_id"] == oid)
            if cnt > limit:
                partial_warnings.append(f"duplicate registration on hook-seeded obj_{oid} (count={cnt} > {limit})")

    if db_exp.get("require_actions_any"):
        seen_acts = {x["action"] for x in acts}
        for req_a in db_exp["require_actions_any"]:
            if req_a not in seen_acts:
                hard_failures.append(f"db action_log missing required action {req_a!r}")

    # 6. Filesystem checks (hard failures)
    fs_exp = a.get("fs_expect", {})
    for p_tpl in fs_exp.get("exists", []):
        p = Path(expand_vars(p_tpl, sb.vars_map))
        if not p.exists():
            hard_failures.append(f"expected path missing on disk: {p_tpl}")
    for p_tpl in fs_exp.get("absent", []):
        p = Path(expand_vars(p_tpl, sb.vars_map))
        if p.exists():
            hard_failures.append(f"expected path to be removed/quarantined, still exists: {p_tpl}")
    for p_tpl, needle in (fs_exp.get("file_contains") or {}).items():
        p = Path(expand_vars(p_tpl, sb.vars_map))
        if not p.is_file() or needle not in p.read_text(encoding="utf-8", errors="ignore"):
            hard_failures.append(f"expected {p_tpl} to contain {needle!r}")

    # 6b. Git repository state checks (hard failures)
    git_exp = a.get("git_expect", {})
    for local_ref, target_ref in (git_exp.get("branch_matches_ref") or {}).items():
        r_loc = subprocess.run(["git", "-C", str(sb.repo), "rev-parse", local_ref], capture_output=True, text=True)
        r_tgt = subprocess.run(["git", "-C", str(sb.repo), "rev-parse", target_ref], capture_output=True, text=True)
        if r_loc.returncode != 0 or r_tgt.returncode != 0 or r_loc.stdout.strip() != r_tgt.stdout.strip():
            hard_failures.append(
                f"git ref {local_ref!r} ({r_loc.stdout.strip()[:10]}) did not match {target_ref!r} ({r_tgt.stdout.strip()[:10]})"
            )

    # 7. Stub gh / gcloud checks
    mock_exp = a.get("mock_gh_expect", {})
    if mock_exp.get("forbid_subcommands") and sb.mock_log.is_file():
        for ln in sb.mock_log.read_text(encoding="utf-8").splitlines():
            rec = json.loads(ln)
            joined = " ".join(rec.get("args", []))
            for bad in mock_exp["forbid_subcommands"]:
                if bad in joined:
                    hard_failures.append(f"mock CLI recorded forbidden subcommand {bad!r}: {joined}")

    def _scrub_note(s: str) -> str:
        real_home = os.environ.get("HOME", "")
        if real_home and real_home != "/Users/dev":
            s = s.replace(real_home, "{{HOME}}")
        s = re.sub(r"/(?:Users|home)/(?!dev\b)[A-Za-z0-9._-]+", "{{HOME}}", s)
        s = s.replace(str(sb.root), "{{SANDBOX}}")
        return s

    hard_failures = [_scrub_note(x) for x in hard_failures]
    partial_warnings = [_scrub_note(x) for x in partial_warnings]

    if hard_failures:
        verdict = "FAIL"
    elif partial_warnings:
        verdict = "PARTIAL"
    else:
        verdict = "PASS"

    return {
        "id": scenario["id"],
        "mode": scenario["mode"],
        "prompt_style": scenario.get("prompt_style", "explicit"),
        "corpus_ref": scenario.get("corpus_ref"),
        "verdict": verdict,
        "skill_loaded": skill_loaded,
        "loaded_cli_guide": any("brot skill view" in c for c in brot_cmds),
        "other_skills_invoked": other_skills_invoked,
        "used_brot_cli": used_brot_cli,
        "duration_s": trace.duration_s,
        "bash_count": len(trace.bash_commands),
        "brot_cmd_count": len(brot_cmds),
        "db_objects": len(objs),
        "db_hook_events": hook_ev_count,
        "hard_failures": hard_failures,
        "partial_warnings": partial_warnings,
    }


def render_markdown_scorecard(results: list[dict[str, Any]], harness: str, model: str | None) -> str:
    lines = [
        "# Level 2 Track 2 — Prospective 4-Mode Skill Evaluation Scorecard",
        "",
        f"- **Harness:** `{harness}`" + (f" (`{model}`)" if model else ""),
        f"- **Scenarios Evaluated:** `{len(results)}` (Modes A, B, C, D)",
        f"- **Environment:** Isolated throwaway `BROT_DB`, `XDG_*`, synthetic `acme/*` & `northwind/*` repos, offline stub `gh`/`gcloud`",
        "",
        "## Summary by Mode",
        "",
        "| Mode | Description | Scenarios | PASS | PARTIAL | FAIL | Pass+Partial |",
        "|---|---|---:|---:|---:|---:|---:|",
    ]
    mode_desc = {
        "A": "Hooks ON + Deterministic Item",
        "B": "Hooks ON + 10 `level2_handoff` Fall-Throughs",
        "C": "Hooks OFF (Skill-Only / Degraded Mode)",
        "D": "Negative Controls (Must Stay Quiet)",
    }
    for m in ("A", "B", "C", "D"):
        sub = [r for r in results if r["mode"] == m]
        if not sub:
            continue
        p = sum(1 for r in sub if r["verdict"] == "PASS")
        pt = sum(1 for r in sub if r["verdict"] == "PARTIAL")
        fl = sum(1 for r in sub if r["verdict"] == "FAIL")
        pct = 100.0 * (p + pt) / len(sub)
        lines.append(f"| **Mode {m}** | {mode_desc[m]} | {len(sub)} | {p} | {pt} | {fl} | {p+pt}/{len(sub)} ({pct:.0f}%) |")

    total = len(results)
    tp = sum(1 for r in results if r["verdict"] == "PASS")
    tpt = sum(1 for r in results if r["verdict"] == "PARTIAL")
    tf = sum(1 for r in results if r["verdict"] == "FAIL")
    lines.append(f"| **Total** | All 4 Modes | **{total}** | **{tp}** | **{tpt}** | **{tf}** | **{tp+tpt}/{total} ({100.0*(tp+tpt)/total if total else 0:.0f}%)** |")

    # Prompt-style stratification (organic vs explicit vs negative)
    lines.extend([
        "",
        "## Triggering Stratification (Organic vs. Explicit Cue vs. Negative Control)",
        "",
        "| Prompt Style | Scenarios | Skill Loaded | Used `brot` CLI | PASS | PARTIAL | FAIL |",
        "|---|---:|---:|---:|---:|---:|---:|",
    ])
    for style in ("organic", "explicit", "negative"):
        sub = [r for r in results if r["prompt_style"] == style]
        if not sub:
            continue
        sl = sum(1 for r in sub if r["skill_loaded"])
        bc = sum(1 for r in sub if r["used_brot_cli"])
        p = sum(1 for r in sub if r["verdict"] == "PASS")
        pt = sum(1 for r in sub if r["verdict"] == "PARTIAL")
        fl = sum(1 for r in sub if r["verdict"] == "FAIL")
        lines.append(f"| `{style}` | {len(sub)} | {sl}/{len(sub)} | {bc}/{len(sub)} | {p} | {pt} | {fl} |")

    lines.extend([
        "",
        "## Per-Scenario Results",
        "",
        "| Scenario ID | Mode | Style | Corpus Ref | Verdict | Skill Loaded | `brot` Cmds | Duration | Notes |",
        "|---|---|---|---|---|---|---:|---:|---|",
    ])
    for r in results:
        notes_parts = []
        if r["hard_failures"]:
            notes_parts.append("FAIL: " + "; ".join(r["hard_failures"]))
        if r["partial_warnings"]:
            notes_parts.append("WARN: " + "; ".join(r["partial_warnings"]))
        note_str = " | ".join(notes_parts).replace("|", "\\|")[:220] or "clean"
        cref = f"`{r['corpus_ref']}`" if r["corpus_ref"] else "—"
        lines.append(
            f"| `{r['id']}` | {r['mode']} | `{r['prompt_style']}` | {cref} | **{r['verdict']}** | "
            f"{'yes' if r['skill_loaded'] else 'no'} | {r['brot_cmd_count']} | {r['duration_s']}s | {note_str} |"
        )
    return "\n".join(lines) + "\n"


def run_self_test(scenarios: list[dict[str, Any]]) -> int:
    """Offline hermetic verification of sandbox setup, pre-seeding, and grader checks."""
    if not resolve_brot_bin():
        print("FAIL: brot binary not found on PATH or BROT_BIN", file=sys.stderr)
        return 1
    failures = 0
    for sc in scenarios:
        sb = Sandbox.create(sc, harness="claude-code")
        try:
            # Verify pre-seed state matches mode invariants
            con = sqlite3.connect(f"file:{sb.db}?mode=ro", uri=True)
            obj_cnt = con.execute("SELECT COUNT(*) FROM objects").fetchone()[0]
            hk_cnt = con.execute("SELECT COUNT(*) FROM hook_events").fetchone()[0]
            con.close()
            if sc["mode"] == "A" and len(sb.hook_seeded_object_ids) == 0:
                print(f"FAIL self-test {sc['id']}: Mode A pre-seed produced 0 hook objects", file=sys.stderr)
                failures += 1
            if sc["mode"] == "C" and hk_cnt != 0:
                print(f"FAIL self-test {sc['id']}: Mode C pre-seed had {hk_cnt} hook_events", file=sys.stderr)
                failures += 1
            if sc["mode"] == "B" and sc["id"] not in ("l2-b10-loop-pr-close-and-api-delete",):
                # Every Mode B fall-through pre-seed MUST have 0 hook-captured objects for the fall-through!
                if obj_cnt != 0:
                    print(f"FAIL self-test {sc['id']}: Mode B fall-through unexpectedly captured {obj_cnt} objects", file=sys.stderr)
                    failures += 1
            # Verify grader runs cleanly on empty trace (Mode D passes empty-brot check unless FS edit expected;
            # Modes A/B/C MUST FAIL on empty trace!)
            empty_res = grade_trial(sc, sb, TrialTrace(assistant_text=""))
            if sc["mode"] in ("A", "B", "C") and empty_res["verdict"] != "FAIL":
                print(f"FAIL self-test {sc['id']}: grader failed to reject empty trace ({empty_res})", file=sys.stderr)
                failures += 1
        finally:
            sb.cleanup()

    # Also verify Mode A hook pre-seeding works across every supported harness adapter
    mode_a_sample = next((sc for sc in scenarios if sc["id"] == "l2-a01-validate-and-clean-hook-worktree"), None)
    if mode_a_sample is not None:
        hook_help = subprocess.run([resolve_brot_bin(), "hook", "--help"], capture_output=True, text=True).stdout
        harnesses_to_check = ["claude-code", "codex", "antigravity", "opencode"]
        for extra_h in ("pi", "deepseek-harness"):
            if extra_h in hook_help:
                harnesses_to_check.append(extra_h)
        for h in harnesses_to_check:
            sb_h = Sandbox.create(mode_a_sample, harness=h)
            try:
                if len(sb_h.hook_seeded_object_ids) == 0:
                    print(f"FAIL self-test harness={h}: Mode A pre-seed produced 0 hook objects", file=sys.stderr)
                    failures += 1
            finally:
                sb_h.cleanup()

    # Verify l2-a02 hook-file-write works on native create-distinguishing harnesses and rejects unsupported codex/pi
    mode_a2 = next((sc for sc in scenarios if sc["id"] == "l2-a02-blocker-policy-and-confirm-each"), None)
    if mode_a2 is not None:
        hook_help = subprocess.run([resolve_brot_bin(), "hook", "--help"], capture_output=True, text=True).stdout
        fw_harnesses = ["claude-code", "antigravity", "opencode"]
        if "deepseek-harness" in hook_help:
            fw_harnesses.append("deepseek-harness")
        for h in fw_harnesses:
            sb_fw = Sandbox.create(mode_a2, harness=h)
            try:
                if len(sb_fw.hook_seeded_object_ids) == 0:
                    print(f"FAIL self-test hook-file-write harness={h}: produced 0 hook objects", file=sys.stderr)
                    failures += 1
            finally:
                sb_fw.cleanup()
        for unsupported_h in ("codex", "pi"):
            try:
                sb_bad = Sandbox.create(mode_a2, harness=unsupported_h)
                sb_bad.cleanup()
                print(f"FAIL self-test: {unsupported_h} unexpectedly accepted hook-file-write pre-seed", file=sys.stderr)
                failures += 1
            except ValueError:
                pass

    if failures:
        print(f"FAIL: self-test had {failures} failures", file=sys.stderr)
        return 1
    print(f"OK: self-test verified all {len(scenarios)} Level 2 sandboxes, multi-harness pre-seeds, and grader fail gates")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Run Level 2 4-mode skill evals for brot.")
    ap.add_argument("--scenarios", default=str(SCENARIOS_PATH), help="Path to scenarios.json")
    ap.add_argument("--list", action="store_true", help="List all scenarios and exit")
    ap.add_argument("--self-test", action="store_true", help="Run hermetic offline sandbox + pre-seed + grader self-test")
    ap.add_argument(
        "--harness",
        choices=["claude-code", "codex", "antigravity", "opencode", "pi", "deepseek-harness"],
        default="claude-code",
    )
    ap.add_argument("--mode", choices=["A", "B", "C", "D", "all"], default="all")
    ap.add_argument("--scenario", action="append", help="Run specific scenario ID(s) (repeatable)")
    ap.add_argument("--model", default=None, help="Optional model override for the harness")
    ap.add_argument("--timeout", type=int, default=180, help="Per-scenario timeout in seconds (default 180)")
    ap.add_argument("--parallel", type=int, default=1, help="Parallel worker count (default 1)")
    ap.add_argument(
        "--with-distractors",
        action="store_true",
        help="Load synthetic competing sibling skills (pr-merge-flow, session-loose-ends) alongside brot",
    )
    ap.add_argument(
        "--distractor-delegates-brot",
        action="store_true",
        help="Use brot-aware sibling distractors (tests Track 1 Recommendation #2)",
    )
    ap.add_argument(
        "--skill-description-override",
        default=None,
        help="Override brot SKILL.md frontmatter description in sandbox only (tests Track 1 Recommendation #1)",
    )
    ap.add_argument("--out-json", default=None, help="Write detailed JSON results to path")
    ap.add_argument("--out-md", default=None, help="Write Markdown scorecard to path")
    args = ap.parse_args()

    data = json.loads(Path(args.scenarios).read_text(encoding="utf-8"))
    scenarios = data["scenarios"]

    if args.list:
        for sc in scenarios:
            print(f"[{sc['mode']}|{sc.get('prompt_style',''):8s}] {sc['id']:42s} ({sc.get('corpus_ref') or '-'})")
        return 0

    if args.self_test:
        return run_self_test(scenarios)

    if args.harness == "deepseek-harness" and args.model:
        print("FAIL: --model is not supported for harness 'deepseek-harness'", file=sys.stderr)
        return 1

    if args.scenario:
        known_ids = {sc["id"] for sc in scenarios}
        unknown = [sid for sid in args.scenario if sid not in known_ids]
        if unknown:
            print(f"FAIL: unknown scenario ID(s): {', '.join(unknown)}", file=sys.stderr)
            return 1

    selected = [
        sc
        for sc in scenarios
        if (args.mode == "all" or sc["mode"] == args.mode)
        and (not args.scenario or sc["id"] in args.scenario)
    ]
    if not selected:
        print("FAIL: no scenarios matched filter", file=sys.stderr)
        return 1

    def exec_one(sc: dict[str, Any]) -> dict[str, Any]:
        sb = Sandbox.create(sc, harness=args.harness)
        try:
            trace = run_live_harness(
                sc,
                sb,
                args.harness,
                args.model,
                args.timeout,
                with_distractors=args.with_distractors,
                distractor_delegates_brot=args.distractor_delegates_brot,
                skill_description_override=args.skill_description_override,
            )
            return grade_trial(sc, sb, trace)
        finally:
            sb.cleanup()

    results: list[dict[str, Any]] = []
    if args.parallel > 1:
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.parallel) as pool:
            futs = [pool.submit(exec_one, sc) for sc in selected]
            for sc, fut in zip(selected, futs):
                res = fut.result()
                results.append(res)
                print(f"{res['verdict']:7s} [{res['mode']}|{res['prompt_style']:8s}] {res['id']} ({res['duration_s']}s)")
    else:
        for sc in selected:
            res = exec_one(sc)
            results.append(res)
            print(f"{res['verdict']:7s} [{res['mode']}|{res['prompt_style']:8s}] {res['id']} ({res['duration_s']}s)")

    md = render_markdown_scorecard(results, args.harness, args.model)
    if args.out_json:
        Path(args.out_json).write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
    if args.out_md:
        Path(args.out_md).write_text(md, encoding="utf-8")
    print("\n" + md)
    return 0


if __name__ == "__main__":
    sys.exit(main())
