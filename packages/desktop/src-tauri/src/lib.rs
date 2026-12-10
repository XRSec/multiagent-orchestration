// Purpose: Tauri 2 application bootstrap, window close-to-tray, Dock reopen, and quit lifecycle.
// Context: Wires app_menu, tray, daemon_supervisor, and IPC commands for mbot-desktop.
// Exports: run().
// Prerequisites: tauri 2.11.3, tokio runtime, and modules app_menu, commands, config, daemon_http, daemon_supervisor, node_resolver, quit_policy, tray.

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

use commands::AppState;
use std::sync::atomic::Ordering;
use tauri::{Manager, RunEvent, WindowEvent};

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
    let app = tauri::Builder::default()
        .manage(app_state)
        .menu(app_menu::build_app_menu)
        .on_menu_event(app_menu::handle_app_menu_event)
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
                macos_accel::configure_native_window_acceleration(&window);
            }
            spawn_startup_probe(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let state = window.app_handle().state::<AppState>();
                if !state.is_quitting.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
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
