"""Hook declaration tests (design §7).

1. Text: every command has the guarded form and names the right harness.
2. Antigravity structure & sync: named hook group, flat SessionStart/Stop,
   grouped PreToolUse and PostToolUse matchers, byte-identical source and
   generated hooks.json, and generated .antigravity-plugin/plugin.json +
   .agents/plugins.json.
3. Borg One structure: valid TOML (`hooks/borg1-hooks.toml`), all 4 events,
   `format = "claude"`, expected matchers (`SessionEnd` `"*"`, `PreToolUse`
   `"Bash|Monitor"`, `PostToolUse` `"Bash|Write"`), unique names, and guarded
   commands.
4. Missing brot: every shell-guarded command exits 0 without brot on PATH
   (empty output on Claude Code/Codex/Borg One; valid JSON `{}` on Antigravity).
5. Stability (HC-06a): hook files equal the latest release tag's, unless
   HOOK_CHANGE_FLAGGED=1 (the release notes flag a hook change, DS-05).
6. Replay: with BROT_FIXTURES set to a directory of captured payloads
   (<harness>/<NativeEvent>[.<case>].json), each declared command records a
   non-error hook event in a throwaway database. Skipped, and said so, without it
   (and Borg One replay skips cleanly if fixtures are absent or the installed
   brot does not yet support `borg1`).

Run: python3 -I tests/hooks.py
"""
import json, os, re, shutil, sqlite3, subprocess, sys, tempfile, tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / "plugins" / "brot"
FILES = {"claude-code": PLUGIN / "hooks" / "hooks.json",
         "codex": PLUGIN / "hooks" / "codex-hooks.json"}
AGY_SRC = PLUGIN / "hooks" / "antigravity-hooks.json"
AGY_GEN = PLUGIN / "hooks.json"
AGY_MANIFEST = PLUGIN / ".antigravity-plugin" / "plugin.json"
AGY_PLUGINS_CFG = ROOT / ".agents" / "plugins.json"
AGY_PRE_TOOL_MATCHER = "run_command"
AGY_POST_TOOL_MATCHER = "run_command|write_file|write_to_file"
AGY_FLAT_EVENTS = ("SessionStart", "PreInvocation", "PostInvocation", "Stop")
AGY_GROUPED_EVENTS = ("PreToolUse", "PostToolUse")
BORG1 = PLUGIN / "hooks" / "borg1-hooks.toml"
BORG1_MATCHERS = {
    "SessionStart": None,
    "SessionEnd": "*",
    "PreToolUse": "Bash|Monitor",
    "PostToolUse": "Bash|Write",
}
BORG1_ALLOWED_KEYS = {"name", "matcher", "format", "command", "timeout", "on_failure", "locked"}

GUARD = re.compile(r"^if command -v brot >/dev/null 2>&1; then brot hook (\S+) (\S+); fi$")
AGY_GUARD = re.compile(
    r"^if command -v brot >/dev/null 2>&1; then brot hook (antigravity) (\S+); else printf '\{\}\\n'; fi$"
)
EXPECTED = {
    "claude-code": {"SessionStart": "session-start", "SessionEnd": "session-end",
                    "PreToolUse": "pre-tool", "PostToolUse": "post-tool-use",
                    "PostToolUseFailure": "post-tool-use-failure",
                    "SubagentStart": "subagent-start", "SubagentStop": "subagent-stop",
                    "PostCompact": "post-compact"},
    "codex": {"SessionStart": "session-start", "SessionEnd": "session-end",
              "PreToolUse": "pre-tool", "PostToolUse": "post-tool-use",
              "SubagentStart": "subagent-start", "SubagentStop": "subagent-stop",
              "PostCompact": "post-compact"},
    "muse": {"SessionStart": "session-start", "SessionEnd": "session-end",
             "PreToolUse": "pre-tool", "PostToolUse": "post-tool-use",
             "PostToolUseFailure": "post-tool-use-failure",
             "SubagentStart": "subagent-start", "SubagentStop": "subagent-stop",
             "PostCompact": "post-compact"},
    "antigravity": {"SessionStart": "session-start",
                    "PreToolUse": "pre-tool",
                    "PostToolUse": "post-tool-use",
                    "Stop": "stop"},
    "borg1": {"SessionStart": "session-start",
              "SessionEnd": "session-end",
              "PreToolUse": "pre-tool",
              "PostToolUse": "post-tool-use"},
}
OPENCODE_PKG = PLUGIN / "opencode" / "package.json"
DEEPSEEK_PKG = PLUGIN / "deepseek-harness" / "package.json"
MUSE = PLUGIN / ".muse-plugin" / "plugin.json"
MUSE_HOOKS = PLUGIN / "hooks" / "muse-hooks.json"
failures = []

def fail(msg):
    failures.append(msg)
    print("FAIL", msg)

def commands(harness):
    """Native event -> argv to run. Shell commands run through /bin/sh."""
    if harness == "muse":
        hooks = json.loads(MUSE.read_text())["capabilities"]["hooks"]
        return {h["event"]: h["command"] for h in hooks}
    if harness == "antigravity":
        data = json.loads(AGY_GEN.read_text())
        out = {}
        for group in data.values():
            if not isinstance(group, dict):
                continue
            for event in AGY_FLAT_EVENTS:
                for h in group.get(event, []):
                    out[event] = ["/bin/sh", "-c", h["command"]]
            for event in AGY_GROUPED_EVENTS:
                for g in group.get(event, []):
                    for h in g["hooks"]:
                        out[event] = ["/bin/sh", "-c", h["command"]]
        return out
    if harness == "borg1":
        data = tomllib.loads(BORG1.read_text())
        out = {}
        hooks = data.get("hooks", {})
        if isinstance(hooks, dict):
            for event, entries in hooks.items():
                if not isinstance(entries, list):
                    continue
                for h in entries:
                    if isinstance(h, dict) and isinstance(h.get("command"), str):
                        out[event] = ["/bin/sh", "-c", h["command"]]
        return out
    data = json.loads(FILES[harness].read_text())
    out = {}
    for event, groups in data["hooks"].items():
        for g in groups:
            for h in g["hooks"]:
                out[event] = ["/bin/sh", "-c", h["command"]]
    return out

def test_text():
    for harness, want in EXPECTED.items():
        got = commands(harness)
        if set(got) != set(want):
            fail(f"{harness}: events {sorted(got)} != {sorted(want)}")
        for event, argv in got.items():
            if harness == "muse":
                want_argv = ["brot", "hook", "muse", want.get(event)]
                if argv != want_argv:
                    fail(f"muse {event}: argv {argv}, want {want_argv}")
                continue
            cmd = argv[2]
            pattern = AGY_GUARD if harness == "antigravity" else GUARD
            m = pattern.match(cmd)
            if not m:
                fail(f"{harness} {event}: command not in the guarded form: {cmd!r}")
            elif m.groups() != (harness, want.get(event)):
                fail(f"{harness} {event}: names {m.groups()}, want {(harness, want.get(event))}")
    if not MUSE_HOOKS.is_file():
        fail(f"muse: missing generated fragment {MUSE_HOOKS.relative_to(ROOT)}")
    else:
        frag = json.loads(MUSE_HOOKS.read_text())
        manifest_hooks = json.loads(MUSE.read_text())["capabilities"]["hooks"]
        if frag.get("hooks") != manifest_hooks:
            fail("muse: hooks/muse-hooks.json drifted from .muse-plugin/plugin.json capabilities.hooks")
    print("ok   text" if not failures else "done text")

def test_antigravity_structure():
    before = len(failures)
    if not AGY_SRC.is_file():
        fail(f"antigravity: missing {AGY_SRC.relative_to(ROOT)}")
        return
    if not AGY_GEN.is_file():
        fail(f"antigravity: missing {AGY_GEN.relative_to(ROOT)}")
        return
    if AGY_GEN.read_bytes() != AGY_SRC.read_bytes():
        fail("antigravity: plugins/brot/hooks.json is out of sync with hooks/antigravity-hooks.json")

    data = json.loads(AGY_GEN.read_text())
    if not isinstance(data, dict) or set(data) != {"brot"}:
        fail(f"antigravity: top-level keys {sorted(data) if isinstance(data, dict) else type(data)}, want ['brot']")
    else:
        group = data["brot"]
        if not isinstance(group, dict):
            fail("antigravity: 'brot' hook group is not an object")
        else:
            want_keys = set(EXPECTED["antigravity"])
            got_keys = set(group) - {"enabled"}
            if got_keys != want_keys:
                fail(f"antigravity: hook group events {sorted(got_keys)}, want {sorted(want_keys)}")
            if "enabled" in group and not isinstance(group["enabled"], bool):
                fail("antigravity: 'enabled' must be a boolean")
            for event in ("SessionStart", "Stop"):
                handlers = group.get(event)
                if not isinstance(handlers, list) or len(handlers) != 1:
                    fail(f"antigravity {event}: expected flat list of 1 handler, got {handlers!r}")
                else:
                    h = handlers[0]
                    if not isinstance(h, dict) or h.get("type") != "command" or not isinstance(h.get("command"), str):
                        fail(f"antigravity {event}: invalid flat handler {h!r}")
                    if "hooks" in h or "matcher" in h:
                        fail(f"antigravity {event}: flat event must not wrap in matcher/hooks: {h!r}")
            for event, want_matcher in (("PreToolUse", AGY_PRE_TOOL_MATCHER),
                                        ("PostToolUse", AGY_POST_TOOL_MATCHER)):
                entries = group.get(event)
                if not isinstance(entries, list) or len(entries) != 1:
                    fail(f"antigravity {event}: expected grouped list of 1 entry, got {entries!r}")
                else:
                    entry = entries[0]
                    if not isinstance(entry, dict) or entry.get("matcher") != want_matcher:
                        fail(f"antigravity {event}: matcher {entry.get('matcher') if isinstance(entry, dict) else None!r}, want {want_matcher!r}")
                    handlers = entry.get("hooks") if isinstance(entry, dict) else None
                    if not isinstance(handlers, list) or len(handlers) != 1:
                        fail(f"antigravity {event}: expected 1 handler, got {handlers!r}")
                    elif handlers[0].get("type") != "command" or not isinstance(handlers[0].get("command"), str):
                        fail(f"antigravity {event}: invalid handler {handlers[0]!r}")

    if not AGY_MANIFEST.is_file():
        fail(f"antigravity: missing {AGY_MANIFEST.relative_to(ROOT)}")
    else:
        manifest = json.loads(AGY_MANIFEST.read_text())
        hooks_src = manifest.get("extensions", {}).get("harness-kit", {}).get("hooksSource")
        if hooks_src != "./hooks/antigravity-hooks.json":
            fail(f"antigravity: manifest hooksSource {hooks_src!r}, want './hooks/antigravity-hooks.json'")

    if not AGY_PLUGINS_CFG.is_file():
        fail(f"antigravity: missing {AGY_PLUGINS_CFG.relative_to(ROOT)}")
    else:
        cfg = json.loads(AGY_PLUGINS_CFG.read_text())
        entries = cfg.get("entries")
        if not isinstance(entries, list) or not any(isinstance(e, dict) and e.get("path") == "plugins" for e in entries):
            fail(f"antigravity: .agents/plugins.json missing plugins entry: {cfg!r}")

    print("ok   antigravity" if len(failures) == before else "done antigravity")

def test_borg1_structure():
    before = len(failures)
    if not BORG1.is_file():
        fail(f"borg1: missing {BORG1.relative_to(ROOT)}")
        print("done borg1")
        return
    try:
        data = tomllib.loads(BORG1.read_text())
    except tomllib.TOMLDecodeError as e:
        fail(f"borg1: invalid TOML in {BORG1.relative_to(ROOT)}: {e}")
        print("done borg1")
        return

    if not isinstance(data, dict) or set(data) != {"hooks"}:
        fail(f"borg1: top-level keys {sorted(data) if isinstance(data, dict) else type(data)}, want ['hooks']")
    else:
        hooks = data["hooks"]
        if not isinstance(hooks, dict):
            fail("borg1: 'hooks' table is not an object")
        else:
            want_events = set(EXPECTED["borg1"])
            got_events = set(hooks)
            if got_events != want_events:
                fail(f"borg1: hook events {sorted(got_events)}, want {sorted(want_events)}")
            seen_names = set()
            for event, want_matcher in BORG1_MATCHERS.items():
                entries = hooks.get(event)
                if not isinstance(entries, list) or len(entries) != 1:
                    fail(f"borg1 {event}: expected list of 1 hook table, got {entries!r}")
                    continue
                entry = entries[0]
                if not isinstance(entry, dict):
                    fail(f"borg1 {event}: hook entry is not a table: {entry!r}")
                    continue
                unknown = set(entry) - BORG1_ALLOWED_KEYS
                if unknown:
                    fail(f"borg1 {event}: unknown keys {sorted(unknown)}")
                if entry.get("format") != "claude":
                    fail(f"borg1 {event}: format {entry.get('format')!r}, want 'claude'")
                if want_matcher is None:
                    if "matcher" in entry:
                        fail(f"borg1 {event}: unexpected matcher {entry.get('matcher')!r}, want omitted")
                elif entry.get("matcher") != want_matcher:
                    fail(f"borg1 {event}: matcher {entry.get('matcher')!r}, want {want_matcher!r}")
                name = entry.get("name")
                if not isinstance(name, str) or not name or name.strip() != name:
                    fail(f"borg1 {event}: missing or invalid name {name!r}")
                elif name in seen_names:
                    fail(f"borg1 {event}: duplicate hook name {name!r}")
                else:
                    seen_names.add(name)
                cmd = entry.get("command")
                if not isinstance(cmd, str):
                    fail(f"borg1 {event}: missing or non-string command {cmd!r}")
                else:
                    m = GUARD.match(cmd)
                    if not m or m.groups() != ("borg1", EXPECTED["borg1"][event]):
                        fail(f"borg1 {event}: command does not match guarded borg1 form: {cmd!r}")

    print("ok   borg1" if len(failures) == before else "done borg1")

def test_missing_brot():
    before = len(failures)
    env = {"PATH": "/usr/bin:/bin", "HOME": tempfile.mkdtemp()}
    for harness in ("claude-code", "codex", "antigravity", "borg1"):  # Muse runs argv: no shell guard (design §3.2)
        for event, argv in commands(harness).items():
            p = subprocess.run(argv, input=b"{}", env=env, capture_output=True)
            if harness == "antigravity":
                if p.returncode != 0 or p.stdout != b"{}\n" or p.stderr:
                    fail(f"{harness} {event}: without brot exit={p.returncode} out={p.stdout!r} err={p.stderr!r}")
            elif p.returncode != 0 or p.stdout or p.stderr:
                fail(f"{harness} {event}: without brot exit={p.returncode} out={p.stdout!r} err={p.stderr!r}")
    print("ok   missing brot" if len(failures) == before else "done missing brot")

def test_stability():
    before = len(failures)
    tags = subprocess.run(["git", "-C", str(ROOT), "tag", "--list", "v*", "--sort=-v:refname"],
                          capture_output=True, text=True).stdout.split()
    if not tags:
        print("skip stability: no release tag yet")
        return
    if os.environ.get("HOOK_CHANGE_FLAGGED") == "1":
        print("skip stability: HOOK_CHANGE_FLAGGED=1")
        return
    for f in list(FILES.values()) + [AGY_SRC, AGY_GEN, BORG1, MUSE_HOOKS, MUSE]:
        rel = f.relative_to(ROOT).as_posix()
        old = subprocess.run(["git", "-C", str(ROOT), "show", f"{tags[0]}:{rel}"], capture_output=True)
        if old.returncode != 0:
            continue  # file is new since the tag: adding a harness is allowed
        cur = f.read_bytes()
        if rel.endswith(".muse-plugin/plugin.json"):
            old_hooks = json.loads(old.stdout).get("capabilities", {}).get("hooks")
            if json.loads(cur).get("capabilities", {}).get("hooks") != old_hooks:
                fail(f"{rel}: hooks changed since {tags[0]}")
        elif cur != old.stdout:
            fail(f"{rel}: changed since {tags[0]}")
    print("ok   stability" if len(failures) == before else "done stability")

def brot_supports_harness(harness, tmp, base_env):
    """Return True if the installed brot binary recognizes `harness`."""
    probe_db = tmp / f"probe-{harness}.db"
    probe_env = dict(base_env, BROT_DB=str(probe_db))
    subprocess.run(["brot", "doctor", "--fix"], env=probe_env, capture_output=True, check=True)
    p = subprocess.run(["brot", "hook", harness, "probe-support"],
                       input=b"{}", env=probe_env, capture_output=True)
    if p.returncode != 0:
        return False
    con = sqlite3.connect(probe_db)
    row = con.execute("SELECT 1 FROM hook_events WHERE harness = ? LIMIT 1", (harness,)).fetchone()
    con.close()
    return row is not None

def test_replay():
    before = len(failures)
    fixtures = os.environ.get("BROT_FIXTURES")
    if not fixtures:
        print("skip replay: BROT_FIXTURES is not set")
        return
    if not shutil.which("brot"):
        fail("replay: BROT_FIXTURES is set but brot is not on PATH")
        return
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        home = tmp / "home"
        home.mkdir()
        db = tmp / "brot.db"
        env = dict(
            os.environ,
            HOME=str(home),
            BROT_DB=str(db),
            XDG_DATA_HOME=str(tmp / "data"),
            XDG_STATE_HOME=str(tmp / "state"),
            XDG_CONFIG_HOME=str(tmp / "config"),
        )
        env.pop("BROT_SESSION", None)
        env.pop("BROT_CONFIG", None)
        subprocess.run(["brot", "doctor", "--fix"], env=env, capture_output=True, check=True)
        n = 0
        for harness in EXPECTED:
            cmds = commands(harness)
            harness_dir = Path(fixtures) / harness
            fx_files = [
                fx for fx in sorted(harness_dir.glob("*.json"))
                if not fx.name.endswith(".env.json") and fx.name.split(".")[0] in cmds
            ] if harness_dir.is_dir() else []
            if harness == "borg1":
                if not fx_files:
                    print(f"skip replay (borg1): no fixtures in {harness_dir}")
                    continue
                if not brot_supports_harness("borg1", tmp, env):
                    print("skip replay (borg1): installed brot does not support harness 'borg1' yet")
                    continue
            for fx in fx_files:
                event = fx.name.split(".")[0]
                con = sqlite3.connect(db)
                prev_id = con.execute("SELECT COALESCE(MAX(id), 0) FROM hook_events").fetchone()[0]
                con.close()
                p = subprocess.run(cmds[event], input=fx.read_bytes(),
                                   env=env, capture_output=True)
                con = sqlite3.connect(db)
                row = con.execute(
                    "SELECT harness, event, outcome FROM hook_events WHERE id > ? ORDER BY id DESC LIMIT 1",
                    (prev_id,),
                ).fetchone()
                con.close()
                want = (harness, EXPECTED[harness][event])
                if p.returncode != 0:
                    fail(f"replay {harness}/{fx.name}: exit {p.returncode}")
                elif not row or row[:2] != want:
                    fail(f"replay {harness}/{fx.name}: last hook event {row}, want {want}")
                elif row[2] == "error":
                    fail(f"replay {harness}/{fx.name}: outcome error")
                elif harness == "antigravity":
                    if p.stderr:
                        fail(f"replay {harness}/{fx.name}: non-empty stderr {p.stderr!r}")
                    try:
                        parsed_out = json.loads(p.stdout)
                    except json.JSONDecodeError as e:
                        fail(f"replay {harness}/{fx.name}: stdout not valid JSON ({e}): {p.stdout!r}")
                    else:
                        if not isinstance(parsed_out, dict):
                            fail(f"replay {harness}/{fx.name}: stdout JSON not an object: {parsed_out!r}")
                elif harness == "borg1":
                    if p.stderr:
                        fail(f"replay {harness}/{fx.name}: non-empty stderr {p.stderr!r}")
                    elif p.stdout:
                        try:
                            parsed_out = json.loads(p.stdout)
                        except json.JSONDecodeError as e:
                            fail(f"replay {harness}/{fx.name}: stdout not valid JSON ({e}): {p.stdout!r}")
                        else:
                            if not isinstance(parsed_out, dict):
                                fail(f"replay {harness}/{fx.name}: stdout JSON not an object: {parsed_out!r}")
                n += 1
        print(f"ok   replay ({n} payloads)" if len(failures) == before else f"done replay ({n} payloads)")

def test_versions():
    before = len(failures)
    meta = re.search(r'^version = "([^"]+)"', (PLUGIN / "plugin.meta.toml").read_text(), re.M).group(1)
    for f in (MUSE, PLUGIN / ".claude-plugin" / "plugin.json",
              PLUGIN / ".codex-plugin" / "plugin.json", AGY_MANIFEST,
              OPENCODE_PKG, DEEPSEEK_PKG, PLUGIN / "package.json"):
        v = json.loads(f.read_text()).get("version")
        if v != meta:
            fail(f"{f.relative_to(ROOT)}: version {v}, plugin.meta.toml has {meta}")
    print("ok   versions" if len(failures) == before else "done versions")

def test_corpus_replay():
    import importlib.util
    spec = importlib.util.spec_from_file_location("corpus_replay", Path(__file__).with_name("corpus_replay.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.run_eval_corpus_replay(PLUGIN, commands, fail)

for t in (test_text, test_antigravity_structure, test_borg1_structure, test_versions, test_missing_brot, test_stability, test_replay, test_corpus_replay):
    t()
sys.exit(1 if failures else 0)
