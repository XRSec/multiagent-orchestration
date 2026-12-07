---
doc_id: PROJ-PARTNER-TOPOLOGY
status: CURRENT
version: 2.0.0
last_verified: 2026-12-02
language: en-US
---

# Partner Architecture, Session Subagents & Orchestration Topology

Authoritative specification for **MBot**'s two-tier agent model: persistent **Folder-per-Partner** specialists under [../../../partners/](../../../partners/) and ephemeral **`lead-orchestrator` DAG subagents** defined in [../../../.agents/agents/lead-orchestrator.md](../../../.agents/agents/lead-orchestrator.md). Parent router: [../INDEX.md](../INDEX.md). *(Historical Paseo 15-bot roster specs reside in [../../archive/paseo/INDEX.md](../../archive/paseo/INDEX.md).)*

## 1. Two-Tier Agent Model

Separate durable domain ownership from ephemeral intra-session execution so context windows stay compact and Prompt KV Caches remain stable:

| Tier | Definition Location | Prompt & Capability Isolation | Lifecycle & Model Policy |
| :--- | :--- | :--- | :--- |
| **L0 Orchestrator (`lead-orchestrator`)** | `.agents/agents/lead-orchestrator.md` | Stripped of `edit_file`, `write_file`, and `run_command`; holds only planning and subagent tools | Runs on `Orchestrator (Carbon)` (`gemini-pro-orchestrator`); pure thinking, contract freezing, and `jobs + needs` DAG arbitration |
| **L1 Ephemeral DAG Subagents (`lo-*`)** | Session-scoped `define_subagent` inside `lead-orchestrator` | Role-specific System Prompt + `EnableWriteTools` toggle (`false` for recon/oracle, `true` for impl/gate) | Invoked explicitly with `model: "flash"` (`inherit` reserved strictly for deep mathematical/concurrency proofs); fresh context for `lo-verifier` |
| **L2 Domain Partners (`<partner-id>`)** | `partners/<partner-id>/` (`manifest.json`, `SOUL.md`, `mcp.json`, `skills/`) | Compiled with `inheritCustomizations: false`, explicit `tools`, isolated `skills`, and allowlisted `mcpServers` | Supervised by `DaemonSessionSupervisor` via `AgyHarnessAdapter` (`--agent <partner-id>`) or `ClaudeCodeHarnessAdapter`; coordinated via `PartnerOrchestrationHub` |

## 2. Standard `lead-orchestrator` Subagent Roles (`lo-*`)

| Role TypeName | Write Access | Default Model | Responsibility & Handback Gate |
| :--- | :--- | :--- | :--- |
| `lo-scout` | `false` | `flash` | Read-only repo reconnaissance, `git status -sb` dirty-path check, and candidate `jobs + needs` seam mapping |
| `lo-investigator` | `false` | `flash` / `inherit` | Hypothesis-falsifying root-cause debugger and pre-edit DAG contract stress-tester (`0` edits) |
| `lo-implementer` | `true` | `flash` | Surgical author scoped strictly to disjoint `OWNED_PATHS` without touching `.git/index` or `PROTECTED_PATHS` |
| `lo-verifier` | `true` *(exec gates only, `0` file edits)* | `flash` | Fresh-context adversarial `git diff` + build/typecheck/test gatekeeper (`Verdict: PASS | BLOCK`, `<= 3` warm repair rounds) |
| `lo-integrator` | `true` | `flash` | Post-`PASS` branch/worktree merger, documentation write-back synchronizer, and consent-gated SCM finisher |

## 3. Registered Folder-per-Partner Bundles (`partners/`)

| Partner ID | Model Tier | Native Tools Allowlist | Private Skills & MCP Grants | Role Summary |
| :--- | :--- | :--- | :--- | :--- |
| `research-auditor` | `flash` | `read_file`, `grep_search`, `find_by_name` | Skill: `evidence-verification`; MCP: `citation_index` | Adversarial, zero-mutation codebase and contract verifier validating compiler/gateway isolation |

## 4. Cross-Harness Capability Mapping

`PartnerManifest` (`packages/agent-bridge/src/contracts.ts`) keeps source bundles harness-neutral while compilers project native formats:
- **Antigravity (`agy`)**: `AgyPartnerCompiler` maps `modelTier` to AGY frontmatter `model`, `harnessModels.agy` to root CLI `--model <slug>`, skills to `./skills/<partner-id>/<skill>`, and MCP grants to `mcpServers: [{ name }]` paired with pre-warmed `session/new` bindings.
- **Claude Code (`claude-code`)**: `ClaudeCodePartnerCompiler` projects the same `SOUL.md`, tool allowlist, and staged skills into Claude subagent Markdown under `.bridge/compiled-partners/claude-agents/`.
