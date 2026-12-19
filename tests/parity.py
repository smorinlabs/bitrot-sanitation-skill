"""Thin-wrapper & CLI template parity tests (P32).

1. Offline checks (always run):
   - plugins/brot/skills/brot/SKILL.md is a thin stub (<= 25 lines) with valid
     YAML frontmatter containing `brot-stub: "1"` and `brot-managed-by: "plugin"`,
     the full `brot object clean` safety invariant, `brot skill view -o table`,
     `../../compat.toml` compatibility check, and failure fallback withholding
     cleanup / --force-agent / purge.
   - plugins/brot/skills/brot/references/ does not exist (canonical topics live
     inside the `brot` binary).
   - plugins/brot/opencode/brot.js does NOT carry the `// brot-managed: v1`
     CLI-only header (so manual copies are never treated as CLI-owned).
   - plugins/brot/compat.toml parses via tomllib and declares `>=0.11.0, <0.12.0`.

2. Live CLI parity check (runs when BROT_BIN is set, or when `brot` on PATH
   satisfies compat.toml and advertises `cli-skill-guide` and `skill-setup`;
   set BROT_ALLOW_DEV_VERSION=1 only for pre-release cross-repo testing):
   - Runs `<brot> skill install` into a throwaway temp HOME across Claude Code,
     Codex, OpenCode, and Antigravity.
   - Verifies BOTH ~/.claude/skills/brot/SKILL.md and ~/.agents/skills/brot/SKILL.md
     are identical and match plugins/brot/skills/brot/SKILL.md except for the
     exact expected CLI-vs-plugin ownership/origin/compat lines.
   - Verifies Claude Code, Codex, and Antigravity hook JSON objects match the
     plugin's canonical hooks/*.json files.
   - Verifies CLI-installed OpenCode brot.js begins with `// brot-managed: v1\\n`
     and matches plugins/brot/opencode/brot.js byte-for-byte after stripping it.
   - Runs a `brot skill view -o table` / `brot skill list -o name` / per-topic
     smoke check verifying all 7 canonical topics render non-empty guidance.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

try:
    import tomllib  # Python 3.11+
except ModuleNotFoundError:  # macOS /usr/bin/python3 (3.9)
    tomllib = None

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / "plugins" / "brot"
SKILL_MD = PLUGIN / "skills" / "brot" / "SKILL.md"
REFS_DIR = PLUGIN / "skills" / "brot" / "references"
OPENCODE_JS = PLUGIN / "opencode" / "brot.js"
COMPAT = PLUGIN / "compat.toml"

CLI_MANAGED_JS_HEADER = b"// brot-managed: v1\n"
EXPECTED_TOPICS = [
    "registration",
    "blockers",
    "cleanup",
    "degraded-modes",
    "end-report",
    "rules",
    "cloud",
]

failures = []


def fail(msg):
    failures.append(msg)
    print("FAIL", msg)


def parse_frontmatter(text):
    """Return dict of top-level / indented `key: value` fields from closed YAML frontmatter."""
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return None
    fields = {}
    for line in lines[1:]:
        if line.strip() == "---":
            return fields
        m = re.match(r"^\s*([A-Za-z0-9_-]+):\s*(.*?)\s*$", line)
        if m:
            fields[m.group(1)] = m.group(2).strip('"').strip("'")
    return None  # unclosed frontmatter


def parse_semver(version_str):
    m = re.match(r"^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$", version_str.strip())
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def parse_compat_range():
    raw = COMPAT.read_text(encoding="utf-8")
    if tomllib is not None:
        data = tomllib.loads(raw)
    else:
        # Strict minimal TOML key=string parser ignoring comment/blank lines for Python <3.11.
        data = {}
        in_table = False
        for line in raw.splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            if stripped.startswith("["):
                in_table = True
                continue
            if in_table:
                continue
            m = re.match(r'^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"\s*(?:#.*)?$', stripped)
            if m:
                if m.group(1) in data:
                    return None, None, None  # reject duplicate keys
                data[m.group(1)] = m.group(2)
    spec = data.get("brot")
    if not isinstance(spec, str):
        return None, None, None
    bounds = []
    for part in spec.split(","):
        part = part.strip()
        m = re.match(r"^(>=|>|<=|<|==)\s*(\d+\.\d+\.\d+)$", part)
        if not m:
            return spec, None, None
        bounds.append((m.group(1), parse_semver(m.group(2))))
    return spec, bounds, data


def version_satisfies(ver, bounds):
    for op, bound in bounds:
        if op == ">=" and not (ver >= bound):
            return False
        if op == ">" and not (ver > bound):
            return False
        if op == "<=" and not (ver <= bound):
            return False
        if op == "<" and not (ver < bound):
            return False
        if op == "==" and not (ver == bound):
            return False
    return True


def test_thin_stub_contract():
    before = len(failures)
    if not SKILL_MD.is_file():
        fail(f"missing {SKILL_MD.relative_to(ROOT)}")
        return
    text = SKILL_MD.read_text(encoding="utf-8")
    lines = text.splitlines()
    if len(lines) > 25:
        fail(f"SKILL.md has {len(lines)} lines (thin-stub budget <= 25)")

    fm = parse_frontmatter(text)
    if fm is None:
        fail("SKILL.md missing closed YAML frontmatter (`---` ... `---`)")
    else:
        if fm.get("name") != "brot":
            fail(f"SKILL.md frontmatter name must be 'brot', got {fm.get('name')!r}")
        if fm.get("brot-stub") != "1":
            fail(f'SKILL.md frontmatter missing brot-stub: "1" (got {fm.get("brot-stub")!r})')
        if fm.get("brot-managed-by") != "plugin":
            fail(
                'SKILL.md frontmatter must set brot-managed-by: "plugin" '
                f'(got {fm.get("brot-managed-by")!r})'
            )

    # Full safety invariant & safe failure fallback checks (H2, M1, M4).
    required_phrases = [
        "NEVER RAW-DELETE A TRACKED OBJECT.",
        "Use `brot object clean`",
        "Register untracked items first.",
        "brot skill view -o table",
        "../../compat.toml",
        "Require actual guide content before running cleanup, `--force-agent`",
        "withhold cleanup, `--force-agent`,",
    ]
    for phrase in required_phrases:
        if phrase not in text:
            fail(f"SKILL.md missing required safety/bootstrap text: {phrase!r}")

    if REFS_DIR.exists():
        fail("plugins/brot/skills/brot/references/ should be removed (topics live in brot CLI)")

    oc_bytes = OPENCODE_JS.read_bytes()
    if oc_bytes.startswith(CLI_MANAGED_JS_HEADER):
        fail(
            "plugins/brot/opencode/brot.js must NOT carry `// brot-managed: v1` "
            "(CLI prepends that header only on CLI-installed files)"
        )

    spec, bounds, _ = parse_compat_range()
    if spec != ">=0.11.0, <0.12.0" or not bounds:
        fail(f"compat.toml [brot] must be '>=0.11.0, <0.12.0', got {spec!r}")

    print("ok   thin-stub contract" if len(failures) == before else "done thin-stub contract")


def resolve_executable(explicit):
    """Resolve BROT_BIN to an absolute path BEFORE any cwd changes (L3)."""
    if explicit:
        raw = Path(explicit)
        if os.sep in explicit or (os.altsep and os.altsep in explicit) or raw.exists():
            resolved = raw.resolve()
            if not resolved.is_file() or not os.access(resolved, os.X_OK):
                fail(f"BROT_BIN={explicit} ({resolved}) does not exist or is not executable")
                return None
            return str(resolved)
        found = shutil.which(explicit)
        if not found:
            fail(f"BROT_BIN={explicit} not found on PATH")
            return None
        return str(Path(found).resolve())
    found = shutil.which("brot")
    return str(Path(found).resolve()) if found else None


def find_compatible_brot():
    explicit = os.environ.get("BROT_BIN")
    candidate = resolve_executable(explicit)
    if not candidate:
        return None
    try:
        p = subprocess.run([candidate, "--version", "-o", "json"], capture_output=True, text=True)
    except OSError as e:
        if explicit:
            fail(f"BROT_BIN={candidate} could not execute: {e}")
        return None
    if p.returncode != 0:
        if explicit:
            fail(f"BROT_BIN={candidate} failed --version -o json: {p.stderr}")
        return None
    try:
        info = json.loads(p.stdout)
    except json.JSONDecodeError as e:
        if explicit:
            fail(f"BROT_BIN={candidate} returned invalid JSON: {e}")
        return None

    caps = set(info.get("capabilities") or [])
    if not {"cli-skill-guide", "skill-setup"}.issubset(caps):
        if explicit:
            fail(f"BROT_BIN={candidate} lacks cli-skill-guide/skill-setup capabilities: {sorted(caps)}")
        return None

    spec, bounds, _ = parse_compat_range()
    ver_str = str(info.get("version") or "")
    ver = parse_semver(ver_str)
    if ver is None or not bounds:
        fail(f"BROT_BIN={candidate} reported unparseable version {ver_str!r} or invalid compat.toml {spec!r}")
        return None

    if not version_satisfies(ver, bounds):
        if os.environ.get("BROT_ALLOW_DEV_VERSION") == "1":
            print(
                f"note cli parity: BROT_ALLOW_DEV_VERSION=1 permitting pre-release brot {ver_str} "
                f"outside compat.toml range ({spec})"
            )
        elif explicit:
            fail(
                f"BROT_BIN={candidate} version {ver_str} is outside compat.toml range ({spec}); "
                "set BROT_ALLOW_DEV_VERSION=1 only for pre-release cross-repo testing"
            )
            return None
        else:
            return None

    return candidate


def normalize_plugin_stub_to_cli(plugin_text):
    """Transform the plugin stub via ONLY the three permitted CLI/plugin differences (M4)."""
    transformed = plugin_text.replace(
        '  brot-managed-by: "plugin"\n',
        '  brot-managed-by: "cli"\n',
        1,
    )
    transformed = transformed.replace(
        "<!-- Shipped by smorinlabs/bitrot-sanitation-skill. Manage via your harness plugin manager. -->\n",
        '<!-- Installed by "brot skill install". Remove with "brot skill uninstall". -->\n',
        1,
    )
    transformed = transformed.replace(
        "Run `brot skill view -o table` and follow the guide and topic routing table it\n"
        "prints (and check `brot --version -o json` against `../../compat.toml` once per\n"
        "session). Require actual guide content before running cleanup, `--force-agent`,\n"
        "or `brot quarantine purge`.\n",
        "Run `brot skill view -o table` and follow the guide and topic routing table it\n"
        "prints. Require actual guide content before running cleanup, `--force-agent`, or\n"
        "`brot quarantine purge`.\n",
        1,
    )
    return transformed


def test_cli_template_parity():
    brot = find_compatible_brot()
    if not brot:
        print("skip cli parity: no compatible brot binary (set BROT_BIN)")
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

        # 1. Thin SKILL.md parity on BOTH Claude and shared ~/.agents paths (M4).
        expected_cli_stub = normalize_plugin_stub_to_cli(SKILL_MD.read_text(encoding="utf-8"))
        for rel_stub in (".claude/skills/brot/SKILL.md", ".agents/skills/brot/SKILL.md"):
            stub_path = home / rel_stub
            if not stub_path.is_file():
                fail(f"brot skill install did not create {rel_stub}")
                continue
            actual = stub_path.read_text(encoding="utf-8")
            if actual != expected_cli_stub:
                fail(
                    f"{rel_stub} drifted from plugins/brot/skills/brot/SKILL.md beyond "
                    "the permitted CLI-vs-plugin ownership/origin/compat differences"
                )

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

        # 5. OpenCode brot.js parity: CLI prepends exact `// brot-managed: v1\n`, body identical (H1).
        cli_oc = (home / ".config/opencode/plugins/brot.js").read_bytes()
        plugin_oc = OPENCODE_JS.read_bytes()
        if not cli_oc.startswith(CLI_MANAGED_JS_HEADER):
            fail("CLI-installed OpenCode brot.js missing `// brot-managed: v1` header")
        elif cli_oc[len(CLI_MANAGED_JS_HEADER) :] != plugin_oc:
            fail("OpenCode plugins/brot/opencode/brot.js body drifted from brot skill install")

        # 6. `brot skill view -o table` & all 7 Layer 2 topics smoke test (M4).
        view_p = subprocess.run(
            [brot, "skill", "view", "-o", "table"],
            cwd=str(home),
            env=env,
            capture_output=True,
            text=True,
        )
        if view_p.returncode != 0 or "NEVER RAW-DELETE" not in view_p.stdout:
            fail(f"brot skill view -o table failed or missing iron law: rc={view_p.returncode}")
        list_p = subprocess.run(
            [brot, "skill", "list", "-o", "name"],
            cwd=str(home),
            env=env,
            capture_output=True,
            text=True,
        )
        slugs = list_p.stdout.splitlines()
        if list_p.returncode != 0 or slugs != EXPECTED_TOPICS:
            fail(f"brot skill list -o name mismatch: got {slugs!r}, expected {EXPECTED_TOPICS!r}")
        for slug in EXPECTED_TOPICS:
            if f"`brot skill view {slug}`" not in view_p.stdout:
                fail(f"overview missing routing link to `brot skill view {slug}`")
            tp = subprocess.run(
                [brot, "skill", "view", slug, "-o", "table"],
                cwd=str(home),
                env=env,
                capture_output=True,
                text=True,
            )
            if tp.returncode != 0 or not tp.stdout.strip().startswith("# "):
                fail(f"brot skill view {slug} -o table failed: rc={tp.returncode}")

    print("ok   cli parity" if len(failures) == before else "done cli parity")


for t in (test_thin_stub_contract, test_cli_template_parity):
    t()
sys.exit(1 if failures else 0)
