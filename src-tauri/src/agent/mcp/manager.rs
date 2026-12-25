//! The per-session tool catalog and the connection pool.

use super::connection::*;
use super::*;

/// All MCP connections for the app, keyed by server name.
pub struct McpManager {
    pub connections: HashMap<String, Arc<tokio::sync::Mutex<McpConnection>>>,
    /// The definitions the connections were built from. A transport can die
    /// under a running session (a streamable HTTP server sweeps idle sessions),
    /// and the replacement is built from the same approved definition.
    servers: std::collections::BTreeMap<String, McpServerConfig>,
    /// The catalog is not fixed for the life of the session: a reconnect
    /// replaces the reconnecting server's rows, so the next request declares
    /// the tools the server actually has now.
    tools: std::sync::RwLock<Vec<McpTool>>,
    pub errors: Vec<String>,
}

/// One catalog row for a server's tool, named the way the model calls it.
pub(super) fn mcp_tool(server: &str, tool: &str, description: &str, schema: Value) -> McpTool {
    McpTool {
        name: format!("mcp__{}__{}", server, tool),
        description: if description.is_empty() {
            format!("MCP tool {} from server {}", tool, server)
        } else {
            description.to_string()
        },
        input_schema: schema,
    }
}

/// Whether an error is the transport having forgotten the session rather than
/// the server refusing the call. rmcp (the Rust MCP SDK BrowserOS serves with)
/// answers `404 Session not found` once an idle session was swept, and
/// `422 Unexpected message, expect initialize request` when the id is missing.
/// Both mean the same thing: this connection needs a new handshake.
pub(super) fn is_stale_session(error: &str) -> bool {
    error.contains("Session not found") || error.contains("expect initialize request")
}

impl McpManager {
    /// Connects to every enabled server of one mode and lists their tools.
    /// A server listed in `disabled` stays in the settings file (the toggle
    /// keeps the entry) but is not started.
    pub async fn connect_all(
        servers: &std::collections::BTreeMap<String, super::McpServerConfig>,
        disabled: &[String],
    ) -> McpManager {
        let mut connections = HashMap::new();
        let mut tools = Vec::new();
        let mut errors = Vec::new();
        for (name, server_cfg) in servers {
            if disabled.iter().any(|d| d == name) {
                continue;
            }
            match McpConnection::connect(name, server_cfg).await {
                Ok(conn) => {
                    let conn = Arc::new(tokio::sync::Mutex::new(conn));
                    let mut c = conn.lock().await;
                    match c.list_tools().await {
                        Ok(list) => {
                            for (tool, desc, schema) in list {
                                tools.push(mcp_tool(name, &tool, &desc, schema));
                            }
                        }
                        Err(e) => errors.push(format!("{}: {}", name, e)),
                    }
                    connections.insert(name.clone(), conn.clone());
                }
                Err(e) => errors.push(format!("{}: {}", name, e)),
            }
        }
        McpManager {
            connections,
            servers: servers.clone(),
            tools: std::sync::RwLock::new(normalize_tools(tools)),
            errors,
        }
    }

    /// The manager of a session whose tool set has no MCP entry: no connection,
    /// no catalog, nothing to reconnect.
    pub fn empty() -> McpManager {
        McpManager {
            connections: HashMap::new(),
            servers: std::collections::BTreeMap::new(),
            tools: std::sync::RwLock::new(Vec::new()),
            errors: Vec::new(),
        }
    }

    /// The catalog a request declares. A read guard, so a caller that only
    /// needs the names does not copy the schemas.
    pub fn tools(&self) -> std::sync::RwLockReadGuard<'_, Vec<McpTool>> {
        self.tools.read().unwrap_or_else(|e| e.into_inner())
    }

    /// A manager holding a fixed catalog, for tests that only need the tool
    /// definitions (no connection, no server).
    #[cfg(test)]
    pub fn with_tools(tools: Vec<McpTool>) -> McpManager {
        let mut manager = McpManager::empty();
        manager.tools = std::sync::RwLock::new(normalize_tools(tools));
        manager
    }

    /// Replaces the catalog in place, standing in for a reconnect's fresh
    /// `tools/list` in session tests.
    #[cfg(test)]
    pub fn replace_catalog_for_test(&self, tools: Vec<McpTool>) {
        let mut guard = self.tools.write().unwrap_or_else(|e| e.into_inner());
        *guard = normalize_tools(tools);
    }

    pub async fn call(
        &self,
        server: &str,
        tool: &str,
        args: &Value,
    ) -> Result<(String, bool), String> {
        let conn = self
            .connections
            .get(server)
            .ok_or_else(|| format!("unknown mcp server: {}", server))?;
        let mut c = conn.lock().await;
        match c.call_tool(tool, args).await {
            Err(error) if is_stale_session(&error) => {
                // The session is server state with its own lifetime; the client
                // owns it. Re-handshake, take the server's current catalog (its
                // tools may have changed with the process), then retry the same
                // call once. Without this the whole session stays broken after
                // one idle sweep: every later call re-sends the dead id.
                let Some(cfg) = self.servers.get(server) else {
                    return Err(error);
                };
                let mut fresh = match McpConnection::connect(server, cfg).await {
                    Ok(conn) => conn,
                    Err(e) => {
                        return Err(format!("{}; reconnect to {} failed: {}", error, server, e))
                    }
                };
                match fresh.list_tools().await {
                    Ok(list) => self.replace_server_tools(server, list),
                    Err(e) => {
                        return Err(format!(
                            "{}; listing tools after reconnect failed: {}",
                            error, e
                        ))
                    }
                }
                *c = fresh;
                c.call_tool(tool, args).await
            }
            other => other,
        }
    }

    /// Swap one server's rows for the catalog a fresh `tools/list` returned.
    /// Rows keep the module's stability rule (sorted, deduplicated, capped) so
    /// an unchanged server still produces identical bytes.
    fn replace_server_tools(&self, server: &str, list: Vec<(String, String, Value)>) {
        let prefix = format!("mcp__{}__", server);
        let mut tools = self.tools.write().unwrap_or_else(|e| e.into_inner());
        tools.retain(|tool| !tool.name.starts_with(&prefix));
        for (tool, desc, schema) in list {
            tools.push(mcp_tool(server, &tool, &desc, schema));
        }
        *tools = normalize_tools(std::mem::take(&mut *tools));
    }
}
