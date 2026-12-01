use super::*;

#[tauri::command]
pub async fn invest_events(
    state: State<'_, AppState>,
    scope: String,
    limit: Option<usize>,
) -> CmdResult<Vec<Event>> {
    let limit = limit.unwrap_or(50);
    db_task(state.invest_db.clone(), move |conn| {
        invest::ingest::list_events(conn, &scope, limit)
    })
    .await
}

#[tauri::command]
pub async fn invest_recent_events(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> CmdResult<Vec<Event>> {
    let limit = limit.unwrap_or(50);
    db_task(state.invest_db.clone(), move |conn| {
        invest::ingest::recent_events(conn, limit)
    })
    .await
}

/// F26: a manually recorded event (source = "manual", no url; the dedup hash
/// still applies so a double submit is ignored, not duplicated).
#[tauri::command]
pub async fn invest_event_add(
    state: State<'_, AppState>,
    scope: String,
    date: String,
    kind: String,
    title: String,
    body: Option<String>,
    sentiment: Option<String>,
) -> CmdResult<bool> {
    let title = title.trim().to_string();
    if title.is_empty() {
        return Err("INVALID_EVENT: title is required".to_string());
    }
    if date.len() != 10 || date.matches('-').count() != 2 {
        return Err(format!(
            "INVALID_EVENT: date must be YYYY-MM-DD (got {date})"
        ));
    }
    db_task(state.invest_db.clone(), move |conn| {
        invest::ingest::insert_event(
            conn,
            &scope,
            &date,
            kind.trim()
                .is_empty()
                .then_some("公告")
                .unwrap_or(kind.trim()),
            &title,
            body.as_deref().unwrap_or(""),
            "manual",
            "",
            sentiment.as_deref(),
        )
    })
    .await
}

// ---------------------------------------------------------------------------
// The ingest pipeline
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn invest_ingest_run(state: State<'_, AppState>) -> CmdResult<IngestRunResult> {
    let vault = state.vault().ok_or("NO_VAULT: open a notebook first")?;
    let db = state.invest_db.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // block_on inside a blocking thread: the fetches are async, the writes
        // take the mutex briefly inside ingest_one.
        tauri::async_runtime::block_on(invest::ingest::run(&db, &vault))
    })
    .await
    .map_err(|e| format!("JOIN_FAILED: {}", e))?
}

#[tauri::command]
pub async fn invest_read_sources(state: State<'_, AppState>) -> CmdResult<String> {
    let vault = state.vault().ok_or("NO_VAULT: open a notebook first")?;
    let cfg = invest::ingest::read_sources(&vault)?;
    Ok(invest::ingest::sources_to_yaml(&cfg))
}

#[tauri::command]
pub async fn invest_save_sources(state: State<'_, AppState>, yaml: String) -> CmdResult<()> {
    let vault = state.vault().ok_or("NO_VAULT: open a notebook first")?;
    // Validate before writing: a broken file never lands on disk.
    let cfg = invest::ingest::parse_sources(&yaml)?;
    let path = invest::root_dir(&vault).join("sources.yaml");
    std::fs::write(&path, &yaml)
        .map_err(|e| format!("WRITE_FAILED: {} ({})", path.display(), e))?;
    let _ = cfg;
    Ok(())
}

/// H7: the raw quotes.yaml (the commented template on first read).
#[tauri::command]
pub async fn invest_read_quotes(state: State<'_, AppState>) -> CmdResult<String> {
    let vault = state.vault().ok_or("NO_VAULT: open a notebook first")?;
    Ok(invest::quotes::read_yaml(&vault))
}

/// H7: validates before writing — a broken file never lands on disk.
#[tauri::command]
pub async fn invest_save_quotes(state: State<'_, AppState>, yaml: String) -> CmdResult<()> {
    let vault = state.vault().ok_or("NO_VAULT: open a notebook first")?;
    invest::quotes::save_yaml(&vault, &yaml)
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn invest_read_skill(
    state: State<'_, AppState>,
    scope: String,
) -> CmdResult<SkillBundle> {
    let vault = state.vault().ok_or("NO_VAULT: open a notebook first")?;
    db_task(state.invest_db.clone(), move |conn| {
        invest::skill::read(conn, &vault, &scope)
    })
    .await
}

#[tauri::command]
pub async fn invest_write_skill(
    state: State<'_, AppState>,
    scope: String,
    skill: String,
    memory: String,
    snapshot: bool,
) -> CmdResult<i64> {
    let vault = state.vault().ok_or("NO_VAULT: open a notebook first")?;
    db_task(state.invest_db.clone(), move |conn| {
        invest::skill::write(conn, &vault, &scope, &skill, &memory, snapshot)
    })
    .await
}

#[tauri::command]
pub async fn invest_skill_learned_edit(
    state: State<'_, AppState>,
    scope: String,
    anchor: String,
    content: String,
    replace: bool,
) -> CmdResult<()> {
    let vault = state.vault().ok_or("NO_VAULT: open a notebook first")?;
    invest::skill::apply_learned_edit(&vault, &scope, &anchor, &content, replace)
}

// ---------------------------------------------------------------------------
// Forecasts (the walk-forward replay)
// ---------------------------------------------------------------------------
