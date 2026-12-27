"""Thin-wrapper, capability contract, and one-way asset parity tests (#6).

1. Offline checks (always run):
   - plugins/brot/compat.toml parses via Python stdlib `tomllib`, declares
     `schema_version = 1`, `required_capabilities = ["guide-v1", "hook-v1"]`,
     and `optional_capabilities = ["hook-v2"]`, with no hard semver upper-cap.
   - plugins/brot/skills/brot/SKILL.md is a thin stub (<= 25 lines) with closed
     frontmatter (`name: brot`, Candidate v2 action-scoped `description`
     carving `session-loose-ends`, `metadata.brot-stub: "1"`,
     `metadata.brot-managed-by: "plugin"`), exact plugin origin comment, full
     `brot object clean` + cloud print-only + `mark-cleaned` invariant,
     `brot skill view -o table`, `brot skill compat -o json` (`guide-v1`,
     `hook-v1`), missing-`brot` install URL + no-substitute-registry rule, and
     failure fallback withholding cleanup / `--force-agent` /
     `brot quarantine purge` without any dry-run exception.
   - plugins/brot/skills/brot/references/ does not exist (canonical topics live
     inside the `brot` binary).
   - plugins/brot/opencode/brot.js does NOT carry the `// brot-managed: v1`
     CLI-only header.
   - plugins/brot/hooks/muse-hooks.json exists and its `hooks` array matches
     plugins/brot/.muse-plugin/plugin.json `capabilities.hooks`.

2. Live CLI parity check (runs when BROT_BIN is set, or when `brot` on PATH
   supports `brot skill compat -o json` and satisfies compat.toml):
   - Runs `brot skill compat -o json` with the capabilities from compat.toml
     and verifies `compatible == true`, zero missing required capabilities, and
     fail-closed rejection when an unknown required capability is requested.
   - Runs `brot skill generate --target plugin --group skill --group compat
     --group hooks --out plugins/brot --check -o json` (explicitly excluding
     `--group adapters`) and verifies every generated asset is in sync.
   - Runs `brot skill view -o table`, `brot skill list -o name`, and every
     `brot skill view <topic> -o table` WITH `BROT_OUTPUT=name` in env to prove
     `-o table` overrides `BROT_OUTPUT=name`, overview routes every topic with
     `-o table`, and every topic renders its expected H1 heading and distinctive
     topic body content.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLUGIN = ROOT / "plugins" / "brot"
SKILL_MD = PLUGIN / "skills" / "brot" / "SKILL.md"
REFS_DIR = PLUGIN / "skills" / "brot" / "references"
OPENCODE_JS = PLUGIN / "opencode" / "brot.js"
COMPAT = PLUGIN / "compat.toml"
MUSE_MANIFEST = PLUGIN / ".muse-plugin" / "plugin.json"
MUSE_HOOKS = PLUGIN / "hooks" / "muse-hooks.json"

CLI_MANAGED_JS_HEADER = b"// brot-managed: v1\n"
PLUGIN_ORIGIN_COMMENT = (
    "<!-- Shipped by smorinlabs/bitrot-sanitation-skill. Manage via your harness plugin manager. -->\n"
)
CLI_ORIGIN_COMMENT = (
    '<!-- Installed by "brot skill install". Remove with "brot skill uninstall". -->\n'
)

EXPECTED_REQUIRED_CAPS = ["guide-v1", "hook-v1"]
EXPECTED_OPTIONAL_CAPS = ["hook-v2"]
EXPECTED_GENERATED_PATHS = [
    "skills/brot/SKILL.md",
    "compat.toml",
    "hooks/hooks.json",
    "hooks/codex-hooks.json",
    "hooks/antigravity-hooks.json",
    "hooks.json",
    "hooks/borg1-hooks.toml",
    "hooks/muse-hooks.json",
]

# Expected canonical topics, exact H1 headings, and mutually exclusive body markers.
EXPECTED_TOPIC_SPECS = [
    ("registration", "# Registration and status", "brot object validate"),
    ("blockers", "# Blockers", "brot blocker add"),
    ("cleanup", "# Cleanup, policy, auto-close, reconcile, refusals, and restore", "BROT504:dirty-tree"),
    ("degraded-modes", "# Degraded modes and hook diagnostics", "registration_list"),
    ("end-report", "# End-of-session report", "workspace_orphans[]"),
    ("rules", "# Hook capture, close, guard, and parse rules", "brot rule explain"),
    ("cloud", "# Cloud resources", "--delete-command"),
]
EXPECTED_TOPICS = [slug for slug, _, _ in EXPECTED_TOPIC_SPECS]

failures = []


def fail(msg):
    failures.append(msg)
    print("FAIL", msg)


def test_compat_contract():
    before = len(failures)
    if not COMPAT.is_file():
        fail(f"missing {COMPAT.relative_to(ROOT)}")
        return None, None
    raw = COMPAT.read_bytes().decode("utf-8")
    try:
        data = tomllib.loads(raw)
    except tomllib.TOMLDecodeError as e:
        fail(f"compat.toml invalid TOML: {e}")
        return None, None

    schema_ver = data.get("schema_version")
    if type(schema_ver) is not int or schema_ver != 1:
        fail(f"compat.toml schema_version must be integer 1, got {schema_ver!r}")
    req = data.get("required_capabilities")
    if req != EXPECTED_REQUIRED_CAPS:
        fail(f"compat.toml required_capabilities={req!r}, want {EXPECTED_REQUIRED_CAPS!r}")
    opt = data.get("optional_capabilities")
    if opt != EXPECTED_OPTIONAL_CAPS:
        fail(f"compat.toml optional_capabilities={opt!r}, want {EXPECTED_OPTIONAL_CAPS!r}")
    if "brot" in data:
        fail(f"compat.toml must not declare a legacy semver range key 'brot' (got {data['brot']!r})")
    if "<0." in raw:
        fail("compat.toml must not contain a hard semver upper-cap ('<0.')")

    print("ok   compat contract" if len(failures) == before else "done compat contract")
    return req, opt


def test_thin_stub_contract():
    before = len(failures)
    if not SKILL_MD.is_file():
        fail(f"missing {SKILL_MD.relative_to(ROOT)}")
        return
    text = SKILL_MD.read_text(encoding="utf-8")
    lines = text.splitlines()
    if len(lines) > 25:
        fail(f"SKILL.md has {len(lines)} lines (thin-stub budget <= 25)")

    if not lines or lines[0] != "---" or "---" not in lines[1:]:
        fail("SKILL.md missing closed YAML frontmatter (`---` ... `---`)")
    else:
        fm_end = lines.index("---", 1)
        fm_lines = lines[1:fm_end]
        if "name: brot" not in fm_lines:
            fail("SKILL.md frontmatter missing `name: brot`")
        desc_lines = [ln for ln in fm_lines if ln.startswith("description: ")]
        if len(desc_lines) != 1:
            fail(f"SKILL.md frontmatter expected 1 description line, found {len(desc_lines)}")
        else:
            try:
                desc = json.loads(desc_lines[0].removeprefix("description: "))
            except json.JSONDecodeError as e:
                fail(f"SKILL.md description is not a valid JSON-quoted string: {e}")
                desc = ""
            if (
                not isinstance(desc, str)
                or len(desc) < 200
                or "session-loose-ends" not in desc
                or "git worktree remove" not in desc
                or "git branch -D" not in desc
                or "gh pr close" not in desc
                or "dist/, target/, node_modules/" not in desc
            ):
                fail("SKILL.md description missing required Candidate v2 trigger/carve-out terms")

        if any(ln.startswith(("brot-stub:", "brot-managed-by:")) for ln in fm_lines):
            fail("SKILL.md ownership fields must live nested under `metadata:`, not top-level")
        if "metadata:" not in fm_lines:
            fail("SKILL.md frontmatter missing `metadata:` mapping")
        else:
            meta_idx = fm_lines.index("metadata:")
            meta_children = []
            for ln in fm_lines[meta_idx + 1 :]:
                if ln.startswith("  ") and not ln.startswith("   "):
                    meta_children.append(ln)
                else:
                    break
            if '  brot-stub: "1"' not in meta_children:
                fail('SKILL.md missing direct metadata child `brot-stub: "1"`')
            if '  brot-managed-by: "plugin"' not in meta_children:
                fail('SKILL.md missing direct metadata child `brot-managed-by: "plugin"`')

    if PLUGIN_ORIGIN_COMMENT not in text:
        fail("SKILL.md missing exact plugin origin comment")
    if CLI_ORIGIN_COMMENT in text:
        fail("SKILL.md must NOT contain CLI origin comment")

    required_phrases = [
        "NEVER RAW-DELETE A TRACKED OBJECT.",
        "Use `brot object clean`",
        "user-approved printed delete command",
        "brot object mark-cleaned",
        "Register untracked items first.",
        "brot skill view -o table",
        "guide-v1",
        "hook-v1",
        "brot skill compat -o json",
        "brot --version -o json",
        "Require actual loaded guide content before",
        "If `brot` is missing, tell the user to run",
        "cargo install --git https://github.com/smorinlabs/bitrot-sanitation.git --locked",
        "stop registering (never keep a substitute registry in notes)",
        "withhold cleanup,",
        "`--force-agent`, and `brot quarantine purge` until actual guidance loads.",
    ]
    for phrase in required_phrases:
        if phrase not in text:
            fail(f"SKILL.md missing required safety/bootstrap text: {phrase!r}")

    if "--dry-run" in text:
        fail("SKILL.md must not introduce a --dry-run exception when guidance fails to load")
    if "../../compat.toml" in text:
        fail("SKILL.md must use `brot skill compat -o json`, not legacy `../../compat.toml`")

    if REFS_DIR.exists():
        fail("plugins/brot/skills/brot/references/ should be removed (topics live in brot CLI)")

    if OPENCODE_JS.read_bytes().startswith(CLI_MANAGED_JS_HEADER):
        fail(
            "plugins/brot/opencode/brot.js must NOT carry `// brot-managed: v1` "
            "(CLI prepends that header only on CLI-installed files)"
        )

    if not MUSE_HOOKS.is_file():
        fail(f"missing generated fragment {MUSE_HOOKS.relative_to(ROOT)}")
    else:
        frag = json.loads(MUSE_HOOKS.read_text(encoding="utf-8"))
        manifest = json.loads(MUSE_MANIFEST.read_text(encoding="utf-8"))
        if not isinstance(frag.get("hooks"), list) or not frag["hooks"]:
            fail("hooks/muse-hooks.json must contain a non-empty `hooks` array")
        elif frag["hooks"] != manifest.get("capabilities", {}).get("hooks"):
            fail("hooks/muse-hooks.json `hooks` drifted from .muse-plugin/plugin.json `capabilities.hooks`")

    print("ok   thin-stub contract" if len(failures) == before else "done thin-stub contract")


def resolve_executable(explicit):
    """Resolve BROT_BIN to an absolute path BEFORE any cwd changes."""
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


def isolated_env(home):
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(home),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "XDG_DATA_HOME": str(home / ".local/share"),
        "XDG_STATE_HOME": str(home / ".local/state"),
        "BROT_DB": str(home / "db/brot.db"),
        "BROT_CONFIG": str(home / ".config/brot/brot_config.toml"),
    }
    return env


def build_compat_argv(brot, required_caps, optional_caps):
    argv = [brot, "skill", "compat"]
    for cap in required_caps:
        argv.extend(["--require", cap])
    for cap in optional_caps:
        argv.extend(["--optional", cap])
    argv.extend(["-o", "json"])
    return argv


def find_compatible_brot(required_caps, optional_caps, env):
    explicit = os.environ.get("BROT_BIN")
    candidate = resolve_executable(explicit)
    if not candidate:
        return None, None
    try:
        p = subprocess.run(
            build_compat_argv(candidate, required_caps, optional_caps),
            env=env,
            capture_output=True,
            text=True,
        )
    except OSError as e:
        if explicit:
            fail(f"BROT_BIN={candidate} could not execute: {e}")
        return None, None
    if p.returncode != 0:
        if explicit:
            fail(f"BROT_BIN={candidate} failed `brot skill compat -o json` (rc={p.returncode}): {p.stderr}")
        return None, None
    try:
        info = json.loads(p.stdout)
    except json.JSONDecodeError as e:
        if explicit:
            fail(f"BROT_BIN={candidate} returned invalid JSON from `brot skill compat -o json`: {e}")
        return None, None

    caps = set(info.get("available") or [])
    if not info.get("compatible") or not {"cli-skill-guide", "skill-setup"}.issubset(caps):
        if explicit:
            fail(
                f"BROT_BIN={candidate} incompatible with compat.toml: "
                f"compatible={info.get('compatible')!r}, missing={info.get('missing_required')!r}"
            )
        return None, None
    return candidate, info


def test_live_cli_parity(required_caps, optional_caps):
    if not required_caps:
        return
    with tempfile.TemporaryDirectory() as td:
        home = Path(td)
        env = isolated_env(home)
        brot, compat_info = find_compatible_brot(required_caps, optional_caps, env)
        if not brot:
            print("skip cli parity: no compatible brot binary with `brot skill compat` (set BROT_BIN)")
            return

        before = len(failures)

        # 1. Deterministic capability negotiation (`brot skill compat -o json`).
        if compat_info.get("v") != 1:
            fail(f"brot skill compat schema v={compat_info.get('v')!r}, want 1")
        if compat_info.get("missing_required"):
            fail(f"brot skill compat reported missing_required={compat_info.get('missing_required')!r}")
        if compat_info.get("satisfied_required") != required_caps:
            fail(
                f"brot skill compat satisfied_required={compat_info.get('satisfied_required')!r}, "
                f"want {required_caps!r}"
            )
        want_env_ver = 2 if "hook-v2" in (compat_info.get("satisfied_optional") or []) else 1
        if compat_info.get("hook_envelope_version") != want_env_ver:
            fail(
                f"brot skill compat hook_envelope_version={compat_info.get('hook_envelope_version')!r}, "
                f"want {want_env_ver}"
            )

        neg_p = subprocess.run(
            [brot, "skill", "compat", "--require", "guide-v1", "--require", "nonexistent-cap-v99", "-o", "json"],
            cwd=str(home),
            env=env,
            capture_output=True,
            text=True,
        )
        if neg_p.returncode == 0:
            fail("brot skill compat must fail closed when a required capability is missing")
        else:
            try:
                neg_info = json.loads(neg_p.stdout)
            except json.JSONDecodeError as e:
                fail(f"brot skill compat negative check returned invalid JSON: {e}")
            else:
                if neg_info.get("compatible") is not False or neg_info.get("missing_required") != [
                    "nonexistent-cap-v99"
                ]:
                    fail(f"brot skill compat negative check unexpected payload: {neg_info!r}")

        # 2. One-way generated asset parity (skill, compat, hooks groups ONLY; adapters excluded).
        gen_p = subprocess.run(
            [
                brot,
                "skill",
                "generate",
                "--target",
                "plugin",
                "--group",
                "skill",
                "--group",
                "compat",
                "--group",
                "hooks",
                "--out",
                str(PLUGIN),
                "--check",
                "-o",
                "json",
            ],
            cwd=str(ROOT),
            env=env,
            capture_output=True,
            text=True,
        )
        if gen_p.returncode != 0:
            fail(f"brot skill generate --check failed (rc={gen_p.returncode}): {gen_p.stderr.strip()}")
        else:
            try:
                report = json.loads(gen_p.stdout)
            except json.JSONDecodeError as e:
                fail(f"brot skill generate --check returned invalid JSON: {e}")
            else:
                if report.get("v") != 1 or report.get("target") != "plugin" or report.get("mode") != "check":
                    fail(f"brot skill generate --check unexpected header: {report!r}")
                if report.get("in_sync") is not True:
                    fail(f"brot skill generate --check reported in_sync={report.get('in_sync')!r}")
                assets = report.get("assets") or []
                got_paths = [a.get("path") for a in assets]
                if got_paths != EXPECTED_GENERATED_PATHS:
                    fail(f"brot skill generate --check paths={got_paths!r}, want {EXPECTED_GENERATED_PATHS!r}")
                bad_status = [a for a in assets if a.get("status") != "unchanged"]
                if bad_status:
                    fail(f"brot skill generate --check drifted/missing assets: {bad_status!r}")

        # 3. `brot skill view -o table` & all 7 Layer 2 topics under BROT_OUTPUT=name.
        name_env = dict(env, BROT_OUTPUT="name")
        view_p = subprocess.run(
            [brot, "skill", "view", "-o", "table"],
            cwd=str(home),
            env=name_env,
            capture_output=True,
            text=True,
        )
        if view_p.returncode != 0 or "NEVER RAW-DELETE" not in view_p.stdout:
            fail(f"brot skill view -o table failed under BROT_OUTPUT=name: rc={view_p.returncode}")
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

        for slug, expected_h1, expected_marker in EXPECTED_TOPIC_SPECS:
            route = f"`brot skill view {slug} -o table`"
            if route not in view_p.stdout:
                fail(f"overview missing explicit -o table routing link: {route}")
            tp = subprocess.run(
                [brot, "skill", "view", slug, "-o", "table"],
                cwd=str(home),
                env=name_env,
                capture_output=True,
                text=True,
            )
            if tp.returncode != 0:
                fail(f"brot skill view {slug} -o table failed: rc={tp.returncode}")
                continue
            body_lines = [ln for ln in tp.stdout.splitlines() if ln.strip()]
            if not body_lines or body_lines[0] != expected_h1:
                fail(
                    f"brot skill view {slug} -o table H1 mismatch: "
                    f"got {body_lines[0] if body_lines else None!r}, expected {expected_h1!r}"
                )
                continue
            non_heading = [ln for ln in body_lines[1:] if not ln.startswith("#")]
            if len(non_heading) < 8:
                fail(
                    f"brot skill view {slug} -o table lacks substantive body "
                    f"(only {len(non_heading)} non-heading lines)"
                )
            if expected_marker not in tp.stdout:
                fail(
                    f"brot skill view {slug} -o table missing distinctive topic content {expected_marker!r}"
                )

        print("ok   cli parity" if len(failures) == before else "done cli parity")


req_caps, opt_caps = test_compat_contract()
test_thin_stub_contract()
test_live_cli_parity(req_caps, opt_caps)
sys.exit(1 if failures else 0)
