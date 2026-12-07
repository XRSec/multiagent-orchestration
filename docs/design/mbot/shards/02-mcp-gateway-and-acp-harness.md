---
doc_id: MBOT-DESIGN-HARNESS
status: CURRENT
version: 1.0.0
last_verified: 2026-12-03
language: en-US
---

# Shard 02: MCP Warmup Gateway, Tool Normalization & Harness Adapters

Parent router: [../INDEX.md](../INDEX.md). Governs [../../../../packages/agent-bridge/src/gateway/](../../../../packages/agent-bridge/src/gateway/) and [../../../../packages/agent-bridge/src/harness/](../../../../packages/agent-bridge/src/harness/).

## 1. Pre-Session Loopback HTTP MCP Warmup (`DefaultMcpLifecycleManager`)

`agy acp` drops MCP servers whose initial handshake exceeds 5 seconds. Before `session/new` or `session/resume`, `DefaultMcpLifecycleManager` (`gateway/mcp-warmup.ts`) pre-warms `initialize`, `notifications/initialized`, and `tools/list` against loopback HTTP MCP targets and binds an ephemeral `127.0.0.1` token-gated relay that replays cached discovery frames immediately while capturing live `tools/call` outputs into `McpToolResultBucket`. Upstream warmup timeouts degrade gracefully to the original URL with `fallbackUsed: true`.

## 2. Dual-State Tool Frame Normalization (`AgyToolEventNormalizer`)

`agy acp` emits nested `call_mcp_tool` envelopes during `session/new` turns and direct single-underscore `mcp_<server>_<tool>` names after `session/load` / `session/resume`. `AgyToolEventNormalizer` (`gateway/tool-normalizer.ts`) resolves longest-prefix allowlisted server names, strips UI-only `toolSummary` fields, backfills missing outputs from `McpToolResultBucket`, and emits canonical `mcp__<server>__<tool>` `NormalizedToolCall` records.

## 3. `AgyHarnessAdapter` Process Flags, Concurrent `steer()`, and Permissions

1. **Root CLI Flag Ordering & Dual-Mode Config (`buildAgyAcpSpawnArgs`, `syncAgySessionConfig`)**: Places `--settings '{"useG1Credits":false}'` and optional `--model <slug>` before `acp`, places optional `--app-data-dir <dir>` after `acp`, honors `OpenPartnerSessionRequest` (`sessionMode: 'main-agent' | 'custom-partner'`, `binaryPathOverride`, `extraEnv`), omits `--agent` when `useDefaultAgent` is `true` (`default-agy`), and rejects `--gemini-dir` and prompt-append flags. `updateSessionConfig` delegates to `syncAgySessionConfig` (`harness/agy-session-helpers.ts`) to sync 4-tier `permissionMode` (`bypass -> auto` via `mapPermissionModeToAgyWire`), `thought_level`, and `model` via `session/set_config_option` (falling back to `session/set_mode` / `session/set_model`).
2. **Recovery Cascade & Keychain Retry**: `#requestWithAuthRetry` retries transient `-32000` (`Authentication required`) RPC errors using bounded `DEFAULT_AUTH_RETRY_DELAYS_MS` (`authRetryDelaysMs`). Recovery attempts `session/resume` first, falls back to `session/load` on `-32601`/unsupported responses (stamping historical notifications with `isReplay: true`), and issues non-blocking `session/set_model` when `modelOverride` or `artifact.harnessModel` is present.
3. **Concurrent Prompt Steering**: `AgySessionHandle.steer()` dispatches a concurrent `session/prompt` over the active session and tracks `#pendingPromptCount` so `turn_completed` fires once after the final concurrent prompt settles.
4. **Reverse Permission Gate (`AcpPermissionGate`)**: Handles server-to-client `session/request_permission` RPCs under `ask` or `auto-allow` policies, recording `permission_requested` and `permission_resolved` events in the replay log for UI clients to settle via `respondPermission`.

## 4. Claude Code CLI/Stdio Harness Parity (`ClaudeCodeHarnessAdapter`)

`ClaudeCodeHarnessAdapter` (`harness/claude-code-adapter.ts`) drives isolated `claude -p` NDJSON stdio processes via `createStdioClaudeTransport` (`harness/claude-code-stdio-transport.ts`), achieving full `HarnessSessionHandle`, `DefaultMcpLifecycleManager`, `McpToolResultBucket`, and `SessionEventReplayLog` parity with `AgyHarnessAdapter`:
1. **Isolated Spawn Flag & Plugin Contract (`buildClaudeCodeSpawnArgs`)**: Emits `-p --output-format stream-json --verbose --input-format stream-json --include-partial-messages --strict-mcp-config --setting-sources "" --permission-prompt-tool=stdio --system-prompt <SOUL>`, serializes warmed `RuntimeMcpBinding` specs via `serializeClaudeMcpServers` into `--mcp-config`, scopes tools with `--tools` (populated from `snapshot.allowedNativeTools`, including auto-appended `Skill` when skills are granted), injects `--plugin-dir` for `artifact.compiledPluginDir` (`.claude-plugin/plugin.json` skill bundle), passes optional `--model` and `--resume`, and rejects override flags (`--append-system-prompt`, `--system-prompt-append`, `--prompt-append`, `--system-prompt`, `--setting-sources`, `--mcp-config`, `--strict-mcp-config`, `--plugin-dir`) via `FORBIDDEN_CLAUDE_FLAG_PATTERN`.
2. **Deduplicated Stream-JSON Event Normalization**: Captures `session_id` from `system` (`subtype: 'init'`) into `externalSessionId`. Tracks `#streamedTextForMessage` and `#streamedThinkingForMessage` across `stream_event` (`message_start`, `content_block_delta`) and `assistant` frames so final `assistant` messages never duplicate already-streamed `text_delta` / `thinking_delta` chunks.
3. **Tool Lifecycle & Bucket Backfill**: Normalizes `assistant` `tool_use` blocks via `parseClaudeToolIdentity` (longest-prefix allowlist match into canonical `mcp__<server>__<tool>` or `native`), caches entries in `#toolCalls` (`MAX_TRACKED_TOOL_CALLS = 2_000`), and settles `user` `tool_result` blocks (`completed` / `failed`), backfilling missing MCP outputs from `McpToolResultBucket`.
4. **Reverse Permissions, Concurrent `steer()`, Runtime Patching & Interrupts**: Handles `control_request` (`subtype: 'can_use_tool'`) by emitting `permission_requested` (`allow` / `deny` `CLAUDE_PERMISSION_OPTIONS`) and replying via `buildControlDecisionEnvelope` (`control_response`). Startup injects `--settings` JSON (`{ ultracode: true, effortLevel }` with `clampEffortForClaude` mapping `minimal -> low`); live `updateSessionConfig` (`harness/claude-session-handle.ts`) dispatches `apply_flag_settings` via `buildClaudeFlagSettingsPatch` (`harness/claude-session-helpers.ts`) to co-preserve `{ effortLevel, ultracode: true }` whenever `ultracode === true` and `set_model` for runtime model changes. `steer()` increments `#pendingPromptCount` and dispatches `buildUserPromptEnvelope` when `state === 'running'`; `abort()` sends `control_request` (`subtype: 'interrupt'`).
