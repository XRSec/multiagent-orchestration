# MBot

Engine-decoupled **Client + Persistent Daemon** multi-agent orchestration platform targeting **Antigravity (`agy`)** as primary harness and **Claude Code** as secondary harness. **MBot** (`com.xrsec.mbot`) combines Folder-per-Partner capability isolation, detached session event replay, and Orca-style asynchronous delegation queues for a standalone Web and Tauri 2 Desktop shell adapted from Cindy.

## Roadmap

| Phase | Status | Deliverable Scope |
| :--- | :--- | :--- |
| **Phase 1** | `CURRENT` (Delivered) | `@multiagent/agent-bridge` ([packages/agent-bridge/](packages/agent-bridge/)) — Folder-per-Partner compilers, MCP warmup gateway, ACP tool/permission bridge, detached session replay supervisor, and Orca partner queues |
| **Phase 2** | `CURRENT` (Delivered) | `@multiagent/daemon-server` ([packages/daemon-server/](packages/daemon-server/)) — `node:sqlite` WAL persistent HTTP/SSE daemon, isolated topic threads, `@partner-id` group orchestration, cron/interval routines, and full `ClaudeCodeHarnessAdapter` CLI/stdio parity |
| **Phase 3** | `CURRENT` (Delivered) | `@multiagent/web-ui` ([packages/web-ui/](packages/web-ui/)) — Pure-Web React 19 + Vite workbench combining Cindy's macro shell with Antigravity micro-trajectory, isolated topic threads, inline permissions, and routines |
| **Phase 4A** | `CURRENT` (Delivered) | Detached `SessionRunnerBroker` (`.mbot/broker.json`) surviving daemon restarts + lock-free multi-source Antigravity/Claude session import (`/api/imports/{scan,execute}`), trajectory persistence, and deterministic handoff continuation |
| **Phase 4B** | `CURRENT` (Delivered) | Flagship Cindy × Antigravity Web UI overhaul (`SidebarTopNav`, `NewCollaborationHome` + `HeroComposer`, `SessionImportModal`, `ConversationHeaderBar`, historical + live trajectory parity, `PartnerSoulDrawer`, dual-view `RoutinesView`) |
| **Phase 5** | `CURRENT` (Delivered) | Non-destructive `SettingsView` hub + `SidebarFooterBar`, writable Partner CRUD (`/api/partners*`, `PartnerCrudService`, `PartnerEditorDrawer`), `.mbot/settings.json` (`/api/settings`), and `:4310` single-port static SPA hosting (`static-ui-handler.ts`) |
| **Phase 6A** | `CURRENT` (Delivered) | Engine discovery & `agy usage --json` `5h`/`weekly` quotas (`/api/engines/status`), Antigravity OAuth import/reset with `0o600` atomic write + zero-turn ACP verify + rollback, Claude env/JSON & `~/.cc-switch/cc-switch.db` FICLONE import, zero-turn `/api/models/catalog`, and 2-source 5-variant `~/.gemini/*` session import |
| **Phase 6B** | `CURRENT` (Delivered) | Extended `PartnerManifestSchema` defaults, dual-mode (`main-agent` / `custom-partner`) sessions, live `updateSessionConfig` + `session.configure` RPC (`apply_flag_settings` `Ultracode` + AGY `thought_level`), `UnifiedModelSelector`, conversation archive/delete/trash cascade, and universal nullable runtime overrides |
| **Phase 7** | `CURRENT` (Delivered) | Compute-Lease harness kernels (zero host Skill/MCP inheritance), self-owned `.mbot/{skills,mcp.json}` + static `mbot-runtime` `codemode` Meta-MCP (`MbotRuntimeMcpServer`), LSM-Tree Group Blackboard (`GroupBlackboardStore`, L0 `perception-distiller`, `compactAndLearn`, `20`-item hot window + self-paging), Two-Surface Group-centric UI (`GroupBlackboardDrawer` + `CapabilitiesHubSection`), and SSE/Broker auto-reconnect + Engine cache & Claude catalog ([Shard 08](docs/design/mbot/shards/08-compute-lease-blackboard-and-codemode-mcp.md)) |
| **Phase 8 & T13–T20** | `CURRENT` (Delivered) | `CompanionDistillerService` + `250K` rolling `EpochStore` + `peer_activity` ([Shard 09](docs/design/mbot/shards/09-companion-distiller-rolling-epochs-and-peer-awareness.md)), Broker-managed child harnesses + `Spawn-and-Wake` (`notifyOnComplete: true`) & `45s` re-entrant `wait_harness`, `:4310/mcp` external MCP + `/mcp/runtime/:token` lazy hot-restart rebind, Default-Closed HTTP caller identity (`api` default off vs Web `human` takeover), tiered idle session reclamation (`IdleReleaseWatcher`), `PendingQueueRecovery` SQLite write-through, and bundled partner templates (`BundledPartnerSeeder`) |
| **T21–T24 & Direct Pi MCP** | `CURRENT` (Delivered) | `65_000ms` `mbot-runtime` `codemode` timeout + `15s` duplicate-spawn dedupe (`managed-harness-dedupe.ts`) + `cli.ts` exit guard (T21); workspace-partitioned `W-*` Group Blackboard (`workspace-scope-helper.ts`), deterministic no-LLM Script Routines (`routine-script-runner.ts`), and scoped read-only `lo-scout` CLI (`readonly-cli.ts`, `scout-readonly-binding.ts`) (T22); plain-HTTP clipboard/polyfill (`clipboard.ts`, `insecureContextPolyfill.ts`), `<= 640px` Paseo/Cindy-aligned mobile UI overhaul, and resilient `composerDraftPersistence.ts` (T23); 7-tool `:4310/mcp` with `mbot-mcp-projection.ts` compact projection & short-prefix IDs, native Pi `tools.mcp__mbot__*` zero-hop integration (`~/.pi/agent/mcp.json`), and `tools/mbot-task-reader/cli.mjs` (`573/573` workspace tests verified `2026-12-07`) |
| **T25–T61 & MBot Desktop** | `CURRENT` (Delivered) | Native Tauri 2 desktop shell **MBot** (`com.xrsec.mbot`, [packages/desktop/](packages/desktop/)) with 2-switch quit-persistence (`keep_daemon_alive` + `keep_broker_alive`), Paseo-style `守护进程` settings page, Cindy × T3 Code `使用情况` Token Usage Dashboard with Partner & Subagent attribution, `120K`/`160K` real-token epoch rollover + Neon Direct-First orchestration, bulletproof timeout-guarded SSE reconnect + per-frame `sseDeltaBatcher`, and cross-platform 60fps + Apple-native Core Animation/Metal GPU rendering acceleration |

## Repository Layout

| Path | Role |
| :--- | :--- |
| [packages/agent-bridge/](packages/agent-bridge/) | Core bridge library and `SessionRunnerBroker` (`@multiagent/agent-bridge`) |
| [packages/daemon-server/](packages/daemon-server/) | Persistent HTTP/SSE daemon, `node:sqlite` store, multi-source imports, coordinator, and scheduler (`@multiagent/daemon-server`) |
| [packages/web-ui/](packages/web-ui/) | Pure-Web Vite + React 19 Cindy × Antigravity workbench (`@multiagent/web-ui`) |
| [packages/desktop/](packages/desktop/) | Tauri 2 native desktop shell **MBot** (`com.xrsec.mbot`) with daemon/broker supervisor, tray, and Apple-native Core Animation/Metal acceleration |
| [partners/](partners/) | Engine-agnostic Folder-per-Partner source bundles (`manifest.json`, `SOUL.md`, `mcp.json`, `skills/`) |
| [skills/mbot-api/](skills/mbot-api/) | External orchestrator skill & shards for direct Pi `mcp__mbot__*` and `@Aura` `node:http` delegation |
| [.agents/](.agents/) | Compiled partner registry mount (`.agents/agents.json` only; legacy `.agents/agents/lead-orchestrator.md` removed) |
| [docs/](docs/) | Progressive-disclosure architecture specs, governance shards, and [docs/intent-blackboard.json](docs/intent-blackboard.json) |
| [tools/](tools/) | Standalone operator CLI utilities (`agy-session-analyzer`, `agy-wrapper`, `gemini-exporter`, `gemini-web`, `mbot-task-reader`) |
| `extensions/` | Git-ignored external reference implementations (`agy-bot`, `orca`, `t3code`, `maka`, `Alma`) |
| [archive/](archive/) | Archived legacy generations (`archive/paseo/`, `archive/claude-code-mod/`) |

## Quick Start & Verification

Both startup modes run from the repository root and share the single root `.mbot/` state directory (`daemon.sqlite`, `broker.json`, `partners/`).

### 1. Normal / Stable Mode (No Watch Reload)

Recommended for daily use and whenever MBot agents edit this repository's own source files:

```bash
npm run build:ui        # build packages/web-ui/dist once (served on :4310)
npm run start:broker    # optional: pre-start detached SessionRunnerBroker
npm run start:daemon    # persistent API + Web UI on http://127.0.0.1:4310 (no auto-restart)
```

### 2. Dev Mode (Auto-Reload / HMR)

Recommended when actively developing daemon endpoints or Web UI components:

```bash
npm run dev:broker      # detached SessionRunnerBroker (keep running across daemon restarts)
npm run dev:daemon      # node --watch auto-reloading daemon on :4310
npm run dev:ui          # Vite HMR dev server on :15173 proxying /api -> :4310
```

### 3. Verification

```bash
npm run verify
agy plugin validate <compiled-plugin-dir> --strict
```

## Navigation

- **Agent Operational Charter**: [AGENTS.md](AGENTS.md)
- **Architectural Memory & Wire Truths**: [MEMORY.md](MEMORY.md)
- **Operator Intent Ledger (SSOT)**: [docs/intent-blackboard.json](docs/intent-blackboard.json)
- **Documentation Router & Catalogue**: [docs/INDEX.md](docs/INDEX.md) · [docs/README.md](docs/README.md)
