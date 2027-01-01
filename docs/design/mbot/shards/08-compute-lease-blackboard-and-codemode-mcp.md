---
doc_id: DOCS-DESIGN-MBOT-COMPUTE-LEASE-BLACKBOARD
status: CURRENT
version: 2.1.0
last_verified: 2026-12-21
language: en-US
---

# Shard 08: Compute-Lease Kernels, LSM-Tree Group Blackboard & Self-Owned `codemode` MCP

Parent router: [../INDEX.md](../INDEX.md). Authoritative Phase 7 architecture specification transitioning **MBot** from vendor-coupled session state and split DM/Group silos to **stateless compute-lease harness kernels**, a **self-owned `mbot-runtime` `mbot_codemode` Meta-MCP**, an **LSM-Tree single-axis Group Blackboard** (`20`-entry distilled hot window + agent self-paging + `compact / learn` Tier-2 distillation), and a **two-surface Group-centric workbench**.

> **Status (`CURRENT`)**: Implemented and verified across `packages/agent-bridge/`, `packages/daemon-server/`, and `packages/web-ui/`.

---

## 1. Pure Compute-Lease Harness Kernels & Zero Host Inheritance

Treat underlying CLI runtimes (`agy` and `claude`) strictly as transient execution kernels leased by `@multiagent/daemon-server`, never as authoritative owners of conversation history, skills, or MCP registries.

1. **Byte-0 Persona & Blackboard Contract Only**:
   - Use `agy acp --agent <partner-id>` and `claude -p --system-prompt <compiled-prompt>` solely to place the partner's pure `SOUL.md`, pinned core directives, and the 5-line Group Blackboard contract into the immutable Byte-0 System Prompt while stripping built-in vendor boilerplate.
2. **Hard Cut of Host Skill & MCP Inheritance**:
   - **Antigravity (`agy`)**: Enforce `inheritCustomizations: false`, empty host `skills: []`, and mount exclusively `[ { name: "mbot-runtime" } ]` in `mcpServers` via `injectRuntimeMcpGrant`.
   - **Claude Code (`claude`)**: Enforce `--setting-sources ""`, `--strict-mcp-config`, and `--disable-slash-commands` (omitting `~/.claude/CLAUDE.md`, project `CLAUDE.md`, and external plugins), mounting exclusively `mbot-runtime` in `--mcp-config`.
3. **Ephemeral Session Lease Lifecycle (`SessionLeasePolicy` & `evaluatePartnerSessionLease`)**:
   - Decouple durable UI group timelines from underlying CLI session IDs (`evaluateSessionLease` in `packages/agent-bridge/src/contracts.ts`, `evaluatePartnerSessionLease` & `buildScopeSessionRequest` in `packages/daemon-server/src/orchestrator/session-lease-helper.ts`).
   - **Hot Lease Reuse**: Reuse a warm `SessionRunnerBroker` process within the active TTL (`DEFAULT_HOT_LEASE_IDLE_MS = 1_200_000`, `DEFAULT_HOT_LEASE_TOKEN_WATERMARK = 80_000`, zero `SUPERSEDE` premise invalidation), transmitting only net-new `E-<seq>` blackboard delta entries (`seq > lastSeenEntrySeq`) inside `<untrusted-json-block>`.
   - **Clean Lease Rotation**: Automatically close the old harness session and spawn a fresh process hydrated from the Group Blackboard snapshot upon idle cache expiry, post-`compact` archival, `SUPERSEDE` premise invalidation, context watermark breach, or model/harness switch.

---

## 2. Self-Owned Capability Registry & `mbot-runtime` `mbot_codemode` Meta-MCP

Consolidate all Skill discovery, external MCP upstream multiplexing, blackboard queries, Broker-managed child harnesses, and scoped read-only CLI inspection behind a single MBot-managed Meta-MCP (`MbotRuntimeMcpServer` + `RuntimeMcpHost`) so Byte-0 tool schemas remain 100% static across turns (preventing `notifications/tools/list_changed` Prompt Cache prefix invalidation). Both `MbotRuntimeMcpServer` (`packages/agent-bridge/src/codemode/mbot-runtime-server.ts`) and `RuntimeMcpHost` (`packages/daemon-server/src/orchestrator/runtime-mcp-host.ts`) enforce `DEFAULT_RUNTIME_CODEMODE_TIMEOUT_MS = 65_000` so chunked `wait_harness` calls (`45_000ms` default wait) settle cleanly before HTTP transport timeout.

| Capability Layer | Storage & Discovery Contract | Runtime Exposure Inside `mbot-runtime` |
| :--- | :--- | :--- |
| **Self-Managed Skills** (`.mbot/skills/<id>/SKILL.md`) | Indexed by `CapabilityRegistryService` with `computeContentSha256` & `parseSkillFrontmatter`; importable via `scanLocalCapabilities` / `importLocalCapabilities` from `~/.claude/skills`, `~/.agents/skills`, `~/.config/alma/skills`, and `extensions/maka` | Per-partner `SkillGrantPolicy` (`{ enabled, pinned }`): `pinned: true` compiles into Byte-0 prompt; `pinned: false` appends a 1-line `id: description` index and loads body/resources on demand via `tools.load_skill` |
| **Self-Managed MCP Pool** (`.mbot/mcp.json`) | Managed stdio/Streamable-HTTP upstream pool with per-partner allowlist filtering; importable from `~/.claude/settings.json`, `~/.config/alma/mcp.json`, and `~/.cc-switch/cc-switch.db` | Hidden from root tool list; discoverable via `tools.search_tools` / `tools.describe_namespace` and invoked inside `mbot_codemode` via `tools.call_mcp` |
| **`mbot_codemode` JS Sandbox** | Isolated sandbox VM (`executeCodemode` + `MBOT_CODEMODE_TOOL_DESCRIPTOR` / `CODEMODE_TOOL_DESCRIPTOR` single static `mbot_codemode` MCP tool; zero raw host FS/net outside allowlisted bridges; nested `mbot_codemode` blocked; output byte cap) | Batches parallel MCP/skill/board calls (`Promise.allSettled`), slices/filters large outputs in JS, and returns compact structured payloads to model context |
| **Broker Child Harnesses & Spawn-and-Wake** | `ManagedHarnessManager` + `ManagedHarnessIdlePool` (`managed-harness-idle-pool.ts`, `DEFAULT_MANAGED_IDLE_TTL_MS = 180_000`, `DEFAULT_MANAGED_IDLE_MAX_ENTRIES = 4`) + `managed-harness-dedupe.ts` (`DEFAULT_SPAWN_DEDUPE_WINDOW_MS = 15_000`, `findRecentDuplicateRunningHarness` keyed by `(parentConversationId, parentThreadId, harness, role, normalizeSpawnTitle(title))`) + `HarnessCompletionWake` (`harness-completion-wake.ts`, `harness-wave-wake-helper.ts`) | `buildManagedHarnessToolBridge` defaults `notifyOnComplete: true` on non-blocking `spawn_harness` (`wait !== true`) and accepts `waveId`/`wakePolicy` (`'each' \| 'on_error_or_wave_idle' \| 'never'`); `tools.message_harness` drives live steer, warm-idle reuse/hot-switch, or cold continuation; `DEFAULT_WAKE_MAX_OUTPUT_CHARS = 6_000` feeds `<managed_harness_completed>` or `<managed_harness_wave_completed>` |
| **Scoped Read-Only `lo-scout` CLI** | `readonly-cli.ts` + `readonly-cli-paths.ts` (`executeReadonlyCli`, `validateReadonlyCliCommand`, `assertSafeCwd`, `assertPathInsideWorkspace`) + `scout-readonly-binding.ts` (`isReadonlyScoutRun`, `buildScoutReadonlyToolsApi`, `attachScoutReadonlyBinding`) | `CodemodeToolsApi.run_readonly_cmd` executes strict allowlisted inspection binaries (`wc`, `ls`, `stat`, `head`, `tail`, `cat`, `rg`, `grep`, `find`, read-only `git` subcommands, and `node` under `tools/` or `scripts/`) via `execFile(..., { shell: false })` confined to `workspaceRoot`. `lo-scout` child harnesses receive a minimal read-only `mbot-runtime` binding exposing only `run_readonly_cmd` and read-only board tools while blocking writes, MCP calls, and child spawns (`[SCOUT_READONLY_FORBIDDEN]`) |
| **Direct Workspace Tools** | Harness-native minimal file read/edit/shell tools mapped per partner `nativeTools` allowlist + `delegatesTo` partner allowlist | Preserves native diff/trajectory streaming while keeping all cross-platform extensions 100% identical across AGY and Claude Code |

### 2.1 `mbot_codemode` Sandbox Host API (`createCodemodeToolsApi` -> `tools.*`)

| Sandbox Function | Input Contract | Deterministic Authorization Guard |
| :--- | :--- | :--- |
| `tools.list_skills()` | `{}` | Returns only `{ id, name, description, pinned, resourceFiles }` granted to the calling `partnerId` |
| `tools.load_skill(args)` | `{ id: string, resourcePath?: string }` | Verifies `partnerId` skill allowlist and canonical path confinement inside `.mbot/skills/<id>/` |
| `tools.search_tools(args)` | `{ query?: string, namespace?: string }` | Filters upstream MCP tool metadata strictly by `partnerId` `mcpServers` allowlist |
| `tools.describe_namespace(args)` | `{ namespace: string }` | Returns JSON parameter schemas for one allowlisted upstream MCP server |
| `tools.call_mcp(args)` | `{ server: string, tool: string, args?: Record<string, unknown> }` | Enforces `partnerId` MCP grant, pre-warms connection via `DefaultMcpLifecycleManager`, and normalizes result into `McpToolResultBucket` |
| `tools.board_page(args)` | `{ beforeSeq?: number, limit?: number, includeArchived?: boolean }` | Scoped strictly to the caller's bound `conversationId` via `BlackboardReader` (`createBlackboardReader` / `InMemoryBlackboardReader`) |
| `tools.board_search(args)` | `{ query: string, limit?: number }` | Searches Tier-2 digests (`global` + `cwd`-scoped `workspace` + `group`) and Tier-1 + archived `E-*` entries within `conversationId` |
| `tools.board_raw(args)` | `{ entrySeq: number }` | Returns exact underlying `messages.content` and `ToolFootprintDigest` for `E-<entrySeq>` in `conversationId` |
| `tools.run_readonly_cmd(args)` | `{ command: string, args?: string[], cwd?: string, timeoutMs?: number }` | Validates binary/subcommand allowlist (`readonly-cli.ts`), enforces symlink-resolved `workspaceRoot` confinement (`readonly-cli-paths.ts`), and executes shell-free `execFile` (`256 KiB` / `30_000ms` caps) |
| `tools.spawn_harness(args)` | `{ prompt, harness?, role?, title?, cwd?, model?, providerId?, routeId?, accountId?, effort?, permissionMode?, systemPrompt?, agentName?, affairKey?, waveId?, wakePolicy?, wait?, timeoutMs?, notifyOnComplete? }` | Normalizes inputs (`harness-tools.ts`, `tool-schemas-dispatch.ts`); `buildManagedHarnessToolBridge` defaults `notifyOnComplete: input.notifyOnComplete ?? (input.wait !== true)` and rejects `lo-scout` callers |
| `tools.message_harness(args)` | `{ runId, text, model?, routeId?, providerId?, accountId?, effort?, harness?, notifyOnComplete? }` | Steers running child runs live or invokes `continueManagedHarnessRun` for 3-tier warm-idle/cold continuation (`steered` \| `in_place_reuse` \| `in_place_hot_switch` \| `cold_continue`) |

### 2.2 Warm-Idle Child Pool, Default Wake & Wave Aggregation

- **Warm-Idle Pool (`packages/daemon-server/src/orchestrator/managed-harness-idle-pool.ts`, `managed-harness-manager.ts`)**: Completed child runs park in `ManagedHarnessIdlePool` (`DEFAULT_MANAGED_IDLE_TTL_MS = 180_000`, `DEFAULT_MANAGED_IDLE_MAX_ENTRIES = 4` LRU) to enable 0ms follow-ups, while `releaseManagedAgyLease` frees AGY concurrency slots immediately on park. Failed or aborted runs never park and immediately close their handle.
- **3-Tier Continuation & Multi-Turn Wake Reset (`managed-harness-reroute.ts`, `db/managed-harness-store.ts`)**: `evaluateContinuationPlan` selects `in_place_reuse`, `in_place_hot_switch`, or `cold_continue` (see [Shard 11](11-smart-routes-agy-pool-and-failover.md) for Pin-on-Healthy and cross-target handoff rules). On in-place resumption, `buildResumedInPlaceRunRecord` clears `completionNotifiedAt: null` and SQLite `upsertRun` resets `completion_notified_at` whenever status returns to `'running'`, re-arming `HarnessCompletionWake`.
- **6K Output & Wave Wake (`harness-completion-wake.ts`, `harness-wave-wake-helper.ts`)**: `HarnessCompletionWake` caps single and wave wake prompts at `DEFAULT_WAKE_MAX_OUTPUT_CHARS = 6_000`. Under `wakePolicy: 'on_error_or_wave_idle'` with `waveId`, successful completions stay silent while siblings remain `'running'`, emitting one budget-allocated `<managed_harness_wave_completed>` prompt (`buildManagedHarnessWaveWakePrompt`) once the wave settles or immediately on any failure/abort; `wakePolicy: 'never'` suppresses wakes.

---

## 3. LSM-Tree Single-Axis Group Blackboard (`compact` + `learn` Pipeline)

Replace rigid in-group task/topic partitioning with an autonomous **two-tier LSM-Tree Group Blackboard** managed by `GroupBlackboardStore` and `BlackboardCoordinator` in SQLite WAL (`group_blackboard_digests`, `group_blackboard_entries`, `partner_group_cursors`) and projected to `.mbot/groups/<groupId>/blackboard.json`.

### 3.1 Static System-Prompt Blackboard Contract (`<= 120` Tokens)
Every partner's compiled System Prompt includes a fixed 5-line instruction block stating:
1. User turns attach `<group_blackboard>` containing Tier-2 settled state/preferences (`G-*` global, `W-*` workspace `cwd`-scoped, `S-*` / `U-*` group) plus the latest `20` Tier-1 distilled interaction entries (`E-*`), followed by the verbatim user message and optional `<perceived_intent>`.
2. Treat `[raw:<bytes>]` and `[files:...]` tags on `E-*` lines as lossless pointers; call `tools.board_page`, `tools.board_search`, or `tools.board_raw` via `mbot_codemode` whenever earlier history or exact raw error stacks/diffs are required.
3. Never copy-paste history back into replies; emit exact `NO_REPLY` when unaddressed with nothing substantive to add.

### 3.2 Two-Tier Data Structure, SQLite Tables & Token Bounds

| Blackboard Tier / Table | Key Prefix & Schema | Cardinality & Budget Cap | Mutation & Retention Rule |
| :--- | :--- | :--- | :--- |
| **Global Priors** (`group_blackboard_digests`, `scope_type = "global"`) | `G-<id>: <rule>` (terminology corrections, global safety redlines, cross-project habits) | `<= 15` active keys (`<= 250` tokens) | Patch-only (`ADD` / `SUPERSEDE` / `REVOKE`); shared read-only across all groups |
| **Workspace Priors** (`group_blackboard_digests`, `scope_type = "workspace"`) | `W-<id>: <repo rule / architecture invariant / build-test tooling>` (`DigestScopeType = 'global' \| 'workspace' \| 'group'`, `DigestPrefix = 'G' \| 'W' \| 'S' \| 'U'`) | `<= 20` active keys per `cwd` (`<= 350` tokens) | Zero-migration `path.resolve(cwd)` keying (`workspace-scope-helper.ts`: `normalizeWorkspaceRoot`, `resolveConversationCwd`, `buildListDigestsQuery`, `buildSearchDigestScopeClause`, `resolveDigestWriteTarget`) stores normalized `cwd` in `conversation_id`; isolated automatically across `GroupBlackboardStore.listDigests`, `perception-distiller.ts`, `compact-learn.ts`, `side-question-service.ts`, and `companion-distiller-prompts.ts`, surfaced in Web UI as `'工作区'` |
| **Tier-2 Group Digest** (`group_blackboard_digests`, `scope_type = "group"`) | `S-<id>: <settled project state / active constraint>` and `U-<id>: <group user behavior / requirement prior>` | `<= 25` active keys (`<= 500` tokens) | Updated via `compactAndLearn` pass or operator UI using `ADD` / `SUPERSEDE` / `REVOKE` (zero summary-of-summary drift) |
| **Tier-1 Hot Window** (`group_blackboard_entries`, `archived = 0`) | `E-<seq>: [<actor>] <1-line LLM-distilled fact> [raw:<n>b] [files:<list>]` | Default `20` newest unarchived entries (`<= 600` tokens) | Appended per turn by `recordPostTurnEntry` + deterministic `buildToolFootprintDigest` extractor |
| **Cold Archive & Cursors** (`archived = 1` + `partner_group_cursors`) | Full `E-<seq>` history linked to `messages.id` + per-partner `(last_seen_entry_seq, lease_epoch)` | Unbounded on disk (`0` active prompt tokens) | Retained permanently after `compactAndLearn` marks rows `archived = 1`; queryable via `board_page` / `board_search` / `board_raw` |

### 3.3 L0 Perception & Distillation Middleware + `compact / learn` Archival
1. **Deterministic `< 1ms` Bypass Gate (`shouldBypassL0Perception`)**: Short explicit `@partner` commands (`ok`, `继续`, `/slash`, pure stack-trace pastes without referential ambiguity) dispatch in `0ms` without blocking on L0 pre-turn inference; `recordPostTurnEntry` still appends `E-<seq>` asynchronously post-turn (`Fail-Open` timeout guard).
2. **L0 Pre-Turn Perception (`distillPreTurnIntent` & `assembleBlackboardOutboundPrompt`)**: On unaddressed group messages, colloquial/typo-heavy prompts, or requirement pivots, a toolless fast LLM call reads `G-*` + `W-*` + `S-*` + `U-*` + latest `20` `E-*` + deterministic `workspaceTouchpoints` and outputs:
   - Target `partnerIds` (respecting `delegatesTo` bounds; routing to domain specialist(s) or to L1 `全局助理` / Group Lead when multi-partner decomposition or `Red` human confirmation is needed);
   - Immediate constraint patches (`SUPERSEDE` / `REVOKE` triggering Orca-style queue sweep to cancel or steer stale in-flight partner turns);
   - Compact `<perceived_intent>` (`<= MAX_PERCEIVED_INTENT_TOKENS`) appended **after** the user's unedited verbatim message (preserving Byte-0 prefix cache and exact code identifiers).
3. **Unified `compact` + `learn` Archival Pass (`compactAndLearn` / `POST /api/conversations/:id/blackboard/compact`)**:
   - Triggered automatically when unarchived `E-*` count reaches `BLACKBOARD_HIGH_WATERMARK = 36` (folding `BLACKBOARD_FOLD_COUNT = 20` oldest entries while retaining `BLACKBOARD_KEEP_COUNT = 16` newest), during idle sleep-time, or via explicit UI / `/compact` / `/learn` command.
   - Consumes **already-distilled `E-*` entries** rather than noisy raw `tool_result` logs, upserting settled project state into `S-*` and learned operator behavior/requirement priors into `U-*` (promoting repo-wide invariants to `W-*` and cross-project habits to `G-*`), marking those `20` `E-*` rows `archived = 1`, and bumping `lease_epoch` for clean session rotation.

---

## 4. Two-Surface Group-Centric Workbench & REST Surface

1. **Surface 1 — Groups Workspace (Primary View, Zero Separate DM Silo)**:
   - Every workspace conversation is a **Group** (a 1-partner session is a 1-member Group expandable at any time via `@mention` or `addConversationMember`; legacy `kind = "dm"` rows project seamlessly as 1-partner Groups).
   - `ConversationHeaderBar` mounts `UnifiedModelSelector` and a slide-over `GroupBlackboardDrawer` backed by `buildPhase7Actions` (`daemonStorePhase7.ts`), `daemonClientPhase7.ts`, and `buildBlackboardRoutes` (`GET /api/conversations/:id/blackboard`, `GET /api/conversations/:id/blackboard/entries`, `POST/PATCH /api/conversations/:id/blackboard/digests*`, and one-click `POST /api/conversations/:id/blackboard/compact` **`Compact & Learn`**).
2. **Surface 2 — Partners & Capabilities Hub (Unified Configuration View)**:
   - Consolidates `PartnersView` / `PartnerEditorDrawer` / `PartnerGrantsSection` (`SOUL.md`, default harness/model/effort/permission, `delegatesTo`, `{ enabled, pinned }` Skill & MCP grants), `CapabilitiesHubSection` (`buildCapabilityRoutes`: `GET/POST/PUT/DELETE /api/capabilities/*` + `POST /api/capabilities/import-local` from Claude/Alma/Maka/`cc-switch`), `EnginesSettingsSection` + `ModelsCatalogTable`, `RoutinesView`, and 2-Source (`Antigravity` 5-variant + `Claude`) `InlineSessionImportSection`.

## 5. Verification Gates

Verify Phase 7 via `npm run verify` (`packages/agent-bridge`, `packages/daemon-server`, and `packages/web-ui`), asserting zero Byte-0 tool-list mutation across `mbot_codemode` skill/MCP loads, lossless `board_page` / `board_raw` drill-down, and bounded token count across repeated `compactAndLearn` cycles.

## T192 Claude Code and dispatch parity

- `ClaudeSessionHandle` consumes one terminal result per active turn, including injected steers. Optional `progressText` and `finalText` separate tool narration from the reply.
- `DispatchJobStore` persists launch options and `partnerTurnId`. `matchPartnerTurn` checks job, scope and turn before live or replay settlement. Explicit harness choices constrain routing before inheritance.
- `resolveInheritedFallbackCandidate` tries workbench auxiliary and startup Smart Routes in order before `defaultPassiveModels`. An unpinned child tries the parent engine first within each route, then any available source. Explicit harness locks never widen.
- `hydrateModelSources` loads provider registries and model efforts together. Stale bootstrap generations cannot replace the active catalog.

## Topic scope and board visibility (A-145 / A-147)

- `EpochStore` isolates active epochs, token accounting, external session IDs and handoff claims by conversation, normalized thread and partner. A missing thread selects the main timeline. `initializeBlackboardSchema` preserves legacy rows as main and installs the indexes after column migration.
- `ScopedCursorStore` retains legacy main keys. Topic cursors and the lease sentinel use thread-qualified keys. `GroupBlackboardStore` allocates one sequence per conversation. Apply visibility before pagination, search, handoff tails and delta selection. Main reads main only. Topics inherit main plus their own entries.
- `BlackboardCoordinator` scopes pending text, file footprints, distillation and rollover notices. `compactAndLearn` archives only the writing layer. Automatic topic summaries stay out of shared digests. Affairs and workflow state remain shared.

## Topic model selection

- Store sparse overrides in `thread_runtime_configs` via `packages/daemon-server/src/db/thread-runtime-config-store.ts`. `resolveScopedRuntimeConfig` overlays them on the current group settings. `TopicThreadRecord.runtimeConfig` exposes only local fields so clients can distinguish inheritance from an explicit choice.
- `PATCH /api/conversations/:id/threads/:threadId/runtime-config` verifies ownership and returns the updated topic. A null model resets the model, harness, effort and UltraCode selection. Preserve unrelated topic overrides. `updateThreadRuntimeConfig` in `packages/daemon-server/src/orchestrator/thread-runtime-config.ts` confines epoch, session and route changes to this topic.
- `useComposerRuntimeSlot` in `packages/web-ui/src/features/composer/useComposerRuntimeSlot.ts` sends independent quick-control patches through `patchThreadRuntime`. Show the inherited model until the topic has an explicit model.

## Claude continuity and managed retries

- `ClaudeSessionHandle` starts an independent `bg-` turn on unsolicited root output. Ignore orphan results. `TurnStallWatchdog` excludes suspended time and pending human approvals. A stalled Claude turn terminates once with `TURN_STALLED` and receives an interrupt.
- `tryNativeClaudeFork` forks only the latest message of a single Claude member with a source session. `buildScopeSessionRequest` reserves a new CLI session ID before the first prompt. Missing, reused or failed bindings fall back to epoch handoff.
- `ManagedHarnessManager` retains the run ID while replacing the broker session and provider isolation. `nextManagedRouteSource` skips visited sources before same-source account recovery. Two retries share one budget. Ignore callbacks from retired sessions.
