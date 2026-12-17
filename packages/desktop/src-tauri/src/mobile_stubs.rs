// Purpose: Lightweight Tauri IPC command stubs and state for mobile targets (Android/iOS).
// Context: Replaces desktop process-supervision, tray, notch, and file-picker commands on #[cfg(mobile)].
// Exports: MobileAppState, MobileDesktopStatus, build_mobile_status, and mobile command handlers.
// Prerequisites: tauri 2.11.x, serde, tokio, and crate::config.

use crate::config::{load_config, save_config, validate_connection_mode, DesktopConfig};
use serde::Serialize;
use std::sync::Arc;
use tokio::sync::Mutex;
use tauri::State;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MobileDesktopStatus {
    pub daemon_url: String,
    pub daemon_port: u16,
    pub daemon_status: String,
    pub managed_by_desktop: bool,
    pub keep_daemon_alive: bool,
    pub keep_broker_alive: bool,
    pub workspace_root: Option<String>,
    pub platform: String,
    pub connection_mode: String,
    pub remote_server_url: Option<String>,
    pub remote_server_name: Option<String>,
    pub notch_island_enabled: bool,
}

pub struct MobileAppState {
    pub config: Arc<Mutex<DesktopConfig>>,
}

impl MobileAppState {
    pub fn initialize() -> Self {
        let mut cfg = load_config();
        cfg.connection_mode = "remote".to_string();
        cfg.keep_daemon_alive = false;
        cfg.keep_broker_alive = false;
        cfg.notch_island_enabled = false;
        Self {
            config: Arc::new(Mutex::new(cfg)),
        }
    }
}

pub fn mobile_platform_name() -> &'static str {
    if cfg!(target_os = "ios") {
        "ios"
    } else {
        "android"
    }
}

pub fn build_mobile_status(config: &DesktopConfig) -> MobileDesktopStatus {
    let daemon_url = config
        .active_remote_url()
        .unwrap_or("http://127.0.0.1:4310")
        .to_string();
    MobileDesktopStatus {
        daemon_url,
        daemon_port: config.daemon_port,
        daemon_status: "offline".to_string(),
        managed_by_desktop: false,
        keep_daemon_alive: false,
        keep_broker_alive: false,
        workspace_root: None,
        platform: mobile_platform_name().to_string(),
        connection_mode: "remote".to_string(),
        remote_server_url: config.remote_server_url.clone(),
        remote_server_name: config.remote_server_name.clone(),
        notch_island_enabled: false,
    }
}

fn unsupported_on_mobile<T>() -> Result<T, String> {
    Err("Not supported on mobile".to_string())
}

#[tauri::command]
pub async fn get_desktop_status(
    state: State<'_, MobileAppState>,
) -> Result<MobileDesktopStatus, String> {
    let cfg = state.config.lock().await.clone();
    Ok(build_mobile_status(&cfg))
}

#[tauri::command]
pub async fn set_daemon_port(_port: u16) -> Result<MobileDesktopStatus, String> {
    unsupported_on_mobile()
}

#[tauri::command]
pub async fn set_connection_mode(
    state: State<'_, MobileAppState>,
    mode: String,
    remote_url: Option<String>,
    remote_name: Option<String>,
) -> Result<MobileDesktopStatus, String> {
    if mode != "remote" {
        return Err("Local daemon mode is not supported on mobile".to_string());
    }
    let normalized_url = validate_connection_mode(&mode, remote_url.as_deref())?;
    let normalized_name = remote_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let cfg = {
        let mut guard = state.config.lock().await;
        guard.connection_mode = "remote".to_string();
        guard.remote_server_url = normalized_url;
        guard.remote_server_name = normalized_name;
        let _ = save_config(&guard);
        guard.clone()
    };
    Ok(build_mobile_status(&cfg))
}

#[tauri::command]
pub async fn set_keep_daemon_alive(_enabled: bool) -> Result<MobileDesktopStatus, String> {
    unsupported_on_mobile()
}

#[tauri::command]
pub async fn set_keep_broker_alive(_enabled: bool) -> Result<MobileDesktopStatus, String> {
    unsupported_on_mobile()
}

#[tauri::command]
pub async fn ensure_daemon_running() -> Result<MobileDesktopStatus, String> {
    unsupported_on_mobile()
}

#[tauri::command]
pub async fn restart_daemon() -> Result<MobileDesktopStatus, String> {
    unsupported_on_mobile()
}

#[tauri::command]
pub async fn restart_broker(_force: bool) -> Result<serde_json::Value, String> {
    unsupported_on_mobile()
}

#[tauri::command]
pub async fn show_native_notification(_title: String, _body: String) -> Result<bool, String> {
    Ok(false)
}

#[tauri::command]
pub async fn set_notch_island_enabled(_enabled: bool) -> Result<MobileDesktopStatus, String> {
    unsupported_on_mobile()
}

#[tauri::command]
pub async fn show_notch_notification(
    _kind: String,
    _title: String,
    _body: String,
    _conversation_id: Option<String>,
    _thread_id: Option<String>,
) -> Result<bool, String> {
    Ok(false)
}

#[tauri::command]
pub async fn sync_notch_recent_conversations(
    _items: Vec<serde_json::Value>,
) -> Result<(), String> {
    Ok(())
}

#[tauri::command]
pub async fn play_notification_sound(_tone: String) -> Result<bool, String> {
    Ok(false)
}

#[tauri::command]
pub async fn set_dock_badge(_count: u32) -> Result<(), String> {
    Ok(())
}

#[tauri::command]
pub async fn pick_directory(_default_path: Option<String>) -> Result<Option<String>, String> {
    unsupported_on_mobile()
}

#[tauri::command]
pub async fn pick_workspace_directory() -> Result<Option<String>, String> {
    unsupported_on_mobile()
}

#[tauri::command]
pub async fn set_window_theme_surface(_dark: bool) -> Result<(), String> {
    Ok(())
}

#[tauri::command]
pub async fn consume_pending_deep_link() -> Result<Option<String>, String> {
    Ok(None)
}

#[tauri::command]
pub async fn open_external_url(_url: String) -> Result<bool, String> {
    Ok(false)
}

#[tauri::command]
pub async fn set_desktop_locale(locale: String) -> Result<String, String> {
    Ok(crate::i18n::set_locale_pref(&locale).as_code().to_string())
}
