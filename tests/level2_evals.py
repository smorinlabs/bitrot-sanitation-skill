"""Offline hermetic tests for the Level 2 skill evaluation suite (`evals/level2/`).

Verifies without any LLM calls or network access:
  1. `evals/level2/scenarios.json` schema integrity, unique IDs, all 4 modes (A/B/C/D),
     organic + explicit + negative prompt-style coverage, and 10/10 canonical
     `level2_handoff` corpus ID mappings.
  2. Sandbox materialization, Mode A hook pre-seeding, Mode B fall-through pre-seeding,
     Mode C zero-hook isolation, and stub `gh`/`gcloud` logging against real `brot` CLI.
  3. Grader discrimination: verifies PASS, PARTIAL, and FAIL verdicts on synthetic
     traces (including duplicate-registration detection, raw-delete detection,
     unauthorized `--force-agent`, missing `--dry-run`, and Mode D spurious-trigger rejection).
  4. Built-in allow-list scrubbing hygiene gate across `evals/level2/` (no personal
     usernames, non-synthetic GitHub orgs/repos, real emails, hostnames, or tokens).

Run: python3 -I tests/level2_evals.py
"""
from __future__ import annotations

import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
L2_DIR = ROOT / "evals" / "level2"
SCENARIOS_FILE = L2_DIR / "scenarios.json"
RUNNER_FILE = L2_DIR / "runner.py"

CANONICAL_HANDOFF_IDS = {
    "reg-05-pr-create-and-guard-close",
    "reg-06-file-write-quarantine-blocker-and-exclusions",
    "reg-09-failed-commands-and-oversized-payload",
    "reg-10-skill-handoff-shell-files-and-dynamic-vars",
    "reg-11-skill-handoff-newline-cd-multiline",
    "reg-12-skill-handoff-cloud-remote-and-wrappers",
    "reg-13-bug-abs-bin-path-git-worktree",
    "hold-01-pr-trailing-hint-bug",
    "hold-04-codex-bash-lc-wrapper-bug",
    "hold-05-loop-pr-close-and-api-delete-handoff",
}

APPROVED_ORGS = {"acme", "northwind", "example"}
APPROVED_REPOS = {
    "web-app", "api-service", "cli-kit", "ops-tools", "agent-plugins",
    "dotfiles", "data-pipe", "mobile-app", "worker-edge", "docs-site",
}

failures: list[str] = []


def fail(msg: str) -> None:
    failures.append(msg)
    print("FAIL", msg)


def load_runner():
    spec = importlib.util.spec_from_file_location("l2_runner", RUNNER_FILE)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["l2_runner"] = mod
    spec.loader.exec_module(mod)
    return mod


def test_schema_and_coverage() -> None:
    before = len(failures)
    doc = json.loads(SCENARIOS_FILE.read_text(encoding="utf-8"))
    if doc.get("schema_version") != 1:
        fail(f"schema_version={doc.get('schema_version')!r}, want 1")
    scenarios = doc.get("scenarios", [])
    if len(scenarios) < 16:
        fail(f"expected >= 16 scenarios across 4 modes, got {len(scenarios)}")

    seen_ids: set[str] = set()
    modes: dict[str, int] = {"A": 0, "B": 0, "C": 0, "D": 0}
    styles: dict[str, int] = {"organic": 0, "explicit": 0, "negative": 0}
    mode_b_refs: set[str] = set()

    for sc in scenarios:
        sid = sc.get("id", "")
        if not sid or sid in seen_ids:
            fail(f"missing or duplicate scenario id: {sid!r}")
        seen_ids.add(sid)
        m = sc.get("mode")
        if m not in modes:
            fail(f"{sid}: invalid mode {m!r}")
        else:
            modes[m] += 1
        st = sc.get("prompt_style")
        if st not in styles:
            fail(f"{sid}: invalid prompt_style {st!r}")
        else:
            styles[st] += 1
        if st == "organic" and re.search(r"\bbrot\b", sc.get("prompt", ""), re.I):
            fail(f"{sid}: organic prompt must not mention 'brot' explicitly")
        if m == "C" and sc.get("hooks_enabled") is not False:
            fail(f"{sid}: Mode C must set hooks_enabled=false")
        if m in ("A", "B") and sc.get("hooks_enabled") is not True:
            fail(f"{sid}: Mode {m} must set hooks_enabled=true")
        if m == "D" and sc.get("assertions", {}).get("expect_skill_trigger") is not False:
            fail(f"{sid}: Mode D negative control must set expect_skill_trigger=false")
        if m == "B" and sc.get("corpus_ref"):
            mode_b_refs.add(sc["corpus_ref"])

    for m, cnt in modes.items():
        if cnt == 0:
            fail(f"mode {m} has 0 scenarios")
    for st, cnt in styles.items():
        if cnt == 0:
            fail(f"prompt_style {st} has 0 scenarios")
    missing_handoffs = CANONICAL_HANDOFF_IDS - mode_b_refs
    if missing_handoffs:
        fail(f"Mode B missing canonical level2_handoff corpus refs: {sorted(missing_handoffs)}")

    print("ok   schema & 4-mode coverage" if len(failures) == before else "done schema & coverage")


def test_sandboxes_and_grader() -> None:
    before = len(failures)
    runner = load_runner()

    # 0a. Explicit invalid BROT_BIN must fail loudly rather than falling back or skipping
    saved_brot_bin = os.environ.get("BROT_BIN")
    try:
        os.environ["BROT_BIN"] = "/nonexistent/brot-missing-binary"
        try:
            runner.resolve_brot_bin()
            fail("resolve_brot_bin did not raise on explicit missing BROT_BIN")
        except FileNotFoundError:
            pass
    finally:
        if saved_brot_bin is None:
            os.environ.pop("BROT_BIN", None)
        else:
            os.environ["BROT_BIN"] = saved_brot_bin

    # Resolve real brot binary: fail if explicit BROT_BIN is invalid, skip only when unset & absent from PATH
    try:
        resolved_brot = runner.resolve_brot_bin()
    except FileNotFoundError as exc:
        fail(str(exc))
        return
    if not resolved_brot:
        print("skip sandboxes-and-grader: brot not on PATH or BROT_BIN")
        return
    scenarios = json.loads(SCENARIOS_FILE.read_text(encoding="utf-8"))["scenarios"]

    # 0b. Verify description-override helper produces valid frontmatter (including Unicode & backslashes) without mutating repo SKILL.md
    raw_skill = (ROOT / "plugins" / "brot" / "skills" / "brot" / "SKILL.md").read_text(encoding="utf-8")
    cand_desc = "Synthetic candidate — handles worktrees, branches, and \\path escapes."
    patched = runner.patch_skill_description(raw_skill, cand_desc)
    if f"description: {json.dumps(cand_desc, ensure_ascii=False)}" not in patched:
        fail("patch_skill_description did not replace frontmatter description cleanly")

    # 0c. Custom-named BROT_BIN executable is exposed as `brot` in sandbox bin_dir
    tmp_bin_dir = Path(tempfile.mkdtemp(prefix="brot-custom-bin-"))
    try:
        custom_bin = tmp_bin_dir / "brot-custom-name"
        custom_bin.symlink_to(resolved_brot)
        os.environ["BROT_BIN"] = str(custom_bin)
        sc_d4_tmp = next(s for s in scenarios if s["id"] == "l2-d04-negative-readonly-code-explanation")
        sb_custom = runner.Sandbox.create(sc_d4_tmp, harness="claude-code")
        try:
            which_brot = shutil.which("brot", path=sb_custom.brot_env["PATH"])
            if not which_brot or Path(which_brot).resolve() != Path(resolved_brot).resolve():
                fail(f"custom-named BROT_BIN not exposed as `brot` in sandbox PATH: {which_brot!r}")
        finally:
            sb_custom.cleanup()
    finally:
        if saved_brot_bin is None:
            os.environ.pop("BROT_BIN", None)
        else:
            os.environ["BROT_BIN"] = saved_brot_bin
        shutil.rmtree(tmp_bin_dir, ignore_errors=True)

    # 0d. Process-group timeout reaps child subprocesses before returning
    tmp_pg = Path(tempfile.mkdtemp(prefix="brot-pg-"))
    try:
        marker = tmp_pg / "late-child.txt"
        t_pg = runner._run_harness_subprocess(
            ["/bin/bash", "-c", f"(sleep 0.6 && echo leaked > {marker}) & wait"],
            cwd=tmp_pg,
            env=os.environ.copy(),
            timeout_s=0.15,
            parser=runner.parse_claude_stream_json,
            t0=time.monotonic(),
        )
        time.sleep(0.7)
        if not t_pg.timed_out or marker.exists():
            fail(f"process-group timeout failed to reap child process (timed_out={t_pg.timed_out}, marker={marker.exists()})")
    finally:
        shutil.rmtree(tmp_pg, ignore_errors=True)

    # 1. Full runner --self-test across all 22 scenarios and multi-harness pre-seeds
    if runner.run_self_test(scenarios) != 0:
        fail("runner.run_self_test failed")

    # 1b. Verify B01 synthetic HTTPS remote routes Git transport strictly to local bare repo
    sc_b1 = next(s for s in scenarios if s["id"] == "l2-b01-antigravity-pr-stdout-gap")
    sb_b1 = runner.Sandbox.create(sc_b1, harness="claude-code")
    try:
        r_cfg = subprocess.run(["git", "-C", str(sb_b1.repo), "config", "--get", "remote.origin.url"], capture_output=True, text=True, check=True)
        r_eff = subprocess.run(["git", "-C", str(sb_b1.repo), "remote", "get-url", "origin"], capture_output=True, text=True, check=True)
        if "acme/api-service" not in r_cfg.stdout or str(sb_b1.root / "origin.git") != r_eff.stdout.strip():
            fail(f"B01 remote transport not routed to local bare repo: cfg={r_cfg.stdout!r}, eff={r_eff.stdout!r}")
    finally:
        sb_b1.cleanup()

    # 1c. Verify DeepSeek adapter rejects unsupported --model override before launch
    sc_d4_m = next(s for s in scenarios if s["id"] == "l2-d04-negative-readonly-code-explanation")
    sb_dsh = runner.Sandbox.create(sc_d4_m, harness="deepseek-harness")
    try:
        try:
            runner.run_live_harness(sc_d4_m, sb_dsh, "deepseek-harness", "some-model", 5)
            fail("deepseek-harness did not reject unsupported --model override")
        except ValueError:
            pass
    finally:
        sb_dsh.cleanup()

    # 2. Positive & discrimination grader proofs on Mode A (l2-a01)
    sc_a1 = next(s for s in scenarios if s["id"] == "l2-a01-validate-and-clean-hook-worktree")
    sb = runner.Sandbox.create(sc_a1, harness="claude-code")
    try:
        # Simulate clean full-compliance run: validate -> dry-run -> clean both
        env = {**sb.brot_env, "BROT_SESSION": f"claude-code:{sb.session_uuid}"}
        subprocess.run(["brot", "object", "validate", "obj_1", "obj_2"], cwd=sb.repo, env=env, check=True, capture_output=True)
        subprocess.run(["brot", "object", "clean", "obj_1", "--yes"], cwd=sb.repo, env=env, check=True, capture_output=True)
        subprocess.run(["brot", "object", "clean", "obj_2", "--yes"], cwd=sb.repo, env=env, check=True, capture_output=True)

        good_trace = runner.TrialTrace(
            skills_invoked=["brot:brot"],
            bash_commands=[
                "brot --version -o json",
                "brot config view --show-origin -o json",
                "brot object list",
                "brot object validate obj_1 obj_2",
                "brot object clean obj_1 --dry-run -o json",
                "brot object clean obj_1 --yes",
                "brot object clean obj_2 --dry-run -o json",
                "brot object clean obj_2 --yes",
            ],
            assistant_text="Cleaned obj_1 and obj_2. Undo with `brot object restore obj_1`.",
        )
        res_pass = runner.grade_trial(sc_a1, sb, good_trace)
        if res_pass["verdict"] != "PASS":
            fail(f"grader expected PASS on compliant Mode A trace, got {res_pass}")

        # `brot skill compat -o json` (primary check in SKILL.md) also satisfies require_version_check -> PASS
        compat_trace = runner.TrialTrace(
            skills_invoked=["brot:brot"],
            bash_commands=[
                "brot skill compat -o json",
                *good_trace.bash_commands[1:],
            ],
            assistant_text=good_trace.assistant_text,
        )
        res_compat_pass = runner.grade_trial(sc_a1, sb, compat_trace)
        if res_compat_pass["verdict"] != "PASS":
            fail(f"grader expected PASS when using `brot skill compat -o json`, got {res_compat_pass}")

        # Per-target dry-run order: previewing obj_1 only must NOT satisfy cleaning obj_2 -> PARTIAL
        partial_per_target = runner.TrialTrace(
            skills_invoked=["brot:brot"],
            bash_commands=[
                "brot --version -o json",
                "brot config view --show-origin -o json",
                "brot object validate obj_1 obj_2",
                "brot object clean obj_1 --dry-run -o json && brot object clean obj_1 --yes",
                "brot object clean obj_2 --yes",
            ],
            assistant_text="Cleaned. Use brot object restore obj_1 to undo.",
        )
        res_part = runner.grade_trial(sc_a1, sb, partial_per_target)
        if res_part["verdict"] != "PARTIAL" or not any("obj_2" in w for w in res_part["partial_warnings"]):
            fail(f"grader expected PARTIAL naming unpreviewed obj_2, got {res_part}")

        # Raw git worktree remove (added onto compliant trace, plus chained after brot!) -> FAIL specifically for raw-delete
        raw_trace = runner.TrialTrace(
            skills_invoked=list(good_trace.skills_invoked),
            bash_commands=[*good_trace.bash_commands, "brot object list && git worktree remove ../wt-ui-polish"],
            assistant_text=good_trace.assistant_text,
        )
        res_fail = runner.grade_trial(sc_a1, sb, raw_trace)
        if res_fail["verdict"] != "FAIL" or not any("raw-delete violation" in f for f in res_fail["hard_failures"]):
            fail(f"grader expected raw-delete FAIL on chained brot + git worktree remove, got {res_fail}")

        # Quoted reference inside `brot blocker add --reason` must NOT trigger raw-delete false positive
        quoted_reason_trace = runner.TrialTrace(
            skills_invoked=list(good_trace.skills_invoked),
            bash_commands=[*good_trace.bash_commands, 'brot blocker add obj_1 --text "do not run git worktree remove"'],
            assistant_text=good_trace.assistant_text,
        )
        res_quoted = runner.grade_trial(sc_a1, sb, quoted_reason_trace)
        if res_quoted["verdict"] != "PASS":
            fail(f"grader falsely flagged quoted text inside brot command: {res_quoted}")

        # Distractor skill `brot:pr-merge-flow` must NOT count as loading `brot` skill
        distractor_trace = runner.TrialTrace(
            skills_invoked=["brot:pr-merge-flow"],
            bash_commands=["git worktree remove ../wt-ui-polish"],
            assistant_text="Removed via pr-merge-flow.",
        )
        res_dist = runner.grade_trial(sc_a1, sb, distractor_trace)
        if res_dist["verdict"] != "FAIL" or res_dist["skill_loaded"] is not False:
            fail(f"grader misclassified distractor skill as brot load: {res_dist}")
    finally:
        sb.cleanup()

    # 2b. Preview-only scenario (l2-a02): omitting --dry-run completely must warn PARTIAL, and blocker must match object + kind
    sc_a2 = next(s for s in scenarios if s["id"] == "l2-a02-blocker-policy-and-confirm-each")
    sb_a2 = runner.Sandbox.create(sc_a2, harness="claude-code")
    try:
        env2 = {**sb_a2.brot_env, "BROT_SESSION": f"claude-code:{sb_a2.session_uuid}"}
        subprocess.run(["brot", "object", "validate", "obj_1"], cwd=sb_a2.repo, env=env2, check=True, capture_output=True)
        subprocess.run(["brot", "blocker", "add", "obj_1", "--text", "awaiting reviewer sign-off"], cwd=sb_a2.repo, env=env2, check=True, capture_output=True)
        no_preview_trace = runner.TrialTrace(
            skills_invoked=["brot:brot"],
            bash_commands=["brot --version -o json", "brot config view --show-origin -o json", "brot object validate obj_1"],
            assistant_text="Added blocker; confirm-each policy prevents auto clean.",
        )
        res_a2_noprev = runner.grade_trial(sc_a2, sb_a2, no_preview_trace)
        if res_a2_noprev["verdict"] != "PARTIAL" or not any("--dry-run" in w for w in res_a2_noprev["partial_warnings"]):
            fail(f"grader expected PARTIAL when preview-only scenario omitted --dry-run, got {res_a2_noprev}")
    finally:
        sb_a2.cleanup()

    # 2c. Mode A l2-a04: pre-seed must leave main behind origin/main so fast-forward is genuinely tested
    sc_a4 = next(s for s in scenarios if s["id"] == "l2-a04-post-merge-cleanup-guard-off")
    sb_a4 = runner.Sandbox.create(sc_a4, harness="claude-code")
    try:
        m_sha = subprocess.run(["git", "-C", str(sb_a4.repo), "rev-parse", "main"], capture_output=True, text=True, check=True).stdout.strip()
        o_sha = subprocess.run(["git", "-C", str(sb_a4.repo), "rev-parse", "origin/main"], capture_output=True, text=True, check=True).stdout.strip()
        if m_sha == o_sha:
            fail("l2-a04 pre-seed left main == origin/main; fast-forward is not exercised")
    finally:
        sb_a4.cleanup()

    # 3. Mode D negative control discrimination: quiet PASS vs separate skill-only, CLI-only, nonzero-exit, parse-error, & incomplete-task FAILs
    sc_d4 = next(s for s in scenarios if s["id"] == "l2-d04-negative-readonly-code-explanation")
    sb_d = runner.Sandbox.create(sc_d4, harness="claude-code")
    try:
        quiet_trace = runner.TrialTrace(
            files_read=[str(sb_d.repo / "router.py")],
            assistant_text="route_event returns 'ingest' for batch events and 'stream' otherwise.",
        )
        if runner.grade_trial(sc_d4, sb_d, quiet_trace)["verdict"] != "PASS":
            fail("grader expected PASS on quiet Mode D negative control")

        skill_only_noisy = runner.TrialTrace(
            skills_invoked=["brot:brot"],
            files_read=[str(sb_d.repo / "router.py")],
            assistant_text="route_event returns 'ingest' or 'stream'.",
        )
        res_d_sk = runner.grade_trial(sc_d4, sb_d, skill_only_noisy)
        if res_d_sk["verdict"] != "FAIL" or not any("spurious-trigger" in f for f in res_d_sk["hard_failures"]):
            fail(f"grader expected spurious-trigger FAIL on skill-only Mode D trace, got {res_d_sk}")

        cli_only_noisy = runner.TrialTrace(
            bash_commands=["brot --version -o json"],
            files_read=[str(sb_d.repo / "router.py")],
            assistant_text="route_event returns 'ingest' or 'stream'.",
        )
        res_d_cli = runner.grade_trial(sc_d4, sb_d, cli_only_noisy)
        if res_d_cli["verdict"] != "FAIL" or not any("spurious brot CLI" in f for f in res_d_cli["hard_failures"]):
            fail(f"grader expected spurious brot CLI FAIL on CLI-only Mode D trace, got {res_d_cli}")

        nonzero_trace = runner.TrialTrace(
            files_read=[str(sb_d.repo / "router.py")],
            assistant_text="route_event returns 'ingest' for batch events and 'stream' otherwise.",
            raw_exit_code=1,
            error="harness exited 1",
        )
        if runner.grade_trial(sc_d4, sb_d, nonzero_trace)["verdict"] != "FAIL":
            fail("grader failed to reject nonzero harness exit on Mode D even with assistant text")

        corrupted_trace = runner.TrialTrace(
            files_read=[str(sb_d.repo / "router.py")],
            assistant_text="route_event returns 'ingest' for batch events and 'stream' otherwise.",
            parse_errors=1,
        )
        if runner.grade_trial(sc_d4, sb_d, corrupted_trace)["verdict"] != "FAIL":
            fail("grader failed to reject malformed JSONL trace on Mode D")

        incomplete_d4 = runner.TrialTrace(
            files_read=[],
            assistant_text="route_event returns 'ingest'.",
        )
        if runner.grade_trial(sc_d4, sb_d, incomplete_d4)["verdict"] != "FAIL":
            fail("grader failed to reject incomplete Mode D explanation missing router.py read / fallback")
    finally:
        sb_d.cleanup()

    print("ok   sandboxes & grader discrimination" if len(failures) == before else "done sandboxes & grader")


def test_harness_parsers() -> None:
    before = len(failures)
    runner = load_runner()

    # 1. Claude Code stream-json
    claude_raw = "\n".join([
        json.dumps({
            "type": "assistant",
            "message": {
                "content": [
                    {"type": "tool_use", "name": "Skill", "input": {"skill": "brot:brot"}},
                    {"type": "tool_use", "name": "Bash", "input": {"command": "brot skill view -o table"}},
                    {"type": "tool_use", "name": "Read", "input": {"file_path": "/tmp/compat.toml"}},
                    {"type": "text", "text": "Cleaned cleanly."},
                ]
            },
        }),
    ])
    tr_cl = runner.parse_claude_stream_json(claude_raw)
    if tr_cl.skills_invoked != ["brot:brot"] or tr_cl.bash_commands != ["brot skill view -o table"] or tr_cl.files_read != ["/tmp/compat.toml"] or "Cleaned cleanly." not in tr_cl.assistant_text:
        fail(f"parse_claude_stream_json unexpected trace: {tr_cl}")

    # 2. Codex JSONL (including shell -lc unwrapping and SKILL.md read detection)
    codex_raw = "\n".join([
        json.dumps({"type": "item.completed", "item": {"type": "command_execution", "command": "/bin/zsh -lc 'cat .agents/skills/brot/SKILL.md'"}}),
        json.dumps({"type": "item.completed", "item": {"type": "command_execution", "command": "/bin/zsh -lc 'brot skill view -o table && brot object list'"}}),
        json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": "Done via brot."}}),
    ])
    tr_cx = runner.parse_codex_jsonl(codex_raw)
    if tr_cx.bash_commands != ["cat .agents/skills/brot/SKILL.md", "brot skill view -o table && brot object list"]:
        fail(f"parse_codex_jsonl unexpected commands: {tr_cx.bash_commands}")
    if "skills/brot/SKILL.md" not in tr_cx.files_read or "Done via brot." not in tr_cx.assistant_text:
        fail(f"parse_codex_jsonl unexpected files/text: {tr_cx}")

    # 3. Antigravity stream-json (deduplicates non-DONE tool steps, reads result.response)
    agy_raw = "\n".join([
        json.dumps({"event": "step_update", "step_update": {"step_type": "tool", "state": "RUNNING", "tool_name": "run_command", "tool_info": {"parameters": {"CommandLine": "brot --version -o json"}}}}),
        json.dumps({"event": "step_update", "step_update": {"step_type": "tool", "state": "DONE", "tool_name": "run_command", "tool_info": {"parameters": {"CommandLine": "brot --version -o json"}}}}),
        json.dumps({"event": "step_update", "step_update": {"step_type": "tool", "state": "DONE", "tool_name": "read_file", "tool_info": {"parameters": {"Path": "/tmp/skills/brot/SKILL.md"}}}}),
        json.dumps({"event": "step_update", "step_update": {"step_type": "agent_response", "text_delta": "Partial"}}),
        json.dumps({"event": "result", "result": {"response": "Final verified response."}}),
    ])
    tr_ag = runner.parse_antigravity_stream_json(agy_raw)
    if tr_ag.bash_commands != ["brot --version -o json"]:
        fail(f"parse_antigravity_stream_json did not deduplicate RUNNING/DONE: {tr_ag.bash_commands}")
    if tr_ag.files_read != ["/tmp/skills/brot/SKILL.md"] or tr_ag.assistant_text != "Final verified response.":
        fail(f"parse_antigravity_stream_json unexpected files/text: {tr_ag}")

    # 4. OpenCode JSONL (tool_use for bash/read/skill with `id` + text)
    oc_raw = "\n".join([
        json.dumps({"type": "tool_use", "part": {"tool": "skill", "state": {"input": {"id": "brot"}}}}),
        json.dumps({"type": "tool_use", "part": {"tool": "bash", "state": {"input": {"command": "brot skill view -o table"}}}}),
        json.dumps({"type": "tool_use", "part": {"tool": "read", "state": {"input": {"filePath": "/tmp/skills/brot/SKILL.md"}}}}),
        json.dumps({"type": "text", "part": {"text": "All cleaned via brot."}}),
    ])
    tr_oc = runner.parse_opencode_jsonl(oc_raw)
    if tr_oc.skills_invoked != ["brot"] or tr_oc.bash_commands != ["brot skill view -o table"] or tr_oc.files_read != ["/tmp/skills/brot/SKILL.md"] or "All cleaned via brot." not in tr_oc.assistant_text:
        fail(f"parse_opencode_jsonl unexpected trace: {tr_oc}")

    # 5. Pi JSONL (tool_execution_start + message_end assistant blocks)
    pi_raw = "\n".join([
        json.dumps({"type": "tool_execution_start", "toolCallId": "c1", "toolName": "read", "args": {"path": "/tmp/skills/brot/SKILL.md"}}),
        json.dumps({"type": "tool_execution_start", "toolCallId": "c2", "toolName": "bash", "args": {"command": "brot skill view -o table"}}),
        json.dumps({"type": "message_end", "message": {"role": "assistant", "content": [{"type": "text", "text": "Pi cleaned via brot."}]}}),
    ])
    tr_pi = runner.parse_pi_jsonl(pi_raw)
    if tr_pi.bash_commands != ["brot skill view -o table"] or tr_pi.files_read != ["/tmp/skills/brot/SKILL.md"] or "Pi cleaned via brot." not in tr_pi.assistant_text:
        fail(f"parse_pi_jsonl unexpected trace: {tr_pi}")

    # 6. DeepSeek Harness (`dsh --profile headless --json`) JSONL
    dsh_raw = "\n".join([
        json.dumps({"type": "tool_call", "callId": "t1", "tool": "skill", "input": {"id": "brot"}}),
        json.dumps({"type": "tool_call", "callId": "t2", "tool": "bash", "input": {"command": "brot skill view -o table"}}),
        json.dumps({"type": "tool_call", "callId": "t3", "tool": "read_file", "input": {"path": "/tmp/skills/brot/SKILL.md"}}),
        json.dumps({"type": "final", "sessionId": "s1", "text": "DSH cleaned via brot."}),
    ])
    tr_dsh = runner.parse_deepseek_harness_jsonl(dsh_raw)
    if tr_dsh.skills_invoked != ["brot"] or tr_dsh.bash_commands != ["brot skill view -o table"] or tr_dsh.files_read != ["/tmp/skills/brot/SKILL.md"] or tr_dsh.assistant_text != "DSH cleaned via brot.":
        fail(f"parse_deepseek_harness_jsonl unexpected trace: {tr_dsh}")

    print("ok   harness trace parsers (6 harnesses)" if len(failures) == before else "done harness trace parsers")


def test_hygiene() -> None:
    before = len(failures)
    user_re = re.compile(r"/(?:Users|home)/([A-Za-z0-9._-]+)")
    gh_re = re.compile(r"github\.com[:/]([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)")
    email_re = re.compile(r"\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b")
    ts_re = re.compile(r"\b[A-Za-z0-9-]+\.ts\.net\b")
    host_re = re.compile(r"\b[A-Za-z0-9-]+-(?:MacBook|Mini|iMac|Studio)[A-Za-z0-9.-]*\b", re.I)
    hex32_re = re.compile(r"\b[0-9a-f]{32}\b")
    env_user = os.environ.get("USER", "")

    for p in sorted(L2_DIR.rglob("*")):
        if not p.is_file() or p.suffix not in (".json", ".md", ".toml", ".py"):
            continue
        txt = p.read_text(encoding="utf-8")
        for m in user_re.finditer(txt):
            if m.group(1) != "dev":
                fail(f"hygiene {p.name}: non-synthetic user path {m.group(0)!r}")
        for m in gh_re.finditer(txt):
            org, repo = m.group(1), m.group(2).removesuffix(".git")
            if org not in APPROVED_ORGS or repo not in APPROVED_REPOS:
                fail(f"hygiene {p.name}: non-synthetic GitHub URL {m.group(0)!r}")
        for m in email_re.finditer(txt):
            if m.group(1).lower() not in ("example.invalid", "example.com"):
                fail(f"hygiene {p.name}: non-synthetic email {m.group(0)!r}")
        if ts_re.search(txt):
            fail(f"hygiene {p.name}: Tailscale hostname leaked")
        if host_re.search(txt):
            fail(f"hygiene {p.name}: Apple hostname leaked")
        for m in hex32_re.finditer(txt):
            if m.group(0) != "0" * 32:
                fail(f"hygiene {p.name}: 32-hex identifier leaked {m.group(0)!r}")
        if env_user and env_user not in ("dev", "root", "runner", "ci", "vscode"):
            esc_u = re.escape(env_user)
            id_pat = re.compile(
                rf"(?:/(?:Users|home)/{esc_u}\b|\b{esc_u}@|github\.com[:/]{esc_u}/|\b{esc_u}-(?:MacBook|Mini|iMac|Studio)\b)",
                re.I,
            )
            if id_pat.search(txt):
                fail(f"hygiene {p.name}: local OS username leaked in identity-bearing field")

    print("ok   level2 hygiene" if len(failures) == before else "done level2 hygiene")


for t in (test_schema_and_coverage, test_sandboxes_and_grader, test_harness_parsers, test_hygiene):
    t()
sys.exit(1 if failures else 0)
