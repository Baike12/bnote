//! Minimal MCP client: stdio (JSON-RPC over process stdio) and streamable HTTP.
//! Lifecycle: initialize → initialized → tools/list → tools/call.

use super::McpServerConfig;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

/// Upper bound for one stdio request round trip. A server that accepted the
/// spawn but never answers (a wrong command, a missing runtime, a server that
/// waits on a TTY) would otherwise hang `agent_start_session` forever with no
/// way to cancel from the UI. The HTTP transport has its own timeout.
const STDIO_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// Timeout of one HTTP MCP request: the server's own `timeoutsMs` (clamped to
/// something a person can wait for), 60s when unset.
fn http_timeout(timeouts_ms: Option<u64>) -> std::time::Duration {
    std::time::Duration::from_millis(timeouts_ms.unwrap_or(60_000).clamp(1_000, 600_000))
}

/// The JSON-RPC response with `id` out of a `text/event-stream` body.
///
/// SSE frames are `data:` lines (several of them join into one payload with
/// newlines) separated by blank lines, and a stream may carry heartbeats,
/// progress notifications and other requests' responses before ours. Taking
/// the last `data:` line — the old parser — read half a payload as JSON and
/// silently accepted an unrelated event, so an id has to be matched.
fn parse_sse_response(body: &str, id: u64) -> Result<Value, String> {
    let mut events: Vec<String> = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    for line in body.lines() {
        if let Some(rest) = line.strip_prefix("data:") {
            current.push(rest.strip_prefix(' ').unwrap_or(rest));
        } else if line.trim().is_empty() && !current.is_empty() {
            events.push(current.join("\n"));
            current.clear();
        }
        // `id:`, `retry:`, `event:` and `:` comments carry no payload.
    }
    if !current.is_empty() {
        events.push(current.join("\n"));
    }
    let mut first_error: Option<String> = None;
    for event in events {
        if event.trim().is_empty() {
            continue;
        }
        let value: Value = match serde_json::from_str(&event) {
            Ok(v) => v,
            Err(e) => {
                first_error.get_or_insert(e.to_string());
                continue;
            }
        };
        if value["id"] == json!(id) {
            return Ok(value);
        }
    }
    Err(match first_error {
        Some(e) => format!("parse event stream: {e}"),
        None => format!("no response for request {id} in the event stream"),
    })
}

pub struct McpTool {
    pub name: String, // fully qualified: mcp__<server>__<tool>
    pub description: String,
    pub input_schema: Value,
}

/// One row of the settings page's MCP list: the configured server, the scope
/// it was defined in, and the result of the live check that produced this
/// snapshot. `state` is `connected`, `error`, `disabled` (the entry is kept in
/// the file but not started), `untrusted` (a project-scope server whose
/// definition the user has not approved) or `unused` (the session's tool set
/// has no MCP).
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerStatus {
    pub name: String,
    pub scope: String,
    pub source: String,
    pub transport: String,
    pub target: String,
    pub enabled: bool,
    /// Whether a session would be allowed to start it (see `trust.rs`).
    pub trusted: bool,
    pub state: String,
    pub tools: usize,
    pub error: Option<String>,
}

/// Upper bound on one MCP tool description. A server's descriptions travel in
/// the request's tool block, so one huge description would cost that budget on
/// every turn; the cap is the same 2 KB CC applies.
const MAX_DESCRIPTION: usize = 2048;

/// Whitespace collapsed and cut at [`MAX_DESCRIPTION`] characters, suffix
/// included, so re-running it on its own output changes nothing.
fn capped_description(description: &str) -> String {
    const SUFFIX: &str = " …[truncated]";
    let collapsed = description.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= MAX_DESCRIPTION {
        return collapsed;
    }
    let keep = MAX_DESCRIPTION.saturating_sub(SUFFIX.chars().count());
    let mut cut: String = collapsed.chars().take(keep).collect();
    cut.push_str(SUFFIX);
    cut
}

/// Sorts the catalog by qualified name, drops duplicate names (the first keeps
/// its definition), and caps every description. Two sessions against the same
/// servers then hold byte-identical catalogs, whatever order `tools/list`
/// answered in, so an unchanged server produces an unchanged tool block.
pub fn normalize_tools(mut tools: Vec<McpTool>) -> Vec<McpTool> {
    tools.sort_by(|left, right| left.name.cmp(&right.name));
    tools.dedup_by(|left, right| left.name == right.name);
    for tool in &mut tools {
        tool.description = capped_description(&tool.description);
    }
    tools
}

/// `mcp__<server>__<tool>` split into its two halves. The server name can
/// contain a single underscore; only `__` separates.
pub fn split_name(qualified: &str) -> Option<(&str, &str)> {
    let rest = qualified.strip_prefix("mcp__")?;
    rest.split_once("__")
}

fn describe(cfg: &McpServerConfig) -> (&'static str, String) {
    match cfg {
        McpServerConfig::Stdio { command, args, .. } => {
            let mut target = command.clone();
            for arg in args {
                target.push(' ');
                target.push_str(arg);
            }
            ("stdio", target)
        }
        McpServerConfig::Http { url, .. } => ("http", url.clone()),
    }
}

/// One real status check: spawn/initialize, list tools, then drop the
/// connection (dropping a stdio connection kills its child, so a check never
/// leaves a server running).
async fn check(name: &str, cfg: &McpServerConfig) -> (usize, Option<String>) {
    match McpConnection::connect(name, cfg).await {
        Ok(mut conn) => match conn.list_tools().await {
            Ok(tools) => (tools.len(), None),
            Err(error) => (0, Some(error)),
        },
        Err(error) => (0, Some(error)),
    }
}

/// Checks every enabled server concurrently and returns one row per configured
/// server, in name order. Concurrency matters: a dead stdio server costs the
/// full 30s handshake timeout, and a settings page that opens after N of them
/// in sequence would look frozen. An untrusted project server is never spawned
/// (`trust.rs`): the check would otherwise run a command the user has not
/// approved.
pub async fn probe_all(
    servers: &std::collections::BTreeMap<String, McpServerConfig>,
    disabled: &[String],
    sources: &std::collections::BTreeMap<String, super::settings::McpSource>,
    trust: &super::trust::TrustStore,
    mcp_enabled: bool,
) -> Vec<McpServerStatus> {
    let trusted_of = |name: &str, cfg: &McpServerConfig| {
        let scope = sources
            .get(name)
            .map(|source| source.scope)
            .unwrap_or(super::settings::McpScope::User);
        trust.is_trusted(name, cfg, scope)
    };
    let checks = servers
        .iter()
        .filter(|(name, cfg)| {
            mcp_enabled && !disabled.iter().any(|d| d == *name) && trusted_of(name, cfg)
        })
        .map(|(name, cfg)| async move {
            let (tools, error) = check(name, cfg).await;
            (name.clone(), tools, error)
        });
    let results: HashMap<String, (usize, Option<String>)> = futures::future::join_all(checks)
        .await
        .into_iter()
        .map(|(name, tools, error)| (name, (tools, error)))
        .collect();
    servers
        .iter()
        .map(|(name, cfg)| {
            let (transport, target) = describe(cfg);
            let source = sources.get(name);
            let enabled = !disabled.iter().any(|d| d == name);
            let trusted = trusted_of(name, cfg);
            // A configured-but-disabled server keeps its "disabled" state even
            // when the mode has no MCP tool; "untrusted" is what the project
            // scope needs before it may run; "unused" explains why an enabled
            // server of such a mode was never started.
            let (state, tools, error) = if !enabled {
                ("disabled", 0, None)
            } else if !trusted {
                ("untrusted", 0, None)
            } else if !mcp_enabled {
                ("unused", 0, None)
            } else {
                match results.get(name) {
                    Some((_, Some(error))) => ("error", 0, Some(error.clone())),
                    Some((tools, None)) => ("connected", *tools, None),
                    None => ("unused", 0, None),
                }
            };
            McpServerStatus {
                name: name.clone(),
                scope: source.map(|s| s.scope.id()).unwrap_or("user").to_string(),
                source: source
                    .map(|s| s.path.to_string_lossy().to_string())
                    .unwrap_or_default(),
                transport: transport.to_string(),
                target,
                enabled,
                trusted,
                state: state.to_string(),
                tools,
                error,
            }
        })
        .collect()
}

mod connection;
mod manager;
#[cfg(test)]
mod tests;

pub use connection::McpConnection;
pub use manager::McpManager;
