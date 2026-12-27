# regenerate the Claude Code, Codex, and Antigravity manifests and marketplaces
gen:
    uv run harness-kit gen

# fail (exit 1) if any generated manifest is stale
gen-check:
    uv run harness-kit gen --check

# regenerate canonical plugin SKILL.md, compat.toml, and declarative hooks one-way from brot CLI
gen-brot:
    "${BROT_BIN:-brot}" skill generate --target plugin --group skill --group compat --group hooks --out plugins/brot

# fail if generated plugin SKILL.md, compat.toml, or declarative hooks drift from brot CLI or git HEAD
gen-brot-check:
    #!/usr/bin/env sh
    set -eu
    "${BROT_BIN:-brot}" skill generate --target plugin --group skill --group compat --group hooks --out plugins/brot --check
    git diff HEAD --exit-code -- plugins/brot/skills/brot/SKILL.md plugins/brot/compat.toml plugins/brot/hooks plugins/brot/hooks.json
    untracked="$(git ls-files --others --exclude-standard -- plugins/brot/skills/brot/SKILL.md plugins/brot/compat.toml plugins/brot/hooks plugins/brot/hooks.json)"
    if [ -n "$untracked" ]; then
        printf 'untracked generated plugin asset(s):\n%s\n' "$untracked" >&2
        exit 1
    fi

# thin-wrapper contract and (when compatible BROT_BIN/PATH exists) live CLI parity
parity:
    python3 -I tests/parity.py

# hook text, missing-brot guard, parity checks, OpenCode/Pi/DeepSeek Harness modules, and (with BROT_FIXTURES) shim replay
# Runs every suite even if one fails so parity, OpenCode, Pi, and DeepSeek Harness tests are never masked.
test:
    #!/usr/bin/env sh
    status=0
    python3 -I tests/hooks.py || status=1
    python3 -I tests/parity.py || status=1
    python3 -I tests/level2_evals.py || status=1
    node --test tests/opencode.test.mjs || status=1
    node --test tests/pi.test.mjs || status=1
    node --test tests/deepseek-harness.test.mjs || status=1
    exit "$status"

all: gen-check test

# Run local CI parity checks for the current OS (override via LOCAL_CI_OS_OVERRIDE=Linux|Darwin; pass --dry-run to preview)
[group('workflow')]
[positional-arguments]
ci-local *args:
    #!/usr/bin/env bash
    set -euo pipefail
    dry_run=0
    for arg in "$@"; do
        case "$arg" in
            --dry-run) dry_run=1 ;;
            *) echo "Unknown option for ci-local: $arg (supported: --dry-run)" >&2; exit 2 ;;
        esac
    done
    raw_os="${LOCAL_CI_OS_OVERRIDE:-$(uname -s)}"
    case "$raw_os" in
        Darwin|darwin|macOS|macos) target_os="macos" ;;
        Linux|linux)               target_os="linux" ;;
        *) echo "Unsupported OS for ci-local: ${raw_os}" >&2; exit 1 ;;
    esac
    echo "[ci-local] target_os=${target_os} (portable suite)"
    if [ -z "${BROT_FIXTURES:-}" ] && [ -z "${BROT_EVAL_CORPUS:-}" ]; then
        echo "[ci-local] SKIP (cross-repo): corpus-replay requires smorinlabs/bitrot-sanitation checkout (set BROT_FIXTURES/BROT_EVAL_CORPUS to include)"
    fi
    if [ "$dry_run" -eq 1 ]; then
        echo "[ci-local] dry-run:"
        echo "  - just gen-check"
        echo "  - just test"
        exit 0
    fi
    command -v uv >/dev/null 2>&1 || { echo "missing required tool: uv (brew install uv)" >&2; exit 1; }
    command -v python3 >/dev/null 2>&1 || { echo "missing required tool: python3" >&2; exit 1; }
    command -v node >/dev/null 2>&1 || { echo "missing required tool: node (>=22)" >&2; exit 1; }
    if [ -z "${HOOK_CHANGE_FLAGGED+x}" ]; then
        latest_tag="$(git tag --list 'v*' --sort=-v:refname | head -n 1 || true)"
        if [ -n "$latest_tag" ] && git rev-parse --verify --quiet origin/main >/dev/null 2>&1; then
            if python3 - "$latest_tag" <<'PY'
    import json, os, subprocess, sys
    tag = sys.argv[1]
    files = [
        "plugins/brot/hooks/hooks.json",
        "plugins/brot/hooks/codex-hooks.json",
        "plugins/brot/hooks/antigravity-hooks.json",
        "plugins/brot/hooks.json",
        "plugins/brot/hooks/borg1-hooks.toml",
        "plugins/brot/hooks/muse-hooks.json",
        "plugins/brot/.muse-plugin/plugin.json",
    ]
    def git_bytes(ref, path):
        p = subprocess.run(["git", "show", f"{ref}:{path}"], capture_output=True)
        return p.stdout if p.returncode == 0 else None
    def differs(a, b, path):
        if a is None or b is None:
            return False
        if path.endswith(".muse-plugin/plugin.json"):
            return json.loads(a).get("capabilities", {}).get("hooks") != json.loads(b).get("capabilities", {}).get("hooks")
        return a != b
    unreleased = any(differs(git_bytes(tag, f), git_bytes("origin/main", f), f) for f in files)
    local_dirty = any(
        differs(git_bytes("origin/main", f), open(f, "rb").read() if os.path.exists(f) else None, f)
        for f in files
    )
    sys.exit(0 if (unreleased and not local_dirty) else 1)
    PY
            then
                echo "[ci-local] Note: origin/main already differs from ${latest_tag} (unreleased hook-change); setting HOOK_CHANGE_FLAGGED=1 (matches push CI)"
                export HOOK_CHANGE_FLAGGED=1
            fi
        fi
    fi
    just gen-check test
