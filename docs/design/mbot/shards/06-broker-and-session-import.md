---
doc_id: DOCS-DESIGN-MBOT-BROKER-IMPORTS
status: CURRENT
version: 1.0.0
last_verified: 2026-12-03
language: en-US
---

# Shard 06: Detached `SessionRunnerBroker` & Lock-Free Multi-Source Session Import

Parent router: [../INDEX.md](../INDEX.md). Governs [../../../../packages/agent-bridge/src/broker/](../../../../packages/agent-bridge/src/broker/), [../../../../packages/daemon-server/src/imports/](../../../../packages/daemon-server/src/imports/), [../../../../packages/daemon-server/src/db/import-store.ts](../../../../packages/daemon-server/src/db/import-store.ts), [../../../../packages/daemon-server/src/orchestrator/broker-reconciler.ts](../../../../packages/daemon-server/src/orchestrator/broker-reconciler.ts), and [../../../../packages/daemon-server/src/orchestrator/import-handoff-coordinator.ts](../../../../packages/daemon-server/src/orchestrator/import-handoff-coordinator.ts).

## 1. Detached `SessionRunnerBroker` (Hot-Restart Survival)

Decouple harness child processes from `daemon-server` lifecycles so restarting `daemon-server` during active turns never kills child CLIs or drops streaming events:

1. **Discovery & Transport (`resolveBrokerPaths`, `SessionRunnerBrokerServer`)**:
   - Binds a loopback TCP listener (`127.0.0.1:0`) plus an optional Unix domain socket when `Buffer.byteLength(candidateSock, 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES` (`92` bytes for macOS `sun_path` safety).
   - Writes `<stateDir>/broker.json` (`BrokerDiscoveryRecord`: `pid`, `socketPath?`, `host`, `port`, `token`, `startedAt`, `version`) atomically with `0o600` permissions using `BROKER_PROTOCOL_VERSION` (`'1'`).
   - Enforces token authentication (`auth`) over NDJSON control frames (`BrokerRequestFrame`, `BrokerResponseFrame`, `BrokerEventFrame`, `BrokerStateFrame`), including live `session.configure` RPC (`SessionRuntimeConfigPatch`), and manages per-session slots via `ManagedBrokerSession` (`DEFAULT_REPLAY_BUFFER_CAPACITY = 2_000`).
2. **Client Lifecycle (`SessionRunnerBrokerClient`, `ensureSessionRunnerBroker`)**:
   - `ensureSessionRunnerBroker` probes `<stateDir>/broker.json`, validates `broker.ping`, and spawns a detached background process (`packages/agent-bridge/src/broker/cli.ts`) only when absent or unreachable.
   - `MbotDaemonService` defaults `brokerMode: 'auto'`; `cli.ts` disconnects with `daemon.stop({ killSessions: false })` on `SIGINT`/`SIGTERM` so brokered child turns keep running.
3. **Daemon Hot-Restart Reconciliation (`reconcileBrokerSessions`)**:
   - `createMbotDaemon.start()` invokes `service.reconcileBrokerSessions()` before opening the HTTP server.
   - `reconcileBrokerSessions` enumerates `brokerClient.listSessions()`, maps `daemonSessionId` back to `partner_thread_sessions` via `getPartnerScopeSessionByDaemonId`, queries `DaemonImportStore.getLastPersistedSessionEventSeq`, calls `brokerClient.attachSession(id, { afterSeq })`, reconstructs `ActiveTurnTracker` via `reconstructActiveTurnFromEvents`, replays missed `turn_event` frames into `stream_events`, and syncs pending permissions via `reconcilePendingPermissions`.

## 2. Lock-Free 2-Source 5-Variant Session Scanning & Import

Scan external **Antigravity** (all 5 `~/.gemini/*` variants) and **Claude Code** sessions read-only without acquiring or mutating external lock files:

1. **Read-Only SQLite Snapshot (`withReadOnlySqliteSnapshot`, `hasExternalPresenceLock`)**:
   - External presence locks (`~/.gemini/<appDataDir>/presence/<externalId>.lock`) are probed read-only via `hasExternalPresenceLock` (never opened, deleted, or mutated, and unrelated `updater/update.lock` files are never touched).
   - `withReadOnlySqliteSnapshot` (`src/imports/sqlite-snapshot.ts`) copies `conversation_summaries.db` (`querySummaryRows`) and `conversations/<externalId>.db` (`readConvDbFallbackHints`) plus optional `-wal` and `-shm` sidecars via `COPYFILE_FICLONE` into a temporary directory opened with `DatabaseSync(..., { readOnly: true })` and cleans up via `fs.rmSync`, bypassing SQLite writer locks cleanly.
2. **2-Source 5-Variant Discovery & Deduplication (`discoverAntigravityVariantDirs`, `scanAllAntigravityCandidates`)**:
   - Top-level `ImportSourceId` (`src/imports/types.ts`) is consolidated to `'antigravity' | 'claude'`, while `normalizeImportSourceId` and `ExecuteImportInputSchema` (`IMPORT_SOURCE_INPUT_IDS`) accept legacy aliases (`antigravity-cli`, `claude-code`).
   - `discoverAntigravityVariantDirs` (`src/imports/antigravity-source.ts`) scans all 5 `~/.gemini/` variants (`antigravity`, `antigravity-cli`, `antigravity-ide`, `antigravity-preview` / `antigravity-insiders`, `gemini` / `gemini-app` plus dynamic `~/.gemini/*` directories containing `conversation_summaries.db` or `brain/*` transcripts).
   - `scanAllAntigravityCandidates` deduplicates overlapping `externalId` entries across variants by selecting the candidate with the latest existing transcript `mtimeMs` and attaches unified `'Antigravity'` `variantLabel` (`resolveAntigravityVariantLabel`) plus `appDataDir`.
   - `scanImportCandidates` (`src/imports/index.ts`) aggregates `scanAllAntigravityCandidates` and `scanClaudeCandidates` sorted descending by `updatedAt`; `parseAntigravitySession` and `parseClaudeSession` preserve full message turns, `thinking` blocks, `durationMs`, and normalized tool calls inside `MessageTrajectoryMeta` (`message.meta.trajectory`).
3. **Partner Materialization & Global Agent Resolution (`resolvePartnerFromAgent`)**:
   - Sessions with `detectedAgent === null` bind via `buildDefaultAgentSeed` to native `default-agy` (displayed as `'Antigravity'`, `useDefaultAgent: true`, omitting `--agent`) or `default-claude` (`'Claude Code'`), preserving `modelOverride`.
   - Sessions with `detectedAgent` resolve `<slug>.md` from `~/.gemini/config/agents` via `parseAgentMarkdownFrontmatter` and `buildCustomAgentSeed`, materializing `<stateDir>/partners/<slug>/{manifest.json,SOUL.md}` on import.

## 3. SQLite Import Persistence & Handoff Continuation

1. **`session_imports` & Batch Trajectory Persistence (`DaemonImportStore`)**:
   - `session_imports` (`src/db/schema.ts`) tracks `(source, external_id)` -> `conversation_id`, `partner_id`, `harness`, `cwd`, `use_default_agent`, `detected_agent`, `model`, `app_data_dir`, `has_global_agent_file`, `pending_import_handoff`, `imported_message_count`, and `imported_tool_call_count`.
   - `batchAppendImportedMessages` persists imported transcripts atomically into `messages` (`meta_json` carrying `trajectory`), while `TurnTrajectoryAccumulator` (`src/orchestrator/turn-trajectory.ts`) collects `thinking_delta`, `tool_call`, and `tool_call_update` during live MBot turns so new replies persist identical `message.meta.trajectory` metadata.
2. **REST Endpoints (`daemon-http-server.ts`)**:
   - `GET /api/imports/scan` returns `ImportCandidateSummary[]` with `alreadyImportedConversationId` annotations.
   - `POST /api/imports/execute` validates `ExecuteImportInputSchema` (`source`, `externalId`, optional `forceReimport`) and returns `ExecuteImportResult`.
3. **First-Turn Continuation (`ImportHandoffCoordinator.prepareFirstTurnHandoff`)**:
   - `resolveSessionLaunchSpec` restores `SessionLaunchSpec` (`useDefaultAgent`, `modelOverride`, and `createDefaultBuiltInArtifact` for built-in/global agents) across restarts.
   - When `pendingImportHandoff` is true on a root turn, `tryNativeResume` checks `harness === rec.harness` and `!hasExternalPresenceLock`, spawning `agy acp --app-data-dir <appDataDir>` with `resumeExternalSessionId` (`session/resume` -> `session/load`).
   - If locked or cross-harness, `buildDeterministicHandoffPrompt` (`src/imports/handoff-builder.ts`) compiles a bounded (`DEFAULT_HANDOFF_MAX_CHARS = 40_000`) first-person work ledger (referenced files, subagent dispatches, early user digest, recent tail turns) onto a fresh session (`forceFresh: true`) and clears `pending_import_handoff`.

## 4. Verification

Run `npm run verify`.
