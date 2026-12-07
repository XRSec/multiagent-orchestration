---
doc_id: DOCS-RESEARCH-INDEX
status: CURRENT
version: 3.0.0
last_verified: 2026-12-02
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

## 2. Context Compaction, Intent Distillation & Meta-MCP Studies

- [dual-session-companion-intent-deep-research.md](dual-session-companion-intent-deep-research.md) — Dual-session intent compilation and reply distillation architecture (companion HTML visual: `dual-session-companion-intent-deep-research.html`).
- [Claude Code 多智能体提示词方案对比.md](Claude%20Code%20%E5%A4%9A%E6%99%BA%E8%83%BD%E4%BD%93%E6%8F%90%E7%A4%BA%E8%AF%8D%E6%96%B9%E6%A1%88%E5%AF%B9%E6%AF%94.md) — Empirical mechanics of Context Rot, `/compact` summarization loss, and subagent prompt replacement.
- [AI运行时元MCP动态编排架构调研.md](AI%E8%BF%90%E8%A1%8C%E6%97%B6%E5%85%83MCP%E5%8A%A8%E6%80%81%E7%BC%96%E6%8E%92%E6%9E%B6%E6%9E%84%E8%B0%83%E7%A0%94.md) — Theoretical analysis of Byte-0 static tool gateways for KV cache preservation.
