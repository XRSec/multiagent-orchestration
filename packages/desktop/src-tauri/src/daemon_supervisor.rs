// Purpose: Broker and Daemon lifecycle supervisor with Paseo managed-daemon semantics and HTTP control.
// Context: Adopts or launches detached broker+daemon groups and handles Daemon/Broker restarts.
// Exports: DEFAULT_DAEMON_URL, DesktopStatus, BrokerRestartOutcome, ensure_running, ensure_running_on_launch, restart_daemon, restart_broker, send_sigterm.
// Prerequisites: tokio, serde, serde_json, crate::config, crate::daemon_http, crate::node_resolver, crate::quit_policy.

use crate::config::{default_state_dir, log_dir_path, resolve_workspace_root, DesktopConfig};
use crate::daemon_http::{
    extract_daemon_pid, http_get, http_post_json, probe_health, probe_health_pid, HttpResponse,
};
use crate::node_resolver::resolve_node_binary;
use crate::quit_policy::read_live_broker_pid;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::OpenOptions;
#[cfg(unix)]
use std::os::unix::process::CommandExt;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;

pub const DEFAULT_DAEMON_URL: &str = "http://127.0.0.1:4310";
const DEFAULT_HOST: &str = "127.0.0.1";
pub const HEALTH_PROBE_TIMEOUT_MS: u64 = 1200;

pub fn build_daemon_url(port: u16) -> String {
    format!("http://{DEFAULT_HOST}:{port}")
}
const RESTART_DAEMON_TIMEOUT_MS: u64 = 5000;
const RESTART_BROKER_TIMEOUT_MS: u64 = 15000;
const STARTUP_POLL_ATTEMPTS: usize = 25;
const STARTUP_POLL_INTERVAL_MS: u64 = 400;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DaemonStatusKind {
    Running,
    Starting,
    Offline,
}

impl DaemonStatusKind {
    pub fn as_str(self) -> &'static str {
        match self { Self::Running => "running", Self::Starting => "starting", Self::Offline => "offline" }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopStatus {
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrokerRestartOutcome {
    pub restarted: bool,
    pub conflict: bool,
    pub code: Option<String>,
    pub active_sessions: u32,
    pub previous_pid: Option<u32>,
    pub broker_pid: Option<u32>,
    pub message: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SupervisorState {
    pub daemon_url: String,
    pub status: DaemonStatusKind,
    pub managed_by_desktop: bool,
    pub adopted_existing: bool,
    pub managed_daemon_pid: Option<u32>,
    pub managed_broker_pid: Option<u32>,
    pub workspace_root: Option<String>,
}

impl Default for SupervisorState {
    fn default() -> Self {
        Self {
            daemon_url: DEFAULT_DAEMON_URL.to_string(), status: DaemonStatusKind::Starting,
            managed_by_desktop: false, adopted_existing: false,
            managed_daemon_pid: None, managed_broker_pid: None, workspace_root: None,
        }
    }
}

pub type SharedSupervisor = Arc<Mutex<SupervisorState>>;

pub fn new_shared_supervisor(config: &DesktopConfig) -> SharedSupervisor {
    let ws = resolve_workspace_root(config.workspace_root.as_deref()).map(|p| p.to_string_lossy().into_owned());
    let is_remote = config.is_remote_mode();
    let daemon_url = if is_remote {
        config.active_remote_url().map(str::to_string).unwrap_or_else(|| build_daemon_url(config.daemon_port))
    } else {
        build_daemon_url(config.daemon_port)
    };
    Arc::new(Mutex::new(SupervisorState {
        daemon_url,
        status: if is_remote { DaemonStatusKind::Running } else { DaemonStatusKind::Starting },
        managed_by_desktop: false,
        workspace_root: ws,
        ..SupervisorState::default()
    }))
}

#[cfg(target_os = "windows")]
const WIN_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(target_os = "windows")]
const WIN_DETACHED_FLAGS: u32 = WIN_NO_WINDOW | 0x0000_0008;

pub fn send_sigterm(pid: u32) -> Result<(), String> {
    #[cfg(unix)]
    let status = Command::new("/bin/kill").args(["-TERM", &pid.to_string()])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .status().map_err(|err| format!("Failed to invoke kill for pid {pid}: {err}"))?;
    #[cfg(target_os = "windows")]
    let status = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(WIN_NO_WINDOW).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .status().map_err(|err| format!("Failed to invoke taskkill for pid {pid}: {err}"))?;
    #[cfg(not(any(unix, target_os = "windows")))]
    {
        let _ = pid;
        return Err("Process signaling is not supported on this platform".to_string());
    }
    #[cfg(any(unix, target_os = "windows"))]
    if status.success() { Ok(()) } else { Err(format!("Terminate pid {pid} exited with {status}")) }
}

fn spawn_detached_node(node_bin: &Path, args: &[String], workspace: &Path, log_path: &Path) -> Result<u32, String> {
    if let Some(parent) = log_path.parent() {
        std::fs::create_dir_all(parent).map_err(|err| format!("Failed to create log dir: {err}"))?;
    }
    let stdout_file = OpenOptions::new().create(true).append(true).open(log_path)
        .map_err(|err| format!("Failed to open daemon log: {err}"))?;
    let stderr_file = stdout_file.try_clone().map_err(|err| format!("Failed to clone daemon log handle: {err}"))?;
    let mut cmd = Command::new(node_bin);
    cmd.args(args).current_dir(workspace)
        .stdin(Stdio::null()).stdout(Stdio::from(stdout_file)).stderr(Stdio::from(stderr_file));
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(WIN_DETACHED_FLAGS);
    let child = cmd.spawn().map_err(|err| format!("Failed to spawn detached process: {err}"))?;
    Ok(child.id())
}

fn spawn_node_entry(ws: &Path, rel_entry: &str, extra_args: &[&str]) -> Result<u32, String> {
    let node_bin = resolve_node_binary()?;
    let log_path = log_dir_path().join("daemon.log");
    let state_dir_path = default_state_dir();
    std::fs::create_dir_all(&state_dir_path)
        .map_err(|err| format!("Failed to create state dir: {err}"))?;
    let state_dir = state_dir_path.to_string_lossy().into_owned();
    let entry = ws.join(rel_entry).to_string_lossy().into_owned();
    let mut args = vec![entry, "--state-dir".to_string(), state_dir];
    args.extend(extra_args.iter().map(|s| (*s).to_string()));
    spawn_detached_node(&node_bin, &args, ws, &log_path)
}

fn spawn_daemon_only(ws: &Path, port: u16) -> Result<u32, String> {
    let ws_str = ws.to_string_lossy().into_owned();
    let port_str = port.to_string();
    spawn_node_entry(ws, "packages/daemon-server/src/cli.ts", &["--workspace", &ws_str, "--port", &port_str])
}

fn spawn_broker_and_daemon(ws: &Path, port: u16) -> Result<(u32, u32), String> {
    let broker_pid = match read_live_broker_pid(ws) {
        Some(existing_pid) => existing_pid,
        None => spawn_node_entry(ws, "packages/agent-bridge/src/broker/cli.ts", &[])?,
    };
    let daemon_pid = spawn_daemon_only(ws, port)?;
    Ok((broker_pid, daemon_pid))
}

pub fn build_desktop_status(state: &SupervisorState, config: &DesktopConfig) -> DesktopStatus {
    DesktopStatus {
        daemon_url: state.daemon_url.clone(),
        daemon_port: config.daemon_port,
        daemon_status: state.status.as_str().to_string(),
        managed_by_desktop: state.managed_by_desktop,
        keep_daemon_alive: config.keep_daemon_alive,
        keep_broker_alive: config.keep_broker_alive,
        workspace_root: state.workspace_root.clone(),
        platform: std::env::consts::OS.to_string(),
        connection_mode: config.connection_mode.clone(),
        remote_server_url: config.remote_server_url.clone(),
        remote_server_name: config.remote_server_name.clone(),
        notch_island_enabled: config.notch_island_enabled,
    }
}

pub async fn apply_remote_supervisor_state(supervisor: &SharedSupervisor, config: &DesktopConfig) -> DesktopStatus {
    let mut guard = supervisor.lock().await;
    if let Some(url) = config.active_remote_url() {
        guard.daemon_url = url.to_string();
    }
    guard.status = DaemonStatusKind::Running;
    guard.managed_by_desktop = false;
    guard.adopted_existing = false;
    build_desktop_status(&guard, config)
}

pub async fn refresh_status(supervisor: &SharedSupervisor, config: &DesktopConfig) -> DesktopStatus {
    if config.is_remote_mode() {
        return apply_remote_supervisor_state(supervisor, config).await;
    }
    let url = { supervisor.lock().await.daemon_url.clone() };
    let healthy = probe_health(&url, HEALTH_PROBE_TIMEOUT_MS).await;
    let mut guard = supervisor.lock().await;
    if healthy {
        guard.status = DaemonStatusKind::Running;
    } else if guard.status != DaemonStatusKind::Starting {
        guard.status = DaemonStatusKind::Offline;
    }
    build_desktop_status(&guard, config)
}

async fn poll_until_healthy(daemon_url: &str) -> bool {
    for _ in 0..STARTUP_POLL_ATTEMPTS {
        if probe_health(daemon_url, HEALTH_PROBE_TIMEOUT_MS).await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(STARTUP_POLL_INTERVAL_MS)).await;
    }
    false
}

pub async fn ensure_running(supervisor: &SharedSupervisor, config: &DesktopConfig) -> Result<DesktopStatus, String> {
    if config.is_remote_mode() {
        return Ok(apply_remote_supervisor_state(supervisor, config).await);
    }
    let daemon_url = { supervisor.lock().await.daemon_url.clone() };
    if probe_health(&daemon_url, HEALTH_PROBE_TIMEOUT_MS).await {
        let mut guard = supervisor.lock().await;
        guard.status = DaemonStatusKind::Running;
        if guard.managed_daemon_pid.is_none() {
            guard.adopted_existing = true;
            guard.managed_by_desktop = false;
        }
        return Ok(build_desktop_status(&guard, config));
    }
    let ws = resolve_workspace_root(config.workspace_root.as_deref())
        .ok_or_else(|| "Workspace root not found; pick MBot repo folder".to_string())?;
    {
        let mut guard = supervisor.lock().await;
        guard.status = DaemonStatusKind::Starting;
        guard.workspace_root = Some(ws.to_string_lossy().into_owned());
    }
    let (broker_pid, daemon_pid) = spawn_broker_and_daemon(&ws, config.daemon_port)?;
    let ready = poll_until_healthy(&daemon_url).await;
    let mut guard = supervisor.lock().await;
    guard.managed_broker_pid = Some(broker_pid);
    guard.managed_daemon_pid = Some(daemon_pid);
    guard.managed_by_desktop = true;
    guard.adopted_existing = false;
    guard.status = if ready { DaemonStatusKind::Running } else { DaemonStatusKind::Offline };
    Ok(build_desktop_status(&guard, config))
}

pub async fn ensure_running_on_launch(
    supervisor: &SharedSupervisor,
    config: &DesktopConfig,
) -> Result<DesktopStatus, String> {
    ensure_running(supervisor, config).await
}

async fn wait_for_restarted_daemon(
    daemon_url: &str,
    previous_pid: Option<u32>,
) -> (bool, Option<u32>) {
    for attempt in 0..STARTUP_POLL_ATTEMPTS {
        if let Ok(resp) = http_get(daemon_url, "/api/health", HEALTH_PROBE_TIMEOUT_MS).await {
            if resp.status_code == 200 {
                let new_pid = extract_daemon_pid(&resp.body);
                let pid_changed = previous_pid.is_none() || (new_pid.is_some() && new_pid != previous_pid);
                if pid_changed || (new_pid.is_none() && attempt >= 3) {
                    return (true, new_pid);
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(STARTUP_POLL_INTERVAL_MS)).await;
    }
    (false, None)
}

async fn fallback_restart_managed_daemon(
    supervisor: &SharedSupervisor,
    config: &DesktopConfig,
    daemon_url: &str,
    managed_pid: Option<u32>,
) -> Result<DesktopStatus, String> {
    let Some(pid) = managed_pid else {
        if !probe_health(daemon_url, 300).await {
            return ensure_running(supervisor, config).await;
        }
        return Err("Adopted daemon did not accept HTTP restart".to_string());
    };
    {
        let mut guard = supervisor.lock().await;
        guard.managed_daemon_pid = None;
        guard.managed_by_desktop = false;
        guard.status = DaemonStatusKind::Starting;
    }
    let _ = send_sigterm(pid);
    for _ in 0..8 {
        if !probe_health(daemon_url, 300).await {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let ws = resolve_workspace_root(config.workspace_root.as_deref())
        .ok_or_else(|| "Workspace root not found; pick MBot repo folder".to_string())?;
    let new_pid = spawn_daemon_only(&ws, config.daemon_port)?;
    let ready = poll_until_healthy(daemon_url).await;
    let mut guard = supervisor.lock().await;
    guard.managed_daemon_pid = Some(new_pid);
    guard.managed_by_desktop = true;
    guard.adopted_existing = false;
    guard.status = if ready { DaemonStatusKind::Running } else { DaemonStatusKind::Offline };
    Ok(build_desktop_status(&guard, config))
}

pub async fn restart_daemon(supervisor: &SharedSupervisor, config: &DesktopConfig) -> Result<DesktopStatus, String> {
    if config.is_remote_mode() {
        return Err("Remote server mode does not manage a local daemon".to_string());
    }
    let (daemon_url, managed_pid) = {
        let guard = supervisor.lock().await;
        let pid = if guard.managed_by_desktop { guard.managed_daemon_pid } else { None };
        (guard.daemon_url.clone(), pid)
    };
    if !probe_health(&daemon_url, HEALTH_PROBE_TIMEOUT_MS).await {
        return ensure_running(supervisor, config).await;
    }
    let previous_pid = probe_health_pid(&daemon_url, HEALTH_PROBE_TIMEOUT_MS).await;
    supervisor.lock().await.status = DaemonStatusKind::Starting;
    let http_res = http_post_json(&daemon_url, "/api/runtime/restart-daemon", "{}", RESTART_DAEMON_TIMEOUT_MS).await;
    if let Ok(resp) = http_res {
        if resp.status_code == 200 || resp.status_code == 202 {
            tokio::time::sleep(Duration::from_millis(250)).await;
            let (ready, new_pid) = wait_for_restarted_daemon(&daemon_url, previous_pid).await;
            let mut guard = supervisor.lock().await;
            guard.status = if ready { DaemonStatusKind::Running } else { DaemonStatusKind::Offline };
            if guard.managed_by_desktop {
                guard.managed_daemon_pid = new_pid.or(guard.managed_daemon_pid);
            } else {
                guard.adopted_existing = true;
            }
            return Ok(build_desktop_status(&guard, config));
        }
    }
    fallback_restart_managed_daemon(supervisor, config, &daemon_url, managed_pid).await
}

fn parse_opt_u32(val: Option<&Value>) -> Option<u32> {
    val?.as_u64().and_then(|n| u32::try_from(n).ok())
}

fn parse_broker_restart_response(resp: &HttpResponse) -> Result<BrokerRestartOutcome, String> {
    let json: Value = serde_json::from_str(&resp.body).unwrap_or(Value::Null);
    if resp.status_code == 200 {
        let data = json.get("data").unwrap_or(&Value::Null);
        return Ok(BrokerRestartOutcome {
            restarted: data.get("restarted").and_then(Value::as_bool).unwrap_or(true),
            conflict: false,
            code: None,
            active_sessions: parse_opt_u32(data.get("activeSessions")).unwrap_or(0),
            previous_pid: parse_opt_u32(data.get("previousPid")),
            broker_pid: parse_opt_u32(data.get("brokerPid")),
            message: None,
        });
    }
    if resp.status_code == 409 {
        let err = json.get("error").unwrap_or(&Value::Null);
        let code = err.get("code").and_then(Value::as_str).map(str::to_string);
        if code.as_deref() == Some("ACTIVE_SESSIONS_EXIST") {
            return Ok(BrokerRestartOutcome {
                restarted: false,
                conflict: true,
                code,
                active_sessions: parse_opt_u32(err.get("activeSessions")).unwrap_or(0),
                previous_pid: None,
                broker_pid: None,
                message: err.get("message").and_then(Value::as_str).map(str::to_string),
            });
        }
    }
    let err_msg = json.get("error").and_then(|e| e.get("message")).and_then(Value::as_str).unwrap_or(&resp.body);
    Err(format!("Broker restart failed (HTTP {}): {err_msg}", resp.status_code))
}

pub async fn restart_broker(supervisor: &SharedSupervisor, _config: &DesktopConfig, force: bool) -> Result<BrokerRestartOutcome, String> {
    let daemon_url = { supervisor.lock().await.daemon_url.clone() };
    let body = if force { r#"{"force":true}"# } else { r#"{"force":false}"# };
    let resp = http_post_json(&daemon_url, "/api/runtime/restart-broker", body, RESTART_BROKER_TIMEOUT_MS).await?;
    let outcome = parse_broker_restart_response(&resp)?;
    if outcome.restarted && outcome.broker_pid.is_some() {
        let mut guard = supervisor.lock().await;
        if guard.managed_by_desktop { guard.managed_broker_pid = outcome.broker_pid; }
    }
    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_mock_supervisor(responses: Vec<(u16, &str)>) -> (DesktopConfig, SharedSupervisor, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let url = format!("http://{}", listener.local_addr().expect("addr"));
        let owned: Vec<(u16, String)> = responses.into_iter().map(|(c, b)| (c, b.to_string())).collect();
        let server = tokio::spawn(async move {
            for (code, body) in owned {
                let (mut sock, _) = listener.accept().await.expect("accept");
                let mut buf = [0_u8; 1024];
                let _ = sock.read(&mut buf).await;
                let st = match code { 200 => "200 OK", 202 => "202 Accepted", 409 => "409 Conflict", _ => "500 ERR" };
                let resp = format!("HTTP/1.1 {st}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });
        let cfg = DesktopConfig::default();
        let sup = new_shared_supervisor(&cfg);
        sup.lock().await.daemon_url = url;
        (cfg, sup, server)
    }


    #[tokio::test]
    async fn restart_daemon_adopted_http_202_transitions_pid() {
        let (cfg, sup, server) = spawn_mock_supervisor(vec![
            (200, r#"{"ok":true,"data":{"ok":true,"daemonPid":1001}}"#),
            (200, r#"{"ok":true,"data":{"ok":true,"daemonPid":1001}}"#),
            (202, r#"{"ok":true,"data":{"restarting":true,"previousPid":1001,"brokerPreserved":true}}"#),
            (200, r#"{"ok":true,"data":{"ok":true,"daemonPid":2002}}"#),
        ]).await;
        let status = restart_daemon(&sup, &cfg).await.expect("restart_daemon");
        assert_eq!(status.daemon_status, "running");
        assert!(!status.managed_by_desktop);
        server.await.expect("server");
    }

    #[tokio::test]
    async fn remote_mode_skips_local_spawn_and_health_probe() {
        let cfg = DesktopConfig {
            connection_mode: "remote".to_string(),
            remote_server_url: Some("https://remote.example.com".to_string()),
            remote_server_name: Some("Remote VPS".to_string()),
            workspace_root: Some("/nonexistent-workspace".to_string()),
            ..DesktopConfig::default()
        };
        let sup = new_shared_supervisor(&cfg);
        let launched = ensure_running_on_launch(&sup, &cfg).await.expect("remote launch");
        assert_eq!(launched.connection_mode, "remote");
        assert_eq!(launched.daemon_status, "running");
        assert_eq!(launched.daemon_url, "https://remote.example.com");
        assert!(!launched.managed_by_desktop);
        let refreshed = refresh_status(&sup, &cfg).await;
        assert_eq!(refreshed.daemon_status, "running");
        assert_eq!(refreshed.daemon_url, "https://remote.example.com");
    }

    #[tokio::test]
    async fn restart_broker_handles_409_and_200() {
        let (cfg, sup, server) = spawn_mock_supervisor(vec![
            (409, r#"{"ok":false,"error":{"code":"ACTIVE_SESSIONS_EXIST","message":"2 active sessions","activeSessions":2}}"#),
            (200, r#"{"ok":true,"data":{"restarted":true,"previousPid":3001,"brokerPid":3002,"activeSessions":0}}"#),
        ]).await;
        let conflict = restart_broker(&sup, &cfg, false).await.expect("409 outcome");
        assert!(!conflict.restarted && conflict.conflict && conflict.active_sessions == 2);
        assert_eq!(conflict.code.as_deref(), Some("ACTIVE_SESSIONS_EXIST"));
        let forced = restart_broker(&sup, &cfg, true).await.expect("200 outcome");
        assert!(forced.restarted && !forced.conflict && forced.active_sessions == 0);
        assert_eq!((forced.previous_pid, forced.broker_pid), (Some(3001), Some(3002)));
        server.await.expect("server");
    }
}
