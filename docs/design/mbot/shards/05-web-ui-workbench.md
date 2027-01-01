---
doc_id: DOCS-DESIGN-MBOT-WEB-UI
status: CURRENT
version: 3.0.0
last_verified: 2026-12-20
language: en-US
---

# Shard 05: Pure-Web Workbench Shell & Micro-Trajectory UI

Parent router: [../INDEX.md](../INDEX.md). Governs `@multiagent/web-ui` ([../../../../packages/web-ui/src/](../../../../packages/web-ui/src/)) connecting to `@multiagent/daemon-server` over loopback HTTP REST, SSE, and WebSocket PTY streams.

---

## 1. Workbench Shell, Shortcuts & Atomic Static Build

- **Workbench Shell (`packages/web-ui/src/App.tsx`)**: Binds `--mbot-sidebar-w` (`220..380px` expanded or `52px` collapsed `.mbot-shell--rail`), wires global shortcuts (`Cmd/Ctrl+Shift+O` / `Cmd/Ctrl+N` new collaboration, `Cmd/Ctrl+K` `CommandPaletteDialog`, `Cmd/Ctrl+,` / `Esc` settings), hosts `<DesktopDeepLinkHost />`, `<GlobalFileViewerHost />`, `<SessionImportModal />`, and switches between `chat` (`<NewCollaborationHome />` vs. `<ChatTimelinePane />` + `<ComposerBar />` + `<ThreadDrawer />`), `partners` (`<PartnersView />`), `routines` (`<RoutinesView />`), and `settings` (`<SettingsView />`).
- **Design Tokens & Non-Buffering Proxy (`src/styles/tokens.css`, `vite.config.ts`)**: Applies `[data-theme="light"]` / `[data-theme="dark"]`, Thinking Orange (`--accent-thinking`), 8-hue `.mbot-send-beam` keyframes, and non-buffering `/api` SSE proxying to `VITE_DAEMON_URL` (default `http://127.0.0.1:4310`).
- **Plain-HTTP Polyfills (`src/utils/insecureContextPolyfill.ts`, `src/utils/clipboard.ts`)**: `installInsecureContextPolyfills()` polyfills `navigator.clipboard.writeText` and `crypto.randomUUID` on plain-HTTP LAN origins; all copy triggers route through `copyTextToClipboard`.
- **Zero-Downtime Atomic Build (`scripts/build-web-ui-atomic.mjs`)**: `runAtomicWebUiBuild` compiles Vite output into `dist.staging`, merges N-1 hashed assets referenced by the previous `index.html` (`computeRetainedAssets`), swaps `index.html` via `fs.renameSync`, and prunes obsolete assets (`pruneStaleAssets`).

---

## 2. Typed REST Client, Reactive Store & Search Surfaces

- **Typed Client & Timeout Guards (`src/api/fetchWithTimeout.ts`, `src/api/daemonClient.ts`, `src/api/importNormalizers.ts`)**: `createDaemonClient` enforces bounded `AbortController` timeouts (`4s` health, `5s` probe, `12s` bootstrap), unwraps `{ ok: true, data }` envelopes, and normalizes multi-source imports (`normalizeImportScanResult`, `crossMarkImportedCandidates`).
- **SSE Replay & Per-Frame Batching (`src/store/daemonStore.ts`, `src/store/daemonReconnect.ts`, `src/store/daemonSse.ts`, `src/store/sseDeltaBatcher.ts`)**: Exposes granular `useSyncExternalStore` slices, named SSE `afterSeq` replay with capped backoff (`[1s, 2s, 4s, 8s, 15s]`), and `sseDeltaBatcher.ts` coalescing `text_delta`/`thinking_delta` to one commit per animation frame.
- **`Cmd+K` FTS5 Palette & `Cmd+F` In-Chat Search (`CommandPaletteDialog.tsx`, `ChatSearchBar.tsx`, `chatFindBus.ts`)**:
  - `CommandPaletteDialog` merges local conversations/partners/actions with daemon SQLite FTS5 hits (`GET /api/search` via `searchDaemon`) and an `Archived` restoration tab.
  - `ChatSearchBar` opens via `Cmd/Ctrl+F` or the top-right `ConversationHeaderBar` search button (`requestOpenChatFind`), querying full conversation/topic history (`GET /api/conversations/:id/messages?q=...`) with CJK/literal match stepping and jump-to-message scrolling.

---

## 3. TipTap v3 Composer, Interactive `ask_question` & `/btw` v3

- **TipTap v3 `ChatComposerShell` (`src/features/composer/ChatComposerShell.tsx`, `composerTokenCodec.ts`)**: Unifies rich prompt editing across `ComposerBar`, `HeroComposer`, `/btw`, and child-harness panels. `plainTextToTipTapDoc` / `tipTapDocToPlainText` tokenize `/skill`, `@partner`, and `mbot://` / `?conv=` deep links into inline atomic chips with lossless round-trip and CJK IME Enter protection (`mobileEnterPolicy.ts`).
- **Draft Persistence & Send/Steer/Queue (`src/utils/composerDraftPersistence.ts`, `ComposerBar.tsx`)**: Persists unsent drafts under `COMPOSER_DRAFTS_STORAGE_KEY = 'mbot.composerDrafts.v1'` (`300ms` debounce, 3-way multi-tab merge, `64`-entry LRU, immediate flush on `pagehide`/`visibilitychange`/`beforeunload`). Long-pressing (`350ms`) or right-clicking Send exposes `Steer`, `Interrupt and Send`, and `Queue`.
- **Native Non-Interrupting `ask_question` Stepper (`ComposerAskQuestionDock.tsx`, `InteractiveAskQuestionCard.tsx`)**: Renders single/multi-select choice cards with `(Recommended)` badges, custom text input, keyboard hotkeys, and `200ms` auto-advance stepping both for live `ask_question` permission tickets (`respondPermission`) and settled partner question cards (`sendMessage`) without interrupting active turns.
- **`/btw` v3 Side Threads vs. Companion Session (`RightSidebarBtwTab.tsx`, `BtwSessionList.tsx`, `btwSessionModel.ts`, `btwStore.ts`)**:
  - Strictly distinct from the silent background **1:1 Companion Session** ([Shard 09](09-companion-distiller-rolling-epochs-and-peer-awareness.md)), `/btw` v3 is an interactive read-only side-question drawer using `BtwComposerBox` (`ChatComposerShell` + compact `UnifiedModelSelector`).
  - `readStoredBtwState` migrates v1/v2 histories into `mbot.btw.v3` (`MAX_BTW_SESSIONS = 12` named side threads per conversation without auto-eviction, preserving in-flight SSE requests across tab/session switches).

---

## 4. Trajectory Stream, Right Inspector Tabs & Settings Hub

- **Header, Trajectory & Blackboard (`ConversationHeaderBar.tsx`, `MessageBubble.tsx`, `ActiveTurnTrajectory.tsx`, `GroupBlackboardDrawer.tsx`)**: `extractHistoricalTrajectory` hydrates `message.meta.trajectory` into frameless `<HistoricalTrajectoryBlock>` views (`ThinkingFold`, `CollapsedStepGroup`, `SubagentCluster`), keeping empty-prose tool turns visible. `GroupBlackboardDrawer` displays `Global`, `Workspace` (`scopeType === 'workspace'`), and `Group` digests alongside `GroupAffairsSection` and `Compact & Learn`.
- **File Preview, Open-With, Diff & Terminal v2 (`GlobalFileViewerHost.tsx`, `FileViewerOpenWithMenu.tsx`, `RightSidebarDiffTab.tsx`, `RightSidebarTerminalTab.tsx`)**:
  - `GlobalFileViewerHost` previews Markdown, code, and media files across project `extraDirs` with line quoting into the composer and loopback-only `Open With` native app launching (`/api/files/open-apps`, `/api/files/open`).
  - `RightSidebarTerminalTab` mounts persistent daemon `node-pty` WebSocket sessions via `xterm.js` (WebGL/Fit/Search/WebLinks) with `TerminalTouchKeyBar` and `TerminalImePreview`.
- **Settings Hub & Token Usage Dashboard (`SettingsView.tsx`, `UsageSettingsSection.tsx`, `UnifiedModelSelector`)**: Hosts `GeneralSettingsSection`, `DaemonSettingsSection` (live status + 2-switch quit-persistence toggles), `EnginesSettingsSection` + `AgyAccountsSection` + `SmartRoutesSection`, `UsageSettingsSection` (KPI strip, `UsageTimeSeriesChart`, 20-week `UsageHeatmapCard`, `UsagePartnerTable`, `UsageBreakdownTable`), `PartnersView`, and `RoutinesView`.

---

## 5. Mobile UX, Bilingual i18n & 60fps Apple-Native Rendering

- **Mobile Responsive UX & `HapticLongPress` (`<= 640px`, `hapticLongPress.ts`, `MessageHapticMenu.tsx`, `modelSelectorMobile.css`, `chatMobile.css`)**: Converts popovers/selectors into safe-area bottom sheets (`>= 36px` touch targets), collapses side avatar columns into inline badges, and binds touch-only `HapticLongPress` (cancelling if pointer moves `> 10px` before opening; slide-and-release invokes highlighted item once).
- **Bilingual i18n (`src/i18n/index.ts`, `scripts/audit-i18n.mjs`)**: Bundles 10 synchronized `zh-CN` and `en-US` JSON namespaces (`I18N_NAMESPACES`), gated by `npm run audit:i18n -- --strict`.
- **60fps Rendering & Tauri Bridge (`macos_accel.rs`, `desktopBridge.ts`)**: Combines `React.memo`, `content-visibility: auto`, zero scroll-layer `backdrop-filter`, and `setWindowThemeSurface` opaque `NSWindow` surface syncing (`#FAF9F6` / `#18181B`) inside the **MBot** desktop shell (`com.xrsec.mbot`).

---

## 6. Verification

Run targeted verification:

```bash
npm --prefix packages/web-ui run typecheck && node --test --test-timeout=60000 packages/web-ui/tests/t184-*.test.ts packages/web-ui/tests/t190-*.test.ts packages/web-ui/tests/t192-*.test.ts
```
