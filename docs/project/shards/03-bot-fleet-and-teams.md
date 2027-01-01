---
doc_id: PROJ-PARTNER-TOPOLOGY
status: CURRENT
version: 3.0.0
last_verified: 2026-12-20
language: en-US
---

# Partner Architecture, Session Subagents & Orchestration Topology

Authoritative specification for **MBot**'s Folder-per-Partner architecture across workspace overrides ([../../../partners/](../../../partners/)), bundled templates ([../../../packages/daemon-server/bundled-partners/](../../../packages/daemon-server/bundled-partners/)), and ephemeral intra-session subagent rosters. Parent router: [../INDEX.md](../INDEX.md). *(Historical Paseo 15-bot specs reside in [../../archive/paseo/INDEX.md](../../archive/paseo/INDEX.md).)*

## 1. Two-Tier Agent & Partner Model

MBot separates durable domain ownership (persisted Folder-per-Partner bundles) from ephemeral intra-session execution (`lo-*` subagents and Broker-managed child harnesses) so context windows remain bounded and Byte-0 Prompt KV Caches stay immutable:

| Tier | Source & Compilation Location | Prompt & Capability Isolation | Lifecycle & Execution Policy |
| :--- | :--- | :--- | :--- |
| **L0 Lead Partners (`lead-orchestrator`, `track-dispatcher`, `default`)** | `partners/<id>/` & `bundled-partners/<id>/` | Compiled with `inheritCustomizations: false`, explicit `nativeTools`, `skills`, and `mcpServers` | Pure planning, contract freezing, and `dispatch_job` (`writePaths` lease) / `spawn_harness` wave arbitration |
| **L1 Ephemeral Subagents (`lo-*`)** | `packages/agent-bridge/src/compiler/claude-orchestrator-roster.ts` (`injectClaudeOrchestratorSubagents`) & native AGY subagents | Role-specific System Prompt, tool allowlist (`READ_ONLY_TOOLS`, `VERIFIER_TOOLS`, `WORKER_TOOLS`), and `mbot-runtime` | Dispatched inside orchestrator turns or as Broker child harnesses (`lo-scout` confined by `attachScoutReadonlyBinding`) |
| **L2 Domain & Internal Partners** | `partners/<id>/` & `bundled-partners/<id>/` seeded via `BundledPartnerSeeder` | Isolated `manifest.json`, verbatim `SOUL.md`, `mcp.json`, and `skills/` | Supervised by `DaemonSessionSupervisor` via `AgyHarnessAdapter` or `ClaudeCodeHarnessAdapter`; `internalOnly: true` reserved for `memory-curator` |

## 2. Standard Ephemeral Subagent Roles (`lo-*`)

`claude-orchestrator-roster.ts` (`BUILTIN_ORCHESTRATOR_ROLES`) defines standard intra-session DAG roles for isolated orchestrators:

| Role TypeName | Tool Profile | Default Model | Responsibility & Handback Gate |
| :--- | :--- | :--- | :--- |
| `lo-scout` | `Read`, `Grep`, `Glob` | `flash` (lightweight) / `inherit` | Read-only repo reconnaissance, `git status -sb` check, and `jobs + needs` seam mapping (`0` edits) |
| `lo-investigator` | `Read`, `Grep`, `Glob` | `flash` / `inherit` | Hypothesis-falsifying root-cause debugger and pre-edit DAG contract stress-tester (`0` edits) |
| `lo-implementer` / `lo-worker` | `Read`, `Grep`, `Glob`, `Edit`, `Write`, `Bash` | `flash` / `inherit` | Surgical author scoped strictly to disjoint `OWNED_PATHS` without touching `.git/index` or `PROTECTED_PATHS` |
| `lo-verifier` / `lo-gate` | `Read`, `Grep`, `Glob`, `Bash` | `flash` (lightweight) / `inherit` | Fresh-context adversarial `git diff` + build/typecheck/test gatekeeper (`Verdict: PASS \| BLOCK`, `<= 3` warm repair rounds) |
| `lo-integrator` | `Read`, `Grep`, `Glob`, `Edit`, `Write`, `Bash` | `inherit` | Post-`PASS` cross-seam bundle verifier, documentation synchronizer, and consent-gated SCM finisher |

## 3. Workspace Overrides (`partners/`) & Bundled Partners (`bundled-partners/`)

Workspace bundles under `partners/` override seeded defaults in `packages/daemon-server/bundled-partners/` (`BundledPartnerSeeder` tracks seeded IDs via `seeded-bundled-partners.json` without overwriting user edits):

| Partner ID | Source Location | Role & Capability Boundary |
| :--- | :--- | :--- |
| `default` | `partners/`, `bundled-partners/` | Default general-purpose assistant (`mainAgent: true`, `subagent: true`) with standard workspace tools |
| `lead-orchestrator` | `bundled-partners/` | Multi-lane DAG planner (`mainAgent: true`, `subagent: true`) granted `invoke_subagent`, `run_workflow`, `manage_subagents`, `ask_question`, and `update_steps` without direct file edits |
| `lead-code` | `partners/`, `bundled-partners/` | Thick implementation & verification worker (`mainAgent: true`, `subagent: true`) executing scoped `OWNED_PATHS` code + test slices |
| `track-dispatcher` | `partners/`, `bundled-partners/` | Track/wave coordinator (`mainAgent: true`, `subagent: false`) driving `manage_task`, `update_steps`, and `ask_question` |
| `research-auditor` | `partners/`, `bundled-partners/` | Zero-mutation evidence verifier (`modelTier: "flash"`, `evidence-verification` skill, `citation_index` MCP) |
| `memory-curator` | `bundled-partners/` | Internal archivist (`internalOnly: true`, `mainAgent: false`, `subagent: false`, `nativeTools: []`) woken solely by Scheme-A curation routines with `curation_*` tools |
| **Domain Specialists** | `bundled-partners/` | `aura`, `castor`, `cem`, `gemini-deep-research`, `gemini-quick-intel`, `github-monitor`, `mtcode-demo`, `ops-steward`, `prism`, `rea`, `sr-android`, `sr-desktop`, `sr-protocol`, `tunnelflow`, `x-intel`, `xhs-intel` |

## 4. Cross-Harness Compilation & Tool Mapping

`PartnerManifestSchema` (`packages/agent-bridge/src/contracts.ts`) keeps partner bundles harness-neutral while compilers project native artifacts without leaking host globals (`inheritCustomizations: false`):

1. **Source Loading (`loadPartnerSourceBundle` in `packages/agent-bridge/src/compiler/loader.ts`)**: Reads `manifest.json`, verbatim `SOUL.md`, `mcp.json`, and `skills/`, computing `runtimeEpochSha256` (`resolvePartnerRuntimeSnapshot`) to detect capability drift (`hasRuntimeEpochDrifted`).
2. **Antigravity (`agy`) Compilation (`AgyPartnerCompiler` in `packages/agent-bridge/src/compiler/agy-compiler.ts`)**: Maps `modelTier` / `harnessModels.agy` to AGY frontmatter, translates tools via `mapNativeToolsForHarness`, stages skills under `./skills/<partner-id>/<skill>`, and pins `mbot-runtime` as the sole static Meta-MCP entry (`injectRuntimeMcpGrant`).
3. **Claude Code (`claude-code`) Compilation (`ClaudeCodePartnerCompiler` in `packages/agent-bridge/src/compiler/claude-code-compiler.ts`)**: Emits `.claude-plugin/plugin.json` and `.bridge/compiled-partners/claude-agents/<id>.md`, auto-attaches the `Skill` tool when skills are granted, injects `BUILTIN_ORCHESTRATOR_ROLES` when `Agent` delegation is permitted (`injectClaudeOrchestratorSubagents`), and passes `--setting-sources ""` + `--strict-mcp-config`.

## 5. Verification

Run `npm --prefix packages/agent-bridge run typecheck && node --test --test-timeout=60000 packages/agent-bridge/tests/*.test.ts packages/daemon-server/tests/bundled-partners.test.ts`.
