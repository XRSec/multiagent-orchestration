<!--
Purpose: Developer, build, and runtime guide for the MBot macOS Tauri 2 desktop shell.
Context: Documents local dev, app bundling (MBot.app / com.xrsec.mbot), tray & quit policy, macOS physical notch dynamic island, deep links, notifications, and Apple-native rendering acceleration.
Usage: Read by operators and contributors working on `packages/desktop/`.
Prerequisites: Node >= 22.18.0, Rust >= 1.88, and macOS Xcode Command Line Tools.
-->

# MBot Desktop (`packages/desktop`)

Native macOS desktop shell for **MBot** (`productName: "MBot"`, bundle identifier `com.xrsec.mbot`) built with **Tauri 2**, hosting `packages/web-ui` inside a layer-backed native `WKWebView` with automatic Broker + Daemon supervision, a 2-switch quit-persistence policy, a **macOS system physical notch dynamic island**, `mbot://` deep links, native notifications + in-app event tones fallback, and Apple-native Core Animation / Metal rendering acceleration.

## Prerequisites

- **Node.js** `>= 22.18.0`
- **Rust** `>= 1.88` (`rustc`, `cargo`)
- **macOS** with Xcode Command Line Tools

## Development & Build

From the repository root:

```bash
npm --prefix packages/desktop install   # first-time desktop CLI dependencies
npm --prefix packages/desktop run icons # regenerate app & monochrome macOS tray template icons
npm run dev:desktop                     # run desktop app in dev mode (Vite :15173)
npm run build:desktop                   # build Web UI + emit macOS MBot.app / .dmg
```

Release bundles are emitted to `packages/desktop/src-tauri/target/release/bundle/macos/MBot.app`. Run Rust checks directly inside `packages/desktop/src-tauri`:

```bash
cd packages/desktop/src-tauri
cargo check
cargo test
```

## Runtime Supervision & Quit Policy

- **Daemon Auto-Attach & Auto-Launch (`daemon_supervisor.rs`, `node_resolver.rs`)**: Probes `http://127.0.0.1:4310/api/health` (`1200ms` timeout). Attaches to any healthy external daemon (`managedByDesktop = false`); if offline, resolves Node `>= 22.18.0` and the MBot workspace root (`MBOT_WORKSPACE_ROOT` or saved desktop config) and launches detached Unix process groups for `SessionRunnerBroker` (`packages/agent-bridge/src/broker/cli.ts`) and `daemon-server` (`packages/daemon-server/src/cli.ts`). Config and logs live under `<config_dir>/MBot/desktop-config.json` and `<local_data_dir>/MBot/logs/daemon.log`.
- **Close-to-Tray & Dock Reopen (`tray.rs`, `macos_dock.rs`)**: Closing the main window hides it rather than quitting; clicking the Dock icon or tray menu (`Open MBot`) restores focus.
- **2-Switch Quit-Persistence Policy (`quit_policy.rs`)**: `keep_daemon_alive` and `keep_broker_alive` (both default `true`) persist in `desktop-config.json` and sync between the tray menu and Settings. On quit, `quit_policy::execute_quit_policy` leaves enabled background processes running and gracefully stops only disabled ones.

## macOS Physical Notch, Notifications & `mbot://` Deep Links

- **macOS Physical Notch Dynamic Island (`macos_notch.rs`, `macos_notch_geometry.rs`, `macos_notch_views.rs`, `macos_notch_monitors.rs`)**: Always-resident multi-display AppKit `NSPanel` controller surfacing Idle, Alert, and Recent-Conversations views around the physical macOS hardware notch with hot-plug display sync and click-to-navigate events (macOS native desktop only; no Web notch).
- **Native Notifications & Tiered Event Tones (`macos_notif.rs`, `macos_notification_activation.rs`, `macos_sound.rs`)**: Routes backend desktop alerts through native macOS notifications with click-to-focus activation, falling back to tiered in-app audio cues when OS notifications are unavailable.
- **Sanitized `mbot://` Deep Links (`deep_link.rs`)**: Validates and queues cold/warm-start `mbot://` deep links (`MAX_DEEP_LINK_LEN = 2048`) to `mbot:deep-link` while validating external HTTP launches via `validate_external_http_url`.

## Apple-Native Rendering & GPU Acceleration (`macos_accel.rs` + `Info.plist`)

All AppKit/WebKit/Core Animation calls sit behind `#[cfg(target_os = "macos")]` in [src-tauri/src/macos_accel.rs](src-tauri/src/macos_accel.rs):

- **Core Animation / Metal Layer Backing**: Enables `NSView::setWantsLayer(true)` on `WKWebView` and `NSWindow::contentView`, sets `NSWindow::setOpaque(true)` with an initial `#FAF9F6` surface, and disables horizontal back/forward swipe navigation gestures on `WKWebView` to eliminate table/code-block scroll lag.
- **App Nap Prevention (`AppNapGuard`)**: Holds an `NSProcessInfo` `NSActivityUserInitiatedAllowingIdleSystemSleep` token for the process lifetime so macOS idle sleep still works while preventing App Nap from throttling live SSE streams across Spaces.
- **Dynamic Theme Surface Sync (`set_window_theme_surface`)**: Syncs native `NSWindow` backing color between Light (`#FAF9F6`) and Dark (`#18181B`) on Web UI theme changes via `packages/web-ui/src/utils/desktopBridge.ts`.
- **Retina / GPU Bundle Hints (`Info.plist`)**: Declares `NSHighResolutionCapable = true` and `NSSupportsAutomaticGraphicsSwitching = true`.
