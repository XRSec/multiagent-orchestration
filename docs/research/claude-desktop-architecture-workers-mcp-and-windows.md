---
doc_id: CLAUDE-DESKTOP-ARCH-WORKERS-MCP-WINDOWS
status: CURRENT
version: 1.0.0
last_verified: 2026-12-13
language: en-US
target_app: Claude Desktop v18.19841.1 (Electron / Vite)
---

# Claude Desktop Architecture: 6-Worker Isolation Matrix, Frame Micro-Kernel, Multi-Window Surfaces & Dual-Mode MCP Host

Reverse-engineering audit of `/Applications/Claude.app` (`v18.19841.1`, `app/.vite/build/` and `app/resources/frame/`) covering dedicated `utilityProcess` workers, the Frame/Cowork artifact micro-kernel, specialized auxiliary windows, dual-mode MCP hosts, and a prioritized **MBot P0/P1/P2** selective reuse roadmap.

---

## 1. Six-Worker Isolation Matrix (`.vite/build/*/`)

All six workers use Electron's `utilityProcess` `process.parentPort` handshake (`type: "init"` with transferred `MessagePort` `e.ports[0]`) and deterministic `SIGTERM`/`SIGINT` teardown, keeping CPU/blocking I/O off the Electron main event loop:

| Worker Bundle | Size | IPC / RPC Operations | Architectural Role |
| :--- | :--- | :--- | :--- |
| `heavy-work-worker/heavyWorkWorker.js` | 1,053 KB | `MessagePort` RPC (`handlers`, `isHeavy`) | Offloads heavy JSON/Zod validation, large payload transforms, and CPU-bound parsing. |
| `stall-sampler-worker/stallSamplerWorker.js` | 6.2 KB | `setInterval(poll, pollIntervalMs)` → `stall_capture` | Watchdog sampling main-thread responsiveness; triggers V8 `Profiler.stop` stack capture on event-loop stalls. |
| `file-index-worker/fileIndexWorker.js` | 57.2 KB | `clear`, `set-entries`, `stage-git-listing`, `commit-staged-git`, `discard-staged-git`, `search`, `content-search`, `list` | Incremental workspace file & git-listing index with staged-commit atomicity for `@`-mention & file search. |
| `transcript-search-worker/transcriptSearchWorker.js` | 62.6 KB | `search`, `readTranscript`, `readOlderRows`, `extractInferenceLogIds` | Off-thread full-text transcript search and paginated historical row loading (`olderRows`). |
| `pty-host/ptyHostWorker.js` | 9.7 KB | `spawn`, `write`, `resize`, `kill`, `ping`/`pong`, `shutdown` (`spawn-fallback`) | Crash-isolated PTY host; cleans up all child PTYs on `SIGTERM`/`SIGINT`. |
| `shell-path-worker/shellPathWorker.js` | 16.2 KB | `getEnvironment` → `envResult` / `error` | Asynchronous login-shell `PATH` and environment resolution without blocking app startup. |

---

## 2. Frame / Cowork Micro-Kernel (`resources/frame/` & `coworkArtifact.js`)

Claude Desktop isolates interactive artifacts (`design` canvas, `slides` deck) inside a versioned **Frame micro-kernel**:
- **Runtime & Contracts (`resources/frame/runtime/`)**: Contains `_runtime`, `contracts/`, and `runtime.hash.json` for deterministic asset integrity and capability negotiation (`downloads`, `artifact`, `comments`, `room`, `db`, `assets`, `user`, `paste`).
- **Chunked Shell (`resources/frame/shell/`)**: 45+ Vite-split JS chunks + `assets/` providing a sandboxed viewer/editor shell decoupled from the main `ion-dist` chat bundle.
- **Type Plugins (`resources/frame/types/`)**: Self-contained artifact-type packages (`design/`, `slides/`, `*.artifact.json`) with their own `SKILL.md`, `reference/*.md`, `capture.js`, `export.js`, and `dc-runtime.js`.
- **Cowork Artifact Host (`build/coworkArtifact.js`, 4.1 KB)**: Dedicated renderer preload/bridge enforcing `--cowork-artifact-refuses-files` capability flags and intercepting `drop`/`paste` (`image/*`) across `<iframe|webview>` boundaries.

---

## 3. Multi-Window & Consent Surfaces (`.vite/build/*.js`)

| Bundle | Size | Window / Origin Scope | Purpose |
| :--- | :--- | :--- | :--- |
| `quickWindow.js` | 88.0 KB | `claude.internal.ui` / `app://localhost` | Global Quick Entry floating launcher (`quick_chat` / `quick_task`) with independent React/Sentry isolation. |
| `buddy.js` | 5.3 KB | `claude.buddy` | Lightweight always-available companion window. |
| `computerUseTeach.js` | 1.9 KB | `claude.internal.sableOtter` | Computer Use interactive teaching overlay. |
| `computerUseWatchRecord.js` | 2.9 KB | `claude.internal.computerUse` | Computer Use watch-and-record demonstration capture window. |
| `configTemplateWindow.js` | 6.4 KB | `claude.internal.ui` | Guided configuration template editor window. |
| `localExecConsent.js` | 1.2 KB | `claude.internal.localExecConsent` | Isolated local-execution security consent prompt. |
| `managedConfigSchemas.js` | 456 KB | Main / Policy | Enterprise managed configuration & policy validation schemas. |

---

## 4. Dual-Mode MCP Runtime (`mcp-runtime/`)

Claude Desktop splits MCP hosting into two distinct isolation tiers:
1. **`directMcpHost.js` (631.7 KB)**:
   - Runs as a `utilityProcess` accepting `addServer` messages paired with a dedicated `MessagePort` per MCP server.
   - Implements `StreamableHTTPClientTransport` and `SSEClientTransport` directly in-worker, multiplexing remote MCP calls without spawning a Node subprocess per remote connector.
2. **`nodeHost.js` (17.7 KB)**:
   - Sandboxed local Node host for stdio/local MCP servers (`init` + `MessagePort`).
   - Enforces `self-exec-blocked` guard (preventing recursive app binary execution), `spki` verification hooks, and structured `stdout`/`stderr`/`fatal-error` forwarding.

---

## 5. MBot Selective Reuse Roadmap (`P0` / `P1` / `P2`)

| Priority | Capability | MBot Target Layer | Rationale & Adaptation Notes |
| :--- | :--- | :--- | :--- |
| **P0** | **KV-Cache `{{promptCacheBoundary}}` & Progressive Skill Sharding** | `packages/daemon` prompt builder & `skills/` | Enforce static-prefix vs volatile-tail separation and lazy-loaded `SKILL.md` + `reference/*.md` shards to cut token overhead and maximize prompt cache hits. |
| **P0** | **Collapsed Runtime Status Bar + Top-Right Task Pill** | `packages/web-ui/src/features/chat/{LiveTurnProcessBar.tsx,ConversationHeaderBar.tsx}` | Add `120ms` `--motion-snap` label transitions, gradient-only `3s` shimmer, and `420ms` pill pulse using solid `--bg-elevated` surfaces (zero `backdrop-filter` per `T90-Perf`). |
| **P1** | **`/btw` Dual-Rounded Card Geometry** | `packages/web-ui/src/features/workspace-hub/{WorkspaceHubPane.tsx,RightSidebarBtwTab.tsx}` | Render main chat and `/btw` side pane as sibling `12px` (`--radius-card`) cards with `8px` gap on `--bg-app` canvas. |
| **P1** | **Off-Thread `fileIndex` & `transcriptSearch` Workers + `stallSampler`** | `packages/daemon` (Node >= 22.18 `worker_threads`) | Offload workspace file indexing, transcript full-text search, and event-loop stall sampling from the daemon main loop. |
| **P2** | **Dual-Mode MCP Host (`directMcpHost` vs `nodeHost`) & `localExecConsent`** | `packages/daemon` MCP supervisor & `packages/desktop` (Tauri) | Multiplex remote HTTP/SSE MCP servers in a shared worker while isolating local stdio servers behind `self-exec-blocked` and dedicated consent modals. |
| **P2** | **Quick Entry Window & Frame Micro-Kernel** | `packages/desktop` (Tauri multi-window) | Reuse Tauri secondary window for Quick Entry; defer full Frame artifact micro-kernel until interactive canvas/slides editing is scoped. |
