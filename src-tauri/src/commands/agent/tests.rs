//! Command-layer unit tests.

use super::creative::*;
use super::preview_study::*;
use super::session::*;

use super::*;
use crate::agent::models::{ModelSelection, SessionModelConfig};
use crate::agent::AgentConfig;

fn catalog() -> AgentConfig {
    let mut cfg = AgentConfig {
        provider: "openai".into(),
        model: "current".into(),
        base_url: "https://current.example".into(),
        api_key: "sk-current".into(),
        max_tokens: 4096,
        context_window: 128_000,
        mcp_servers: Default::default(),
        skill_dirs: Vec::new(),
        agent_roots: Default::default(),
        ..Default::default()
    };
    cfg.normalize();
    cfg
}

/// Remote pages and local HTML documents are the two things the study
/// column can show; everything else is refused with the reason.
#[test]
fn the_study_column_opens_http_pages_and_local_html_only() {
    assert!(parse_study_url("https://x.com/a").is_ok());
    assert!(parse_study_url("http://127.0.0.1:8080/a").is_ok());

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("bnote-local-page-{}", stamp));
    std::fs::create_dir_all(&dir).unwrap();
    let page = dir.join("01-electron-model.html");
    std::fs::write(&page, "<p>hi</p>").unwrap();
    let url = tauri::Url::from_file_path(&page).unwrap();
    assert_eq!(
        parse_study_url(url.as_str()).unwrap().scheme(),
        "file",
        "a local html file is opened in place"
    );

    // Only html: the reader would show nothing of any other document.
    let note = dir.join("notes.md");
    std::fs::write(&note, "# hi").unwrap();
    let err = parse_study_url(tauri::Url::from_file_path(&note).unwrap().as_str()).unwrap_err();
    assert!(err.contains("本地文件只支持 .html"), "{err}");

    let missing = dir.join("nope.html");
    let err = parse_study_url(tauri::Url::from_file_path(&missing).unwrap().as_str()).unwrap_err();
    assert!(err.starts_with("FILE_NOT_FOUND"), "{err}");

    assert!(parse_study_url("ftp://x/a").is_err());
    std::fs::remove_dir_all(&dir).ok();
}

/// A current record restores through its selection, not through the
/// snapshot: the catalog stays the source of keys and endpoints.
#[test]
fn a_restore_prefers_the_catalog_selection() {
    let cfg = catalog();
    let selection = ModelSelection {
        provider_id: "default".into(),
        model_id: "current".into(),
        thinking: "medium".into(),
    };
    let resolved = cfg.resolve_session(Some(&selection), None).unwrap();
    assert_eq!(resolved.api_key, "sk-current");
    assert_eq!(resolved.model, "current");
    assert_eq!(resolved.thinking_level, "medium");
}

/// A record written before the catalog existed has only the snapshot: it
/// keeps running on the model it recorded, and the key still comes from
/// the current configuration.
#[test]
fn an_old_record_keeps_its_snapshot_model_and_takes_the_current_key() {
    let cfg = catalog();
    let snapshot = SessionModelConfig {
        provider: "anthropic".into(),
        model: "claude-sonnet-4-5".into(),
        base_url: "https://old.example".into(),
        max_tokens: 8192,
        context_window: 200_000,
        ..Default::default()
    };
    let resolved = cfg.resolve_session(None, Some(&snapshot)).unwrap();
    assert_eq!(resolved.model, "claude-sonnet-4-5");
    assert_eq!(resolved.protocol, "anthropic");
    assert_eq!(resolved.base_url, "https://old.example");
    assert_eq!(resolved.max_tokens, 8192);
    assert_eq!(resolved.context_window, 200_000);
    assert_eq!(resolved.api_key, "sk-current");
    // The generated levels are the historical reasoning mapping.
    assert!(!resolved
        .patch
        .as_object()
        .map(|o| o.is_empty())
        .unwrap_or(true));
}

/// A record whose model left the catalog still names the provider it ran on.
/// That provider's key and endpoint are the ones to use: the legacy mirror
/// holds the *default* provider's key, so pairing it with the record's base
/// URL would send one provider's credential to another provider's endpoint.
#[test]
fn a_removed_model_restores_on_its_own_provider_key_and_endpoint() {
    use crate::agent::models::{ModelEntry, ProviderEntry};
    let mut cfg = AgentConfig {
        providers: vec![
            ProviderEntry {
                id: "a".into(),
                name: "A".into(),
                protocol: "anthropic".into(),
                base_url: "https://a.example".into(),
                api_key: "sk-a".into(),
                models: vec![ModelEntry {
                    id: "retired-model".into(),
                    ..Default::default()
                }],
            },
            ProviderEntry {
                id: "b".into(),
                name: "B".into(),
                protocol: "openai".into(),
                base_url: "https://b.example".into(),
                api_key: "sk-b".into(),
                models: vec![ModelEntry {
                    id: "live".into(),
                    ..Default::default()
                }],
            },
        ],
        default_selection: Some(ModelSelection {
            provider_id: "b".into(),
            model_id: "live".into(),
            thinking: "".into(),
        }),
        ..Default::default()
    };
    cfg.normalize();
    // The model is gone from every list (the user deleted it after the session).
    let snapshot = SessionModelConfig {
        provider_id: "a".into(),
        provider: "anthropic".into(),
        model: "deleted-model".into(),
        base_url: "https://a.example".into(),
        max_tokens: 8192,
        context_window: 200_000,
        ..Default::default()
    };
    let resolved = cfg.resolve_session(None, Some(&snapshot)).unwrap();
    assert_eq!(resolved.api_key, "sk-a");
    assert_eq!(resolved.base_url, "https://a.example");
    assert_eq!(resolved.provider_name, "A");
}

#[test]
fn aborting_an_unknown_session_reports_that_it_cannot_finish() {
    // `false` is what makes the panel clear its own busy state: a restarted
    // backend will never send a terminal event for that session.
    let fixture = crate::commands::test_support::app("agent-abort");
    assert!(!agent_abort(fixture.state(), "missing".into()).expect("no error"));
    assert!(
        agent_stop_subagent(fixture.state(), "missing".into(), "child".into())
            .expect_err("an unknown parent is an error")
            .starts_with("SESSION_NOT_FOUND")
    );
    // A tracked parent without that child is `false`: the row is stale.
    // (Building a live Session needs a provider and a window, so the
    // registry stays empty here; the unknown-parent branch is the one this
    // command can distinguish without one.)
}

#[test]
fn the_current_note_is_the_single_owner_of_the_agent_context() {
    let fixture = crate::commands::test_support::app("agent-note");
    agent_set_current_note(fixture.state(), Some("/vault/a.md".into())).expect("set");
    assert_eq!(
        fixture
            .state()
            .current_note
            .lock()
            .expect("lock")
            .as_deref(),
        Some("/vault/a.md")
    );
    // Closing the note clears it; the agent must not keep a stale path.
    agent_set_current_note(fixture.state(), None).expect("clear");
    assert!(fixture.state().current_note.lock().expect("lock").is_none());
}

#[test]
fn only_http_and_local_html_pages_reach_the_study_column() {
    // The study webview is a real browser view; a `file://` or `javascript:`
    // URL would be a way around the vault boundary.
    assert!(parse_study_url("https://example.com/a").is_ok());
    assert!(parse_study_url("http://example.com/a").is_ok());
    for url in [
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,<p>x</p>",
        "about:blank",
        "",
    ] {
        let err = parse_study_url(url).expect_err("refused scheme");
        assert!(!err.is_empty(), "{url} must be refused with a message");
    }
}

#[test]
fn a_local_html_preview_file_is_recognized_by_extension_only() {
    for path in ["/tmp/page.html", "/tmp/page.HTM", "/tmp/a/INDEX.HTML"] {
        assert!(is_local_html(std::path::Path::new(path)), "{path}");
    }
    for path in ["/tmp/page.md", "/tmp/html", "/tmp/page.html.txt"] {
        assert!(!is_local_html(std::path::Path::new(path)), "{path}");
    }
}

#[test]
fn the_preview_version_is_parsed_only_from_the_snapshot_file_name() {
    assert_eq!(
        preview_version_from_url("file:///tmp/creative-preview/preview-7.html"),
        Some(7)
    );
    assert_eq!(
        preview_version_from_url("file:///tmp/creative-preview/preview-12.html?a=1#f"),
        Some(12)
    );
    // The user's own pages, directories, non-numeric versions and
    // neighbouring names are not captured
    assert_eq!(preview_version_from_url("file:///tmp/page.html"), None);
    assert_eq!(preview_version_from_url("file:///tmp/preview-x.html"), None);
    assert_eq!(
        preview_version_from_url("file:///tmp/repreview-3.html"),
        None
    );
    assert_eq!(
        preview_version_from_url("file:///tmp/preview-3.html.bak"),
        None
    );
}

#[tokio::test]
async fn preview_screenshots_are_fetched_by_version_and_the_waiter_registers_first() {
    // With no screenshot stored, the timeout returns None (a short timeout
    // keeps the test from dragging on for 4 seconds)
    assert!(
        wait_preview_shot(987_654, Duration::from_millis(50))
            .await
            .is_none(),
        "an unknown version must never resolve"
    );
    // Once stored, the waiter gets that version immediately
    store_preview_shot(987_655, b"fake-png".to_vec());
    let shot = wait_preview_shot(987_655, Duration::from_secs(1)).await;
    assert_eq!(shot.as_deref(), Some(b"fake-png".as_slice()));
}

/// Every session-bound command answers a disappeared session with the same
/// named code, so the panel can drop its state instead of hanging on a turn
/// that can never emit a terminal event.
#[test]
fn session_bound_commands_report_an_unknown_session_by_its_code() {
    let fixture = crate::commands::test_support::app("agent-unknown-session");
    let state = || fixture.state();
    let missing = "missing-session";

    for error in [
        agent_permission_reply(state(), missing.into(), "r1".into(), true, None, None)
            .expect_err("permission reply"),
        agent_question_reply(state(), missing.into(), "r1".into(), "a".into())
            .expect_err("question reply"),
        agent_jobs(state(), missing.into()).expect_err("jobs"),
        agent_stop_job(state(), missing.into(), "t1".into()).expect_err("stop job"),
        agent_context_breakdown(state(), missing.into()).expect_err("context"),
        agent_get_history(state(), missing.into()).expect_err("history"),
        crate::commands::test_support::block_on(agent_compact(state(), missing.into()))
            .expect_err("compact"),
        crate::commands::test_support::block_on(agent_send(
            state(),
            missing.into(),
            "hi".into(),
            None,
        ))
        .expect_err("send"),
        // An empty prompt is not masked as BAD_ARGS while the session is
        // unknown: the session lookup happens first for both.
        crate::commands::test_support::block_on(agent_edit_user_message(
            state(),
            missing.into(),
            "   ".into(),
            None,
            None,
        ))
        .expect_err("edit"),
    ] {
        assert!(error.starts_with("SESSION_NOT_FOUND"), "{error}");
    }
}

/// The permission mode is parsed before the registry is consulted: a typo is
/// reported as a bad argument even when the session is already gone.
#[test]
fn permission_modes_are_validated_before_the_session_lookup() {
    let fixture = crate::commands::test_support::app("agent-permission-mode");
    let err = agent_set_permission_mode(fixture.state(), "missing".into(), "bogus".into())
        .expect_err("unknown mode");
    assert!(err.starts_with("INVALID_MODE"), "{err}");

    for mode in ["confirm", "auto", "full", "plan"] {
        let err = agent_set_permission_mode(fixture.state(), "missing".into(), mode.into())
            .expect_err("no such session");
        assert!(err.starts_with("SESSION_NOT_FOUND"), "{mode}: {err}");
    }
}

/// The settings page's subagent picker keys rows by id: a duplicate id or an
/// unnamed entry would silently collapse a row or render an empty label.
#[test]
fn the_subagent_catalog_lists_unique_named_definitions() {
    let list = agent_list_subagents().expect("catalog");
    let ids: std::collections::BTreeSet<&str> = list.iter().map(|info| info.id.as_str()).collect();
    assert_eq!(ids.len(), list.len(), "duplicate subagent id");
    for info in &list {
        assert!(!info.id.is_empty());
        assert!(!info.name.trim().is_empty(), "{} has no name", info.id);
        assert!(
            !info.description.trim().is_empty(),
            "{} has no description",
            info.id
        );
    }
    for expected in ["general-purpose", "explore", "plan", "fork"] {
        assert!(
            ids.contains(expected),
            "{expected} missing from the catalog"
        );
    }
}

/// The composer's `@` index is vault-free: paths are relative to the project,
/// sorted, directories included (a `@dir/` mention lists them). Hidden entries
/// stay in, because the agent's own `.agents/skills` lives under a dot
/// directory; the dependency and build trees stay out even without a
/// `.gitignore` saying so.
#[test]
fn the_project_index_keeps_hidden_folders_and_prunes_heavy_dirs() {
    let root = crate::commands::test_support::temp_dir("agent-project-entries");
    std::fs::write(root.join("a.md"), "a").expect("a");
    std::fs::create_dir_all(root.join("sub")).expect("sub");
    std::fs::write(root.join("sub/b.rs"), "b").expect("b");
    // An empty directory is still a usable mention: its listing says so.
    std::fs::create_dir_all(root.join("empty")).expect("empty");
    std::fs::create_dir_all(root.join(".agents/skills/bnote-deploy")).expect("skills");
    std::fs::write(root.join(".agents/skills/bnote-deploy/SKILL.md"), "s").expect("skill");
    // No `.gitignore` here on purpose: the prune is the walk's own rule, so a
    // project that does not ignore its dependencies still keeps them out.
    std::fs::create_dir_all(root.join("node_modules/pkg")).expect("modules");
    std::fs::write(root.join("node_modules/pkg/i.js"), "i").expect("i");
    std::fs::create_dir_all(root.join("target/debug")).expect("target");
    std::fs::write(root.join("target/debug/junk.txt"), "j").expect("junk");

    let fixture = crate::commands::test_support::app("agent-project-entries-state");
    let index = crate::commands::test_support::block_on(agent_list_project_entries(
        fixture.state(),
        root.to_string_lossy().to_string(),
    ))
    .expect("index");
    assert_eq!(
        index.files,
        vec![".agents/skills/bnote-deploy/SKILL.md", "a.md", "sub/b.rs"]
    );
    assert_eq!(
        index.dirs,
        vec![
            ".agents",
            ".agents/skills",
            ".agents/skills/bnote-deploy",
            "empty",
            "sub"
        ]
    );

    // A missing workdir is an empty completion list, never an error.
    let missing = crate::commands::test_support::block_on(agent_list_project_entries(
        fixture.state(),
        "/definitely/not/a/project".into(),
    ))
    .expect("missing workdir");
    assert!(missing.files.is_empty() && missing.dirs.is_empty());

    std::fs::remove_dir_all(&root).ok();
}
