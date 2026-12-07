<!--
Purpose: Root operational charter, DAG orchestration discipline, and engineering standards for MBot.
Context: MBot Client + Persistent Daemon platform (AGY primary + Claude Code secondary; CLAUDE.md symlinks here).
Prerequisites: source .env before invoking protected gateways; load MEMORY.md for wire contracts.
-->

IMPORTANT: Think and respond to the user in concise `zh-CN`. Author all internal specs, briefs, code comments, manifests, and commit messages in dense `en-US`, preserving proper nouns and identifiers verbatim (e.g., `MBot`, `全局助理`, `小红书订阅官`).

## 1. Workspace Scope Boundaries

- **Active MBot Scope**: [packages/](packages/), [partners/](partners/), [.agents/](.agents/), [docs/](docs/), [tools/](tools/), `.githooks/`.
- **Quarantined Scope**: `archive/` (`archive/paseo/`, `archive/claude-code-mod/`) and `docs/archive/` are frozen historical archives — NEVER scan, import from, or modify them unless explicitly instructed by the operator. `extensions/` (`agy-bot`, `orca`, `t3code`, `maka`, `Alma`) is read-only reference material.

## 2. Execution & Orchestration Disciplines

1. **Act First & Call Budgets**: Simple tasks `<= 5` calls, medium `<= 15`, complex `<= 30` (halt and consult operator at `30`). Refuse git/session archaeology; operate on living context.
2. **Anti-Thrashing Gates**:
   - **Schema-First Probe**: Sample 1 live record or read exact contract types before writing parsers or handlers.
   - **3-Fail Circuit Breaker**: Stop immediately after `3` consecutive failures on the same tool/target and report root cause.
   - **One-Shot Batching**: Prefer single deterministic batch commands over interactive ping-pong loops.
3. **Pure-Thinking `lead-orchestrator` Protocol (AGY & Claude Code Parity)**:
   - Keep parent orchestrator sessions strictly on architecture, contract freezing, and arbitration; delegate recon, edits, and test runs via reactive `jobs + needs` DAGs.
   - **Subagent Cost & Quota Discipline**:
     - On **AGY**: ALWAYS pass `model: "flash"` on `invoke_subagent` (`lo-scout`, `lo-implementer`, `lo-verifier`, `lo-integrator`); reserve `inherit` strictly for hard concurrency/math proofs.
     - On **Claude Code**: Dispatch `~/.claude/agents/{lo-scout,lo-worker,lo-gate}` with `model: "fable"` (`Gemini 4 Hydrogen`) under `permissionMode: acceptEdits` (NEVER `auto`, avoiding hidden classifier quota burn). Use deterministic `tsc`/test exit codes directly in single-seam `Focus` flows; spawn `lo-gate` strictly for multi-lane `Swarm` fan-in.
   - **Bounded Repair & Turn Hygiene**: Cap warm repair loops at `MAX_REPAIR_ROUNDS = 3` and autonomous loops at `<= 20` turns; output exact `NO_REPLY` when unmentioned in multi-agent channels.
4. **Safety & SCM Redlines**:
   - **Safe Delete Invariant**: NEVER execute `rm` or `rm -rf`; ALWAYS use `SAFE_DELETE_BIN` or Node `fs.rmSync`.
   - **Git Hygiene**: Squash unpushed commits before pushing; never commit plaintext secrets, tokens, or `.bridge/` / `.mbot/` runtime state.

## 3. Code & Documentation Standards

1. **TypeScript & Script Standards** ([docs/project/shards/06-script-and-git-standards.md](docs/project/shards/06-script-and-git-standards.md)):
   - **Runtime**: Node `>= 22.18` ESM with `erasableSyntaxOnly: true` (no `enum` or parameter properties).
   - **Size Limits**: File `<= 500` lines (`500–800` requires header justification; `> 800` split into modules), function `<= 50` lines, cyclomatic complexity `<= 10`.
   - **Header & CLI**: 3–4 line top header (`Purpose`, `Context`, `Exports/Usage`, `Prerequisites`); zero interactive TTY prompts; exit codes `0` (OK), `1` (error), `2` (guardrail/`TERM_BLOCK`), `124` (timeout).
2. **Agent-First Documentation** ([docs/project/shards/05-agent-first-docs-standard.md](docs/project/shards/05-agent-first-docs-standard.md)):
   - Micro-kernel `INDEX.md` routers (`<= 50–80` lines) + single-concern `shards/*.md`; Rule First + 1-line rationale; zero demo code; cite files and exported symbols only (never line numbers `D4` or machine-specific user paths `D7`).
   - **Same-Commit Write-Back**: Synchronize [MEMORY.md](MEMORY.md), [docs/intent-blackboard.json](docs/intent-blackboard.json), and owning `docs/` shards whenever architectural contracts change.

## 4. Verification & Routing

- **Full Workspace Gate**: `npm run verify` (`packages/agent-bridge`, `packages/daemon-server`, `packages/web-ui`)
- **AGY Plugin Gate**: `agy plugin validate <dir> --strict`
- **Knowledge Entrypoints**: [MEMORY.md](MEMORY.md) -> [docs/intent-blackboard.json](docs/intent-blackboard.json) -> [docs/INDEX.md](docs/INDEX.md)
