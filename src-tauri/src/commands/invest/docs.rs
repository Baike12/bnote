use super::*;

#[tauri::command]
pub async fn invest_ensure_scope_docs(
    state: State<'_, AppState>,
    scope: String,
    title: String,
) -> CmdResult<Vec<DocInfo>> {
    let vault = state.vault().ok_or("NO_VAULT: open a notebook first")?;
    db_task(state.invest_db.clone(), move |conn| {
        invest::docs::ensure_scope_docs(conn, &vault, &scope, &title)?;
        invest::docs::list_scope_files(conn, &vault, &scope)
    })
    .await
}

#[tauri::command]
pub async fn invest_list_docs(
    state: State<'_, AppState>,
    scope: String,
) -> CmdResult<Vec<DocInfo>> {
    let vault = state.vault().ok_or("NO_VAULT: open a notebook first")?;
    db_task(state.invest_db.clone(), move |conn| {
        invest::docs::list_scope_files(conn, &vault, &scope)
    })
    .await
}

#[tauri::command]
pub async fn invest_read_doc(state: State<'_, AppState>, rel_path: String) -> CmdResult<String> {
    let vault = state.vault().ok_or("NO_VAULT: open a notebook first")?;
    invest::docs::read_doc(&vault, &rel_path)
}

#[tauri::command]
pub async fn invest_write_doc(
    state: State<'_, AppState>,
    rel_path: String,
    content: String,
    scope: String,
    kind: Option<String>,
) -> CmdResult<()> {
    let vault = state.vault().ok_or("NO_VAULT: open a notebook first")?;
    let kind = kind.unwrap_or_else(|| "note".to_string());
    db_task(state.invest_db.clone(), move |conn| {
        invest::docs::write_doc(conn, &vault, &rel_path, &content, &scope, &kind)
    })
    .await
}

#[tauri::command]
pub async fn invest_search_knowledge(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> CmdResult<Vec<SearchHit>> {
    let vault = state.vault().ok_or("NO_VAULT: open a notebook first")?;
    let limit = limit.unwrap_or(20);
    db_task(state.invest_db.clone(), move |conn| {
        let hits = invest::docs::search(conn, &query, limit)?;
        // The excerpt is cut from the file body (the contentless FTS mirror
        // cannot produce snippet() output). A file deleted after indexing
        // just degrades to an empty excerpt, not an error.
        Ok(hits
            .into_iter()
            .map(|doc| {
                let body = invest::docs::read_doc(&vault, &doc.rel_path).unwrap_or_default();
                SearchHit {
                    snippet: invest::docs::snippet_around(&body, &query, 48),
                    doc,
                }
            })
            .collect())
    })
    .await
}

// ---------------------------------------------------------------------------
// Ontology (the knowledge graph)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn invest_graph_view(
    state: State<'_, AppState>,
    name: String,
    kind: String,
) -> CmdResult<Option<GraphView>> {
    db_task(state.invest_db.clone(), move |conn| {
        invest::ontology::graph_view(conn, &name, &kind)
    })
    .await
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
