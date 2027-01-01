---
doc_id: DOCS-ROUTER
status: CURRENT
version: 6.1.0
last_verified: 2026-12-23
language: en-US
---

# Documentation Router (Micro-Kernel)

Master read-path router for **MBot**. Start at [../AGENTS.md](../AGENTS.md) (operational charter) and [../MEMORY.md](../MEMORY.md) (wire truths), then load only the specific branch `INDEX.md` and shard required for your task. Full inventory: [README.md](README.md).

## Core Routing Invariants

- **Authoritative Sources**: Operator intent lives in [intent-blackboard.json](intent-blackboard.json); frozen TypeScript/Zod schemas live in [../packages/agent-bridge/src/contracts.ts](../packages/agent-bridge/src/contracts.ts).
- **Archive Quarantine**: Historical Paseo docs under [archive/paseo/INDEX.md](archive/paseo/INDEX.md) and code under [../archive/](../archive/) are frozen (`ARCHIVED`) — skip them during MBot tasks.

## 1. Project Governance & Standards (`project/`)

Branch router: [project/INDEX.md](project/INDEX.md)
- [project/shards/01-repository-overview.md](project/shards/01-repository-overview.md) — MBot physical layout, `partners/` vs `.bridge/` separation, and quarantine boundaries.
- [project/shards/02-agent-philosophy.md](project/shards/02-agent-philosophy.md) — 10 core Agent engineering principles & isolation axioms.
- [project/shards/03-bot-fleet-and-teams.md](project/shards/03-bot-fleet-and-teams.md) — `partners/` + `bundled-partners/` roster, `lo-*` subagents, and cross-harness compilation.
- [project/shards/04-delivery-and-verification.md](project/shards/04-delivery-and-verification.md) — `<task_brief>` / `<worker_handoff>`, Proof Triad, and 3-round warm repair loop.
- [project/shards/05-agent-first-docs-standard.md](project/shards/05-agent-first-docs-standard.md) — `agent-first-docs` micro-kernel shard rules (`D1`–`D13`) & same-commit write-back.
- [project/shards/06-script-and-git-standards.md](project/shards/06-script-and-git-standards.md) — File/function line budgets, Safe Delete invariant, and Git hygiene.

## 2. Architecture Design Specifications (`design/`)

Branch router: [design/INDEX.md](design/INDEX.md) · **MBot Core Router**: [design/mbot/INDEX.md](design/mbot/INDEX.md)
- **Shards 01–04 (Kernel & Daemon)**: [01 Partner Compiler](design/mbot/shards/01-partner-compiler-and-isolation.md) · [02 MCP & ACP/Claude Harnesses](design/mbot/shards/02-mcp-gateway-and-acp-harness.md) · [03 Replay & Orca Queues](design/mbot/shards/03-daemon-replay-and-orca-queues.md) · [04 Daemon & Group Orchestration](design/mbot/shards/04-daemon-server-and-group-orchestration.md)
- **Shards 05–07 (UI, Broker & Settings)**: [05 Web UI Workbench](design/mbot/shards/05-web-ui-workbench.md) · [06 Broker & Session Import](design/mbot/shards/06-broker-and-session-import.md) · [07 Settings & Model Routing](design/mbot/shards/07-settings-engines-and-model-routing.md)
- **Shards 08–10 (Blackboard, Companion & Affairs)**: [08 Compute-Lease & `codemode` MCP](design/mbot/shards/08-compute-lease-blackboard-and-codemode-mcp.md) · [09 Companion, Adaptive Epochs & `:4310/mcp`](design/mbot/shards/09-companion-distiller-rolling-epochs-and-peer-awareness.md) · [10 Blackboard Affairs & Workflows](design/mbot/shards/10-blackboard-affairs-and-smart-workflow-closed-loop.md)
- **Shards 11–13 (Routing, Memory & Platform)**: [11 Smart Routes, AGY Pool & Failover](design/mbot/shards/11-smart-routes-agy-pool-and-failover.md) · [12 Memory Hierarchy & Scheduled Curation](design/mbot/shards/12-memory-hierarchy-and-scheduled-curation.md) · [13 Federation, Projects, Worktrees & Desktop](design/mbot/shards/13-federation-projects-worktrees-and-desktop.md)
- **Cross-Runtime Agent Patterns** ([design/patterns/INDEX.md](design/patterns/INDEX.md)) — Context Rot & compaction, Prompt Cache Byte-0 immutability, group-chat delta cursors, blackboard budgets, and multi-agent ROI.

## 3. Research, Vendor References & Archive

- [research/INDEX.md](research/INDEX.md) — ACP peer surveys, `t3code`/Cindy/Claude Desktop benchmarks, and federated mesh studies.
- [references/INDEX.md](references/INDEX.md) — Claude Code custom subagents and Anthropic Managed Agents references.
- [archive/paseo/INDEX.md](archive/paseo/INDEX.md) — Frozen Paseo-era plugin specs and upstream snapshots (`ARCHIVED`).
