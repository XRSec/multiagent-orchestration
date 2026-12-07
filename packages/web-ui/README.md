# @multiagent/web-ui

Phase 4B flagship pure-Web React 19 + Vite workbench uniting Cindy's calm flat-surface shell with Antigravity's historical + live micro-trajectory UX over `@multiagent/daemon-server` (`Node >=22.18.0`, `erasableSyntaxOnly: true`).

## Module Map

| Path | Key Exports & Responsibility |
| :--- | :--- |
| [src/types/](src/types/) | Frozen daemon DTOs, `DaemonStreamEnvelope`, `extractHistoricalTrajectory`, `resolveConversationLaunchInfo`, `resolveBrokerHealth`, and `toScopeKey` |
| [src/api/](src/api/) | `createDaemonClient`, `DaemonApiError`, `normalizeImportScanResult`, `crossMarkImportedCandidates`, and zero-400/404 Phase 4A route adapters |
| [src/store/](src/store/) | `daemonStore`, `createDaemonStore`, `useDaemonStore`, `applyStreamEnvelope`, `importSessions`, `createAndSend`, `loadPartnerSoul`, and persisted layout prefs |
| [src/components/ui/](src/components/ui/) | Cindy atomic primitives (`Button`, `Input`, `Textarea`, `Dialog`, `Drawer`, `Badge`, `CountBadge`, `SegmentedControl`, `Switch`, `Tooltip`) |
| [src/features/sidebar/](src/features/sidebar/) | `SidebarPane`, `SidebarTopNav`, `SidebarInlineSearch`, `PartnersRosterSection`, `ConversationRow`, resizable width (`220..380px`), and `52px` `SidebarIconRail` |
| [src/features/home/](src/features/home/) | `NewCollaborationHome` (`padding-top: max(96px, 28vh)`), `HeroComposer`, starter chips, and `RecentLocalSessionsStrip` |
| [src/features/import/](src/features/import/) | `SessionImportModal`, `ImportCandidateRow`, source filter pills, collapsible project groups, and batch relay |
| [src/features/chat/](src/features/chat/) | `ChatTimelinePane`, `ConversationHeaderBar`, `ScopeMessageStream`, historical + live `ThinkingFold` / `CollapsedStepGroup` / `SubagentCluster`, `InlinePermissionBar`, `MarkdownContent` |
| [src/features/composer/](src/features/composer/) | `ComposerBar`, `ComposerSendButton` (`.mbot-send-beam`), `LiveChecklistDock`, `@mention` picker, and `RunningControlBar` |
| [src/features/threads-cards/](src/features/threads-cards/) | Resizable `ThreadDrawer` (`320..560px`, unified root+reply scroll), `ConversationInlineCards`, `TaskHandoffCard`, and `PermissionTicketCard` |
| [src/features/partners/](src/features/partners/) | `PartnersView`, `PartnerCard`, and `PartnerSoulDrawer` (`SOUL.md` slide-over reader + manifest fallback) |
| [src/features/routines/](src/features/routines/) | Dual-view `RoutinesView` (`RoutineTable` + `RoutineCard`) and `RoutineFormDialog` for interval/cron scheduling |

## Runtime Invariants

- **Zero Electron Coupling**: Pure browser runtime proxied via [vite.config.ts](vite.config.ts) `/api` with non-buffering SSE (`text/event-stream`).
- **Historical & Live Trajectory Parity**: Completed imported/daemon turns with `message.meta.trajectory` render frameless `ThinkingFold`, `CollapsedStepGroup`, and `SubagentCluster` identically to live `turn_event` streams.
- **Thread Scope Isolation**: Messages, drafts, reply quotes, and active turns partition strictly by `toScopeKey(conversationId, threadId)`.

## Verification

```bash
npm --prefix packages/web-ui run verify
```
