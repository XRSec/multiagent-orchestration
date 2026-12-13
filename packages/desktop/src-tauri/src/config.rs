// Purpose: Desktop configuration persistence and workspace root discovery for MBot.
// Context: Manages `<config_dir>/MBot/desktop-config.json` and upward workspace traversal.
// Exports: DesktopConfig, config_file_path, log_dir_path, resolve_default_state_dir, default_state_dir, load_config, save_config, resolve_workspace_root, is_valid_workspace_root.
// Prerequisites: serde, serde_json, and dirs crates.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

const APP_DIR_NAME: &str = "MBot";
const CONFIG_FILE_NAME: &str = "desktop-config.json";
#[cfg(any(desktop, test))]
const DAEMON_CLI_REL: &str = "packages/daemon-server/src/cli.ts";
pub const DEFAULT_DAEMON_PORT: u16 = 4310;
pub const MIN_DAEMON_PORT: u16 = 1024;
pub const MAX_DAEMON_PORT: u16 = 65_535;

fn default_true() -> bool {
    true
}

fn default_daemon_port() -> u16 {
    DEFAULT_DAEMON_PORT
}

fn default_connection_mode() -> String {
    "local".to_string()
}

pub fn validate_connection_mode(
    mode: &str,
    remote_url: Option<&str>,
) -> Result<Option<String>, String> {
    match mode {
        "local" => Ok(None),
        "remote" => {
            let raw = remote_url
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Remote server URL is required when connectionMode is \"remote\"".to_string())?;
            if raw.chars().any(char::is_whitespace) {
                return Err("Remote server URL must not contain whitespace".to_string());
            }
            let normalized = raw.trim_end_matches('/').to_string();
            let rest = normalized
                .strip_prefix("http://")
                .or_else(|| normalized.strip_prefix("https://"))
                .ok_or_else(|| "Remote server URL must start with http:// or https://".to_string())?;
            let host = rest.split('/').next().unwrap_or("");
            if host.is_empty() {
                return Err("Remote server URL must include a valid host".to_string());
            }
            Ok(Some(normalized))
        }
        other => Err(format!("Invalid connectionMode \"{other}\"; expected \"local\" or \"remote\"")),
    }
}

pub fn validate_daemon_port(port: u16) -> Result<u16, String> {
    if port < MIN_DAEMON_PORT {
        return Err(format!(
            "Daemon port must be between {MIN_DAEMON_PORT} and {MAX_DAEMON_PORT}, got {port}"
        ));
    }
    Ok(port)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopConfig {
    #[serde(default = "default_true")]
    pub keep_daemon_alive: bool,
    #[serde(default = "default_true")]
    pub keep_broker_alive: bool,
    #[serde(default)]
    pub restart_daemon_on_launch: bool,
    #[serde(default)]
    pub workspace_root: Option<String>,
    #[serde(default = "default_daemon_port")]
    pub daemon_port: u16,
    #[serde(default = "default_connection_mode")]
    pub connection_mode: String,
    #[serde(default)]
    pub remote_server_url: Option<String>,
    #[serde(default)]
    pub remote_server_name: Option<String>,
    #[serde(default = "default_true")]
    pub notch_island_enabled: bool,
}

impl DesktopConfig {
    #[cfg(any(desktop, test))]
    pub fn is_remote_mode(&self) -> bool {
        self.connection_mode == "remote"
    }

    pub fn active_remote_url(&self) -> Option<&str> {
        self.remote_server_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
}

impl Default for DesktopConfig {
    fn default() -> Self {
        Self {
            keep_daemon_alive: true,
            keep_broker_alive: true,
            restart_daemon_on_launch: false,
            workspace_root: None,
            daemon_port: DEFAULT_DAEMON_PORT,
            connection_mode: default_connection_mode(),
            remote_server_url: None,
            remote_server_name: None,
            notch_island_enabled: true,
        }
    }
}

pub fn config_file_path() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(APP_DIR_NAME)
        .join(CONFIG_FILE_NAME)
}

#[cfg(any(desktop, test))]
pub fn log_dir_path() -> PathBuf {
    dirs::data_local_dir()
        .or_else(dirs::cache_dir)
        .unwrap_or_else(|| PathBuf::from("."))
        .join(APP_DIR_NAME)
        .join("logs")
}

pub fn resolve_default_state_dir(
    env_override: Option<&str>,
    data_dir: Option<PathBuf>,
    config_dir: Option<PathBuf>,
) -> PathBuf {
    if let Some(trimmed) = env_override.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(trimmed);
    }
    data_dir
        .or(config_dir)
        .unwrap_or_else(|| PathBuf::from("."))
        .join(APP_DIR_NAME)
}

pub fn default_state_dir() -> PathBuf {
    let env_override = std::env::var("MBOT_STATE_DIR").ok();
    resolve_default_state_dir(
        env_override.as_deref(),
        dirs::data_dir(),
        dirs::config_dir(),
    )
}

pub fn load_config_from(path: &Path) -> DesktopConfig {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return DesktopConfig::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save_config_to(path: &Path, config: &DesktopConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|err| format!("Failed to create config dir: {err}"))?;
    }
    let json = serde_json::to_string_pretty(config)
        .map_err(|err| format!("Failed to serialize desktop config: {err}"))?;
    std::fs::write(path, format!("{json}\n"))
        .map_err(|err| format!("Failed to write desktop config: {err}"))
}

pub fn read_settings_listen_port(state_dir: &Path) -> Option<u16> {
    let raw = std::fs::read_to_string(state_dir.join("settings.json")).ok()?;
    let json: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let port = json.get("remoteAccess")?.get("listenPort")?.as_u64()?;
    let port_u16 = u16::try_from(port).ok()?;
    validate_daemon_port(port_u16).ok()
}

pub fn resolve_startup_config(
    config_path: &Path,
    state_dir: &Path,
    env_port_override: Option<&str>,
) -> DesktopConfig {
    let mut cfg = load_config_from(config_path);
    if let Some(port) = env_port_override
        .and_then(|s| s.trim().parse::<u16>().ok())
        .and_then(|p| validate_daemon_port(p).ok())
    {
        cfg.daemon_port = port;
        return cfg;
    }
    if let Some(port) = read_settings_listen_port(state_dir) {
        cfg.daemon_port = port;
    }
    cfg
}

pub fn load_config() -> DesktopConfig {
    let env_port = std::env::var("MBOT_DAEMON_PORT").ok();
    resolve_startup_config(&config_file_path(), &default_state_dir(), env_port.as_deref())
}

pub fn save_config(config: &DesktopConfig) -> Result<(), String> {
    save_config_to(&config_file_path(), config)
}

#[cfg(any(desktop, test))]
pub fn is_valid_workspace_root(path: &Path) -> bool {
    path.join(DAEMON_CLI_REL).is_file()
}

#[cfg(any(desktop, test))]
fn walk_up_for_workspace(start: &Path) -> Option<PathBuf> {
    let mut current = Some(start);
    while let Some(dir) = current {
        if is_valid_workspace_root(dir) {
            return Some(dir.to_path_buf());
        }
        current = dir.parent();
    }
    None
}

#[cfg(any(desktop, test))]
pub fn discover_workspace_root(
    env_override: Option<&str>,
    saved_root: Option<&str>,
    start_dirs: &[PathBuf],
) -> Option<PathBuf> {
    if let Some(raw) = env_override.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = PathBuf::from(raw);
        if is_valid_workspace_root(&candidate) {
            return Some(candidate);
        }
    }
    if let Some(raw) = saved_root.map(str::trim).filter(|s| !s.is_empty()) {
        let candidate = PathBuf::from(raw);
        if is_valid_workspace_root(&candidate) {
            return Some(candidate);
        }
    }
    start_dirs.iter().find_map(|dir| walk_up_for_workspace(dir))
}

#[cfg(any(desktop, test))]
pub fn resolve_workspace_root(saved_root: Option<&str>) -> Option<PathBuf> {
    let env_override = std::env::var("MBOT_WORKSPACE_ROOT").ok();
    let mut starts = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        starts.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            starts.push(parent.to_path_buf());
        }
    }
    discover_workspace_root(env_override.as_deref(), saved_root, &starts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("mbot_desktop_{label}_{nanos}"));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn default_paseo_toggles_are_true() {
        let cfg = DesktopConfig::default();
        assert!(cfg.keep_daemon_alive);
        assert!(cfg.keep_broker_alive);
        assert!(cfg.notch_island_enabled);
        assert!(!cfg.restart_daemon_on_launch);
        assert_eq!(cfg.workspace_root, None);
        assert_eq!(cfg.daemon_port, DEFAULT_DAEMON_PORT);
    }

    #[test]
    fn config_json_round_trip() {
        let dir = make_temp_dir("cfg_rt");
        let file = dir.join("MBot/desktop-config.json");
        let cfg = DesktopConfig {
            keep_daemon_alive: false,
            keep_broker_alive: false,
            restart_daemon_on_launch: true,
            workspace_root: Some("/tmp/example-ws".to_string()),
            daemon_port: 4820,
            connection_mode: "remote".to_string(),
            remote_server_url: Some("http://100.64.0.10:4310".to_string()),
            remote_server_name: Some("Linux VPS".to_string()),
            notch_island_enabled: false,
        };
        save_config_to(&file, &cfg).expect("save config");
        let loaded = load_config_from(&file);
        assert_eq!(loaded, cfg);

        let cfg_mixed = DesktopConfig {
            keep_daemon_alive: false,
            keep_broker_alive: true,
            restart_daemon_on_launch: false,
            workspace_root: None,
            daemon_port: DEFAULT_DAEMON_PORT,
            ..DesktopConfig::default()
        };
        save_config_to(&file, &cfg_mixed).expect("save config mixed");
        assert_eq!(load_config_from(&file), cfg_mixed);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_json_preserves_backward_compat_and_defaults_new_toggles_true() {
        let legacy = r#"{"keepDaemonAlive":false,"restartDaemonOnLaunch":true,"workspaceRoot":"/tmp/ws"}"#;
        let parsed: DesktopConfig = serde_json::from_str(legacy).expect("parse legacy");
        assert!(!parsed.keep_daemon_alive);
        assert!(parsed.keep_broker_alive);
        assert!(parsed.notch_island_enabled);
        assert!(parsed.restart_daemon_on_launch);
        assert_eq!(parsed.workspace_root.as_deref(), Some("/tmp/ws"));
        assert_eq!(parsed.daemon_port, DEFAULT_DAEMON_PORT);

        let empty: DesktopConfig = serde_json::from_str("{}").expect("parse empty");
        assert!(empty.keep_daemon_alive);
        assert!(empty.keep_broker_alive);
        assert!(empty.notch_island_enabled);
        assert!(!empty.restart_daemon_on_launch);
        assert_eq!(empty.daemon_port, DEFAULT_DAEMON_PORT);
        assert!(validate_daemon_port(4310).is_ok());
        assert!(validate_daemon_port(1023).is_err());
        assert_eq!(empty.connection_mode, "local");
        assert_eq!(empty.remote_server_url, None);
        assert_eq!(empty.remote_server_name, None);
        let serialized = serde_json::to_string(&empty).expect("serialize");
        assert!(serialized.contains("\"notchIslandEnabled\":true"));
    }

    #[test]
    fn validate_connection_mode_validates_modes_and_normalizes_urls() {
        assert_eq!(validate_connection_mode("local", None), Ok(None));
        assert_eq!(
            validate_connection_mode("remote", Some("https://mbot.example.com///")),
            Ok(Some("https://mbot.example.com".to_string()))
        );
        assert_eq!(
            validate_connection_mode("remote", Some("http://192.168.1.20:4310/")),
            Ok(Some("http://192.168.1.20:4310".to_string()))
        );
        assert!(validate_connection_mode("remote", None).is_err());
        assert!(validate_connection_mode("remote", Some("ftp://192.168.1.20")).is_err());
        assert!(validate_connection_mode("ssh", Some("http://127.0.0.1:4310")).is_err());
    }

    #[test]
    fn workspace_root_upward_discovery() {
        let dir = make_temp_dir("ws_walk");
        let cli_path = dir.join(DAEMON_CLI_REL);
        std::fs::create_dir_all(cli_path.parent().expect("parent")).expect("mkdirs");
        std::fs::write(&cli_path, "// cli").expect("write cli");
        let nested = dir.join("packages/desktop/src-tauri");
        std::fs::create_dir_all(&nested).expect("mkdir nested");

        let found = discover_workspace_root(None, None, &[nested]);
        assert_eq!(found, Some(dir.clone()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn env_override_takes_precedence() {
        let ws_a = make_temp_dir("ws_a");
        let ws_b = make_temp_dir("ws_b");
        for ws in [&ws_a, &ws_b] {
            let cli = ws.join(DAEMON_CLI_REL);
            std::fs::create_dir_all(cli.parent().expect("parent")).expect("mkdirs");
            std::fs::write(&cli, "// cli").expect("write cli");
        }
        let found = discover_workspace_root(
            ws_b.to_str(),
            ws_a.to_str(),
            std::slice::from_ref(&ws_a),
        );
        assert_eq!(found, Some(ws_b.clone()));
        let _ = std::fs::remove_dir_all(&ws_a);
        let _ = std::fs::remove_dir_all(&ws_b);
    }

    #[test]
    fn resolve_default_state_dir_handles_override_precedence_fallback_and_spaces() {
        let override_dir = resolve_default_state_dir(
            Some("  /custom/mbot state  "),
            Some(PathBuf::from("/home/demo/Application Support")),
            Some(PathBuf::from("/home/demo/Config")),
        );
        assert_eq!(override_dir, PathBuf::from("/custom/mbot state"));

        let from_data = resolve_default_state_dir(
            Some("   "),
            Some(PathBuf::from("/home/demo/Library/Application Support")),
            Some(PathBuf::from("/home/demo/.config")),
        );
        assert_eq!(
            from_data,
            PathBuf::from("/home/demo/Library/Application Support/MBot")
        );

        let from_config = resolve_default_state_dir(
            None,
            None,
            Some(PathBuf::from("/home/demo/.config")),
        );
        assert_eq!(from_config, PathBuf::from("/home/demo/.config/MBot"));

        let fallback_dot = resolve_default_state_dir(None, None, None);
        assert_eq!(fallback_dot, PathBuf::from("./MBot"));
    }

    #[test]
    fn default_state_dir_ends_with_mbot_when_unoverridden() {
        let resolved = default_state_dir();
        if std::env::var_os("MBOT_STATE_DIR")
            .and_then(|v| v.into_string().ok())
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
        {
            assert!(!resolved.as_os_str().is_empty());
        } else {
            assert!(
                resolved.ends_with(APP_DIR_NAME),
                "expected default_state_dir {:?} to end with {}",
                resolved,
                APP_DIR_NAME
            );
        }
    }

    #[test]
    fn resolve_startup_config_reads_settings_listen_port_and_env_override() {
        let dir = make_temp_dir("startup_port");
        let cfg_path = dir.join("desktop-config.json");
        std::fs::write(
            dir.join("settings.json"),
            r#"{"remoteAccess":{"listenPort":7026,"bindHost":"0.0.0.0"}}"#,
        )
        .expect("write settings");

        // Missing desktop-config.json -> inherits listenPort from App settings.json
        let from_settings = resolve_startup_config(&cfg_path, &dir, None);
        assert_eq!(from_settings.daemon_port, 7026);

        // Explicit MBOT_DAEMON_PORT env override takes precedence over settings.json
        let from_env = resolve_startup_config(&cfg_path, &dir, Some("8899"));
        assert_eq!(from_env.daemon_port, 8899);

        // Falls back to desktop-config.json when settings.json is absent
        let _ = std::fs::remove_file(dir.join("settings.json"));
        save_config_to(
            &cfg_path,
            &DesktopConfig {
                daemon_port: 6123,
                ..DesktopConfig::default()
            },
        )
        .expect("save desktop config");
        let from_desktop = resolve_startup_config(&cfg_path, &dir, None);
        assert_eq!(from_desktop.daemon_port, 6123);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
