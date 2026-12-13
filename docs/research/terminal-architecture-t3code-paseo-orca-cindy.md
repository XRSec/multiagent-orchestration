---
doc_id: RESEARCH-TERMINAL-ARCHITECTURE-PEER-BENCHMARK
status: CURRENT
version: 1.0.0
last_verified: 2026-12-12
language: en-US
track: T101
affair: A-51
---

# Comparative Terminal Architecture Research (`t3code`, `paseo`, `orca`, `cindy`) & MBot Phase 2 Blueprint

- **Track / Affair**: `T101` (Phase 1 — Research & Architecture Freeze) / `A-51`
- **Scope**: Primary-source comparative engineering study of integrated terminal stacks across four peer AI-coding workbenches, audited against **MBot**'s multi-surface topology (Web + macOS Tauri `WKWebView` + Windows/Linux + Remote LAN/Tailscale/FRP + Android Web) and **T90-Perf** / **T80** invariants, concluding with a Phase 2 implementation blueprint.

## 0. Inspected Primary Sources & Commit Anchors

Every claim below is anchored to files directly inspected at these exact revisions (Cindy paths are written relative to `<cindy-repo>` per D7):

| Project | Repository / Checkout | Inspected Revision (Commit SHA) | Core Inspected Entrypoints |
| --- | --- | --- | --- |
| **`t3code`** | `pingdotgg/t3code` | `54dce92b45ea3952aa684f254f12867ef0781a95` | `apps/server/src/terminal/{Manager,NodePtyAdapter,OutputProtocol}.ts`, `packages/contracts/src/terminal.ts`, `apps/web/src/terminal/ghostty/{README.md,renderer.ts,surface.ts}`, `apps/web/src/components/ThreadTerminalDrawer.tsx`, `apps/web/src/components/chat/ComposerPendingTerminalContexts.tsx`, `apps/server/src/auth/{RpcAuthorization,http}.ts`, `apps/mobile-nitro/Modules/T3Terminal/...` |
| **`paseo`** | `getpaseo/paseo` (`remotes/paseo/main`) | `c853f98b906523328de1af2a96932cba565077f5` (upstream `main`: `cd1dd0e2ce6e29ae9924d9070882745a78ecadc4`) | `docs/terminal-{worker,rendering,performance}.md`, `packages/server/src/terminal/{terminal,terminal-output-coalescer,terminal-session-controller,terminal-size-ownership}.ts`, `packages/app/src/terminal/runtime/{terminal-emulator-runtime,terminal-virtual-keyboard}.ts`, `packages/app/src/terminal/local-links/terminal-local-link-provider.ts`, `packages/app/src/components/{terminal-pane,terminal-emulator}.tsx`, `packages/server/src/server/websocket-server.ts` |
| **`orca`** | `stablyai/orca` | `3e8557ae9076cad5befee15133af9894bf049a85` | `native/orca-terminal-host/{Cargo.toml,README.md,src/{wire,pty_session,unix_pty,windows_conpty,server}.rs}`, `src/main/daemon/providers/adapter/daemon-pty-adapter.ts`, `src/renderer/src/lib/pane-manager/terminal-rendering/{pane-webgl-renderer,hidden-worktree-webgl-budget,terminal-hidden-dom-renderer}.ts`, `src/renderer/src/components/terminal-pane/pty-connection/output/write-pty-output-to-xterm.ts`, `src/renderer/src/components/floating-terminal/FloatingTerminalPanel.tsx`, `mobile/scripts/build-terminal-webview-engine.mjs`, `mobile/app/terminal-keys.tsx`, `docs/site/content/docs/terminal.mdx` |
| **`cindy`** | `<cindy-repo>` | `8c7e47c7e1eedf0643214ce22dc1e4a1536df0ed` | `<cindy-repo>/apps/desktop/src/main/terminal/{ptyManager,ptyFactory,shellResolver,hostTerminalService,terminalService.desktop,terminalToolAccess}.ts`, `<cindy-repo>/apps/desktop/src/main/maker-ipc/terminal-handlers.ts`, `<cindy-repo>/apps/desktop/src/shared/terminal-bridge.ts`, `<cindy-repo>/apps/desktop/src/renderer/features/right-sidebar/plugins/terminal/{index.tsx,TerminalTabBody.tsx,lib/{xtermPool,xtermEntries,terminalFont,terminalCanvasColors}.ts}` |

---

## 1. Executive Matrix Across 6 Architectural Dimensions

| Dimension | `t3code` | `paseo` | `orca` | `cindy` |
| --- | --- | --- | --- | --- |
| **1. PTY Runtime & Ownership** | In-server `node-pty` (`Manager.ts`, `patches/node-pty@1.2.0-beta.15.patch`), retained across UI reconnects; dies on server restart. | Detached `terminal-worker` child re-parented to `init` (`node-pty` + headless `@xterm/xterm`); outlives daemon restarts/upgrades. | Native Rust `orca-terminal-host` (raw `libc::openpty`/`fork` Unix + direct `CreatePseudoConsole` / `conpty.dll` Windows) with `node-pty` fallback; live daemon handover (`prepareHandover`). | Electron main `PtyManager` + `HostTerminalService` (`node-pty` via `createRequire`); bound to `WebContents` owner with `resolveFallbackOwner` transfer. |
| **2. Transport, Coalescing & Replay** | Effect RPC over WS (`OutputProtocol.ts`): 10 ms coalescing, 8-chunk / 64 KiB Ack window, 8 MiB queue, `retainTerminalSnapshotHistory` cut. | 5 ms leading+trailing `TerminalOutputCoalescer` (worker + daemon), binary WS frames, chunked `@xterm/addon-serialize` + input-mode replay, 4 MiB backpressure snapshot catch-up. | `pty-bridge-v1` framed UDS/Named Pipe (`[u32 len][u8 kind]`), `fg_pgid`-fenced writes, 16 MiB write queue + reader `pause`/`resume`; checkpointed history logs. | Electron IPC (`TERMINAL_INVOKE` / `TERMINAL_PUSH` string chunks); microtask input batching; UI is push-only (no server replay), agent tools get 256 KiB ring + `read(cursor)`. |
| **3. Frontend Renderer & WKWebView Safety** | **Custom `libghostty-vt` WASM + Canvas 2D** (`renderer.ts`, `surface.ts`). **0 WebGL contexts**, bundled Nerd Font symbols. | `@xterm/xterm` 6 + `WebglAddon` (per-pane rAF attach, `onContextLoss` DOM fallback) + `UnicodeGraphemesAddon` on Web; CoreText/Canvas on native mobile. | Patched `@xterm/xterm` 6.1 + `WebglAddon` 0.20 with `hidden-worktree-webgl-budget.ts` (30 s release) & `terminal-hidden-dom-renderer.ts` (detaches 793 CSS rules). | `@xterm/xterm` `^5.5.0` **DOM renderer only** + `FitAddon` + `WebLinksAddon` + `SerializeAddon` snapshots in `xtermPool.ts`. **Note**: overlays use `backdrop-blur`. |
| **4. Workspace UX & Agent Synergy** | Bottom `ThreadTerminalDrawer.tsx` per thread, split panes, `file:line` click (`terminal-links.ts`), "Add to chat" (`chat/ComposerPendingTerminalContexts.tsx`). | Workspace dock/pane + retained LRU panels, local file links, file drop/image paste, `claim`/`update` resize ownership. | Tabbed/split panes + `FloatingTerminalPanel.tsx`, link action popovers, "Copy Context" (`TerminalContextMenu.tsx`), Kitty/Sixel images, agent status in tab title. | Right Sidebar `'terminal'` plugin tab + detachable child window (`xtermEntries.ts` `markPtyDetached`); no "Send to Composer" or `file:line` viewer bridge yet. |
| **5. Remote Access & Android Mobile** | Full remote WS RPC with scoped tokens (`AuthTerminalReadScope` / `OperateScope`, DPoP); native mobile `libghostty-vt` + `TerminalAccessoryBar.swift` / Android `TerminalCanvasView.kt`. | Full remote WS + E2E encrypted relay (`encrypted-channel.ts`); native Android/iOS `PaseoTerminal` + CJK IME `resolveCompositionEdit` + `TERMINAL_VIRTUAL_KEYBOARD_ROWS`. | Paired web client + mobile `orca-mobile-web-shell` (esbuild `@xterm/xterm` `chrome74` bundle + `terminal-keys.tsx`); remote clients blocked from ending local desktop PTYs. | **Local-only** (`RemoteTerminalUnavailable` when `remoteHostId !== null`, `REMOTE_TERMINAL_UNSUPPORTED` in `terminalToolAccess.ts`). Zero mobile support. |
| **6. Security & Cleanup** | Strict WS RPC scope gate (`RpcAuthorization.ts`), `TERMINAL_ENV_BLOCKLIST` strips `TMUX`/`ELECTRON_*`, `T3CODE_TERMINAL_SHELL`, idle retention cap (128). | `0700` dir / `0600` worker socket + random `hello` secret, `terminal-worker-reaper.ts` `ps` birth-time verification, WS bearer/subprotocol auth. | `0600` UDS + `getpeereid`/`SO_PEERCRED` + constant-time token file, Windows SID-DACL Named Pipe + Job Object kill-on-close, `fg_pgid`-fenced writes. | `HostTerminalScope.assertCurrent()` revision checks, `ENV_KEYS_TO_STRIP` removes `TERM_PROGRAM`/`VSCODE_*`/`GIT_ASKPASS`, per-owner job limit (10 active / 100 settled). |

---

## 2. Deep-Dive Comparative Analysis (6 Dimensions)

### 2.1 PTY Runtime & Process Lifecycle

1. **Process Topology (`node-pty` in-process vs detached worker vs Rust PTY host)**:
   - **`t3code`** embeds `node-pty` (`patches/node-pty@1.2.0-beta.15.patch`) inside `apps/server/src/terminal/Manager.ts` via `NodePtyAdapter.ts`. `NodePtyAdapter.ts` repairs non-Windows `spawn-helper` permissions (`0o755`) once before spawn, awaits Windows `ready_datapipe` on `process._socket` for valid ConPTY PIDs, cancels stuck Windows startups via `_agent.kill()`, and rewrites ConPTY's initial `CSI 2 J` to `CSI 22 J` so restored history is not wiped. Environment hygiene (`TERMINAL_ENV_BLOCKLIST`) strips `PORT`, `ELECTRON_RUN_AS_NODE`, `TMUX*`, `STY`, `ZELLIJ*`, and `Manager.ts` launches `fish` with `no-query-term` to prevent startup hangs. Subprocesses are polled via `ps` / WMI (`1s`–`60s` backoff) for activity/idle detection.
   - **`paseo`** isolates all PTYs in a detached `terminal-worker` Node process launched by `terminal-worker-process.ts --launch` and immediately re-parented to `init` (`docs/terminal-worker.md`). Because Paseo's supervisor uses `tree-kill` on daemon restarts/upgrades, keeping PTYs out of the daemon's process tree allows terminal sessions to survive daemon crashes and upgrades. Workers run from a version-hashed copy (`$PASEO_HOME/terminal-worker/<version>-<hash>/`) so npm/desktop upgrades never pull `spawn-helper` out from under a live worker. Headless `@xterm/xterm` (`10,000` history rows) lives inside the worker itself.
   - **`orca`** splits the stack cleanly (`native/orca-terminal-host/README.md`, `Cargo.toml`): a thin Rust binary `orca-terminal-host` owns OS PTYs (raw async-signal-safe `libc::openpty` + `fork()` in `src/unix_pty.rs` with `IUTF8` and logical `PWD`, explicitly replacing `portable-pty` to avoid post-fork heap allocation deadlocks under musl `mallocng`; and bundled `conpty.dll` / fallback `kernel32.dll` `CreatePseudoConsole` with `dwFlags = 0` and kill-on-close Win32 Job Objects in `src/windows_conpty.rs`), while TypeScript `DaemonServer` (`src/main/daemon/`) retains VT emulation, scrollback, and checkpoints. `orca-terminal-host` supports live daemon handover (`prepareHandover` + `hello { claimController: true, startBuffered: true }` + `resumeStream`) with a 4 MiB/PTY handover buffer (`MAX_RECONNECT_BUFFER_BYTES` in `src/server.rs`) so daemon upgrades preserve live PTYs without `SCM_RIGHTS` FD passing. Node servers can fall back to `node-pty` (`ORCA_USE_RUST_PTY_HOST=0`).
   - **`cindy`** hosts `PtyManager` inside the Electron main process (`<cindy-repo>/apps/desktop/src/main/terminal/ptyManager.ts`), loading `node-pty` via `createRequire(import.meta.url)` (`ptyFactory.ts`). Interactive tabs share the same `PtyManager` as `HostTerminalService` (`hostTerminalService.ts`, used by MCP/agent jobs with `retainOutput: true`). `shellResolver.ts` resolves `$SHELL` on POSIX (`/bin/zsh` -> `/bin/bash` -> `/bin/sh`) and `pwsh.exe` -> `powershell.exe` -> `COMSPEC` -> `cmd.exe` + Git Bash (`--login -i`) + WindowsApps `AppExecLink` on Windows. `ensureMacTerminalUtf8Locale()` sets `LC_CTYPE=UTF-8` when Finder/Dock launches inherit `C`/`POSIX`, and `ENV_KEYS_TO_STRIP` strips `TERMINFO*`, `TERM_PROGRAM*`, `ITERM_*`, `VSCODE_*`, and `GIT_ASKPASS` while preserving `COLORTERM=truecolor`.
2. **Takeaway for MBot**: MBot's `daemon-server` is already a standalone Node >= 22.18 ESM process supervised by Tauri (`daemon_supervisor.rs`) and accessible over HTTP/SSE. Embedding `node-pty` directly inside `daemon-server` (MVP, mirroring `t3code`'s `NodePtyAdapter` + `cindy`'s `PtyManager`/`shellResolver`) gives MBot full multi-surface reach (macOS Tauri, Windows, Linux, Web, Android) with zero Rust cross-compile overhead in MVP; a detached Node `terminal-worker` (Paseo pattern) can be extracted cleanly in v2 behind the same `TerminalManager` interface if daemon-restart PTY survival is desired.

### 2.2 Transport Protocol, Backpressure & Reconnect Replay

- **`t3code` (`OutputProtocol.ts`, `packages/contracts/src/terminal.ts`)**: Streams `TerminalAttachStreamEvent` over Effect RPC WebSocket. `terminalOutputStream` uses a `10 ms` coalescing window (`OUTPUT_WINDOW_NANOS = 10_000_000n`) that flushes immediately on lifecycle events or `>= 64 KiB` (`MAX_PENDING_BYTES`), and `withOutputWindow` applies a byte-windowed `Ack` gate (`MAX_PENDING_CHUNKS = 8`, `MAX_PENDING_BYTES = 64 KiB`). If a slow viewer overflows `MAX_QUEUED_OUTPUT` (`8 MiB`), the stream tears down and triggers `resync` with a fresh snapshot. To avoid corrupting multi-byte UTF-8 or ANSI escape sequences when truncating history to `512 KiB` (`DEFAULT_MAX_TERMINAL_BUFFER_BYTES`), `retainTerminalSnapshotHistory()` tracks `libghostty-vt` parser states (`SEQUENCE_CSI`, `SEQUENCE_OSC`, etc.) and emits `historySequenceState` so the client safely skips partial cut sequences.
- **`paseo` (`terminal-output-coalescer.ts`, `terminal-session-controller.ts`, `docs/terminal-performance.md`)**: Uses a **leading+trailing edge** `5 ms` `TerminalOutputCoalescer` at two hops (worker -> daemon, daemon -> client), ensuring interactive keystroke echo has `~0 ms` coalescing delay while sustained bursts collapse into 5 ms frames (benchmarked at `p50 ~2.3 ms` echo, `2 MB` burst with `0` snapshots). Client transport uses **binary WebSocket frames** (2-byte header + raw UTF-8 bytes) to eliminate JSON/base64 overhead. Replay uses `@xterm/addon-serialize` in `64 KiB` chunks plus `TerminalInputModeTracker` (preserving Kitty keyboard, Win32 input, and SGR mouse encoding). When a slow client queues `> 4 MiB` after `256 KiB` of output (`getClientBufferedAmount`), Paseo triggers a bounded 500-row snapshot catch-up (with a 64 MiB physical disconnect ceiling). Size synchronization uses a daemon-owned `claim` / `update` claimant model (`terminal-size-ownership.ts`) so an idle phone never shrinks a desktop split pane.
- **`orca` (`wire.rs`, `pty_session.rs`, `write-pty-output-to-xterm.ts`)**: `pty-bridge-v1` uses `[u32 BE len][u8 kind][payload]` (16 MiB max frame) with binary `CMD_WRITE` (`0x02`), `CMD_FENCED_WRITE` (`0x03` carrying `expected_fg_pgid`), and `EVT_DATA` (`0x82` carrying `fg_pgid`). The Rust writer thread holds a 16 MiB bounded write queue against an `O_NONBLOCK` Unix PTY master so `Ctrl-S`/XOFF or `SIGSTOP` children cannot wedge the host, while `pause`/`resume` halts PTY reads under backpressure. Frontend output scheduling inspects DEC 2026 synchronized-output markers (`scanSynchronizedOutput`) and delivery credits (`terminal-delivery-credit.ts`) to prevent torn frames on Windows ConPTY and UI stalls.
- **`cindy` (`ptyManager.ts`, `terminal-handlers.ts`, `xtermPool.ts`)**: Renderer sends keystrokes via Electron IPC `invoke`, batched at microtask granularity (`queueMicrotask` in `ptyManager.ts`) to collapse paste bursts into one `pty.write()`. PTY output is pushed via `webContents.send(TERMINAL_PUSH.DATA, { id, chunk })` with **no** output coalescing, **no** backpressure credit, and **no** UI replay buffer (re-attaching moves `owner` to the new `WebContents`, while exited hidden tabs rely on renderer-side `SerializeAddon` `Uint8Array` snapshots in `xtermEntries.ts`). Only agent-owned jobs (`retainOutput: true`) populate a 256 KiB chunk ring (`16 KiB` settled) read via non-consuming `cursor`.
- **Takeaway for MBot**: Cindy's push-only IPC fails for MBot because MBot serves Web/remote/mobile clients over HTTP/WS where sockets disconnect and `WKWebView` throttles background tabs. Adopting **binary/framed WebSocket `/api/terminals/:id/ws`** with **Paseo's 5 ms leading+trailing `TerminalOutputCoalescer`** + **Orca/Paseo's bounded ring/snapshot catch-up** + **t3code's escape-sequence-safe truncation (or headless xterm serializer)** gives MBot burst resilience without WKWebView main-thread freezes.

### 2.3 Frontend Renderer & macOS WKWebView Performance (T90-Perf Audit)

MBot's macOS desktop shell runs inside **Tauri 2 `WKWebView`** (`packages/desktop/src-tauri`), governed by strict **T90-Perf** invariants:
- **WebGL context ceiling (`<= 16` contexts per page)** — exceeding it triggers silent `webglcontextlost` and blank canvases in WebKit;
- **Zero `backdrop-filter: blur()`** — causes severe GPU compositing stalls in `WKWebView`;
- **Visibility-aware pause** — hidden tabs must not churn DOM/Canvas/rAF loops.

Auditing all 4 peers against these rules reveals stark differences:

1. **`t3code` (`apps/web/src/terminal/ghostty/{core,renderer,surface}.ts`)**: Replaced `xterm.js` entirely with **`libghostty-vt` WASM + Canvas 2D** (`CanvasRenderingContext2D`). It draws cell backgrounds, text style runs, and Powerline glyphs vectors directly onto a 2D canvas (`renderer.ts`) and lazily loads a vendored `SymbolsNerdFontMono-Regular.woff2`. **WKWebView impact**: `0` WebGL contexts regardless of open terminal count; zero `webglcontextlost` failure mode. Trade-off: requires maintaining a custom Zig/WASM build pipeline (`build-libghostty-wasm.sh`) and re-implementing selection, IME, link hit-testing, and accessibility in `surface.ts`.
2. **`paseo` (`terminal-emulator-runtime.ts`)**: Uses `@xterm/xterm` 6 with `WebglAddon` attached inside `requestAnimationFrame`, `onContextLoss` disposing `webglAddon` to fall back to DOM, plus `UnicodeGraphemesAddon` (`0.5.0-beta.330+`), `ImageAddon`, `SearchAddon`, and `LigaturesAddon`. It disables `xterm`'s built-in protocol query replies in the browser (`registerProtocolQuerySuppression`) because replies run synchronously on the daemon. **WKWebView audit**: Retains live mounted terminals in the focused workspace; if a user opens >16 terminals simultaneously without a WebGL pool cap, WebKit will drop older WebGL contexts.
3. **`orca` (`pane-webgl-renderer.ts`, `hidden-worktree-webgl-budget.ts`, `terminal-hidden-dom-renderer.ts`)**: Runs heavily patched `@xterm/xterm` (`6.1.0-beta.340`) + `@xterm/addon-webgl` (`0.20.0-beta.333`). Crucially, Orca engineered explicit WebGL resource budgeting:
   - `hidden-worktree-webgl-budget.ts` marks non-prewarmed hidden worktree panes releasable so their WebGL drawing buffers/contexts release (`WEBGL_lose_context`) after 30 s (`HIDDEN_WEBGL_CANVAS_RELEASE_DELAY_MS`) and restore synchronously in `ResizeObserver` on reveal;
   - `terminal-hidden-dom-renderer.ts` detaches xterm's DOM renderer (`_renderService.setRenderer(undefined)`) on hidden DOM panes so hidden tabs do not keep `3 <style>` tags / `793` CSS rules per pane in the document!
4. **`cindy` (`xtermPool.ts`, `TerminalTabBody.tsx`)**: Uses `@xterm/xterm` `^5.5.0` **DOM renderer only** (no `WebglAddon` dependency in `<cindy-repo>/apps/desktop/package.json`). Uses `createTerminalFontController()` (`document.fonts.load` before `fitAddon.fit()`), `SerializeAddon` snapshots for exited hidden tabs, and `display: none` keep-alive for active tabs. **T90-Perf Violation Found**: `<cindy-repo>/apps/desktop/src/renderer/features/right-sidebar/plugins/terminal/TerminalTabBody.tsx` lines `425` and `457` apply Tailwind `backdrop-blur` (`backdrop-filter: blur(...)`) on `ExitedOverlay` and `ErrorOverlay` — **MBot must NOT port `backdrop-blur`**, using opaque/solid `var(--...)` surfaces instead.

**MBot Verdict**: `@xterm/xterm` + `@xterm/addon-fit` + `@xterm/addon-web-links` + `@xterm/addon-search` + **`WebglAddon` behind an explicit LRU WebGL Context Pool (`MAX_ACTIVE_WEBGL_CONTEXTS = 2`, active tab + optional MRU neighbor)** with automatic DOM fallback (`onContextLoss`) and visibility pause gives MBot native-grade 60fps scrolling on active terminals, zero `>16` WebGL exhaustion in `WKWebView`, zero WASM maintenance burden, and 100% T90-Perf compliance.

### 2.4 Workspace UX & Agent Synergy

- **Layout Placement Comparison**:
  - `t3code`: Per-thread collapsible bottom drawer (`ThreadTerminalDrawer.tsx`) with horizontal/vertical splits (`MAX_TERMINALS_PER_GROUP`), keeping the chat timeline visible above — but steals vertical chat height and fights the overlay composer (`resolveTerminalDrawerMaxHeight` must subtract header + composer heights).
  - `orca`: Full workspace tabs/splits + optional `FloatingTerminalPanel.tsx` overlay.
  - `cindy` & **MBot**: MBot already possesses a unified, resizable (`360..680px`), maximizable right-sidebar shell (`packages/web-ui/src/features/workspace-hub/WorkspaceHubPane.tsx`) hosting keep-alive tabs (`files`, `diff`, `tasks`, `blackboard`, `thread`, `expert`, `btw`) via `RightSidebarTabBar.tsx`. Adding `'terminal'` as a first-class keep-alive tab inside `WorkspaceHubPane` (with an internal multi-shell tab strip + `最大化` toggle!) requires zero chat-column height compromise, integrates naturally with `diff`/`files`/`btw`, and reuses `WorkspaceHubPane`'s `display: active ? 'flex' : 'none'` keep-alive lifecycle.
- **`cwd` & Multi-Repo (`extraDirs`) Resolution**:
  - In MBot conversations/groups, `conv.meta?.extraDirs` may list multiple repositories (`GlobalFileViewerHost.tsx` lines `69-72`, `94-97`). Default new terminal `cwd` should resolve as `conv.meta?.extraDirs?.[0] ?? conv.cwd`, and when `extraDirs.length > 1` (or `conv.cwd` differs), the terminal `+` menu / toolbar should offer a compact repo `cwd` selector (matching `RightSidebarDiffTab.tsx`'s multi-repo picker).
- **Agent Collaboration Affordances**:
  - **Send Terminal Output to Composer or `/btw`**: Mirroring `t3code`'s `terminalContextMenuItems` (`add-to-chat` in `ThreadTerminalDrawer.tsx` + `apps/web/src/components/chat/ComposerPendingTerminalContexts.tsx`) and MBot's existing `SelectionQuoteToolbar.tsx` / `selectionQuoteModel.ts` / `btwStore.ts`, selecting text in xterm surfaces a compact floating/context action: **"发送至输入框"** (calls `appendQuotedSnippetToDraft(currentDraft, quoteText)` + `daemonStore.setDraft(...)` with `[Terminal · lines N-M]`) and **"侧边追问 (/btw)"** (calls `stageSideQuestionQuote(conversationId, quoteText)` in `btwStore.ts:168` and switches `WorkspaceHubPane` to `'btw'`).
  - **Clickable `file:line:col` -> `GlobalFileViewerHost`**: Following `t3code`'s `terminal-links.ts` (handling `path/file.ts:42:5`, Python `", line N"`, TS `(line,col)`) and `paseo`'s `createTerminalLocalFileLinkProvider`, register a custom xterm `ILinkProvider` that resolves paths against `terminal.cwd` + `conv.meta?.extraDirs` and calls `openFileViewer({ filePath, cwd, conversationId, initialLine })` in `packages/web-ui/src/features/file-viewer/fileViewerStore.ts:59-75`.

### 2.5 Remote Access & Android Mobile Support

- **`t3code`**: Exposes terminal RPCs (`terminal.open/attach/write/resize/close`) over the same authenticated WebSocket as orchestration, guarded per-method by `RPC_REQUIRED_SCOPES` (`AuthTerminalReadScope`, `AuthTerminalOperateScope` in `apps/server/src/auth/RpcAuthorization.ts`) with pairing grants and DPoP/session cookies (`apps/server/src/auth/http.ts`). On iOS/Android, `apps/mobile-nitro` uses native `libghostty-vt` plus `apps/mobile-nitro/Modules/T3Terminal/core/TerminalAccessoryBar.swift` (`Esc`, `Tab`, `Ctrl`, `Alt`, arrows, paste, dismiss) and `apps/mobile-nitro/Modules/T3Terminal/android/.../TerminalCanvasView.kt`.
- **`paseo`**: Authenticates WS connections via Bearer / WS subprotocol (`packages/server/src/server/websocket-server.ts` -> `auth.ts`) and host allowlists (`hostnames.ts`), plus end-to-end encrypted relay (`packages/relay/src/encrypted-channel.ts`). On mobile, `terminal-virtual-keyboard.ts` renders an adaptive extra-keys bar (`Esc`, `Tab`, sticky `Ctrl`/`Shift`/`Alt` modifiers, arrows, `Enter`, `Paste`, `KeyboardToggle`) in 2-row, 3-column (`<300px`), or 1-row (`>=660px`) layouts, and `terminal-input.native.tsx` handles CJK IME composition (`resolveCompositionEdit`).
- **`orca`**: Supports paired remote Web clients + mobile WebView (`orca-mobile-web-shell`), bundling esbuild `@xterm/xterm` for `chrome74` with `WeakRef`/`structuredClone` shims (`build-terminal-webview-engine.mjs`) and a customizable key row (`mobile/app/terminal-keys.tsx`).
- **`cindy`**: Explicitly disables remote terminals (`TerminalTabBody.tsx` `RemoteTerminalUnavailable` and `terminalToolAccess.ts` `REMOTE_TERMINAL_UNSUPPORTED`).
- **MBot Strategy**: MBot already serves remote browsers and Android mobile browsers over `daemon-http-server.ts` + `remote-access-guard.ts` (LAN / Tailscale / FRP). By hosting terminals in `daemon-server` over authenticated WebSocket `/api/terminals/:id/ws` and building a responsive **HTML Touch Extra-Keys Bar** (triggered on coarse pointers / narrow viewports `< 768px`, modeled on Paseo's `terminal-virtual-keyboard.ts`: `Esc`, `Tab`, sticky `Ctrl`/`Alt`, `↑`/`↓`/`←`/`→`, `Ctrl+C`, `Paste`), MBot gets full Android + remote browser terminal support on day one without any native React Native shell.

### 2.6 Security, Sandboxing & Safe Cleanup

1. **Authentication & Origin Guard on WS Upgrade**:
   - MBot's `daemon-http-server.ts` + `remote-access-guard.ts` already enforce `isAllowedRequestHost`, `isAllowedRequestOrigin`, `isDirectLoopbackRequest` (passwordless ONLY on direct loopback without `X-Forwarded-*`), and `enforceRemoteAccessAuth` (cookie `SESSION_COOKIE_NAME`, `Bearer` token, or single-use `sseTicket` when `remoteAccess.password` is set).
   - **Critical Invariant**: WebSocket upgrades to `/api/terminals/:id/ws` MUST NOT bypass `handleRequest`! Every HTTP `upgrade` handler MUST run `isAllowedRequestHost`, `isAllowedRequestOrigin` (blocking cross-site WS hijacking from malicious browser tabs even on localhost!), and `enforceRemoteAccessAuth` (accepting session cookie, `Authorization: Bearer`, or a short-lived single-use `wsTicket` minted via authenticated `POST /api/terminals/ws-ticket`, mirroring `SSE_TICKET_TTL_MS = 30_000` in `remote-auth-store.ts:16` and `sseTicket` in `remote-access-guard.ts:295-300`).
2. **Integration with MBot `T80` Safe `rm` / `rmdir` Shim**:
   - MBot already materializes cross-platform safe `rm` / `rmdir` shims in `.mbot/runtime/cli-shims/` (`packages/daemon-server/src/orchestrator/safe-rm-shim.ts`, `safe-rm-cli.ts`, powered by `npm:trash` with symlink/junction isolation and protected-root refusal).
   - Interactive terminals spawned by MBot SHOULD call `mergeSafeRmShimEnv({ stateDir, extraEnv })` by default (with a clear badge/tooltip `"Safe rm active (T80)"` and an opt-out setting `terminal.useSafeRmShim` or `command rm` bypass for power users).
3. **Directory Validation, Caps & Teardown**:
   - Validate `cwd` with `fs.realpath()` + `stat.isDirectory()` (rejecting null bytes and non-directories, matching Cindy `hostTerminalService.ts:111-122`);
   - Cap concurrent live terminals (`MAX_TERMINALS_GLOBAL = 16`, `MAX_TERMINALS_PER_CONVERSATION = 6`) and enforce `MAX_INPUT_CHUNK_BYTES = 64 KiB`;
   - Strip dangerous parent env vars (`ENV_KEYS_TO_STRIP` + `TERMINAL_ENV_BLOCKLIST` from Cindy/`t3code`);
   - Reap exited terminals after retention timeout and kill all conversation-bound PTYs when a conversation is trashed (`trashConversation` in `daemonStorePhase6.ts:355`) or permanently deleted (`ConversationCoordinator.deleteConversation` in `packages/daemon-server/src/orchestrator/conversation-coordinator.ts:195`).

---

## 3. Concrete MBot Terminal Architecture Proposal (Phase 2 Blueprint)

### 3.1 Recommended Backend Architecture: Node `daemon-server` PTY Manager + Authenticated WebSocket

- **Choice**: Implement PTY management inside `@multiagent/daemon-server` using `node-pty` (`^1.1.0` or `1.2.0-beta`) + `ws` (`WebSocketServer({ noServer: true })`) attached to `daemon-http-server.ts`'s `httpServer.on('upgrade', ...)`.
- **Why NOT Rust `portable-pty` inside `packages/desktop/src-tauri`?**
  1. MBot's architecture is **daemon-centric** (`daemon-server` serves Web browser, macOS Tauri, Windows/Linux standalone, Tailscale/FRP remote clients, and Android Web uniformly). Putting PTYs in Tauri Rust would break Web-only mode, remote FRP/Tailscale clients, and Android mobile, or force maintaining two PTY stacks.
  2. `daemon-server` already owns `stateDir`, `T80` `safe-rm-shim.ts`, `remote-access-guard.ts`, `conversations` SQLite store, and `meta.extraDirs` resolution.
  3. Phase 2 keeps `PtySpawnFn` dependency-injected (`cindy` pattern) so unit tests never leak live OS shells, and isolates `node-pty` behind `TerminalManager` so a v2 detached `terminal-worker` (Paseo pattern) can be swapped in without changing the wire contract. (Note: `packages/daemon-server/package.json` currently depends only on `@multiagent/agent-bridge`, `trash`, and `zod`, so Phase 2 will add `node-pty` and `ws` explicitly, including `spawn-helper` `0o755` repair per `t3code`.)

### 3.2 Recommended Frontend Layout & Renderer Strategy

- **Layout**: Register `'terminal'` as a `RightSidebarTabId` in `packages/web-ui/src/features/workspace-hub/workspaceHubStore.ts` and `RightSidebarTabBar.tsx` (alongside `'files'`, `'diff'`, `'tasks'`, `'blackboard'`, `'thread'`, `'expert'`, `'btw'`).
  - Inside `RightSidebarTerminalTab.tsx` (kept alive when opened via `display: active ? 'flex' : 'none'`), render a compact **multi-shell sub-tab strip** (`zsh 1`, `zsh 2`, `+` with `extraDirs` repo picker, restart/kill, clear, search) + optional **Mobile Extra-Keys Bar** (`Esc`, `Tab`, sticky `Ctrl`/`Alt`, arrows, `Ctrl+C`, `Paste`) shown on touch/compact viewports.
  - Reuse `WorkspaceHubPane`'s `最大化` toggle for wide multi-column terminal debugging without modifying `ChatWorkspace` flex layout.
- **Renderer (`@xterm/xterm` + Pooled WebGL / DOM Fallback)**:
  - Install `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-web-links`, `@xterm/addon-search`, and `@xterm/addon-webgl` in `packages/web-ui/package.json`.
  - **T90-Perf WebGL Pool (`xtermWebglPool.ts`)**: Maintain a strict singleton LRU pool of **`MAX_WEBGL_CONTEXTS = 2`** (active visible terminal + 1 MRU warm slot). Whenever a terminal tab blurs, collapses (`WorkspaceHubPane` closed or another `RightSidebarTabId` selected), or `document.visibilityState === 'hidden'`, immediately call `webglAddon.dispose()` (falling back cleanly to DOM or detaching hidden DOM styles) so `WKWebView` never approaches the 16-context ceiling.
  - **Zero `backdrop-filter: blur()`**: All overlays (exited banner, error card, search bar, link popover) use solid `var(--bg-elevated)` / `var(--border-subtle)` tokens from `tokens.css`.
  - **Output Pause/Throttle**: Buffer/defer `fitAddon.fit()` when hidden (`clientWidth === 0 || clientHeight === 0`) and apply `requestAnimationFrame` coalescing on `ResizeObserver` so hidden panels never send `0x0` resize events.

### 3.3 Proposed Module Map (Every File `<= 500L`, `erasableSyntaxOnly: true`, Functions `<= 50L`, `CC <= 10`)

#### Backend (`packages/daemon-server/src/`)
| File | Est. Lines | Responsibility |
| --- | --- | --- |
| `contracts-terminal.ts` | ~140L | Zod schemas & TS types (`TerminalSessionInfo`, `CreateTerminalInput`, `TerminalResizeInput`, WS frame constants). |
| `terminal/shell-resolver.ts` | ~220L | Cross-platform shell probing (`$SHELL` / `zsh` / `bash` / `fish` `no-query-term` / `pwsh` / `powershell` / `COMSPEC` / Git Bash) + `ENV_KEYS_TO_STRIP` + macOS `LC_CTYPE=UTF-8`. |
| `terminal/output-coalescer.ts` | ~110L | Leading+trailing `5 ms` byte coalescer (Paseo pattern) + bounded `256 KiB` replay ring buffer with UTF-8/escape-boundary-safe cut. |
| `terminal/pty-manager.ts` | ~320L | `node-pty` lifecycle (DI `PtySpawnFn`), `spawn-helper` `0o755` repair, ConPTY `CSI 2 J -> CSI 22 J` startup rewriter, `T80` `mergeSafeRmShimEnv`, caps & conversation trash cleanup. |
| `http/terminal-routes.ts` | ~160L | REST endpoints (`GET/POST /api/terminals`, `POST /api/terminals/:id/restart`, `DELETE /api/terminals/:id`, `POST /api/terminals/ws-ticket`, `GET /api/terminals/shells`). |
| `http/terminal-ws-gateway.ts` | ~220L | `WebSocketServer({ noServer: true })` upgrade handler wired into `daemon-http-server.ts`, reusing `remote-access-guard.ts` (`isAllowedRequestHost`, `isAllowedRequestOrigin`, `enforceRemoteAccessAuth` + single-use `wsTicket`), binary/JSON frame codec, backpressure watermarks (`4 MiB` pause/resync). |

#### Frontend (`packages/web-ui/src/`)
| File | Est. Lines | Responsibility |
| --- | --- | --- |
| `types/terminal.ts` | ~90L | Frontend mirror of `contracts-terminal.ts` + UI tab state types. |
| `api/terminalClient.ts` | ~170L | REST client + authenticated WS transport (binary data decode, JSON control frames, auto-reconnect with cursor/replay). |
| `features/terminal/terminalStore.ts` | ~200L | `useSyncExternalStore` external store managing per-conversation multi-terminal tabs, active terminal ID, exit snapshots, and unread activity badge. |
| `features/terminal/xtermPool.ts` | ~240L | `@xterm/xterm` instance lifecycle, **LRU WebGL pool (`<= 2` contexts)** with `onContextLoss` DOM fallback, visibility pause, `FitAddon` + `SearchAddon`. |
| `features/terminal/terminalFileLinks.ts` | ~150L | `ILinkProvider` parsing `path:line:col` / Python / TS compiler paths against `cwd` + `meta.extraDirs` -> `openFileViewer(...)` (`GlobalFileViewerHost`). |
| `features/terminal/TerminalTouchKeyBar.tsx` | ~140L | Mobile/Android touch extra-keys bar (`Esc`, `Tab`, sticky `Ctrl`/`Alt`, arrows, `Ctrl+C`, `Paste`), zero `backdrop-filter`. |
| `features/terminal/RightSidebarTerminalTab.tsx` | ~280L | Sub-tab strip, `extraDirs` cwd picker, search bar, "发送至输入框" / "侧边追问 (/btw)" selection actions, exited/error solid-surface overlays. |
| `features/terminal/terminal.css` | ~180L | 100% `tokens.css` `var(--...)` variables, fixed dark canvas token, zero `backdrop-filter: blur()`, zero `-webkit-overflow-scrolling`. |

### 3.4 Wire Contract Summary

- **REST (all behind `daemon-http-server.ts` host/origin/auth middleware)**:
  - `GET /api/terminals/shells` -> available shells + default preference.
  - `GET /api/terminals?conversationId=...` -> list live/exited terminal sessions for conversation.
  - `POST /api/terminals` `{ conversationId, cwd?, cols?, rows?, shellId?, useSafeRmShim? }` -> validates `cwd` against `realpath` & conversation roots (`conv.cwd` + `meta.extraDirs`), spawns PTY, returns `TerminalSessionInfo`.
  - `POST /api/terminals/:id/restart` -> respawns exited PTY keeping `id`.
  - `DELETE /api/terminals/:id` -> `SIGKILL` / `pty.kill()` and disposes session.
  - `POST /api/terminals/ws-ticket` -> mints short-lived (30 s) single-use `wsTicket` for cross-origin/remote WS upgrade (same security model as `sseTicket`).
- **WebSocket (`GET /api/terminals/:id/ws?cols=80&rows=24[&wsTicket=...]`)**:
  - **Binary frames (high-frequency I/O)**:
    - Server -> Client: `[0x01][raw UTF-8 PTY output]` (coalesced at 5 ms leading+trailing edge; initial connect sends `[0x02][replay UTF-8 snapshot]` first).
    - Client -> Server: `[0x01][raw UTF-8 stdin]` (microtask/keystroke batched).
  - **Text JSON frames (control plane)**:
    - Client -> Server: `{ type: "resize", cols, rows }`, `{ type: "claim_size", cols, rows }`, `{ type: "ping" }`.
    - Server -> Client: `{ type: "ready", pid, shellId, cwd, replayBytes }`, `{ type: "exit", code, signal }`, `{ type: "title", title }`, `{ type: "overflow_resync" }`, `{ type: "error", code, message }`.

### 3.5 Security & T80 / T90-Perf Checklist

- [ ] **WS Upgrade Auth**: `httpServer.on('upgrade')` rejects invalid `Host` (`isAllowedRequestHost`), invalid `Origin` (`isAllowedRequestOrigin`), and unauthenticated remote requests (`enforceRemoteAccessAuth` + `wsTicket` single-use consumption).
- [ ] **CWD & Env Isolation**: `cwd` resolved with `fs.realpath()`, verified as directory; `ENV_KEYS_TO_STRIP` + `TERMINAL_ENV_BLOCKLIST` stripped before spawn; `useSafeRmShim` prepends `.mbot/runtime/cli-shims` via `mergeSafeRmShimEnv` by default.
- [ ] **Resource Bounds**: Max `16` global / `6` per-conversation terminals; max `64 KiB` single write payload; `256 KiB` replay ring per session; `4 MiB` WS `bufferedAmount` backpressure guard; automatic kill on conversation trash/delete.
- [ ] **T90-Perf WKWebView Guard**: `MAX_WEBGL_CONTEXTS = 2` LRU pool with synchronous dispose on tab hide/minimize; `0` `backdrop-filter: blur()`; `0` `-webkit-overflow-scrolling`; 100% `tokens.css` variables.

### 3.6 Phased Roadmap (MVP Phase 2 vs v2)

- **Phase 2 — MVP (`T101-Impl`)**:
  1. Add `node-pty` + `ws` (`packages/daemon-server`) and `@xterm/xterm` + `@xterm/addon-{fit,web-links,search,webgl}` (`packages/web-ui`).
  2. Implement `PtyManager`, `OutputCoalescer`, `shell-resolver`, `terminal-routes`, and authenticated `terminal-ws-gateway` in `daemon-server` (with `T80` safe-rm injection & trash cleanup).
  3. Add `'terminal'` tab in `WorkspaceHubPane` / `RightSidebarTabBar` with multi-shell sub-tabs, `extraDirs` cwd picker, `xtermPool` (LRU `<= 2` WebGL contexts + DOM fallback), `GlobalFileViewerHost` `file:line` click provider, "发送至输入框" / "侧边追问 (/btw)" selection actions, and `TerminalTouchKeyBar` for Android/mobile browsers.
  4. Full unit + WS auth + T90-Perf CSS/WebGL pool verification (`npm run verify`).
- **v2 Enhancements (Post-MVP)**:
  1. Detached `terminal-worker` child process (Paseo/Orca handover pattern) so shells survive `daemon-server` upgrades/restarts.
  2. OSC 9;4 progress bar badge on terminal tab (`agy 1.5.28` / `cargo` / `vitest` progress) + OSC 7 CWD tracking.
  3. Optional split-pane layout inside maximized terminal tab + configurable shell/font preferences in Settings.
