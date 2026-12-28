//! Built-in agent definitions.
//!
//! The definition (model policy, tool whitelist, prompt layers) is **code**:
//! the prompt markdown files under `resources/agents/` are compiled into the
//! binary with `include_str!`, so the running app never reads them from disk
//! and the agent home holds only user-editable instructions (`AGENTS.md`).
//!
//! Claude Code splits the same way: its agent definitions are constants in the
//! source, while only the user-editable memory files live on disk.

use std::collections::BTreeMap;

/// Per-tool execution policy, the same three outcomes Claude Code's permission
/// modes have: `allow` runs the tool, `ask` pauses the turn for the panel's
/// approval, `deny` refuses without running anything.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Permission {
    Allow,
    Ask,
    Deny,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CompactionCfg {
    pub enabled: bool,
    /// Fraction of the model context window at which auto-compact fires
    /// (Claude Code keeps a fixed token buffer; a ratio travels across models).
    pub threshold: f64,
}

impl Default for CompactionCfg {
    fn default() -> Self {
        CompactionCfg {
            enabled: true,
            threshold: 0.0,
        }
    }
}

/// An agent definition. `tools` is a whitelist of code-registered tool names
/// plus the pseudo-entry `mcp` (all MCP tools).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AgentDefinition {
    /// Stable id: the definition's name in `registry()`.
    pub id: String,
    pub name: String,
    pub description: String,
    /// Tool whitelist. `None` (key absent) = the general default set
    /// ([`DEFAULT_TOOLS`]); an **empty list is a deliberate "no tools"**
    /// (the study shape) — that distinction is the whole point of Option.
    pub tools: Option<Vec<String>>,
    pub permissions: BTreeMap<String, Permission>,
    pub compaction: CompactionCfg,
    /// Subagent definition ids the `task` tool may spawn. Empty = all
    /// definitions are allowed.
    pub subagents: Vec<String>,
    /// Ordered prompt layers, compiled into the binary.
    pub prompts: Vec<&'static str>,
    pub model: String,
    /// A thinking level this definition pins for every run (a level id of the
    /// model it ends up on); `None` follows the session's / subagent
    /// selection. Claude Code's `effort` frontmatter field.
    pub thinking: Option<String>,
    pub max_tokens: u32,
    /// Cap on tool-call rounds per turn; 0 = unbounded (CC's optional
    /// `maxTurns` — the interactive loop has no default budget).
    pub max_turns: u32,
}

/// Toolset for definitions that leave `tools` absent: the general coding
/// surface without the study/creative-only entries. Names follow Claude Code's
/// tool constants (`Read`, `Bash`, …); legacy snake_case dispatches through
/// [`super::tools::canonical`].
pub const DEFAULT_TOOLS: &[&str] = &[
    "Read",
    "Write",
    "Edit",
    "LS",
    "Glob",
    "Grep",
    "Bash",
    "TaskOutput",
    "TaskStop",
    "Terminal",
    "TodoWrite",
    "TodoRead",
    "AskUserQuestion",
    "Skill",
];

impl AgentDefinition {
    /// The tool whitelist this session runs with (key absent → default set),
    /// with `deny` permissions applied last so they win over the whitelist.
    /// Whitelist entries and permission keys are normalized through
    /// [`super::tools::canonical`], so a hand-written legacy name (`bash`,
    /// `read_file`) in a settings file or an old definition still matches.
    pub fn effective_tools(&self) -> Vec<String> {
        let base: Vec<String> = match &self.tools {
            Some(list) => list
                .iter()
                .map(|t| super::tools::canonical(t).to_string())
                .collect(),
            None => DEFAULT_TOOLS.iter().map(|s| s.to_string()).collect(),
        };
        let mut tools = base;
        // A shell without a way to read, stop or drive long work is a dead
        // end: the background family travels with Bash, for every definition
        // (the built-ins and a user's settings-defined ones alike). A deny
        // permission still wins below.
        if tools.iter().any(|t| t == "Bash") {
            for extra in ["TaskOutput", "TaskStop", "Terminal"] {
                if !tools.iter().any(|t| t == extra) {
                    tools.push(extra.to_string());
                }
            }
        }
        tools
            .into_iter()
            .filter(|t| {
                !self
                    .permissions
                    .iter()
                    .any(|(k, p)| *p == Permission::Deny && super::tools::canonical(k) == t)
            })
            .collect()
    }

    pub fn tool_enabled(&self, name: &str) -> bool {
        let name = super::tools::canonical(name);
        if self
            .permissions
            .iter()
            .any(|(k, p)| *p == Permission::Deny && super::tools::canonical(k) == name)
        {
            return false;
        }
        self.effective_tools().iter().any(|t| t == name)
    }

    pub fn mcp_enabled(&self) -> bool {
        self.tool_enabled("mcp")
    }

    pub fn display_name(&self) -> &str {
        if self.name.trim().is_empty() {
            &self.id
        } else {
            self.name.trim()
        }
    }
}

fn tools(list: &[&str]) -> Option<Vec<String>> {
    Some(list.iter().map(|s| s.to_string()).collect())
}

/// The coding agent's prompt layers, in system-prompt order (the same sections
/// Claude Code's `getSystemPrompt` assembles).
fn coding_prompts() -> Vec<&'static str> {
    vec![
        include_str!("../../resources/agents/coding/SYSTEM_PROMPT.md"),
        include_str!("../../resources/agents/coding/SYSTEM.md"),
        include_str!("../../resources/agents/coding/DOING_TASKS.md"),
        include_str!("../../resources/agents/coding/EXECUTING_ACTIONS_WITH_CARE.md"),
        include_str!("../../resources/agents/coding/TONE_AND_STYLE.md"),
        include_str!("../../resources/agents/coding/OUTPUT_EFFICIENCY.md"),
        include_str!("../../resources/agents/coding/SESSION_GUIDANCE.md"),
    ]
}

/// The registry: every definition the app can start. Ids are stable because
/// the frontend names the mode by them.
pub fn registry() -> Vec<AgentDefinition> {
    vec![
        AgentDefinition {
            id: "coding".into(),
            name: "Coding assistant".into(),
            description: "Coding agent for a code project: the full Bash/Glob/Grep/TodoWrite/Agent/compaction surface."
                .into(),
            tools: tools(&[
                "Read",
                "Write",
                "Edit",
                "LS",
                "Glob",
                "Grep",
                "Bash",
                "WebFetch",
                "TodoWrite",
                "TodoRead",
                "UpdateGoal",
                "ScheduleTask",
                "Agent",
                "Skill",
                "mcp",
                "TaskOutput",
                "TaskStop",
                "Terminal",
                "AskUserQuestion",
                "SendMessage",
                "Computer",
                "EnterPlanMode",
                "ExitPlanMode",
            ]),
            permissions: BTreeMap::new(),
            compaction: CompactionCfg::default(),
            subagents: Vec::new(),
            prompts: coding_prompts(),
            model: String::new(),
            max_tokens: 0,
            max_turns: 0,
            thinking: None,
        },
        AgentDefinition {
            id: "creative".into(),
            name: "Creation assistant".into(),
            description: "Creation mode: tools + skills + MCP; produces articles and HTML with a live preview.".into(),
            tools: tools(&[
                "Read",
                "Write",
                "Edit",
                "LS",
                "WebFetch",
                "Bash",
                "preview_html",
                "read_study_content",
                "TodoWrite",
                "TodoRead",
                "UpdateGoal",
                "ScheduleTask",
                "Skill",
                "mcp",
                "AskUserQuestion",
                "Computer",
                "EnterPlanMode",
                "ExitPlanMode",
            ]),
            permissions: BTreeMap::new(),
            compaction: CompactionCfg::default(),
            subagents: Vec::new(),
            prompts: vec![include_str!(
                "../../resources/agents/creative/SYSTEM_PROMPT.md"
            )],
            model: String::new(),
            max_tokens: 0,
            max_turns: 0,
            thinking: None,
        },
        AgentDefinition {
            id: "invest".into(),
            name: "Invest assistant".into(),
            description: "Invest mode: analyzes the current instrument or sector and forecasts its trend, maintaining that instrument's dedicated forecast skill."
                .into(),
            tools: tools(&[
                "Read",
                "Write",
                "Edit",
                "LS",
                "Glob",
                "Grep",
                "WebFetch",
                "read_skill",
                "Skill",
                "Agent",
                "SendMessage",
                "invest_instruments",
                "invest_quote",
                "invest_live_quote",
                "invest_longbridge_account",
                "invest_price_history",
                "invest_technicals",
                "invest_indicators",
                "invest_calc",
                "invest_returns_risk",
                "invest_fundamentals",
                "invest_fund_flow",
                "invest_events",
                "invest_docs",
                "invest_record_forecast",
                "invest_longbridge_sync",
                "TodoWrite",
                "TodoRead",
                "UpdateGoal",
                "ScheduleTask",
                "AskUserQuestion",
                "Computer",
                "EnterPlanMode",
                "ExitPlanMode",
            ]),
            permissions: BTreeMap::new(),
            compaction: CompactionCfg::default(),
            // The invest agent delegates to its four research specialists only:
            // the coding subagents (which carry Bash/Write) are not reachable
            // from an invest session.
            subagents: vec![
                "invest-fundamentals".into(),
                "invest-technical".into(),
                "invest-flow".into(),
                "invest-risk".into(),
            ],
            prompts: vec![include_str!(
                "../../resources/agents/invest/SYSTEM_PROMPT.md"
            )],
            model: String::new(),
            max_tokens: 0,
            max_turns: 0,
            thinking: None,
        },
        AgentDefinition {
            id: "study".into(),
            name: "Study assistant".into(),
            description: "Q&A assistant for the current PDF or web page: reads files, loads skills on demand and calls MCP tools."
                .into(),
            // The narrowest useful surface: read the material and a skill's
            // supporting files, load a skill, call MCP tools. No write, no
            // shell — the study agent answers questions, it does not change
            // the vault.
            tools: tools(&["Read", "Skill", "mcp", "Computer", "EnterPlanMode", "ExitPlanMode"]),
            permissions: BTreeMap::new(),
            compaction: CompactionCfg::default(),
            subagents: Vec::new(),
            prompts: vec![include_str!(
                "../../resources/agents/study/SYSTEM_PROMPT.md"
            )],
            model: String::new(),
            max_tokens: 0,
            max_turns: 0,
            thinking: None,
        },
        AgentDefinition {
            id: "general-purpose".into(),
            name: "General assistant".into(),
            description: "General-purpose subagent: investigates complex questions, searches code and runs multi-step tasks (all tools except subagent dispatch). Hand it work when you are unsure the target will surface in the first few searches; it has its own context and reports only its final conclusion.".into(),
            tools: tools(&[
                "Read",
                "Write",
                "Edit",
                "LS",
                "Glob",
                "Grep",
                "Bash",
                "WebFetch",
                "TodoWrite",
                "TodoRead",
                "Skill",
                "mcp",
                "TaskOutput",
                "TaskStop",
                "AskUserQuestion",
                "SendMessage",
            ]),
            permissions: BTreeMap::new(),
            compaction: CompactionCfg::default(),
            subagents: Vec::new(),
            prompts: vec![include_str!(
                "../../resources/agents/general-purpose/SYSTEM_PROMPT.md"
            )],
            model: String::new(),
            max_tokens: 0,
            max_turns: 0,
            thinking: None,
        },
        AgentDefinition {
            id: "explore".into(),
            name: "Explore subagent".into(),
            description: "Read-only exploration subagent: finds files by pattern, searches code by keyword and answers codebase questions with locations and conclusions, changing nothing. Suited to broad questions or ones needing several searches.".into(),
            tools: tools(&["Read", "LS", "Glob", "Grep"]),
            permissions: BTreeMap::new(),
            compaction: CompactionCfg::default(),
            subagents: Vec::new(),
            prompts: vec![include_str!(
                "../../resources/agents/explore/SYSTEM_PROMPT.md"
            )],
            model: String::new(),
            max_tokens: 0,
            max_turns: 0,
            thinking: None,
        },
        AgentDefinition {
            id: "plan".into(),
            name: "Plan subagent".into(),
            description: "Read-only planning subagent: researches and returns executable implementation steps and the key files, changing nothing.".into(),
            tools: tools(&["Read", "LS", "Glob", "Grep"]),
            permissions: BTreeMap::new(),
            compaction: CompactionCfg::default(),
            subagents: Vec::new(),
            prompts: vec![include_str!("../../resources/agents/plan/SYSTEM_PROMPT.md")],
            model: String::new(),
            max_tokens: 0,
            max_turns: 0,
            thinking: None,
        },
        AgentDefinition {
            id: "invest-fundamentals".into(),
            name: "Fundamentals analyst".into(),
            description: "Fundamentals specialist: evaluates earnings, valuation and fundamental risk from local financials, snapshots, fund flow and documents, and reports with [eN] evidence citations."
                .into(),
            tools: tools(&[
                "Read",
                "LS",
                "Glob",
                "Grep",
                "read_skill",
                "Skill",
                "invest_instruments",
                "invest_quote",
                "invest_live_quote",
                "invest_fundamentals",
                "invest_fund_flow",
                "invest_events",
                "invest_docs",
                "invest_calc",
                "invest_returns_risk",
            ]),
            permissions: BTreeMap::new(),
            compaction: CompactionCfg::default(),
            subagents: Vec::new(),
            prompts: vec![include_str!(
                "../../resources/agents/invest/agents/fundamentals.md"
            )],
            model: String::new(),
            max_tokens: 0,
            max_turns: 12,
            thinking: None,
        },
        AgentDefinition {
            id: "invest-technical".into(),
            name: "Technical quant".into(),
            description: "Technical quant specialist: evaluates trend, momentum, volatility and key levels from local daily bars, technical indicators and quantitative computation, and reports with [eN] evidence citations."
                .into(),
            tools: tools(&[
                "Read",
                "LS",
                "Glob",
                "Grep",
                "read_skill",
                "Skill",
                "invest_instruments",
                "invest_quote",
                "invest_live_quote",
                "invest_price_history",
                "invest_technicals",
                "invest_indicators",
                "invest_calc",
                "invest_returns_risk",
            ]),
            permissions: BTreeMap::new(),
            compaction: CompactionCfg::default(),
            subagents: Vec::new(),
            prompts: vec![include_str!(
                "../../resources/agents/invest/agents/technical.md"
            )],
            model: String::new(),
            max_tokens: 0,
            max_turns: 12,
            thinking: None,
        },
        AgentDefinition {
            id: "invest-flow".into(),
            name: "Fund flow and events".into(),
            description: "Fund-flow and events specialist: evaluates main-capital moves, sentiment and event catalysts from local fund flow, the event stream and documents, and reports with [eN] evidence citations."
                .into(),
            tools: tools(&[
                "Read",
                "LS",
                "Glob",
                "Grep",
                "read_skill",
                "Skill",
                "invest_instruments",
                "invest_quote",
                "invest_live_quote",
                "invest_price_history",
                "invest_fund_flow",
                "invest_events",
                "invest_docs",
                "invest_calc",
                "invest_returns_risk",
            ]),
            permissions: BTreeMap::new(),
            compaction: CompactionCfg::default(),
            subagents: Vec::new(),
            prompts: vec![include_str!(
                "../../resources/agents/invest/agents/flow.md"
            )],
            model: String::new(),
            max_tokens: 0,
            max_turns: 12,
            thinking: None,
        },
        AgentDefinition {
            id: "invest-risk".into(),
            name: "Risk reviewer".into(),
            description: "Risk review specialist: stress-tests the bull and bear arguments, quantifies downside risk and data gaps, and names counterexamples and falsification conditions, reporting with [eN] evidence citations."
                .into(),
            tools: tools(&[
                "Read",
                "LS",
                "Glob",
                "Grep",
                "read_skill",
                "Skill",
                "invest_instruments",
                "invest_quote",
                "invest_live_quote",
                "invest_price_history",
                "invest_technicals",
                "invest_indicators",
                "invest_calc",
                "invest_returns_risk",
                "invest_fundamentals",
                "invest_fund_flow",
                "invest_events",
                "invest_docs",
            ]),
            permissions: BTreeMap::new(),
            compaction: CompactionCfg::default(),
            subagents: Vec::new(),
            prompts: vec![include_str!(
                "../../resources/agents/invest/agents/risk.md"
            )],
            model: String::new(),
            max_tokens: 0,
            max_turns: 12,
            thinking: None,
        },
    ]
}

/// Looks a definition up by id.
pub fn definition(id: &str) -> Option<AgentDefinition> {
    registry().into_iter().find(|d| d.id == id)
}

/// The definitions the `task` tool may spawn, for the tool description.
/// `fork` is virtual (not in the registry) and is described separately.
pub fn subagent_listing() -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = registry()
        .into_iter()
        .filter(|d| d.id == "general-purpose" || d.id == "explore" || d.id == "plan")
        .map(|d| (d.id, d.description))
        .collect();
    out.push((
        "fork".into(),
        "Forked worker: inherits the current conversation context (sharing its prefix cache); suited to open-ended research or implementations touching several places, and reports only its final conclusion.".into(),
    ));
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// The spawnable agent types a definition's Agent tool advertises: its own
/// whitelist when set, else the shared coding listing. The runtime check in
/// `run_subagent` enforces the same whitelist.
pub fn subagent_listing_for(def: &AgentDefinition) -> Vec<(String, String)> {
    if def.subagents.is_empty() {
        return subagent_listing();
    }
    let mut out: Vec<(String, String)> = def
        .subagents
        .iter()
        .filter_map(|id| definition(id))
        .map(|d| (d.id, d.description))
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_definition_is_unique_and_has_a_prompt() {
        let defs = registry();
        let mut ids: Vec<&str> = defs.iter().map(|d| d.id.as_str()).collect();
        ids.sort();
        let mut dedup = ids.clone();
        dedup.dedup();
        assert_eq!(ids, dedup, "duplicate definition id");
        for def in &defs {
            assert!(!def.prompts.is_empty(), "{} has no prompt", def.id);
            assert!(
                def.prompts.iter().all(|p| !p.trim().is_empty()),
                "{} has an empty prompt layer",
                def.id
            );
        }
    }

    #[test]
    fn the_study_agent_gets_only_the_read_and_skill_surface() {
        let study = definition("study").unwrap();
        let tools = study.effective_tools();
        for name in ["Read", "Skill", "mcp"] {
            assert!(tools.iter().any(|t| t == name), "missing {name}");
        }
        // No shell and no write: Bash would drag in the background family and
        // let the untrusted web/PDF content change the vault.
        for name in ["Bash", "Write", "Edit", "Terminal"] {
            assert!(!tools.iter().any(|t| t == name), "unexpected {name}");
        }
    }

    #[test]
    fn the_coding_agent_has_the_full_surface_and_ordered_layers() {
        let coding = definition("coding").unwrap();
        let tools = coding.effective_tools();
        for name in ["Read", "Edit", "Bash", "Agent", "mcp"] {
            assert!(tools.iter().any(|t| t == name), "missing {name}");
        }
        assert_eq!(coding.prompts.len(), 7);
        assert!(coding.prompts[0].contains("coding agent"));
        assert!(coding
            .prompts
            .iter()
            .any(|p| p.contains("Executing actions")));
    }

    #[test]
    fn explore_and_plan_are_read_only() {
        for id in ["explore", "plan"] {
            let def = definition(id).unwrap();
            let tools = def.effective_tools();
            assert!(!tools.iter().any(|t| t == "Write" || t == "Edit"));
            assert!(!tools.iter().any(|t| t == "Bash"));
        }
    }

    #[test]
    fn the_task_listing_names_the_spawnable_agents() {
        let listing = subagent_listing();
        let ids: Vec<&str> = listing.iter().map(|(id, _)| id.as_str()).collect();
        assert!(ids.contains(&"general-purpose"));
        assert!(ids.contains(&"explore"));
        assert!(ids.contains(&"fork"));
        assert!(!ids.contains(&"coding"));
    }

    /// The background family travels with Bash: a definition that can start a
    /// long command but cannot read, stop or watch it would strand the model
    /// (creative mode used to have exactly that shape).
    #[test]
    fn bash_implies_the_background_family() {
        for id in ["coding", "creative", "general-purpose"] {
            let def = definition(id).unwrap();
            let tools = def.effective_tools();
            assert!(tools.iter().any(|t| t == "Bash"), "{id} has no Bash");
            for name in ["TaskOutput", "TaskStop", "Terminal"] {
                assert!(
                    tools.iter().any(|t| t == name),
                    "{id} lost {name} despite Bash"
                );
            }
        }
        // A shell-less definition does not inherit them.
        assert!(definition("study")
            .unwrap()
            .effective_tools()
            .iter()
            .all(|t| t != "Terminal"));
    }

    #[test]
    fn the_invest_agent_has_the_research_toolkit_and_only_its_specialists() {
        let invest = definition("invest").expect("invest definition");
        let tools = invest.effective_tools();
        for name in [
            "Agent",
            "Skill",
            "invest_quote",
            "invest_price_history",
            "invest_technicals",
            "invest_indicators",
            "invest_calc",
            "invest_returns_risk",
            "invest_fundamentals",
            "invest_fund_flow",
            "invest_events",
            "invest_docs",
            "invest_record_forecast",
            "invest_live_quote",
            "invest_longbridge_sync",
        ] {
            assert!(tools.iter().any(|t| t == name), "invest is missing {name}");
        }
        assert_eq!(
            invest.subagents,
            vec![
                "invest-fundamentals",
                "invest-technical",
                "invest-flow",
                "invest-risk"
            ]
        );
        let listing = subagent_listing_for(&invest);
        let ids: Vec<&str> = listing.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "invest-flow",
                "invest-fundamentals",
                "invest-risk",
                "invest-technical"
            ]
        );
        for id in [
            "invest-fundamentals",
            "invest-technical",
            "invest-flow",
            "invest-risk",
        ] {
            let specialist = definition(id).unwrap_or_else(|| panic!("missing {id}"));
            let tools = specialist.effective_tools();
            assert!(
                tools.iter().any(|t| t.starts_with("invest_")),
                "{id} has no invest tools"
            );
            for forbidden in ["Write", "Edit", "Bash", "Agent", "invest_record_forecast"] {
                assert!(
                    !tools.iter().any(|t| t == forbidden),
                    "{id} must not have {forbidden}"
                );
            }
        }
        // The coding definitions advertise the shared listing unchanged.
        let coding = definition("coding").unwrap();
        assert!(subagent_listing_for(&coding)
            .iter()
            .any(|(id, _)| id == "general-purpose"));
    }

    #[test]
    fn a_deny_permission_removes_the_tool_from_the_effective_set() {
        let mut def = definition("coding").unwrap();
        def.permissions.insert("Bash".into(), Permission::Deny);
        assert!(!def.tool_enabled("Bash"));
        assert!(!def.effective_tools().iter().any(|t| t == "Bash"));
        // A legacy-name permission still bites after the rename.
        def.permissions.insert("bash".into(), Permission::Deny);
        def.permissions.remove("Bash");
        assert!(!def.tool_enabled("Bash"));
    }
}
