//! Deferred MCP catalog tests: discovery, loading, catalog deltas and restore.

use super::*;
use crate::agent::mcp::McpTool;
use serde_json::json;

fn tool(name: &str, description: &str, schema: Value) -> McpTool {
    McpTool {
        name: name.into(),
        description: description.into(),
        input_schema: schema,
    }
}

fn catalog() -> Vec<McpTool> {
    vec![
        tool(
            "mcp__browseros__run",
            "Run a kept BrowserOS JavaScript snippet",
            json!({"type": "object", "properties": {"code": {"type": "string"}}}),
        ),
        tool(
            "mcp__browseros__tabs",
            "List open browser tabs",
            json!({"type": "object", "properties": {"all": {"type": "boolean"}}}),
        ),
    ]
}

fn defs_with(
    def: &crate::agent::defs::AgentDefinition,
    mcp: &McpManager,
    loaded: &[&str],
) -> Vec<ToolDef> {
    let loaded: BTreeSet<String> = loaded.iter().map(|s| s.to_string()).collect();
    super::super::mcp_catalog::tool_defs_for(def, mcp, &loaded, true)
}

fn function_names(text: &str) -> Vec<String> {
    text.split("<function>")
        .skip(1)
        .filter_map(|chunk| chunk.split("</function>").next())
        .filter_map(|body| serde_json::from_str::<Value>(body).ok())
        .filter_map(|value| value["name"].as_str().map(str::to_string))
        .collect()
}

#[test]
fn mcp_tools_stay_deferred_until_loaded_and_tool_search_is_always_declared() {
    let coding = crate::agent::defs::definition("coding").expect("coding");
    let empty = McpManager::empty();
    let names: Vec<String> = defs_with(&coding, &empty, &[])
        .into_iter()
        .map(|d| d.name)
        .collect();
    assert!(names.contains(&"ToolSearch".to_string()));
    assert!(
        !names
            .iter()
            .any(|name| name == "McpSearch" || name == "McpCall"),
        "the gateway is gone: an MCP tool is called by its own name"
    );
    assert!(!names.iter().any(|name| name.starts_with("mcp__")));

    let mcp = McpManager::with_tools(catalog());
    let deferred = defs_with(&coding, &mcp, &[]);
    assert!(
        deferred.iter().all(|d| d.mcp_server.is_none()),
        "a connected catalog must not put MCP schemas in the request"
    );
    assert!(!deferred.iter().any(|d| d.name.starts_with("mcp__")));

    // Only the loaded tool joins the tail, after every built-in, carrying its
    // server so the cache marker lands on the last built-in.
    let loaded = defs_with(&coding, &mcp, &["mcp__browseros__tabs"]);
    let tail = loaded.last().expect("a last tool");
    assert_eq!(tail.name, "mcp__browseros__tabs");
    assert_eq!(tail.mcp_server.as_deref(), Some("browseros"));
    assert!(loaded[..loaded.len() - 1]
        .iter()
        .all(|d| d.mcp_server.is_none()));
    assert_eq!(
        loaded.iter().map(|d| d.name.clone()).collect::<Vec<_>>(),
        defs_with(&coding, &mcp, &["mcp__browseros__tabs"])
            .into_iter()
            .map(|d| d.name)
            .collect::<Vec<_>>(),
        "the advertised list must be byte-stable for an unchanged state"
    );

    // The study agent's narrow surface: its own built-ins plus ToolSearch,
    // then only the loaded MCP tool.
    let study = crate::agent::defs::definition("study").expect("study");
    let with_mcp = defs_with(&study, &mcp, &["mcp__browseros__run"]);
    let builtins: Vec<&str> = with_mcp
        .iter()
        .filter(|d| d.mcp_server.is_none())
        .map(|d| d.name.as_str())
        .collect();
    assert_eq!(
        builtins,
        vec![
            "Read",
            "EnterPlanMode",
            "ExitPlanMode",
            "Skill",
            "ToolSearch",
            "Computer"
        ]
    );
    assert_eq!(with_mcp.len(), builtins.len() + 1);
    assert_eq!(with_mcp.last().expect("last").name, "mcp__browseros__run");
    let without = defs_with(&study, &empty, &[]);
    assert_eq!(
        without.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(),
        vec![
            "Read",
            "EnterPlanMode",
            "ExitPlanMode",
            "Skill",
            "ToolSearch",
            "Computer"
        ]
    );
}

#[test]
fn computer_is_absent_from_the_request_while_the_switch_is_off() {
    let empty = McpManager::empty();
    let loaded = BTreeSet::new();
    for id in ["coding", "creative", "invest", "study"] {
        let def = crate::agent::defs::definition(id).expect(id);
        let on = super::super::mcp_catalog::tool_defs_for(&def, &empty, &loaded, true);
        let off = super::super::mcp_catalog::tool_defs_for(&def, &empty, &loaded, false);
        assert!(
            on.iter().any(|d| d.name == "Computer"),
            "{id} should advertise Computer when enabled"
        );
        assert!(
            off.iter().all(|d| d.name != "Computer"),
            "{id} must not advertise Computer when disabled"
        );
        assert_eq!(off.len() + 1, on.len(), "{id} lost more than Computer");
    }
    // A subagent owns no Computer Use state, so it never sees the tool either.
    let session = dispatch_session("s-computer-off");
    assert!(session.tool_defs().iter().all(|d| d.name != "Computer"));
}

#[tokio::test]
async fn tool_search_loads_the_schema_and_the_next_request_declares_it() {
    let mcp = Arc::new(McpManager::with_tools(catalog()));
    let mut session = dispatch_session_with_mcp("s-tool-search", mcp);
    session.omit_user_instructions = true;
    // The opening reminder lists names only, never schemas.
    let context = session.user_context().expect("opening context");
    assert!(context.contains("mcp__browseros__run"));
    assert!(context.contains("mcp__browseros__tabs"));
    assert!(!context.contains("\"properties\""));
    let before: Vec<String> = session.tool_defs().into_iter().map(|d| d.name).collect();
    assert!(before.contains(&"ToolSearch".to_string()));
    assert!(!before.iter().any(|name| name.starts_with("mcp__")));

    // A guessed deferred call is refused with discovery guidance.
    let refused = session
        .execute_tool_shared("mcp__browseros__tabs", &json!({}))
        .await;
    assert!(
        !refused.ok && refused.text.contains("ToolSearch"),
        "{}",
        refused.text
    );
    assert!(!session
        .tool_defs()
        .iter()
        .any(|d| d.name == "mcp__browseros__tabs"));

    // Exact select returns the schema and marks the tool loaded.
    let out = session
        .execute_tool_shared(
            "ToolSearch",
            &json!({"query": "select:mcp__browseros__tabs"}),
        )
        .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(
        function_names(&out.text),
        vec!["mcp__browseros__tabs".to_string()]
    );
    assert!(out.text.contains("\"all\""), "{}", out.text);
    let after: Vec<String> = session.tool_defs().into_iter().map(|d| d.name).collect();
    assert!(after.contains(&"mcp__browseros__tabs".to_string()));
    assert!(
        !after.contains(&"mcp__browseros__run".to_string()),
        "only the fetched tool joins the request"
    );

    // The loaded gate now passes: dispatch reaches the manager instead of
    // refusing with the deferred message.
    let reached = session
        .execute_tool_shared("mcp__browseros__tabs", &json!({}))
        .await;
    assert!(
        !reached.ok
            && !reached.text.contains("deferred")
            && reached.text.contains("unknown mcp server"),
        "{}",
        reached.text
    );
}

#[tokio::test]
async fn tool_search_ranks_keywords_respects_required_terms_and_limit() {
    let mcp = Arc::new(McpManager::with_tools(vec![
        tool(
            "mcp__browseros__run",
            "Run JavaScript in the browser page",
            json!({"type": "object"}),
        ),
        tool(
            "mcp__browseros__tabs",
            "List open browser tabs",
            json!({"type": "object"}),
        ),
        tool(
            "mcp__other__screenshot",
            "Capture a screenshot of the screen",
            json!({"type": "object"}),
        ),
    ]));
    let mut session = dispatch_session_with_mcp("s-tool-search-keywords", mcp);
    session.omit_user_instructions = true;

    // Name matches outrank description-only matches.
    let out = session
        .execute_tool_shared("ToolSearch", &json!({"query": "+browser tabs"}))
        .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(
        function_names(&out.text),
        vec![
            "mcp__browseros__tabs".to_string(),
            "mcp__browseros__run".to_string()
        ],
        "tabs matches the name, run only its description"
    );

    // limit caps the returned schemas.
    let out = session
        .execute_tool_shared("ToolSearch", &json!({"query": "browser", "limit": 1}))
        .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(function_names(&out.text).len(), 1);

    // A required term excludes tools that lack it.
    let out = session
        .execute_tool_shared("ToolSearch", &json!({"query": "+screenshot browser"}))
        .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(
        function_names(&out.text),
        vec!["mcp__other__screenshot".to_string()]
    );

    // A query with no hits is an ordinary empty result, not an error.
    let out = session
        .execute_tool_shared("ToolSearch", &json!({"query": "nonexistentterm"}))
        .await;
    assert!(
        out.ok && out.text.contains("No deferred MCP tools matched"),
        "{}",
        out.text
    );

    // select: with a missing name is an error that names the missing tool.
    let out = session
        .execute_tool_shared("ToolSearch", &json!({"query": "select:mcp__missing__tool"}))
        .await;
    assert!(
        !out.ok && out.text.contains("mcp__missing__tool"),
        "{}",
        out.text
    );
}

#[tokio::test]
async fn catalog_changes_announce_additions_and_retract_removed_loaded_tools() {
    let mcp = Arc::new(McpManager::with_tools(vec![tool(
        "mcp__browseros__run",
        "Run JavaScript in the browser page",
        json!({"type": "object"}),
    )]));
    let mut session = dispatch_session_with_mcp("s-tool-delta", mcp.clone());
    session.omit_user_instructions = true;
    let context = session.user_context().expect("opening context");
    assert!(context.contains("mcp__browseros__run"));
    let out = session
        .execute_tool_shared(
            "ToolSearch",
            &json!({"query": "select:mcp__browseros__run"}),
        )
        .await;
    assert!(out.ok, "{}", out.text);
    assert!(session
        .tool_defs()
        .iter()
        .any(|d| d.name == "mcp__browseros__run"));

    // A reconnect replaces the server's tool list.
    mcp.replace_catalog_for_test(vec![tool(
        "mcp__browseros__tabs",
        "List open browser tabs",
        json!({"type": "object"}),
    )]);
    let reminders = session.take_attachments();
    let delta = reminders
        .iter()
        .find(|reminder| reminder.contains("MCP tools"))
        .expect("catalog delta reminder");
    assert!(delta.contains("now available") && delta.contains("mcp__browseros__tabs"));
    assert!(delta.contains("no longer available") && delta.contains("mcp__browseros__run"));
    assert!(
        !session
            .tool_defs()
            .iter()
            .any(|d| d.name == "mcp__browseros__run"),
        "a removed tool leaves the request even if it was loaded"
    );
    let again = session
        .execute_tool_shared("mcp__browseros__run", &json!({}))
        .await;
    assert!(again.text.contains("deferred"), "{}", again.text);
    let out = session
        .execute_tool_shared(
            "ToolSearch",
            &json!({"query": "select:mcp__browseros__tabs"}),
        )
        .await;
    assert!(out.ok, "{}", out.text);
    assert!(session
        .tool_defs()
        .iter()
        .any(|d| d.name == "mcp__browseros__tabs"));
    assert!(
        session
            .take_attachments()
            .iter()
            .all(|r| !r.contains("MCP tools")),
        "an unchanged catalog emits no delta"
    );
}

#[test]
fn seed_history_restores_loaded_mcp_tools() {
    let mcp = Arc::new(McpManager::with_tools(catalog()));
    let session = dispatch_session_with_mcp("s-tool-restore", mcp);
    let fetched = format!(
        "Loaded 1 MCP tool.\n<functions>\n<function>{}</function>\n</functions>",
        json!({
            "name": "mcp__browseros__tabs",
            "description": "List open browser tabs",
            "parameters": {"type": "object"}
        })
    );
    session.seed_history(vec![
        ChatItem::Message {
            role: "assistant".into(),
            content: vec![Content::ToolUse {
                id: "t1".into(),
                name: "ToolSearch".into(),
                input: json!({"query": "select:mcp__browseros__run"}),
                input_error: None,
            }],
        },
        ChatItem::Message {
            role: "user".into(),
            content: vec![tool_result("t1", &fetched)],
        },
    ]);
    let names: Vec<String> = session.tool_defs().into_iter().map(|d| d.name).collect();
    assert!(names.contains(&"mcp__browseros__run".to_string()));
    assert!(names.contains(&"mcp__browseros__tabs".to_string()));
}

#[test]
fn the_agent_listing_lives_in_the_opening_reminder_not_the_tool_description() {
    let mut session = dispatch_session("s-agent-listing");
    session.omit_user_instructions = true;
    let context = session.user_context().expect("opening context");
    assert!(context.contains("# subagents"), "{}", context);
    assert!(context.contains("- explore: "), "{}", context);
    assert!(context.contains("- fork: "), "{}", context);
    let defs = session.tool_defs();
    let agent = defs.iter().find(|d| d.name == "Agent").expect("Agent tool");
    assert!(!agent.description.contains("Available agent types"));
    assert!(!agent.description.contains("- explore: "));
    assert!(agent.description.chars().count() < 1_300);
}
