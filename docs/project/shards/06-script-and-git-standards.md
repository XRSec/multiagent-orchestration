---
doc_id: PROJ-SCRIPT-GIT-STANDARDS
status: CURRENT
version: 2.0.0
last_verified: 2026-12-06
language: en-US
---

# Script Engineering, Safe Deletion & Git Hygiene Standards

Mandatory quantitative budgets, headless execution contracts, filesystem safety redlines, and SCM workflows governing `packages/`, `tools/`, `.githooks/`, and repository scripts. Parent router: [../INDEX.md](../INDEX.md).

## 1. Quantitative Line & Complexity Budgets

Bound script and module sizes strictly so subagents can read, reason over, and patch files within single-turn call budgets (`AGENTS.md` §2.2, §3.1):

| Metric | Quantitative Ceiling | Enforcement Action |
| :--- | :--- | :--- |
| Standard script / module length | `<= 500` lines | Default ceiling for all repository scripts and runtime modules |
| Extended justification band | `500–800` lines | Permitted only when line 2–4 of the file header states a concise 1-line architectural justification |
| Hard refactor ceiling | `> 800` lines | Split immediately into a thin CLI runner plus cohesive submodules under `./lib/` |
| Single non-test function length | `<= 50` lines | Decompose long routines into pure, single-responsibility helper functions |
| Cyclomatic complexity | `<= 10` per function | Flatten nested branches via guard clauses, lookup maps, or discriminated unions |

---

## 2. Universal 3–4 Line Header & Headless Execution Contract

### 2.1 Mandatory 3–4 Line Header Schema
Begin every script or runtime module created or touched in `<projectRoot>` (`packages/*/src/**`, `tools/**`, `.githooks/*`) with a 3–4 line header comment immediately below any shebang (matching `tools/mbot-task-reader/cli.mjs`):

```text
#!/usr/bin/env <node|bash|python3>
# Purpose: <1-line summary of capability and verification goal>
# Context: <invoking workflow, git hook, CI stage, or operator trigger>
# Usage: <exact non-interactive CLI syntax and flags>
# Prerequisites: <runtime version, required binaries, env vars; no interactive TTY required>
```

### 2.2 Zero-TTY Blocking & Runtime Discipline
- **No Interactive Prompts**: Supply all inputs via CLI flags, environment variables, or piped `stdin`. Interactive prompts (`read -p`, `readline` prompt loops, Python `input()`) are forbidden because headless subagents and CI workers hang until watchdog timeout on blocked `stdin`.
- **Batch Over Ping-Pong**: When diagnosing daemons, SQLite state, or task histories, bundle inspection steps into a single deterministic read-only command (such as `node tools/mbot-task-reader/cli.mjs`) rather than running repetitive shell polling loops.
- **Credential Hygiene**: NEVER hardcode secrets, tokens, or private endpoints in scripts; source `<projectRoot>/.env` (`[ -f .env ] && source .env`) before invoking authenticated gateways.
- **Language-Specific Rules**:
  - **Node.js (`.mjs`, `.ts`)**: Use native ES Modules (`node:fs`, `node:path`, `node:url`), target Node `>= 22.18` with `erasableSyntaxOnly: true` (no `enum` or parameter properties), export pure core functions for unit testing (`runCli`, `parseArgs` in `tools/mbot-task-reader/cli.mjs`), and guard CLI execution behind a `path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)` check setting `process.exitCode`.
  - **Bash (`.sh`, `.githooks/*`)**: Declare `set -euo pipefail` immediately below the header comment, trap unexpected failures where state cleanup is needed, and double-quote all variable expansions (`"$REPO_ROOT"`).
  - **Python (`.py`)**: Target Python `3.10+` standard library first; restrict Python utilities to offline analysis workspaces (`tools/`).

---

## 3. Deterministic Exit Code Contract

Return standardized exit codes across all CLI tools, linters, and hooks so orchestrators and `lo-gate` classify outcomes without regex-guessing prose:

| Exit Code | Symbolic State | Semantics & Automated Orchestrator Action |
| :--- | :--- | :--- |
| `0` | `TERM_OK` | Command and all assertions succeeded; stage may advance |
| `1` | `GENERAL_ERROR` | Test failure, runtime exception, or `--strict` drift mismatch; eligible for bounded `<repair_brief>` |
| `2` | `TERM_BLOCK` | Guardrail violation, unauthorized path, or missing required input; halt blind retries |
| `124` | `TIMEOUT` | Process exceeded deadline (`timeout(1)` or dual-clock watchdog); inspect blocking I/O or deadlocks |

---

## 4. Safe Delete Redline Invariant

Enforce non-destructive file removal across every shell command, hook, and TypeScript module (`AGENTS.md` §2.4):

| Execution Context | Forbidden Primitive | Mandatory Sanctioned Replacement |
| :--- | :--- | :--- |
| Interactive / Subagent Shell | `rm`, `rm -f`, `rm -rf`, `unlink` | Universal safe delete binary via `"${SAFE_DELETE_BIN}" <target>` (or Node `fs.rmSync` / `fs.promises.rm`) |
| Node.js / TypeScript Server | Unchecked `fs.rmSync(arbitraryPath, { recursive: true })` | Validate target first inside a managed `.mbot/` / temp prefix or compiled staging root (e.g. `.bridge/compiled-partners/`), then invoke `fs.rmSync` / `fs.promises.rm` |
| Temporary Test / Scratch Artifacts | Leaving stray temp directories or detached Broker processes | Clean up in `afterEach`/`finally` via `fs.rmSync(dir, { recursive: true, force: true })` and verify zero leaked `broker/cli.ts` processes |

- **Hard Redline**: Agents MUST NEVER invoke `rm` or `rm -rf` under any flag combination or shell wrapper.

---

## 5. Git Hygiene, Squash-Before-Push & Hook Discipline

1. **Git Squash Before Push**:
   - Squash local WIP, fixup, and review-iteration commits into a single atomic commit before pushing (`AGENTS.md` §2.4).
   - Pair every code/config change with its corresponding `docs/` shard update in the same atomic commit (`05-agent-first-docs-standard.md` §5).
2. **Branch & History Safety**:
   - Restrict non-TTY commit squashing (`git reset --soft <base> && git commit -m "..."`) strictly to unpushed local commits; NEVER force-push shared remote branches without explicit human authorization.
   - Never run `git add`/`git commit`/`git stash`/`git checkout` inside shared multi-worker trees unless explicitly authorized.
3. **`.githooks/` Hygiene**:
   - Keep active hooks under `.githooks/` aligned with MBot verification gates (`npm run verify`) and free of legacy quarantined references.

---

## 6. Read-Only Script & SCM Verification Commands

Execute from `<projectRoot>` before squashing and pushing script or hook modifications:

```bash
# Verify line budgets across tools/ and .githooks/ (flag > 500 extended and > 800 hard-split files)
wc -l tools/**/*.mjs tools/**/*.ts .githooks/* 2>/dev/null | awk '$2 != "total" && $1 > 500 { print ($1 > 800 ? "SPLIT_REQUIRED" : "JUSTIFY_HEADER"), $1, $2 }'

# Detect forbidden bare rm / rm -rf invocations in tools and git hooks
grep -rnE '(^|[;&|[:space:]])rm([[:space:]]+-[a-zA-Z]+)*[[:space:]]+' tools .githooks 2>/dev/null

# Detect forbidden interactive TTY prompts in tools and git hooks
grep -rnE 'read[[:space:]]+-p|input\(' tools .githooks 2>/dev/null

# Run read-only task-reader unit tests and full workspace verification
node --test tools/mbot-task-reader/cli.test.mjs
npm run verify
```
