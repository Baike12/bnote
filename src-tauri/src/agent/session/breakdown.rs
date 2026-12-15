//! The composer's context card: per-part context sizes and per-tool costs.

use serde::Serialize;

use super::Session;
use crate::agent::compact::estimate_tokens;
use crate::agent::types::ToolDef;

/// The composer's context card data: rough per-part context sizes. Serialized
/// camelCase to the front end.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextBreakdown {
    pub system: u64,
    pub tools: u64,
    pub mcp_tools: u64,
    pub messages: u64,
    /// Per-tool cost behind `tools` and `mcp_tools`, largest first; the two
    /// group totals are the sums of these rows, never a separate estimate.
    pub tool_costs: Vec<ToolTokenCost>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolTokenCost {
    pub name: String,
    pub tokens: u64,
    pub mcp: bool,
}

impl Session {
    /// Splits the context into its parts for the composer's context card: the
    /// system prompt, the tool schemas (built-in vs MCP) and the message
    /// history. All sizes are estimates (see estimate_tokens) — the real total
    /// comes from the provider's usage; these parts only proportion it.
    pub fn context_breakdown(&self) -> ContextBreakdown {
        let (system, tools, mcp_tools, tool_costs) = self.fixed_context_parts();
        let messages = crate::agent::compact::estimate_items(&self.projected_history());
        ContextBreakdown {
            system,
            tools,
            mcp_tools,
            messages,
            tool_costs,
        }
    }

    pub(super) fn fixed_context_parts(&self) -> (u64, u64, u64, Vec<ToolTokenCost>) {
        let system = estimate_tokens(
            &self
                .system_prompt
                .read()
                .map(|g| g.clone())
                .unwrap_or_default(),
        );
        let mut tool_costs: Vec<ToolTokenCost> = self
            .tool_defs()
            .iter()
            .map(|def| ToolTokenCost {
                name: def.name.clone(),
                tokens: tool_cost(def),
                mcp: def.mcp_server.is_some(),
            })
            .collect();
        tool_costs.sort_by(|a, b| b.tokens.cmp(&a.tokens).then_with(|| a.name.cmp(&b.name)));
        let tools = tool_costs.iter().filter(|c| !c.mcp).map(|c| c.tokens).sum();
        let mcp_tools = tool_costs.iter().filter(|c| c.mcp).map(|c| c.tokens).sum();
        (system, tools, mcp_tools, tool_costs)
    }
}

/// One tool definition's cost: name, description and schema, the fields the
/// provider sends for every tool.
fn tool_cost(def: &ToolDef) -> u64 {
    let schema = serde_json::to_string(&def.input_schema)
        .map(|s| estimate_tokens(&s))
        .unwrap_or(0);
    estimate_tokens(&def.name) + estimate_tokens(&def.description) + schema
}
