// Purpose: Lightweight raw tokio TCP HTTP/1.1 client and health probe helpers for MBot daemon.
// Context: Provides GET/POST JSON requests and /api/health PID inspection without extra HTTP crate deps.
// Exports: HttpResponse, extract_host_port, is_http_200_response, http_get, http_post_json, probe_health, extract_daemon_pid, extract_broker_pid, probe_health_pid, probe_health_pids.
// Prerequisites: tokio (net, io, time), serde_json.

use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    pub status_code: u16,
    pub body: String,
}

pub fn extract_host_port(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    let without_scheme = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .unwrap_or(trimmed);
    let authority = without_scheme.split('/').next().unwrap_or("");
    if authority.is_empty() {
        return Err(format!("Invalid daemon URL: {url}"));
    }
    Ok(authority.to_string())
}

#[allow(dead_code)]
pub fn is_http_200_response(raw: &str) -> bool {
    parse_status_code(raw) == Some(200)
}

fn parse_status_code(raw: &str) -> Option<u16> {
    let first_line = raw.lines().next()?;
    let mut parts = first_line.split_whitespace();
    let proto = parts.next()?;
    let code = parts.next()?;
    if proto.starts_with("HTTP/1.") {
        code.parse::<u16>().ok()
    } else {
        None
    }
}

fn find_header_end(buf: &[u8]) -> Option<(usize, usize)> {
    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
        return Some((pos, pos + 4));
    }
    buf.windows(2)
        .position(|w| w == b"\n\n")
        .map(|pos| (pos, pos + 2))
}

fn parse_content_length(headers: &str) -> Option<usize> {
    for line in headers.lines() {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("content-length") {
                return value.trim().parse::<usize>().ok();
            }
        }
    }
    None
}

fn decode_chunked_body(raw_body: &str) -> String {
    let mut out = String::new();
    let mut rest = raw_body;
    while !rest.is_empty() {
        let Some((size_line, after_size)) = rest.split_once("\r\n") else {
            break;
        };
        let hex = size_line.split(';').next().unwrap_or("").trim();
        let Ok(size) = usize::from_str_radix(hex, 16) else {
            break;
        };
        if size == 0 || after_size.len() < size {
            break;
        }
        out.push_str(&after_size[..size]);
        rest = after_size[size..].strip_prefix("\r\n").unwrap_or("");
    }
    out
}

pub fn parse_http_response(raw: &str) -> Result<HttpResponse, String> {
    let status_code =
        parse_status_code(raw).ok_or_else(|| "Malformed HTTP response status line".to_string())?;
    let Some((hdr_end, body_start)) = find_header_end(raw.as_bytes()) else {
        return Ok(HttpResponse {
            status_code,
            body: String::new(),
        });
    };
    let headers = &raw[..hdr_end];
    let raw_body = &raw[body_start..];
    let is_chunked = headers
        .to_ascii_lowercase()
        .contains("transfer-encoding: chunked");
    let body = if is_chunked {
        decode_chunked_body(raw_body)
    } else {
        raw_body.to_string()
    };
    Ok(HttpResponse { status_code, body })
}

async fn read_http_stream(stream: &mut TcpStream) -> Result<String, String> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0_u8; 2048];
    loop {
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|err| format!("HTTP read failed: {err}"))?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some((hdr_end, body_start)) = find_header_end(&buf) {
            let headers = String::from_utf8_lossy(&buf[..hdr_end]);
            if let Some(len) = parse_content_length(&headers) {
                if buf.len().saturating_sub(body_start) >= len {
                    break;
                }
            }
        }
        if buf.len() > 1024 * 1024 {
            return Err("HTTP response exceeded 1 MiB limit".to_string());
        }
    }
    String::from_utf8(buf).map_err(|err| format!("HTTP response is not valid UTF-8: {err}"))
}

async fn send_http_request(
    base_url: &str,
    request_builder: impl FnOnce(&str) -> String,
    timeout_ms: u64,
) -> Result<HttpResponse, String> {
    let host_port = extract_host_port(base_url)?;
    let req = request_builder(&host_port);
    let fut = async move {
        let mut stream = TcpStream::connect(&host_port)
            .await
            .map_err(|err| format!("TCP connect to {host_port} failed: {err}"))?;
        stream
            .write_all(req.as_bytes())
            .await
            .map_err(|err| format!("HTTP write failed: {err}"))?;
        let raw = read_http_stream(&mut stream).await?;
        parse_http_response(&raw)
    };
    tokio::time::timeout(Duration::from_millis(timeout_ms), fut)
        .await
        .map_err(|_| format!("HTTP request to {base_url} timed out after {timeout_ms}ms"))?
}

pub async fn http_get(
    base_url: &str,
    path: &str,
    timeout_ms: u64,
) -> Result<HttpResponse, String> {
    send_http_request(
        base_url,
        |host_port| {
            format!("GET {path} HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\n\r\n")
        },
        timeout_ms,
    )
    .await
}

pub async fn http_post_json(
    base_url: &str,
    path: &str,
    json_body: &str,
    timeout_ms: u64,
) -> Result<HttpResponse, String> {
    send_http_request(
        base_url,
        |host_port| {
            format!(
                "POST {path} HTTP/1.1\r\nHost: {host_port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                json_body.len(),
                json_body
            )
        },
        timeout_ms,
    )
    .await
}

pub async fn probe_health(daemon_url: &str, timeout_ms: u64) -> bool {
    matches!(
        http_get(daemon_url, "/api/health", timeout_ms).await,
        Ok(resp) if resp.status_code == 200
    )
}

pub fn extract_daemon_pid(body: &str) -> Option<u32> {
    let json: serde_json::Value = serde_json::from_str(body).ok()?;
    let pid = json.get("data")?.get("daemonPid")?.as_u64()?;
    u32::try_from(pid).ok()
}

pub fn extract_broker_pid(body: &str) -> Option<u32> {
    let json: serde_json::Value = serde_json::from_str(body).ok()?;
    let pid = json.get("data")?.get("broker")?.get("pid")?.as_u64()?;
    u32::try_from(pid).ok()
}

pub async fn probe_health_pid(daemon_url: &str, timeout_ms: u64) -> Option<u32> {
    let resp = http_get(daemon_url, "/api/health", timeout_ms).await.ok()?;
    if resp.status_code != 200 {
        return None;
    }
    extract_daemon_pid(&resp.body)
}

pub async fn probe_health_pids(daemon_url: &str, timeout_ms: u64) -> (Option<u32>, Option<u32>) {
    let Ok(resp) = http_get(daemon_url, "/api/health", timeout_ms).await else {
        return (None, None);
    };
    if resp.status_code != 200 {
        return (None, None);
    }
    (
        extract_daemon_pid(&resp.body),
        extract_broker_pid(&resp.body),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn extract_host_port_parses_and_rejects() {
        assert_eq!(
            extract_host_port("http://127.0.0.1:4310").expect("http"),
            "127.0.0.1:4310"
        );
        assert_eq!(
            extract_host_port("https://localhost:4310/api/health").expect("https"),
            "localhost:4310"
        );
        assert!(extract_host_port("http:///api/health").is_err());
        assert!(extract_host_port("   ").is_err());
    }

    #[test]
    fn parses_200_202_409_and_chunked_responses() {
        let r200 = parse_http_response("HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}").expect("200");
        assert!(is_http_200_response("HTTP/1.1 200 OK\r\n\r\n{}"));
        assert!(!is_http_200_response("HTTP/1.1 202 Accepted\r\n\r\n{}"));
        assert_eq!(r200.status_code, 200);
        assert_eq!(r200.body, "{\"ok\":true}");

        let r202 = parse_http_response("HTTP/1.1 202 Accepted\r\n\r\n{\"restarting\":true}").expect("202");
        assert_eq!(r202.status_code, 202);

        let r409 = parse_http_response("HTTP/1.1 409 Conflict\r\n\r\n{\"ok\":false}").expect("409");
        assert_eq!(r409.status_code, 409);

        let chunked = parse_http_response(
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{\"ok\": \r\n5\r\ntrue}\r\n0\r\n\r\n",
        )
        .expect("chunked");
        assert_eq!(chunked.status_code, 200);
        assert_eq!(chunked.body, "{\"ok\": true}");
    }

    #[test]
    fn extract_broker_pid_handles_present_null_and_missing() {
        assert_eq!(
            extract_broker_pid(r#"{"ok":true,"data":{"daemonPid":100,"broker":{"pid":200}}}"#),
            Some(200)
        );
        assert_eq!(
            extract_broker_pid(r#"{"ok":true,"data":{"broker":{"pid":null}}}"#),
            None
        );
        assert_eq!(extract_broker_pid(r#"{"ok":true,"data":{}}"#), None);
        assert_eq!(extract_broker_pid("not json"), None);
    }

    #[tokio::test]
    async fn probe_health_and_pid_against_mock_server() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let handle = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut sock, _) = listener.accept().await.expect("accept");
                let mut buf = [0_u8; 512];
                let _ = sock.read(&mut buf).await;
                let body = r#"{"ok":true,"data":{"ok":true,"daemonPid":4242,"broker":{"pid":5353}}}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });
        let url = format!("http://{addr}");
        assert!(probe_health(&url, 1200).await);
        assert_eq!(probe_health_pid(&url, 1200).await, Some(4242));
        assert_eq!(probe_health_pids(&url, 1200).await, (Some(4242), Some(5353)));
        handle.await.expect("server");
        assert!(!probe_health(&url, 250).await);
        assert_eq!(probe_health_pids(&url, 250).await, (None, None));
    }
}
