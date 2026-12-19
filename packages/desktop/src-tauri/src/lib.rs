// Purpose: Tauri 2 application bootstrap, window close-to-tray, Dock reopen, WebContent recovery, and quit lifecycle.
// Context: Wires app_menu, tray, daemon_supervisor, window_geometry, macos_accel, and IPC commands for mbot-desktop.
// Exports: run().
// Prerequisites: tauri 2.11.3, tokio runtime, and modules app_menu, commands, config, daemon_http, daemon_supervisor, macos_accel, node_resolver, quit_policy, tray, window_geometry.

#[cfg(desktop)]
mod app_menu;
#[cfg(desktop)]
mod commands;
mod config;
#[cfg(desktop)]
mod daemon_http;
#[cfg(desktop)]
mod daemon_supervisor;
#[cfg(desktop)]
mod deep_link;
mod i18n;
#[cfg(desktop)]
mod macos_accel;
#[cfg(desktop)]
mod macos_dock;
#[cfg(desktop)]
mod macos_notch;
#[cfg(desktop)]
mod macos_notch_geometry;
#[cfg(all(desktop, target_os = "macos"))]
mod macos_notch_monitors;
#[cfg(all(desktop, target_os = "macos"))]
mod macos_notch_views;
#[cfg(desktop)]
mod macos_notif;
#[cfg(desktop)]
mod macos_notification_activation;
#[cfg(desktop)]
mod macos_sound;
#[cfg(mobile)]
mod mobile_stubs;
#[cfg(desktop)]
mod node_resolver;
#[cfg(desktop)]
mod quit_policy;
#[cfg(desktop)]
mod tray;
#[cfg(desktop)]
mod window_geometry;

#[cfg(desktop)]
mod desktop_runtime {
    use crate::commands::{self, AppState};
    use crate::{
        app_menu, daemon_supervisor, deep_link, macos_accel, macos_notch, macos_notif,
        macos_notification_activation, quit_policy, tray, window_geometry,
    };
    use std::sync::atomic::Ordering;
    #[cfg(target_os = "macos")]
    use std::sync::atomic::AtomicU64;
    #[cfg(target_os = "macos")]
    use std::time::{SystemTime, UNIX_EPOCH};
    use tauri::{Manager, RunEvent, WindowEvent};

    #[cfg(target_os = "macos")]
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
            RunEvent::Opened { urls } => {
                for url in urls {
                    deep_link::handle_incoming_deep_link(app_handle, url.as_str());
                }
            }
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
                macos_notch::hide_notch_island(app_handle);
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

    pub fn run_desktop() {
        let app_state = AppState::initialize();
        let builder = tauri::Builder::default()
            .manage(app_state)
            .menu(app_menu::build_app_menu)
            .on_menu_event(app_menu::handle_app_menu_event);

        #[cfg(target_os = "macos")]
        let builder = {
            let last_wc_reload_ms = AtomicU64::new(0);
            builder.on_web_content_process_terminate(move |webview| {
                let now = now_epoch_ms();
                let prev = last_wc_reload_ms.load(Ordering::SeqCst);
                let last_opt = if prev == 0 { None } else { Some(prev) };
                if macos_accel::should_attempt_webcontent_reload(last_opt, now) {
                    last_wc_reload_ms.store(now, Ordering::SeqCst);
                    eprintln!("[mbot-desktop] WKWebView WebContent process terminated; reloading.");
                    let _ = webview.reload();
                }
            })
        };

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
                macos_notch::init_notch_island(app.handle(), cfg.notch_island_enabled);
                if !macos_notification_activation::install_notification_delegate(app.handle())
                    && macos_notif::has_app_bundle()
                {
                    eprintln!("[mbot-desktop] Failed to verify UNUserNotificationCenterDelegate ownership.");
                }
                deep_link::handle_startup_args(app.handle(), std::env::args());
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
                commands::consume_pending_notification_activations,
                commands::set_notch_island_enabled,
                commands::show_notch_notification,
                commands::sync_notch_recent_conversations,
                commands::play_notification_sound,
                commands::set_dock_badge,
                commands::pick_directory,
                commands::pick_workspace_directory,
                commands::set_window_theme_surface,
                commands::consume_pending_deep_link,
                commands::open_external_url,
                commands::set_desktop_locale,
            ])
            .build(tauri::generate_context!())
            .expect("error while building MBot desktop application");

        app.run(handle_run_event);
    }
}

#[cfg(mobile)]
mod mobile_runtime {
    use crate::mobile_stubs::{self, MobileAppState};

    pub fn run_mobile() {
        tauri::Builder::default()
            .manage(MobileAppState::initialize())
            .invoke_handler(tauri::generate_handler![
                mobile_stubs::get_desktop_status,
                mobile_stubs::set_daemon_port,
                mobile_stubs::set_connection_mode,
                mobile_stubs::set_keep_daemon_alive,
                mobile_stubs::set_keep_broker_alive,
                mobile_stubs::ensure_daemon_running,
                mobile_stubs::restart_daemon,
                mobile_stubs::restart_broker,
                mobile_stubs::show_native_notification,
                mobile_stubs::set_notch_island_enabled,
                mobile_stubs::show_notch_notification,
                mobile_stubs::sync_notch_recent_conversations,
                mobile_stubs::play_notification_sound,
                mobile_stubs::set_dock_badge,
                mobile_stubs::pick_directory,
                mobile_stubs::pick_workspace_directory,
                mobile_stubs::set_window_theme_surface,
                mobile_stubs::consume_pending_deep_link,
                mobile_stubs::open_external_url,
                mobile_stubs::set_desktop_locale,
            ])
            .run(tauri::generate_context!())
            .expect("error while running MBot mobile application");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(desktop)]
    desktop_runtime::run_desktop();
    #[cfg(mobile)]
    mobile_runtime::run_mobile();
}
