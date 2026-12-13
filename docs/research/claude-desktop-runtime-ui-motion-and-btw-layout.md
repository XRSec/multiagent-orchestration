---
doc_id: CLAUDE-DESKTOP-RUNTIME-UI-MOTION-BTW
status: CURRENT
version: 1.0.0
last_verified: 2026-12-13
language: en-US
target_app: Claude Desktop v18.19841.1 (Electron / Vite / React)
---

# Claude Desktop Runtime UI, Motion System, Background Tasks & `/btw` Dual-Rounded Layout

Reverse-engineering audit of `/Applications/Claude.app` (`v18.19841.1`, `ion-dist/assets/v1/`) covering collapsed runtime status rotation, shimmer/transition motion tokens, the top-right background tasks pill/popover, `/btw` (`btw_side_chat` / `kohlrabi-sheet-chat`) dual-rounded split-pane geometry, and a zero-`backdrop-filter` WKWebView adaptation matrix for **MBot** (`T90-Perf`).

---

## 1. Collapsed Runtime Status Bar & Dynamic Label Rotation

### 1.1 Architecture & Flag-Gated Folding (`collapsedStatusText` & `mergeLiveLoneStep`)
Claude Desktop routes live turn execution summaries through a segmented timeline builder (`c15d0fe8c-DH6ZwJZc.js`, `c3e2391e3-DVA9mlNW.js`, `cf09e520e-C15sj7iy.js`, `c80ec48f8-CCuF0IJv.js`):

1. **Stream-to-Summary Folding (`collapsedStatusText`)**:
   - In `c15d0fe8c-DH6ZwJZc.js` (`@87433`), a streaming turn's thinking/tool blocks are evaluated against `i.summary_pending`, `n?.isStreaming`, `n?.messageHasStopReason`, and `n?.collapsedStatusText`.
   - When `collapsedStatusText` is active (`c3e2391e3-DVA9mlNW.js` `@99196`, `cf09e520e-C15sj7iy.js` `@22135`), intermediate tool calls and thinking segments collapse into a single-line header row rather than rendering an expanded tree.
   - `heldStepsRenderLast` (`t.heldStepsRenderLast === !0 && t.backgroundWorkRunning === !0 && !t.isStreaming`) defers held background steps to the tail once streaming completes.
2. **Lone-Step Merging (`mergeLiveLoneStep`)**:
   - In `c80ec48f8-CCuF0IJv.js` (`@3071`), timeline layout policies are merged via a feature-flag override chain (`actionOrder`, `mergeLiveLoneStep`, `loneThoughtOpensInPlace`, `subjectOnNarratedLoneStep`, `settledLineRewordsInPlace`, `holdsReplyHeight`, `openGroupSurvivesRekey`).
   - When `mergeLiveLoneStep` is enabled, a single active tool step merges directly into the collapsed status row instead of spawning a 1-item nested disclosure group, eliminating layout jitter when transitioning between "Thinking…" and "Running `<tool>`…".

### 1.2 Live Row State Machine (`shared-36-DvbZ_EnH.js`)
In `shared-36-DvbZ_EnH.js` (`@356786`), each collapsed/collapsible status row binds:
- `state` (`"busy"` | `"done"`), `label`, `labelTitle`
- `ShimmerText` component + `RowLabel` + `drawLabelPath` (multi-hop path breadcrumbs joined with `ArrowRight` inside `<bdi>` with `sr-only "→"`, `@382270`)
- Transition hook `fe` checks `e.state === "busy" && (R === "busy" || R === "done")` to keep `state`/`label` synchronized without unmounting the row during active-to-settled handoff.

---

## 2. Motion Tokens, Shimmer & Micro-Interaction Curves

Extracted verbatim from `ion-dist/assets/v1/c6a992d55-zG31He7P.css`:

### 2.1 Core Duration & Easing Tokens
| Token | Value | Usage |
| :--- | :--- | :--- |
| `--cds-dur-fast` | `60ms` | Instant hover/press feedback |
| `--cds-dur-snap` | `.12s` (`120ms`) | `cds-reveal-in` micro-reveals & pill state swaps |
| `--cds-dur-base` | `.2s` (`200ms`) | Standard opacity/color transitions, `fade-in-to-current` |
| `--cds-dur-sheet` | `.3s` (`300ms`) | Side sheet / `/btw` drawer slide & split-pane resize |
| `--cds-dur-slow` | `.45s` (`450ms`) | Full-height layout / card expansion |
| `--cds-ease-out` | `cubic-bezier(.165, .84, .44, 1)` | Primary deceleration curve (also `cubic-bezier(0, 0, .2, 1)` in utility scope) |
| `--cds-ease-snap` | `cubic-bezier(.32, .72, 0, 1)` | Snappy sheet/pane geometry transitions |
| `--cds-ease-overshoot` | `cubic-bezier(.34, 1.3, .64, 1)` | Subtle spring overshoot for badges/pills |
| `--cds-ease-fade` | `cubic-bezier(.1, 1.18, 0, 1)` | Opacity/fade entrances |

### 2.2 Shimmer & Status Keyframes
1. **Dual-Mode Text Shimmer (`cds-shimmer-text-shine` & `cds-shimmer-text-band`)**:
   - **Gradient-position shine** (`c6a992d55-zG31He7P.css` `@195078`):
     ```css
     @keyframes cds-shimmer-text-shine {
       0%, 15% { background-position: 83.333% 0; animation-timing-function: cubic-bezier(.714, .121, .211, .888); }
       85%, to { background-position: 16.667% 0; }
     }
     /* Applied via: animation: 3s linear infinite cds-shimmer-text-shine */
     ```
   - **Mask-clone band sweep** (`[data-cds-shimmer-clone]`, `@195420`–`@196351`):
     Uses an overlay clone with `-webkit-mask-clip` and `linear-gradient(..., var(--cds-shimmer-text-peak, transparent) 50%, transparent 62.5%)` animated by `cds-shimmer-text-band` (`translate: -62.5%` → `-12.5%` over `3s linear infinite`, paused/hidden under `@media (prefers-reduced-motion: reduce)` or `[data-reduce-motion=true]`).
2. **Row Expansion & Fade**:
   - `animate-[expand-rows_350ms_cubic-bezier(.3,.1,.2,1),expand-rows-clip_350ms_cubic-bezier(.3,.1,.2,1),fade-in-to-current_200ms_ease]` (`@623363`).
3. **Titlebar Pill Pulse & Linear Sweep**:
   - `.epitaxy-pill-pulse` (`@2216193`): `0% { transform: scale(1) } 35% { transform: scale(1.05) } to { transform: scale(1) }` over `.42s var(--cds-ease-out) both`.
   - `.epitaxy-linear-sweep` (`@2216430`): `0% { transform: translate(-100%) } to { transform: translate(350%) }` over `1.1s cubic-bezier(.45, 0, ...)`.

---

## 3. Top-Right Background Tasks Pill & Popover

- **Shortcut & Armed-State Synchronization** (`c360a9e1c-vDIYoBGd.js` `@1387844`–`@1388010`, function `iat`):
  - Monitors `paneEnabled`, `sessionId`, `hasAction(sessionId)`, and `subscribeRegistry`.
  - Arms native/Electron menu shortcut via `kt?.setBackgroundTasksShortcutArmed(r(n))` only when the pane is enabled and background tasks exist; disarms on unmount (`e(!1)`).
  - Listens to `_t.onBackgroundTasksShortcut` and keybinding `backgroundTasks` (`cd707be34-BnxGG-Z8.js` `@26626`), guarding against active `<webview>`/`<iframe>` focus (`jd(document)`) or modal locks (`Ms()`).
- **Titlebar Pill & Attention Feedback**:
  - Top-right `.epitaxy-titlebar` hosts the status/task trigger pill; state transitions trigger `.epitaxy-pill-pulse` (`420ms`) and `.epitaxy-linear-sweep` (`1.1s`) while background work is active (`backgroundWorkRunning === true`), surfacing active subagent/command/browser counts without stealing focus from the main transcript.

---

## 4. `/btw` (`btw_side_chat` / `kohlrabi-sheet-chat`) Dual-Rounded Split-Pane Geometry

### 4.1 Feature Gate & Shortcut Intercept (`ca2ef848d-Ci9mz2j4.js`)
- Function `eB` (`@117734`) gates `/btw` on `Ft("claudified_btw_side_chat")` and binds `Fr("btw_side_chat")` shortcut listener on `document` in capture phase (`addEventListener("keydown", i, !0)`), suppressing repeats and cowork-route conflicts.
- `shared-31-BGk-Roe8.js` (`@330804`) reads `$t("claudified_btw_side_chat")` alongside route state (`isLocalAgentRoute`, `localSessionId`, `isRemoteCoworkSession`) to mount the side-chat pane cleanly without mutating the main conversation history.

### 4.2 Dual-Rounded Card & Tiles Viewport Geometry (`c6a992d55-zG31He7P.css`, `c360a9e1c-vDIYoBGd.js`)
When `/btw` opens beside the main conversation, Claude Desktop does **not** render a flat 1px-divider split. Instead, it frames both the main session and the `/btw` side pane as **independent rounded cards** inside a tiled viewport:

| Selector / Token | Mechanism |
| :--- | :--- |
| `.dframe-root` / `[data-kohlrabi-frame]` | Root frame container managing sidebar fold offset (`--new-page-folded-start`) and pane focus rings (`[data-focus-region-landing]:focus-within:after`). |
| `[data-tiles-viewport]` & `.tiles-shell` | Split-pane tile host. Uses `--tiles-gap` (default `1px`) and `--tile-shell-ground` with `::after` 1px borders (`--cds-border-line` / `--cds-border-line-muted`) that hide (`opacity: 0`) during `[data-tiles-moving]` drag-resizing. |
| `--df-radius-card` / `--cds-radius` | Pane cards apply `rounded-[var(--df-radius-card,8px)]` (`c360a9e1c-vDIYoBGd.js` `@1377224`) and composer/card radius tokens (`--cds-radius-composer: calc(.875rem * var(--cds-rem-scale, 1))`, `--cds-radius: calc(1.5rem * var(--cds-rem-scale, 1))`). |
| `-electron-corner-smoothing: system-ui` | Applied globally (`*, :before, :after`) in Electron/Chromium to give both adjacent cards macOS squircle-like continuous curvature; `.kohlrabi-sheet-chat[data-floats]` switches the side pane to a floating sheet when viewport width is narrow. |

---

## 5. MBot Selective Reuse & WKWebView (`T90-Perf`) Adaptation Matrix

**Critical MBot Constraint**: MBot Desktop runs on **Tauri WKWebView**, where `backdrop-filter: blur(12px)` (observed in `c6a992d55-zG31He7P.css`) causes severe compositor/scroll jank. All MBot adaptations **MUST** replace `backdrop-filter` with opaque/solid surface tokens (`--bg-elevated`, `--bg-surface`) and GPU-composited `transform` / `opacity` animations.

| Claude Desktop Pattern | MBot Target File(s) | Adaptation Strategy (Zero `backdrop-filter`) | Priority |
| :--- | :--- | :--- | :--- |
| `collapsedStatusText` + `mergeLiveLoneStep` single-line pill | `packages/web-ui/src/features/chat/LiveTurnProcessBar.tsx`, `liveActionTitle.ts`, `processDrawer.css` | MBot already has `LiveTurnProcessBar` + `resolveLiveActionTitle`. Upgrade label transitions with a `120ms` (`--motion-snap`) `opacity`/`translateY` swap and `cds-shimmer-text-shine` (`3s linear infinite`, gradient-position only, no mask-clone overhead) on active thinking/tool labels, gated by `prefers-reduced-motion: reduce`. | **P0** |
| `.epitaxy-pill-pulse` & `.epitaxy-linear-sweep` on top-right tasks | `packages/web-ui/src/features/chat/ConversationHeaderBar.tsx`, `WorkspaceHubPane.tsx`, `BackgroundTasksSection.tsx` | Add a compact top-right background-task pill in `ConversationHeaderBar` mirroring `BackgroundTasksSection` running count; trigger a `420ms` `transform: scale(1) -> 1.05 -> 1` pulse on task start/completion and solid `--bg-elevated` + `--shadow-menu` popover (zero `backdrop-filter`). | **P0** |
| `[data-tiles-viewport]` dual-rounded split cards for `/btw` | `packages/web-ui/src/features/workspace-hub/WorkspaceHubPane.tsx`, `RightSidebarBtwTab.tsx`, `styles/tokens.css` | Frame main chat pane and `RightSidebarBtwTab` as sibling cards with `gap: 8px` on `--bg-app` canvas, each using `border-radius: var(--radius-card)` (`12px`), `1px solid var(--border-subtle)`, and `--bg-elevated` / `--bg-surface` solid fills (no `backdrop-filter`, no `-electron-corner-smoothing`). | **P1** |
| `--cds-dur-snap` (`120ms`) / `--cds-ease-snap` (`cubic-bezier(.32,.72,0,1)`) | `packages/web-ui/src/styles/tokens.css` | Add `--motion-snap: 120ms` and `--motion-ease-snap: cubic-bezier(0.32, 0.72, 0, 1)` alongside existing `--motion-fast` (`150ms`) and `--motion-ease-out` (`cubic-bezier(0.16, 1, 0.3, 1)`). | **P1** |
