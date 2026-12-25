//! Session lifecycle commands: start, send, edit, stop, ask, history.

use super::*;

/// Starts a session.
///
/// A restored session keeps its own model configuration (the snapshot of the
/// first line of its record): after the catalog changes, a saved session still
/// continues on the model it was created with, and the API key always comes
/// from the current configuration (switching provider requires a new key
/// anyway). A record written before the catalog existed carries the snapshot
/// alone; a current one also carries a `selection` resolved against the
/// catalog.
/// Everything `agent_start_session` and the scheduler need to build one
/// session. Keeping it in one struct means the scheduled path runs the same
/// construction (and the same failure messages) as the panel's path.
pub(crate) struct StartSessionRequest {
    pub study: Option<StudyContent>,
    pub fork: Option<AgentForkSpec>,
    /// Restore a saved session: the model-side history the frontend rebuilt
    /// from the session record's jsonl. Mutually exclusive with `fork`.
    pub history: Option<Vec<crate::agent::types::ChatItem>>,
    /// On restore/fork, the source session's model snapshot.
    pub model: Option<crate::agent::models::SessionModelConfig>,
    /// On restore/fork, the catalog selection the source session ran on.
    pub selection: Option<crate::agent::models::ModelSelection>,
    /// Session shape: omitted = study mode; "coding" anchors at `workdir`.
    pub mode: Option<String>,
    pub workdir: Option<String>,
    pub invest_scope: Option<String>,
    /// Restore: the transcript record id, so the persisted task list continues.
    pub task_list_id: Option<String>,
}

#[tauri::command]
pub async fn agent_start_session(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    study: Option<StudyContent>,
    fork: Option<AgentForkSpec>,
    history: Option<Vec<crate::agent::types::ChatItem>>,
    model: Option<crate::agent::models::SessionModelConfig>,
    selection: Option<crate::agent::models::ModelSelection>,
    mode: Option<String>,
    workdir: Option<String>,
    invest_scope: Option<String>,
    task_list_id: Option<String>,
) -> CmdResult<serde_json::Value> {
    start_session(
        app,
        &state,
        StartSessionRequest {
            study,
            fork,
            history,
            model,
            selection,
            mode,
            workdir,
            invest_scope,
            task_list_id,
        },
    )
    .await
}

/// Starts a session from a request. Shared by the IPC command (the panel) and
/// the scheduler (a scheduled run has no panel open).
pub(crate) async fn start_session(
    app: tauri::AppHandle,
    state: &AppState,
    req: StartSessionRequest,
) -> CmdResult<serde_json::Value> {
    let StartSessionRequest {
        study,
        fork,
        history,
        model,
        selection,
        mode,
        workdir,
        invest_scope,
        task_list_id,
    } = req;
    let session_mode = SessionMode::parse(mode.as_deref())?;
    let cfg = crate::agent::AgentConfig::load();
    let resolved = cfg.resolve_session_for_mode(
        session_mode.definition_id(),
        selection.as_ref(),
        model.as_ref(),
    )?;
    if resolved.api_key.is_empty() {
        return Err("NO_API_KEY: 在设置的 Agent 部分填写 API Key".into());
    }
    // The effective definition is built into the binary; the vault only holds
    // user instructions. The seed history (restore/fork) is carried over
    // unchanged.
    let vault = state.vault();
    let agent_mode = crate::agent::home::AgentMode::from(session_mode);
    let mode_root = crate::agent::home::mode_root(agent_mode);
    let def_id = session_mode.definition_id();
    let def = Arc::new(
        defs::definition(def_id).ok_or_else(|| format!("DEF_MISSING: {def_id} 不在内置定义里"))?,
    );
    // Coding sessions anchor at the opened code project: relative tool paths
    // and bash start there, writes are confined to the project ∪ agent home.
    let workdir = match workdir {
        Some(path) if !path.trim().is_empty() => {
            let root = PathBuf::from(&path);
            if !root.is_dir() {
                return Err(format!("INVALID_WORKDIR: {} 不是目录", path));
            }
            Some(root)
        }
        _ => None,
    };
    if session_mode == SessionMode::Coding && workdir.is_none() {
        return Err("INVALID_WORKDIR: 编码会话需要一个代码项目目录".into());
    }
    // The mode's settings: its own file, plus the code project's two files for
    // coding sessions. MCP servers, skill directories and the permission
    // defaults all come from here, so the three modes never share them.
    let settings_project = if session_mode.reads_project() {
        workdir.as_deref()
    } else {
        None
    };
    let layered = crate::agent::settings::load(agent_mode, &mode_root, settings_project);
    // A project's own servers start only after the user approved that exact
    // definition; the user scope is the user's own file and always runs.
    let mut mcp_servers = layered.settings.mcp_servers.clone();
    crate::agent::trust::TrustStore::load(settings_project)
        .retain_trusted(&mut mcp_servers, &layered.mcp_sources);
    // Only MCP-enabled sessions pay for connecting servers.
    let mcp = if def.mcp_enabled() {
        Arc::new(
            McpManager::connect_all(&mcp_servers, &layered.settings.disabled_mcp_servers).await,
        )
    } else {
        Arc::new(McpManager::empty())
    };
    // The live inventory: one shared catalog (with its watcher) per root set,
    // so a skill added or edited on disk reaches the open sessions. The hook
    // refreshes the panel's `/` menu and the settings page.
    let skills_changed = {
        let handle = app.clone();
        Arc::new(move || {
            if let Err(e) = handle.emit("skills-changed", ()) {
                eprintln!("[agent] skills-changed emit failed: {e}");
            }
        }) as crate::agent::skills::SkillChangeHook
    };
    let skills = crate::agent::skills::shared_catalog(
        agent_mode,
        &mode_root,
        workdir.as_deref(),
        &layered.settings.skill_dirs,
        &layered.settings.disabled_skills,
        Some(skills_changed),
    );

    let provider = Arc::new(Provider::from_resolved(&resolved));

    // Fork: copy a history prefix from the source session (the count is
    // authoritative in the backend's end event -- truncate if too long, use
    // what exists if too short). A missing source session means the frontend
    // state is stale, so report it honestly.
    // Restore: the frontend turns the session record back into ChatItems and
    // uses them directly as the initial history.
    let fork_from = fork.as_ref().map(|spec| spec.from.clone());
    let seed_items: Vec<crate::agent::types::ChatItem> = match (history, &fork) {
        (Some(items), _) => items,
        (None, None) => Vec::new(),
        (None, Some(spec)) => {
            let snapshot = {
                let registry = state.sessions.lock().map_err(|e| e.to_string())?;
                let src = registry
                    .get(&spec.from)
                    .ok_or_else(|| "SESSION_NOT_FOUND: 源会话已不存在".to_string())?;
                src.history()
            };
            let n = spec.items.min(snapshot.len());
            snapshot[..n].to_vec()
        }
    };

    let vault_name = vault
        .as_ref()
        .and_then(|v| v.file_name().map(|s| s.to_string_lossy().to_string()))
        .unwrap_or_default();
    let current_note = state.current_note.lock().ok().and_then(|n| n.clone());
    let mcp_names: Vec<String> = mcp.tools().iter().map(|t| t.name.clone()).collect();
    // `additionalDirectories` widens the writable roots for this session.
    let extra_roots: Vec<PathBuf> = layered
        .settings
        .permissions
        .additional_directories
        .iter()
        .map(PathBuf::from)
        .collect();
    // A random live id, not a timestamp counter. The id reaches the remote RPC
    // surface as the session handle, and a phone that guesses one must not be
    // able to address a session at all (the allowlist gate is the primary
    // control; unguessable ids are defense in depth).
    let id = format!("s{:032x}", rand::random::<u128>());
    // The persisted task list id also names the job directory: a restored
    // conversation finds its old job records (marked interrupted) and the
    // high-water mark keeps new ids from colliding with ones it already saw.
    let task_list_id = task_list_id.unwrap_or_else(|| id.clone());
    let jobs = jobs_for(&task_list_id);
    let invest_mode = session_mode == SessionMode::Invest;
    let ctx = Arc::new(ToolContext {
        vault: vault.clone(),
        data_dir: state.data_dir(),
        study_content: Arc::new(std::sync::RwLock::new(study)),
        abort: crate::agent::cancel::Abort::new(),
        app: Some(app.clone()),
        preview_seq: std::sync::atomic::AtomicU64::new(0),
        workdir,
        shell: Arc::new(ShellCwd::new()),
        jobs,
        terminals: Some(state.terminals.clone()),
        read_paths: std::sync::Mutex::new(Vec::new()),
        files: Arc::new(crate::agent::file_state::FileStateCache::new()),
        vision: std::sync::atomic::AtomicBool::new(resolved.vision),
        extra_roots,
        invest_scope: invest_scope.clone(),
        invest_db: invest_mode.then(|| state.invest_db.clone()),
        invest_evidence: invest_mode.then(|| {
            Arc::new(std::sync::Mutex::new(
                crate::invest::evidence::EvidenceStore::new(),
            ))
        }),
        longbridge: invest_mode.then(|| state.longbridge.clone()),
        computer_use: Some(Arc::new(crate::computer_use::SessionState::new())),
    });
    let session = Arc::new(create_session(SessionSeed {
        id: id.clone(),
        mode: session_mode,
        def: def.clone(),
        vault_name,
        current_note,
        mcp_names,
        skills,
        mcp: mcp.clone(),
        provider,
        selection: resolved.selection(),
        ctx,
        app: Some(app.clone()),
        context_window: resolved.context_window,
        permission_mode: None,
        task_list_id: Some(task_list_id),
        log_requests: cfg.log_requests,
        subagent_concurrency: cfg.subagent_concurrency,
        mode_root: Some(mode_root.clone()),
    }));
    {
        let mut registry = state.sessions.lock().map_err(|e| e.to_string())?;
        registry.insert(id.clone(), session.clone());
    }
    // The self weak-reference powers the background-task wakeup path.
    if let Ok(mut slot) = session.self_ref.lock() {
        *slot = Some(Arc::downgrade(&session));
    }
    // The panel's job strip is fed by the registry's signals.
    session.observe_jobs();
    // Restore/fork seeds enter the history after construction; the same call
    // derives the "edit and resend" anchor from the record's shape (a record
    // stores the user's own messages only).
    if !seed_items.is_empty() {
        session.seed_history(seed_items);
    }
    // SessionStart hooks run once, before the first request.
    session.run_start_hook().await;
    // A fork copies the source goal as a paused snapshot: the new branch owns
    // the same objective but must not spend turns before the user looks at it
    // (ZCode's fork contract). A copy failure never takes the session down.
    if let Some(from) = fork_from {
        let source_goal = {
            let registry = state.sessions.lock().map_err(|e| e.to_string())?;
            registry
                .get(&from)
                .and_then(|source| source.goal_snapshot())
        };
        if let Some(mut goal) = source_goal {
            goal.pause("分叉自一个目标,已暂停;继续后才会计入续跑");
            if let Err(e) = session.adopt_goal(goal) {
                eprintln!("[agent] fork goal copy failed: {e}");
            }
        }
    }
    let goal = session.goal_snapshot();
    // The todo list this session resumed (it is loaded from disk at
    // construction): the panel shows it at once instead of waiting for the next
    // TodoWrite, and the `todos` event cannot be used here — it would race the
    // panel attaching its session id.
    let todos = session
        .todos
        .lock()
        .map(|g| crate::agent::todo::render(&g))
        .unwrap_or_default();

    let (_, skills_snapshot) = session.skills.snapshot();
    Ok(serde_json::json!({
        "sessionId": id,
        "skills": skills_snapshot.skills,
        "mcpTools": mcp.tools().iter().map(|t| t.name.clone()).collect::<Vec<_>>(),
        "mcpErrors": mcp.errors.clone(),
        "definition": {
            "id": def.id,
            "name": def.display_name(),
            "description": def.description.clone(),
            "tools": def.effective_tools(),
        },
        // The model configuration this session actually uses: the panel's
        // picker shows it, and the session record writes it into its metadata
        // line so a restore continues from the snapshot (decoupled from the
        // current settings). `selection` is what a restore resolves against
        // the catalog.
        "model": resolved.snapshot(),
        "selection": resolved.selection(),
        "todos": todos,
        // The goal this session resumed (or the forked snapshot); the panel
        // shows it without waiting for an event, the same contract as todos.
        "goal": goal,
    }))
}

/// Switches the model / thinking level of an open session.
///
/// The next round of the turn uses it; a request that is already streaming
/// finishes on the provider it started with (see `Session::set_model`). The
/// catalog is read from disk here, so a provider added since the session
/// started is selectable without restarting it.
#[tauri::command]
pub async fn agent_set_session_model(
    state: State<'_, AppState>,
    session_id: String,
    selection: crate::agent::models::ModelSelection,
) -> CmdResult<serde_json::Value> {
    let cfg = tauri::async_runtime::spawn_blocking(crate::agent::AgentConfig::load)
        .await
        .map_err(|e| format!("JOIN_FAILED: {}", e))?;
    let resolved = cfg.resolve(Some(&selection))?;
    if resolved.api_key.is_empty() {
        return Err(format!(
            "NO_API_KEY: 供应商 {} 没有填写 API Key",
            resolved.provider_name
        ));
    }
    let session = {
        let registry = state.sessions.lock().map_err(|e| e.to_string())?;
        registry
            .get(&session_id)
            .cloned()
            .ok_or_else(|| "SESSION_NOT_FOUND: 会话已不存在".to_string())?
    };
    session.set_model(
        Arc::new(Provider::from_resolved(&resolved)),
        resolved.context_window,
        resolved.selection(),
    );
    Ok(serde_json::json!({
        "model": resolved.snapshot(),
        "selection": resolved.selection(),
    }))
}

/// Manual compaction (/compact). Same claim protocol as agent_send: the CAS
/// keeps two compactions from racing a running turn.
#[tauri::command]
pub async fn agent_compact(state: State<'_, AppState>, session_id: String) -> CmdResult<()> {
    let session = {
        let registry = state.sessions.lock().map_err(|e| e.to_string())?;
        registry
            .get(&session_id)
            .cloned()
            .ok_or("SESSION_NOT_FOUND".to_string())?
    };
    let Some(guard) = session.claim_turn() else {
        return Err("SESSION_BUSY: 还有回复在生成".into());
    };
    tauri::async_runtime::spawn(async move {
        use futures::FutureExt;
        let turn = std::panic::AssertUnwindSafe(session.run_compact_claimed(guard));
        if turn.catch_unwind().await.is_err() {
            session.emit(crate::agent::types::AgentEvent::Error {
                message: "压缩失败,本轮已中止(可重试)".into(),
                items: session.history().len(),
            });
        }
    });
    Ok(())
}

#[tauri::command]
pub async fn agent_send(
    state: State<'_, AppState>,
    session_id: String,
    text: String,
    // Older callers (the browser harness) send no images: the absent Option
    // defaults to empty and behaves like plain text.
    images: Option<Vec<crate::agent::types::InlineImage>>,
) -> CmdResult<()> {
    let session = {
        let registry = state.sessions.lock().map_err(|e| e.to_string())?;
        registry
            .get(&session_id)
            .cloned()
            .ok_or_else(|| "SESSION_NOT_FOUND".to_string())?
    };
    // Check and claim must be atomic: loading first and setting the flag
    // later, inside the spawned task, leaves a window in which two sends
    // both slip in and run the same session history concurrently. The claim
    // travels into the task as a guard; its drop ends the turn and may start
    // a queued wake turn.
    let Some(guard) = session.claim_turn() else {
        return Err("SESSION_BUSY: 还有回复在生成".into());
    };
    // Run the turn in the background; events stream to the frontend.
    tauri::async_runtime::spawn(async move {
        use futures::FutureExt;
        let turn = std::panic::AssertUnwindSafe(session.send_claimed(
            &text,
            &text,
            images.unwrap_or_default(),
            "",
            guard,
        ));
        // A panic must still produce a terminal event: otherwise the frontend
        // stays stuck on "generating", and later sends are rejected by
        // SESSION_BUSY with only a toast that disappears after seconds.
        if turn.catch_unwind().await.is_err() {
            session.emit(crate::agent::types::AgentEvent::Error {
                message: "会话内部错误,本轮已中止(可重试)".into(),
                items: session.history().len(),
            });
        }
    });
    Ok(())
}

/// How long "edit and resend" waits for a running turn to stop before giving
/// up. The abort token ends a streaming request at once; the wait only covers
/// the turn's closing hooks.
const EDIT_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Edit the last user message and resend it (ZCode's `editUserQuery`).
///
/// A running turn is stopped first — the user realized the prompt was wrong
/// while the reply was still streaming, so editing must not wait for it. Then
/// the prompt and everything it produced leave the session history: the next
/// request carries the new text instead of the old question plus a half
/// reply. Returns the number of history entries kept (the caller trims its own
/// view with it, and the new prompt is the next entry).
#[tauri::command]
pub async fn agent_edit_user_message(
    state: State<'_, AppState>,
    session_id: String,
    text: String,
    prompt: Option<String>,
    images: Option<Vec<crate::agent::types::InlineImage>>,
) -> CmdResult<serde_json::Value> {
    let session = {
        let registry = state.sessions.lock().map_err(|e| e.to_string())?;
        registry
            .get(&session_id)
            .cloned()
            .ok_or_else(|| "SESSION_NOT_FOUND".to_string())?
    };
    // Validated before anything is destroyed: an empty prompt would cut the
    // history away and then fail to open a turn, losing both.
    if text.trim().is_empty() && images.as_ref().map_or(true, |list| list.is_empty()) {
        return Err("BAD_ARGS: 消息不能为空".into());
    }
    // The truncation must not race the loop appending its own messages, so a
    // live turn is aborted and awaited before the history is cut. Its terminal
    // event still goes out (the panel clears "generating" from it).
    if session.run.is_running() {
        session.stop_turn();
        let deadline = std::time::Instant::now() + EDIT_IDLE_TIMEOUT;
        while session.run.is_running() {
            if std::time::Instant::now() >= deadline {
                return Err("SESSION_BUSY: 上一轮还在收尾,请稍后再试".into());
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }
    let Some(guard) = session.claim_turn() else {
        return Err("SESSION_BUSY: 还有回复在生成".into());
    };
    // Nothing destructive happens before the rewind succeeds: a session with
    // no prompt (empty, or compacted) reports it and keeps its slot free.
    let kept = match session.rewind_last_prompt() {
        Ok(kept) => kept,
        Err(message) => return Err(message),
    };
    // The transcript keeps the user's own text; the model gets the expanded
    // skill prompt when the client supplied one (see Session::send_claimed).
    let prompt = prompt
        .filter(|p| !p.is_empty())
        .unwrap_or_else(|| text.clone());
    tauri::async_runtime::spawn(async move {
        use futures::FutureExt;
        let turn = std::panic::AssertUnwindSafe(session.send_claimed(
            &text,
            &prompt,
            images.unwrap_or_default(),
            "",
            guard,
        ));
        if turn.catch_unwind().await.is_err() {
            session.emit(crate::agent::types::AgentEvent::Error {
                message: "会话内部错误,本轮已中止(可重试)".into(),
                items: session.history().len(),
            });
        }
    });
    Ok(serde_json::json!({ "keptItems": kept }))
}

/// Admits a user message while a turn may be running: the backend owns the
/// queue and never aborts an agent. `mode` is queue (wait for the turn), steer
/// (inject at the next safe boundary) or start (yield the turn and start now;
/// running agents are detached to background tasks and keep running).
#[tauri::command]
pub fn agent_submit_message(
    state: State<'_, AppState>,
    session_id: String,
    text: String,
    prompt: Option<String>,
    images: Option<Vec<crate::agent::types::InlineImage>>,
    client_id: Option<String>,
    mode: Option<String>,
) -> CmdResult<serde_json::Value> {
    let session = {
        let registry = state.sessions.lock().map_err(|e| e.to_string())?;
        registry
            .get(&session_id)
            .cloned()
            .ok_or_else(|| "SESSION_NOT_FOUND".to_string())?
    };
    let mode = match mode.as_deref().unwrap_or("queue") {
        "steer" => crate::agent::session::InputMode::Steer,
        "start" | "interrupt" => crate::agent::session::InputMode::Start,
        "queue" => crate::agent::session::InputMode::Queue,
        other => return Err(format!("BAD_ARGS: unknown send mode {other}")),
    };
    let prompt = prompt
        .filter(|p| !p.is_empty())
        .unwrap_or_else(|| text.clone());
    let outcome = session.submit_input(
        &text,
        &prompt,
        images.unwrap_or_default(),
        client_id.as_deref().unwrap_or(""),
        mode,
    )?;
    Ok(serde_json::json!({ "outcome": outcome }))
}

/// The current queue of this session (the queue strip's initial read).
#[tauri::command]
pub fn agent_queued_inputs(
    state: State<'_, AppState>,
    session_id: String,
) -> CmdResult<Vec<crate::agent::types::QueuedInputInfo>> {
    let registry = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = registry
        .get(&session_id)
        .ok_or_else(|| "SESSION_NOT_FOUND".to_string())?;
    Ok(session
        .run
        .pending_inputs()
        .iter()
        .map(crate::agent::session::PendingInput::info)
        .collect())
}

/// Drops one queued message from the session's queue.
#[tauri::command]
pub fn agent_remove_queued_input(
    state: State<'_, AppState>,
    session_id: String,
    id: u64,
) -> CmdResult<bool> {
    let registry = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = registry
        .get(&session_id)
        .ok_or_else(|| "SESSION_NOT_FOUND".to_string())?;
    Ok(session.remove_queued_input(id))
}

/// Sends one queued message now (yields the running turn; agents keep running).
#[tauri::command]
pub fn agent_send_queued_now(
    state: State<'_, AppState>,
    session_id: String,
    id: u64,
) -> CmdResult<bool> {
    let registry = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = registry
        .get(&session_id)
        .ok_or_else(|| "SESSION_NOT_FOUND".to_string())?;
    session.send_queued_input_now(id)
}

/// Stops the running turn. Returns whether the session is still live: `false`
/// means the backend can never produce a terminal event for it (the process
/// restarted — a dev rebuild, a replaced binary), so the caller has to clear
/// its busy state itself. A silent Ok here left the panel on "generating"
/// forever with a stop button that did nothing — the one state where stop
/// genuinely cannot work.
#[tauri::command]
pub fn agent_abort(state: State<'_, AppState>, session_id: String) -> CmdResult<bool> {
    let registry = state.sessions.lock().map_err(|e| e.to_string())?;
    if let Some(session) = registry.get(&session_id) {
        session.stop_turn();
        return Ok(true);
    }
    Ok(false)
}

/// Stops one subagent of a session (the stop button on its row in the panel).
///
/// The abort is the child's own independent token: it ends that agent (and its
/// own descendants) and leaves its parent turn and siblings running. `false` =
/// no such child any more (it finished and the panel is closing a stale row),
/// which the UI treats as done.
#[tauri::command]
pub fn agent_stop_subagent(
    state: State<'_, AppState>,
    session_id: String,
    agent_id: String,
) -> CmdResult<bool> {
    let parent = {
        let registry = state.sessions.lock().map_err(|e| e.to_string())?;
        registry.get(&session_id).cloned()
    }
    .ok_or_else(|| "SESSION_NOT_FOUND".to_string())?;
    Ok(parent.stop_child(&agent_id).is_some())
}

/// The panel's job strip: every shell, subagent and terminal of a session.
/// The panel also maintains it from `jobs` events; this command is the initial
/// read when a session panel mounts (or after a reconnect).
#[tauri::command]
pub fn agent_jobs(
    state: State<'_, AppState>,
    session_id: String,
) -> CmdResult<Vec<crate::agent::jobs::JobInfo>> {
    let registry = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = registry
        .get(&session_id)
        .ok_or_else(|| "SESSION_NOT_FOUND".to_string())?;
    Ok(session.jobs_snapshot())
}

/// Stops one job from the panel (the stop button on a job row): a shell
/// process group, a subagent's run, or a terminal (`t<id>`).
/// `None` = unknown id (the panel closes a stale row); `Some(running)` says
/// whether anything was actually stopped.
#[tauri::command]
pub fn agent_stop_job(
    state: State<'_, AppState>,
    session_id: String,
    task_id: String,
) -> CmdResult<Option<bool>> {
    let registry = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = registry
        .get(&session_id)
        .ok_or_else(|| "SESSION_NOT_FOUND".to_string())?;
    Ok(session.stop_job(&task_id))
}

/// The composer's context card: rough per-part context sizes (estimated
/// tokens) of the live session. The real total comes from the usage events.
#[tauri::command]
pub fn agent_context_breakdown(
    state: State<'_, AppState>,
    session_id: String,
) -> CmdResult<crate::agent::session::ContextBreakdown> {
    let registry = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = registry
        .get(&session_id)
        .ok_or_else(|| "SESSION_NOT_FOUND".to_string())?;
    Ok(session.context_breakdown())
}

/// The panel's answer to a tool approval request (`ask` permission).
/// The composer's permission mode for this session (confirm / auto / full).
#[tauri::command]
pub fn agent_set_permission_mode(
    state: State<'_, AppState>,
    session_id: String,
    mode: String,
) -> CmdResult<()> {
    let mode = crate::agent::permissions::Mode::parse(&mode)
        .ok_or_else(|| format!("INVALID_MODE: 未知的权限模式 {mode:?}"))?;
    let registry = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = registry
        .get(&session_id)
        .ok_or_else(|| "SESSION_NOT_FOUND".to_string())?;
    session.set_permission_mode(mode);
    Ok(())
}

#[tauri::command]
pub fn agent_permission_reply(
    state: State<'_, AppState>,
    session_id: String,
    request_id: String,
    allow: bool,
    feedback: Option<String>,
    remember: Option<bool>,
) -> CmdResult<()> {
    let session = {
        let registry = state.sessions.lock().map_err(|e| e.to_string())?;
        registry
            .get(&session_id)
            .cloned()
            .ok_or_else(|| "SESSION_NOT_FOUND".to_string())?
    };
    session.resolve_permission(
        &request_id,
        crate::agent::session::PermissionAnswer {
            allow,
            feedback,
            remember: remember.unwrap_or(false),
        },
    )
}

/// The panel's answer to an `ask_user_question` call.
#[tauri::command]
pub fn agent_question_reply(
    state: State<'_, AppState>,
    session_id: String,
    request_id: String,
    answer: String,
) -> CmdResult<()> {
    let session = {
        let registry = state.sessions.lock().map_err(|e| e.to_string())?;
        registry
            .get(&session_id)
            .cloned()
            .ok_or_else(|| "SESSION_NOT_FOUND".to_string())?
    };
    session.resolve_question(&request_id, answer)
}

#[tauri::command]
pub fn agent_get_history(
    state: State<'_, AppState>,
    session_id: String,
) -> CmdResult<Vec<crate::agent::types::ChatItem>> {
    let registry = state.sessions.lock().map_err(|e| e.to_string())?;
    let session = registry.get(&session_id).ok_or("SESSION_NOT_FOUND")?;
    Ok(session.history())
}

#[tauri::command]
pub fn agent_set_current_note(state: State<'_, AppState>, path: Option<String>) -> CmdResult<()> {
    if let Ok(mut note) = state.current_note.lock() {
        *note = path;
    }
    Ok(())
}
