// Purpose: Tauri 2 application bootstrap, window close-to-tray, Dock reopen, WebContent recovery, and quit lifecycle.
// Context: Wires app_menu, tray, daemon_supervisor, window_geometry, macos_accel, and IPC commands for mbot-desktop.
// Exports: run().
// Prerequisites: tauri 2.11.3, tokio runtime, and modules app_menu, commands, config, daemon_http, daemon_supervisor, macos_accel, node_resolver, quit_policy, tray, window_geometry.

mod app_menu;
mod commands;
mod config;
mod daemon_http;
mod daemon_supervisor;
mod macos_accel;
mod macos_notif;
mod node_resolver;
mod quit_policy;
mod tray;
mod window_geometry;

use commands::AppState;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Manager, RunEvent, WindowEvent};

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn spawn_startup_probe(app_handle: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let state = app_handle.state::<AppState>();
        let cfg = state.config.lock().await.clone();
        match daemon_supervisor::ensure_running_on_launch(&state.supervisor, &cfg).await {
            Ok(status) => tray::update_tray_status(&app_handle, &status.daemon_status, &cfg),
            Err(_) => tray::update_tray_status(&app_handle, "offline", &cfg),
        }
    });
}

fn handle_run_event(app_handle: &tauri::AppHandle, event: RunEvent) {
    match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            if !has_visible_windows {
                tray::show_main_window(app_handle);
            }
        }
        RunEvent::ExitRequested { .. } => {
            let state = app_handle.state::<AppState>();
            state.is_quitting.store(true, Ordering::SeqCst);
            if let Some(window) = app_handle.get_webview_window("main") {
                window_geometry::persist_main_window_bounds(&window);
            }
        }
        RunEvent::Exit => {
            let state = app_handle.state::<AppState>();
            let cfg = tauri::async_runtime::block_on(async {
                state.config.lock().await.clone()
            });
            tauri::async_runtime::block_on(quit_policy::execute_quit_policy(
                &state.supervisor,
                &cfg,
            ));
        }
        _ => {}
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app_state = AppState::initialize();
    let last_wc_reload_ms = AtomicU64::new(0);
    let builder = tauri::Builder::default()
        .manage(app_state)
        .menu(app_menu::build_app_menu)
        .on_menu_event(app_menu::handle_app_menu_event);

    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(move |webview| {
        let now = now_epoch_ms();
        let prev = last_wc_reload_ms.load(Ordering::SeqCst);
        let last_opt = if prev == 0 { None } else { Some(prev) };
        if macos_accel::should_attempt_webcontent_reload(last_opt, now) {
            last_wc_reload_ms.store(now, Ordering::SeqCst);
            eprintln!("[mbot-desktop] WKWebView WebContent process terminated; reloading.");
            let _ = webview.reload();
        }
    });

    let app = builder
        .setup(|app| {
            let state = app.state::<AppState>();
            let cfg = tauri::async_runtime::block_on(async {
                state.config.lock().await.clone()
            });
            let tray_state = tray::setup_tray(app, &cfg)?;
            if let Ok(mut guard) = state.tray.lock() {
                *guard = Some(tray_state);
            }
            if let Some(window) = app.get_webview_window("main") {
                window_geometry::restore_and_clamp_main_window(&window);
                macos_accel::configure_native_window_acceleration(&window);
            }
            spawn_startup_probe(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                if let Some(wv) = window.app_handle().get_webview_window(window.label()) {
                    window_geometry::persist_main_window_bounds(&wv);
                }
                let state = window.app_handle().state::<AppState>();
                if !state.is_quitting.load(Ordering::SeqCst) {
                    api.prevent_close();
                    macos_accel::sync_app_nap_guard(&state.app_nap, false);
                    let _ = window.hide();
                }
            }
            WindowEvent::Focused(true) => {
                let state = window.app_handle().state::<AppState>();
                macos_accel::sync_app_nap_guard(&state.app_nap, true);
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_desktop_status,
            commands::set_daemon_port,
            commands::set_connection_mode,
            commands::set_keep_daemon_alive,
            commands::set_keep_broker_alive,
            commands::ensure_daemon_running,
            commands::restart_daemon,
            commands::restart_broker,
            commands::show_native_notification,
            commands::pick_directory,
            commands::pick_workspace_directory,
            commands::set_window_theme_surface,
        ])
        .build(tauri::generate_context!())
        .expect("error while building MBot desktop application");

    app.run(handle_run_event);
}
