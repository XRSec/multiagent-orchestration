// Purpose: Safe mbot:// deep-link sanitization, cold/warm-start queuing, and external HTTP browser launch.
// Context: Implements Track T168 Lane A protocol parsing, avatar namespace guard, and Web UI URL resolution.
// Exports: DEEP_LINK_EVENT, PendingDeepLinkSlot, sanitize_mbot_deep_link, extract_mbot_url_from_args, validate_external_http_url, open_external_http_url, resolve_web_ui_url, handle_incoming_deep_link, handle_startup_args.
// Prerequisites: tauri 2.11, serde_json, crate::commands::AppState, crate::config::DesktopConfig, crate::daemon_http, crate::tray.

use crate::commands::AppState;
use crate::config::DesktopConfig;
use crate::daemon_http;
use std::process::Command;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

pub const DEEP_LINK_EVENT: &str = "mbot:deep-link";
pub const MAX_DEEP_LINK_LEN: usize = 2048;
pub const MAX_EXTERNAL_URL_LEN: usize = 2048;
const MBOT_SCHEME: &str = "mbot://";
const SETTINGS_PROBE_TIMEOUT_MS: u64 = 1500;

#[derive(Default)]
pub struct PendingDeepLinkSlot {
    inner: Mutex<Option<String>>,
}

impl PendingDeepLinkSlot {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }

    pub fn store(&self, url: String) {
        if let Ok(mut guard) = self.inner.lock() {
            *guard = Some(url);
        }
    }

    pub fn take(&self) -> Option<String> {
        self.inner.lock().ok().and_then(|mut guard| guard.take())
    }
}

pub fn sanitize_mbot_deep_link(raw: &str) -> Option<String> {
    if raw.chars().any(char::is_control) {
        return None;
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_DEEP_LINK_LEN {
        return None;
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    let prefix = trimmed.get(..MBOT_SCHEME.len())?;
    if !prefix.eq_ignore_ascii_case(MBOT_SCHEME) {
        return None;
    }
    let rest = &trimmed[MBOT_SCHEME.len()..];
    let route = rest.split(&['/', '?', '#'][..]).next().unwrap_or("");
    // Reserve mbot://avatar/... strictly for built-in avatar icon sentinels.
    if route.is_empty() || route.eq_ignore_ascii_case("avatar") {
        return None;
    }
    Some(format!("{MBOT_SCHEME}{rest}"))
}

pub fn extract_mbot_url_from_args<I, S>(args: I) -> Option<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter()
        .find_map(|arg| sanitize_mbot_deep_link(arg.as_ref()))
}

pub fn validate_external_http_url(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > MAX_EXTERNAL_URL_LEN {
        return Err(format!(
            "External URL must be between 1 and {MAX_EXTERNAL_URL_LEN} bytes"
        ));
    }
    if raw
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '"' | '\'' | '`'))
    {
        return Err("External URL contains forbidden whitespace, control, or quote characters".to_string());
    }
    let (scheme, rest) = if raw.get(..7).is_some_and(|s| s.eq_ignore_ascii_case("http://")) {
        ("http://", &raw[7..])
    } else if raw.get(..8).is_some_and(|s| s.eq_ignore_ascii_case("https://")) {
        ("https://", &raw[8..])
    } else {
        return Err("External URL must start with http:// or https://".to_string());
    };
    let authority = rest.split(&['/', '?', '#'][..]).next().unwrap_or("");
    if authority.is_empty() || authority.starts_with(':') || authority.contains('\\') {
        return Err("External URL must include a valid host".to_string());
    }
    Ok(format!("{scheme}{rest}"))
}

pub fn open_external_http_url(raw: &str) -> Result<bool, String> {
    let url = validate_external_http_url(raw)?;
    #[cfg(target_os = "macos")]
    let spawn_result = Command::new("open").arg(&url).spawn();
    #[cfg(target_os = "windows")]
    let spawn_result = Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", &url])
        .spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let spawn_result = Command::new("xdg-open").arg(&url).spawn();
    #[cfg(not(any(target_os = "macos", target_os = "windows", unix)))]
    let spawn_result: std::io::Result<std::process::Child> = Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "Unsupported platform",
    ));

    spawn_result
        .map(|_child| true)
        .map_err(|err| format!("Failed to launch external browser: {err}"))
}

pub fn extract_public_base_url(body: &str) -> Option<String> {
    let json: serde_json::Value = serde_json::from_str(body).ok()?;
    let raw = json
        .get("data")
        .and_then(|d| d.get("remoteAccess"))
        .or_else(|| json.get("remoteAccess"))
        .and_then(|r| r.get("publicBaseUrl"))
        .and_then(|v| v.as_str())?
        .trim();
    validate_external_http_url(raw).ok()
}

pub async fn resolve_web_ui_url(cfg: &DesktopConfig) -> String {
    if cfg.is_remote_mode() {
        if let Some(remote_url) = cfg.active_remote_url() {
            if let Ok(valid) = validate_external_http_url(remote_url) {
                return valid;
            }
        }
    }
    let local_base = format!("http://127.0.0.1:{}/", cfg.daemon_port);
    if let Ok(resp) = daemon_http::http_get(&local_base, "/api/settings", SETTINGS_PROBE_TIMEOUT_MS).await {
        if resp.status_code == 200 {
            if let Some(public_url) = extract_public_base_url(&resp.body) {
                return public_url;
            }
        }
    }
    local_base
}

pub fn handle_incoming_deep_link(app_handle: &AppHandle, raw: &str) -> Option<String> {
    let valid = sanitize_mbot_deep_link(raw)?;
    if let Some(state) = app_handle.try_state::<AppState>() {
        state.pending_deep_link.store(valid.clone());
    }
    crate::tray::show_main_window(app_handle);
    let _ = app_handle.emit(DEEP_LINK_EVENT, valid.clone());
    Some(valid)
}

pub fn handle_startup_args<I, S>(app_handle: &AppHandle, args: I)
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    if let Some(url) = extract_mbot_url_from_args(args) {
        let _ = handle_incoming_deep_link(app_handle, &url);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn sanitize_accepts_canonical_mbot_routes_and_normalizes_scheme() {
        assert_eq!(
            sanitize_mbot_deep_link("mbot://open"),
            Some("mbot://open".to_string())
        );
        assert_eq!(
            sanitize_mbot_deep_link("  MBOT://chat/conv-123?msg=m1&thread=t2  "),
            Some("mbot://chat/conv-123?msg=m1&thread=t2".to_string())
        );
        assert_eq!(
            sanitize_mbot_deep_link("mbot://settings/remote"),
            Some("mbot://settings/remote".to_string())
        );
        assert_eq!(
            sanitize_mbot_deep_link("mbot://invite/Token_ABC-123"),
            Some("mbot://invite/Token_ABC-123".to_string())
        );
        assert_eq!(
            sanitize_mbot_deep_link("mbot://join?fedInvite=abc123=="),
            Some("mbot://join?fedInvite=abc123==".to_string())
        );
    }

    #[test]
    fn sanitize_rejects_avatar_namespace_and_invalid_inputs() {
        assert_eq!(sanitize_mbot_deep_link("mbot://avatar/icon/foo"), None);
        assert_eq!(sanitize_mbot_deep_link("mbot://avatar"), None);
        assert_eq!(sanitize_mbot_deep_link("mbot://AVATAR/icon/bot"), None);
        assert_eq!(sanitize_mbot_deep_link("mbot://avatar?size=32"), None);
        assert_eq!(sanitize_mbot_deep_link("mbot://"), None);
        assert_eq!(sanitize_mbot_deep_link("mbot:///open"), None);
        assert_eq!(sanitize_mbot_deep_link("https://example.com"), None);
        assert_eq!(sanitize_mbot_deep_link("mbot://open\n"), None);
        assert_eq!(sanitize_mbot_deep_link("mbot://open\x00"), None);
        assert_eq!(sanitize_mbot_deep_link("mbot://chat/c 1"), None);

        let too_long = format!("mbot://chat/{}", "a".repeat(MAX_DEEP_LINK_LEN));
        assert!(too_long.len() > MAX_DEEP_LINK_LEN);
        assert_eq!(sanitize_mbot_deep_link(&too_long), None);
    }

    #[test]
    fn pending_deep_link_slot_takes_atomically_and_overwrites() {
        let slot = PendingDeepLinkSlot::new();
        assert_eq!(slot.take(), None);
        slot.store("mbot://open".to_string());
        slot.store("mbot://settings/general".to_string());
        assert_eq!(slot.take(), Some("mbot://settings/general".to_string()));
        assert_eq!(slot.take(), None);
    }

    #[test]
    fn extract_mbot_url_from_args_finds_first_valid_deep_link() {
        let args = [
            "/Applications/MBot.app/Contents/MacOS/mbot-desktop",
            "--flag",
            "mbot://avatar/icon/ignored",
            "mbot://chat/conv-9?msg=m5",
            "mbot://open",
        ];
        assert_eq!(
            extract_mbot_url_from_args(args),
            Some("mbot://chat/conv-9?msg=m5".to_string())
        );
        assert_eq!(
            extract_mbot_url_from_args(["mbot-desktop", "https://example.com"]),
            None
        );
    }

    #[test]
    fn validate_external_http_url_accepts_http_https_and_rejects_unsafe() {
        assert_eq!(
            validate_external_http_url("http://127.0.0.1:4310/").expect("http"),
            "http://127.0.0.1:4310/"
        );
        assert_eq!(
            validate_external_http_url("HTTPS://mbot.example.com/chat?c=1").expect("https"),
            "https://mbot.example.com/chat?c=1"
        );
        assert!(validate_external_http_url("").is_err());
        assert!(validate_external_http_url("file:///etc/passwd").is_err());
        assert!(validate_external_http_url("javascript:alert(1)").is_err());
        assert!(validate_external_http_url("mbot://open").is_err());
        assert!(validate_external_http_url("http:///no-host").is_err());
        assert!(validate_external_http_url("http://:4310").is_err());
        assert!(validate_external_http_url("https://example.com\n").is_err());
        assert!(validate_external_http_url("https://example.com\r\n").is_err());
        assert!(validate_external_http_url("https://example.com\x7f").is_err());
        assert!(validate_external_http_url("https://example.com foo").is_err());
        assert!(validate_external_http_url("https://example.com\"x").is_err());
        assert!(validate_external_http_url("https://example.com'x").is_err());
        assert!(validate_external_http_url("https://example.com`x").is_err());

        let too_long = format!("https://example.com/{}", "x".repeat(MAX_EXTERNAL_URL_LEN));
        assert!(validate_external_http_url(&too_long).is_err());
    }

    #[tokio::test]
    async fn resolve_web_ui_url_prefers_remote_then_public_base_then_local_fallback() {
        let remote_cfg = DesktopConfig {
            connection_mode: "remote".to_string(),
            remote_server_url: Some("https://remote.example.com:8443".to_string()),
            ..DesktopConfig::default()
        };
        assert_eq!(
            resolve_web_ui_url(&remote_cfg).await,
            "https://remote.example.com:8443"
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.expect("accept");
            let mut buf = [0_u8; 512];
            let _ = sock.read(&mut buf).await;
            let body = r#"{"ok":true,"data":{"remoteAccess":{"publicBaseUrl":"https://pub.example.com"}}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        });

        let local_cfg = DesktopConfig {
            daemon_port: port,
            ..DesktopConfig::default()
        };
        assert_eq!(
            resolve_web_ui_url(&local_cfg).await,
            "https://pub.example.com"
        );
        server.await.expect("server");

        assert_eq!(
            resolve_web_ui_url(&local_cfg).await,
            format!("http://127.0.0.1:{port}/")
        );
    }
}
