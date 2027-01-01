---
doc_id: PROJ-REPO-OVERVIEW
status: CURRENT
version: 2.2.0
last_verified: 2026-12-08
language: en-US
---

# Repository Overview & Physical Topology

Physical module layout, source-to-compiled separation, and active-versus-archived boundaries for **MBot** (`<projectRoot>`). Parent router: [../INDEX.md](../INDEX.md).

## 1. Active MBot Directory Map

Concentrate all MBot development inside `packages/`, `partners/`, `.agents/`, and `docs/`. Historical Paseo plugins and prompt-extraction artifacts are quarantined under `archive/` so workspace scans remain fast and collision-free.

| Path | Tier | Primary Responsibility & Key Entrypoints | Status |
| :--- | :--- | :--- | :--- |
| `packages/agent-bridge/` | Production Core | `@multiagent/agent-bridge` (`src/index.ts`, `src/contracts.ts`): Folder-per-Partner compilers, loopback MCP warmup relay, `MbotRuntimeMcpServer` (`mbot_codemode` Meta-MCP), ACP tool/permission normalizer, AGY/Claude adapters, `SessionRunnerBroker`, `DaemonSessionSupervisor`, and `PartnerOrchestrationHub` | `CURRENT` |
| `packages/daemon-server/` | Production Core | `@multiagent/daemon-server` (`src/index.ts`, `src/cli.ts`): persistent `node:sqlite` WAL HTTP/SSE server, `:4310/mcp` + `/mcp/runtime/:token` MCP host, `ManagedHarnessManager` (`Spawn-and-Wake` + `45s` `wait_harness`), `BundledPartnerSeeder`, `CompanionDistillerService`, `EpochStore`, `IdleReleaseWatcher`, `PendingQueueRecovery`, multi-source session import, and routine scheduler | `CURRENT` |
| `packages/web-ui/` | Production Core | `@multiagent/web-ui` (`src/App.tsx`): Pure-Web Vite + React 19 Cindy macro shell × Antigravity micro-trajectory workbench (`Groups Workspace`, `Usage` analytics, `Daemon` control, and `Partners & Capabilities Hub`) | `CURRENT` |
| `packages/desktop/` | Production Core | Native Tauri 2 desktop shell **MBot** (`com.xrsec.mbot`, `src-tauri/src/lib.rs`, `macos_accel.rs`, `quit_policy.rs`): macOS `WKWebView` host with tray controls, 2-switch daemon/broker quit policy, and Core Animation/Metal acceleration | `CURRENT` |
| `partners/` | Partner SSOT | Engine-agnostic Folder-per-Partner source bundles (`<partner-id>/{manifest.json,SOUL.md,mcp.json,skills/}`; reference bundles: `partners/research-auditor/`, `partners/track-dispatcher/`) | `CURRENT` |
| `.agents/` | Compiled Mount | Compiled partner registry mount (`.agents/agents.json` only; legacy loose `lead-orchestrator.md` removed) | `CURRENT` |
| `.bridge/` | Ephemeral Build Cache | Git-ignored compiled partner Markdown and staged allowlisted skills (`.bridge/compiled-partners/`) | `GENERATED` |
| `.mbot/` | Runtime State | Git-ignored default runtime state (`daemon.sqlite`, `broker.json`, `broker.sock`, `settings.json`, `seeded-bundled-partners.json`, materialized `partners/`, `dev-blackboard/`) | `GENERATED` |
| `docs/` | Knowledge Tree | Progressive-disclosure agent documentation (`docs/INDEX.md`, `project/`, `design/mbot/`, `design/patterns/`, `research/`, `references/`) and operator intent ledger (`docs/intent-blackboard.json`) | `CURRENT` |
| `tools/` | Operator Utilities | Standalone offline CLI utilities (`agy-session-analyzer/`, `agy-wrapper/`, `gemini-exporter/`, `gemini-web/`, `mbot-task-reader/`) decoupled from daemon runtime paths | `CURRENT` |
| `extensions/` | External References | Git-ignored reference codebases (`agy-bot/`, `orca/`, `t3code/`) consulted read-only for SQLite/SSE, queue, and provider patterns | `REFERENCE` |
| `archive/` | Frozen Archive | Quarantined legacy Paseo plugin suite (`archive/paseo/`) and Claude prompt research (`archive/claude-code-mod/`) | `ARCHIVED` |

## 2. Source vs. Compiled Runtime Separation

Decouple human/agent-authored partner definitions from harness-specific runtime artifacts:

1. **Authoritative Source Plane (`partners/<partner-id>/`)**:
   - Version-controlled in Git with zero harness-specific frontmatter dialects inside `SOUL.md`.
   - `manifest.json` governs native tool, skill, and MCP server allowlists; `mcp.json` declares partner-scoped transports.
2. **Compiled Staging Plane (`.bridge/compiled-partners/`)**:
   - Generated deterministically by `AgyPartnerCompiler` or `ClaudeCodePartnerCompiler` (`packages/agent-bridge/src/compiler/`) and excluded via `.gitignore`.
   - Mounted into `agy` via workspace-relative `entries` in `.agents/agents.json`, keeping `~/.gemini/` credentials untouched while avoiding loose files inside `.agents/agents/`.
3. **Operator Intent Plane (`docs/intent-blackboard.json`)**:
   - Versioned JSON ledger mapping verbatim operator utterances and ASR normalizations to `llmSpecEn` invariants.

## 3. Quarantine & Hygiene Rules

1. **Archive Quarantine**: Agents MUST NOT grep, import from, or modify `archive/**` or `docs/archive/**` unless explicitly requested by the operator.
2. **Git Worktree Config**: Keep `core.repositoryformatversion = 1` enabled whenever `extensions.worktreeconfig` is set so `agy` workspace file watchers initialize cleanly.
