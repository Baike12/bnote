//! Deferred MCP tool catalog: discovery through `ToolSearch`, the opening
//! listing, catalog-change deltas and the loaded-tool set.
//!
//! MCP schemas are the bulk of a coding session's fixed context (a browser
//! server alone is ~18k tokens), and most sessions never call most of them.
//! Like CC's deferred tools / ToolSearch, a session advertises only the built-
//! ins and `ToolSearch`; MCP tools join the request's tool block after the
//! model fetches their schema by name. The catalog listing travels in the
//! conversation as a reminder, never in the system prompt or the tool block,
//! so adding a server does not invalidate the cached built-in prefix.

use super::*;
use crate::agent::mcp::{McpManager, McpTool};
use std::collections::BTreeSet;

/// The definitions a session advertises: the definition's whitelist from the
/// built-in schemas (including `ToolSearch` whenever MCP is enabled), then the
/// MCP tools the session has actually loaded. MCP rows stay after the
/// built-ins so the cache breakpoint on the last built-in keeps that prefix
/// cached when the loaded set changes.
///
/// `computer_use` is whether the session may advertise `Computer`: while the
/// settings switch is off the tool must be absent from the request entirely,
/// not merely denied at execution.
pub(super) fn tool_defs_for(
    def: &crate::agent::defs::AgentDefinition,
    mcp: &McpManager,
    loaded: &BTreeSet<String>,
    computer_use: bool,
) -> Vec<ToolDef> {
    let tools: Vec<String> = def
        .effective_tools()
        .into_iter()
        .filter(|t| t != "Computer" || computer_use)
        .collect();
    if tools.is_empty() {
        return Vec::new();
    }
    let mcp_enabled = def.mcp_enabled();
    let mut defs: Vec<ToolDef> = crate::agent::tools::tool_schemas()
        .iter()
        .filter(|(name, _, _)| {
            tools.iter().any(|t| t == name) || (*name == "ToolSearch" && mcp_enabled)
        })
        .map(|(name, description, schema)| ToolDef {
            name: (*name).to_string(),
            description: (*description).to_string(),
            input_schema: schema.clone(),
            mcp_server: None,
        })
        .collect();
    if mcp_enabled {
        for tool in mcp.tools().iter() {
            if !loaded.contains(&tool.name) {
                continue;
            }
            defs.push(ToolDef {
                name: tool.name.clone(),
                description: tool.description.clone(),
                input_schema: tool.input_schema.clone(),
                mcp_server: crate::agent::mcp::split_name(&tool.name)
                    .map(|(server, _)| server.to_string()),
            });
        }
    }
    defs
}

/// Loaded MCP tools recovered from a restored or forked transcript: exact
/// `select:` queries plus every `mcp__*` call and every schema fetched by
/// `ToolSearch` (its result carries one `<function>` JSON row per tool).
pub(super) fn loaded_mcp_tools_from_history(items: &[ChatItem]) -> BTreeSet<String> {
    let mut loaded = BTreeSet::new();
    let mut search_ids: BTreeSet<String> = BTreeSet::new();
    for item in items {
        let ChatItem::Message { content, .. } = item;
        for block in content {
            match block {
                Content::ToolUse {
                    id, name, input, ..
                } => {
                    if name.starts_with("mcp__") {
                        loaded.insert(name.clone());
                    } else if name == "ToolSearch" {
                        search_ids.insert(id.clone());
                        if let Some(query) = input["query"].as_str() {
                            if let Some(rest) = query.trim().strip_prefix("select:") {
                                for name in rest.split(',').map(str::trim) {
                                    if !name.is_empty() {
                                        loaded.insert(name.to_string());
                                    }
                                }
                            }
                        }
                    }
                }
                Content::ToolResult {
                    tool_use_id,
                    content,
                    ..
                } if search_ids.contains(tool_use_id) && content.contains("<functions>") => {
                    for chunk in content.split("<function>").skip(1) {
                        let Some(body) = chunk.split("</function>").next() else {
                            continue;
                        };
                        let Ok(value) = serde_json::from_str::<Value>(body) else {
                            continue;
                        };
                        if let Some(name) = value["name"].as_str() {
                            if name.starts_with("mcp__") {
                                loaded.insert(name.to_string());
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }
    loaded
}

/// The outcome of one ToolSearch query: positions into the catalog and the
/// `select:` names that did not exist.
#[derive(Default)]
struct SearchOutcome {
    matched: Vec<usize>,
    missing: Vec<String>,
}

fn search_tools(tools: &[McpTool], query: &str, limit: usize) -> SearchOutcome {
    if let Some(rest) = query.strip_prefix("select:") {
        let mut matched = Vec::new();
        let mut missing = Vec::new();
        for name in rest.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            let found = tools.iter().position(|tool| tool.name == name).or_else(|| {
                tools
                    .iter()
                    .position(|tool| tool.name.eq_ignore_ascii_case(name))
            });
            match found {
                Some(index) if !matched.contains(&index) => matched.push(index),
                Some(_) => {}
                None => missing.push(name.to_string()),
            }
        }
        return SearchOutcome { matched, missing };
    }
    let terms: Vec<(String, bool)> = query
        .split_whitespace()
        .map(|raw| {
            (
                raw.trim_start_matches('+').to_lowercase(),
                raw.starts_with('+'),
            )
        })
        .filter(|(term, _)| !term.is_empty())
        .collect();
    if terms.is_empty() {
        return SearchOutcome::default();
    }
    let mut scored: Vec<(i64, usize)> = tools
        .iter()
        .enumerate()
        .filter_map(|(index, tool)| {
            let name = tool.name.to_lowercase();
            let description = tool.description.to_lowercase();
            let mut score = 0i64;
            for (term, required) in &terms {
                let in_name = name.contains(term);
                let in_description = description.contains(term);
                if *required && !in_name && !in_description {
                    return None;
                }
                if in_name {
                    score += 10;
                } else if in_description {
                    score += 2;
                }
            }
            (score > 0).then_some((score, index))
        })
        .collect();
    scored.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| tools[a.1].name.cmp(&tools[b.1].name))
    });
    SearchOutcome {
        matched: scored.into_iter().take(limit).map(|(_, i)| i).collect(),
        missing: Vec::new(),
    }
}

fn render_functions(tools: &[McpTool], matched: &[usize]) -> String {
    let mut out = String::from("<functions>");
    for &index in matched {
        let tool = &tools[index];
        let entry = json!({
            "name": tool.name,
            "description": tool.description,
            "parameters": tool.input_schema,
        });
        out.push_str("\n<function>");
        out.push_str(&entry.to_string());
        out.push_str("</function>");
    }
    out.push_str("\n</functions>");
    out
}

impl Session {
    /// The MCP catalog's qualified names, sorted by the manager's stable order.
    fn catalog_names(&self) -> BTreeSet<String> {
        self.mcp.tools().iter().map(|t| t.name.clone()).collect()
    }

    pub(super) fn loaded_mcp_names(&self) -> BTreeSet<String> {
        self.loaded_mcp_tools
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub(super) fn is_mcp_tool_loaded(&self, name: &str) -> bool {
        self.loaded_mcp_tools
            .lock()
            .map(|g| g.contains(name))
            .unwrap_or(false)
    }

    fn note_mcp_loaded(&self, names: &[String]) {
        if names.is_empty() {
            return;
        }
        let mut loaded = self
            .loaded_mcp_tools
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for name in names {
            loaded.insert(name.clone());
        }
    }

    pub(super) fn rebuild_loaded_mcp_tools(&self, items: &[ChatItem]) {
        let loaded = loaded_mcp_tools_from_history(items);
        if let Ok(mut slot) = self.loaded_mcp_tools.lock() {
            *slot = loaded;
        }
    }

    /// The opening reminder's deferred-tool catalog: names only, and it marks
    /// the catalog as seen so later reconnect deltas only announce changes.
    /// Returns None when MCP is disabled or has no tools (the seen marker is
    /// still set so a server appearing later announces itself).
    pub(super) fn mcp_catalog_listing(&self) -> Option<String> {
        if !self.def.mcp_enabled() {
            return None;
        }
        let names = self.catalog_names();
        if let Ok(mut seen) = self.mcp_seen.lock() {
            *seen = Some(names.clone());
        }
        if names.is_empty() {
            return None;
        }
        let mut section = String::from(
            "# MCP\n\nMCP server tools do not enter the tool block by default. Below are the available tool names; when you need one, load its full schema with ToolSearch first (select: exact name, or keyword search), and call any tool you have loaded directly by name for the rest of this session without calling ToolSearch again:\n\n",
        );
        for name in &names {
            section.push_str("- ");
            section.push_str(name);
            section.push('\n');
        }
        Some(section)
    }

    /// Announces an MCP catalog change after the opening listing was built:
    /// added tools point the model at ToolSearch; removed tools are retracted
    /// and dropped from the loaded set so the next request stops declaring
    /// them. None while the opening listing has not been built yet (it will
    /// snapshot the current catalog when the first request is assembled).
    pub(super) fn take_mcp_delta(&self) -> Option<String> {
        if !self.def.mcp_enabled() {
            return None;
        }
        let current = self.catalog_names();
        let previous = {
            let mut seen = self.mcp_seen.lock().ok()?;
            let previous = seen.clone()?;
            if previous == current {
                return None;
            }
            *seen = Some(current.clone());
            previous
        };
        let added: Vec<&String> = current.difference(&previous).collect();
        let removed: Vec<&String> = previous.difference(&current).collect();
        if !removed.is_empty() {
            if let Ok(mut loaded) = self.loaded_mcp_tools.lock() {
                for name in &removed {
                    loaded.remove(*name);
                }
            }
        }
        let mut parts = Vec::new();
        if !added.is_empty() {
            parts.push(format!(
                "The following MCP tools are now available (use ToolSearch to load their schemas before calling them):\n{}",
                added
                    .iter()
                    .map(|name| format!("- {}", name))
                    .collect::<Vec<_>>()
                    .join("\n")
            ));
        }
        if !removed.is_empty() {
            parts.push(format!(
                "The following MCP tools are no longer available; disregard their earlier definitions and do not call them:\n{}",
                removed
                    .iter()
                    .map(|name| format!("- {}", name))
                    .collect::<Vec<_>>()
                    .join("\n")
            ));
        }
        Some(parts.join("\n\n"))
    }

    /// ToolSearch: fetch the complete schema of deferred MCP tools. The matched
    /// tools enter the session's loaded set, so the next request declares them
    /// beside the built-ins; the returned `<functions>` block carries the
    /// schema immediately for the model and doubles as the restore record.
    pub(super) fn tool_search(&self, input: &Value) -> ToolOutput {
        let query = input["query"].as_str().unwrap_or_default().trim();
        if query.is_empty() || query == "select:" {
            return ToolOutput::text(false, tool_use_error("query must not be empty"));
        }
        let limit = input["limit"]
            .as_u64()
            .map(|n| n.clamp(1, 20) as usize)
            .unwrap_or(5);
        let tools = self.mcp.tools();
        let outcome = search_tools(&tools, query, limit);
        if query.starts_with("select:") && outcome.matched.is_empty() {
            let missing = outcome.missing.join(", ");
            return ToolOutput::text(
                false,
                tool_use_error(format!(
                    "No deferred MCP tool named {}. Use the tool names from the MCP list or a keyword query.",
                    missing
                )),
            );
        }
        if outcome.matched.is_empty() {
            return ToolOutput::text(
                true,
                "No deferred MCP tools matched that query. Try different keywords or select: with a name from the MCP list.",
            );
        }
        let names: Vec<String> = outcome
            .matched
            .iter()
            .map(|&index| tools[index].name.clone())
            .collect();
        let mut text = format!(
            "Loaded {} MCP {}; {} your tool list on the next request and can then be called directly by name without calling ToolSearch again.\n{}",
            names.len(),
            if names.len() == 1 { "tool" } else { "tools" },
            if names.len() == 1 {
                "it joins"
            } else {
                "they join"
            },
            render_functions(&tools, &outcome.matched)
        );
        if !outcome.missing.is_empty() {
            text.push_str(&format!("\nNot found: {}", outcome.missing.join(", ")));
        }
        drop(tools);
        self.note_mcp_loaded(&names);
        ToolOutput::text(true, text)
    }
}
