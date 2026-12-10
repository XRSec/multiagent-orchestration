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
use crate::macos_accel::{self, AppNapGuard};
use crate::tray::{self, TrayState};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex as StdMutex};
use tauri::{AppHandle, Manager, State};
use tokio::sync::Mutex;

pub struct AppState {
    pub supervisor: SharedSupervisor,
    pub config: Arc<Mutex<DesktopConfig>>,
    pub is_quitting: Arc<AtomicBool>,
    pub tray: StdMutex<Option<TrayState>>,
    pub _app_nap_guard: AppNapGuard,
}

impl AppState {
    pub fn initialize() -> Self {
        let cfg = load_config();
        let supervisor = new_shared_supervisor(&cfg);
        Self {
            supervisor,
            config: Arc::new(Mutex::new(cfg)),
            is_quitting: Arc::new(AtomicBool::new(false)),
            tray: StdMutex::new(None),
            _app_nap_guard: AppNapGuard::acquire(),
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

pub fn build_osascript_args(title: &str, body: &str) -> Vec<String> {
    vec![
        "-e".to_string(),
        "on run argv".to_string(),
        "-e".to_string(),
        "display notification (item 2 of argv) with title (item 1 of argv)".to_string(),
        "-e".to_string(),
        "end run".to_string(),
        "--".to_string(),
        title.to_string(),
        body.to_string(),
    ]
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
pub async fn show_native_notification(title: String, body: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let args = build_osascript_args(&title, &body);
        let status = Command::new("/usr/bin/osascript")
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|err| format!("Failed to invoke osascript: {err}"))?;
        if !status.success() {
            return Err(format!("osascript notification exited with {status}"));
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (title, body);
    }
    Ok(())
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

    #[test]
    fn osascript_args_never_interpolate_user_text() {
        let title = "Hello \"World\"; do shell script \"evil\"";
        let body = "Line1\nLine2 'quoted'";
        let args = build_osascript_args(title, body);
        let script_joined = args[..7].join(" ");
        assert!(!script_joined.contains("evil"));
        assert!(!script_joined.contains("Line2"));
        assert_eq!(args[7], title);
        assert_eq!(args[8], body);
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
