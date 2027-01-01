---
doc_id: DOCS-DESIGN-INDEX
status: CURRENT
version: 2.1.0
last_verified: 2026-12-03
language: en-US
---

# Design Documentation Router (Micro-Kernel)

Parent router: [../INDEX.md](../INDEX.md). Routes active **MBot** subsystem specifications and runtime-agnostic multi-agent architecture patterns.

## 1. MBot Platform Specifications (`mbot/`)

- **[mbot/INDEX.md](mbot/INDEX.md)** — Load when working on `packages/agent-bridge/`, `packages/daemon-server/`, `packages/web-ui/`, `partners/`, `.agents/agents.json`, `SessionRunnerBroker`, session imports, `mbot-runtime` `mbot_codemode`, or Group Blackboards:
  - [mbot/shards/01-partner-compiler-and-isolation.md](mbot/shards/01-partner-compiler-and-isolation.md) — Folder-per-Partner schema, SHA-256 capability epochs, and `AgyPartnerCompiler` / `ClaudeCodePartnerCompiler`.
  - [mbot/shards/02-mcp-gateway-and-acp-harness.md](mbot/shards/02-mcp-gateway-and-acp-harness.md) — Loopback HTTP MCP warmup relay, dual-state tool normalization, `buildAgyAcpSpawnArgs`, concurrent `steer()`, and `AcpPermissionGate`.
  - [mbot/shards/03-daemon-replay-and-orca-queues.md](mbot/shards/03-daemon-replay-and-orca-queues.md) — `DaemonSessionSupervisor` monotonic `afterSeq` replay and `PartnerOrchestrationHub` FIFO/steer queues.
  - [mbot/shards/04-daemon-server-and-group-orchestration.md](mbot/shards/04-daemon-server-and-group-orchestration.md) — `@multiagent/daemon-server` SQLite WAL persistence, `threadRootId` scope isolation, group orchestration, and HTTP/SSE APIs.
  - [mbot/shards/05-web-ui-workbench.md](mbot/shards/05-web-ui-workbench.md) — `@multiagent/web-ui` Cindy macro shell × Antigravity micro-trajectory workbench and `daemonStore` SSE replay.
  - [mbot/shards/06-broker-and-session-import.md](mbot/shards/06-broker-and-session-import.md) — Detached `SessionRunnerBroker` hot-restart survival, lock-free 2-source 5-variant session import, and deterministic handoff continuation.
  - [mbot/shards/07-settings-engines-and-model-routing.md](mbot/shards/07-settings-engines-and-model-routing.md) — Settings Hub, Partner CRUD, engine binary/quota/token import, zero-turn model catalog, and live runtime overrides.
  - [mbot/shards/08-compute-lease-blackboard-and-codemode-mcp.md](mbot/shards/08-compute-lease-blackboard-and-codemode-mcp.md) — Phase 7 Blueprint (`EXPERIMENTAL`): Compute-Lease kernels, self-owned `mbot-runtime` `mbot_codemode` Meta-MCP, LSM-Tree Group Blackboard (`compact` + `learn`), and two-surface Group workbench.

## 2. Cross-Runtime Agent Architecture Patterns (`patterns/`)

- **[patterns/INDEX.md](patterns/INDEX.md)** — Load when designing prompt cache layers, compaction recovery, group-chat anti-loop cursors, blackboard token budgets, or multi-agent fan-out ROI:
  - [patterns/shards/01-attention-and-compaction.md](patterns/shards/01-attention-and-compaction.md)
  - [patterns/shards/02-cache-layers-and-instruction-budget.md](patterns/shards/02-cache-layers-and-instruction-budget.md)
  - [patterns/shards/03-groupchat-anti-loop-and-delta.md](patterns/shards/03-groupchat-anti-loop-and-delta.md)
  - [patterns/shards/04-blackboard-budget-and-arbitration.md](patterns/shards/04-blackboard-budget-and-arbitration.md)
  - [patterns/shards/05-multiagent-roi-and-memory.md](patterns/shards/05-multiagent-roi-and-memory.md)

## 3. Historical Paseo Archive

- [../archive/paseo/INDEX.md](../archive/paseo/INDEX.md) — Frozen Paseo-era plugin designs (`ARCHIVED`; ignore during MBot tasks).
