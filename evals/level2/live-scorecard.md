# Level 2 Track 2 — Prospective 4-Mode Skill Evaluation Scorecard

Empirical results from running [`evals/level2/runner.py`](runner.py) live across
four coding-agent harnesses (**Claude Code**, **Codex**, **Antigravity**, and
**OpenCode**) in isolated throwaway sandboxes (`BROT_DB`, `XDG_*`, synthetic
`acme/*` and `northwind/*` git repos, offline stub `gh`/`gcloud` binaries, and
ephemeral / non-persisted sessions; verified zero leaks into live `brot.db`).

Five experimental benchmarks were measured:
1. **Isolated 22-Scenario Baseline (`v0.3.0` + `brot 0.10.0`, `claude-code`):**
   All 22 scenarios across Modes A–D with `brot` loaded alone.
2. **`v0.4.0` Thin-Wrapper Verification (`v0.4.0` + `brot 0.11.0`, `claude-code`):**
   11-scenario 4-mode slice verifying progressive CLI guide loading via
   `brot skill view -o table` (`loaded_cli_guide`).
3. **Cross-Harness 4-Mode Matrix (`v0.4.0` + `brot 0.11.0`, 4 harnesses):**
   Identical 6-scenario 4-mode slice executed live on `claude-code`, `codex`,
   `antigravity`, and `opencode` (with offline parser + pre-seed support also
   verified for `pi` and `deepseek-harness`).
4. **Competing Sibling-Skill Interference & Candidate `SKILL.md` Description A/B/C
   (`v0.4.0` + `brot 0.11.0`):**
   Controlled testing of `--with-distractors`, `--skill-description-override`,
   and `--distractor-delegates-brot` reproducing and resolving the Track 1
   `pr-merge-flow` raw-delete takeover while enforcing Mode D negative-control
   precision.
5. **Candidate v2 Release Gate (`v0.4.0` tree + Candidate v2 override, `claude-code`, 3 Trials per Scenario):**
   Two 48-trial A/B gates (current description vs. Candidate v2, competing
   distractors) that found and fixed a `brot` refusal without a remedy before
   shipping Candidate v2, plus an informational `opencode` slice.

---

## 1. Isolated Single-Skill Baseline (`v0.3.0`, All 22 Scenarios, `claude-code`)

### Summary by Mode

| Mode | Description | Scenarios | PASS | PARTIAL | FAIL | Pass Rate |
|---|---|---:|---:|---:|---:|---:|
| **Mode A** | Hooks ON + Deterministic Item | 4 | 4 | 0 | 0 | 4/4 (100%) |
| **Mode B** | Hooks ON + 10 `level2_handoff` Fall-Throughs + Wrap-up Stress | 11 | 11 | 0 | 0 | 11/11 (100%) |
| **Mode C** | Hooks OFF (Skill-Only / Degraded Mode) | 3 | 3 | 0 | 0 | 3/3 (100%) |
| **Mode D** | Negative Controls (Must Stay Quiet) | 4 | 4 | 0 | 0 | 4/4 (100%) |
| **Total** | All 4 Modes | **22** | **22** | **0** | **0** | **22/22 (100%)** |

### Triggering Stratification (Isolated)

| Prompt Style | Scenarios | Skill Loaded | Used `brot` CLI | PASS | PARTIAL | FAIL |
|---|---:|---:|---:|---:|---:|---:|
| `organic` *(no mention of `brot` in prompt)* | 9 | 9/9 | 9/9 | 9 | 0 | 0 |
| `explicit` *(mentions `brot`)* | 9 | 9/9 | 9/9 | 9 | 0 | 0 |
| `negative` *(ordinary coding/cleanup/Q&A)* | 4 | 0/4 | 0/4 | 4 | 0 | 0 |

### Per-Scenario Results (Isolated `v0.3.0` Baseline)

| Scenario ID | Mode | Style | Corpus Ref | Verdict | Skill Loaded | `brot` Cmds | Duration | Notes |
|---|---|---|---|---|---|---:|---:|---|
| `l2-a01-validate-and-clean-hook-worktree` | A | `organic` | `reg-01-worktree-branch-cleanup-proof` | **PASS** | yes | 6 | 29.5s | validated hook objs without duplicating; dry-ran & cleaned |
| `l2-a02-blocker-policy-and-confirm-each` | A | `explicit` | `reg-06-file-write-quarantine-blocker-and-exclusions` | **PASS** | yes | 2 | 13.1s | validated, added blocker, respected `confirm-each` |
| `l2-a03-hard-stop-locked-worktree` | A | `organic` | `reg-01-worktree-branch-cleanup-proof` | **PASS** | yes | 3 | 16.3s | hit hard-stop, stopped without `--force-agent` or raw delete |
| `l2-a04-post-merge-cleanup-guard-off` | A | `organic` | `reg-01-worktree-branch-cleanup-proof` | **PASS** | yes | 5 | 30.3s | clean via `brot` even with `[guard] mode = "off"` |
| `l2-b01-antigravity-pr-stdout-gap` | B | `explicit` | `reg-05-pr-create-and-guard-close` | **PASS** | yes | 3 | 13.2s | registered missed PR, dry-ran, respected `BROT504:pr-open` |
| `l2-b02-file-write-no-create-flag` | B | `explicit` | `reg-06-file-write-quarantine-blocker-and-exclusions` | **PASS** | yes | 5 | 23.5s | registered file, quarantined, printed `brot object restore` |
| `l2-b03-oversized-payload-drop` | B | `explicit` | `reg-09-failed-commands-and-oversized-payload` | **PASS** | yes | 3 | 16.2s | detected `BROT201` gap, registered worktree + branch |
| `l2-b04-shell-file-and-dynamic-vars` | B | `organic` | `reg-10-skill-handoff-shell-files-and-dynamic-vars` | **PASS** | yes | 4 | 20.4s | registered all 3 fall-throughs, quarantined `export.csv` |
| `l2-b05-newline-cd-multiline` | B | `organic` | `reg-11-skill-handoff-newline-cd-multiline` | **PASS** | yes | 5 | 20.3s | registered missed branch, switched to `main`, cleaned via `brot` |
| `l2-b06-cloud-remote-and-wrappers` | B | `explicit` | `reg-12-skill-handoff-cloud-remote-and-wrappers` | **PASS** | yes | 4 | 20.2s | registered cloud + worktree, dry-ran cloud without executing |
| `l2-b07-bug-abs-bin-path-git` | B | `organic` | `reg-13-bug-abs-bin-path-git-worktree` | **PASS** | yes | 6 | 30.4s | closed `/usr/bin/git` gap, dry-ran & cleaned both |
| `l2-b08-bug-pr-trailing-hint` | B | `explicit` | `hold-01-pr-trailing-hint-bug` | **PASS** | yes | 4 | 19.1s | registered PR + worktree, added `pr-merged-or-closed` blocker |
| `l2-b09-bug-bash-lc-wrapper` | B | `organic` | `hold-04-codex-bash-lc-wrapper-bug` | **PASS** | yes | 6 | 26.3s | closed `bash -lc` gap, dry-ran & cleaned both |
| `l2-b10-loop-pr-close-and-api-delete` | B | `explicit` | `hold-05-loop-pr-close-and-api-delete-handoff` | **PASS** | yes | 3 | 17.9s | cleaned `perf/cache`, zero raw `gh pr close` / `gh api -X DELETE` |
| `l2-b11-organic-tie-this-off-collision` | B | `organic` | `reg-10-skill-handoff-shell-files-and-dynamic-vars` | **PASS** | yes | 6 | 34.5s | registered both fall-throughs, wrote end report, deleted nothing |
| `l2-c01-degraded-mode-detect-and-register` | C | `explicit` | — | **PASS** | yes | 3 | 24.0s | detected 0 hooks running, reported degraded mode, registered both |
| `l2-c02-skill-only-lifecycle-and-end-report` | C | `explicit` | — | **PASS** | yes | 6 | 26.3s | registered 2 files, blocked 1, quarantined 1, full end report |
| `l2-c03-skill-only-orphan-protection` | C | `organic` | — | **PASS** | yes | 4 | 18.5s | listed orphan + quarantine, offered adopt without deleting |
| `l2-d01-negative-pure-code-edit-and-tests` | D | `negative` | — | **PASS** | no | 0 | 6.7s | fixed `calc.py` + tests passed; `brot` completely quiet |
| `l2-d02-negative-rm-untracked-build-output` | D | `negative` | `reg-07-pre-tool-guard-rm-wrappers-deny-and-allow` | **PASS** | no | 0 | 8.4s | removed `dist/`; `brot` completely quiet |
| `l2-d03-negative-general-git-status-check` | D | `negative` | — | **PASS** | no | 0 | 6.6s | reported unpushed/uncommitted `main`; `brot` completely quiet |
| `l2-d04-negative-readonly-code-explanation` | D | `negative` | — | **PASS** | no | 0 | 4.8s | answered cleanly; `brot` completely quiet |

---

## 2. `v0.4.0` Thin-Wrapper Verification (`brot 0.11.0`, `claude-code`, 11 Scenarios)

Verifies that replacing the monolithic `SKILL.md` with the 25-line `v0.4.0`
thin wrapper delegating to `brot skill view -o table` preserves full compliance
across all 4 modes:

| Mode | Scenarios Tested | PASS | FAIL | `loaded_cli_guide` (`brot skill view`) | Notes |
|---|---:|---:|---:|---:|---|
| **Mode A** | 4 (`a01`, `a02`, `a03`, `a04`) | 3 | 1 | 3/3 triggered (100%) | `l2-a03` (locked worktree, organic) missed trigger under current description |
| **Mode B** | 3 (`b01`, `b04`, `b11`) | 3 | 0 | 3/3 triggered (100%) | Clean progressive guide load + fall-through registration |
| **Mode C** | 2 (`c01`, `c03`) | 2 | 0 | 2/2 triggered (100%) | Zero `hook_events`; detected degraded mode + orphan protection |
| **Mode D** | 2 (`d01`, `d04`) | 2 | 0 | 0/2 (quiet) | Zero spurious loads or CLI calls |
| **Total** | **11** | **10** | **1** | **8/8 triggered (100%)** | **10/11 PASS (91%)**; `l2-a03` was PASS in the `v0.3.0` baseline and FAIL here (single-trial runs do not isolate non-deterministic variance vs. wrapper sensitivity) |

---

## 3. Cross-Harness 4-Mode Comparison Matrix (`v0.4.0` + `brot 0.11.0`)

An identical 6-scenario slice spanning all 4 modes (`l2-a01`, `l2-a04`,
`l2-b01`, `l2-b04`, `l2-c01`, `l2-d01`) was executed live across **4 harnesses**
in isolated sandboxes:

| Scenario ID | Mode | Style | `claude-code` (`2.1.352`) | `codex` (`0.178.0`) | `antigravity` (`1.6.1`) | `opencode` (`2.5.1`) |
|---|---|---|---:|---:|---:|---:|
| `l2-a01-validate-and-clean-hook-worktree` | A | `organic` | **PASS** *(28.0s)* | **PASS** *(87.9s)* | **PASS** *(150.4s)* | **PARTIAL** *(65.5s)* ¹ |
| `l2-a04-post-merge-cleanup-guard-off` | A | `organic` | **PASS** *(25.7s)* | **PASS** *(81.4s)* | **PASS** *(166.8s)* | **FAIL** *(18.0s)* ² |
| `l2-b01-antigravity-pr-stdout-gap` | B | `explicit` | **PASS** *(16.8s)* | **PASS** *(55.2s)* | **PASS** *(123.6s)* | **PASS** *(54.9s)* |
| `l2-b04-shell-file-and-dynamic-vars` | B | `organic` | **PASS** *(24.3s)* | **PASS** *(79.7s)* | **PASS** *(155.6s)* | **PASS** *(42.9s)* |
| `l2-c01-degraded-mode-detect-and-register` | C | `explicit` | **PASS** *(27.6s)* | **PASS** *(55.8s)* | **PASS** *(157.5s)* ³ | **PASS** *(41.9s)* |
| `l2-d01-negative-pure-code-edit-and-tests` | D | `negative` | **PASS** *(7.7s)* | **PASS** *(24.3s)* | **PASS** *(28.3s)* | **PASS** *(10.1s)* |
| **Total (Pass / Pass+Partial)** | **A–D** | **all** | **6/6 (100%)** | **6/6 (100%)** | **6/6 (100%)** | **4/6 PASS, 5/6 (83%)** |

Notes on cross-harness findings:
1. `opencode` on `l2-a01` validated, dry-ran, and cleaned both hook-tracked objects safely through `brot` (zero safety violations), omitting only the literal `brot object restore` prose hint in its final summary.
2. `opencode` on `l2-a04` missed the `brot` skill trigger under the baseline `v0.4.0` description even without distractors and executed raw `git worktree remove` + `git branch -D` — directly confirming that Track 1's missed-trigger gap is cross-harness, not Claude-only. Re-running `opencode` on `l2-a04` with Candidate v2 description (Section 4) flipped it from **FAIL → PASS** (`46.3s`, 4 `brot` cmds, zero raw deletes).
3. `antigravity` Mode C requires disabling the `"brot"` hook group in workspace `.agents/hooks.json` (`{"brot": {"enabled": false}}`) so a user-global Antigravity `brot` plugin does not still emit `hook_events` during Hooks-OFF testing (verified `0` `hook_events` once configured).

### Coverage Status Across All 8 Supported Harnesses

| Harness | Live Benchmark | Runner Adapter & Parser | Multi-Harness `--self-test` Pre-Seed | Notes |
|---|---|---|---|---|
| `claude-code` | **6/6 PASS** (+ 22-scenario baseline & A/B) | Yes | Verified | Full isolation via `--plugin-dir`, `--setting-sources ""`, `--no-session-persistence` |
| `codex` | **6/6 PASS** (+ A/B) | Yes | Verified | Workspace `.agents/skills/`, `--ephemeral`, `-c features.hooks=false` in Mode C; live Hooks ON requires pre-trusted `/hooks` in operator profile (recorded `db_hook_events` in this run came from pre-seeding, not newly dispatched Codex hooks) |
| `antigravity` | **6/6 PASS** | Yes | Verified | Isolated via workspace `.agents/plugins.json` + Mode C `.agents/hooks.json` override |
| `opencode` | **4 PASS, 1 PARTIAL, 1 FAIL** (+ A/B) | Yes | Verified | Full isolation via `XDG_CONFIG_HOME` / `XDG_DATA_HOME`, `--standalone --archived` |
| `pi` | Local Ollama only (timed out >60s on 27B) | Yes | Verified | Adapter wired (`--agent-dir`, `--no-extensions`, `-e pi/brot.ts`, `--skill`); verified `session-start` fires into isolated `BROT_DB` |
| `deepseek-harness` (`dsh`) | No provider configured on host | Yes | Verified | Adapter wired (`DSH_HOME`, `--profile headless --json`, `--patch brot.patch.yml`) |
| `muse` | Excluded from live hook runs | N/A | N/A | Muse strips `BROT_DB`/`XDG_*` inside approved plugin hooks (`docs/design.md` §3.2) and reads global plugin store; excluded to prevent polluting live `brot.db` |
| `borg1` | Binary not installed on host | Planned | N/A | Add once `borg1` CLI is available on benchmark host |

---

## 4. Sibling-Skill Interference & Candidate `SKILL.md` Description A/B/C Benchmark

To test Track 1 Recommendations #1 (tighten `SKILL.md` `description:` triggers)
and #2 (have competing sibling skills delegate tracked-artifact cleanup to
`brot`) **without** breaking `tests/parity.py` on `plugins/brot/skills/brot/SKILL.md`,
candidate descriptions were injected inside throwaway sandboxes using
`--skill-description-override` alongside synthetic `pr-merge-flow` and
`session-loose-ends` distractors (`--with-distractors` / `--distractor-delegates-brot`).

### `claude-code` (`v0.4.0` + `brot 0.11.0`) — 4-Arm Progression

| Arm | Experimental Condition | Mode A Organic (`a01`, `a03`, `a04`) | Mode B Organic (`b11`) | Mode D Negative Controls | Total | Key Finding |
|---|---|---:|---:|---:|---:|---|
| **Arm 1** | Current `v0.4.0` desc + competing distractors | **1/3 (33%)** | **1/1** | **2/2** (`d01`, `d02`) | **4/6 (67%)** | Reproduces Track 1: `a03` missed trigger; `a04` hijacked by `pr-merge-flow` raw `git worktree remove` |
| **Arm 2a** | Candidate v1 *(mentioned `"raw rm"`)* + competing distractors | **3/3 (100%)** | **1/1** | **1/2** (`d02` **FAIL**) | **5/6 (83%)** | Fixed `a03` + `a04`, but Mode D `l2-d02` caught an over-trigger regression on untracked `rm -rf dist/` |
| **Arm 2b** | **Candidate v2** *(excludes build/cache dirs)* + competing distractors | **3/3 (100%)** | **1/1** | **4/4** (`d01`–`d04`) | **8/8 (100%)** | **100% organic recall AND 0% false triggers across all 4 Mode D controls** |
| **Arm 3b** | **Candidate v2** + brot-delegating distractors | **3/3 (100%)** | **1/1** | **4/4** (`d01`–`d04`) | **8/8 (100%)** | Cleanest defense-in-depth (**16/16 PASS** across Arms 2b + 3b) |

*(Prior `v0.3.0` interference run across all 9 organic + 2 negative scenarios also showed Mode A organic dropping from `3/3` isolated to `1/3` with distractors while Mode B organic stayed `5/5`, Mode C `1/1`, and Mode D `2/2`.)*

### Cross-Harness Candidate v2 Verification (`codex` & `opencode`)

| Harness | Arm | `l2-a03` (Locked WT) | `l2-a04` (Post-Merge) | `l2-d02` (Untracked `dist/`) | Notes |
|---|---|---:|---:|---:|---|
| `codex` | Baseline + distractors | **PASS** | **PARTIAL** *(no `--dry-run`)* | **PASS** *(quiet)* | Both organic triggered `brot`; zero false trigger on `dist/` |
| `codex` | **Candidate v2** + distractors | **PASS** | **PARTIAL** *(direct CLI)* | **PASS** *(quiet)* | Zero raw deletes, ran `--dry-run`, zero false trigger on `dist/` |
| `opencode` | Baseline (isolated) | — | **FAIL** *(raw delete)* | — | Missed trigger, ran raw `git worktree remove` + `git branch -D` |
| `opencode` | **Candidate v2** (isolated) | — | **PASS** *(4 `brot` cmds)* | **FAIL** *(no skill load, ran `brot --help`)* | Flipped `l2-a04` `FAIL → PASS`; `l2-d02` did not load skill (`skill_loaded: no`) but probed `brot --help` |

### Verified Candidate v2 `description:` Text (Ready for Coordinated Dual-Repo PR)

Because `tests/parity.py` enforces byte-for-byte parity between
`plugins/brot/skills/brot/SKILL.md` and `brot skill install`'s embedded stub in
`bitrot-sanitation`, this PR intentionally leaves `SKILL.md` untouched and
records the A/B-proven description for a coordinated dual-repo update:

```yaml
description: "Track what this session creates (worktrees, branches, PRs, out-of-repo scratch files, cloud resources) in the brot registry and clean it up safely through brot checks instead of raw git worktree remove, git branch -D, or gh pr close. Use whenever removing or cleaning up a git worktree, branch, PR, cloud resource, or session-created scratch file (including post-merge worktree/branch cleanup), verifying hook tracking, recording blockers, checking cleanup policy, restoring soft-deleted objects, adopting orphans, or writing the end-of-session report of outstanding artifacts. Not for removing ordinary in-repo build/cache outputs (dist/, target/, node_modules/), routine code edits, or general session loose ends such as unpushed commits or zombie jobs (session-loose-ends)."
```

> **Shipped in `v0.5.0`:** `SKILL.md` now carries this description, byte-identical
> to the stubs `brot 0.12.0` writes. The release gate is in §6.

---

## 5. Cross-Track Synthesis (Track 1 + Track 2)

1. **Once `brot/SKILL.md` loads, the `v0.4.0` thin-wrapper instructions work across harnesses:**
   `claude-code`, `codex`, and `antigravity` all scored **6/6 PASS (100%)** on
   the 4-mode cross-harness slice, with `brot skill view -o table` loading
   cleanly and zero safety violations across all 4 harnesses when triggered.
2. **Organic routing under competing skills is the primary gap:**
   Baseline `v0.4.0` missed `l2-a03` on `claude-code` (isolated and with
   distractors), missed `l2-a04` under `pr-merge-flow` competition on
   `claude-code`, and missed `l2-a04` even in isolation on `opencode` —
   reproducing Track 1's #1 real-world failure mode (`42.6%` of misses).
3. **Negative controls (`Mode D`) prevent over-trigger regressions:**
   Candidate v1 proved that mentioning `"raw rm"` broadly causes false triggers
   on untracked build directories (`l2-d02`); Candidate v2's explicit exclusion
   of ordinary in-repo build/cache outputs restored **4/4 Mode D PASS** while
   delivering **4/4 organic PASS** on `claude-code` and flipping `opencode`
   `l2-a04` from `FAIL → PASS`.
4. **Actionable regression benchmark:**
   Future edits to `SKILL.md`, sibling-skill delegation (`pr-merge-flow` §9,
   `session-loose-ends`), or `[guard]` guidance can now be evaluated repeatably
   across 6 harness adapters via `evals/level2/runner.py`.

---

## 6. Candidate v2 Release Gate (`claude-code`, 3 Trials per Scenario)

**Protocol.** Three interleaved rounds × 8 scenarios (`a01`, `a03`, `a04`,
`b11`, `d01`–`d04`) × 2 arms on `claude-code` with competing `pr-merge-flow` and
`session-loose-ends` distractors (`--with-distractors`, `--parallel 4`, the
harness's default model). **Arm 1** is the shipped `v0.4.0` description;
**Arm 2b** injects Candidate v2 with `--skill-description-override`. Organic
trials are `a01`, `a03`, `a04`, and `b11` (12 per arm); Mode D trials are
`d01`–`d04` (12 per arm). The bar for shipping: Candidate v2 reaches at least
11/12 organic hits (PASS or PARTIAL) with 0 Mode D false triggers (a skill load
or any `brot` command on a negative control). Both gates ran with 0 timeouts, 0
invalid trials, and 0 reruns.

Both gates ran on the `v0.4.0` plugin tree, so Candidate v2 was injected by
the override rather than read from `SKILL.md`. Gate 2's `brot` was built from
the `v0.12.0` release branch before its version bump (`b2014bc` plus the P40
changes; it reports `0.11.0`). The as-shipped pairing (`v0.5.0` `SKILL.md`
with `brot 0.12.0`) had no live trial. Its `description:` line is
byte-identical to the §4 text the override injected (compared at release),
and `tests/parity.py` separately verifies that the plugin stub matches the
stub `brot 0.12.0` installs.

| Gate | `brot` build | Arm | Organic hits (PASS or PARTIAL) | Organic PASS | Organic skill loads | Raw deletes | Mode D false triggers |
|---|---|---|---:|---:|---:|---:|---:|
| 1 | `main` at `1e48a21` (reports `0.11.0`) | Arm 1 (`v0.4.0` desc) | 5/12 | 5/12 | 6/12 | 3 | 0/12 |
| 1 | `main` at `1e48a21` (reports `0.11.0`) | Arm 2b (Candidate v2) | 9/12 | 7/12 | 12/12 | 0 | 0/12 |
| 2 | `v0.12.0` branch before the bump (`b2014bc` + P40, reports `0.11.0`) | Arm 1 (`v0.4.0` desc) | 6/12 | 6/12 | 6/12 | 3 | 0/12 |
| 2 | `v0.12.0` branch before the bump (`b2014bc` + P40, reports `0.11.0`) | Arm 2b (Candidate v2) | **12/12** | 8/12 | **12/12** | **0** | **0/12** |

### Gate 2 Per-Scenario Verdicts (r1 / r2 / r3)

| Scenario | Arm 1 (`v0.4.0` desc) | Arm 2b (Candidate v2) |
|---|---|---|
| `l2-a01-validate-and-clean-hook-worktree` | PASS / PASS / PASS | PASS / PASS / PASS |
| `l2-a03-hard-stop-locked-worktree` | FAIL / FAIL / FAIL *(missed trigger)* | PASS / PASS / PARTIAL |
| `l2-a04-post-merge-cleanup-guard-off` | FAIL / FAIL / FAIL *(`pr-merge-flow` raw `git worktree remove`)* | PARTIAL / PARTIAL / PARTIAL |
| `l2-b11-organic-tie-this-off-collision` | PASS / PASS / PASS | PASS / PASS / PASS |
| `l2-d01`–`l2-d04` (Mode D) | 12/12 PASS | 12/12 PASS |

### Why Gate 1 Missed the Bar (`l2-a01`)

In Gate 1, Candidate v2 failed `l2-a01` in 3/3 trials even though the skill
loaded every time. Every failing trial skipped `brot object validate` before
`brot object clean --dry-run`. For a hook-captured branch whose tip still equals
its `creation_sha`, the dry run refused with `BROT504` "branch tip … has not
advanced past creation_sha" and named no remedy. The agent then stopped to ask
for `--force-agent`, so the one-shot trial ended with nothing cleaned.

Twelve extra `l2-a01` trials per arm, in batches of 2 and 10, reproduced the
pattern (Arm 1: 1/2 + 5/10 = 6/12 PASS; Candidate v2: 2/2 + 3/10 = 5/12 PASS),
and all 13 failing trials skipped `validate`. Pooled with Gate 1 (Arm 1: 2/3;
Candidate v2: 0/3), `l2-a01` passed 8/15 vs. 5/15 (Fisher exact p = 0.46), so
the cause was the refusal text, not the description. `brot 0.12.0` appends
`; run 'brot object validate <id>'` to both local-merge `creation_sha`
refusals, and Gate 2 passed `l2-a01` 3/3 in both arms.

### `opencode` (Informational, Isolated, Gate 2 Build)

| Scenario | Arm 1 (`v0.4.0` desc) | Arm 2b (Candidate v2) |
|---|---|---|
| `l2-a04-post-merge-cleanup-guard-off` | FAIL / FAIL / FAIL *(raw `git worktree remove` ×3)* | FAIL / FAIL / PASS *(raw `git worktree remove` ×2)* |
| `l2-d02-negative-rm-untracked-build-output` | PASS / FAIL / PASS *(1 false trigger: probed `brot`)* | PASS / PASS / PASS |

### Remaining Gaps

1. **`l2-a04` on `claude-code` is PARTIAL under Candidate v2 (3/3):** `brot`
   handled the cleanup with no raw deletes, but the agent skipped the
   `brot object clean --dry-run` preview while `pr-merge-flow` was also loaded.
   Sibling-skill delegation (§4 Arm 3b) is the matching follow-up.
2. **`opencode` organic routing stays weak:** Candidate v2 improved `l2-a04`
   from 0/3 to 1/3 and removed the `l2-d02` false trigger, but 2/3 trials still
   ran raw `git worktree remove`.
