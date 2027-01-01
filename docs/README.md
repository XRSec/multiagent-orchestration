---
doc_id: DOCS-CATALOGUE
status: CURRENT
version: 7.1.0
last_verified: 2026-12-23
language: en-US
---

# Documentation Catalogue

Authoritative registry of active **MBot** documentation organized under the `agent-first-docs` micro-kernel & shards standard ([project/shards/05-agent-first-docs-standard.md](project/shards/05-agent-first-docs-standard.md)). Agents start lookups at [INDEX.md](INDEX.md).

---

## Part I: Root Manuals, Package Guides & Governance

### 1. Root Manuals & Master Routers
| Document | Title | Language | Lines | Status |
| :--- | :--- | :--- | ---: | :--- |
| [../README.md](../README.md) | MBot | en-US | 215 | CURRENT |
| [../README.zh-CN.md](../README.zh-CN.md) | MBot (Simplified Chinese) | zh-CN | 215 | CURRENT |
| [../AGENTS.md](../AGENTS.md) | Root Operational Charter | en-US | 45 | CURRENT |
| [../MEMORY.md](../MEMORY.md) | MBot — Architectural Memory (Micro-Kernel) | en-US | 65 | CURRENT |
| [INDEX.md](INDEX.md) | Documentation Router (Micro-Kernel) | en-US | 41 | CURRENT |
| [README.md](README.md) | Documentation Catalogue | en-US | 112 | CURRENT |
| [i18n-glossary.md](i18n-glossary.md) | MBot i18n Glossary & Translation Rules | en-US | 51 | CURRENT |
| [intent-blackboard.json](intent-blackboard.json) | MBot Intent Blackboard (SSOT) | en-US | 467 | CURRENT |

### 2. Project Governance, Philosophy & Standards (`project/`)
| Document | Title | Language | Lines | Status |
| :--- | :--- | :--- | ---: | :--- |
| [project/INDEX.md](project/INDEX.md) | Project Documentation Router (Micro-Kernel) | en-US | 22 | CURRENT |
| [project/shards/01-repository-overview.md](project/shards/01-repository-overview.md) | Repository Overview & Physical Topology | en-US | 48 | CURRENT |
| [project/shards/02-agent-philosophy.md](project/shards/02-agent-philosophy.md) | 10 Core Agent Engineering Principles | en-US | 156 | CURRENT |
| [project/shards/03-bot-fleet-and-teams.md](project/shards/03-bot-fleet-and-teams.md) | Partner Architecture, Session Subagents & Orchestration Topology | en-US | 59 | CURRENT |
| [project/shards/04-delivery-and-verification.md](project/shards/04-delivery-and-verification.md) | Multi-Agent Delivery, Handoff Contracts & Verification Gates | en-US | 136 | CURRENT |
| [project/shards/05-agent-first-docs-standard.md](project/shards/05-agent-first-docs-standard.md) | Agent-First Documentation Standard (`agent-first-docs`) | en-US | 108 | CURRENT |
| [project/shards/06-script-and-git-standards.md](project/shards/06-script-and-git-standards.md) | Script Engineering, Safe Deletion & Git Hygiene Standards | en-US | 108 | CURRENT |

### 3. Active Package Guides, Partner Skills & Archive Index
| Document | Title | Language | Lines | Status |
| :--- | :--- | :--- | ---: | :--- |
| [../packages/agent-bridge/README.md](../packages/agent-bridge/README.md) | `@multiagent/agent-bridge` | en-US | 55 | CURRENT |
| [../packages/daemon-server/README.md](../packages/daemon-server/README.md) | `@multiagent/daemon-server` | en-US | 50 | CURRENT |
| [../packages/web-ui/README.md](../packages/web-ui/README.md) | `@multiagent/web-ui` | en-US | 50 | CURRENT |
| [../packages/desktop/README.md](../packages/desktop/README.md) | `@multiagent/desktop` (Tauri 2 macOS Shell) | en-US | 56 | CURRENT |
| [../partners/research-auditor/skills/evidence-verification/SKILL.md](../partners/research-auditor/skills/evidence-verification/SKILL.md) | `evidence-verification` | en-US | 12 | CURRENT |
| [../skills/mbot-api/SKILL.md](../skills/mbot-api/SKILL.md) | `mbot-api` Skill Router (Direct Pi `mcp__mbot__*` + `@Aura` Fallback) | en-US | 71 | CURRENT |
| [../skills/mbot-api/shards/01-api-invocation.md](../skills/mbot-api/shards/01-api-invocation.md) | `mbot-api` Shard 01: Direct `mcp__mbot__*`, `:4310/mcp` & `node:http` Envelope | en-US | 94 | CURRENT |
| [../skills/mbot-api/shards/02-partners-and-agents-discovery.md](../skills/mbot-api/shards/02-partners-and-agents-discovery.md) | `mbot-api` Shard 02: Partners & Local Agents Discovery | en-US | 91 | CURRENT |
| [../skills/mbot-api/shards/03-delegation-and-operations.md](../skills/mbot-api/shards/03-delegation-and-operations.md) | `mbot-api` Shard 03: Delegation Playbooks, `tools.mcp__mbot__*` & Recovery | en-US | 71 | CURRENT |
| [../archive/README.md](../archive/README.md) | Historical Repository Archive | en-US | 16 | ARCHIVED |
| [archive/paseo/INDEX.md](archive/paseo/INDEX.md) | Archived Paseo Host Documentation | en-US | 17 | ARCHIVED |

---

## Part II: Design Documentation

### 4. Design Routers & MBot Core Specifications (`design/mbot/`)
| Document | Title | Language | Lines | Status |
| :--- | :--- | :--- | ---: | :--- |
| [design/INDEX.md](design/INDEX.md) | Design Documentation Router (Micro-Kernel) | en-US | 36 | CURRENT |
| [design/mbot/INDEX.md](design/mbot/INDEX.md) | MBot Architecture Design Router (Micro-Kernel) | en-US | 29 | CURRENT |
| [design/mbot/shards/01-partner-compiler-and-isolation.md](design/mbot/shards/01-partner-compiler-and-isolation.md) | Shard 01: Folder-per-Partner Compiler & Least-Privilege Isolation | en-US | 34 | CURRENT |
| [design/mbot/shards/02-mcp-gateway-and-acp-harness.md](design/mbot/shards/02-mcp-gateway-and-acp-harness.md) | Shard 02: MCP Warmup Gateway, Tool Normalization & Harness Adapters | en-US | 34 | CURRENT |
| [design/mbot/shards/03-daemon-replay-and-orca-queues.md](design/mbot/shards/03-daemon-replay-and-orca-queues.md) | Shard 03: Detached Daemon Session Replay & Orca Orchestration Queues | en-US | 25 | CURRENT |
| [design/mbot/shards/04-daemon-server-and-group-orchestration.md](design/mbot/shards/04-daemon-server-and-group-orchestration.md) | Shard 04: Persistent Daemon Server & Multi-Partner Group Orchestration | en-US | 109 | CURRENT |
| [design/mbot/shards/05-web-ui-workbench.md](design/mbot/shards/05-web-ui-workbench.md) | Shard 05: Pure-Web Workbench Shell & Micro-Trajectory UI | en-US | 69 | CURRENT |
| [design/mbot/shards/06-broker-and-session-import.md](design/mbot/shards/06-broker-and-session-import.md) | Shard 06: Detached `SessionRunnerBroker` & Lock-Free 2-Source 5-Variant Session Import | en-US | 59 | CURRENT |
| [design/mbot/shards/07-settings-engines-and-model-routing.md](design/mbot/shards/07-settings-engines-and-model-routing.md) | Shard 07: Settings Hub, Engines, Model Catalog & Runtime Routing | en-US | 62 | CURRENT |
| [design/mbot/shards/08-compute-lease-blackboard-and-codemode-mcp.md](design/mbot/shards/08-compute-lease-blackboard-and-codemode-mcp.md) | Shard 08: Compute-Lease Kernels, LSM-Tree Group Blackboard & Self-Owned `codemode` MCP | en-US | 129 | CURRENT |
| [design/mbot/shards/09-companion-distiller-rolling-epochs-and-peer-awareness.md](design/mbot/shards/09-companion-distiller-rolling-epochs-and-peer-awareness.md) | Shard 09: Companion Distiller, Adaptive Rolling Epochs, Peer Awareness & External `:4310/mcp` | en-US | 109 | CURRENT |
| [design/mbot/shards/10-blackboard-affairs-and-smart-workflow-closed-loop.md](design/mbot/shards/10-blackboard-affairs-and-smart-workflow-closed-loop.md) | Shard 10: Four-Layer Group Blackboard, `affairs` Bus, Topic Isolation & Workflow Closed Loop | en-US | 107 | CURRENT |
| [design/mbot/shards/11-smart-routes-agy-pool-and-failover.md](design/mbot/shards/11-smart-routes-agy-pool-and-failover.md) | Shard 11: Smart Routes, AGY Multi-Account Pool & Auto-Failover | en-US | 108 | CURRENT |
| [design/mbot/shards/12-memory-hierarchy-and-scheduled-curation.md](design/mbot/shards/12-memory-hierarchy-and-scheduled-curation.md) | Shard 12: Three-Tier Memory Hierarchy & Scheduled Curation | en-US | 95 | CURRENT |
| [design/mbot/shards/13-federation-projects-worktrees-and-desktop.md](design/mbot/shards/13-federation-projects-worktrees-and-desktop.md) | Shard 13: Federation Mesh, Projects, Git Worktrees & Tauri 2 Desktop | en-US | 82 | CURRENT |

### 5. Cross-Runtime Agent Architecture Patterns (`design/patterns/`)
| Document | Title | Language | Lines | Status |
| :--- | :--- | :--- | ---: | :--- |
| [design/patterns/INDEX.md](design/patterns/INDEX.md) | Cross-Runtime Agent Architecture Patterns Index | en-US | 30 | CURRENT |
| [design/patterns/shards/01-attention-and-compaction.md](design/patterns/shards/01-attention-and-compaction.md) | Attention Degradation Dynamics & Lossy Compaction Lifecycle | en-US | 112 | CURRENT |
| [design/patterns/shards/02-cache-layers-and-instruction-budget.md](design/patterns/shards/02-cache-layers-and-instruction-budget.md) | Prompt Cache Layers, Instruction Budget & Tool Governance | en-US | 112 | CURRENT |
| [design/patterns/shards/03-groupchat-anti-loop-and-delta.md](design/patterns/shards/03-groupchat-anti-loop-and-delta.md) | Group-Chat Monotonic Cursors, Safe Delta Slicing & Anti-Loop Gates | en-US | 107 | CURRENT |
| [design/patterns/shards/04-blackboard-budget-and-arbitration.md](design/patterns/shards/04-blackboard-budget-and-arbitration.md) | Shared Blackboard Token Budgeting & Three-Tier Quality Arbitration | en-US | 109 | CURRENT |
| [design/patterns/shards/05-multiagent-roi-and-memory.md](design/patterns/shards/05-multiagent-roi-and-memory.md) | Multi-Agent ROI, Write-Set Orthogonality & Progressive Memory | en-US | 108 | CURRENT |

---

## Part III: Technical Research & Vendor References

### 6. Benchmarks & Studies (`research/` & `references/`)
| Document | Title | Language | Lines | Status |
| :--- | :--- | :--- | ---: | :--- |
| [research/INDEX.md](research/INDEX.md) | Technical Research Router (Micro-Kernel) | en-US | 34 | CURRENT |
| [research/acp-peer-survey.md](research/acp-peer-survey.md) | ACP Peer Implementation Survey | en-US | 81 | REFERENCE |
| [research/agy-acp-ecosystem-tracking.md](research/agy-acp-ecosystem-tracking.md) | AGY ACP Ecosystem Tracking | en-US | 146 | REFERENCE |
| [research/magpie-agy-bridge-comparison.md](research/magpie-agy-bridge-comparison.md) | Magpie vs AGY Bridge Comparison | en-US | 185 | REFERENCE |
| [research/t3-code-lifecycle.md](research/t3-code-lifecycle.md) | T3 Code 4-Layer Lifecycle Study | en-US | 217 | REFERENCE |
| [research/cindy-bot-model-fallback-architecture-report.md](research/cindy-bot-model-fallback-architecture-report.md) | Cindy Model Fallback Architecture Report | en-US | 171 | REFERENCE |
| [research/terminal-architecture-t3code-paseo-orca-cindy.md](research/terminal-architecture-t3code-paseo-orca-cindy.md) | Comparative Terminal & Client Architecture Study | en-US | 194 | REFERENCE |
| [research/dual-session-companion-intent-deep-research.md](research/dual-session-companion-intent-deep-research.md) | Dual-Session Companion Intent Deep Research | zh/en | 676 | REFERENCE |
| [research/Claude%20Code%20%E5%A4%9A%E6%99%BA%E8%83%BD%E4%BD%93%E6%8F%90%E7%A4%BA%E8%AF%8D%E6%96%B9%E6%A1%88%E5%AF%B9%E6%AF%94.md](research/Claude%20Code%20%E5%A4%9A%E6%99%BA%E8%83%BD%E4%BD%93%E6%8F%90%E7%A4%BA%E8%AF%8D%E6%96%B9%E6%A1%88%E5%AF%B9%E6%AF%94.md) | Claude Code Multi-Agent Prompt Comparison | zh-CN | 334 | REFERENCE |
| [research/AI%E8%BF%90%E8%A1%8C%E6%97%B6%E5%85%83MCP%E5%8A%A8%E6%80%81%E7%BC%96%E6%8E%92%E6%9E%B6%E6%9E%84%E8%B0%83%E7%A0%94.md](research/AI%E8%BF%90%E8%A1%8C%E6%97%B6%E5%85%83MCP%E5%8A%A8%E6%80%81%E7%BC%96%E6%8E%92%E6%9E%B6%E6%9E%84%E8%B0%83%E7%A0%94.md) | Meta-MCP Dynamic Orchestration Study | zh-CN | 327 | REFERENCE |
| [research/claude-desktop-runtime-ui-motion-and-btw-layout.md](research/claude-desktop-runtime-ui-motion-and-btw-layout.md) | Claude Desktop Runtime UI, Motion & `/btw` Layout | en-US | 112 | REFERENCE |
| [research/claude-desktop-prompt-composition-and-skills.md](research/claude-desktop-prompt-composition-and-skills.md) | Claude Desktop Prompt Composition & Skills | en-US | 87 | REFERENCE |
| [research/claude-desktop-architecture-workers-mcp-and-windows.md](research/claude-desktop-architecture-workers-mcp-and-windows.md) | Claude Desktop Architecture, Workers, MCP & Windows | en-US | 76 | REFERENCE |
| [research/claude-cindy-project-and-multi-worktree-blueprint.md](research/claude-cindy-project-and-multi-worktree-blueprint.md) | Claude & Cindy Project and Multi-Worktree Blueprint | en-US | 23 | CURRENT |
| [research/federated-daemon-to-daemon-group-mesh-blueprint.md](research/federated-daemon-to-daemon-group-mesh-blueprint.md) | MBot Federated Daemon-to-Daemon Group Mesh | en-US | 48 | CURRENT |
| [references/INDEX.md](references/INDEX.md) | External Vendor References Router | en-US | 15 | REFERENCE |
| [references/claude-subagents-official.md](references/claude-subagents-official.md) | Official Claude Code Subagents Reference | en-US | 1478 | REFERENCE |
| [references/claude-managed-agents/README.md](references/claude-managed-agents/README.md) | Anthropic Managed Agents & Dreams Reference | en-US | 147 | REFERENCE |
