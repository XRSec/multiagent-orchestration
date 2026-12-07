---
doc_id: PROJ-INDEX
status: CURRENT
version: 2.0.0
last_verified: 2026-12-02
language: en-US
---

# Project Documentation Router (Micro-Kernel)

Branch router for **MBot** repository topology, engineering philosophy, partner/subagent hierarchy, delivery verification, documentation rules, and script/SCM standards. Parent router: [../INDEX.md](../INDEX.md). Root charter: [../../AGENTS.md](../../AGENTS.md).

## Shard Routing Table

| Shard | Load Condition (`LOAD_IF`) | Primary Scope |
| :--- | :--- | :--- |
| [shards/01-repository-overview.md](shards/01-repository-overview.md) | Inspecting MBot directory layout, `partners/` vs `.bridge/` separation, or `archive/` boundaries | Active `packages/agent-bridge/` & `partners/` layout, `.agents/agents.json` mounting, quarantine rules |
| [shards/02-agent-philosophy.md](shards/02-agent-philosophy.md) | Designing orchestration, prompt hierarchies, context budgets, KV caching, or harness adapters | 10 core Agent engineering principles, anti-patterns, and isolation axioms |
| [shards/03-bot-fleet-and-teams.md](shards/03-bot-fleet-and-teams.md) | Defining Folder-per-Partner bundles, dispatching `lo-*` DAG subagents, or mapping cross-harness tools | `lead-orchestrator` (`lo-*`) roles, `partners/` bundle matrix, AGY vs Claude Code capability projection |
| [shards/04-delivery-and-verification.md](shards/04-delivery-and-verification.md) | Dispatching `<task_brief>`, auditing `<worker_handoff>`, running QA gates, or handling retries | Task lifecycle, zero-trust verification gates, Proof Triad, and 3-round warm repair cap |
| [shards/05-agent-first-docs-standard.md](shards/05-agent-first-docs-standard.md) | Creating, editing, auditing, or linting any `.md` file, `SKILL.md`, or manifest | `agent-first-docs` axioms, micro-kernel shard topology, `D1`–`D13` rules, same-commit write-back |
| [shards/06-script-and-git-standards.md](shards/06-script-and-git-standards.md) | Writing TypeScript/CLI scripts, hooks, deleting files, or executing Git operations | `<= 500` line budget, complexity `<= 10`, exit codes, Safe Delete invariant, squash-before-push |
