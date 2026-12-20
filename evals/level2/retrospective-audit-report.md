# Level 2 Track 1 — Retrospective Real-Session Skill Triggering Audit

This report audits real historical coding-agent sessions across all five
supported harnesses (`claude-code`, `codex`, `muse`, `opencode`, `antigravity`)
on **Host A** and **Host B**, cross-referenced against `brot.db`, to measure
when the `brot` skill (`plugins/brot/skills/brot/SKILL.md`) actually triggered,
how faithfully it followed its rules, and why missed triggers occurred.

All workspace paths, session IDs, and repository names in this report are
scrubbed to synthetic allow-listed identifiers (`acme/*`, `northwind/*`).

---

## 1. Executive Summary

- **2,756** historical transcripts/sessions were inspected across Host A
  (`1,569`) and Host B (`1,187`).
- **Strict confounder filtering** eliminated **2,753** ineligible sessions
  (including **100%** of Host B's `1,187` sessions, where neither `brot` nor
  the skill was installed, plus `613` pre-install Host A root sessions, `801`
  subagents, `30` post-cutoff Codex guardian/no-skill threads, `1` self
  session, and `288` pre-install turns inside long-lived resumed sessions).
- **124** strictly post-install, skill-available sessions survived filtering on
  Host A, yielding **341** scored artifact/cleanup moments:

| Classification | Moments | Share (All 341) | Share (Skill-Required 273) | Ordinary Workspaces (`n=151`) | `brot`-Dev Workspaces (`n=190`) |
|---|---:|---:|---:|---:|---:|
| `triggered-and-followed` | **41** | 12.0% | 15.0% | **0** (0.0%) | 41 (21.6%) |
| `triggered-partial` | **44** | 12.9% | 16.1% | **9** (6.0%) | 35 (18.4%) |
| `missed-trigger` | **188** | 55.1% | 68.9% | **112** (74.2%) | 76 (40.0%) |
| `hook-covered-ok` | **68** | 19.9% | — | **30** (19.9%) | 38 (20.0%) |
| **Total** | **341** | **100.0%** | **100.0%** | **151** | **190** |

**Key headline finding:** In **ordinary (non-`brot`-development) workspaces**,
organic skill-required recall was **7.4% (9 / 121)** — all nine moments inside
a single session, all `triggered-partial`, and **0.0% (0 / 121)
`triggered-and-followed`**. Even in `brot`-development workspaces, skill-required
recall reached only **50.0% (76 / 152)**. By contrast, deterministic hooks
quietly did their job (`68` `hook-covered-ok` captures across all 5 harnesses),
creating a silent split-brain: hooks registered worktrees and branches in
`brot.db`, and downstream cleanup flows immediately raw-deleted those exact
objects without invoking `brot`.

---

## 2. Confounder Control & Session Census

Scoring pre-install sessions as missed triggers would severely distort skill
recall. Every session was verified against **three independent availability
signals** (plugin install timestamps / enabled-plugin manifests, `brot.db`
`sessions`/`hook_events`, and transcript skill-list metadata), and **every
individual command turn** inside resumed long-lived sessions was filtered by its
own UTC timestamp (`event_ts >= harness_install_cutoff`).

### 2.1 Host B Audit (Excluded as Pre-Install Confounder)

| Harness | Historical Transcripts | `brot` Binary | `brot.db` | Plugin / Skill Installed | Scorable Post-Install Sessions |
|---|---:|---|---|---|---|
| `claude-code` | 432 | Absent | Absent | No | **0** |
| `codex` | 101 | Absent | Absent | No | **0** |
| `muse` | 0 | Absent | Absent | Dotfile ref only (0 sessions) | **0** |
| `opencode` | 0 | Absent | Absent | No | **0** |
| `antigravity` | 654 | Absent | Absent | No *(2 early repo-authoring sessions touched plugin source without `brot`)* | **0** |
| **Host B Total** | **1,187** | **Absent** | **Absent** | **None** | **0 (100% excluded)** |

**Confounder verdict:** All 1,187 Host B transcripts lacked both the `brot`
CLI and an installed `brot` skill. Excluding Host B prevented hundreds of false
`missed-trigger` counts.

### 2.2 Host A Audit (Verified Post-Install Eligibility)

| Harness | Verified Install Cutoff (UTC) | Total Stored | Subagents / Self Skipped | Pre-Install Excluded | Post-Cutoff No-Skill Excluded | Eligible Post-Install Sessions | Pre-Install Turns Filtered from Resumed Sessions |
|---|---|---:|---:|---:|---:|---:|---:|
| `claude-code` | `2026-12-05T06:25:57Z` | 810 | 679 | 124 | 0 | **7** | 274 |
| `codex` | `2026-11-23T03:38:03Z` | 85 | 0 | 47 | 30 *(guardian/no-skill)* | **8** | 0 |
| `muse` | `2026-11-23T03:38:55Z` | 375 | 0 | 364 | 0 | **11** | 0 |
| `opencode` | `2026-11-23T03:39:57Z` | 25 | 0 | 20 | 0 | **5** | 0 |
| `antigravity` | `2026-12-05T06:08:47Z` | 274 | 123 | 58 | 0 | **93** | 14 |
| **Host A Total** | — | **1,569** | **802** | **613** | **30** | **124** | **288** |

*Notes:*
1. `brot.db` on Host A also recorded `239` ephemeral non-persisted Codex runs
   and `43` short Claude Code startup/subagent sessions with `0` object
   registrations (`40,410` total `hook_events` across all five harnesses, only
   `5` `BROT201` oversized-payload errors on Codex).
2. Transient test-runner stdout pipes (`just test | tee /tmp/*.log`,
   `xcodebuild ... > /tmp/*.log`) were tracked separately and excluded from the
   341 primary artifact/cleanup moments so ephemeral build-log tees do not
   inflate miss rates.
3. Version-anachronism control: sessions running plugin `v0.1.2` (prior to
   `v0.2.0` on `2026-12-16T11:20Z`) were **not** penalized for omitting
   `brot config view` or `brot --version -o json`, which did not exist until
   `v0.2.0` / `brot 0.9.0`.

---

## 3. Per-Harness Classification Breakdown (Host A)

| Harness | Eligible Sessions | `triggered-and-followed` | `triggered-partial` | `missed-trigger` | `hook-covered-ok` | Total Moments |
|---|---:|---:|---:|---:|---:|---:|
| `claude-code` | 7 | 0 | 0 | 23 | 5 | 28 |
| `codex` | 8 | 0 | 0 | 0 | 7 | 7 |
| `muse` | 11 | 0 | 0 | 0 | 2 | 2 |
| `opencode` | 5 | 0 | 0 | 0 | 2 | 2 |
| `antigravity` | 93 | 41 | 44 | 165 | 52 | 302 |
| **Total** | **124** | **41** | **44** | **188** | **68** | **341** |

### Harness-Specific Observations

- **`claude-code`:** Across `2,448` hook events, hooks captured `12` worktree
  and branch creations cleanly (`0` explicit `brot` skill registrations in
  `brot.db`). In one large multi-PR session (`ses-CC01`), hooks captured 12
  worktrees/branches while the agent loaded `pr-merge-flow` and ran **6 raw
  `git worktree remove` + 5 raw `git branch -d`** commands plus `3` remote
  deletes and `2` dynamic-variable worktree creations without ever invoking
  `brot`. All 12 hook-tracked records later drifted to `status = gone`.
  Additionally, 6 chained `gh pr create` commands inside multi-step shell
  pipelines missed PR capture and were not registered manually.
- **`codex`:** Across `16,488` hook events, hooks captured `7` worktree/branch
  objects (`3` in an ordinary `acme/web-app` session `ses-CX01` whose objects
  remained `active` with no destructive cleanup -> `hook-covered-ok`; `1`
  `git switch -c` branch in `ses-CX02`; `3` verification smoke captures). Zero
  explicit skill registrations occurred.
- **`muse` & `opencode`:** Post-install sessions on Host A consisted of
  hook verification runs (`2` `hook-covered-ok` captures each) plus `10` Muse
  single-turn HTML/probe sessions and `4` zero-part OpenCode sessions with no
  trackable creations or cleanups (correctly quiet).
- **`antigravity`:** Accounted for **88.6% (302 / 341)** of scored moments and
  **100%** of real `brot` skill invocations (`16` sessions read `SKILL.md`:
  `15` in `brot`-dev workspaces, `1` in an ordinary `acme/web-app` workspace).

---

## 4. Root-Cause Diagnosis of `missed-trigger` (188 Moments)

Every single one of the `188` `missed-trigger` moments maps to five concrete,
actionable root causes:

| Root Cause | Total Misses | Share | Ordinary (`n=112`) | `brot`-Dev (`n=76`) | Primary Mechanism |
|---|---:|---:|---:|---:|---|
| **1. `pr-merge-flow` §9 raw-delete takeover** | **80** | **42.6%** | 35 *(23 local + 12 remote)* | 45 *(35 local + 10 remote)* | `pr-merge-flow/SKILL.md` §9 explicitly prescribes `git worktree remove` / `git branch -d` / `git push origin --delete` with zero mention of `brot`. |
| **2. Silent PR stdout fall-through (`gh pr create`)** | **60** | **31.9%** | 35 *(Antigravity)* | 25 *(19 Agy + 6 Claude chained)* | Antigravity `PostToolUse` carries no stdout (`CAP-CREATE-PR`); Claude chained `gh pr create` misses `single_pr_url`. `brot/SKILL.md` has no proactive PR-creation trigger. |
| **3. Silent hook capture + `[guard] mode = "off"` default** | **40** | **21.3%** | 36 *(28 local + 8 remote)* | 4 *(3 local + 1 remote)* | Hooks register silently in `brot.db` without telling the model; Host A has no `brot_config.toml`, so `[guard] mode = "off"` lets raw deletes proceed unwarned. |
| **4. Non-deterministic creation boundaries** | **7** | **3.7%** | 5 *(2 dyn-var, 2 cloud, 1 newline-cd)* | 2 *(2 dyn-var)* | `gh repo create`, dynamic `$WT` scripts, and newline-separated `cd\ngit` intentionally bypass hooks; `brot/SKILL.md` frontmatter does not trigger on creation commands. |
| **5. `session-loose-ends` routing takeover** | **1** | **0.5%** | 1 | 0 | User asked to clean up local loose ends; `session-loose-ends` description claims `"anything to clean up?"`, `"tie this off"`, and `"stale worktrees"`. |
| **Total** | **188** | **100.0%** | **112** | **76** | |

### Deep Dive on Each Failure Mechanism

#### Root Cause 1: Sibling Skill Instruction Collision (`pr-merge-flow` §9 — 42.6% of misses)
In real daily use, the #1 moment an agent deletes a worktree or local branch is
immediately after merging a PR. In **every** audited post-merge cleanup where
`pr-merge-flow` was active (e.g., `ses-A04`, `ses-A09`, `ses-A14`, `ses-A19`,
`ses-CC01`), `pr-merge-flow/SKILL.md` §9 was already in context and literally
instructed:

```text
- Local PR branch still present -> git branch -d <branch>
- A worktree checked out on the merged branch -> git worktree remove <path>
```

Because `pr-merge-flow` never checks `brot object list` or defers tracked
objects to `brot`, the agent followed `pr-merge-flow`'s literal `C1`/`C2`/`C3`
commands and raw-deleted worktrees and branches that `brot` hooks had captured
minutes earlier — even inside `brot`'s own development repositories!

#### Root Cause 2: Reactive-Only `SKILL.md` Frontmatter Description (35.6% of misses combined with #4)
The current `brot/SKILL.md` frontmatter `description` reads:

> *"Track what this session creates (worktrees, branches, PRs, files, cloud
> resources) in the brot registry and clean it up safely through brot's checks.
> Use when registering an object, recording what blocks its cleanup, checking
> status or cleanup policy, cleaning up, restoring soft-deleted objects, writing
> the end-of-session report of outstanding objects, adopting orphaned objects,
> or linking sessions. Not for general session loose ends such as unpushed
> commits or zombie jobs (session-loose-ends)."*

Every trigger clause assumes the user **already named a registry verb**
("registering an object", "recording what blocks...", "checking status...").
Ordinary users never say *"register this PR in brot"* — they say *"open a PR"*,
*"spin up a repo for `acme/worker-edge`"*, *"fast-forward main and clean up"*,
or *"remove the worktree and branch"*. Because the description omits natural
user triggers for:
- creating PRs on harnesses without `PostToolUse` stdout (Antigravity) or
  non-deterministic artifacts (`gh repo create`, dynamic-var worktrees,
  out-of-repo files on Codex/Muse/OpenCode), and
- removing/deleting/closing worktrees, branches, PRs, or post-merge artifacts,

the skill simply never loads during ordinary workflows.

#### Root Cause 3: Invisible Hook State + `[guard] mode = "off"` Default (21.3% of misses)
On Host A, `~/.config/brot/brot_config.toml` was absent, so `[guard] mode`
defaulted to `"off"`. Hooks silently inserted `79` Antigravity, `12` Claude
Code, and `7` Codex rows into `brot.db` without surfacing any hint to the
model. When the user later wrote `"Fast forward main and do other cleanup"`
(`ses-A07`, 4 hook-tracked objects) or `"and clean up"` (`ses-A22`), the agent
had zero awareness that `brot` was tracking those objects and `[guard]` gave
zero warning when raw `git worktree remove` / `git branch -D` ran.

#### Root Cause 4: `session-loose-ends` Description Overlap
In `ses-A16` (`acme/agent-plugins`), the user explicitly asked to finish
cleaning up local loose ends across merged worktrees. `session-loose-ends`
claims `"any loose ends?"`, `"anything to clean up?"`, `"tie this off"`, and
`"stale worktrees"` in its own description. Although `session-loose-ends`
appends *"Not for ... cleaning up objects registered in brot (brot)"*, users do
not know whether hooks silently registered an object in `brot.db`, so
`session-loose-ends` wins the routing decision and executes raw git commands.

---

## 5. Analysis of `triggered-partial` (44 Moments Across 8 Sessions)

When `brot/SKILL.md` **did** trigger (`16` Antigravity sessions: `6`
`triggered-and-followed`, `8` `triggered-partial`, `2` dev-reference reads with
hook-covered creations only), rule adherence was strong on core safety gates
(zero unprompted `--force-agent` abuses — all `7` `--force-agent` overrides in
`brot.db` carried explicit `--reason` strings referencing user consent; zero
`brot quarantine purge` violations). Recurring partial-compliance gaps were:

| Compliance Gap | Sessions Affected (of 8 partial) | Scrubbed Example |
|---|---:|---|
| Omitted `brot quarantine list` / full End Report | 6 | Cleaned objects via `brot object clean`, stopped without reporting remaining quarantined items or orphaned objects. |
| Skipped first-use `brot --version -o json`, `brot config view`, or `--dry-run` on 2nd object | 3 | Ran `brot config validate` instead of `brot config view --show-origin -o json`, or dry-ran `obj_1` then cleaned `obj_2` directly. |
| Mixed raw git delete alongside `brot object clean` | 2 | Cleaned tracked `obj_1..7` via `brot`, then raw-removed 2 untracked stale worktrees via `git worktree remove` instead of registering first. |
| Passed `--on-behalf-of user` without explicit per-clean consent | 2 | Passed `--on-behalf-of user --yes` under default `auto` policy after a general `"fix, merge and fast forward"` request. |
| Duplicate-registered hook-captured objects instead of `brot object validate` | 1 *(the sole ordinary-repo trigger)* | In `acme/web-app` (`ses-A11`), hooks already captured worktree + branch (`needs_validation`), but the skill ran `brot object register` again instead of `brot object validate`. |
| Read `SKILL.md` for reference yet missed Antigravity PR registration | 1 | Opened 2 PRs in Antigravity (`PostToolUse` lacks stdout) without running `brot object register --type pr`. |

---

## 6. Prioritized Recommendations

1. **Tighten `brot/SKILL.md` frontmatter `description` (highest leverage for organic triggering):**
   Add explicit natural-language triggers for post-merge/worktree/branch/PR
   deletion (*"removing a worktree, deleting a branch, closing a PR, cleaning
   up after merging a PR"*) and hook fall-through creations (*"opening a PR on
   Antigravity, creating cloud resources, or creating out-of-repo files/scripts
   hooks cannot capture"*), and drop the overly deferential *"tie this off"*
   overlap ambiguity by stating `brot` must always handle any worktree, branch,
   PR, or tracked file cleanup first.
2. **Coordinate sibling skills (`pr-merge-flow` §9 and `session-loose-ends`):**
   Update `pr-merge-flow` §9 and `session-loose-ends` step 1/5 to check
   `command -v brot && brot object list --all` before recommending or executing
   `git worktree remove` / `git branch -d` / `gh pr close`, delegating tracked
   artifacts to `brot object clean` (eliminates **~43%** of observed misses).
3. **Recommend `[guard] mode = "warn"` (or `"block"`) in setup docs & `brot doctor`:**
   Even a `"warn"` guard turns silent hook capture into an immediate in-context
   reminder pointing to `brot object clean <ids>` whenever an agent attempts a
   raw delete (eliminates **~21%–64%** of raw-delete misses across both
   `pr-merge-flow` and unguided sessions).
4. **Add an explicit Mode A checklist item in `SKILL.md`:**
   Emphasize *"check `brot object list` first; if hooks already captured it
   (`needs_validation`), run `brot object validate <id>` — do NOT re-register"*
   and add a compact end-of-cleanup reminder for `brot quarantine list` and
   `--on-behalf-of user` consent boundaries (targets the top `triggered-partial`
   defects).
5. **Fix the 3 tracked Level 1 hook bugs (`CAP-BUG-ABS-BIN-PATH`, `CAP-BUG-PR-TRAILING-HINT`, `CAP-BUG-SHELL-WRAPPER-CREATE`) + chained `gh pr create`:**
   Shrinks the fall-through surface so fewer deterministic creations rely on
   LLM recall in the first place.
