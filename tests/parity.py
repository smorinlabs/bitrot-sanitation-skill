"""Thin-wrapper & CLI template parity tests (P32).

1. Offline checks (always run):
   - plugins/brot/skills/brot/SKILL.md is a thin stub (<= 25 lines) with valid
     nested YAML frontmatter containing top-level `name: brot`, non-empty
     action-scoped `description` (>= 200 chars, carving `session-loose-ends`),
     and DIRECT children under `metadata:` (`brot-stub: "1"` and
     `brot-managed-by: "plugin"` — rejecting deeper nested mappings).
   - Verifies exact plugin origin comment, full `brot object clean` + cloud
     approval + `mark-cleaned` invariant, missing-`brot` install URL and
     no-substitute-registry rule, `brot skill view -o table`, `../../compat.toml`
     mismatch reporting, and failure fallback withholding cleanup /
     `--force-agent` / `brot quarantine purge` without any dry-run exception.
   - plugins/brot/skills/brot/references/ does not exist (canonical topics live
     inside the `brot` binary).
   - plugins/brot/opencode/brot.js does NOT carry the `// brot-managed: v1`
     CLI-only header (so manual copies are never treated as CLI-owned).
   - plugins/brot/compat.toml parses strictly (via `tomllib` on Python 3.11+ or
     strict ASCII-whitespace fallback on Python 3.9) and declares
     `>=0.11.0, <0.12.0` with strict SemVer 2.0.0 grammar and prerelease
     precedence (`0.11.0-rc.1 < 0.11.0`).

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
   - Runs `brot skill view -o table`, `brot skill list -o name`, and every
     `brot skill view <topic> -o table` WITH `BROT_OUTPUT=name` in env to prove
     `-o table` overrides `BROT_OUTPUT=name`, overview routes every topic with
     `-o table`, and every topic renders its expected H1 heading and distinctive
     topic body content.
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
PLUGIN_ORIGIN_COMMENT = (
    "<!-- Shipped by smorinlabs/bitrot-sanitation-skill. Manage via your harness plugin manager. -->\n"
)
CLI_ORIGIN_COMMENT = (
    '<!-- Installed by "brot skill install". Remove with "brot skill uninstall". -->\n'
)
PLUGIN_BOOTSTRAP_BLOCK = (
    "Run `brot skill view -o table` and follow its guide and topic routing table.\n"
    "Once per session, compare `brot --version -o json` against `../../compat.toml`;\n"
    "if out of range or missing capabilities, report installed version, required\n"
    "range, and missing capabilities. Require actual loaded guide content before\n"
    "running cleanup, `--force-agent`, or `brot quarantine purge`.\n"
)
CLI_BOOTSTRAP_BLOCK = (
    "Run `brot skill view -o table` and follow the guide and topic routing table it\n"
    "prints. Require actual loaded guide content before running cleanup,\n"
    "`--force-agent`, or `brot quarantine purge`.\n"
)

# Expected canonical topics, exact H1 headings, and mutually exclusive body markers (M4).
EXPECTED_TOPIC_SPECS = [
    ("registration", "# Registration and status", "brot object validate"),
    ("blockers", "# Blockers", "brot blocker add"),
    ("cleanup", "# Cleanup, policy, auto-close, reconcile, refusals, and restore", "BROT504:dirty-tree"),
    ("degraded-modes", "# Degraded modes and hook diagnostics", "registration_list"),
    ("end-report", "# End-of-session report", "Orphaned objects in the current directory/workspace."),
    ("rules", "# Hook capture, close, guard, and parse rules", "brot rule explain"),
    ("cloud", "# Cloud resources", "--delete-command"),
]
EXPECTED_TOPICS = [slug for slug, _, _ in EXPECTED_TOPIC_SPECS]

failures = []


def fail(msg):
    failures.append(msg)
    print("FAIL", msg)


_YAML_PARSE_ERR = object()
_YAML_INT_RE = re.compile(r"^[+-]?(?:0|[1-9][0-9]*)$")
_YAML_FLOAT_RE = re.compile(r"^[+-]?(?:[0-9]+\.[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$|^[+-]?[0-9]+[eE][+-]?[0-9]+$")


def parse_yaml_scalar(raw):
    """Parse a typed YAML scalar (M4: unquoted `1` -> int, `true` -> bool, quoted -> str)."""
    val = raw.strip()
    if not val:
        return _YAML_PARSE_ERR
    if val[0] == '"':
        m = re.match(r'^"((?:[^"\\]|\\.)*)"(?:[ \t]*(?:#.*)?)?$', val)
        return m.group(1) if m else _YAML_PARSE_ERR
    if val[0] == "'":
        m = re.match(r"^'((?:[^']|'')*)'(?:[ \t]*(?:#.*)?)?$", val)
        return m.group(1).replace("''", "'") if m else _YAML_PARSE_ERR
    # Unquoted scalar: strip `# comment` preceded by whitespace.
    val = re.sub(r"[ \t]+#.*$", "", val).strip()
    if not val:
        return _YAML_PARSE_ERR
    if val in ("true", "True", "TRUE"):
        return True
    if val in ("false", "False", "FALSE"):
        return False
    if val in ("null", "Null", "NULL", "~"):
        return None
    if _YAML_INT_RE.match(val):
        return int(val)
    if _YAML_FLOAT_RE.match(val):
        return float(val)
    return val


def parse_frontmatter(text):
    """Parse closed YAML frontmatter with exact indentation-stack nesting (M4).

    Builds a real nested dict and enforces consistent sibling indentation at
    every mapping level so deeper sub-mappings are never flattened and ragged
    sibling indentation is rejected.
    """
    lines = text.split("\n")
    if lines and lines[-1] == "":
        lines = lines[:-1]
    if not lines or lines[0].rstrip("\r") != "---":
        return None
    root = {}
    # Stack of [parent_indent, expected_child_indent_or_None, dict_ref].
    # Root level expects indent 0.
    stack = [[-1, 0, root]]
    for raw_line in lines[1:]:
        line = raw_line.rstrip("\r")
        if line == "---":
            return root
        if not line.strip() or line.lstrip(" ").startswith("#"):
            continue
        if "\t" in line[: len(line) - len(line.lstrip(" \t"))]:
            return None  # YAML forbids tabs in indentation
        indent = len(line) - len(line.lstrip(" "))
        stripped = line[indent:]
        m = re.match(r"^([A-Za-z0-9_-]+):(?:[ \t]*(.*))?$", stripped)
        if not m:
            return None
        key, rest = m.group(1), (m.group(2) or "").strip()
        # Pop back to the parent mapping strictly less indented than `indent`.
        while len(stack) > 1 and stack[-1][0] >= indent:
            stack.pop()
        frame = stack[-1]
        if frame[1] is None:
            frame[1] = indent
        elif indent != frame[1]:
            return None  # inconsistent sibling indentation
        parent = frame[2]
        if key in parent:
            return None  # duplicate YAML key
        if rest == "" or rest.startswith("#"):
            child = {}
            parent[key] = child
            stack.append([indent, None, child])
        else:
            scalar = parse_yaml_scalar(rest)
            if scalar is _YAML_PARSE_ERR:
                return None
            parent[key] = scalar
    return None  # unclosed frontmatter


# Strict SemVer 2.0.0 grammar using ASCII [0-9] only (rejecting Unicode digits like `0.1١.0`):
# no leading zeroes on numeric core or numeric prerelease identifiers, and
# non-empty dot-separated build metadata.
SEMVER_RE = re.compile(
    r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)"
    r"(?:-((?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?"
    r"(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$"
)


class SemVer:
    """SemVer 2.0.0 version preserving prerelease precedence (`0.11.0-rc.1 < 0.11.0`) (M2)."""

    def __init__(self, major, minor, patch, prerelease=()):
        self.major = major
        self.minor = minor
        self.patch = patch
        self.prerelease = tuple(prerelease)

    @classmethod
    def parse(cls, version_str):
        m = SEMVER_RE.match(version_str.strip())
        if not m:
            return None
        pre = ()
        if m.group(4):
            parts = []
            for ident in m.group(4).split("."):
                if ident.isdigit():
                    parts.append((0, int(ident)))
                else:
                    parts.append((1, ident))
            pre = tuple(parts)
        return cls(int(m.group(1)), int(m.group(2)), int(m.group(3)), pre)

    def _cmp(self, other):
        a_core = (self.major, self.minor, self.patch)
        b_core = (other.major, other.minor, other.patch)
        if a_core != b_core:
            return -1 if a_core < b_core else 1
        # SemVer 2.0.0 §11.3: a normal version has higher precedence than a pre-release version.
        if not self.prerelease and not other.prerelease:
            return 0
        if not self.prerelease:
            return 1
        if not other.prerelease:
            return -1
        for a, b in zip(self.prerelease, other.prerelease):
            if a != b:
                return -1 if a < b else 1
        if len(self.prerelease) != len(other.prerelease):
            return -1 if len(self.prerelease) < len(other.prerelease) else 1
        return 0

    def __lt__(self, other):
        return self._cmp(other) < 0

    def __le__(self, other):
        return self._cmp(other) <= 0

    def __gt__(self, other):
        return self._cmp(other) > 0

    def __ge__(self, other):
        return self._cmp(other) >= 0

    def __eq__(self, other):
        return isinstance(other, SemVer) and self._cmp(other) == 0


TOML_COMMENT_OR_BLANK_RE = re.compile(r"^[ \t]*(?:#[^\x00-\x08\x0a-\x1f\x7f]*)?$")
TOML_ASSIGN_RE = re.compile(
    r'^[ \t]*([A-Za-z0-9_-]+)[ \t]*=[ \t]*"([^"\\\x00-\x08\x0a-\x1f\x7f]*)"[ \t]*(?:#[^\x00-\x08\x0a-\x1f\x7f]*)?$'
)


def parse_toml_strict_fallback(raw):
    """Strict minimal TOML parser for Python <3.11 restricting whitespace to ASCII space/tab (M4)."""
    if "\r" in raw:
        lines = raw.replace("\r\n", "\n").split("\n")
        if any("\r" in ln for ln in lines):
            return None  # bare CR is invalid TOML
    else:
        lines = raw.split("\n")
    data = {}
    for line in lines:
        if TOML_COMMENT_OR_BLANK_RE.match(line):
            continue
        m = TOML_ASSIGN_RE.match(line)
        if not m:
            return None  # reject any malformed, non-ASCII-whitespace, or unsupported syntax
        if m.group(1) in data:
            return None  # reject duplicate keys
        data[m.group(1)] = m.group(2)
    return data


def parse_compat_range(path=COMPAT):
    # Read raw bytes so Python universal-newlines does NOT silently rewrite
    # bare `\r` into `\n` before TOML validation (M4).
    raw = Path(path).read_bytes().decode("utf-8")
    if tomllib is not None:
        try:
            data = tomllib.loads(raw)
        except Exception:
            return None, None, None
    else:
        data = parse_toml_strict_fallback(raw)
        if data is None:
            return None, None, None
    spec = data.get("brot")
    if not isinstance(spec, str):
        return None, None, None
    bounds = []
    for part in spec.split(","):
        part = part.strip()
        m = re.match(r"^(>=|>|<=|<|==)[ \t]*(\S+)$", part)
        if not m:
            return spec, None, None
        bound = SemVer.parse(m.group(2))
        if bound is None:
            return spec, None, None
        bounds.append((m.group(1), bound))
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


def test_parser_self_checks():
    """Verify M2 SemVer grammar/precedence and M4 YAML/TOML strictness directly."""
    before = len(failures)
    _, bounds, _ = parse_compat_range()
    if bounds:
        if version_satisfies(SemVer.parse("0.11.0-rc.1"), bounds):
            fail("semver bug: 0.11.0-rc.1 must NOT satisfy >=0.11.0, <0.12.0")
        if not version_satisfies(SemVer.parse("0.11.0"), bounds):
            fail("semver bug: 0.11.0 must satisfy >=0.11.0, <0.12.0")
        if version_satisfies(SemVer.parse("0.12.0"), bounds):
            fail("semver bug: 0.12.0 must NOT satisfy >=0.11.0, <0.12.0")
        if not version_satisfies(SemVer.parse("0.11.9-alpha.1"), bounds):
            fail("semver bug: 0.11.9-alpha.1 must satisfy >=0.11.0, <0.12.0")
    for bad_ver in ("01.11.0", "0.11.0-01", "0.11.0+", "0.11.0+a..b", "0.1\u0661.0"):
        if SemVer.parse(bad_ver) is not None:
            fail(f"semver parser accepted invalid version {bad_ver!r}")
    if parse_toml_strict_fallback('brot = ">=0.11.0, <0.12.0"\ngarbage !!!\n') is not None:
        fail("fallback TOML parser accepted malformed trailing syntax")
    if parse_toml_strict_fallback('brot\u00a0=\u00a0">=0.11.0, <0.12.0"\n') is not None:
        fail("fallback TOML parser accepted non-breaking space whitespace")
    if parse_toml_strict_fallback('brot = "1"\nbrot = "2"\n') is not None:
        fail("fallback TOML parser accepted duplicate keys")
    if parse_toml_strict_fallback('brot = ">=0.11.0, <0.12.0"\r') is not None:
        fail("fallback TOML parser accepted bare CR line ending")
    # Exercise the actual file-reading path (`parse_compat_range`) on a temp file
    # containing a bare `\r` so reverting `read_bytes()` to `read_text()` is caught.
    with tempfile.TemporaryDirectory() as td:
        cr_file = Path(td) / "compat.toml"
        cr_file.write_bytes(b'brot = ">=0.11.0, <0.12.0"\r')
        if parse_compat_range(cr_file) != (None, None, None):
            fail("parse_compat_range file-reading path accepted bare CR line ending")
    nested_tricky = parse_frontmatter(
        "---\nname: brot\nmetadata:\n  other: # group\n    brot-stub: \"1\"\n    brot-managed-by: \"plugin\"\n---\n"
    )
    if nested_tricky is None or "brot-stub" in nested_tricky.get("metadata", {}):
        fail("YAML frontmatter parser flattened deeper nested metadata.other into metadata")
    typed_scalars = parse_frontmatter(
        "---\n"
        "name: brot\n"
        "metadata:\n"
        "  brot-stub: 1\n"
        "  quoted-int: \"1\"\n"
        "  unquoted-bool: true\n"
        "  quoted-bool: \"true\"\n"
        "  unquoted-float: 1.5\n"
        "  quoted-float: \"1.5\"\n"
        "  unquoted-null: null\n"
        "  quoted-null: \"null\"\n"
        "---\n"
    )
    meta_t = (typed_scalars or {}).get("metadata", {})
    if (
        type(meta_t.get("brot-stub")) is not int
        or meta_t.get("brot-stub") != 1
        or meta_t.get("quoted-int") != "1"
    ):
        fail("YAML frontmatter parser failed quoted vs unquoted integer distinction")
    if type(meta_t.get("unquoted-bool")) is not bool or meta_t.get("unquoted-bool") is not True or meta_t.get("quoted-bool") != "true":
        fail("YAML frontmatter parser failed quoted vs unquoted bool distinction")
    if type(meta_t.get("unquoted-float")) is not float or meta_t.get("unquoted-float") != 1.5 or meta_t.get("quoted-float") != "1.5":
        fail("YAML frontmatter parser failed quoted vs unquoted float distinction")
    if "unquoted-null" not in meta_t or meta_t["unquoted-null"] is not None or meta_t.get("quoted-null") != "null":
        fail("YAML frontmatter parser failed quoted vs unquoted null distinction")
    if parse_frontmatter("---\nname: brot\nmetadata:\n  a: \"1\"\n   b: \"2\"\n---\n") is not None:
        fail("YAML frontmatter parser accepted over-indented sibling key")
    if parse_frontmatter("---\nname: brot\nmetadata:\n    a: \"1\"\n  b: \"2\"\n---\n") is not None:
        fail("YAML frontmatter parser accepted under-indented sibling key")
    print("ok   parser self-checks" if len(failures) == before else "done parser self-checks")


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
        fail("SKILL.md missing valid closed YAML frontmatter (`---` ... `---`)")
    else:
        if fm.get("name") != "brot":
            fail(f"SKILL.md frontmatter name must be 'brot', got {fm.get('name')!r}")
        desc = fm.get("description")
        if not isinstance(desc, str) or len(desc) < 200 or "session-loose-ends" not in desc:
            fail(f"SKILL.md frontmatter description missing or incomplete (got {type(desc).__name__})")
        if "brot-stub" in fm or "brot-managed-by" in fm:
            fail("SKILL.md ownership fields must live nested under `metadata:`, not top-level")
        meta = fm.get("metadata")
        if not isinstance(meta, dict):
            fail("SKILL.md frontmatter missing nested `metadata:` mapping")
        else:
            if meta.get("brot-stub") != "1":
                fail(f'SKILL.md metadata.brot-stub must be "1" (got {meta.get("brot-stub")!r})')
            if meta.get("brot-managed-by") != "plugin":
                fail(
                    'SKILL.md metadata.brot-managed-by must be "plugin" '
                    f'(got {meta.get("brot-managed-by")!r})'
                )

    # Exact plugin origin comment must appear BEFORE normalization (M4).
    if PLUGIN_ORIGIN_COMMENT not in text:
        fail("SKILL.md missing exact plugin origin comment")
    if CLI_ORIGIN_COMMENT in text:
        fail("SKILL.md must NOT contain CLI origin comment")

    # Full safety invariant, missing-binary guidance, mismatch reporting, and failure fallback (H2, M1, M4).
    required_phrases = [
        "NEVER RAW-DELETE A TRACKED OBJECT.",
        "Use `brot object clean`",
        "user-approved printed delete command",
        "brot object mark-cleaned",
        "Register untracked items first.",
        "brot skill view -o table",
        "../../compat.toml",
        "report installed version, required",
        "missing capabilities",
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

    # H2 guard: never permit a dry-run approval exception when guidance failed to load.
    if "--dry-run" in text:
        fail("SKILL.md must not introduce a --dry-run exception when guidance fails to load")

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
    ver = SemVer.parse(ver_str)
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
    """Transform the plugin stub via ONLY the three permitted CLI/plugin differences (M4).

    Every expected plugin marker MUST be present before replacement so a CLI
    stub cannot slip through via a no-op replacement.
    """
    replacements = [
        ('  brot-managed-by: "plugin"\n', '  brot-managed-by: "cli"\n'),
        (PLUGIN_ORIGIN_COMMENT, CLI_ORIGIN_COMMENT),
        (PLUGIN_BOOTSTRAP_BLOCK, CLI_BOOTSTRAP_BLOCK),
    ]
    transformed = plugin_text
    for old, new in replacements:
        if old not in transformed:
            fail(f"normalize_plugin_stub_to_cli expected plugin marker not found: {old!r}")
            return None
        transformed = transformed.replace(old, new, 1)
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
        if expected_cli_stub is not None:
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

        # 6. `brot skill view -o table` & all 7 Layer 2 topics under BROT_OUTPUT=name (H2, M4).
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


for t in (test_parser_self_checks, test_thin_stub_contract, test_cli_template_parity):
    t()
sys.exit(1 if failures else 0)
