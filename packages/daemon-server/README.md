# @multiagent/daemon-server

Phase 2 standalone persistent HTTP/SSE daemon, SQLite WAL store, multi-partner coordinator, and routine scheduler built on `@multiagent/agent-bridge` (`Node >=22.18.0`, `erasableSyntaxOnly: true`).

## Module Map

| Path | Key Exports & Responsibility |
| :--- | :--- |
| [src/contracts.ts](src/contracts.ts) | Domain records, Zod mutation schemas (`contracts.ts`, `contracts-settings.ts`, `contracts-engines.ts`), `DaemonStreamEnvelope`, and `DaemonServiceFacade` |
| [src/db/](src/db/) | `DaemonSqliteStore`, `DaemonImportStore`, `buildScopeKey`, `initializeDatabase`, and `node:sqlite` WAL DDL (`schema.ts`) |
| [src/engines/](src/engines/) | `EngineService`, `EngineConfigStore`, `resolveEngineBinary`, `probeAgyUsage`, `parseAntigravityImportToken`, `parseClaudeEnvOrJsonSnippet`, `scanLocalClaudeProviders`, `buildModelsCatalog` |
| [src/settings/](src/settings/) | `WorkbenchSettingsStore` (`.mbot/settings.json` atomic persistence) |
| [src/imports/](src/imports/) | Lock-free 2-source 5-variant `scanImportCandidates`, `discoverAntigravityVariantDirs`, `parseImportSession`, `withReadOnlySqliteSnapshot`, `resolvePartnerFromAgent`, `buildDeterministicHandoffPrompt` |
| [src/orchestrator/](src/orchestrator/) | `MbotDaemonService`, `PartnerCrudService`, `ConversationCoordinator`, `PartnerSessionPool`, `ImportHandoffCoordinator`, `reconcileBrokerSessions`, `TurnTrajectoryAccumulator`, `extractPartnerMentions` |
| [src/scheduler/](src/scheduler/) | `RoutineScheduler`, `parseCronExpression`, `matchesCron`, and `computeNextCronDate` |
| [src/http/](src/http/) | `createDaemonHttpServer`, `isLoopbackHostHeader`, `createSseHub`, `buildSettingsAndPartnerCrudRoutes`, `buildEnginesModelsAndRuntimeRoutes`, `createStaticUiHandler` (`:4310` SPA hosting) |
| `src/index.ts` / `src/cli.ts` | Package barrel (`createMbotDaemon` per `package.json`) and standalone daemon CLI entrypoint |

## Persistence & Keep-Daemon-Alive SSE Contract

- **`agents.json` Registration (`PartnerSessionPool`)**: Defaults `registerAgentsJson` to `'workspace'` and compiles/mounts `.agents/agents.json` per active `conversation.cwd` (or `customAgentsJsonPath` when `registerAgentsJson: 'custom'`), keeping AGY subagent discovery aligned when conversation working directories differ from `workspaceRoot`.
- **Broker Decoupling & Reattach**: Defaults `brokerMode: 'auto'` using `stateDir` (`.mbot/broker.json`), reconciling active child sessions via `reconcileBrokerSessions` and `ImportHandoffCoordinator` (`SessionLaunchSpec`) across daemon hot restarts without dropping stream events.
- **SQLite WAL Schema (`DAEMON_SCHEMA_SQL`)**: Persists `partners` (+ `config_json`), `conversations` (+ `archived_at`), `conversation_members`, `conversation_runtime_configs`, `threads`, `partner_thread_sessions` (keyed by `buildScopeKey`), `messages` (idempotent `(conversation_id, client_msg_id)` + `meta.trajectory`), `permission_tickets`, `task_handoffs`, `routines`, `stream_events` (`seq` AUTOINCREMENT), and `session_imports` with `PRAGMA journal_mode = WAL` and `foreign_keys = ON`.
- **2-Source 5-Variant Import & Archive/Delete Lifecycle**: Consolidates `ImportSourceId` to `'antigravity' | 'claude'` (accepting legacy aliases) while scanning all 5 `~/.gemini/*` variants deduplicated by latest existing transcript `mtimeMs` (`variantLabel`, `appDataDir`). Supports non-destructive `archived_at` soft-archive (`PATCH /api/conversations/:id`), cascading `DELETE /api/conversations/:id` (`closeConversationSessions` + `deleteConversationCascade` resetting `session_imports`), and universal nullable runtime overrides (`PATCH /api/conversations/:id/{runtime,runtime-config}`).
- **SSE Reconnect (`GET /api/events`)**: `resolveAfterSeq` reads `?afterSeq=<n>` first, falling back to `Last-Event-ID`. The hub immediately emits `event: pending_permissions`, replays missed `stream_events` (`seq > afterSeq`), and streams live `DaemonStreamEnvelope` frames (`id: <seq>`, `event: <payload.type>`).

## REST Endpoints Summary

- **Health, Settings & Partners**: `GET /api/health`, `GET/PUT /api/settings`, `GET /api/partners`, `GET /api/partners/:id/detail`, `POST /api/partners`, `PUT /api/partners/:id`, `DELETE /api/partners/:id`, `POST /api/partners/reload`, `PATCH /api/partners/:partnerId/harness`
- **Engines & Models Catalog**: `GET/PUT /api/engines/status`, `POST /api/engines/antigravity/{import-token,reset-auth}`, `GET /api/engines/claude/local-providers`, `POST /api/engines/claude/import-config`, `GET /api/models/catalog`
- **Conversations & Threads**: `GET/POST /api/conversations`, `GET/PATCH/DELETE /api/conversations/:id`, `PATCH /api/conversations/:id/{runtime,runtime-config}`, `GET/POST /api/conversations/:id/threads`, `GET/POST /api/conversations/:id/messages`
- **Imports**: `GET /api/imports/scan`, `POST /api/imports/execute`
- **Sessions, Permissions & Handoffs**: `POST /api/sessions/:daemonSessionId/{steer,abort}`, `GET /api/permissions/pending`, `POST /api/permissions/:requestId/respond`, `POST /api/handoffs`, `GET /api/conversations/:id/handoffs`
- **Routines & Stream**: `GET/POST /api/routines`, `PATCH/DELETE /api/routines/:id`, `POST /api/routines/:id/run`, `GET /api/events`

## Verification

```bash
npm --prefix packages/daemon-server run verify
```
