// Purpose: macOS menu bar tray icon, daemon/broker controls, and quit-persistence toggles.
// Context: Creates the monochrome template tray icon and handles tray menu & left-click events.
// Exports: TrayState, setup_tray, show_main_window, update_tray_status, sync_tray_toggles, refresh_tray_labels.
// Prerequisites: tauri (tray-icon, image-png features), icons/tray-icon.png, crate::commands, crate::config, crate::i18n.

use crate::commands::{self, AppState};
use crate::config::DesktopConfig;
use crate::i18n;
use std::sync::atomic::Ordering;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{App, AppHandle, Manager, Runtime, Wry};

const TRAY_ID: &str = "mbot-tray";
const MENU_OPEN: &str = "tray_open";
const MENU_OPEN_WEB: &str = "tray_open_web";
const MENU_STATUS: &str = "tray_status";
const MENU_KEEP_DAEMON: &str = "tray_keep_daemon_alive";
const MENU_KEEP_BROKER: &str = "tray_keep_broker_alive";
const MENU_RESTART: &str = "tray_restart";
const MENU_RESTART_BROKER: &str = "tray_restart_broker";
const MENU_QUIT: &str = "tray_quit";

pub struct TrayState {
    open_item: MenuItem<Wry>,
    open_web_item: MenuItem<Wry>,
    status_item: MenuItem<Wry>,
    keep_daemon_item: CheckMenuItem<Wry>,
    keep_broker_item: CheckMenuItem<Wry>,
    restart_item: MenuItem<Wry>,
    restart_broker_item: MenuItem<Wry>,
    quit_item: MenuItem<Wry>,
}

pub fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(state) = app.try_state::<AppState>() {
        crate::macos_accel::sync_app_nap_guard(&state.app_nap, true);
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn format_status_label(status: &str, port: u16) -> String {
    let locale = i18n::current_locale();
    match status {
        "running" => {
            let port_str = port.to_string();
            i18n::t_fmt(locale, "tray.statusRunning", &[("port", &port_str)])
        }
        "starting" => i18n::t_for(locale, "tray.statusStarting"),
        _ => i18n::t_for(locale, "tray.statusOffline"),
    }
}

pub fn format_status_label_for_config(status: &str, cfg: &DesktopConfig) -> String {
    if cfg.is_remote_mode() {
        let locale = i18n::current_locale();
        let fallback = i18n::t_for(locale, "tray.remoteConnectedFallback");
        let name = cfg
            .remote_server_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| cfg.active_remote_url())
            .unwrap_or(&fallback);
        return i18n::t_fmt(locale, "tray.remotePrefix", &[("name", name)]);
    }
    format_status_label(status, cfg.daemon_port)
}

pub fn update_tray_status(app: &AppHandle, status: &str, cfg: &DesktopConfig) {
    let state = app.state::<AppState>();
    if let Ok(guard) = state.tray.lock() {
        if let Some(tray) = guard.as_ref() {
            let _ = tray.status_item.set_text(format_status_label_for_config(status, cfg));
        }
    };
}

pub fn refresh_tray_labels(app: &AppHandle, status: &str, cfg: &DesktopConfig) {
    let state = app.state::<AppState>();
    if let Ok(guard) = state.tray.lock() {
        if let Some(tray) = guard.as_ref() {
            let _ = tray.open_item.set_text(i18n::t("tray.open"));
            let _ = tray.open_web_item.set_text(i18n::t("tray.openWeb"));
            let _ = tray.status_item.set_text(format_status_label_for_config(status, cfg));
            let _ = tray.keep_daemon_item.set_text(i18n::t("tray.keepDaemon"));
            let _ = tray.keep_broker_item.set_text(i18n::t("tray.keepBroker"));
            let _ = tray.restart_item.set_text(i18n::t("tray.restartDaemon"));
            let _ = tray.restart_broker_item.set_text(i18n::t("tray.restartBroker"));
            let _ = tray.quit_item.set_text(i18n::t("tray.quit"));
        }
    };
}

pub fn sync_tray_toggles(app: &AppHandle, cfg: &DesktopConfig) {
    let state = app.state::<AppState>();
    if let Ok(guard) = state.tray.lock() {
        if let Some(tray) = guard.as_ref() {
            let _ = tray.keep_daemon_item.set_checked(cfg.keep_daemon_alive);
            let _ = tray.keep_broker_item.set_checked(cfg.keep_broker_alive);
        }
    };
}

fn spawn_tray_restart_daemon(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = handle.state::<AppState>();
        let cfg = state.config.lock().await.clone();
        if cfg.is_remote_mode() {
            update_tray_status(&handle, "running", &cfg);
            return;
        }
        update_tray_status(&handle, "starting", &cfg);
        match crate::daemon_supervisor::restart_daemon(&state.supervisor, &cfg).await {
            Ok(status) => update_tray_status(&handle, &status.daemon_status, &cfg),
            Err(err) => {
                eprintln!("[mbot-tray] restart_daemon failed: {err}");
                update_tray_status(&handle, "offline", &cfg);
            }
        }
    });
}

fn spawn_tray_restart_broker(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = handle.state::<AppState>();
        let cfg = state.config.lock().await.clone();
        match crate::daemon_supervisor::restart_broker(&state.supervisor, &cfg, false).await {
            Ok(outcome) if outcome.restarted => {
                eprintln!("[mbot-tray] broker restarted: pid={:?}", outcome.broker_pid);
            }
            Ok(outcome) => {
                eprintln!(
                    "[mbot-tray] broker restart blocked ({:?}): active_sessions={}",
                    outcome.code, outcome.active_sessions
                );
            }
            Err(err) => eprintln!("[mbot-tray] restart_broker failed: {err}"),
        }
    });
}

fn spawn_tray_toggle(app: &AppHandle, menu_id: &'static str) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = handle.state::<AppState>();
        let cfg = state.config.lock().await.clone();
        let result = match menu_id {
            MENU_KEEP_DAEMON => {
                commands::apply_keep_daemon_alive(&handle, &state, !cfg.keep_daemon_alive).await
            }
            MENU_KEEP_BROKER => {
                commands::apply_keep_broker_alive(&handle, &state, !cfg.keep_broker_alive).await
            }
            _ => return,
        };
        if let Err(err) = result {
            eprintln!("[mbot-tray] toggle {menu_id} failed: {err}");
        }
    });
}

fn spawn_tray_open_web(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = handle.state::<AppState>();
        let cfg = state.config.lock().await.clone();
        let url = crate::deep_link::resolve_web_ui_url(&cfg).await;
        if let Err(err) = crate::deep_link::open_external_http_url(&url) {
            eprintln!("[mbot-tray] open_web_ui failed for {url}: {err}");
        }
    });
}

fn handle_tray_menu_event(app: &AppHandle, id: &str) {
    match id {
        MENU_OPEN => show_main_window(app),
        MENU_OPEN_WEB => spawn_tray_open_web(app),
        MENU_KEEP_DAEMON => spawn_tray_toggle(app, MENU_KEEP_DAEMON),
        MENU_KEEP_BROKER => spawn_tray_toggle(app, MENU_KEEP_BROKER),
        MENU_RESTART => spawn_tray_restart_daemon(app),
        MENU_RESTART_BROKER => spawn_tray_restart_broker(app),
        MENU_QUIT => {
            let state = app.state::<AppState>();
            state.is_quitting.store(true, Ordering::SeqCst);
            app.exit(0);
        }
        _ => {}
    }
}

fn build_tray_menu(app: &App, cfg: &DesktopConfig) -> tauri::Result<(Menu<Wry>, TrayState)> {
    let open_item = MenuItem::with_id(app, MENU_OPEN, i18n::t("tray.open"), true, None::<&str>)?;
    let open_web_item = MenuItem::with_id(app, MENU_OPEN_WEB, i18n::t("tray.openWeb"), true, None::<&str>)?;
    let initial_status = format_status_label_for_config("starting", cfg);
    let status_item = MenuItem::with_id(app, MENU_STATUS, initial_status, false, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let keep_daemon_item = CheckMenuItem::with_id(
        app, MENU_KEEP_DAEMON, i18n::t("tray.keepDaemon"), true, cfg.keep_daemon_alive, None::<&str>,
    )?;
    let keep_broker_item = CheckMenuItem::with_id(
        app, MENU_KEEP_BROKER, i18n::t("tray.keepBroker"), true, cfg.keep_broker_alive, None::<&str>,
    )?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let restart_item = MenuItem::with_id(app, MENU_RESTART, i18n::t("tray.restartDaemon"), true, None::<&str>)?;
    let restart_broker_item = MenuItem::with_id(app, MENU_RESTART_BROKER, i18n::t("tray.restartBroker"), true, None::<&str>)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, MENU_QUIT, i18n::t("tray.quit"), true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &open_item, &open_web_item, &status_item, &sep1,
            &keep_daemon_item, &keep_broker_item, &sep2,
            &restart_item, &restart_broker_item, &sep3, &quit_item,
        ],
    )?;
    let tray_state = TrayState {
        open_item, open_web_item, status_item, keep_daemon_item, keep_broker_item,
        restart_item, restart_broker_item, quit_item,
    };
    Ok((menu, tray_state))
}

pub fn setup_tray(app: &App, cfg: &DesktopConfig) -> tauri::Result<TrayState> {
    let (menu, tray_state) = build_tray_menu(app, cfg)?;
    let icon = Image::from_bytes(include_bytes!("../icons/tray-icon.png"))?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("MBot")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| handle_tray_menu_event(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    #[cfg(target_os = "macos")]
    {
        builder = builder.icon_templated(icon);
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(tray_state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_status_labels_respect_active_locale_and_remote_config() {
        let _guard = i18n::lock_locale_for_test();
        i18n::set_locale_pref("en-US");
        assert_eq!(format_status_label("running", 4310), "Daemon: Running (:4310)");
        assert_eq!(format_status_label("starting", 4310), "Daemon: Starting...");
        assert_eq!(format_status_label("offline", 4310), "Daemon: Offline");

        let mut cfg = DesktopConfig::default();
        cfg.connection_mode = "remote".to_string();
        cfg.remote_server_url = Some("https://mbot.example.com".to_string());
        cfg.remote_server_name = Some("Lab Mac".to_string());
        assert_eq!(format_status_label_for_config("running", &cfg), "Remote: Lab Mac");
        cfg.remote_server_name = None;
        cfg.remote_server_url = None;
        assert_eq!(format_status_label_for_config("running", &cfg), "Remote: Connected");

        i18n::set_locale_pref("zh-CN");
        assert_eq!(
            format_status_label("running", 4310),
            i18n::t_fmt(i18n::DesktopLocale::ZhCn, "tray.statusRunning", &[("port", "4310")])
        );
        assert_eq!(
            format_status_label_for_config("running", &cfg),
            i18n::t_fmt(
                i18n::DesktopLocale::ZhCn,
                "tray.remotePrefix",
                &[("name", &i18n::t_for(i18n::DesktopLocale::ZhCn, "tray.remoteConnectedFallback"))],
            )
        );
    }
}
