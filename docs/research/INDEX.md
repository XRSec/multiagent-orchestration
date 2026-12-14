---
doc_id: DOCS-RESEARCH-INDEX
status: CURRENT
version: 3.0.2
last_verified: 2026-12-14
language: en-US
---

# Technical Research Router (Micro-Kernel)

Parent router: [../INDEX.md](../INDEX.md). Cross-harness benchmarks, ACP ecosystem surveys, and prompt/compaction studies informing **MBot**. *(Historical Paseo-only recon reports are archived under [../archive/paseo/INDEX.md](../archive/paseo/INDEX.md).)*

## 1. ACP Ecosystem & Multi-Harness Lifecycle Benchmarks

- [acp-peer-survey.md](acp-peer-survey.md) — Cross-implementation survey (`claude-code-acp`, `codex-acp`, `goose`, Gemini CLI) on ACP transport framing and timeout handling.
- [agy-acp-ecosystem-tracking.md](agy-acp-ecosystem-tracking.md) — Ecosystem tracking of `t3code` and community `agy-acp` adapters.
- [magpie-agy-bridge-comparison.md](magpie-agy-bridge-comparison.md) — Source comparison against `yce-magpie-agy` (turn-owned lifetime, tool dedup, hash-gated resume).
- [t3-code-lifecycle.md](t3-code-lifecycle.md) — `t3code` 4-layer state model (`Run -> RunAttempt -> ExecutionNode -> ProviderTurn`) and startup orphan sweep.
- [cindy-bot-model-fallback-architecture-report.md](cindy-bot-model-fallback-architecture-report.md) — Cindy model-chain failover vs interactive fail-fast error classification.
- [terminal-architecture-t3code-paseo-orca-cindy.md](terminal-architecture-t3code-paseo-orca-cindy.md) — Comparative architecture benchmark (`t3code`, `paseo`, `orca`, `cindy`) across PTY lifecycle, transport/replay, WKWebView rendering, agent synergy, mobile/remote, and security + MBot Phase 2 blueprint (`T101`).

## 2. Context Compaction, Intent Distillation & Meta-MCP Studies

- [dual-session-companion-intent-deep-research.md](dual-session-companion-intent-deep-research.md) — Dual-session intent compilation and reply distillation architecture (companion HTML visual: `dual-session-companion-intent-deep-research.html`).
- [Claude Code 多智能体提示词方案对比.md](Claude%20Code%20%E5%A4%9A%E6%99%BA%E8%83%BD%E4%BD%93%E6%8F%90%E7%A4%BA%E8%AF%8D%E6%96%B9%E6%A1%88%E5%AF%B9%E6%AF%94.md) — Empirical mechanics of Context Rot, `/compact` summarization loss, and subagent prompt replacement.
- [AI运行时元MCP动态编排架构调研.md](AI%E8%BF%90%E8%A1%8C%E6%97%B6%E5%85%83MCP%E5%8A%A8%E6%80%81%E7%BC%96%E6%8E%92%E6%9E%B6%E6%9E%84%E8%B0%83%E7%A0%94.md) — Theoretical analysis of Byte-0 static tool gateways for KV cache preservation.

## 3. Claude Desktop Reverse-Engineering Suite (`v18.19841.1`)

- [claude-desktop-runtime-ui-motion-and-btw-layout.md](claude-desktop-runtime-ui-motion-and-btw-layout.md) — Collapsed runtime status rotation (`collapsedStatusText`, `mergeLiveLoneStep`), shimmer/motion tokens, top-right background tasks pill, `/btw` dual-rounded card geometry, and zero-`backdrop-filter` WKWebView (`T90-Perf`) adaptation matrix.
- [claude-desktop-prompt-composition-and-skills.md](claude-desktop-prompt-composition-and-skills.md) — System prompt layered assembly (`coworkSyspromptMap`, `spSectionPrompts`, `systemPromptRendererAppends`), `{{promptCacheBoundary}}` KV-cache prefix preservation, and `.skill` / `reference/*.md` progressive sharding.
- [claude-desktop-architecture-workers-mcp-and-windows.md](claude-desktop-architecture-workers-mcp-and-windows.md) — 6-worker `utilityProcess` isolation matrix, Frame/Cowork artifact micro-kernel, auxiliary windows (`quickWindow`, `buddy`, `computerUse*`, `localExecConsent`), dual-mode MCP hosts, and MBot P0/P1/P2 reuse roadmap.
- [claude-cindy-project-and-multi-worktree-blueprint.md](claude-cindy-project-and-multi-worktree-blueprint.md) — First-class Project entity, dual-source folder/clone creation, impact-precheck deletion, 1-project-to-multi-worktree sidebar folding, runtime `extraDirs`/`instructions` inheritance, `.worktreeinclude` / `.worktree-keep`, auto repo icon discovery, Home `Branch | Worktree` capsule, clickable header badge, inline rename, 1-time intro, and missing-worktree restore (`Claude Desktop v18.19841.1` + `Cindy` benchmark for `T149`–`T153`).
- [federated-daemon-to-daemon-group-mesh-blueprint.md](federated-daemon-to-daemon-group-mesh-blueprint.md) — Peer-to-peer MBot Daemon federated group mesh (Ed25519 node identity, outbound WS tunnel, `@partner@node` routing, symmetric `Downgrade-to-Ask` execution guard, and actor-isolated memory/behavior prediction).
