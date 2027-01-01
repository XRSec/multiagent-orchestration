# MBot

**English** · [简体中文](README.zh-CN.md)

**Engine-decoupled Client + Persistent Daemon multi-agent orchestration platform** — unify **Antigravity (`agy`)** and **Claude Code (`claude-code`)** behind persistent AI partners, a 4-layer Group Blackboard, compute-lease isolation, and an always-on workspace workbench.

> **Product Scope**: MBot (`com.xrsec.mbot`) ships as a pure-Web workbench (`@multiagent/web-ui`) and a macOS **Tauri 2** native desktop app (`@multiagent/desktop`), backed by a persistent SQLite WAL daemon (`@multiagent/daemon-server`) and detached `SessionRunnerBroker` (`@multiagent/agent-bridge`). Supported execution harnesses are **Antigravity (`agy`)** and **Claude Code (`claude-code`)**. Mobile access uses the responsive pure-Web Mobile UI (no standalone Android APK).

---

## Why MBot?

| Challenge in Native CLI / Single-Agent Tools | How MBot Solves It |
| :--- | :--- |
| **Vendor & session lock-in** — closing a terminal or switching models/CLIs strands history and workflows | **Decoupled Compute-Lease & `SessionRunnerBroker`** — live harness child processes survive daemon restarts; partners swap cleanly between `agy` and `claude-code` mid-conversation with deterministic epoch handoff |
| **Context rot & prompt-cache thrashing** — injecting raw tool logs or mutating tool lists kills KV cache hits | **4-Layer LSM-Tree Group Blackboard + Static `mbot-runtime` Meta-MCP** — Byte-0 (`SOUL.md` + single `codemode` schema) stays immutable while net-new `E-<seq>` deltas append at the tail and roll over cleanly |
| **Chat noise & uncoordinated subagents** — multi-agent runs overwrite files, leak topic prompts, or loop | **Multi-Layer Isolation + Wave Leases** — topic-scoped rules/runtime overrides, per-partner FIFO/steer queues, Git Worktrees, disjoint `writePaths` leases, and OCC-guarded `A-<n>` Affairs |
| **Single-provider outages & quota cliffs** — manual re-auth or fallback stalls long tasks | **Smart Routes & Multi-Account Pool** — ordered/auto routes (`speed` / `balanced` / `quality`), multi-account AGY quota pool with staggered 15–50m refresh, auto-failover, and live `effort`/`Ultracode` patching |
| **Amnesia vs. background LLM burn** — agents forget partner/project priors or waste tokens idling | **1:1 Companion Session + Scheme-A Memory Curation** — zero-tool two-beat distiller enriches turns fail-open, while a zero-token-idle watermark gate wakes `memory-curator` only when new evidence arrives |

---

## Architecture Overview

```mermaid
flowchart LR
  subgraph Clients["Clients (Zero Business Logic)"]
    Web["Pure-Web UI + Mobile UX<br/>React 19 · Vite · TipTap v3 · xterm.js"]
    Desktop["Tauri 2 Desktop (macOS)<br/>Physical Notch · Tray · mbot:// Deep Links"]
    Ext["External Clients<br/>:4310/mcp · Feishu Webhook"]
  end

  subgraph Daemon["@multiagent/daemon-server (:4310 · SQLite WAL)"]
    BB["Group Blackboard<br/>L0–L3 · G/W/S/U · A-&lt;n&gt; Affairs"]
    SR["Smart Routes &amp; Quota Pool<br/>Multi-Account · Failover · Catalog"]
    MEM["Three-Tier Memory &amp; Curator<br/>DM / Group / Shared · MEMORY.md"]
    COORD["Coordinators &amp; Platform<br/>Waves · Workflows · Federation · Projects · Routines"]
    COMP["1:1 Companion Session<br/>Zero-Tool Two-Beat Distiller"]
  end

  subgraph Broker["@multiagent/agent-bridge"]
    SRB["Detached SessionRunnerBroker<br/>.mbot/broker.json · Live Replay"]
    META["mbot-runtime codemode Meta-MCP<br/>Static Sandbox VM · Zero Byte-0 Drift"]
  end

  subgraph Harnesses["Pluggable Compute-Lease Harnesses"]
    AGY["Antigravity (agy acp)"]
    CC["Claude Code (claude -p stdio)"]
  end

  Web -->|HTTP + SSE afterSeq + WS PTY| Daemon
  Desktop -->|Auto-Attach / Supervise| Daemon
  Ext -->|JSON-RPC 2.0 / Signed Callbacks| Daemon

  Daemon <-->|Pre/Post-Turn Fail-Open| COMP
  Daemon <-->|JSON-RPC IPC| SRB
  Daemon -->|Expose :4310/mcp/runtime/:token| META
  SRB -->|Spawn / Resume / Steer / Configure| AGY
  SRB -->|Spawn / Resume / Steer / Configure| CC
  AGY -.->|Single Static Tool| META
  CC -.->|Single Static Tool| META
```

---

## Six Flagship Pillars

### 1. Group Blackboard

Every workspace conversation operates over a **4-layer LSM-Tree Group Blackboard** persisted in SQLite WAL (`GroupBlackboardStore`, `GroupAffairsStore`, `EpochStore`) and projected to disk rather than letting raw transcripts bloat model context:

- **L0 — Deterministic Pre-Turn Perception & Trimming**: `shouldBypassL0Perception` dispatches explicit `@partner` commands and `/slash` turns in `< 1ms`; `trimMessageForDistiller` collapses oversized logs/code fences (`> 800` chars) deterministically without dropping head goals or error tails.
- **L1 — Distilled Event Stream (`E-<seq>`)**: Each settled turn appends a structured, provenance-linked entry (`fact`, `inferred_intent`, `ToolFootprintDigest`, `raw_message_id`, `[raw:<n>b]`, `[files:...]`), keeping a hot window of `20` unarchived entries while retaining full cold history in SQLite.
- **L2 — Hierarchical Digests (`G-*` / `W-*` / `S-*` / `U-*`)**: `compactAndLearn` triggers at `BLACKBOARD_HIGH_WATERMARK = 36` (folding `20` oldest entries, keeping `16`) or manually via **Compact & Learn** / `/compact`, upserting patch-based (`ADD` / `SUPERSEDE` / `REVOKE`) **Global (`G-*`)**, **`cwd`-scoped Workspace (`W-*`)**, **Group State (`S-*`)**, and **User Behavior Prior (`U-*`)** digests with zero summary-of-summary drift.
- **L3 — Shared Affairs Bus (`A-<n>`)**: `GroupAffairsStore` and `affair-occ-merge.ts` coordinate structured group affairs (`todo`, `in_progress`, `awaiting_verify`, `done`, `dropped`) using optimistic concurrency control (`revision` CAS), 3-way orthogonal field merging, role write-ownership guards (`Lead`, `Worker`, `Verifier`, `Companion`), deliverable receipts, and orthogonal verification verdicts.
- **Adaptive Context Rollover & `mbot-runtime` `codemode` Meta-MCP**: `resolveEpochRolloverPolicy` tracks real token telemetry (`TurnUsageMetrics.contextWindow` or model-family budgets, capped at 78% hard rollover with 75% async prewarm) and builds an anti-drift 3-layer `EpochHandoffPacket` (L1 verbatim constraints, L2 milestones + up to 8 thread-local recent files, L3 recent turns up to 12,000 chars). Agents query archived entries, search digests, read raw stack traces, and coordinate peers through the single static `codemode` sandbox tool exposed by `mbot-runtime` (`tools.board_page`, `tools.board_search`, `tools.board_raw`, `tools.peer_activity`).

### 2. Multi-Harness Swapping & Smart Routes

MBot treats underlying coding CLIs as **stateless, hot-swappable compute kernels** rather than owners of your conversation:

- **Engine-Decoupled Adapters**: `AgyHarnessAdapter` (`agy acp` with `-32000` Keychain retry, `session/resume -> session/load` recovery, and reverse `AcpPermissionGate`) and `ClaudeCodeHarnessAdapter` (`claude -p --output-format stream-json --input-format stream-json --strict-mcp-config --setting-sources ""`, `can_use_tool` control responses, and live `apply_flag_settings`) expose one uniform `HarnessSessionHandle` interface.
- **Detached `SessionRunnerBroker` Survival**: Live harness child processes live inside `.mbot/broker.json` (`SessionRunnerBrokerServer`), surviving daemon hot restarts, Web UI refreshes, and desktop window closes with monotonic `seq` + `?afterSeq=` SSE replay.
- **Compute-Lease Zero-Host-Bleed**: Partners never inherit ambient `~/.claude/CLAUDE.md`, unmanaged host MCP servers, or global plugins (`inheritCustomizations: false`, `--setting-sources ""`, `--strict-mcp-config`). Only MBot-compiled partner prompts and `mbot-runtime` are mounted.
- **Smart Routes & Multi-Account Quota Pool**: `SmartRouteStore` and `smart-route-resolver.ts` support **`ordered`** (strict tier failover) and **`auto`** scoring presets (**`speed`**, **`balanced`**, **`quality`**) across heterogeneous engines, providers, and credentials. `AgyAccountPool` + `AgyUsageRefresher` track `5h` and `weekly` quotas across isolated Antigravity account slots with staggered `15–50m` serial background refreshes and automatic failover on quota exhaustion or endpoint errors.
- **Live Config & Cross-Harness `/continue`**: Adjust `effort` (`minimal`–`max`) and Claude **`Ultracode`** live mid-session (`session.configure` / `apply_flag_settings`), or invoke cross-harness `/continue` to migrate cleanly between `agy` and `claude-code` without losing blackboard state.

### 3. Persistent Partner Across Harness Swaps

Partners are **first-class, portable identities** independent of whichever CLI executes the next turn:

- **Folder-per-Partner Source Bundles (`partners/<partner-id>/`)**: Each partner declares `manifest.json` (allowlisted `nativeTools`, `skillGrants`, `mcpServers`, `delegatesTo`, default harness/model/route/effort/permission, `mainAgent`/`subagent` roles), pure verbatim `SOUL.md` (never mangled by `systemPrompt.append`), private `mcp.json`, and private `skills/`.
- **Cross-Harness Compilation & Bidirectional Tool Mapping**: `AgyPartnerCompiler` and `ClaudeCodePartnerCompiler` (emitting isolated `.claude-plugin/plugin.json` bundles) compile the exact same partner definition for either harness, translating `nativeTools` bidirectionally via `mapNativeToolName` / `mapNativeToolsForHarness` (auto-attaching `Skill` for Claude Code when skills are granted).
- **Byte-0 Prompt-Cache Boundary (`PROMPT_CACHE_BOUNDARY`)**: Immutable Byte-0 (`SOUL.md` + pinned core skills + 5-line blackboard contract + static `mbot-runtime` schema) never mutates across turns. Dynamic `<group_roster>`, project instructions, memory tails, and net-new `E-<seq>` deltas append strictly after the cache boundary.
- **Seamless Mid-Conversation Switching**: Switching a partner's harness or model mid-chat bumps the capability/session epoch (`EpochStore`), closes the prior lease cleanly, hydrates Turn 0 of the new harness from the `EpochHandoffPacket` + Blackboard snapshot, and resumes append-only delta mode.

### 4. Multi-Layer Group Chat & Workspace Isolation

Multi-partner collaboration stays deterministic, auditable, and interference-free across conversations, threads, and repositories:

- **DM / Group / Topic Partitioning**: Every conversation shares the unified Group model (1-member DMs expand seamlessly into multi-partner Groups via `@mention`). Topic threads (`threadRootId`) isolate `EpochStore`, `ScopedCursorStore`, `PendingQueueStore`, and blackboard visibility: the main timeline sees main entries only, while topics inherit main context plus topic-scoped entries.
- **Non-Leaking Topic Rules & Independent Runtime Overrides**: Automatic topic summaries stay out of shared group digests, while `resolveScopedRuntimeConfig` overlays sparse per-topic model/harness/permission overrides onto the group baseline without rewriting group members.
- **Per-Topic / Per-Partner FIFO & Steer Queues**: `PartnerOrchestrationHub` and `PendingQueueRecovery` enforce single-flight FIFO execution per `(scopeKey, partnerId)` with active-turn `steer()` promotion and SQLite write-through recovery across restarts.
- **Isolated Workspace CWD, `extraDirs` & Git Worktrees**: Conversations can run against a dedicated group workspace directory, inherit project `extraDirs` (`project-runtime-context.ts`), or spin up isolated **Git Worktrees** (`git-worktree-manager.ts`, `.worktreeinclude` copy, `.worktree-keep` protection).
- **Least-Privilege Compilation, Disjoint `writePaths` & Verify Mutex**: Partners receive only their allowlisted tools/skills/MCP grants; Lead-orchestrated worker waves enforce disjoint `writePaths` leases (`dispatch-tools.ts`), `grantPaths` escalation, and a single-repo verification mutex (`acquire_verify_lock`) to prevent build/test contention.

### 5. 1:1 Companion Session

MBot pairs each conversation with a dedicated **1:1 Companion Session** (`CompanionDistillerService`) that maintains situational awareness without interrupting the primary workflow or polluting the main prompt:

- **Zero-Tool, `80K`-Watermark Dedicated Session**: Bound 1:1 per `conversationId` using a lightweight model (`flash_lite` / configured auxiliary or companion model), stripped of all tools/MCPs/skills, serialized on `CompanionSessionQueue`, and self-rotated cleanly at `COMPANION_TOKEN_WATERMARK = 80_000` using only active digests and recent `E-<seq>` entries.
- **Two-Beat Fail-Open Pipeline**:
  - **Beat 1 (Pre-Turn, `2_800ms` fail-open timeout)**: Reads `trimMessageForDistiller(userText)` + active blackboard digests and appends a compact `<companion_brief>` **after** the verbatim user prompt (never rewriting user identifiers or code). Timeout or error immediately falls back to dispatching the raw turn untouched.
  - **Beat 2 (Post-Turn Async)**: After primary turn settlement, digests the reply + `ToolFootprintDigest` into structured `E-<seq>` entries, affair patches, and blackboard signals with zero turn-latency impact.
- **Three-Gate Anti-Recursion**: Top-level HTTP/human turn boundaries + `SessionRole` (`'primary'` only; `'companion_distiller'`, `'subagent'`, `'routine'`, and `'ephemeral'` are skipped) + per-conversation `distill_mode` (`'auto' | 'off'`) guarantee the distiller never triggers itself recursively.
- **Distinct from `/btw` Side Questions**: **`1:1 Companion Session`** runs silently behind the main timeline to enrich context and distill `E-<seq>` events, whereas **`/btw`** (`SideQuestionService`) is an interactive, zero-tool read-only side-channel Q&A drawer supporting up to **12 named side threads** per conversation that read active digests/affairs/recent root messages without ever entering the main conversation history.

### 6. Three-Tier Memory & Automated Memory Curation

Memory in MBot is structured across three explicit isolation tiers with dual SQLite + Markdown durability and zero idle token waste:

- **Three Memory Tiers**:
  1. **Partner DM Private (`dm`)**: Personal preferences, workflows, and decisions private to one partner in 1:1 DMs (`PartnerMemoryStore`).
  2. **Partner Group Private (`group_private`)**: Role-specific lessons private to one partner within a specific group.
  3. **Shared Tiers (`Group S/U`, `Workspace W-*`, `Global G-*`)**: Shared group constraints/priors, `cwd`-keyed workspace invariants, and cross-project global rules.
- **SQLite + Atomic `MEMORY.md` Dual Projection**: `partner-memory-store.ts` and `partner-memory-projection.ts` persist structured records (`preference`, `decision`, `fact`, `workflow`) in SQLite WAL and atomically project human-readable `MEMORY.md` files for inspection in the UI and File Viewer, appending active partner memories safely after `PROMPT_CACHE_BOUNDARY`.
- **Scheme-A Zero-Token-Idle Automated Curation**: `MemoryCurationSeeder` provisions staggered daily script-gated routines (`rtn_mem_group_*`, `rtn_mem_partner_*`) backed by `scripts/memory-curation-check.mjs`. The script checks a deterministic watermark gate at **zero LLM token cost** when nothing new happened; only when uncurated evidence crosses the watermark does it wake the isolated internal `memory-curator` non-member (excluding `ephemeral` and `sourceSynced` sessions) using strictly session-bound `curation_*` tools (`curation_read_delta`, `curation_patch_group_digests`, `curation_patch_partner_memories`, `curation_advance_watermark`)—never shell or outbound comms.

---

## Full Shipped Platform Capabilities

| Domain | Capabilities Shipped |
| :--- | :--- |
| **Multi-Agent Orchestration** | Lead-orchestrated **Waves** (`dispatch_job`, disjoint `writePaths` leases, `ask_lead`/`reply_lead`, `acquire_verify_lock`), **Peer-to-Peer** partner consultation & **Cross-Conversation** DM↔Group bridges (`peer-comms-tools.ts`), structured **Workflows** (`workflow-tools.ts`), and **Spawn-and-Wake** Broker-managed child harnesses (`notifyOnComplete: true`, `15s` spawn dedupe, `45s` re-entrant `wait_harness`, read-only `lo-scout` confinement) |
| **Federation Mesh** | **Ed25519** signed node identity + outbound auto-reconnecting **Peer WebSocket** (`federation/v1`, zero inbound ports on peers), portable **Guest Invite** tokens/URLs, qualified `@partner@node` routing, cross-node permission downgrade guards (`Downgrade-to-Ask` / `Read-Only` / `Trust-Peer`), and zero-trajectory-leak sanitized process summaries |
| **Workspace Projects & Git** | First-class **Projects** registry (`workspace_projects`) with Git URL cloning, 4-stage SSRF-safe auto-icon discovery, project `extraDirs` & post-boundary instructions, **Git Worktree** creation/folding/restore (`.worktreeinclude`, `.worktree-keep`), and **Hidden Git Ref Checkpoints** (`git-ref-checkpoint.ts`, `workspace-snapshot-service.ts`) for safe turn rollback |
| **Tauri 2 Native Desktop** | macOS **MBot.app** (`com.xrsec.mbot`) with daemon/broker auto-attach & supervision, 2-switch quit-persistence (`keep_daemon_alive`, `keep_broker_alive`), close-to-tray + Dock reopen, **macOS system physical notch dynamic island** (`macos_notch.rs`, multi-display, idle/alert/recent panels — macOS native only, no Web notch), native notifications with tiered in-app event tones when OS notifications are unavailable, Core Animation/Metal layer acceleration + `AppNapGuard`, and sanitized **`mbot://` deep links** |
| **Workbench & Mobile Web UX** | **TipTap v3** rich composer with `@mention`, `/slash` commands, multi-tab draft persistence, and inline **`ask_question`** interactive prompts; **SQLite FTS5** cross-conversation & blackboard search (`GET /api/search`); **`HapticLongPress`** + responsive `<= 640px` **Pure-Web Mobile UX**; full **Bilingual i18n** (`en-US` / `zh-CN`) |
| **Routines & Script Routines** | Interval & cron scheduler supporting both **LLM Routines** (targetable to new or bound conversations/topics) and zero-LLM **Script Routines** (`routine-script-runner.ts`) that escalate `<routine_script_alert>` to an LLM only on alert exit codes |
| **Persistent Terminal v2** | Daemon-hosted **`node-pty`** WebSocket terminals (`PtyManager`, `terminal-ws-gateway.ts`) surviving UI reloads, with workspace cwd validation, `safe-rm` guards, and **`xterm.js`** + WebGL/Fit/Search/WebLinks addons |
| **Usage & Telemetry** | **Token Usage Attribution Dashboard** (`GET /api/usage/summary`, `usage-aggregator.ts`) deduplicating cross-transcript records with streak/heatmap/time-series charts and Partner, Subagent, Model, Provider, and Account cost/token breakdowns |
| **File Preview & Open With** | Global **File Previewer** (`GlobalFileViewerHost`) with syntax highlighting, markdown/image/code rendering, line quoting into composer, and loopback-guarded **Open With** native app discovery & launch (`/api/files/open-apps`, `/api/files/open`) |
| **Session Import & External Integrations** | Lock-free **Multi-Source Session Import** across **Antigravity** (5 `~/.gemini/*` variants) and **Claude Code** (`~/.claude/*`) with deterministic `/continue` handoff; static 7-tool **`:4310/mcp` Streamable HTTP** gateway for external clients (`Cursor`, `Claude`, `Codex`, `Pi/Aura`); **one-way Feishu custom Webhook cards** & coalesced task callbacks (`feishu-webhook.ts`, no bidirectional IM) |

---

## Quick Start

All modes run from the repository root and share a single `.mbot/` state directory (`daemon.sqlite`, `broker.json`, `partners/`). Requires **Node.js `>= 22.18.0`** (and **Rust `>= 1.88`** + Xcode Command Line Tools for the macOS Desktop app).

### 1. Desktop App (macOS Tauri 2)

```bash
npm --prefix packages/desktop install   # first-time desktop CLI setup
npm run dev:desktop                     # run Tauri dev app (proxies Vite :15173)
npm run build:desktop                   # build Web UI + emit MBot.app / .dmg
```

### 2. Stable Mode (Daily Use / Agent Self-Hosting)

Recommended for daily work and whenever MBot agents edit this repository's own source files:

```bash
npm run build:ui        # build packages/web-ui/dist once (served on :4310)
npm run start:broker    # optional: pre-start detached SessionRunnerBroker
npm run start:daemon    # persistent API + Web UI on http://127.0.0.1:4310
```

### 3. Dev Mode (HMR & Daemon Auto-Reload)

```bash
npm run dev:broker      # detached SessionRunnerBroker (kept alive across daemon restarts)
npm run dev:daemon      # node --watch auto-reloading daemon on :4310
npm run dev:ui          # Vite HMR dev server on :15173 proxying /api -> :4310
```

Operator lifecycle helpers: `npm run status`, `npm run restart:daemon`, `npm run restart:desktop`, `npm run kill`.

---

## Repository Layout & Verification

| Path | Role |
| :--- | :--- |
| [packages/agent-bridge/](packages/agent-bridge/) | Core bridge library, Folder-per-Partner compilers, `mbot-runtime` `codemode` sandbox, harness adapters (`agy`, `claude-code`), and detached `SessionRunnerBroker` ([README](packages/agent-bridge/README.md)) |
| [packages/daemon-server/](packages/daemon-server/) | Persistent HTTP/SSE daemon (`:4310`), SQLite WAL stores, Group Blackboard & Affairs, Smart Routes, Memory & Companion, Federation, Projects, Terminals, and Routines ([README](packages/daemon-server/README.md)) |
| [packages/web-ui/](packages/web-ui/) | Pure-Web React 19 + Vite workbench with TipTap v3, `xterm.js`, Usage Dashboard, File Previewer, and responsive Mobile UX ([README](packages/web-ui/README.md)) |
| [packages/desktop/](packages/desktop/) | Tauri 2 macOS native desktop shell (`MBot.app`, `com.xrsec.mbot`) with daemon/broker supervision, physical notch dynamic island, and `mbot://` deep links ([README](packages/desktop/README.md)) |
| [partners/](partners/) | Engine-agnostic Folder-per-Partner source bundles (`manifest.json`, `SOUL.md`, `mcp.json`, `skills/`) |
| [skills/mbot-api/](skills/mbot-api/) | External orchestrator skill & shards for direct `:4310/mcp` and `node:http` delegation |
| [.agents/](.agents/) | Compiled workspace partner registry mount (`.agents/agents.json`) |
| [docs/](docs/) | Progressive-disclosure architecture specifications, governance shards, and [docs/intent-blackboard.json](docs/intent-blackboard.json) |
| [tools/](tools/) | Standalone operator CLI utilities (`agy-session-analyzer`, `agy-wrapper`, `gemini-exporter`, `gemini-web`, `mbot-task-reader`) |
| `extensions/` · `archive/` | Git-ignored read-only reference implementations (`extensions/`) and frozen historical generations (`archive/`) |

### Verification Commands

```bash
npm run verify                  # full workspace verification (agent-bridge, daemon-server, web-ui)
npm run verify:serial           # deterministic serial verification pass
npm run audit:arch              # repository architecture & line-budget checks
npm run audit:i18n              # en-US / zh-CN locale parity check
```

---

## Documentation Navigation

- **Agent Operational Charter**: [AGENTS.md](AGENTS.md)
- **Architectural Memory & Wire Truths**: [MEMORY.md](MEMORY.md)
- **Operator Intent Ledger (SSOT)**: [docs/intent-blackboard.json](docs/intent-blackboard.json)
- **Documentation Router & Catalogue**: [docs/INDEX.md](docs/INDEX.md) · [docs/README.md](docs/README.md)
- **Key Architecture Shards**: [Compute-Lease, Blackboard & `codemode` MCP](docs/design/mbot/shards/08-compute-lease-blackboard-and-codemode-mcp.md) · [Companion Distiller, Rolling Epochs & External `:4310/mcp`](docs/design/mbot/shards/09-companion-distiller-rolling-epochs-and-peer-awareness.md)
- **Package Developer Guides**: [`@multiagent/agent-bridge`](packages/agent-bridge/README.md) · [`@multiagent/daemon-server`](packages/daemon-server/README.md) · [`@multiagent/web-ui`](packages/web-ui/README.md) · [`@multiagent/desktop`](packages/desktop/README.md)
