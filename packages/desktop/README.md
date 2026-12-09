<!--
Purpose: Developer, build, and runtime guide for the MBot macOS Tauri 2 desktop shell.
Context: Documents local dev, app bundling (MBot.app / com.xrsec.mbot), tray behavior, 2-switch quit-persistence policy, and Apple-native rendering acceleration.
Usage: Read by operators and contributors working on `packages/desktop/`.
Prerequisites: Node >= 22.18.0, Rust >= 1.88, and macOS Xcode Command Line Tools.
-->

# MBot Desktop (`packages/desktop`)

Native desktop shell for **MBot** (`productName: "MBot"`, bundle identifier `com.xrsec.mbot`) built with **Tauri 2**, hosting `packages/web-ui` inside a layer-backed native `WKWebView` with menu bar tray support, close-to-tray + Dock reopen, automatic local Broker + Daemon supervision, a persisted 2-switch quit policy, and Apple-native Core Animation / Metal rendering optimizations.

## Prerequisites

- **Node.js** `>= 22.18.0`
- **Rust** `>= 1.88` (`rustc`, `cargo`)
- **macOS** with Xcode Command Line Tools

## Development & Build

From the repository root:

```bash
# Install desktop CLI dependencies (first time)
npm --prefix packages/desktop install

# Regenerate app & monochrome macOS tray template icons
npm --prefix packages/desktop run icons

# Run desktop app in development mode (starts Vite dev server on :15173)
npm run dev:desktop

# Build Web UI and macOS MBot.app bundle
npm run build:desktop
```

The release bundle is emitted to `packages/desktop/src-tauri/target/release/bundle/macos/MBot.app`. `Cargo.toml` also enables `[profile.dev.package."*"] opt-level = 2` so `tauri dev` runs Tauri, Tokio, and Serde dependencies with optimized native performance.

Run Rust unit tests and typechecks directly inside `packages/desktop/src-tauri`:

```bash
cd packages/desktop/src-tauri
cargo check
cargo test
```

## Runtime Behavior

- **Daemon Auto-Attach & Auto-Launch**:
  - On startup, MBot probes `http://127.0.0.1:4310/api/health` (`1200ms` timeout).
  - If an external daemon is already healthy, the app attaches to it directly (`managedByDesktop = false`) without spawning duplicate processes.
  - If offline, the app resolves Node `>= 22.18.0` (`MBOT_NODE_BIN`, `PATH`, Homebrew, or version-manager paths) and the MBot workspace root (`MBOT_WORKSPACE_ROOT`, saved desktop config, or upward directory walk) and launches detached Unix process groups for:
    1. `packages/agent-bridge/src/broker/cli.ts --state-dir <ws>/.mbot`
    2. `packages/daemon-server/src/cli.ts --workspace <ws> --state-dir <ws>/.mbot --host 127.0.0.1 --port 4310`
  - Config and logs remain stored under `<config_dir>/MBot/desktop-config.json` and `<local_data_dir>/MBot/logs/daemon.log` for full backward compatibility.
- **Close-to-Tray & Dock Reopen**:
  - Clicking the red window close button hides the window instead of terminating the app.
  - Clicking the Dock icon or the tray icon / `打开 MBot` restores and focuses the main window.
- **2-Switch Quit-Persistence Policy (`quit_policy.rs`)**:
  - `keep_daemon_alive` (`退出后保持 Daemon 运行`, default `true`) and `keep_broker_alive` (`退出后保持 Harness 守护运行`, default `true`) are persisted in `<config_dir>/MBot/desktop-config.json` and synchronized between the tray menu and the Settings Daemon page.
  - When both are `true`, quitting `MBot` leaves the local Daemon and Harness Broker running in the background.
  - Disabling either switch gracefully stops only the corresponding process on quit according to `quit_policy::execute_quit_policy`.

## Apple-Native Rendering & GPU Acceleration (`macos_accel.rs` + `Info.plist`)

All AppKit/WebKit/Core Animation calls are isolated behind `#[cfg(target_os = "macos")]` in `packages/desktop/src-tauri/src/macos_accel.rs` with zero-cost stubs on non-macOS targets:

- **Core Animation / Metal Layer Backing**: Enables `NSView::setWantsLayer(true)` on both `WKWebView` and `NSWindow::contentView`, sets `NSWindow::setOpaque(true)` with an initial `#FAF9F6` backing surface matching `tauri.conf.json`, and disables `WKWebView` horizontal back/forward navigation swipe gestures to prevent table/code-block swipe lag.
- **App Nap Prevention (`AppNapGuard`)**: Holds an `NSProcessInfo` `NSActivityUserInitiatedAllowingIdleSystemSleep` token in `AppState` for the app lifetime so macOS idle sleep stays enabled while preventing App Nap from throttling the UI or live SSE stream when switching Spaces.
- **Dynamic Theme Surface Sync (`set_window_theme_surface` IPC)**: Synchronizes native `NSWindow` background color between Light (`#FAF9F6`) and Dark (`#18181B`) on theme switches from `packages/web-ui/src/utils/desktopBridge.ts` to eliminate resize/overscroll flashes.
- **Retina / GPU Bundle Hints (`Info.plist`)**: Declares `NSHighResolutionCapable = true` and `NSSupportsAutomaticGraphicsSwitching = true` for crisp High-DPI Metal backing stores.
