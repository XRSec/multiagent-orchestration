---
doc_id: DOCS-DESIGN-MBOT-COMPANION-EPOCHS-PEER
status: CURRENT
version: 2.0.0
last_verified: 2026-12-20
language: en-US
---

# Shard 09: Companion Distiller, Adaptive Rolling Epochs, Peer Awareness & External `:4310/mcp`

Parent router: [../INDEX.md](../INDEX.md). Phase 8+ architecture specification extending [Shard 08](08-compute-lease-blackboard-and-codemode-mcp.md) with lossless **dual-track DM/Group event streaming**, a **1:1 zero-tool companion distiller**, **adaptive KV-cache-preserving rolling epochs (`resolveEpochRolloverPolicy`)**, **workspace-scoped peer awareness**, **unified transaction dispatch**, **bidirectional session ID resolution**, and the **7-tool external `:4310/mcp` + Direct Pi `mcp__mbot__*` gateway**. For scheduled three-tier memory curation, see [Shard 12](12-memory-hierarchy-and-scheduled-curation.md).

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
   - **Cross-Conversation Awareness (Index + On-Demand Pull)**: For separate DM conversations sharing a workspace `cwd`, query a `cwd`-scoped peer activity index (`queryPeerActivityIndex`) rather than pushing Partner B's turns into Partner A's prompt. Partner A pulls structured details on demand via `mbot-runtime` `tools.peer_activity` (`createCodemodeToolsApi`), keeping Partner A's KV prefix cache untouched.
   - **Cross-Domain Peer Comms (`PeerCommsService` DM-First Routing)**: `tools.list_peers` exposes each partner's canonical `dmConversationId`, sorts `conversations` DM-first (dedicated non-routine DMs -> regular DMs -> groups -> routine/ephemeral DMs), and emits `routingPolicy`. Omitting `targetConversationId` in `tools.dispatch_cross_conversation` (or `conversationId` in `tools.send_to_peer` for an external partner) resolves the target partner's dedicated non-routine DM before same-`cwd`/recent DMs (never routing into `origin: 'routine'` or `ephemeral: true` DMs). Group-to-group dispatch remains permitted when another group's shared context is genuinely needed, returning `targetKind: 'group'` with a non-blocking `routingAdvisory`.

---

## 2. Deterministic Pre-Trimmer (`trimMessageForDistiller`)

Normalize oversized turns in `0ms` before sending text to the companion distiller (`packages/daemon-server/src/blackboard/message-trimmer.ts`), bounding distiller token burn without losing head context or error tails.

| Message Length (`chars`) | Deterministic Rule | Rationale |
| :--- | :--- | :--- |
| `<= 800` (`DISTILL_TRIM_PASS_THROUGH_CHARS`) | Pass verbatim with zero transformation | Preserves nuance and exact phrasing on normal conversational turns |
| `> 800` (code/logs present) | Collapse fenced code blocks and multi-line log runs to 1-line signature + line/byte count first | Prevents stack traces or pasted diffs from crowding out user intent |
| `> 800` (still over cap after block collapse) | Sample `Head (250)` + `Middle (150)` + `Tail (250)` chars + inline truncation notice (`origChars`, `raw_message_id`) | Retains opening goal, mid-message constraints, and closing instruction in `0ms` |

---

## 3. 1:1 Companion Session vs. `/btw` v3 Side-Channel Q&A

Bind one persistent, zero-tool lightweight **1:1 Companion Session** (`CompanionDistillerService`) per `conversation_id` for silent pre/post-turn distillation, strictly separate from user-facing `/btw` side Q&A:

| Dimension | 1:1 Companion Session (`CompanionDistillerService`) | `/btw` v3 Side Questions (`SideQuestionService` & `btwStore.ts`) |
| :--- | :--- | :--- |
| **Purpose** | Silent Beat 1 `<companion_brief>` intent enrichment + Beat 2 `E-<seq>` / affair distillation | Interactive read-only side-channel Q&A drawer (`RightSidebarBtwTab`) without entering main chat |
| **Session & Storage** | Persistent 1:1 companion session (`CompanionSessionQueue`), self-rotates at `COMPANION_TOKEN_WATERMARK = 80_000` | Up to `MAX_BTW_SESSIONS = 12` named side threads per conversation persisted in `mbot.btw.v3` |
| **Tools & Mutation** | Strictly zero-tool (`mcpServers: []`, `nativeTools: []`); emits L1 entries and `todo` affairs | Zero-tool by default (`SIDE_QUESTION_SYSTEM_PROMPT`), optional read-only inspection (`SIDE_QUESTION_READONLY_SYSTEM_PROMPT`); never mutates main messages or memory |
| **Latency & Timeout** | Beat 1 fail-open at `DISTILL_PRE_TURN_TIMEOUT_MS = 2_800`; Beat 2 runs async after settlement | Independent SSE stream (`DEFAULT_SIDE_QUESTION_TIMEOUT_MS = 90_000`) with abort support |

1. **Workspace `W-*` Isolation**: Shared consistently across `companion-distiller-prompts.ts`, `perception-distiller.ts`, `compact-learn.ts`, and `side-question-service.ts` via `workspace-scope-helper.ts` (`path.resolve(cwd)`).
2. **Two-Beat Execution Flow**:
   - **Beat 1 — Pre-Turn Fast Append**: Bypasses trivial turns (`shouldBypassL0Perception`) or `distill_mode === 'off'`; appends compact `<companion_brief>` at the tail of the verbatim user turn within `2_800ms`, failing open immediately on timeout.
   - **Beat 2 — Post-Turn Async Distillation**: After `handleTurnCompleted` (`scope-turn-handler.ts`), asynchronously distills `trimMessageForDistiller(replyText)` + `ToolFootprintDigest` into `group_blackboard_entries`.

---

## 4. Three-Gate Isolation (Zero Subagent Pollution & Anti-Recursion)

| Gate | Enforcement Point | Allowed vs. Hard-Skipped Targets |
| :--- | :--- | :--- |
| **Gate 1 — Top-Level Boundary** | `ConversationCoordinator.postConversationMessage` & `onTurnSettled` (`conversation-coordinator.ts`) | Only top-level HTTP/user messages and settled primary turns enter the distiller |
| **Gate 2 — `session_role` Guard** | `SessionRole` (`'primary' \| 'companion_distiller' \| 'subagent' \| 'routine' \| 'ephemeral'`) | `'primary'` allowed; `'companion_distiller'`, `'subagent'`, `'routine'`, and `'ephemeral'` hard-skipped |
| **Gate 3 — Per-Conversation Mode** | `conversations.distill_mode` (`'auto' \| 'off'`, default `'auto'`) | `'off'` skips Beat 1 and Beat 2 distillation while retaining Track 1 `messages` verbatim |

---

## 5. Prompt Cache Preservation & Adaptive Rolling Epochs (`session_epochs`)

Keep active engine sessions append-only for high KV-cache hit rates while rotating physical sessions cleanly at adaptive context limits (`resolveEpochRolloverPolicy` in `packages/daemon-server/src/orchestrator/epoch-rollover-policy.ts`) or manual `/compact`:

1. **Append-Only Prefix Cache Invariant**:
   - Decouple `DEFAULT_HOT_LEASE_TTL_MS` (`600_000` ms) from `--resume` snapshot re-injection. While an active session is alive (`mode = 'delta'`), never re-inject full `G-*` / `W-*` / `S-*` / `U-*` / 20-entry `<group_blackboard>` snapshots into the prefix; append only net-new `E-<seq>` deltas, the verbatim user turn, optional tail `<companion_brief>`, and optional memory tails ([Shard 12](12-memory-hierarchy-and-scheduled-curation.md)).
2. **Real Token Telemetry (`NormalizedTurnEvent` -> `session_epochs`)**:
   - Capture harness `usage` (`input_tokens + cache_read_input_tokens + cache_creation_input_tokens`) on turn settlement and persist cumulative totals in `session_epochs.context_tokens` and `partner_group_cursors.estimated_tokens`.
3. **Adaptive Rollover Profiles (`resolveEpochRolloverPolicy`)**:
   - All lease, pre-turn, and post-turn checks consult `resolveEpochRolloverPolicy` (retaining exported `120K`/`160K` constants in `handoff-packet.ts` solely as legacy floor compatibility / test overrides).
   - Window resolution prefers `TurnUsageMetrics.contextWindow` -> `providerMaxContextTokens` -> `knownWindow` (`1M` for Gemini 4 / Pro Orchestrator / Claude `[1m]` & 5.x, `200K` default). Hard rollover caps at `Math.floor(modelWindow * 0.78)` (`<= 78%`) and soft prewarm caps at `<= 75%` when reduced:
     - **AGY Gemini 4 / balanced**: `300K` soft prewarm / `400K` hard rollover (`AGY_CLI_AUTO_COMPACT_OVERRIDE` defaults to `650K` in `buildAgySpawnSpec`).
     - **AGY Claude**: `260K` soft prewarm / `350K` hard rollover.
     - **Claude Code `WorkbenchSettings.contextRollover.claudeProfile`**: `compact` (`150K` / `200K`), `balanced` (`300K` / `400K`, default), or `extended` (`380K` / `500K`).
     - **Auto Idle Rollover**: Requires `1h` idle (`DEFAULT_HOT_LEASE_IDLE_MS`) and at least `IDLE_ROLLOVER_MIN_CONTEXT_TOKENS = 40_000` effective tokens.
4. **Anti-Drift 3-Layer Sandwich Handoff Packet (`buildEpochHandoffPacket`)**:
   - **L1 — Verbatim Pin**: Hard constraints, active objectives, and confirmed contracts maintained by incremental patch (`ADD` / `SUPERSEDE` / `REVOKE`), never recursive summary-of-summary.
   - **L2 — Distilled Milestones**: Compact `E-<seq>` timeline + up to `8` unique recent thread-local file paths (newest first); shared main milestones remain visible to topics.
   - **L3 — Recent Verbatim Turns**: Preserves up to `2,400` chars per turn and `12,000` chars total.
5. **Transaction Dispatch & Bidirectional Session ID Resolution**:
   - `BlackboardTransactionDispatcher.dispatch` (`POST /api/blackboard/transactions`) and `SessionIdResolver` (`GET /api/conversations/:id/sessions`, `GET /api/sessions/resolve/:externalSessionId`) unify blackboard submission and logical <-> physical session ID lookup across rolling epochs and `partner_thread_sessions`.

---

## 6. External `:4310/mcp` 7-Tool Contract, Direct Pi `mcp__mbot__*` & Task Reader CLI

1. **7-Tool Static Streamable HTTP Contract (`packages/daemon-server/src/http/mbot-mcp-routes.ts`, `mbot-mcp-tools.ts`)**:
   - `buildMbotMcpRoutes` serves Streamable HTTP JSON-RPC 2.0 on `:4310/mcp` (`Mcp-Session-Id` + `X-MBot-Caller-Id` attribution via `caller-identity.ts`) with fixed `MBOT_MCP_TOOLS` (`mbot_list_partners`, `mbot_dispatch_conversation`, `mbot_spawn_harness`, `mbot_get_status`, `mbot_read_blackboard`, `mbot_manage_harness`, `mbot_respond_permission`).
2. **Compact Body-Only Projection & Short-Prefix Resolution (`mbot-mcp-projection.ts`)**: Strips multi-MB `meta.trajectory`, `toolCalls`, and `thinkingBuffer` by default (`DEFAULT_MCP_MAX_CHARS = 2000`; opt-in `includeRaw: true`) while resolving unique short `conversationId` and `runId` prefixes.
3. **Direct Native Pi / Aura Integration & Audit CLI (`tools/mbot-task-reader/cli.mjs`)**: Registering `mcpServers.mbot` in `~/.pi/agent/mcp.json` exposes `tools.mcp__mbot__*` directly inside `@Aura` `codemode`; `tools/mbot-task-reader/cli.mjs` provides zero-dependency `node:sqlite` offline trace inspection (`stats`, `index`, `replies`, `runs`, `run-body`, `failures`, `events`).

---

## 7. Verification

Run targeted verification:

```bash
npm --prefix packages/daemon-server run typecheck && node --test --test-timeout=60000 packages/daemon-server/tests/t113-*.test.ts packages/daemon-server/tests/t114-*.test.ts packages/daemon-server/tests/t24-*.test.ts tools/mbot-task-reader/cli.test.mjs
```
