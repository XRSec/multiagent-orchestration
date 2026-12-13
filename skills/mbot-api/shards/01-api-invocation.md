---
doc_id: SKILL-MBOT-API-INVOCATION
status: CURRENT
version: 1.5.0
last_verified: 2026-12-13
language: en-US
---

# Shard 01: MBot API Invocation Contract (`mcp__mbot__*` Primary + `node:http` Fallback)

Parent router: [../SKILL.md](../SKILL.md). Defines direct Pi `mcp__mbot__*` invocation (preferred zero-hop path), `:4310/mcp` 7-tool contracts, and `node:http` REST fallback exposed by `packages/daemon-server/src/http/`.

## 1. Transport Priority & Envelope Rules

1. **Primary Zero-Hop Path (`tools.mcp__mbot__*` in `@Aura` `codemode`)**:
   - Configure `~/.pi/agent/mcp.json` with `mcpServers.mbot` pointing to `http://127.0.0.1:4310/mcp` and `headers["X-MBot-Caller-Id"]` (for example `"aura-pi"`).
   - Native Pi 1.7.0 / `@Aura` exposes all 7 static tools directly inside `codemode` as `tools.mcp__mbot__<tool_name>` (`mbot_list_partners`, `mbot_dispatch_conversation`, `mbot_spawn_harness`, `mbot_get_status`, `mbot_read_blackboard`, `mbot_manage_harness`, `mbot_respond_permission`), eliminating shell spawning, `node:http` boilerplate, and Gemini loopback URL policy triggers.
2. **Fallback Path (`node:http` via `tools.bash`)**:
   - Use only when `tools.mcp__mbot__*` is not connected in `codemode` or when calling non-MCP endpoints (`/api/files/*`, `/api/routines*`, `/api/partners/reload`, `/api/conversations/:id/sessions`, `/api/engines/*`, `/api/events`).
   - Run via `await tools.bash({ command: 'node - <<\'EOF\' ... EOF' })` using `http.request({ host: '127.0.0.1', port: 4310, path, method, headers })`. Avoid raw loopback URL strings in `curl` because Gemini's URL policy can reject them with `PERMISSION_DENIED`.
3. **Loopback `Host` Header & Default-Closed Caller Identity**:
   - Always include `Host: 127.0.0.1:4310` (`isLoopbackHostHeader` in `packages/daemon-server/src/http/daemon-http-server.ts`); non-loopback `Host` headers fail with `403 FORBIDDEN_HOST`.
   - Unlabeled HTTP REST requests default closed to `origin: 'api'`, `initiatorId: 'api-client'`, and `distill_mode: 'off'`. Direct `:4310/mcp` / `tools.mcp__mbot__*` calls default to `origin: 'mcp'` and `distill_mode: 'off'`. Only explicit `X-MBot-Caller-Kind: human` (reserved for MBot Web/App UI) or explicit body `origin: 'human'` / `callerKind: 'human'` activates `distill_mode: 'auto'`. External callers MAY pass `X-MBot-Caller-Kind: api | mcp | routine | system` and `X-MBot-Caller-Id: <clientName>` (unless locked off via `PATCH /api/conversations/:id/distill-mode`).
4. **JSON Envelope (REST Fallback)**: Send `Content-Type: application/json` + `Content-Length` on `POST`/`PUT`/`PATCH`. Success returns `{"ok": true, "data": <payload>}`; error returns `{"ok": false, "error": {"code": "<CODE>", "message": "<reason>"}}`.

## 2. Mode A: Conversation & Partner Dispatch (Visible in MBot Web UI)

Use Mode A when the task should appear as a live conversation handled by a registered MBot partner (for example `mtcode`, `track-dispatcher`, `default`, or `lead-orchestrator`).

| Method & Route | Purpose | Key Request Fields |
| :--- | :--- | :--- |
| `GET /api/conversations` | List conversations (`?excludeDedicated=1` or `?dedicatedPartnerId=<id>`) | Query params only |
| `POST /api/conversations` | Create a new DM or Group conversation | `kind` (`"dm"` or `"group"`), `title`, `cwd` (`<stateDir>/workspaces/groups/<convId>/` for isolated groups), optional `extraDirs: string[]`, `members: [{ partnerId, harness?, role? }]`, `keepAlive`, `harness`, `modelOverride`, `effortLevel`, `permissionMode` |
| `PATCH /api/conversations/:id/group-settings` | Update group title, `cwd`, `extraDirs`, or reply policy | `title?`, `cwd?`, `extraDirs?`, `replyMode?` |
| `POST /api/conversations/:id/members` | Add a partner to a group conversation (`PATCH`/`DELETE` `/:partnerId` also supported) | `partnerId`, optional `role` (`"lead"` or `"specialist"`), `harness` |
| `POST /api/conversations/:id/btw` | Ephemeral side-question (`btw`) without polluting main turn history (`/btw/stream` for SSE) | `content`, optional `threadId` |
| `GET /api/conversations/:id/blackboard/affairs` | Read active L1.5 affairs & workflow items (`POST .../affairs/patch` to mutate) | Path param `:id` |
| `GET /api/conversations/:id` | Fetch conversation metadata and `pendingPermissions` | Path param `:id` |
| `GET /api/conversations/:id/messages` | Read conversation messages (`?latest=1&limit=10`, optional `threadId`, `afterRowId`, `beforeRowId`) | Query params |
| `POST /api/conversations/:id/messages` | Dispatch a user prompt to conversation members | `content`, optional `mentions: string[]`, `threadId`, `harness`, `modelOverride`, `effortLevel`, `permissionMode`, `deliveryMode` (`"queue"` or `"steer"`) |
| `POST /api/sessions/:daemonSessionId/steer` | Steer an actively running session | `text`, optional `attachments` |
| `POST /api/sessions/:daemonSessionId/abort` | Abort an actively running session | None |
| `GET /api/events` | Subscribe to real-time SSE stream (`?afterSeq=<n>&conversationId=<id>`) | Query params |

### Mode A Sequence (Inside `@Aura` `codemode`)

1. **Primary (`tools.mcp__mbot__*`)**: Call `await tools.mcp__mbot__mbot_list_partners({})`, then `await tools.mcp__mbot__mbot_dispatch_conversation({ cwd, partnerId, title, content, mentions: [partnerId] })`, and inspect progress with `await tools.mcp__mbot__mbot_get_status({ conversationId })` (unique short prefix accepted).
2. **Fallback (`node:http` via `tools.bash`)**: Probe `GET /api/health` and `GET /api/partners` in one Node script, create via `POST /api/conversations`, send via `POST /api/conversations/:id/messages`, and poll `GET /api/conversations/:id/messages?latest=1&limit=5` + `GET /api/managed-harnesses?conversationId=<id>`.

## 3. Mode B: Broker-Managed Child Harness Execution (Direct & Restart-Resilient)

Use Mode B (`packages/daemon-server/src/http/managed-harness-routes.ts`) to run a direct `claude-code` or `agy` harness job hosted inside `SessionRunnerBroker`. Managed runs survive daemon restarts, inherit MBot model/provider configuration, and expose structured telemetry.

| Method & Route | Purpose | Key Request Fields |
| :--- | :--- | :--- |
| `POST /api/managed-harnesses` | Spawn a standalone managed harness run (`parentConversationId` defaults to `"standalone"`) | `prompt` (required), optional `harness` (`"claude-code"` or `"agy"`), `agentName`, `systemPrompt`, `role`, `title`, `cwd`, `model`, `effort`, `permissionMode`, `wait`, `notifyOnComplete`, `timeoutMs` |
| `POST /api/conversations/:id/managed-harnesses` | Spawn a managed harness run attached to an existing conversation | Same body as above (`parentConversationId` bound to `:id`); `notifyOnComplete: true` delivers `<managed_harness_completed>` to the parent partner durable queue on settlement |
| `GET /api/managed-harnesses` | List all managed runs (optional `?conversationId=<id>`) | Query param |
| `GET /api/managed-harnesses/:runId` | Inspect full run state (`status`, `resolvedModel`, `toolCalls`, `thinkingBuffer`, `finalOutput`, `errorMessage`, `contextTokens`) | Path param `:runId` |
| `POST /api/managed-harnesses/wait` | Block until all listed runs settle or timeout (`tools.wait_harness` defaults to `45_000ms` chunked re-entrant waits inside `65_000ms` `mbot-runtime` `codemode`) | `runIds: string[]`, optional `timeoutMs` |
| `POST /api/managed-harnesses/:runId/steer` | Inject follow-up guidance into a running child harness | `text` |
| `POST /api/managed-harnesses/:runId/abort` | Stop a running child harness | None |

### Mode B Sequence

1. Spawn one or more runs with `tools.mcp__mbot__mbot_spawn_harness` (Primary), `POST /api/managed-harnesses` (REST fallback), or `tools.spawn_harness` (inside child `mbot-runtime` `codemode`):
   - **Prefer Native AGY (`harness: "agy"`)**: Default child harness execution to `"agy"` (`model: "gemini-4-hydrogen"` or `flash` tier, `effort: "high"`). Only use `harness: "claude-code"` when explicitly requested. For custom `agy` child runs (`agentName` or `systemPrompt`), `agy-child-materializer.ts` automatically maps tools (`tool-name-mapper.ts`), writes a temporary `.agents/agents/<id>.md` mounted via `addDirs`, and cleans it up on settlement/abort.
   - **Spawn-and-Wake (Preferred)**: Set `wait: false, notifyOnComplete: true` when attached to a conversation, then end the turn immediately so Broker `<managed_harness_completed>` wakes the parent partner on completion.
   - **15s Short-Window Duplicate-Spawn Protection**: Identical `(parentConversationId, parentThreadId, harness, role, normalizedTitle)` spawns while an active `running` run started within `15_000ms` (`15s`) reuse the existing live run instead of spawning duplicate child processes.
2. Pass `agentName` (for example `"lo-scout"`, `"lo-worker"`, `"lo-gate"`) OR custom `systemPrompt`.
3. Omit `model` to inherit MBot's configured provider slot or workbench default.
4. When waiting, steering, or aborting from `@Aura` `codemode`, prefer `tools.mcp__mbot__mbot_manage_harness({ action: 'wait' | 'steer' | 'abort', runId, runIds, text, timeoutMs: 45000 })` (supports unique `runId` short prefixes and compact projection). Inside child `mbot-runtime` `codemode`, use `tools.wait_harness({ runIds, timeoutMs: 45000 })` (`45s` default chunk under `65s` default `codemode` timeout); in REST fallback use `POST /api/managed-harnesses/wait`. `wait` is idempotent and re-entrant across daemon restarts — re-call `wait` on transient disconnect rather than re-spawning.

## 4. Mode C: Direct Pi `mcp__mbot__*` & External MCP Endpoint (`POST /mcp` on `:4310/mcp`)

External MCP clients (Pi 1.7.0 / `@Aura` via `~/.pi/agent/mcp.json` -> `mcpServers.mbot`, Cursor, Claude Code, Codex) connect directly to `http://127.0.0.1:4310/mcp` using Streamable HTTP JSON-RPC 2.0 (`packages/daemon-server/src/http/mbot-mcp-routes.ts`, `mbot-mcp-tools.ts`, `mbot-mcp-projection.ts`). When `mcpServers.mbot` is registered in `~/.pi/agent/mcp.json` (with `headers["X-MBot-Caller-Id"]`), `@Aura` `codemode` exposes all 7 static tools directly as `tools.mcp__mbot__*` with zero shell hop.

1. **`initialize`**: Captures `params.clientInfo.name` as `initiatorId` and returns `Mcp-Session-Id` header (`capabilities.tools.listChanged: false`).
2. **`tools/list` (7 Static Tools / Direct Pi `mcp__mbot__*` Names)**:
   - `mbot_list_partners` (`mcp__mbot__mbot_list_partners`): List partners, default harnesses, model tiers, and skills.
   - `mbot_dispatch_conversation` (`mcp__mbot__mbot_dispatch_conversation`): Create or reuse a conversation (supports unique `conversationId` short prefix; defaults to `origin: "mcp"`, `distillMode: "off"`).
   - `mbot_spawn_harness` (`mcp__mbot__mbot_spawn_harness`): Spawn a Broker-managed child harness run (prefer `"agy"`, e.g. `model: "gemini-4-hydrogen"`, `effort: "high"`; use `"claude-code"` only when requested) with optional `wait` / `notifyOnComplete`.
   - `mbot_get_status` (`mcp__mbot__mbot_get_status`): Compact body-only status reader with `conversationId`, `runId`, `messageLimit` (default `10`), `maxChars` (default `2000`), `includeRaw` (default `false`), `origin` (`'all' | 'human' | 'mcp' | 'api' | 'routine' | 'system'`), `status` (`'all' | 'running' | 'completed' | 'failed' | 'aborted'`), and `limit` (default `20`, max `100`).
   - `mbot_read_blackboard` (`mcp__mbot__mbot_read_blackboard`): Read G/S/U digests and E-seq entries (supports unique `conversationId` short prefix).
   - `mbot_manage_harness` (`mcp__mbot__mbot_manage_harness`): Compound run lifecycle control `{ action: 'wait' | 'steer' | 'abort', runId?, runIds?, text?, timeoutMs?, maxChars?, includeRaw? }` (supports unique `runId` / `runIds` short prefixes; `wait` and `abort` return compact run projections unless `includeRaw: true`).
   - `mbot_respond_permission` (`mcp__mbot__mbot_respond_permission`): Approve or cancel a pending permission ticket `{ requestId, optionId?, cancelled? }` -> `{ ticket }`.
3. **Compact Default Projection & Short-Prefix Resolution**:
   - **Unique Short-Prefix Resolution**: `conversationId` (`mbot_get_status`, `mbot_dispatch_conversation`, `mbot_read_blackboard`) and `runId`/`runIds` (`mbot_get_status`, `mbot_manage_harness`) accept unique prefixes; `0` matches or `>= 2` ambiguous matches fail with a descriptive error.
   - **Body-Only `mbot_get_status` (`includeRaw: false` default)**: Strips multi-MB `meta.trajectory`, `toolCalls`, `thinkingBuffer`, and `textBuffer`, applies 70/30 head-tail truncation (`... [omitted N chars; orig=M chars] ...`) at `maxChars` (default `2000`), and exposes `origChars`, `truncated`, `body` (for `runId`), `outChars` (for run summaries), and up to 25 deduplicated workspace-relative `touchedFiles`. Pass `includeRaw: true` only when raw tool calls or trajectories are explicitly needed.

## 5. Routines & Permission Handling

- **Permissions (Primary `tools.mcp__mbot__*` / REST Fallback)**: Prefer `tools.mcp__mbot__mbot_respond_permission({ requestId, optionId?, cancelled? })` inside `@Aura` `codemode` (after discovering pending tickets via `mbot_get_status`); fallback to `GET /api/permissions/pending` (`?conversationId=<id>`) and `POST /api/permissions/:requestId/respond` (`{ optionId }` or `{ cancelled: true }`). Pass `permissionMode: "bypass"` on autonomous jobs authorized by the user.
- **Routines (REST)**: `GET /api/routines`, `POST /api/routines` (supports `executionMode: "llm" | "script"` + `scriptConfig` via `contracts-routine.ts`), `PATCH /api/routines/:id`, `DELETE /api/routines/:id`, `POST /api/routines/:id/run`.
