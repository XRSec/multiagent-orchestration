// Purpose: Tauri IPC commands and shared AppState for the MBot desktop frontend bridge.
// Context: Exposes daemon/broker control, Paseo runtime toggles, notifications, and workspace picker.
// Exports: AppState, get_desktop_status, set_keep_daemon_alive, set_keep_broker_alive, ensure_daemon_running, restart_daemon, restart_broker, show_native_notification, pick_directory, pick_workspace_directory, set_window_theme_surface.
// Prerequisites: tauri, rfd, tokio, crate::config, crate::daemon_supervisor, crate::macos_accel, crate::tray.

use crate::config::{
    is_valid_workspace_root, load_config, save_config, save_config_to, validate_connection_mode,
    validate_daemon_port, DesktopConfig,
};
use crate::daemon_supervisor::{
    self, apply_remote_supervisor_state, build_daemon_url, build_desktop_status,
    new_shared_supervisor, BrokerRestartOutcome, DaemonStatusKind, DesktopStatus, SharedSupervisor,
};
use crate::deep_link::{self, PendingDeepLinkSlot};
use crate::macos_accel::{self, AppNapGuard};
use crate::macos_notification_activation::{
    NativeNotificationTarget, PendingNotificationActivationQueue,
};
use crate::tray::{self, TrayState};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex as StdMutex};
use tauri::{AppHandle, Manager, State};
use tokio::sync::Mutex;

pub struct AppState {
    pub supervisor: SharedSupervisor,
    pub config: Arc<Mutex<DesktopConfig>>,
    pub is_quitting: Arc<AtomicBool>,
    pub tray: StdMutex<Option<TrayState>>,
    pub app_nap: StdMutex<Option<AppNapGuard>>,
    pub pending_deep_link: PendingDeepLinkSlot,
    pub pending_notification_activations: PendingNotificationActivationQueue,
}

impl AppState {
    pub fn initialize() -> Self {
        let cfg = load_config();
        let supervisor = new_shared_supervisor(&cfg);
        Self {
            supervisor, config: Arc::new(Mutex::new(cfg)), is_quitting: Arc::new(AtomicBool::new(false)),
            tray: StdMutex::new(None), app_nap: StdMutex::new(Some(AppNapGuard::acquire())),
            pending_deep_link: PendingDeepLinkSlot::new(), pending_notification_activations: PendingNotificationActivationQueue::new(),
        }
    }
}


pub async fn apply_keep_daemon_alive(
    app: &AppHandle,
    state: &AppState,
    enabled: bool,
) -> Result<DesktopStatus, String> {
    let cfg = {
        let mut guard = state.config.lock().await;
        guard.keep_daemon_alive = enabled;
        save_config(&guard)?;
        guard.clone()
    };
    tray::sync_tray_toggles(app, &cfg);
    let sup = state.supervisor.lock().await;
    Ok(build_desktop_status(&sup, &cfg))
}

pub async fn apply_keep_broker_alive(
    app: &AppHandle,
    state: &AppState,
    enabled: bool,
) -> Result<DesktopStatus, String> {
    let cfg = {
        let mut guard = state.config.lock().await;
        guard.keep_broker_alive = enabled;
        save_config(&guard)?;
        guard.clone()
    };
    tray::sync_tray_toggles(app, &cfg);
    let sup = state.supervisor.lock().await;
    Ok(build_desktop_status(&sup, &cfg))
}


fn validate_and_save_workspace(
    selected: &Path,
    cfg: &mut DesktopConfig,
    config_path: Option<&Path>,
) -> Result<String, String> {
    if !is_valid_workspace_root(selected) {
        return Err("Selected directory is not a valid MBot workspace (missing packages/daemon-server/src/cli.ts)".to_string());
    }
    let path_str = selected.to_string_lossy().into_owned();
    cfg.workspace_root = Some(path_str.clone());
    match config_path {
        Some(path) => save_config_to(path, cfg)?,
        None => save_config(cfg)?,
    }
    Ok(path_str)
}

#[tauri::command]
pub async fn get_desktop_status(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DesktopStatus, String> {
    let cfg = state.config.lock().await.clone();
    let status = daemon_supervisor::refresh_status(&state.supervisor, &cfg).await;
    tray::update_tray_status(&app, &status.daemon_status, &cfg);
    Ok(status)
}

#[tauri::command]
pub async fn set_daemon_port(
    app: AppHandle,
    state: State<'_, AppState>,
    port: u16,
) -> Result<DesktopStatus, String> {
    let valid_port = validate_daemon_port(port)?;
    let cfg = {
        let mut guard = state.config.lock().await;
        guard.daemon_port = valid_port;
        save_config(&guard)?;
        guard.clone()
    };
    let status = {
        let mut sup = state.supervisor.lock().await;
        if !cfg.is_remote_mode() {
            sup.daemon_url = build_daemon_url(valid_port);
        }
        build_desktop_status(&sup, &cfg)
    };
    tray::update_tray_status(&app, &status.daemon_status, &cfg);
    Ok(status)
}

#[tauri::command]
pub async fn set_connection_mode(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: String,
    remote_url: Option<String>,
    remote_name: Option<String>,
) -> Result<DesktopStatus, String> {
    let normalized_url = validate_connection_mode(&mode, remote_url.as_deref())?;
    let normalized_name = remote_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let cfg = {
        let mut guard = state.config.lock().await;
        guard.connection_mode = mode;
        guard.remote_server_url = normalized_url;
        guard.remote_server_name = if guard.is_remote_mode() { normalized_name } else { None };
        save_config(&guard)?;
        guard.clone()
    };
    if cfg.is_remote_mode() {
        let status = apply_remote_supervisor_state(&state.supervisor, &cfg).await;
        tray::update_tray_status(&app, &status.daemon_status, &cfg);
        return Ok(status);
    }
    {
        let mut sup = state.supervisor.lock().await;
        sup.daemon_url = build_daemon_url(cfg.daemon_port);
        sup.status = DaemonStatusKind::Starting;
    }
    tray::update_tray_status(&app, "starting", &cfg);
    match daemon_supervisor::ensure_running(&state.supervisor, &cfg).await {
        Ok(status) => {
            tray::update_tray_status(&app, &status.daemon_status, &cfg);
            Ok(status)
        }
        Err(err) => {
            tray::update_tray_status(&app, "offline", &cfg);
            Err(err)
        }
    }
}


#[tauri::command]
pub async fn set_keep_daemon_alive(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<DesktopStatus, String> {
    apply_keep_daemon_alive(&app, &state, enabled).await
}

#[tauri::command]
pub async fn set_keep_broker_alive(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<DesktopStatus, String> {
    apply_keep_broker_alive(&app, &state, enabled).await
}

#[tauri::command]
pub async fn ensure_daemon_running(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DesktopStatus, String> {
    let cfg = state.config.lock().await.clone();
    tray::update_tray_status(&app, "starting", &cfg);
    match daemon_supervisor::ensure_running(&state.supervisor, &cfg).await {
        Ok(status) => {
            tray::update_tray_status(&app, &status.daemon_status, &cfg);
            Ok(status)
        }
        Err(err) => {
            tray::update_tray_status(&app, "offline", &cfg);
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn restart_daemon(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DesktopStatus, String> {
    let cfg = state.config.lock().await.clone();
    tray::update_tray_status(&app, "starting", &cfg);
    match daemon_supervisor::restart_daemon(&state.supervisor, &cfg).await {
        Ok(status) => {
            tray::update_tray_status(&app, &status.daemon_status, &cfg);
            Ok(status)
        }
        Err(err) => {
            tray::update_tray_status(&app, "offline", &cfg);
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn restart_broker(
    _app: AppHandle,
    state: State<'_, AppState>,
    force: bool,
) -> Result<BrokerRestartOutcome, String> {
    let cfg = state.config.lock().await.clone();
    daemon_supervisor::restart_broker(&state.supervisor, &cfg, force).await
}

#[tauri::command]
pub async fn show_native_notification(title: String, body: String, target: Option<NativeNotificationTarget>) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    { crate::macos_notif::send_macos_app_notification_with_target(&title, &body, target) }
    #[cfg(not(target_os = "macos"))]
    { let _ = (title, body, target); Ok(false) }
}

#[tauri::command]
pub async fn consume_pending_notification_activations(state: State<'_, AppState>) -> Result<Vec<NativeNotificationTarget>, String> {
    Ok(state.pending_notification_activations.drain())
}

#[tauri::command]
pub async fn set_notch_island_enabled(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<DesktopStatus, String> {
    let cfg = {
        let mut guard = state.config.lock().await;
        guard.notch_island_enabled = enabled;
        save_config(&guard)?;
        guard.clone()
    };
    crate::macos_notch::set_notch_enabled(&app, enabled);
    let sup = state.supervisor.lock().await;
    Ok(build_desktop_status(&sup, &cfg))
}

#[tauri::command]
pub async fn show_notch_notification(
    app: AppHandle,
    state: State<'_, AppState>,
    kind: String,
    title: String,
    body: String,
    conversation_id: Option<String>,
    thread_id: Option<String>,
) -> Result<bool, String> {
    let enabled = state.config.lock().await.notch_island_enabled;
    if !enabled {
        return Ok(false);
    }
    Ok(crate::macos_notch::show_notch_alert(
        &app,
        &kind,
        &title,
        &body,
        conversation_id,
        thread_id,
    ))
}

#[tauri::command]
pub async fn sync_notch_recent_conversations(
    app: AppHandle,
    items: Vec<crate::macos_notch_geometry::NotchRecentItem>,
) -> Result<(), String> {
    let sanitized = crate::macos_notch_geometry::sanitize_recent_items(items);
    crate::macos_notch::update_recent_conversations(&app, sanitized);
    Ok(())
}

#[tauri::command]
pub async fn play_notification_sound(tone: String) -> Result<bool, String> {
    Ok(crate::macos_sound::play_tone_by_name(&tone))
}

#[tauri::command]
pub async fn set_dock_badge(app: AppHandle, count: u32) -> Result<(), String> {
    crate::macos_dock::set_dock_badge(&app, count)
}

pub fn resolve_valid_default_dir(default_path: Option<&str>) -> Option<PathBuf> {
    let trimmed = default_path?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let expanded = if trimmed == "~" {
        dirs::home_dir()?
    } else if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        dirs::home_dir()?.join(rest)
    } else {
        PathBuf::from(trimmed)
    };
    if expanded.is_dir() {
        Some(expanded)
    } else {
        None
    }
}

#[tauri::command]
pub async fn pick_directory(default_path: Option<String>) -> Result<Option<String>, String> {
    let mut dialog = rfd::FileDialog::new();
    if let Some(dir) = resolve_valid_default_dir(default_path.as_deref()) {
        dialog = dialog.set_directory(dir);
    }
    let selected = dialog.pick_folder();
    Ok(selected.map(|p| p.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn pick_workspace_directory(
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    let Some(selected) = rfd::FileDialog::new().pick_folder() else {
        return Ok(None);
    };
    let path_str = {
        let mut cfg = state.config.lock().await;
        validate_and_save_workspace(&selected, &mut cfg, None)?
    };
    let mut sup = state.supervisor.lock().await;
    sup.workspace_root = Some(path_str.clone());
    Ok(Some(path_str))
}

#[tauri::command]
pub async fn set_window_theme_surface(app: AppHandle, dark: bool) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        macos_accel::apply_window_theme_surface(&window, dark)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn consume_pending_deep_link(state: State<'_, AppState>) -> Result<Option<String>, String> {
    Ok(state.pending_deep_link.take())
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<bool, String> {
    deep_link::open_external_http_url(&url)
}

#[tauri::command]
pub async fn set_desktop_locale(
    app: AppHandle,
    state: State<'_, AppState>,
    locale: String,
) -> Result<String, String> {
    let resolved = crate::i18n::set_locale_pref(&locale);
    let cfg = state.config.lock().await.clone();
    let status = state.supervisor.lock().await.status.as_str().to_string();
    tray::refresh_tray_labels(&app, &status, &cfg);
    crate::app_menu::refresh_app_menu(&app);
    crate::macos_notch::refresh_notch_locale(&app);
    Ok(resolved.as_code().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("mbot_cmd_{label}_{nanos}"));
        std::fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    #[tokio::test]
    async fn show_native_notification_returns_false_when_unbundled() {
        let delivered =
            show_native_notification("MBot".to_string(), "in-app fallback".to_string(), None)
                .await
                .expect("ok");
        assert!(!delivered);
    }

    #[tokio::test]
    async fn play_notification_sound_returns_false_for_invalid_tone() {
        let played = play_notification_sound("nonexistent_tone".to_string())
            .await
            .expect("ok");
        assert!(!played);
    }

    #[test]
    fn workspace_selection_validates_and_persists() {
        let dir = make_temp_dir("pick_ws");
        let cfg_file = dir.join("cfg.json");
        let mut cfg = DesktopConfig::default();
        assert!(validate_and_save_workspace(&dir, &mut cfg, Some(&cfg_file)).is_err());

        let cli = dir.join("packages/daemon-server/src/cli.ts");
        std::fs::create_dir_all(cli.parent().expect("parent")).expect("mkdirs");
        std::fs::write(&cli, "// cli").expect("write");

        let saved = validate_and_save_workspace(&dir, &mut cfg, Some(&cfg_file)).expect("valid");
        assert_eq!(saved, dir.to_string_lossy());
        assert_eq!(load_config_from_path(&cfg_file).workspace_root, Some(saved));
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn load_config_from_path(path: &Path) -> DesktopConfig {
        crate::config::load_config_from(path)
    }

    #[test]
    fn resolve_valid_default_dir_handles_tilde_valid_and_invalid_paths() {
        assert_eq!(resolve_valid_default_dir(None), None);
        assert_eq!(resolve_valid_default_dir(Some("")), None);
        assert_eq!(resolve_valid_default_dir(Some("   ")), None);

        let dir = make_temp_dir("default_dir");
        let dir_str = dir.to_string_lossy().into_owned();
        assert_eq!(resolve_valid_default_dir(Some(&dir_str)), Some(dir.clone()));

        let padded = format!("  {dir_str}  ");
        assert_eq!(resolve_valid_default_dir(Some(&padded)), Some(dir.clone()));

        let file_path = dir.join("not_a_dir.txt");
        std::fs::write(&file_path, "hello").expect("write");
        assert_eq!(
            resolve_valid_default_dir(Some(&file_path.to_string_lossy())),
            None
        );

        let missing = dir.join("does_not_exist");
        assert_eq!(
            resolve_valid_default_dir(Some(&missing.to_string_lossy())),
            None
        );

        if let Some(home) = dirs::home_dir() {
            if home.is_dir() {
                assert_eq!(resolve_valid_default_dir(Some("~")), Some(home.clone()));
                assert_eq!(
                    resolve_valid_default_dir(Some("~/__nonexistent_mbot_test_dir_99999")),
                    None
                );
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
