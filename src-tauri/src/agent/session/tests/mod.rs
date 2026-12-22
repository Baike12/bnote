//! Unit tests of the session model.

use super::*;
use serde_json::json;

use super::background::{job_ids, stop_request, StopRequest};
use super::text::{
    count_tool_uses, drop_incomplete_tail, is_instruction_path, last_assistant_text, plan_slug,
    strip_analysis, subagent_session_id,
};

mod admission;
mod compaction;
mod plan;

#[test]
fn mcp_tools_are_declared_like_builtins_after_them() {
    let coding = crate::agent::defs::definition("coding").expect("coding");
    let empty = crate::agent::mcp::McpManager::empty();
    let names: Vec<String> = tool_defs_for(&coding, &empty)
        .into_iter()
        .map(|d| d.name)
        .collect();
    assert!(
        !names
            .iter()
            .any(|name| name == "McpSearch" || name == "McpCall"),
        "the gateway is gone: an MCP tool is called by its own name"
    );

    let catalog = vec![
        crate::agent::mcp::McpTool {
            name: "mcp__browseros__run".into(),
            description: "run".into(),
            input_schema: json!({"type": "object"}),
        },
        crate::agent::mcp::McpTool {
            name: "mcp__browseros__tabs".into(),
            description: "tabs".into(),
            input_schema: json!({"type": "object"}),
        },
    ];
    let mcp = crate::agent::mcp::McpManager::with_tools(catalog);
    let defs = tool_defs_for(&coding, &mcp);
    // The catalog follows the built-ins, sorted, each row carrying its
    // server so the cache marker lands on the last built-in.
    let tail: Vec<(&str, Option<&str>)> = defs
        .iter()
        .rev()
        .take(2)
        .rev()
        .map(|d| (d.name.as_str(), d.mcp_server.as_deref()))
        .collect();
    assert_eq!(
        tail,
        vec![
            ("mcp__browseros__run", Some("browseros")),
            ("mcp__browseros__tabs", Some("browseros")),
        ]
    );
    assert!(defs[..defs.len() - 2]
        .iter()
        .all(|d| d.mcp_server.is_none()));
    assert_eq!(
        defs.iter().map(|d| d.name.clone()).collect::<Vec<_>>(),
        tool_defs_for(&coding, &mcp)
            .into_iter()
            .map(|d| d.name)
            .collect::<Vec<_>>(),
        "the advertised list must be byte-stable for an unchanged catalog"
    );

    // The study agent's narrow surface: its own built-ins, then the MCP tools.
    let study = crate::agent::defs::definition("study").expect("study");
    let with_mcp = tool_defs_for(&study, &mcp);
    let builtins: Vec<&str> = with_mcp
        .iter()
        .filter(|d| d.mcp_server.is_none())
        .map(|d| d.name.as_str())
        .collect();
    assert_eq!(
        builtins,
        vec!["Read", "EnterPlanMode", "ExitPlanMode", "Skill"]
    );
    assert_eq!(with_mcp.len(), builtins.len() + 2);
    let without = tool_defs_for(&study, &empty);
    assert_eq!(
        without.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(),
        vec!["Read", "EnterPlanMode", "ExitPlanMode", "Skill"]
    );
}

/// The "edit and resend" rewind: the prompt and the whole turn it opened
/// go away, so the model never sees the old question or a half reply.
#[test]
fn a_rewind_drops_the_prompt_and_everything_the_turn_produced() {
    let assistant = ChatItem::Message {
        role: "assistant".into(),
        content: vec![Content::Text {
            text: "qwert(还没说完".into(),
        }],
    };
    let tool_result = ChatItem::Message {
        role: "user".into(),
        content: vec![Content::ToolResult {
            tool_use_id: "t1".into(),
            content: "ok".into(),
            is_error: false,
            images: Vec::new(),
            diff: Vec::new(),
        }],
    };
    let mut items = vec![
        ChatItem::user_text("上一轮"),
        assistant.clone(),
        ChatItem::user_message("abcd", &[]),
        // A reminder the loop injects behind the prompt is part of the turn.
        ChatItem::user_text("<system-reminder>今天…</system-reminder>"),
        assistant.clone(),
        tool_result,
    ];
    let kept = truncate_at_prompt(&mut items, Some(2)).expect("rewind");
    assert_eq!(kept, 2);
    assert_eq!(items.len(), 2);
    assert_eq!(items[0], ChatItem::user_text("上一轮"));
}

/// A seeded history comes from a session record, so the last message the
/// user typed is the last prompt — injected reminders are never persisted
/// and tool results are not prompts.
#[test]
fn a_seeded_history_finds_the_last_typed_message_as_the_anchor() {
    let items = vec![
        ChatItem::user_message("first", &[]),
        ChatItem::Message {
            role: "assistant".into(),
            content: vec![Content::ToolUse {
                id: "t1".into(),
                name: "Read".into(),
                input: json!({"path": "a.rs"}),
                input_error: None,
            }],
        },
        ChatItem::Message {
            role: "user".into(),
            content: vec![Content::ToolResult {
                tool_use_id: "t1".into(),
                content: "ok".into(),
                is_error: false,
                images: Vec::new(),
                diff: Vec::new(),
            }],
        },
        ChatItem::user_message("second", &[]),
    ];
    assert_eq!(seeded_prompt_anchor(&items), Some(3));
    assert_eq!(seeded_prompt_anchor(&[]), None);
}

/// Compaction replaces the history: an anchor from before it must fail
/// instead of truncating a history it does not describe.
#[test]
fn an_anchor_that_does_not_name_a_prompt_is_rejected() {
    let mut items = vec![ChatItem::user_text("summary of everything")];
    assert!(truncate_at_prompt(&mut items, None).is_err());
    assert!(truncate_at_prompt(&mut items, Some(3)).is_err());
    assert_eq!(items.len(), 1);

    let mut with_reply = vec![
        ChatItem::user_message("abcd", &[]),
        ChatItem::Message {
            role: "assistant".into(),
            content: vec![Content::Text { text: "hi".into() }],
        },
    ];
    assert!(truncate_at_prompt(&mut with_reply, Some(1)).is_err());
    assert_eq!(with_reply.len(), 2);
}

#[test]
fn the_report_is_the_last_message_never_a_stale_opening_line() {
    // Measured defect: three explore agents ran exactly 20 tool rounds,
    // were cut off at the cap, and the tool result handed the parent the
    // first line they wrote ("I'll explore the backend structure") because
    // the helper walked backwards to the newest message with any text.
    let assistant_text = |text: &str| ChatItem::Message {
        role: "assistant".into(),
        content: vec![Content::Text { text: text.into() }],
    };
    let assistant_tools = || ChatItem::Message {
        role: "assistant".into(),
        content: vec![Content::ToolUse {
            id: "t1".into(),
            name: "Read".into(),
            input: json!({"path": "a.rs"}),
            input_error: None,
        }],
    };
    let items = vec![
        ChatItem::user_text("explore the repo"),
        assistant_text("I'll explore the backend structure systematically."),
        assistant_tools(),
        ChatItem::Message {
            role: "user".into(),
            content: vec![Content::ToolResult {
                tool_use_id: "t1".into(),
                content: "…".into(),
                is_error: false,
                images: Vec::new(),
                diff: Vec::new(),
            }],
        },
    ];
    assert_eq!(
        last_assistant_text(&items),
        "",
        "a run that ended on a tool call has no report, not the opening line"
    );
    assert_eq!(count_tool_uses(&items), 1);

    // A real final report is the answer.
    let mut with_report = items.clone();
    with_report.push(assistant_text("# Report"));
    assert_eq!(last_assistant_text(&with_report), "# Report");
}

#[test]
fn a_task_id_accepts_the_kind_prefixes_an_array_and_the_legacy_number() {
    // A bare number is a legacy shell id; a prefixed id passes through; a
    // duplicate (in either spelling) is listed once.
    assert_eq!(job_ids(&json!({"task_id": "b3"})), vec!["b3".to_string()]);
    assert_eq!(job_ids(&json!({"task_id": 4})), vec!["b4".to_string()]);
    assert_eq!(job_ids(&json!({"task_id": "t7"})), vec!["t7".to_string()]);
    assert_eq!(
        job_ids(&json!({"task_ids": ["a2", "b3", 3]})),
        vec!["a2".to_string(), "b3".to_string()]
    );
    assert_eq!(
        job_ids(&json!({"id": "a5"})),
        vec!["a5".to_string()],
        "the bare `id` spelling stays accepted"
    );
    assert!(job_ids(&json!({})).is_empty());
}

#[test]
fn task_stop_names_a_subagent_or_a_job() {
    // agent_id wins; a blank one falls through to the job; no id at all is
    // an actionable error rather than an unknown-task lookup.
    match stop_request(&json!({"agent_id": "s1-7-agent-1"})) {
        Ok(StopRequest::Agent(id)) => assert_eq!(id, "s1-7-agent-1"),
        _ => panic!("agent_id must select the subagent"),
    }
    match stop_request(&json!({"agent_id": "  ", "task_id": 5})) {
        Ok(StopRequest::Job(id)) => assert_eq!(id, "b5"),
        _ => panic!("a blank agent_id must fall through"),
    }
    assert!(stop_request(&json!({}))
        .expect_err("no id is an error")
        .contains("agent_id"));
}

#[test]
fn a_turn_budget_only_exists_when_someone_sets_one() {
    // CC's optional `maxTurns`: an unset budget never ends a turn, and an
    // explicit one ends it after exactly that many tool rounds (0 = the
    // interactive loop, which has no cap).
    assert!(!turn_budget_reached(0, 0));
    assert!(!turn_budget_reached(0, 10_000));
    assert!(!turn_budget_reached(3, 2));
    assert!(turn_budget_reached(3, 3));
    assert!(turn_budget_reached(3, 4));
}

#[test]
fn a_fork_child_keeps_ccs_two_hundred_round_budget() {
    assert_eq!(child_turn_budget(0, true), FORK_MAX_TURNS);
    assert_eq!(child_turn_budget(0, false), 0);
    // A definition's own budget is the caller's explicit choice: keep it.
    assert_eq!(child_turn_budget(7, true), 7);
    assert_eq!(child_turn_budget(7, false), 7);
}

#[test]
fn two_children_of_one_definition_get_distinct_session_ids() {
    // Regression: the id used to be `{parent}-sub-{definition}`, so two
    // general-purpose agents of one parent collided and the second spawn
    // replaced the first in the children map (SendMessage then reached the
    // wrong agent, and the panel could not tell them apart).
    let a = subagent_session_id("s1-7", "agent-1700000000000-1");
    let b = subagent_session_id("s1-7", "agent-1700000000000-2");
    assert_ne!(a, b);
    assert!(a.starts_with("s1-7-"));
    assert!(!a.contains("-sub-"));
}

#[test]
fn running_guard_releases_on_scope_exit_including_a_panic_unwind() {
    // Historical defect: running was only reset manually at the end of send,
    // so a panic or a dropped task (a hanging request) left it true forever →
    // every later agent_send was rejected.
    let guard = |run: &Arc<RunState>| RunningGuard {
        run: run.clone(),
        session: std::sync::Weak::new(),
    };
    let run = RunState::new();
    assert!(run.try_claim());
    {
        let _g = guard(&run);
    }
    assert!(!run.is_running());

    assert!(run.try_claim());
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _g = guard(&run);
        panic!("simulated panic inside the session");
    }));
    assert!(result.is_err());
    assert!(
        !run.is_running(),
        "the guard must release the claim while unwinding a panic"
    );
}

/// The release/handoff race the state machine exists to close: a
/// completion that lands while the turn is still running is queued and the
/// release hands it to the wake turn, so it can never be stranded.
#[test]
fn a_notice_queued_during_a_turn_is_handed_off_on_release() {
    let run = RunState::new();
    assert!(run.try_claim());
    assert_eq!(run.push_or_claim("job b1 done".into()), None);
    // Two notices: the first starts one wake turn, the second stays queued
    // for the turn after it.
    assert_eq!(run.push_or_claim("job b2 done".into()), None);
    let first = run.release().expect("the queued notice starts a wake turn");
    assert!(matches!(first, QueuedTurn::Notice(text) if text == "job b1 done"));
    assert!(run.is_running());
    let second = run
        .release()
        .expect("the second notice starts the next turn");
    assert!(matches!(second, QueuedTurn::Notice(text) if text == "job b2 done"));
    assert!(run.release().is_none());
    assert!(!run.is_running());
}

#[test]
fn a_muted_run_drops_notices_and_claims_again_when_resumed() {
    // A finished subagent must not start a wake turn for the jobs it left
    // behind; SendMessage (try_claim) unmutes it.
    let run = RunState::new();
    run.mute();
    assert_eq!(run.push_or_claim("leftover".into()), None);
    assert!(!run.is_running());
    assert!(run.try_claim());
    assert!(run.is_running());
}

#[test]
fn mode_parse_accepts_the_three_shapes_and_rejects_the_rest() {
    assert_eq!(SessionMode::parse(None), Ok(SessionMode::Study));
    assert_eq!(SessionMode::parse(Some("")), Ok(SessionMode::Study));
    assert_eq!(
        SessionMode::parse(Some("creative")),
        Ok(SessionMode::Creative)
    );
    assert_eq!(SessionMode::parse(Some("coding")), Ok(SessionMode::Coding));
    assert!(SessionMode::parse(Some("agent")).is_err());
    assert_eq!(SessionMode::Coding.definition_id(), "coding");
}

#[test]
fn at_mentions_pick_word_initial_tokens_once() {
    assert_eq!(
        Session::extract_at_mentions("look at @src/lib.rs and @src/lib.rs again"),
        vec!["src/lib.rs".to_string()]
    );
    assert_eq!(
        Session::extract_at_mentions("email me at a@b, @todo ok"),
        vec!["todo".to_string()]
    );
    assert!(Session::extract_at_mentions("no mentions /skill run").is_empty());
}

/// A picked path whose name has whitespace is quoted (`@"我的 笔记/"`): the
/// token then spans the space instead of becoming two broken mentions. The
/// quote is the input box's, not the user's, so an unquoted path keeps working.
#[test]
fn at_mentions_read_quoted_paths_with_spaces() {
    assert_eq!(
        Session::extract_at_mentions("read @\"我的 笔记/\" then @a.md"),
        vec!["我的 笔记/".to_string(), "a.md".to_string()]
    );
    // An unterminated quote falls back to the plain word, never swallows the prompt.
    assert_eq!(
        Session::extract_at_mentions("read @\"notes oops"),
        vec!["\"notes".to_string()]
    );
    // Text after the closing quote is not part of the path.
    assert_eq!(
        Session::extract_at_mentions("@\"a b\"继续"),
        vec!["a b".to_string()]
    );
}

/// A `@dir/` mention attaches one level of the directory, not its whole
/// subtree: names sorted, subdirectories marked with a slash, and files the
/// model has to Read itself. The folder the input box offers is exactly the
/// path this listing opens.
#[test]
fn directory_mentions_attach_a_sorted_one_level_listing() {
    let root = std::env::temp_dir().join(format!(
        "bnote-dir-listing-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::create_dir_all(root.join("sub")).expect("sub");
    std::fs::write(root.join("b.md"), "b").expect("b");
    std::fs::write(root.join("a.md"), "a").expect("a");

    let listing = Session::directory_listing(&root);
    assert_eq!(listing, "a.md\nb.md\nsub/");

    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn truncate_chars_cuts_on_a_char_boundary() {
    let long = "汉".repeat(50);
    let out = Session::truncate_chars(&long, 10);
    assert!(out.starts_with("汉".repeat(10).as_str()));
    assert!(out.ends_with("[truncated]"));
    assert_eq!(Session::truncate_chars("short", 10), "short");
}

#[test]
fn strip_analysis_removes_the_drafting_block_and_keeps_the_summary() {
    let text = "<analysis>\nthinking...\n</analysis>\n\n1. Primary Request and Intent:\nbuild it\n";
    assert_eq!(
        strip_analysis(text),
        "1. Primary Request and Intent:\nbuild it"
    );
    assert_eq!(strip_analysis("no tags here"), "no tags here");
    assert_eq!(strip_analysis("  spaced  "), "spaced");
}

#[test]
fn the_last_assistant_text_does_not_reach_back_past_a_trailing_tool_call() {
    // The old shape here asserted the opposite ("skips trailing tool-only
    // messages") and that assertion is what produced the user-visible bug:
    // a subagent cut off after twenty tool rounds reported its opening line
    // as the answer. A trailing tool-only message means "no report".
    let items = vec![
        ChatItem::user_text("do it"),
        ChatItem::Message {
            role: "assistant".into(),
            content: vec![Content::Text {
                text: "first answer".into(),
            }],
        },
        ChatItem::Message {
            role: "assistant".into(),
            content: vec![Content::ToolUse {
                id: "t1".into(),
                name: "Read".into(),
                input: json!({"file_path": "a"}),
                input_error: None,
            }],
        },
    ];
    assert_eq!(last_assistant_text(&items), "");
}

#[test]
fn a_fork_drops_a_trailing_assistant_turn_without_results() {
    let mut items = vec![
        ChatItem::user_text("do it"),
        ChatItem::Message {
            role: "assistant".into(),
            content: vec![Content::ToolUse {
                id: "t1".into(),
                name: "Read".into(),
                input: json!({"file_path": "a"}),
                input_error: None,
            }],
        },
    ];
    drop_incomplete_tail(&mut items);
    assert_eq!(items.len(), 1);
}

#[test]
fn the_escalation_never_lowers_the_configured_output_ceiling() {
    assert_eq!(escalated_ceiling(8_192), 64_000);
    assert_eq!(escalated_ceiling(64_000), 64_000);
    assert_eq!(escalated_ceiling(128_000), 128_000);
}

/// A minimal live session for the dispatch tests: no window, no provider
/// request, a throwaway task id so no real todo/task file is read.
fn dispatch_session(id: &str) -> Session {
    let resolved = crate::agent::models::ResolvedModel {
        provider_id: "test".into(),
        provider_name: "test".into(),
        model_id: "test".into(),
        model_name: "test".into(),
        protocol: "anthropic".into(),
        base_url: "http://127.0.0.1:9".into(),
        api_key: String::new(),
        model: "test".into(),
        max_tokens: 1,
        context_window: 1_000,
        vision: false,
        thinking_level: "off".into(),
        patch: json!({}),
        off_patch: json!({}),
    };
    let def = crate::agent::defs::definition("coding").expect("coding definition");
    create_session(SessionSeed {
        id: id.into(),
        mode: SessionMode::Coding,
        def: Arc::new(def),
        vault_name: "test".into(),
        current_note: None,
        mcp_names: Vec::new(),
        skills: crate::agent::skills::SkillCatalog::from_registry(
            crate::agent::skills::SkillRegistry { skills: Vec::new() },
        ),
        mcp: Arc::new(super::McpManager::empty()),
        provider: Arc::new(Provider::from_resolved(&resolved)),
        selection: crate::agent::models::ModelSelection {
            provider_id: "test".into(),
            model_id: "test".into(),
            thinking: String::new(),
        },
        ctx: Arc::new(ToolContext {
            vault: None,
            data_dir: std::env::temp_dir().join(format!("bnote-session-{id}")),
            study_content: Arc::new(std::sync::RwLock::new(None)),
            abort: crate::agent::cancel::Abort::new(),
            app: None,
            preview_seq: std::sync::atomic::AtomicU64::new(0),
            workdir: None,
            shell: Arc::new(crate::agent::shell::ShellCwd::new()),
            jobs: crate::agent::jobs::JobRegistry::memory(),
            terminals: None,
            read_paths: std::sync::Mutex::new(Vec::new()),
            files: Arc::new(crate::agent::file_state::FileStateCache::new()),
            vision: std::sync::atomic::AtomicBool::new(false),
            extra_roots: Vec::new(),
            invest_scope: None,
            invest_db: None,
            invest_evidence: None,
        }),
        app: None,
        context_window: 1_000,
        permission_mode: None,
        task_list_id: Some(id.into()),
        log_requests: false,
        mode_root: None,
        subagent_concurrency: 1,
    })
}

/// Answering a parked question must publish `QuestionResolved` on the
/// session's bus. The desktop command answered the wait but emitted nothing,
/// so the sidebar's live overlay (which refreshes on that event) kept showing
/// "提问" after the user had answered.
#[test]
fn answering_a_question_publishes_the_resolved_event() {
    let session = dispatch_session("s-resolve-question");
    let (tx, _rx) = tokio::sync::oneshot::channel();
    session
        .pending_questions
        .lock()
        .expect("map")
        .insert("q-1".into(), tx);
    let mut events = session.events.subscribe();
    session
        .resolve_question("q-1", "yes".into())
        .expect("resolve");
    let record = events.try_recv().expect("the resolved event");
    assert!(
        matches!(&record.event, AgentEvent::QuestionResolved { id } if id == "q-1"),
        "{:?}",
        record.event
    );
    assert!(session.pending_questions.lock().expect("map").is_empty());
}

/// A rejected TodoWrite must not take the current list with it: the tool
/// validates a copy and writes the session list only on success.
#[tokio::test]
async fn a_rejected_todo_write_keeps_the_current_list() {
    let session = dispatch_session("s-todo-reject");
    let ok = session
        .execute_tool_shared(
            "TodoWrite",
            &json!({"todos": [{"content": "keep", "status": "pending"}]}),
        )
        .await;
    assert!(ok.ok, "{}", ok.text);
    let bad = session
        .execute_tool_shared(
            "TodoWrite",
            &json!({"todos": [{"content": "  ", "status": "pending"}]}),
        )
        .await;
    assert!(!bad.ok, "{}", bad.text);
    assert_eq!(
        session.todos.lock().expect("todos").len(),
        1,
        "the rejected call left the list intact"
    );
}

/// The same contract for tool approvals ("授权" badge), including the answer
/// the card carries so the other view draws the right outcome.
#[test]
fn answering_a_permission_publishes_the_resolved_event() {
    let session = dispatch_session("s-resolve-permission");
    let (tx, _rx) = tokio::sync::oneshot::channel();
    session
        .pending_permissions
        .lock()
        .expect("map")
        .insert("p-1".into(), tx);
    let mut events = session.events.subscribe();
    session
        .resolve_permission(
            "p-1",
            PermissionAnswer {
                allow: false,
                feedback: None,
            },
        )
        .expect("resolve");
    let record = events.try_recv().expect("the resolved event");
    assert!(
        matches!(&record.event, AgentEvent::PermissionResolved { id, allow } if id == "p-1" && !allow),
        "{:?}",
        record.event
    );
}

#[test]
fn a_plan_slug_is_derived_from_the_first_meaningful_line() {
    assert_eq!(plan_slug("# My Plan\n\nbody"), "my-plan");
    assert_eq!(
        plan_slug("\n\n### Fix: the bug!\nmore"),
        "fix-the-bug",
        "heading marks are stripped and punctuation collapses to one dash"
    );
    assert_eq!(
        plan_slug("## 修复登录\nbody"),
        "修复登录",
        "non-ASCII letters survive the slug"
    );
    assert_eq!(
        plan_slug("### ---"),
        "plan",
        "a title with no usable characters falls back to the default name"
    );
}

#[test]
fn a_plan_slug_is_bounded_and_never_has_edge_dashes() {
    let slug = plan_slug(&format!("# {}\n", "word ".repeat(30)));
    assert!(
        slug.chars().count() <= 40,
        "the slug stays a short file name: {slug}"
    );
    assert!(
        !slug.starts_with('-') && !slug.ends_with('-'),
        "the slug is trimmed at both ends: {slug}"
    );
}

#[test]
fn only_instruction_and_memory_files_are_recognized() {
    for path in [
        "/vault/AGENTS.md",
        "/repo/.agents/AGENTS.local.md",
        "/vault/CLAUDE.md",
        "/vault/MEMORY.md",
        "/vault/agent.md",
    ] {
        assert!(
            is_instruction_path(std::path::Path::new(path)),
            "{path} is carried by the frozen context message"
        );
    }
    for path in [
        "/vault/notes.md",
        "/vault/AGENTS.md.bak",
        "/vault/agents.md",
    ] {
        assert!(
            !is_instruction_path(std::path::Path::new(path)),
            "{path} is a regular file and must be restored after compaction"
        );
    }
}

#[test]
fn the_context_breakdown_splits_prompt_tools_and_history() {
    let estimate = crate::agent::compact::estimate_tokens;
    let session = dispatch_session("s-breakdown");
    let initial = session.context_breakdown();
    assert!(initial.system > 0, "the system prompt is charged");
    assert!(initial.tools > 0, "built-in tool schemas are charged");
    assert_eq!(initial.mcp_tools, 0, "this session declares no MCP tools");
    assert_eq!(initial.messages, 0, "no history yet");
    let costs = &initial.tool_costs;
    assert_eq!(costs.iter().map(|c| c.tokens).sum::<u64>(), initial.tools);
    assert!(costs.windows(2).all(|p| p[0].tokens >= p[1].tokens));
    assert!(costs.iter().any(|c| c.name == "Read") && costs.iter().all(|c| !c.mcp && c.tokens > 0));

    session.push_history(ChatItem::user_text("hello"));
    session.push_history(ChatItem::Message {
        role: "assistant".into(),
        content: vec![
            Content::Image {
                media_type: "image/png".into(),
                data: String::new(),
            },
            Content::ToolResult {
                tool_use_id: "t1".into(),
                content: "result body".into(),
                is_error: false,
                images: Vec::new(),
                diff: Vec::new(),
            },
        ],
    });

    let after = session.context_breakdown();
    assert_eq!(
        after.messages,
        estimate("hello") + 1500 + estimate("result body"),
        "every content block is charged; an image is a fixed order-of-magnitude cost"
    );
    assert_eq!(
        (after.system, after.tools, after.mcp_tools),
        (initial.system, initial.tools, initial.mcp_tools),
        "history does not change the fixed parts"
    );
}

/// A tool that never returns must not pin the turn. The stop command only sets
/// the abort flag; before this contract the in-flight `dispatch.call` await
/// never read it, so the panel stayed on "生成中" with a stop button that did
/// nothing (the LS full-workspace walk that froze a 4.3 GB project).
#[tokio::test]
async fn stop_interrupts_an_in_flight_tool() {
    use super::text::ToolCall;

    struct Stuck;
    impl ToolDispatch for Stuck {
        fn call<'a>(&'a self, _id: &'a str, _name: &'a str, _input: &'a Value) -> BoxTool<'a> {
            Box::pin(async {
                tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
                ToolOutput::text(true, "never")
            })
        }
    }

    let session = dispatch_session("s-stop-in-flight");
    *session.permission_mode.lock().expect("mode") = crate::agent::permissions::Mode::Full;
    let abort = session.ctx.abort.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        abort.abort();
    });
    let mut calls = vec![ToolCall {
        id: "t1".into(),
        name: "LS".into(),
        input: json!({}),
        input_error: None,
    }];
    let results = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        session.execute_calls(&Stuck, &mut calls),
    )
    .await
    .expect("the stop must release execute_calls");
    assert_eq!(results.len(), 1);
    match &results[0] {
        Content::ToolResult {
            content, is_error, ..
        } => {
            assert!(is_error);
            assert!(content.contains("aborted by user"), "{content}");
        }
        other => panic!("expected a tool result, got {other:?}"),
    }
}
