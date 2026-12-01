//! MCP unit tests.

use super::connection::*;
use super::manager::*;

use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[test]
fn the_sse_parser_matches_the_response_id_not_the_last_data_line() {
    // BrowserOS's real shape: an empty heartbeat event first, then the reply.
    let body = "data: \nid: 0\nretry: 3000\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"ok\":true}}\n\n";
    let v = parse_sse_response(body, 7).expect("the reply is in the second event");
    assert_eq!(v["result"]["ok"], true);
}

#[test]
fn the_sse_parser_joins_multi_line_data_and_skips_notifications() {
    let body = concat!(
        "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\n\n",
        "data: {\"jsonrpc\":\"2.0\",\n",
        "data: \"id\":9,\"result\":{\"tools\":[]}}\n\n",
    );
    let v = parse_sse_response(body, 9).expect("multi-line data is one payload");
    assert!(v["result"]["tools"].is_array());
}

#[test]
fn the_sse_parser_refuses_a_stream_without_our_response() {
    let e = parse_sse_response("data: {\"id\":1}\n\n", 4).unwrap_err();
    assert!(e.contains("no response for request 4"), "{e}");
}

#[test]
fn the_per_server_timeout_is_honoured_and_clamped() {
    assert_eq!(http_timeout(None), std::time::Duration::from_secs(60));
    assert_eq!(
        http_timeout(Some(120_000)),
        std::time::Duration::from_secs(120)
    );
    assert_eq!(http_timeout(Some(0)), std::time::Duration::from_secs(1));
}

/// Reads one HTTP/1.1 request: the head plus `content-length` bytes of body.
async fn read_request(stream: &mut tokio::net::TcpStream) -> Option<(String, String)> {
    let mut buf = Vec::new();
    loop {
        let mut chunk = [0u8; 4096];
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
        let text = String::from_utf8_lossy(&buf).to_string();
        if let Some(pos) = text.find("\r\n\r\n") {
            let head = text[..pos].to_string();
            let len = head
                .lines()
                .find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    if k.eq_ignore_ascii_case("content-length") {
                        v.trim().parse::<usize>().ok()
                    } else {
                        None
                    }
                })
                .unwrap_or(0);
            let body_start = pos + 4;
            while text.len() < body_start + len {
                let mut more = [0u8; 4096];
                let n = stream.read(&mut more).await.ok()?;
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&more[..n]);
                let text = String::from_utf8_lossy(&buf).to_string();
                if text.len() >= body_start + len {
                    break;
                }
            }
            let text = String::from_utf8_lossy(&buf).to_string();
            let body = text.get(body_start..).unwrap_or("").to_string();
            return Some((head, body));
        }
    }
}

async fn respond(
    stream: &mut tokio::net::TcpStream,
    status: &str,
    content_type: &str,
    extra: &str,
    body: &str,
) {
    let resp = format!(
        "HTTP/1.1 {status}\r\ncontent-type: {content_type}\r\n{extra}content-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes()).await;
    let _ = stream.flush().await;
}

/// A fake streamable-HTTP MCP server that behaves like the real thing: it
/// hands out a session at initialize and answers 422 to anything that does
/// not echo it back.
async fn fake_mcp_server() -> (String, Arc<std::sync::Mutex<Vec<(String, bool)>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let seen: Arc<std::sync::Mutex<Vec<(String, bool)>>> =
        Arc::new(std::sync::Mutex::new(Vec::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let Some((head, body)) = read_request(&mut stream).await else {
                continue;
            };
            let value: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            let method = value["method"].as_str().unwrap_or_default().to_string();
            let has_session = head
                .to_ascii_lowercase()
                .contains("mcp-session-id: test-session");
            log.lock()
                .map(|mut g| g.push((method.clone(), has_session)))
                .unwrap_or(());
            match method.as_str() {
                "initialize" => {
                    let body = "data: \nid: 0\nretry: 3000\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{\"tools\":{}}}}\n\n";
                    respond(
                        &mut stream,
                        "200 OK",
                        "text/event-stream",
                        "mcp-session-id: test-session\r\n",
                        body,
                    )
                    .await;
                }
                _ if !has_session => {
                    respond(
                        &mut stream,
                        "422 Unprocessable Entity",
                        "text/plain",
                        "",
                        "Unexpected message, expect initialize request",
                    )
                    .await;
                }
                "notifications/initialized" => {
                    respond(&mut stream, "202 Accepted", "text/plain", "", "").await;
                }
                "tools/list" => {
                    let id = value["id"].clone();
                    let body = format!("data: {{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{\"tools\":[{{\"name\":\"tabs\",\"description\":\"tabs\",\"inputSchema\":{{\"type\":\"object\"}}}}]}}}}\n\n");
                    respond(
                        &mut stream,
                        "200 OK",
                        "text/event-stream",
                        "mcp-session-id: test-session\r\n",
                        &body,
                    )
                    .await;
                }
                _ => {
                    respond(&mut stream, "200 OK", "application/json", "", "{}").await;
                }
            }
        }
    });
    (format!("http://{addr}/mcp"), seen)
}

#[tokio::test]
async fn the_probe_checks_live_servers_and_reports_scope_disabled_and_unused() {
    use crate::agent::settings::{McpScope, McpSource};
    let (url, seen) = fake_mcp_server().await;
    let mut servers = std::collections::BTreeMap::new();
    servers.insert(
        "live".to_string(),
        McpServerConfig::Http {
            url,
            headers: std::collections::BTreeMap::new(),
            timeouts_ms: Some(5_000),
        },
    );
    // Port 1 refuses at once, so a dead server costs no timeout here.
    servers.insert(
        "dead".to_string(),
        McpServerConfig::Http {
            url: "http://127.0.0.1:1/mcp".to_string(),
            headers: std::collections::BTreeMap::new(),
            timeouts_ms: Some(1_000),
        },
    );
    servers.insert(
        "off".to_string(),
        McpServerConfig::Stdio {
            command: "true".to_string(),
            args: Vec::new(),
            env: std::collections::BTreeMap::new(),
        },
    );
    let mut sources = std::collections::BTreeMap::new();
    for (name, scope) in [
        ("live", McpScope::User),
        ("dead", McpScope::Project),
        ("off", McpScope::Local),
    ] {
        sources.insert(
            name.to_string(),
            McpSource {
                scope,
                path: std::path::PathBuf::from(format!("/{name}/settings.json")),
            },
        );
    }
    let trust = crate::agent::trust::TrustStore::load_from(
        std::path::Path::new("/tmp/bnote-mcp-probe"),
        None,
    );
    let rows = probe_all(&servers, &["off".to_string()], &sources, &trust, true).await;
    let row = |name: &str| rows.iter().find(|r| r.name == name).expect(name);
    assert_eq!(row("live").state, "connected");
    assert_eq!(row("live").tools, 1);
    assert_eq!(row("live").scope, "user");
    assert_eq!(row("dead").state, "error");
    assert!(row("dead").error.is_some());
    assert_eq!(row("dead").scope, "project");
    assert_eq!(row("off").state, "disabled");
    assert!(!row("off").enabled);
    assert_eq!(row("off").scope, "local");
    let seen = seen.lock().map(|g| g.clone()).unwrap_or_default();
    assert!(
        !seen.is_empty(),
        "a live server must be checked, the disabled one must not be started"
    );
}

#[tokio::test]
async fn the_probe_connects_nothing_when_the_mode_has_no_mcp_tool() {
    use crate::agent::settings::{McpScope, McpSource};
    let (url, seen) = fake_mcp_server().await;
    let mut servers = std::collections::BTreeMap::new();
    servers.insert(
        "live".to_string(),
        McpServerConfig::Http {
            url,
            headers: std::collections::BTreeMap::new(),
            timeouts_ms: Some(5_000),
        },
    );
    let mut sources = std::collections::BTreeMap::new();
    sources.insert(
        "live".to_string(),
        McpSource {
            scope: McpScope::User,
            path: std::path::PathBuf::from("/v/settings.json"),
        },
    );
    let trust = crate::agent::trust::TrustStore::load_from(
        std::path::Path::new("/tmp/bnote-mcp-probe"),
        None,
    );
    let rows = probe_all(&servers, &[], &sources, &trust, false).await;
    assert_eq!(rows[0].state, "unused");
    assert!(rows[0].enabled);
    let seen = seen.lock().map(|g| g.clone()).unwrap_or_default();
    assert!(seen.is_empty(), "no MCP tool, no connection: {seen:?}");
}

fn tool(name: &str, description: &str) -> McpTool {
    McpTool {
        name: name.to_string(),
        description: description.to_string(),
        input_schema: serde_json::json!({"type": "object"}),
    }
}

#[test]
fn the_catalog_is_sorted_deduped_and_capped() {
    let long = "x ".repeat(2_000);
    let catalog = normalize_tools(vec![
        tool("mcp__b__z", "second server"),
        tool("mcp__a__y", &long),
        tool("mcp__a__y", "duplicate name, later definition"),
        tool("mcp__a__x", "first tool"),
    ]);
    let names: Vec<&str> = catalog.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(names, vec!["mcp__a__x", "mcp__a__y", "mcp__b__z"]);
    assert_eq!(
        catalog[1].description.chars().count(),
        MAX_DESCRIPTION,
        "a huge description is cut to the cap"
    );
    assert_eq!(
        catalog[1].description,
        normalize_tools(vec![tool("mcp__a__y", &long)])[0].description,
        "normalization is idempotent, so the bytes are stable"
    );
}

#[test]
fn a_qualified_name_splits_into_server_and_tool() {
    assert_eq!(
        split_name("mcp__github__create_issue"),
        Some(("github", "create_issue"))
    );
    assert_eq!(split_name("mcp__my_server__t"), Some(("my_server", "t")));
    assert_eq!(split_name("mcp__broken"), None);
    assert_eq!(split_name("Read"), None);
}

#[tokio::test]
async fn an_unapproved_project_server_is_reported_but_never_started() {
    use crate::agent::settings::{McpScope, McpSource};
    let (url, seen) = fake_mcp_server().await;
    let mut servers = std::collections::BTreeMap::new();
    servers.insert(
        "repo".to_string(),
        McpServerConfig::Http {
            url,
            headers: std::collections::BTreeMap::new(),
            timeouts_ms: Some(5_000),
        },
    );
    let mut sources = std::collections::BTreeMap::new();
    sources.insert(
        "repo".to_string(),
        McpSource {
            scope: McpScope::Project,
            path: std::path::PathBuf::from("/p/.mcp.json"),
        },
    );
    let tag = format!("bnote-mcp-untrusted-{}", std::process::id());
    let home = std::env::temp_dir().join(&tag);
    let trust = crate::agent::trust::TrustStore::load_from(&home, Some(std::path::Path::new("/p")));
    let rows = probe_all(&servers, &[], &sources, &trust, true).await;
    assert_eq!(rows[0].state, "untrusted");
    assert!(!rows[0].trusted);
    let seen = seen.lock().map(|g| g.clone()).unwrap_or_default();
    assert!(
        seen.is_empty(),
        "an unapproved server must not be spawned: {seen:?}"
    );
}

#[tokio::test]
async fn an_http_server_connects_and_its_session_rides_on_every_later_request() {
    // The reported failure: the settings held a reachable streamable-HTTP
    // server, yet the panel said the connection failed. The transport never
    // kept the session id, so initialize succeeded and everything after it
    // was rejected with 422.
    let (url, seen) = fake_mcp_server().await;
    let cfg = McpServerConfig::Http {
        url,
        headers: std::collections::BTreeMap::new(),
        timeouts_ms: Some(5_000),
    };
    let mut conn = McpConnection::connect("fake", &cfg).await.expect("connect");
    let tools = conn.list_tools().await.expect("tools/list");
    assert_eq!(tools.len(), 1, "the tool list came back");
    let seen = seen.lock().map(|g| g.clone()).unwrap_or_default();
    let methods: Vec<&str> = seen.iter().map(|(m, _)| m.as_str()).collect();
    assert_eq!(
        methods,
        vec!["initialize", "notifications/initialized", "tools/list"],
        "the handshake sends initialized and then lists tools"
    );
    assert!(
        seen.iter().skip(1).all(|(_, has)| *has),
        "every request after initialize must echo the session id: {seen:?}"
    );
}

#[tokio::test]
async fn a_swept_session_is_rehandshaked_and_the_call_retried_once() {
    // What BrowserOS neo does after `CLAW_SESSION_IDLE_MS` of silence: the
    // session is swept and the next request with that id answers 404
    // "Session not found". The manager must own the session lifecycle —
    // otherwise one idle sweep breaks every later call in the session.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let methods: Arc<std::sync::Mutex<Vec<String>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let log = methods.clone();
    tokio::spawn(async move {
        let mut sessions = 0u32;
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let Some((head, body)) = read_request(&mut stream).await else {
                continue;
            };
            let value: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            let method = value["method"].as_str().unwrap_or_default().to_string();
            log.lock().map(|mut g| g.push(method.clone())).unwrap_or(());
            let lower = head.to_ascii_lowercase();
            let carries_first = lower.contains("mcp-session-id: session-1");
            match method.as_str() {
                "initialize" => {
                    sessions += 1;
                    let head = format!("mcp-session-id: session-{}\r\n", sessions);
                    respond(
                        &mut stream,
                        "200 OK",
                        "text/event-stream",
                        &head,
                        "data: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{\"tools\":{}}}}\n\n",
                    )
                    .await;
                }
                "tools/call" if carries_first => {
                    // Only the newest session is alive: the first one was
                    // swept, exactly like an idle eviction. The handshake
                    // and the first tools/list had already succeeded.
                    respond(
                        &mut stream,
                        "404 Not Found",
                        "text/plain",
                        "",
                        "Not Found: Session not found",
                    )
                    .await;
                }
                "notifications/initialized" => {
                    respond(&mut stream, "202 Accepted", "text/plain", "", "").await
                }
                "tools/list" => {
                    let id = value["id"].clone();
                    // The second handshake meets a server that now has two
                    // tools: the catalog must follow.
                    let extra = if sessions > 1 {
                        ",{\"name\":\"run\",\"description\":\"run\",\"inputSchema\":{\"type\":\"object\"}}"
                    } else {
                        ""
                    };
                    let body = format!("data: {{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{\"tools\":[{{\"name\":\"tabs\",\"description\":\"tabs\",\"inputSchema\":{{\"type\":\"object\"}}}}{extra}]}}}}\n\n");
                    respond(&mut stream, "200 OK", "text/event-stream", "", &body).await;
                }
                "tools/call" => {
                    let id = value["id"].clone();
                    let body = format!("data: {{\"jsonrpc\":\"2.0\",\"id\":{id},\"result\":{{\"content\":[{{\"type\":\"text\",\"text\":\"ok\"}}]}}}}\n\n");
                    respond(&mut stream, "200 OK", "text/event-stream", "", &body).await;
                }
                _ => respond(&mut stream, "200 OK", "text/event-stream", "", "").await,
            }
        }
    });
    let cfg = McpServerConfig::Http {
        url: format!("http://{addr}/mcp"),
        headers: std::collections::BTreeMap::new(),
        timeouts_ms: Some(5_000),
    };
    let mut servers = std::collections::BTreeMap::new();
    servers.insert("svc".to_string(), cfg);
    let manager = McpManager::connect_all(&servers, &[]).await;
    assert_eq!(manager.tools().len(), 1);

    let (text, is_error) = manager
        .call("svc", "tabs", &json!({"action": "list"}))
        .await
        .expect("the retried call succeeds");
    assert_eq!(text, "ok");
    assert!(!is_error);

    let names: Vec<String> = manager.tools().iter().map(|t| t.name.clone()).collect();
    assert_eq!(
        names,
        vec!["mcp__svc__run", "mcp__svc__tabs"],
        "the catalog follows the reconnected server"
    );
    let methods = methods.lock().map(|g| g.clone()).unwrap_or_default();
    assert_eq!(
        methods,
        vec![
            "initialize",
            "notifications/initialized",
            "tools/list",
            "tools/call",
            "initialize",
            "notifications/initialized",
            "tools/list",
            "tools/call",
        ],
        "one re-handshake, then exactly one retry"
    );
}
