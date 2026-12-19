---
doc_id: DOCS-DESIGN-MBOT-COMPANION-EPOCHS-PEER
status: CURRENT
version: 1.2.0
last_verified: 2026-12-07
language: en-US
---

# Shard 09: Companion Distiller, Rolling Epochs, Peer Awareness & External `:4310/mcp`

Parent router: [../INDEX.md](../INDEX.md). Phase 8+ architecture specification extending Shard 08 ([08-compute-lease-blackboard-and-codemode-mcp.md](08-compute-lease-blackboard-and-codemode-mcp.md)) with lossless **dual-track DM/Group event streaming**, a **1:1 zero-tool companion distiller**, **KV-cache-preserving `250K` rolling epochs**, **workspace-scoped peer awareness**, **unified transaction dispatch**, **bidirectional session ID resolution**, and the **T24 7-tool external `:4310/mcp` + Direct Pi `mcp__mbot__*` gateway**.

> **Status (`CURRENT`)**: Phase 8 backend implementation is live across `@multiagent/agent-bridge` and `@multiagent/daemon-server` (optional WebUI epoch/peer badge surfacing in `packages/web-ui/` remains follow-up).

---

## 1. Dual-Track Storage & Unified DM/Group Event Stream

Separate immutable verbatim records from AI-distilled semantic events so neither recall fidelity nor prompt efficiency degrades over long horizons.

1. **Track 1 — Immutable Raw Truth (`messages`)**:
   - Persist every user prompt and partner reply verbatim in `messages` (`packages/daemon-server/src/db/schema.ts`); never mutate or overwrite `messages.content`.
2. **Track 2 — Distilled Event Stream (`group_blackboard_entries`)**:
   - Extend `group_blackboard_entries` (`packages/daemon-server/src/db/blackboard-schema.ts`) to emit structured `E-<seq>` rows for both `actor_id = 'user'` and `actor_id = 'partner:<id>'` turns with `cwd`, `fact` (objective verified facts, zero fabrication), `inferred_intent` (explicitly labeled intent hypothesis), `touched_files_json` / symbol anchors, and `raw_message_id` provenance for lossless `tools.board_raw` drill-down.
3. **Unified DM/Group Model & Cross-Conversation Peer Awareness**:
   - Model every DM as a 1-member Group (`conversations.kind = 'dm'` projected uniformly alongside `'group'`), sharing one `GroupBlackboardStore` pipeline.
   - **Same-Conversation Awareness (Push Delta)**: Partners inside the same `conversation_id` receive only net-new `E-<seq>` deltas (`seq > last_seen_entry_seq`) appended at the turn tail.
   - **Cross-Conversation Awareness (Index + On-Demand Pull)**: For separate DM conversations sharing a workspace `cwd` (e.g., user works with Partner B then switches to Partner A), query a `cwd`-scoped peer activity index (`queryPeerActivityIndex`) rather than pushing Partner B's turns into Partner A's prompt. Partner A receives a compact header index (`partner_id`, `conversation_id`, latest `E-<seq>` timestamp/topic) on demand or pulls structured details via `mbot-runtime` `tools.peer_activity` (`createCodemodeToolsApi`), keeping Partner A's KV prefix cache untouched.

---

## 2. Deterministic Pre-Trimmer (`trimMessageForDistiller`)

Normalize oversized turns in `0ms` before sending text to the companion distiller, bounding distiller token burn without losing head context or error tails.

| Message Length (`chars`) | Deterministic Rule | Rationale |
| :--- | :--- | :--- |
| `<= 800` (`DISTILL_TRIM_PASS_THROUGH_CHARS`) | Pass verbatim with zero transformation | Preserves nuance and exact phrasing on normal conversational turns |
| `> 800` (code/logs present) | Collapse fenced code blocks and multi-line log runs to 1-line signature + line/byte count first | Prevents stack traces or pasted diffs from crowding out user intent |
| `> 800` (still over cap after block collapse) | Sample `Head (250)` + `Middle (150)` + `Tail (250)` chars + inline truncation notice (`origChars`, `raw_message_id`) | Retains opening goal, mid-message constraints, and closing instruction in `0ms` |

---

## 3. 1:1 Companion Zero-Tool Distiller Session & Two-Beat Pipeline

Bind one persistent, zero-tool lightweight companion session (`CompanionDistillerService`) per `conversation_id` instead of spawning stateless one-shot completions per turn.

1. **Companion Session Profile & Concurrency**:
   - **Zero-Tool / Minimal Prompt**: Strip all MCP servers, skills, and workspace tools (`mcpServers: []`, `nativeTools: []`) and run on a fast/cheap model tier (`modelTier: 'flash_lite'`).
   - **Serial FIFO Queue + Coalescing**: Enqueue Beat 1 and Beat 2 jobs per `conversation_id` through a single-flight FIFO lane (`CompanionSessionQueue`) with tail coalescing for rapid bursts so CLI `--resume` never collides on session locks.
   - **Companion Self-Rollover**: Rotate the companion session itself at `COMPANION_TOKEN_WATERMARK = 80_000` tokens using only the latest `G-*` / `W-*` / `S-*` / `U-*` digests and recent `E-<seq>` tail. Workspace-scoped `W-*` isolation (`scopeType: 'workspace'` keyed by `path.resolve(cwd)` via `workspace-scope-helper.ts`; see [Shard 08](08-compute-lease-blackboard-and-codemode-mcp.md)) is enforced consistently across `companion-distiller-prompts.ts`, `perception-distiller.ts`, `compact-learn.ts`, and `side-question-service.ts`.
2. **Two-Beat Execution Flow**:
   - **Beat 1 — Pre-Turn Fast Append (`DISTILL_PRE_TURN_TIMEOUT_MS = 2_800`)**: Bypass trivial turns via `shouldBypassL0Perception` (`packages/daemon-server/src/blackboard/perception-distiller.ts`) or `distill_mode === 'off'`. Otherwise feed `trimMessageForDistiller(userText)` to the 1:1 companion session. If returned within `2_800ms`, **preserve the verbatim user message intact** and append a compact `<companion_brief>` block at the tail of the user turn (never rewrite user text). On timeout or error, fail-open immediately with the verbatim user message.
   - **Beat 2 — Post-Turn Async Distillation (Zero Blocking)**: After `handleTurnCompleted` (`packages/daemon-server/src/orchestrator/scope-turn-handler.ts`) persists the partner reply, asynchronously enqueue `trimMessageForDistiller(replyText)` plus `ToolFootprintDigest` to the same 1:1 companion session to emit a structured `E-<seq>` record (`fact`, `inferred_intent`, anchors, `raw_message_id`) into `group_blackboard_entries`.

---

## 4. Three-Gate Isolation (Zero Subagent Pollution & Anti-Recursion)

Enforce three orthogonal gates so internal tool calls, delegated subagents, and the distiller itself never trigger recursive distillation.

| Gate | Enforcement Point | Allowed vs. Hard-Skipped Targets |
| :--- | :--- | :--- |
| **Gate 1 — Top-Level Boundary** | `ConversationCoordinator.postConversationMessage` & `onTurnSettled` (`conversation-coordinator.ts`) | Only top-level HTTP/user messages and settled primary turns enter the distiller; internal harness subagents and MCP calls never cross this seam |
| **Gate 2 — `session_role` Guard** | `SessionRole` (`'primary' \| 'companion_distiller' \| 'subagent' \| 'routine' \| 'ephemeral'`) | `'primary'` allowed; `'companion_distiller'`, `'subagent'`, `'routine'`, and `'ephemeral'` hard-skipped before enqueue |
| **Gate 3 — Per-Conversation Mode** | `conversations.distill_mode` (`'auto' \| 'off'`, default `'auto'`) | `'off'` skips Beat 1 and Beat 2 distillation while still persisting Track 1 `messages` verbatim |

---

## 5. Prompt Cache Preservation & Adaptive and Manual Rolling Epochs (`session_epochs`)

Keep active engine sessions append-only for `90%+` KV cache hits while rotating physical sessions cleanly at the active hard threshold (or manual `/compact`) without intelligence loss.

1. **Append-Only Prefix Cache Invariant**:
   - Decouple `DEFAULT_HOT_LEASE_TTL_MS` (`600_000` ms) in `perception-distiller.ts` from `--resume` snapshot re-injection. While an active engine session is alive (`mode = 'delta'`), NEVER re-inject full `G-*` / `W-*` / `S-*` / `U-*` / 20-entry `<group_blackboard>` snapshots into the prefix; append ONLY net-new `E-<seq>` deltas, the verbatim user turn, and optional tail `<companion_brief>` so Byte-0 (`SOUL.md` + static `mbot-runtime` schema) and Epoch-0 seed remain immutable.
2. **Real Token Telemetry (`NormalizedTurnEvent` -> `session_epochs`)**:
   - Capture harness `usage` (`input_tokens + cache_read_input_tokens + cache_creation_input_tokens`, falling back to cumulative character estimates) on turn settlement and persist cumulative totals in `session_epochs.context_tokens` and `partner_group_cursors.estimated_tokens`.
   - Fix the `recordPostTurnEntry` overwrite bug (`packages/daemon-server/src/blackboard/perception-distiller.ts`) where `estimateTokenCount(formattedSummary)` overwrites cumulative session context tokens with a single-line summary estimate.
3. **Rolling Epochs Lifecycle (`session_epochs` via `EpochStore`)**:
   - Keep the UI/logical `conversation_id` continuous across physical CLI session rotations tracked in `session_epochs` (`id`, `conversation_id`, `partner_id`, `epoch_no`, `external_session_id`, `harness`, `context_tokens`, `start_entry_seq`, `end_entry_seq`, `handoff_packet_json`, `status`, `created_at`, `closed_at`).
   - Use `resolveEpochRolloverPolicy` in `packages/daemon-server/src/orchestrator/epoch-rollover-policy.ts` for lease, pre-turn and post-turn checks. Explicit test thresholds override runtime policy. The exported 120K and 160K constants remain for compatibility.
   - Prefer `TurnUsageMetrics.contextWindow` over provider or catalog limits and family estimates. Scope observations by conversation, thread, partner, engine, provider and model. Unknown models default to 200K. Cap hard rollover at 78% of capacity and prewarm at up to 75% of the reduced hard limit.
   - AGY targets 300K/400K for Gemini 4 and 260K/350K for Claude. `buildAgySpawnSpec` defaults `AGY_CLI_AUTO_COMPACT_OVERRIDE` to `650K` when no launch or process override exists.
   - `WorkbenchSettings.contextRollover.claudeProfile` selects compact 150K/200K, balanced 300K/400K (default) or extended 380K/500K. Prewarm the next packet asynchronously. Idle rotation in auto mode requires one hour and at least 40K effective tokens by default.
   - Rotate at the hard limit or on manual compaction. Hydrate the next epoch once at Turn 0 and resume append-only deltas.
4. **Anti-Drift 3-Layer Sandwich Handoff Packet (`buildEpochHandoffPacket`)**:
   - **L1 — Verbatim Pin**: Hard constraints, active objectives, confirmed contracts, and exact file paths/symbol names maintained by incremental patch (`ADD` / `SUPERSEDE` / `REVOKE`), NEVER recursive summary-of-summary.
   - **L2 — Distilled Milestones**: Compact `E-<seq>` timeline of settled decisions and tool footprints with `[raw:<n>b]` anchors for `tools.board_raw` / `tools.board_page` drill-down.
   - `buildEpochHandoffPacket` preserves up to 2,400 characters per L3 turn and 12,000 total. Include up to eight unique recent file paths from this thread, newest entry first. Shared main milestones remain visible to topics.
5. **Transaction Dispatch & Bidirectional Session ID Resolution**:
   - **Unified Blackboard Transaction Interface (`BlackboardTransactionDispatcher`)**: Route user, partner, and system blackboard submissions through `BlackboardTransactionDispatcher.dispatch` (`packages/daemon-server/src/blackboard/transaction-dispatcher.ts`), enforcing Three-Gate checks (`shouldDistillConversation`), `trimMessageForDistiller`, optional `CompanionDistillerService` Beat 2 distillation, structured `E-<seq>` persistence, and `session_epochs` (`external_session_id`, `harness`) provenance recording. Exposed over HTTP at `POST /api/blackboard/transactions`.
   - **Bidirectional Session ID Resolver (`SessionIdResolver`)**: Map between logical `conversationId` and physical harness `externalSessionId` / `harness` across rolling epochs and `partner_thread_sessions` (falling back to `conversation_members.harness` and `partners.default_harness`) via `resolveConversationSessions(conversationId)` (`GET /api/conversations/:id/sessions`) and `resolveByExternalSessionId(externalSessionId)` (`GET /api/sessions/resolve/:externalSessionId`).

---

## 6. Concrete Implementation Seams & Verification Contract

| Layer / Seam | Target File | Exported Symbols & Responsibilities |
| :--- | :--- | :--- |
| **Bridge Contracts & Tools** | `packages/agent-bridge/src/contracts.ts`, `packages/agent-bridge/src/codemode/board-tools.ts`, `packages/agent-bridge/src/codemode/tools-api.ts` | `SessionRole`, `TurnUsageMetrics`, `PeerActivityItem`, `createCodemodeToolsApi` (`tools.peer_activity`) |
| **SQLite Schema & Stores** | `packages/daemon-server/src/db/blackboard-schema.ts`, `packages/daemon-server/src/db/schema.ts`, `packages/daemon-server/src/blackboard/group-blackboard-store.ts`, `packages/daemon-server/src/blackboard/epoch-store.ts` | `session_epochs` DDL (`harness` column), `conversations.distill_mode`, `group_blackboard_entries` (`cwd`, `fact`, `inferred_intent`), `GroupBlackboardStore` (`queryPeerActivityIndex`), `EpochStore` (`getActiveEpoch`, `ensureActiveEpoch`, `updateEpochTokens`, `rotateEpoch`) |
| **Transaction & ID Resolution API** | `packages/daemon-server/src/blackboard/transaction-dispatcher.ts`, `packages/daemon-server/src/blackboard/session-id-resolver.ts`, `packages/daemon-server/src/http/blackboard-routes.ts` | `BlackboardTransactionDispatcher` (`dispatch`), `SessionIdResolver` (`resolveConversationSessions`, `resolveByExternalSessionId`), `buildBlackboardRoutes` (`POST /api/blackboard/transactions`, `GET /api/conversations/:id/sessions`, `GET /api/sessions/resolve/:externalSessionId`) |
| **Pre-Trimmer, Companion & Handoff** | `packages/daemon-server/src/blackboard/message-trimmer.ts`, `packages/daemon-server/src/blackboard/companion-distiller.ts`, `packages/daemon-server/src/blackboard/handoff-packet.ts` | `trimMessageForDistiller`, `CompanionSessionQueue`, `CompanionDistillerService`, `DISTILL_PRE_TURN_TIMEOUT_MS`, `EPOCH_SOFT_PREWARM_TOKENS`, `EPOCH_HARD_ROLLOVER_TOKENS`, `buildEpochHandoffPacket` |
| **Telemetry & Prompt Assembly** | `packages/daemon-server/src/blackboard/perception-distiller.ts`, `packages/daemon-server/src/orchestrator/blackboard-coordinator.ts`, `packages/daemon-server/src/orchestrator/session-lease-helper.ts` | `computeContextTokensFromUsage`, cumulative `estimatedTokens` update, append-only `assembleBlackboardOutboundPrompt` delta mode, Three-Gate guards |
| **Turn Boundary & MCP Host** | `packages/daemon-server/src/orchestrator/conversation-coordinator.ts`, `packages/daemon-server/src/orchestrator/scope-turn-handler.ts`, `packages/daemon-server/src/orchestrator/runtime-mcp-host.ts` | Beat 1 / Beat 2 at top-level boundary, `getTurnUsage` on `turn_completed`, expose `peer_activity` in `createBlackboardReader` / `RuntimeMcpHost` |
| **WebUI Follow-Up (Optional)** | `packages/web-ui/src/components/GroupBlackboardDrawer.tsx`, `packages/web-ui/src/components/ConversationHeaderBar.tsx` | Display active `epoch_no`, `context_tokens / hardRolloverTokens` meter, `distill_mode` toggle, and cross-conversation peer activity badges |
| **External `:4310/mcp` & Audit CLI** | `packages/daemon-server/src/http/{mbot-mcp-routes.ts,mbot-mcp-tools.ts,mbot-mcp-projection.ts}`, `tools/mbot-task-reader/cli.mjs` | Static 7-tool Streamable HTTP JSON-RPC (`MBOT_MCP_TOOLS`), compact body-only projection + short-prefix ID resolution, and `31x` compression offline review CLI |

---

## 7. External `:4310/mcp` 7-Tool Contract, Direct Pi `mcp__mbot__*` & Task Reader CLI (T24)

Expose persistent MBot orchestration cleanly to external clients (Cursor, Claude, Codex, Pi/Aura) without context-window bloat or shell hops:

1. **7-Tool Static Streamable HTTP Contract (`packages/daemon-server/src/http/mbot-mcp-routes.ts`, `mbot-mcp-tools.ts`)**:
   - `buildMbotMcpRoutes` serves Streamable HTTP JSON-RPC 2.0 on `:4310/mcp` (`Mcp-Session-Id` + `clientInfo.name` / `X-MBot-Caller-Id` attribution via `caller-identity.ts`) with a fixed 7-tool `MBOT_MCP_TOOLS` surface (zero dynamic `tools/list_changed` mutations):
     - `mbot_list_partners` — Lists registered partners, default harness, model tier, and skills.
     - `mbot_dispatch_conversation` — Creates or reuses a conversation (`origin: 'mcp'`, `distillMode: 'off'` by default; accepts short `conversationId` prefix) and dispatches a turn.
     - `mbot_spawn_harness` — Launches a Broker-managed child harness (`claude-code` or `agy`) with optional blocking `wait` or non-blocking `notifyOnComplete: true`.
     - `mbot_get_status` — Reads daemon health overview, conversation status/messages, or managed run status/output with `origin` / `status` / `limit` filters and `includeRaw` opt-in.
     - `mbot_read_blackboard` — Reads active `G-*` / `W-*` / `S-*` / `U-*` digests and recent `E-*` entries for a conversation (supports short `conversationId` prefix).
     - `mbot_manage_harness` — Executes `wait`, `steer`, or `abort` against Broker-managed child harness runs (`runId` / `runIds` short prefix support).
     - `mbot_respond_permission` — Resolves (`optionId`) or cancels (`cancelled: true`) a pending `permission_ticket` by `requestId`.
2. **Compact Body-Only Projection & Short-Prefix ID Resolution (`packages/daemon-server/src/http/mbot-mcp-projection.ts`)**:
   - `projectManagedRun`, `projectCompactManagedRun`, `projectCompactStatusOverview`, and `projectConversationStatus` default to compact body-only payloads—stripping multi-MB `meta.trajectory`, `toolCalls`, and `thinkingBuffer` while surfacing `extractCompactTouchedFiles` and 70/30 truncated text via `truncateMcpText` (`DEFAULT_MCP_MAX_CHARS = 2000`; opt-in full record via `includeRaw: true`).
   - `resolveConversationIdPrefix` and `resolveRunIdPrefix` resolve unique short ID prefixes (failing loudly on ambiguity) across `mbot_dispatch_conversation`, `mbot_get_status`, `mbot_read_blackboard`, and `mbot_manage_harness`.
3. **Direct Native Pi 1.7.0 / Aura Integration (`~/.pi/agent/mcp.json`)**:
   - Registering `mcpServers.mbot` in `~/.pi/agent/mcp.json` (`url: "http://127.0.0.1:4310/mcp"`, `headers["X-MBot-Caller-Id"]`) exposes `tools.mcp__mbot__*` (`tools.mcp__mbot__mbot_list_partners`, `tools.mcp__mbot__mbot_dispatch_conversation`, `tools.mcp__mbot__mbot_spawn_harness`, `tools.mcp__mbot__mbot_get_status`, `tools.mcp__mbot__mbot_read_blackboard`, `tools.mcp__mbot__mbot_manage_harness`, `tools.mcp__mbot__mbot_respond_permission`) directly inside `@Aura` `codemode` with zero shell hop; `node:http` over `tools.bash` remains strictly a fallback for non-MCP endpoints or unconfigured environments.
4. **Standalone Read-Only Task Review CLI (`tools/mbot-task-reader/cli.mjs` + `lib/queries.mjs`)**:
   - Zero-dependency `node:sqlite` progressive-disclosure CLI (`stats`, `index`, `replies`, `runs`, `run-body`, `failures`, `events`) that strips `tool_calls_json` and `meta_json` for ~`31x` signal-to-noise compression during offline audit.

Run `npm run verify` across `packages/agent-bridge`, `packages/daemon-server`, and `packages/web-ui` after each implementation phase, plus unit tests covering `trimMessageForDistiller` boundary caps, `2_800ms` fail-open timeout, Three-Gate skip invariants, append-only delta invariance, `180K` / `250K` epoch rollover fidelity, `:4310/mcp` compact projection, and `tools/mbot-task-reader/cli.test.mjs`.
