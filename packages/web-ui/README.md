# @multiagent/web-ui

Pure-Web React 19 + Vite workbench for **MBot** (`Node >=22.18.0`, `erasableSyntaxOnly: true`). Pairs a calm flat-surface workspace shell with live/historical micro-trajectory inspection, Group Blackboard & Affairs drawers, Smart Routes, Federation, Projects/Worktrees, Persistent Terminal v2, Usage Attribution, File Preview, and responsive Mobile Web UX over `@multiagent/daemon-server`.

## Module Map

| Path | Key Exports & Responsibility |
| :--- | :--- |
| [src/types/](src/types/) | Frozen daemon DTOs, `DaemonStreamEnvelope`, `extractHistoricalTrajectory`, `resolveConversationLaunchInfo`, `resolveBrokerHealth`, and `toScopeKey` |
| [src/api/](src/api/) | `createDaemonClient` + phase/domain route clients (`daemonClientPhase6.ts`, `daemonClientPhase7.ts`, etc.), `DaemonApiError`, and session import normalizers |
| [src/store/](src/store/) | `daemonStore` (`createDaemonStore`, `useDaemonStore`), `daemonSse.ts` (`?afterSeq=` reconnect), `sseDeltaBatcher.ts`, `hydrateModelSources.ts` (generation-guarded catalog + effort hydration), `scopeMemoryLru.ts`, and domain slices (`Phase4`–`Phase7`, `AgyPool`, `ManagedHarness`, `HistorySearch`, `ThreadRuntime`, `Subagent`) |
| [src/utils/](src/utils/) | `composerDraftPersistence.ts` (`localStorage` 3-way multi-tab merge + 64-entry LRU), `clipboard.ts` + `insecureContextPolyfill.ts` (plain-HTTP fallbacks), `desktopBridge.ts` (Tauri IPC + theme surface sync), and `deepLinkBootstrap.ts` |
| [src/i18n/](src/i18n/) | Bilingual `i18next` locale bundles ([en-US](src/i18n/locales/en-US/), [zh-CN](src/i18n/locales/zh-CN/)) covering `chat`, `composer`, `home`, `partners`, `providers`, `routines`, `settings`, `sidebar`, `workspace`, and `common` |
| [src/features/home/](src/features/home/) · [src/features/sidebar/](src/features/sidebar/) | `NewCollaborationHome`, `HeroComposer` (folder/project bar + worktree selector + ephemeral session toggle), `SidebarPane` (Projects, Group tree, FTS5 global search, Partners roster), and `SidebarIconRail` |
| [src/features/chat/](src/features/chat/) · [src/features/composer/](src/features/composer/) | `ChatTimelinePane`, `ConversationHeaderBar`, `ScopeMessageStream`, `ThinkingFold` / `CollapsedStepGroup` / `SubagentCluster`, `InlinePermissionBar`, `ask_question` timeline/dock, **TipTap v3** `ComposerBar` (`@mention`, `/slash`, `LiveChecklistDock`), and `HapticLongPress` |
| [src/features/workspace-hub/](src/features/workspace-hub/) · [src/features/threads-cards/](src/features/threads-cards/) | `GroupBlackboardDrawer` (Tier-2 `G/W/S/U` digests, `E-*` entry paging, `A-<n>` Affairs, **Compact & Learn**), `/btw` side-question drawer (up to 12 named side threads), `ThreadDrawer`, and `subagent-columns` split view |
| [src/features/partners/](src/features/partners/) · [src/features/model-selector/](src/features/model-selector/) · [src/features/settings/](src/features/settings/) | `PartnersView`, `PartnerEditorDrawer`, `PartnerSoulDrawer`, `UnifiedModelSelector` (Smart Routes + models + effort/Ultracode), `SettingsView` (`CapabilitiesHubSection`, `EnginesSettingsSection`, `AgyAccountPool`, `DaemonSettingsSection`), and `UsageDashboard` |
| [src/features/projects/](src/features/projects/) · [src/features/federation/](src/features/federation/) · [src/features/routines/](src/features/routines/) | Project & Git Worktree management, Federation mesh & Guest Invite modals, dual-view `RoutinesView` (LLM + Script + Memory curation pause/resume), and `SessionImportModal` |
| [src/features/terminal/](src/features/terminal/) · [src/features/file-viewer/](src/features/file-viewer/) | Persistent **`xterm.js`** v6 Terminal v2 drawer (WebGL/Fit/Search/WebLinks) and `GlobalFileViewerHost` (code/markdown/image preview, line quoting, loopback **Open With**) |

## Runtime Invariants

- **Pure-Web Runtime & Proxy**: Proxies `/api` and WS terminal streams via [vite.config.ts](vite.config.ts) in dev mode (`:15173`) and builds atomically to `dist/` for single-port `:4310` daemon hosting in production (`npm run build:ui`).
- **Historical & Live Trajectory Parity**: Completed imported/daemon turns with `message.meta.trajectory` render `ThinkingFold`, `CollapsedStepGroup`, and `SubagentCluster` identically to live `turn_event` streams.
- **Scope & Catalog Isolation**: Messages, drafts, `/btw` side threads, and active turns partition strictly by `toScopeKey(conversationId, threadId)`. `hydrateModelSources` synchronizes provider registries and model efforts with generation checks so stale bootstrap responses cannot overwrite newer catalog state.
- **Responsive Mobile Web UX**: `<= 640px` breakpoints adapt bottom sheets, drawers, touch-friendly controls, and `HapticLongPress` gestures cleanly in mobile browsers without any standalone Android APK.
- **Test Hygiene**: Any store test invoking `daemonStore.setDaemonBaseUrl` or `bootstrap` must call `daemonStore.disconnectSse()` in `t.after(...)`.

## Development & Verification

Run from the repository root (requires `@multiagent/daemon-server` on `:4310` for live API/SSE/PTY streams):

```bash
# Vite HMR dev server (:15173, proxying /api and terminal WS -> :4310)
npm --prefix packages/web-ui run dev

# Build static dist/ bundle hosted by daemon on :4310
npm run build:ui

# Typecheck, run tests, and verify Vite production build
npm --prefix packages/web-ui run typecheck
npm --prefix packages/web-ui run test
npm --prefix packages/web-ui run verify
```

### UI Architecture Highlights

- **Two-Surface Workbench**: Unifies **Groups Workspace** (conversations, topics, blackboard/affairs, `/btw` side threads, Terminal v2, File Previewer) and **Partners & Capabilities Hub** (partner editor, Smart Routes, AGY account pool, capabilities, routines, usage attribution).
- **Resilient Transport**: `daemonSse.ts` + `sseDeltaBatcher.ts` handle `?afterSeq=` reconnect replay and per-frame stream coalescing, while `composerDraftPersistence.ts` preserves multi-tab composer drafts across reloads.
- **Desktop vs. Web Boundaries**: In-app event tones and physical notch dynamic island run exclusively in the Tauri 2 macOS desktop shell; the Web UI runs cleanly in desktop and mobile browsers without a Web notch.
