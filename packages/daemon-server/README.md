# @multiagent/daemon-server

Persistent HTTP/SSE/WebSocket daemon, SQLite WAL state engine, multi-partner orchestrator, and platform control plane built on `@multiagent/agent-bridge` (`Node >=22.18.0`, `erasableSyntaxOnly: true`). Listens on `127.0.0.1:4310` and shares the root `.mbot/` state directory with `SessionRunnerBroker`.

## Module Map

| Path | Key Exports & Responsibility |
| :--- | :--- |
| [src/contracts.ts](src/contracts.ts) | Core domain records, Zod schemas, `DaemonStreamEnvelope`, `DaemonServiceFacade`, plus specialized `contracts-*.ts` (`settings`, `engines`, `agy-accounts`, `btw`, `callbacks`, `dispatch`, `managed-harness`, `routine`, `terminal`, `workflow`) |
| [src/db/](src/db/) | `DaemonSqliteStore`, `DaemonImportStore`, `PendingQueueStore`, `ManagedHarnessStore`, `RoutineScriptStore`, `FtsSearchStore`, and `node:sqlite` WAL DDL (`schema.ts`, `blackboard-schema.ts`) |
| [src/blackboard/](src/blackboard/) | 4-layer Group Blackboard (`GroupBlackboardStore`, `perception-distiller.ts`, `compact-learn.ts`, `workspace-scope-helper.ts`), OCC-guarded `GroupAffairsStore`, `EpochStore` + `buildEpochHandoffPacket`, `CompanionDistillerService`, `/btw` `SideQuestionService`, `PartnerMemoryStore` + `MEMORY.md` projection, and `createMemoryCurationTools` |
| [src/engines/](src/engines/) | `EngineService`, `SmartRouteStore` + `smart-route-resolver.ts` (`ordered`/`auto` + `speed`/`balanced`/`quality`), `AgyAccountPool` + `AgyUsageRefresher` (`15–50m` staggered `5h`/weekly refresh), `buildModelsCatalog`, and `claude-provider-service.ts` |
| [src/orchestrator/](src/orchestrator/) | `MbotDaemonService`, `ConversationCoordinator`, `PartnerSessionPool`, `ManagedHarnessManager` (`15s` spawn dedupe, Spawn-and-Wake), `DispatchJobStore` (`matchPartnerTurn` T192 job/scope/turn settlement), `resolveEpochRolloverPolicy`, `resolveScopedRuntimeConfig`, `git-worktree-manager.ts`, `git-ref-checkpoint.ts`, and `IdleReleaseWatcher` |
| [src/capabilities/](src/capabilities/) | `CapabilityRegistryService` managing `.mbot/{skills,mcp.json}` and importing local Claude/Alma/Maka/`cc-switch` capabilities |
| [src/federation/](src/federation/) | `federation/v1` Ed25519 `NodeIdentityStore`, host WS gateway, outbound auto-reconnecting `FederationPeerManager`, `@partner@node` routing, and cross-node permission downgrade guards |
| [src/projects/](src/projects/) | `ProjectService`, `ProjectStore` (`workspace_projects`), safe Git repo cloning, 4-stage SSRF-safe auto-icon discovery, worktree folding/restore, and `.worktreeinclude` / `.worktree-keep` |
| [src/scheduler/](src/scheduler/) | `RoutineScheduler`, `RoutineScriptRunner` (`llm` vs zero-LLM `script` alert escalation), and `MemoryCurationSeeder` (Scheme-A zero-token-idle watermark gate waking `memory-curator`) |
| [src/terminal/](src/terminal/) · [src/usage/](src/usage/) | Daemon-hosted `node-pty` `PtyManager` + WS gateway (`Terminal v2`), and `usage-aggregator.ts` cross-transcript token/cost attribution |
| [src/callbacks/](src/callbacks/) · [src/imports/](src/imports/) | Coalesced outbound notifications & one-way Feishu custom Webhook cards (`feishu-webhook.ts`), plus lock-free 2-source 5-variant session import (`antigravity` + `claude`) |
| [src/http/](src/http/) | 45 route/middleware modules: `DaemonHttpServer`, loopback/remote auth guards, SSE `afterSeq` hub (`sse-delta-coalescer.ts`), static 7-tool `:4310/mcp` JSON-RPC gateway, FTS5 `/api/search`, Open-With `/api/files/open*`, and `:4310` SPA static hosting |
| [src/index.ts](src/index.ts) · [src/cli.ts](src/cli.ts) | `createMbotDaemon` barrel export and standalone CLI entrypoint (`--workspace`, `--state-dir`, `--host`, `--port`) |

## Core Runtime Invariants

- **Topic Scope & Dispatch Settlement (A-145/A-147 & T192)**: `EpochStore`, `ScopedCursorStore`, and `PendingQueueStore` isolate state by `(conversationId, threadRootId, partnerId)`. Topics inherit main entries plus topic entries; automatic topic summaries stay out of shared group digests. `resolveScopedRuntimeConfig` overlays sparse topic overrides onto group runtime settings without mutating members. `DispatchJobStore` pins `partnerTurnId` to `(job, scope, turn)` across live and replay paths, and `resolveInheritedFallbackCandidate` checks workbench auxiliary and startup Smart Routes before passive fallback lists.
- **1:1 Companion & Three-Gate Anti-Recursion**: `CompanionDistillerService` runs a persistent zero-tool `80K`-watermark session per conversation (`2_800ms` fail-open Beat 1 `<companion_brief>` + async Beat 2 `E-<seq>` distillation), enforced by top-level boundary, `SessionRole` (`primary` only), and `distill_mode` (`auto` | `off`) gates.
- **Adaptive Epoch Rollover**: `resolveEpochRolloverPolicy` prefers `TurnUsageMetrics.contextWindow` (capped at 78% hard limit with 75% async prewarm; default 200K for unknown models; AGY 300K/400K Gemini 4 and 260K/350K Claude; Claude profile presets `compact` 150K/200K, `balanced` 300K/400K, `extended` 380K/500K) and rotates cleanly via `buildEpochHandoffPacket`.
- **Three-Tier Memory & Scheme-A Curation**: `PartnerMemoryStore` and `partner-memory-projection.ts` mirror DM private, group private, and shared `G/W/S/U` tiers across SQLite WAL and atomic `MEMORY.md` files; `MemoryCurationSeeder` runs a zero-token watermark gate script that wakes `memory-curator` only when uncurated evidence exists.
- **Default-Closed External Surfaces**: Unlabeled HTTP callers default to `origin: 'api'` / `distill_mode: 'off'`, Open-With routes enforce direct loopback checks, and `:4310/mcp` exposes a static 7-tool compact-projected MCP interface without mutating schemas.

## Running & Verification

From the repository root (all startup modes share root `.mbot/` state):

```bash
# Start standalone daemon (serves packages/web-ui/dist on http://127.0.0.1:4310)
npm run start:daemon

# Typecheck and run all daemon-server tests
npm --prefix packages/daemon-server run typecheck
npm --prefix packages/daemon-server run test
npm --prefix packages/daemon-server run verify
```

### Operational Notes

- **SQLite WAL & State Layout**: Persists `daemon.sqlite` (with FTS5 indexes, blackboard tables, `session_epochs`, and `workspace_projects`), `smart-routes.json`, and `settings.json` inside `.mbot/`.
- **Graceful Exit**: `src/cli.ts` drains active HTTP/SSE/PTY handles cleanly with a `5s` force-exit guard to prevent `node --watch` reload deadlocks.
- **Standalone Audit CLI**: Use `node tools/mbot-task-reader/cli.mjs` for read-only, body-only SQLite task inspection without loading multi-MB trajectories.
- **Runtime Boundaries**: Only Antigravity (`agy`) and Claude Code (`claude-code`) adapters are wired; Feishu integration is one-way custom Webhook cards only.
