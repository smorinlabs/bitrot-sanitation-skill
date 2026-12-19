"""Thin-wrapper & CLI template parity tests (P32).

1. Offline checks (always run):
   - plugins/brot/skills/brot/SKILL.md is a thin stub (<= 25 lines) with
     `brot-stub: "1"`, the `brot object clean` iron law, and `brot skill view`.
   - plugins/brot/skills/brot/references/ does not exist (canonical topics live
     inside the `brot` binary).
   - plugins/brot/opencode/brot.js carries the `// brot-managed: v1` header.
   - plugins/brot/compat.toml specifies `>=0.11.0, <0.12.0`.

2. Live CLI parity check (runs when BROT_BIN is set, or when `brot` on PATH
   advertises `cli-skill-guide` and `skill-setup`):
   - Runs `<brot> skill install` into a throwaway temp HOME across Claude Code,
     Codex, OpenCode, and Antigravity.
   - Verifies SKILL.md matches plugins/brot/skills/brot/SKILL.md on every line
     except the single origin HTML comment line.
   - Verifies Claude Code, Codex, and Antigravity hook JSON objects match the
     plugin's canonical hooks/*.json files.
   - Verifies OpenCode brot.js matches plugins/brot/opencode/brot.js byte-for-byte.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / "plugins" / "brot"
SKILL_MD = PLUGIN / "skills" / "brot" / "SKILL.md"
REFS_DIR = PLUGIN / "skills" / "brot" / "references"
OPENCODE_JS = PLUGIN / "opencode" / "brot.js"
COMPAT = PLUGIN / "compat.toml"

failures = []


def fail(msg):
    failures.append(msg)
    print("FAIL", msg)


def test_thin_stub_contract():
    before = len(failures)
    if not SKILL_MD.is_file():
        fail(f"missing {SKILL_MD.relative_to(ROOT)}")
        return
    text = SKILL_MD.read_text(encoding="utf-8")
    lines = text.splitlines()
    if len(lines) > 25:
        fail(f"SKILL.md has {len(lines)} lines (thin-stub budget <= 25)")
    if 'brot-stub: "1"' not in text:
        fail('SKILL.md missing metadata brot-stub: "1"')
    if "brot skill view" not in text:
        fail("SKILL.md missing `brot skill view` bootstrap command")
    if "brot object clean" not in text:
        fail("SKILL.md missing `brot object clean` iron law")
    if REFS_DIR.exists():
        fail("plugins/brot/skills/brot/references/ should be removed (topics live in brot CLI)")
    if not OPENCODE_JS.read_text(encoding="utf-8").startswith("// brot-managed: v1\n"):
        fail("opencode/brot.js missing `// brot-managed: v1` ownership header")
    if '>=0.11.0, <0.12.0' not in COMPAT.read_text(encoding="utf-8"):
        fail("compat.toml must specify `>=0.11.0, <0.12.0`")
    print("ok   thin-stub contract" if len(failures) == before else "done thin-stub contract")


def find_compatible_brot():
    explicit = os.environ.get("BROT_BIN")
    candidate = explicit or shutil.which("brot")
    if not candidate:
        return None
    p = subprocess.run([candidate, "--version", "-o", "json"], capture_output=True, text=True)
    if p.returncode != 0:
        if explicit:
            fail(f"BROT_BIN={explicit} failed --version -o json: {p.stderr}")
        return None
    try:
        info = json.loads(p.stdout)
    except json.JSONDecodeError as e:
        if explicit:
            fail(f"BROT_BIN={explicit} returned invalid JSON: {e}")
        return None
    caps = set(info.get("capabilities") or [])
    if {"cli-skill-guide", "skill-setup"}.issubset(caps):
        return candidate
    if explicit:
        fail(f"BROT_BIN={explicit} lacks cli-skill-guide/skill-setup capabilities: {sorted(caps)}")
    return None


def test_cli_template_parity():
    brot = find_compatible_brot()
    if not brot:
        print("skip cli parity: no brot >=0.11 binary with cli-skill-guide/skill-setup (set BROT_BIN)")
        return
    before = len(failures)
    with tempfile.TemporaryDirectory() as td:
        home = Path(td)
        for rel in (".claude", ".codex", ".config/opencode", ".gemini/config"):
            (home / rel).mkdir(parents=True, exist_ok=True)
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(home),
            "XDG_CONFIG_HOME": str(home / ".config"),
            "XDG_DATA_HOME": str(home / ".local/share"),
            "XDG_STATE_HOME": str(home / ".local/state"),
            "BROT_DB": str(home / "db/brot.db"),
        }
        p = subprocess.run(
            [brot, "skill", "install", "-o", "json"],
            cwd=str(home),
            env=env,
            capture_output=True,
            text=True,
        )
        if p.returncode != 0:
            fail(f"brot skill install failed ({p.returncode}): {p.stderr}")
            return

        # 1. Thin SKILL.md parity (identical except line 7 origin comment).
        cli_stub = (home / ".claude/skills/brot/SKILL.md").read_text(encoding="utf-8").splitlines()
        plugin_stub = SKILL_MD.read_text(encoding="utf-8").splitlines()
        if len(cli_stub) != len(plugin_stub):
            fail(f"SKILL.md line count drift: cli={len(cli_stub)} plugin={len(plugin_stub)}")
        else:
            diffs = [i for i, (a, b) in enumerate(zip(cli_stub, plugin_stub)) if a != b]
            if diffs != [6]:
                fail(f"SKILL.md drifted from brot CLI on lines {diffs} (expected only origin comment line 6)")

        # 2. Claude Code hooks parity.
        cli_claude = json.loads((home / ".claude/settings.json").read_text(encoding="utf-8"))["hooks"]
        plugin_claude = json.loads((PLUGIN / "hooks/hooks.json").read_text(encoding="utf-8"))["hooks"]
        if cli_claude != plugin_claude:
            fail("Claude Code hooks/hooks.json drifted from brot skill install")

        # 3. Codex hooks parity.
        cli_codex = json.loads((home / ".codex/hooks.json").read_text(encoding="utf-8"))["hooks"]
        plugin_codex = json.loads((PLUGIN / "hooks/codex-hooks.json").read_text(encoding="utf-8"))["hooks"]
        if cli_codex != plugin_codex:
            fail("Codex hooks/codex-hooks.json drifted from brot skill install")

        # 4. Antigravity hooks parity.
        cli_agy = json.loads((home / ".gemini/config/hooks.json").read_text(encoding="utf-8"))["brot"]
        plugin_agy = json.loads((PLUGIN / "hooks/antigravity-hooks.json").read_text(encoding="utf-8"))["brot"]
        if cli_agy != plugin_agy:
            fail("Antigravity hooks/antigravity-hooks.json drifted from brot skill install")

        # 5. OpenCode brot.js byte-for-byte parity.
        cli_oc = (home / ".config/opencode/plugins/brot.js").read_bytes()
        plugin_oc = OPENCODE_JS.read_bytes()
        if cli_oc != plugin_oc:
            fail("OpenCode plugins/brot/opencode/brot.js drifted from brot skill install")

    print("ok   cli parity" if len(failures) == before else "done cli parity")


for t in (test_thin_stub_contract, test_cli_template_parity):
    t()
sys.exit(1 if failures else 0)
