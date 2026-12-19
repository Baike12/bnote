//! The invest scope card is injected into the opening user context, not the
//! system prompt.

use super::*;

use crate::invest::db;
use std::sync::{Arc, Mutex};

fn invest_db() -> db::Db {
    crate::commands::test_support::test_home();
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    db::migrate(&conn).unwrap();
    crate::invest::instruments::upsert(
        &conn,
        &crate::invest::model::Instrument {
            code: "NVDA".into(),
            market: "us".into(),
            name: "英伟达".into(),
            industry: "半导体".into(),
            sector_code: None,
            sector_sub: None,
            kind: "stock".into(),
            note: String::new(),
            watch: false,
        },
    )
    .unwrap();
    crate::invest::instruments::upsert_snapshot(
        &conn,
        &crate::invest::model::Snapshot {
            code: "NVDA".into(),
            market: "us".into(),
            price: Some(145.2),
            prev_close: Some(143.0),
            open: Some(143.5),
            high: Some(146.0),
            low: Some(142.0),
            volume: Some(1_000_000.0),
            amount: Some(145_200_000.0),
            turnover: None,
            pe: Some(28.5),
            pb: Some(9.1),
            market_cap: Some(1_000_000_000_000.0),
            float_cap: None,
            limit_up: None,
            limit_down: None,
            amplitude: None,
            volume_ratio: None,
            currency: Some("USD".into()),
            fetched_at: 1_767_000_000,
        },
    )
    .unwrap();
    Arc::new(Mutex::new(Some(conn)))
}

fn invest_session(id: &str, scope: Option<&str>, db: Option<db::Db>) -> Session {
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
    let def = crate::agent::defs::definition("invest").expect("invest definition");
    create_session(SessionSeed {
        id: id.into(),
        mode: SessionMode::Invest,
        def: Arc::new(def),
        vault_name: "test".into(),
        current_note: None,
        mcp_names: Vec::new(),
        skills: crate::agent::skills::SkillCatalog::from_registry(
            crate::agent::skills::SkillRegistry { skills: Vec::new() },
        ),
        mcp: Arc::new(McpManager::empty()),
        provider: Arc::new(Provider::from_resolved(&resolved)),
        selection: crate::agent::models::ModelSelection {
            provider_id: "test".into(),
            model_id: "test".into(),
            thinking: String::new(),
        },
        ctx: Arc::new(ToolContext {
            vault: None,
            data_dir: std::env::temp_dir().join(format!("bnote-invest-session-{id}")),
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
            invest_scope: scope.map(str::to_string),
            invest_db: db,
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

#[test]
fn the_invest_scope_card_lands_in_the_opening_context() {
    let session = invest_session("invest-card", Some("stock:NVDA"), Some(invest_db()));
    let context = session
        .user_context()
        .expect("the invest card builds context");
    assert!(context.contains("<system-reminder>"), "{context}");
    assert!(context.contains("# 投资标的上下文"), "{context}");
    assert!(context.contains("当前作用域: stock:NVDA"), "{context}");
    assert!(context.contains("145.20 USD"), "{context}");
    assert!(context.contains("as_of:"), "{context}");
    assert!(context.contains("不要编造缺失数据"), "{context}");
    // The card is context data, not part of the frozen system prompt.
    let prompts = crate::agent::defs::definition("invest")
        .expect("invest definition")
        .prompts
        .join("\n");
    assert!(!prompts.contains("当前作用域: stock:NVDA"));
    assert!(prompts.contains("由会话上下文注入"));
}

#[test]
fn a_session_without_an_invest_scope_adds_no_card() {
    let session = invest_session("invest-no-scope", None, Some(invest_db()));
    if let Some(context) = session.user_context() {
        assert!(!context.contains("# 投资标的上下文"), "{context}");
    }
}
