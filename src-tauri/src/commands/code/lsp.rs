use super::*;

/// Resolve which language server this language should use (the frontend
/// decides from this whether to show the LSP entry).
#[tauri::command]
pub async fn code_lsp_resolve(
    root: String,
    language: String,
    path: Option<String>,
    overrides: Option<ServerConfig>,
) -> CmdResult<Option<ResolvedServerInfo>> {
    let root = canonical_root(&root)?;
    let resolved = crate::code::lsp::resolve_server(
        &root,
        &language,
        path.as_deref().unwrap_or(""),
        overrides.as_ref(),
    );
    Ok(resolved.map(|r| ResolvedServerInfo {
        command: r.config.command,
        args: r.config.args,
        disabled: r.disabled,
    }))
}

/// Shape of the resolve result handed to the frontend.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedServerInfo {
    pub command: String,
    pub args: Vec<String>,
    pub disabled: bool,
}

/// Make sure the server that serves `path` is running.
///
/// `path` decides the workspace: for Python the venv lives in the subproject,
/// so a repository of several assignments gets one server per assignment (see
/// `code::lsp::server_root`). The call is idempotent: an already running
/// server for that workspace is returned, not restarted.
#[tauri::command]
pub async fn code_lsp_start(
    app: AppHandle,
    state: State<'_, AppState>,
    root: String,
    language: String,
    path: String,
    overrides: Option<ServerConfig>,
) -> CmdResult<CodeLspState> {
    let root = canonical_root(&root)?;
    let rel = path.replace('\\', "/");
    let Some(resolved) =
        crate::code::lsp::resolve_server(&root, &language, &rel, overrides.as_ref())
    else {
        return Err(format!(
            "LSP_UNSUPPORTED: {} 没有可用的语言服务器",
            language
        ));
    };
    if resolved.disabled {
        return Err(format!("LSP_DISABLED: {} 已被项目配置关掉", language));
    }
    let workspace = crate::code::lsp::server_root(&root, &language, &rel);
    let manager = manager_for(&state, &root)?;
    manager
        .ensure(&language, &workspace, &resolved.config, app)
        .await
        .map(|_| CodeLspState {
            language,
            state: "running".to_string(),
        })
}

/// Stop all language servers of this project.
#[tauri::command]
pub async fn code_lsp_stop(state: State<'_, AppState>, root: String) -> CmdResult<()> {
    let root = canonical_root(&root)?;
    let key = root_key(&root);
    let manager = {
        let mut map = state.code_lsp.lock().map_err(|_| "lock poisoned")?;
        map.remove(&key)
    };
    if let Ok(mut trees) = state.code_trees.lock() {
        // This root was torn down: the file tree cache goes with it, so a
        // closed project does not stay in memory forever.
        trees.remove(&key);
    }
    if let Some(m) = manager {
        m.stop_all();
    }
    Ok(())
}

/// Which language servers are alive right now.
#[tauri::command]
pub async fn code_lsp_status(
    state: State<'_, AppState>,
    root: String,
) -> CmdResult<Vec<CodeLspState>> {
    let root = canonical_root(&root)?;
    let key = root_key(&root);
    let manager = state
        .code_lsp
        .lock()
        .ok()
        .and_then(|m| m.get(&key).cloned());
    let Some(manager) = manager else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for language in [
        "typescript",
        "typescriptreact",
        "javascript",
        "rust",
        "go",
        "python",
    ] {
        if manager.has_any(language) {
            out.push(CodeLspState {
                language: language.to_string(),
                state: "running".to_string(),
            });
        }
    }
    Ok(out)
}

/// Sync the file content to the language server (didOpen / didChange).
#[tauri::command]
pub async fn code_lsp_sync(
    app: AppHandle,
    state: State<'_, AppState>,
    root: String,
    path: String,
    content: String,
) -> CmdResult<bool> {
    let root = canonical_root(&root)?;
    let abs = project::resolve_target(&root, &path)?.abs;
    let language = lang::language_for_path(&abs).to_string();
    let manager = manager_for(&state, &root)?;
    // The document belongs to the server of its own workspace (Python: its
    // subproject); a document from another subproject must not be pushed into
    // this instance.
    let workspace = crate::code::lsp::server_root(&root, &language, &path);
    let Some(client) = manager.get(&language, &workspace) else {
        return Ok(false); // No server running: the frontend calls code_lsp_start first
    };
    if !client.alive.load(std::sync::atomic::Ordering::Relaxed) {
        return Ok(false);
    }
    let uri = crate::lsp::path_to_uri(&abs);
    let known = client
        .docs
        .lock()
        .map_err(|_| "lock poisoned")?
        .contains_key(&uri);
    if known {
        client.did_change(&uri, &content).await?;
    } else {
        client.did_open(&uri, &language, &content).await?;
    }
    let _ = app;
    Ok(true)
}

/// Close a document (didClose).
#[tauri::command]
pub async fn code_lsp_close(
    state: State<'_, AppState>,
    root: String,
    path: String,
) -> CmdResult<()> {
    let root = canonical_root(&root)?;
    let abs = project::resolve_target(&root, &path)?.abs;
    let language = lang::language_for_path(&abs).to_string();
    let manager = manager_for(&state, &root)?;
    let workspace = crate::code::lsp::server_root(&root, &language, &path);
    if let Some(client) = manager.get(&language, &workspace) {
        let uri = crate::lsp::path_to_uri(&abs);
        let _ = client.did_close(&uri).await;
    }
    Ok(())
}

/// Forward a language server request.
///
/// - `method` goes through an allowlist, so no other request can slip in here;
/// - `textDocument.uri` is injected by the backend from `path`, so the frontend
///   cannot forge a document;
/// - "the server cannot be asked" is an **error** (`LSP_NOT_RUNNING` /
///   `LSP_UNREACHABLE`), never a null: null is the server's own answer "nothing
///   at this position", and telling the two apart is what lets the UI say why
///   a jump did not happen.
#[tauri::command]
pub async fn code_lsp_request(
    state: State<'_, AppState>,
    root: String,
    language: String,
    method: String,
    path: Option<String>,
    mut params: Value,
) -> CmdResult<Value> {
    const ALLOWED: &[&str] = &[
        "textDocument/definition",
        "textDocument/typeDefinition",
        "textDocument/implementation",
        "textDocument/references",
        "textDocument/hover",
        "textDocument/completion",
        "textDocument/signatureHelp",
        "textDocument/documentSymbol",
        "textDocument/prepareRename",
        "textDocument/rename",
        "workspace/symbol",
    ];
    if !ALLOWED.contains(&method.as_str()) {
        return Err(format!("FORBIDDEN_METHOD: {}", method));
    }
    let root = canonical_root(&root)?;
    let manager = manager_for(&state, &root)?;
    // A request that names a document must reach the server of that document's
    // workspace (Python: its subproject); a path-less one (`workspace/symbol`)
    // can use any live server of the language.
    let client = match &path {
        Some(p) => {
            let workspace = crate::code::lsp::server_root(&root, &language, p);
            manager.get(&language, &workspace)
        }
        None => manager.live_of(&language),
    };
    let Some(client) = client else {
        return Err(format!("LSP_NOT_RUNNING: {} 语言服务器没有启动", language));
    };
    if !params.is_object() {
        params = Value::Object(serde_json::Map::new());
    }
    if let Some(p) = &path {
        let abs = project::resolve_target(&root, p)?.abs;
        params["textDocument"] = serde_json::json!({ "uri": crate::lsp::path_to_uri(&abs) });
    }
    match client.interaction_request(&method, params).await {
        Ok(v) => Ok(v),
        // A server that dies mid-request never answers: say so instead of
        // pretending it had nothing to say.
        Err(e) if e.starts_with("LSP_DIED") || e.starts_with("LSP_TIMEOUT") => {
            Err(format!("LSP_UNREACHABLE: {}", e))
        }
        Err(e) => Err(e),
    }
}
