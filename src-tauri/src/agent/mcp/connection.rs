//! One live transport (stdio or HTTP) to a discovered server.

use super::*;

enum Transport {
    Stdio {
        child: tokio::process::Child,
        stdin: tokio::process::ChildStdin,
        reader: BufReader<tokio::process::ChildStdout>,
        next_id: u64,
        /// Set once a read times out or fails: the stream may hold a partially
        /// consumed line, so it can never be trusted again.
        dead: bool,
    },
    Http {
        url: String,
        headers: std::collections::BTreeMap<String, String>,
        next_id: u64,
        /// The `Mcp-Session-Id` the server returned at initialize. Streamable
        /// HTTP servers reject every later request without it (422 "expected
        /// initialize"), so it has to be echoed on each call — that missing
        /// header is why a configured server never connected before.
        session_id: Option<String>,
        client: reqwest::Client,
    },
}

pub struct McpConnection {
    server_name: String,
    transport: Transport,
}

impl McpConnection {
    pub async fn connect(
        server_name: &str,
        cfg: &McpServerConfig,
    ) -> Result<McpConnection, String> {
        let transport = match cfg {
            McpServerConfig::Stdio { command, args, env } => {
                let mut cmd = tokio::process::Command::new(command);
                cmd.args(args)
                    .envs(env)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::null());
                // MCP stdio servers need plain text framing
                cmd.env("MCP_MODE", "stdio");
                let mut child = cmd
                    .spawn()
                    .map_err(|e| format!("mcp spawn {}: {}", command, e))?;
                let stdin = child.stdin.take().ok_or("no stdin")?;
                let stdout = child.stdout.take().ok_or("no stdout")?;
                let reader = BufReader::new(stdout);
                Transport::Stdio {
                    child,
                    stdin,
                    reader,
                    next_id: 1,
                    dead: false,
                }
            }
            McpServerConfig::Http {
                url,
                headers,
                timeouts_ms,
            } => {
                let timeout = http_timeout(*timeouts_ms);
                let client = reqwest::Client::builder()
                    .timeout(timeout)
                    .build()
                    .map_err(|e| format!("mcp http client: {}", e))?;
                Transport::Http {
                    url: url.clone(),
                    headers: headers.clone(),
                    next_id: 1,
                    session_id: None,
                    client,
                }
            }
        };
        let mut conn = McpConnection {
            server_name: server_name.to_string(),
            transport,
        };
        // initialize handshake
        let result = conn
            .request(
                "initialize",
                json!({
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": {"name": "bnote", "version": "0.1.0"}
                }),
            )
            .await;
        if let Err(e) = result {
            return Err(format!("mcp initialize: {}", e));
        }
        let _ = conn.notify("notifications/initialized", json!({})).await;
        Ok(conn)
    }

    pub async fn list_tools(&mut self) -> Result<Vec<(String, String, Value)>, String> {
        let resp = self.request("tools/list", json!({})).await?;
        let mut out = Vec::new();
        if let Some(tools) = resp["tools"].as_array() {
            for t in tools {
                out.push((
                    t["name"].as_str().unwrap_or_default().to_string(),
                    t["description"].as_str().unwrap_or_default().to_string(),
                    t["inputSchema"].clone(),
                ));
            }
        }
        Ok(out)
    }

    /// Returns `(text, is_error)`: the MCP `isError` flag is part of the
    /// protocol and must reach the model as a failed tool result, not as a
    /// success with an "error:" prefix.
    pub async fn call_tool(&mut self, tool: &str, args: &Value) -> Result<(String, bool), String> {
        let resp = self
            .request("tools/call", json!({"name": tool, "arguments": args}))
            .await?;
        if let Some(err) = resp["error"].as_object() {
            return Ok((
                format!(
                    "mcp error: {}",
                    err.get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or("unknown")
                ),
                true,
            ));
        }
        let mut text = String::new();
        if let Some(content) = resp["content"].as_array() {
            for c in content {
                if c["type"] == "text" {
                    text.push_str(c["text"].as_str().unwrap_or_default());
                } else {
                    text.push_str(&format!(
                        "[{} content]",
                        c["type"].as_str().unwrap_or("other")
                    ));
                }
            }
        }
        let is_error = resp["isError"].as_bool().unwrap_or(false);
        Ok((text, is_error))
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        match &mut self.transport {
            Transport::Stdio {
                child,
                stdin,
                reader,
                next_id,
                dead,
            } => {
                if *dead {
                    return Err("mcp stdio: connection is dead after a failed read".into());
                }
                let id = *next_id;
                *next_id += 1;
                let req = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": method,
                    "params": params,
                });
                stdin
                    .write_all(format!("{}\n", req).as_bytes())
                    .await
                    .map_err(|e| format!("write: {}", e))?;
                stdin.flush().await.map_err(|e| format!("flush: {}", e))?;
                // read lines until a response with our id (skip notifications)
                loop {
                    let mut line = String::new();
                    // A timed out `read_line` may have consumed part of a line,
                    // so the connection is retired instead of being reused.
                    let n = match tokio::time::timeout(
                        STDIO_REQUEST_TIMEOUT,
                        reader.read_line(&mut line),
                    )
                    .await
                    {
                        Ok(Ok(n)) => n,
                        Ok(Err(e)) => {
                            *dead = true;
                            let _ = child.start_kill(); // best effort: the transport is already unusable
                            return Err(format!("read: {}", e));
                        }
                        Err(_) => {
                            *dead = true;
                            let _ = child.start_kill();
                            return Err(format!(
                                "mcp stdio: no response within {}s",
                                STDIO_REQUEST_TIMEOUT.as_secs()
                            ));
                        }
                    };
                    if n == 0 {
                        return Err("server closed".into());
                    }
                    let v: Value = match serde_json::from_str(line.trim()) {
                        Ok(v) => v,
                        Err(_) => continue,
                    };
                    if v["id"] == json!(id) {
                        if let Some(err) = v["error"].as_object() {
                            return Err(err
                                .get("message")
                                .and_then(|m| m.as_str())
                                .unwrap_or("unknown error")
                                .to_string());
                        }
                        return Ok(v["result"].clone());
                    }
                    // notifications / requests from the server are ignored
                }
            }
            Transport::Http {
                url,
                headers,
                next_id,
                session_id,
                client,
            } => {
                let id = *next_id;
                *next_id += 1;
                let req = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": method,
                    "params": params,
                });
                let mut rb = client
                    .post(url.as_str())
                    .header("content-type", "application/json")
                    .header("accept", "application/json, text/event-stream")
                    .header("mcp-protocol-version", "2024-11-05")
                    .body(req.to_string());
                // The session the server handed out at initialize has to ride
                // on every later request: a streamable HTTP server answers
                // "422 Unexpected message, expect initialize request" without
                // it, which is how a working server looked broken.
                if let Some(sid) = session_id.as_deref() {
                    rb = rb.header("mcp-session-id", sid);
                }
                for (k, v) in headers.iter() {
                    rb = rb.header(k.as_str(), v.as_str());
                }
                let resp = rb.send().await.map_err(|e| format!("http: {}", e))?;
                let status = resp.status();
                if let Some(sid) = resp
                    .headers()
                    .get("mcp-session-id")
                    .and_then(|v| v.to_str().ok())
                {
                    *session_id = Some(sid.to_string());
                }
                let content_type = resp
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                let body = resp.text().await.map_err(|e| format!("body: {}", e))?;
                if !status.is_success() {
                    return Err(format!("HTTP {}: {}", status, &body[..body.len().min(300)]));
                }
                let v = if content_type.contains("text/event-stream") {
                    parse_sse_response(&body, id)?
                } else {
                    let v: Value =
                        serde_json::from_str(&body).map_err(|e| format!("parse: {}", e))?;
                    if v["id"] != json!(id) {
                        return Err(format!("response id {} for request {id}", v["id"]));
                    }
                    v
                };
                if let Some(err) = v["error"].as_object() {
                    return Err(err
                        .get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or("unknown")
                        .to_string());
                }
                Ok(v["result"].clone())
            }
        }
    }

    async fn notify(&mut self, method: &str, params: Value) -> Result<(), String> {
        match &mut self.transport {
            Transport::Stdio { stdin, .. } => {
                let note = json!({"jsonrpc": "2.0", "method": method, "params": params});
                stdin
                    .write_all(format!("{}\n", note).as_bytes())
                    .await
                    .map_err(|e| e.to_string())?;
                stdin.flush().await.map_err(|e| e.to_string())
            }
            // `notifications/initialized` is not optional: servers gate the
            // tool list on it, and it carries the session like any other call
            // (the server answers 202 with no body, which is a success).
            Transport::Http {
                url,
                headers,
                session_id,
                client,
                ..
            } => {
                let note = json!({"jsonrpc": "2.0", "method": method, "params": params});
                let mut rb = client
                    .post(url.as_str())
                    .header("content-type", "application/json")
                    .header("accept", "application/json, text/event-stream")
                    .header("mcp-protocol-version", "2024-11-05")
                    .body(note.to_string());
                if let Some(sid) = session_id.as_deref() {
                    rb = rb.header("mcp-session-id", sid);
                }
                for (k, v) in headers.iter() {
                    rb = rb.header(k.as_str(), v.as_str());
                }
                let resp = rb.send().await.map_err(|e| format!("http: {}", e))?;
                if !resp.status().is_success() {
                    return Err(format!("HTTP {} notify", resp.status()));
                }
                Ok(())
            }
        }
    }
}

impl Drop for McpConnection {
    fn drop(&mut self) {
        if let Transport::Stdio { child, .. } = &mut self.transport {
            let _ = child.start_kill();
        }
    }
}
