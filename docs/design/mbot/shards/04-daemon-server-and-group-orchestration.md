---
doc_id: DOCS-DESIGN-MBOT-DAEMON
status: CURRENT
version: 1.1.0
last_verified: 2026-12-07
language: en-US
---

# Shard 04: Persistent Daemon Server & Multi-Partner Group Orchestration

Parent router: [../INDEX.md](../INDEX.md). Governs `@multiagent/daemon-server` ([../../../../packages/daemon-server/src/](../../../../packages/daemon-server/src/)) above `@multiagent/agent-bridge`.

## 1. Runtime Architecture & Facade Contract (`MbotDaemonService`)

`@multiagent/daemon-server` decouples persistent multi-partner orchestration and scheduling from local HTTP/SSE transport so UI reloads or desktop shell exits never abort active turns:
- **Unified Facade (`DaemonServiceFacade`)**: Frozen TypeScript and Zod contract in [../../../../packages/daemon-server/src/contracts.ts](../../../../packages/daemon-server/src/contracts.ts) governing health snapshots, partner registry management, conversations, topic threads, messages, session steer/abort, permission tickets, task handoffs, scheduled routines, and event stream subscriptions.
- **Service Composition (`MbotDaemonService`)**: Exported from `src/orchestrator/index.ts` (and re-exported by `src/index.ts` via `createMbotDaemon` per `package.json`), composing `DaemonSqliteStore`, `ConversationCoordinator`, `PartnerSessionPool`, and `RoutineScheduler`. `MbotDaemonServiceOptions` configures `dbPath`, `partnersRootDir`, `workspaceRoot`, `keepDaemonAlive` (default `true`), `registerAgentsJson` (default `'workspace'`), `customAgentsJsonPath`, `permissionPolicy`, `autoStartScheduler`, and `tickIntervalMs`.
- **Execution Invariant**: All internal state mutations and harness turns execute in the Daemon process; REST handlers and SSE streams act strictly as stateless projections over SQLite + in-memory session handles.

## 2. SQLite WAL Persistence & `threadRootId` Scope Isolation (`DaemonSqliteStore`)

`DaemonSqliteStore` (`src/db/sqlite-store.ts`) uses Node built-in `node:sqlite` (`DatabaseSync`) with `initializeDatabase` (`src/db/schema.ts`) enforcing `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = NORMAL`, `PRAGMA busy_timeout = 5000`, and `PRAGMA foreign_keys = ON`. Multi-step writes execute inside `withTransaction` (`BEGIN IMMEDIATE`), and `appendMessage` deduplicates client retries on `(conversation_id, client_msg_id)` atomically alongside `appendStreamEvent`.

| Table | Purpose & Key Invariants |
| :--- | :--- |
| `partners` | Compiled partner registry metadata, `default_harness`, `model_tier`, `config_json` runtime defaults (`defaultModel`, `defaultEffort`, `ultracode`, `fallbackModels`, `defaultPermissionMode`, `mainAgent`, `subagent`), tool/skill/MCP allowlists, and `runtime_epoch_sha256` |
| `conversations` | `dm` or `group` metadata (`title`, `reply_mode`: `all` \| `mentioned`, `cwd`, `keep_alive`, `archived_at` soft-archive timestamp, `trashed_at` two-stage trash timestamp) |
| `conversation_members` | Ordered partner roster per conversation (`harness`, `role`: `lead` \| `specialist`, `position`, `last_seen_seq`) |
| `threads` | Topic branches anchored to `thread_root_id` (`idx_threads_conv_created`) |
| `partner_thread_sessions` | Persistent session bindings keyed by `buildScopeKey(conversationId, threadId, partnerId)` -> `daemon_session_id` + `external_session_id` |
| `messages` | Ordered transcript (`row_id`, `stream_seq`, `mentions_json`, `meta_json` trajectory, `turn_id`) with unique `(conversation_id, client_msg_id)` idempotency index |
| `permission_tickets` | Durable reverse-permission tickets (`pending` \| `selected` \| `cancelled`) indexed by `(status, conversation_id, created_at)` |
| `task_handoffs` | Cross-partner delegation ledger (`queued` \| `running` \| `steered` \| `completed` \| `failed` \| `cancelled`) |
| `routines` | Persistent `interval` or `cron` schedules (`persistent_session`, `silent_when_idle`, `next_run_at`, `last_status`) |
| `routine_script_configs` | Sidecar table (`src/db/routine-script-store.ts`, `RoutineScriptStore`) cascading `ON DELETE CASCADE` from `routines` to store `execution_mode`, `script_command`, `script_timeout_ms`, `escalate_on_non_zero`, `escalate_pattern`, `last_exit_code`, and `last_output_tail` |
| `stream_events` | Monotonic `seq` AUTOINCREMENT event log (`idx_stream_events_conv_seq`) backing `afterSeq` SSE replay |
| `session_imports` | External session import ledger (`(source, external_id)` -> `conversation_id`, `use_default_agent`, `detected_agent`, `model`, `app_data_dir`, `pending_import_handoff`) |
| `conversation_runtime_configs` | Per-conversation nullable runtime overrides (`agentMode`, `harness`, `modelOverride`, `effortLevel`, `ultracode`, `permissionMode`) |

### Hard Context Isolation (`buildScopeKey` & `threadRootId`)
- `buildScopeKey(conversationId, threadId, partnerId)` resolves main timeline scopes to `<conversationId>::main::<partnerId>` and topic thread scopes to `<conversationId>::thread:<threadId>::<partnerId>`.
- Distinct `threadId` branches never share `DaemonSessionSupervisor` handles or `external_session_id` context windows with the main conversation or sibling threads.
- On the first message or handoff in a `threadId` lacking a persisted `partner_thread_sessions` row, `ConversationCoordinator` prepends `[Thread "<title>" rooted at message <threadRootId>: "<snippet>"]` (truncated at `THREAD_SNIPPET_MAX_CHARS = 160`) to ground the fresh partner session.

## 3. Session Pool, Group Routing & Dynamic Harness Switching

### 3.1 `PartnerSessionPool` Lifecycle & `agy` <-> `claude-code` Switching
`PartnerSessionPool` (`src/orchestrator/session-pool.ts`) manages on-demand partner compilation (`createPartnerCompiler(harness)`) and scoped `HarnessSessionHandle` lifecycles via `DaemonSessionSupervisor`:
- **Workspace & Per-`cwd` `agents.json` Mounting**: `PartnerSessionPool` defaults `registerAgentsJson` to `'workspace'` (also supporting `'custom'` with `customAgentsJsonPath`, or `'none'`). `compilePartner` and `ensureScopeSession` resolve registration against the active `conversation.cwd` (falling back to `workspaceRoot`), writing `<conversation.cwd>/.agents/agents.json` (or `customAgentsJsonPath`) so AGY discovers compiled partner Markdown even when a conversation runs outside `workspaceRoot`.
- **Dynamic Harness Switching**: `setPartnerDefaultHarness` recompiles the partner bundle for `agy` or `claude-code` and atomically updates `partners.default_harness` and `runtime_epoch_sha256`. `ConversationCoordinator.resolveEffectiveHarness` honors explicit conversation-member harness overrides while tracking partner default changes for non-overridden members.
- **Cross-Harness Session Hygiene**: `ensureScopeSession` closes any active pooled handle whose `harness` mismatches the requested harness and guards session resumption with `persisted?.harness === input.harness`, preventing AGY session IDs from leaking into Claude Code `--resume` (or vice versa).
- **FIFO Queue Auto-Drain & Steering**: Dispatches route through `PartnerOrchestrationHub` via `createDeliveryTarget`. On `turn_completed` or `turn_error`, `scheduleNextQueuedDrain` pops the next FIFO item via `drainNextForRecipient` and schedules `startBackgroundTurn` in a `queueMicrotask` (`draining` flag guards concurrent dispatch races). Live steering calls `steerSession` (`injected` or `fallback_queued`).
- **Reverse Permission Settlement**: `onPermissionRequested` persists pending `PermissionTicketRecord` rows and emits `permission_ticket`; `respondPermission` delegates to `DaemonSessionSupervisor.respondPermission`, reconciles ticket status (`selected` | `cancelled`), and emits updated `permission_ticket` frames.

### 3.2 Selective Group Routing, `NO_REPLY` Suppression & Handoffs
`ConversationCoordinator` (`src/orchestrator/conversation-coordinator.ts`) implements deterministic group dispatch:
- **Selective `@partner-id` Routing**: `extractPartnerMentions` parses `@partner-id` tokens and merges explicit `mentions`. `dm` conversations target the single member; `group` conversations dispatch to valid mentioned members, or all members only when `replyMode === 'all'` and zero valid mentions exist. Unselected members emit `partner_skipped` (`reason: 'not_mentioned'`).
- **`NO_REPLY` Suppression**: Partner completions whose trimmed output is empty or exact `NO_REPLY` emit `partner_skipped` (`reason: 'no_reply_suppressed'`) without writing a `messages` row.
- **Task Handoff Lifecycle**: `createTaskHandoff` persists a `TaskHandoffRecord`, dispatches `[Task Handoff <handoffId> from @<fromPartnerId>]: <objective>` with `callerKind: 'root_worker'`, maps `WakeKind` (`resumed` -> `running`, `steered` -> `steered`, `queued` -> `queued`), and settles terminal `completed` / `failed` states with `handoff_updated` events.

## 4. Cron & Interval Routine Scheduler (`RoutineScheduler`) & Deterministic Script Routines

- **Frozen Routine Contracts (`src/contracts-routine.ts`)**: Defines `RoutineExecutionMode` (`'llm' | 'script'`), `RoutineScriptConfig` (`command`, `timeoutMs`, `escalateOnNonZero`, `escalatePattern`), `CreateRoutineInputSchema`, `UpdateRoutineInputSchema`, and `RoutineRecord` runtime telemetry (`lastExitCode`, `lastOutputTail`).
- **Zero-Dependency Cron Matcher (`src/scheduler/cron-matcher.ts`)**: `parseCronExpression`, `matchesCron`, and `computeNextCronDate` parse 5-field expressions (`minute`, `hour`, `day-of-month`, `month`, `day-of-week` with `7 -> 0` wrap), default to UTC (`CronMatchOptions.utc ?? true`), apply POSIX DOM/DOW union semantics when both are restricted, and bound next-run search at `MAX_SEARCH_MINUTES` (4 years).
- **Non-Blocking Scheduler (`src/scheduler/routine-scheduler.ts`)**: `RoutineScheduler` polls via `setInterval(...).unref()` (`start`, minimum `10` ms tick), prevents overlapping runs with `#inFlight`, hydrates script metadata via `RoutineScriptStore` (`src/db/routine-script-store.ts`), honors `silentWhenIdle` (`lastStatus: 'suppressed_idle'` on `suppressedNoReply`), isolates routine errors (`lastStatus: "error: ..."` while advancing `nextRunAt`), and emits `routine_triggered`.
- **Deterministic No-LLM Script Mode (`src/scheduler/routine-script-runner.ts`)**: When `executionMode === 'script'`, `RoutineScheduler` runs `runRoutineScript` (`/bin/sh -lc` via `execFile`, `DEFAULT_SCRIPT_TIMEOUT_MS = 30_000`, `MAX_SCRIPT_TIMEOUT_MS = 300_000`, `MAX_SCRIPT_OUTPUT_TAIL_CHARS = 2_000`), records `lastExitCode` / `lastOutputTail` via `RoutineScriptStore.recordRunResult`, and evaluates `evaluateScriptEscalation`:
  - **Silent Zero-LLM Pass**: If exit code is `0` (not timed out) and no `escalatePattern` regex matches, records `lastStatus: 'script_ok'` without waking any LLM session.
  - **Alert-Gated LLM Escalation**: Only on `timeout`, `non_zero_exit` (when `escalateOnNonZero !== false`), or `pattern_match` does `buildScriptAlertPrompt` wrap `<routine_script_alert>` XML and wake the partner via `PartnerSessionPool.dispatchAndWait` (`callerId: 'routine-scheduler'`, `lastStatus: 'script_escalated'`).
- **Idle-Reaper Exclusion (`src/orchestrator/idle-release-watcher.ts`)**: `IdleReleaseWatcher` (`isFrequentRoutine`) explicitly skips `executionMode === 'script'` routines so high-frequency script pollers never pin LLM harness processes in memory.
- **Lifecycle Controls & API/UI Wiring**: `createRoutine`, `updateRoutine`, `deleteRoutine`, and `triggerRoutineNow` validate `intervalMs` / `cronExpr` via `validateScheduleConfig` and mode invariants via `validateRoutineModeUpdate`, exposed through `/api/routines*` and Web UI `RoutineFormDialog` / `RoutineCard` / `RoutineTable` (`packages/web-ui/src/features/routines/`).

## 5. Loopback HTTP Facade & Keep-Daemon-Alive SSE Stream

`createDaemonHttpServer` (`src/http/daemon-http-server.ts`) and `createSseHub` (`src/http/sse-hub.ts`) expose `DaemonServiceFacade` over local HTTP:
- **Loopback & Input Guards**: Binds strictly to `127.0.0.1`, `localhost`, or `::1`; rejects non-loopback `Host` headers (`isLoopbackHostHeader` -> `403 FORBIDDEN_HOST`); restricts CORS to loopback HTTP origins and `tauri://localhost`; enforces `MAX_JSON_BODY_BYTES` (`1 MiB`) and Zod schema validation.
- **Error Mapping & Clean CLI Shutdown (`src/cli.ts`)**: `toHttpError` translates domain errors into structured `{ ok: false, error: { code, message } }` JSON responses (`400 VALIDATION_ERROR` / `BAD_REQUEST`, `404 NOT_FOUND`, `409 CONFLICT`, `413 PAYLOAD_TOO_LARGE`, `500 INTERNAL_ERROR`); `stop()` closes all active SSE clients (`sseHub.closeAllClients()`), terminates idle sockets, and optionally closes `facade`. In `src/cli.ts`, `SIGINT` / `SIGTERM` triggers `daemon.stop({ killSessions: config.killSessions })` guarded by a `5_000ms` unref'd `forceTimer`, explicitly calling `process.exit(0)` (or `1` on error/timeout) to prevent `node --watch` reload zombie deadlocks while keeping detached Broker sessions alive by default.

| Endpoint Group | Routes |
| :--- | :--- |
| Health & Partners | `GET /api/health`, `GET /api/partners`, `GET /api/partners/:id/detail`, `POST /api/partners`, `PUT /api/partners/:id`, `DELETE /api/partners/:id`, `POST /api/partners/reload`, `PATCH /api/partners/:partnerId/harness` |
| Settings, Engines & Models | `GET/PUT /api/settings`, `GET/PUT /api/engines/status`, `POST /api/engines/antigravity/{import-token,reset-auth}`, `GET /api/engines/claude/local-providers`, `POST /api/engines/claude/import-config`, `GET /api/models/catalog` (see [Shard 07](07-settings-engines-and-model-routing.md)) |
| Conversations & Threads | `GET/POST /api/conversations`, `GET/PATCH/DELETE /api/conversations/:id` (`?permanent=true` for Stage-2 purge), `DELETE /api/conversations/trash`, `PATCH /api/conversations/:id/{runtime,runtime-config}`, `GET/POST /api/conversations/:id/threads`, `GET/POST /api/conversations/:id/messages` |
| Sessions, Permissions & Handoffs | `POST /api/sessions/:daemonSessionId/steer`, `POST /api/sessions/:daemonSessionId/abort`, `GET /api/permissions/pending`, `POST /api/permissions/:requestId/respond`, `POST /api/handoffs`, `GET /api/conversations/:id/handoffs` |
| Routines & Event Stream | `GET/POST /api/routines`, `PATCH/DELETE /api/routines/:id`, `POST /api/routines/:id/run`, `GET /api/events` |
| Session Imports | `GET /api/imports/scan`, `POST /api/imports/execute` |
| External MCP Gateway | `POST/DELETE /mcp` (`buildMbotMcpRoutes` in `src/http/mbot-mcp-routes.ts`, static 7-tool contract; see [Shard 09](09-companion-distiller-rolling-epochs-and-peer-awareness.md)) |

### Keep-Daemon-Alive SSE Stream (`DaemonStreamEnvelope`)
`GET /api/events` calls `resolveAfterSeq` (`?afterSeq` query parameter overriding `Last-Event-ID` header). Each connection immediately receives `event: pending_permissions` (`facade.listPendingPermissions`), replays persisted `stream_events` (`seq > afterSeq`) in `REPLAY_BATCH_SIZE = 500` chunks via `ConversationCoordinator.subscribeStream`, and streams live `DaemonStreamEnvelope` payloads (`id: <seq>`, `event: <payload.type>`) with `15_000` ms `: ping` keepalives.

| `DaemonStreamPayload.type` | Producer & UI Semantics |
| :--- | :--- |
| `turn_event` | Wraps `NormalizedTurnEvent` (`text_delta`, `thinking_delta`, `tool_call`, `tool_call_update`, `turn_completed`, `turn_error`) with `daemonSessionId` |
| `message_created` | Emitted atomically with `messages` persistence for user prompts and non-suppressed partner replies |
| `partner_skipped` | Signals `not_mentioned` group filtering or `no_reply_suppressed` turn completion |
| `permission_ticket` | Announces `pending` ticket creation and `selected` / `cancelled` settlement |
| `handoff_updated` | Tracks `TaskHandoffRecord` transitions from dispatch through terminal settlement |
| `routine_triggered` | Reports scheduled or manual routine runs with `suppressedIdle` flag |

### Health, Reconnect & Persistence Coverage
- `DaemonHealthSnapshot` (`GET /api/health`) reports `ok`, `keepDaemonAlive`, `activeSessions`, `latestSeq`, and `partnerCount`.
- Client disconnects close only the SSE stream subscriber (`closeClient`), leaving `PartnerSessionPool` handles, active turns, and `RoutineScheduler` timers unaffected.
- Reconnecting clients passing `?afterSeq=<lastSeq>` or `Last-Event-ID` recover every missed `message_created`, `turn_event`, `permission_ticket`, `handoff_updated`, and `routine_triggered` frame deterministically in monotonic `seq` order.
- `DaemonSqliteStore` exposes `upsertPartner`, `getPartner`, `listPartners`, `updatePartnerDefaultHarness`, `deleteMissingPartners`, `createConversation`, `listConversations`, `getConversation`, `updateConversation` (`{ title, archived, trashed }`), `listTrashedConversationIds`, `deleteConversationCascade` (backing Stage-1 soft-trash vs Stage-2 `?permanent=true` cascade and `emptyConversationTrash` via `PartnerSessionPool.closeConversationSessions` while resetting `session_imports`), `createThread`, `listThreads`, `getThread`, `upsertPartnerScopeSession`, `getPartnerScopeSession`, `appendMessage`, `listMessages`, `upsertPermissionTicket`, `resolvePermissionTicket`, `listPendingPermissionTickets`, `createTaskHandoff`, `updateTaskHandoff`, `listTaskHandoffs`, `createRoutine`, `updateRoutine`, `deleteRoutine`, `listRoutines`, `appendStreamEvent`, `listStreamEventsAfter`, and `getLatestStreamSeq`.
- All HTTP mutation payloads validate against `CreateConversationInputSchema`, `UpdateConversationInputSchema`, `UpdateConversationRuntimeConfigInputSchema`, `CreateThreadInputSchema`, `PostConversationMessageInputSchema`, `CreateTaskHandoffInputSchema`, `CreateRoutineInputSchema`, `UpdateRoutineInputSchema`, `UpdateWorkbenchSettingsInputSchema`, and `UpsertPartnerInputSchema`. Static SPA dist hosting on `:4310` is handled by `createStaticUiHandler` (`src/http/static-ui-handler.ts`).

## 6. Verification

Run `npm --prefix packages/daemon-server run verify` (`tsc --noEmit` with `erasableSyntaxOnly: true` followed by `node --test tests/*.test.ts`).
