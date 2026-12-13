// Purpose: Pure quit-policy target resolution and graceful Broker/Daemon shutdown execution on app exit.
// Context: Implements independent keep_daemon_alive and keep_broker_alive quit-persistence semantics.
// Exports: QuitKillTargets, resolve_quit_kill_targets, is_pid_alive, read_broker_pid_from_file, read_live_broker_pid_in_dir, read_live_broker_pid, send_sigkill, collect_quit_kill_pids, terminate_pids_gracefully, execute_quit_policy.
// Prerequisites: serde_json, tokio, crate::config, crate::daemon_http, crate::daemon_supervisor.

use crate::config::{default_state_dir, resolve_workspace_root, DesktopConfig};
use crate::daemon_http::probe_health_pids;
use crate::daemon_supervisor::{send_sigterm, SharedSupervisor};
use std::path::Path;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
#[cfg(any(unix, target_os = "windows"))]
use std::process::{Command, Stdio};
use std::time::Duration;

const QUIT_PROBE_TIMEOUT_MS: u64 = 600;
const QUIT_KILL_POLL_ATTEMPTS: usize = 10;
const QUIT_KILL_POLL_INTERVAL_MS: u64 = 250;

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuitKillTargets {
    pub stop_broker_pid: Option<u32>,
    pub stop_daemon_pid: Option<u32>,
}

#[allow(dead_code)]
pub fn resolve_quit_kill_targets(
    keep_daemon_alive: bool,
    keep_broker_alive: bool,
    daemon_pid: Option<u32>,
    broker_pid: Option<u32>,
) -> QuitKillTargets {
    QuitKillTargets {
        stop_broker_pid: if keep_broker_alive { None } else { broker_pid },
        stop_daemon_pid: if keep_daemon_alive { None } else { daemon_pid },
    }
}

#[cfg(target_os = "windows")]
const WIN_NO_WINDOW: u32 = 0x0800_0000;

pub fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }
    #[cfg(target_os = "windows")]
    {
        let filter = format!("PID eq {pid}");
        Command::new("tasklist")
            .args(["/FI", &filter, "/FO", "CSV", "/NH"])
            .creation_flags(WIN_NO_WINDOW)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()
            .is_some_and(|out| {
                out.status.success()
                    && String::from_utf8_lossy(&out.stdout).contains(&format!(",\"{pid}\","))
            })
    }
    #[cfg(not(any(unix, target_os = "windows")))]
    {
        false
    }
}

pub fn read_broker_pid_from_file(path: &Path) -> Option<u32> {
    let raw = std::fs::read_to_string(path).ok()?;
    let json: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let pid = json.get("pid")?.as_u64()?;
    u32::try_from(pid).ok().filter(|&p| p > 0)
}

pub fn read_live_broker_pid_in_dir(state_dir: &Path) -> Option<u32> {
    read_broker_pid_from_file(&state_dir.join("broker.json")).filter(|&pid| is_pid_alive(pid))
}

pub fn read_live_broker_pid(ws: &Path) -> Option<u32> {
    read_live_broker_pid_in_dir(&default_state_dir())
        .or_else(|| read_live_broker_pid_in_dir(&ws.join(".mbot")))
}

pub fn send_sigkill(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(unix)]
    {
        let pgid_arg = format!("-{pid}");
        let _ = Command::new("/bin/kill")
            .args(["-KILL", "--", &pgid_arg])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let pid_arg = pid.to_string();
        let _ = Command::new("/bin/kill")
            .args(["-KILL", &pid_arg])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(WIN_NO_WINDOW)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

fn push_unique_pid(out: &mut Vec<u32>, pid: Option<u32>) {
    if let Some(id) = pid.filter(|&p| p > 0) {
        if !out.contains(&id) {
            out.push(id);
        }
    }
}

pub fn collect_quit_kill_pids(
    keep_daemon_alive: bool,
    keep_broker_alive: bool,
    live_daemon_pid: Option<u32>,
    cached_daemon_pid: Option<u32>,
    live_broker_pid: Option<u32>,
    file_broker_pid: Option<u32>,
    cached_broker_pid: Option<u32>,
) -> Vec<u32> {
    let mut pids = Vec::new();
    if !keep_broker_alive {
        push_unique_pid(&mut pids, live_broker_pid);
        push_unique_pid(&mut pids, file_broker_pid);
        push_unique_pid(&mut pids, cached_broker_pid);
    }
    if !keep_daemon_alive {
        push_unique_pid(&mut pids, live_daemon_pid);
        push_unique_pid(&mut pids, cached_daemon_pid);
    }
    pids
}

pub async fn terminate_pids_gracefully(pids: &[u32]) {
    if pids.is_empty() {
        return;
    }
    for &pid in pids {
        let _ = send_sigterm(pid);
    }
    for _ in 0..QUIT_KILL_POLL_ATTEMPTS {
        if !pids.iter().any(|&pid| is_pid_alive(pid)) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(QUIT_KILL_POLL_INTERVAL_MS)).await;
    }
    for &pid in pids {
        if is_pid_alive(pid) {
            send_sigkill(pid);
        }
    }
}

pub async fn execute_quit_policy(supervisor: &SharedSupervisor, config: &DesktopConfig) {
    if config.is_remote_mode() {
        return;
    }
    if config.keep_daemon_alive && config.keep_broker_alive {
        return;
    }
    let (daemon_url, cached_daemon_pid, cached_broker_pid, workspace_root) = {
        let guard = supervisor.lock().await;
        (
            guard.daemon_url.clone(),
            guard.managed_daemon_pid,
            guard.managed_broker_pid,
            guard.workspace_root.clone(),
        )
    };
    let (live_daemon_pid, live_broker_pid) =
        probe_health_pids(&daemon_url, QUIT_PROBE_TIMEOUT_MS).await;
    let file_broker_pid = if !config.keep_broker_alive {
        read_live_broker_pid_in_dir(&default_state_dir()).or_else(|| {
            let preferred_root = workspace_root.as_deref().or(config.workspace_root.as_deref());
            resolve_workspace_root(preferred_root)
                .and_then(|ws| read_live_broker_pid_in_dir(&ws.join(".mbot")))
        })
    } else {
        None
    };
    let pids = collect_quit_kill_pids(
        config.keep_daemon_alive,
        config.keep_broker_alive,
        live_daemon_pid,
        cached_daemon_pid,
        live_broker_pid,
        file_broker_pid,
        cached_broker_pid,
    );
    terminate_pids_gracefully(&pids).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon_supervisor::new_shared_supervisor;

    #[test]
    fn resolve_quit_kill_targets_full_matrix() {
        let d = Some(1001);
        let b = Some(2002);

        assert_eq!(
            resolve_quit_kill_targets(true, true, d, b),
            QuitKillTargets {
                stop_broker_pid: None,
                stop_daemon_pid: None,
            }
        );
        assert_eq!(
            resolve_quit_kill_targets(false, true, d, b),
            QuitKillTargets {
                stop_broker_pid: None,
                stop_daemon_pid: d,
            }
        );
        assert_eq!(
            resolve_quit_kill_targets(true, false, d, b),
            QuitKillTargets {
                stop_broker_pid: b,
                stop_daemon_pid: None,
            }
        );
        assert_eq!(
            resolve_quit_kill_targets(false, false, d, b),
            QuitKillTargets {
                stop_broker_pid: b,
                stop_daemon_pid: d,
            }
        );
        assert_eq!(
            resolve_quit_kill_targets(false, false, None, None),
            QuitKillTargets {
                stop_broker_pid: None,
                stop_daemon_pid: None,
            }
        );
    }

    #[test]
    fn collect_quit_kill_pids_full_matrix_and_dedup() {
        assert_eq!(
            collect_quit_kill_pids(true, true, Some(11), Some(12), Some(21), Some(22), Some(23)),
            Vec::<u32>::new()
        );
        assert_eq!(
            collect_quit_kill_pids(false, true, Some(11), Some(11), Some(21), Some(22), Some(23)),
            vec![11]
        );
        assert_eq!(
            collect_quit_kill_pids(false, true, Some(11), Some(12), Some(21), Some(22), Some(23)),
            vec![11, 12]
        );
        assert_eq!(
            collect_quit_kill_pids(true, false, Some(11), Some(12), Some(21), Some(21), Some(23)),
            vec![21, 23]
        );
        assert_eq!(
            collect_quit_kill_pids(false, false, Some(11), Some(12), Some(21), Some(22), Some(11)),
            vec![21, 22, 11, 12]
        );
        assert_eq!(
            collect_quit_kill_pids(false, false, Some(0), None, None, Some(0), None),
            Vec::<u32>::new()
        );
    }

    #[test]
    fn read_broker_pid_from_file_handles_valid_missing_malformed_and_zero() {
        let dir = std::env::temp_dir().join(format!("mbot-quit-policy-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);

        let missing = dir.join("missing.json");
        assert_eq!(read_broker_pid_from_file(&missing), None);

        let valid = dir.join("valid.json");
        std::fs::write(&valid, r#"{"pid":4242,"port":9900}"#).expect("write valid");
        assert_eq!(read_broker_pid_from_file(&valid), Some(4242));

        let malformed = dir.join("malformed.json");
        std::fs::write(&malformed, "{not-json").expect("write malformed");
        assert_eq!(read_broker_pid_from_file(&malformed), None);

        let zero = dir.join("zero.json");
        std::fs::write(&zero, r#"{"pid":0}"#).expect("write zero");
        assert_eq!(read_broker_pid_from_file(&zero), None);

        let missing_pid = dir.join("no-pid.json");
        std::fs::write(&missing_pid, r#"{"port":9900}"#).expect("write no-pid");
        assert_eq!(read_broker_pid_from_file(&missing_pid), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn is_pid_alive_checks_self_and_zero() {
        assert!(!is_pid_alive(0));
        #[cfg(unix)]
        assert!(is_pid_alive(std::process::id()));
    }

    #[tokio::test]
    async fn execute_quit_policy_fast_paths_without_network_or_kill() {
        let cfg_all_alive = DesktopConfig::default();
        let sup = new_shared_supervisor(&cfg_all_alive);
        sup.lock().await.daemon_url = "http://127.0.0.1:1".to_string();
        execute_quit_policy(&sup, &cfg_all_alive).await;
    }

    #[tokio::test]
    async fn execute_quit_policy_in_remote_mode_is_strict_noop() {
        let cfg_remote = DesktopConfig {
            keep_daemon_alive: false,
            keep_broker_alive: false,
            connection_mode: "remote".to_string(),
            remote_server_url: Some("http://100.64.0.99:4310".to_string()),
            remote_server_name: Some("Tailscale VPS".to_string()),
            ..DesktopConfig::default()
        };
        let sup = new_shared_supervisor(&cfg_remote);
        {
            let mut guard = sup.lock().await;
            guard.managed_daemon_pid = Some(std::process::id());
            guard.managed_broker_pid = Some(std::process::id());
        }
        execute_quit_policy(&sup, &cfg_remote).await;
        assert!(is_pid_alive(std::process::id()));
    }

    #[test]
    fn read_live_broker_pid_in_dir_handles_spaces_live_missing_and_stale() {
        let root = std::env::temp_dir().join(format!("mbot-qp-space-{}", std::process::id()));
        let state_dir = root.join("Application Support").join("MBot");
        std::fs::create_dir_all(&state_dir).expect("mkdir space state dir");

        assert_eq!(read_live_broker_pid_in_dir(&state_dir), None);

        let broker_json = state_dir.join("broker.json");
        let self_pid = std::process::id();
        std::fs::write(&broker_json, format!(r#"{{"pid":{self_pid},"port":9900}}"#))
            .expect("write live broker json");
        assert_eq!(read_live_broker_pid_in_dir(&state_dir), Some(self_pid));

        std::fs::write(&broker_json, r#"{"pid":99999999,"port":9900}"#)
            .expect("write stale broker json");
        assert_eq!(read_live_broker_pid_in_dir(&state_dir), None);

        let _ = std::fs::remove_dir_all(&root);
    }
}
