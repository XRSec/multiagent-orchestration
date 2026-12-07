---
doc_id: DOCS-ROUTER
status: CURRENT
version: 5.5.0
last_verified: 2026-12-04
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
- [project/shards/03-bot-fleet-and-teams.md](project/shards/03-bot-fleet-and-teams.md) — `lead-orchestrator` (`lo-*`) subagent roles, `partners/` bundles, and cross-harness mapping.
- [project/shards/04-delivery-and-verification.md](project/shards/04-delivery-and-verification.md) — `<task_brief>` / `<worker_handoff>`, Proof Triad, and 3-round warm repair loop.
- [project/shards/05-agent-first-docs-standard.md](project/shards/05-agent-first-docs-standard.md) — `agent-first-docs` micro-kernel shard rules (`D1`–`D13`) & same-commit write-back.
- [project/shards/06-script-and-git-standards.md](project/shards/06-script-and-git-standards.md) — File/function line budgets, Safe Delete invariant, and Git hygiene.

## 2. Architecture Design Specifications (`design/`)

Branch router: [design/INDEX.md](design/INDEX.md)
- **MBot Core Specifications** ([design/mbot/INDEX.md](design/mbot/INDEX.md)) — Folder-per-Partner compilers, MCP warmup & tool normalization, `AgyHarnessAdapter` & `ClaudeCodeHarnessAdapter` parity, `DaemonSessionSupervisor` replay, `PartnerOrchestrationHub`, `@multiagent/daemon-server` ([design/mbot/shards/04-daemon-server-and-group-orchestration.md](design/mbot/shards/04-daemon-server-and-group-orchestration.md)), `@multiagent/web-ui` workbench ([design/mbot/shards/05-web-ui-workbench.md](design/mbot/shards/05-web-ui-workbench.md)), `SessionRunnerBroker` & 2-source 5-variant session import ([design/mbot/shards/06-broker-and-session-import.md](design/mbot/shards/06-broker-and-session-import.md)), Phase 5–6B Settings, Engines, Model Catalog & Runtime Overrides ([design/mbot/shards/07-settings-engines-and-model-routing.md](design/mbot/shards/07-settings-engines-and-model-routing.md)), Phase 7 Compute-Lease Kernels, LSM-Tree Group Blackboard & `codemode` MCP Blueprint ([design/mbot/shards/08-compute-lease-blackboard-and-codemode-mcp.md](design/mbot/shards/08-compute-lease-blackboard-and-codemode-mcp.md)), and Phase 8 Companion Distiller, `250K` Rolling Epochs & Peer Awareness Blueprint ([design/mbot/shards/09-companion-distiller-rolling-epochs-and-peer-awareness.md](design/mbot/shards/09-companion-distiller-rolling-epochs-and-peer-awareness.md)).
- **Cross-Runtime Agent Patterns** ([design/patterns/INDEX.md](design/patterns/INDEX.md)) — Context Rot & compaction, Prompt Cache Byte-0 immutability, group-chat delta cursors, blackboard budgets, and multi-agent ROI.

## 3. Research, Vendor References & Archive

- [research/INDEX.md](research/INDEX.md) — ACP peer surveys, `t3code` / `magpie` / Cindy benchmarks, and intent distillation studies.
- [references/INDEX.md](references/INDEX.md) — Claude Code custom subagents and Anthropic Managed Agents references.
- [archive/paseo/INDEX.md](archive/paseo/INDEX.md) — Frozen Paseo-era plugin specs and upstream snapshots (`ARCHIVED`).
