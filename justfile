# regenerate the Claude Code, Codex, and Antigravity manifests and marketplaces
gen:
    uv run harness-kit gen

# fail (exit 1) if any generated manifest is stale
gen-check:
    uv run harness-kit gen --check

# thin-wrapper contract and (when compatible BROT_BIN/PATH exists) live CLI parity
parity:
    python3 -I tests/parity.py

# hook text, missing-brot guard, parity checks, and (with BROT_FIXTURES) shim replay
# Runs every suite even if one fails so parity and OpenCode tests are never masked.
test:
    #!/usr/bin/env sh
    status=0
    python3 -I tests/hooks.py || status=1
    python3 -I tests/parity.py || status=1
    node --test tests/opencode.test.mjs || status=1
    exit "$status"

all: gen-check test
