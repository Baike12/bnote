use super::*;

/// The set of language servers of one project.
pub struct LspManager {
    pub root: PathBuf,
    /// (language, workspace root) → client.
    ///
    /// One entry per language for everything but Python. Python gets one per
    /// subproject, because each subproject has its own virtual environment and
    /// a process can only carry one `VIRTUAL_ENV`. The map is shared with the
    /// sinks (`Arc`), which use it to answer "is this language still served"
    /// when one instance exits.
    clients: Arc<Mutex<HashMap<ClientKey, Arc<LspClient>>>>,
}

impl LspManager {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            clients: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Gets the client of (language, workspace root), if it was ever started.
    pub fn get(&self, language: &str, workspace: &Path) -> Option<Arc<LspClient>> {
        self.clients.lock().ok().and_then(|m| {
            m.get(&(language.to_string(), workspace.to_path_buf()))
                .cloned()
        })
    }

    /// Any live client of this language.
    ///
    /// For requests that carry no document (`workspace/symbol`): with a server
    /// per subproject there may be several, and any of them answers a
    /// workspace-wide symbol search.
    pub fn live_of(&self, language: &str) -> Option<Arc<LspClient>> {
        let map = self.clients.lock().ok()?;
        map.iter()
            .find(|((lang, _), client)| {
                lang == language && client.alive.load(std::sync::atomic::Ordering::Relaxed)
            })
            .map(|(_, client)| client.clone())
    }

    /// Whether the language has at least one live client.
    pub fn has_any(&self, language: &str) -> bool {
        self.live_of(language).is_some()
    }

    /// Makes sure the server serving `workspace` is running; returns the live
    /// one right away if it already is.
    ///
    /// Concurrent first requests each spawn one process, so the map is
    /// re-checked before insertion: only the live one is kept, the others are
    /// stopped immediately (no zombie processes left behind).
    pub async fn ensure(
        &self,
        language: &str,
        workspace: &Path,
        config: &ServerConfig,
        app: tauri::AppHandle,
    ) -> Result<Arc<LspClient>, String> {
        let key: ClientKey = (language.to_string(), workspace.to_path_buf());
        if let Some(c) = self.get(language, workspace) {
            if c.alive.load(std::sync::atomic::Ordering::Relaxed) {
                return Ok(c);
            }
        }
        let sink = Arc::new(CodeSink {
            app: app.clone(),
            // Diagnostics stay relative to the project: the front end keys
            // them by project-relative path.
            root: self.root.clone(),
            workspace: workspace.to_path_buf(),
            settings: python_environment_settings(language, workspace),
            clients: self.clients.clone(),
        });
        let spec = ServerSpec {
            command: config.command.clone(),
            args: config.args.clone(),
            env: config
                .env
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
            cwd: Some(workspace.to_path_buf()),
            language_id: language.to_string(),
            initialization_options: config.init_options.clone(),
            settings: None,
            pull_diagnostics: false,
        };
        // The client's project_root is the workspace: rootUri and
        // workspaceFolders decide where the server looks for first-party code,
        // and ty searched the opened folder (not the subproject) before.
        let client = LspClient::spawn(&spec, workspace.to_path_buf(), sink).await?;
        client.initialize(&spec).await?;
        let mut map = self.clients.lock().map_err(|_| "lock poisoned")?;
        match map.get(&key) {
            Some(existing) if existing.alive.load(std::sync::atomic::Ordering::Relaxed) => {
                // Somebody else won the race: stop the one we started and use
                // theirs.
                client.stop();
                Ok(existing.clone())
            }
            _ => {
                map.insert(key, client.clone());
                let _ = app.emit(
                    "code-lsp-status",
                    json!({
                        "root": self.root.to_string_lossy(),
                        "language": language,
                        "workspace": workspace.to_string_lossy(),
                        "state": "running",
                    }),
                );
                Ok(client)
            }
        }
    }

    /// Stops every server (when a project is closed or switched).
    pub fn stop_all(&self) {
        if let Ok(mut map) = self.clients.lock() {
            for (_, client) in map.drain() {
                client.stop();
            }
        }
    }
}

/// The workspace configuration handed to ty: the subproject's virtual
/// environment as `pythonExtension.activeEnvironment` (the shape Zed uses, and
/// the same one the markdown-embedded Python chain already sends).
///
/// `VIRTUAL_ENV` in the child environment says the same thing; this makes it
/// explicit in the protocol and keeps working when the server is started from
/// a workspace whose root is not the venv's parent.
pub(super) fn python_environment_settings(language: &str, workspace: &Path) -> Value {
    if language != "python" {
        return Value::Null;
    }
    let Some(venv) = find_python_venv(workspace) else {
        return json!({});
    };
    let Some(python) = venv_interpreter(&venv) else {
        return json!({});
    };
    let sys_prefix = python.parent().and_then(Path::parent).unwrap_or(&venv);
    json!({
        "pythonExtension": {
            "activeEnvironment": {
                "executable": {
                    "uri": crate::lsp::path_to_uri(&python),
                    "sysPrefix": sys_prefix.to_string_lossy(),
                }
            }
        }
    })
}

/// Message handling for a code project: forwards diagnostics, forwards logs,
/// answers the requests the server initiates.
struct CodeSink {
    app: tauri::AppHandle,
    /// The project root (the sandbox): diagnostics are reported relative to it.
    root: PathBuf,
    /// The workspace root this server was started in (Python: the subproject).
    workspace: PathBuf,
    /// The `workspace/configuration` payload this server needs (ty's
    /// activeEnvironment); `Null` for every language that needs none.
    settings: Value,
    /// The live clients, shared with the manager: "stopped" may only be
    /// reported once no other server of the same language is alive (Python
    /// runs one per subproject).
    clients: Arc<Mutex<HashMap<ClientKey, Arc<LspClient>>>>,
}

impl CodeSink {
    /// Absolute path → path relative to the project (posix). Files outside the
    /// project return None (they are not shown).
    fn relative(&self, abs: &str) -> Option<String> {
        let p = Path::new(abs);
        let rel = p.strip_prefix(&self.root).ok()?;
        Some(
            rel.components()
                .filter_map(|c| match c {
                    std::path::Component::Normal(s) => Some(s.to_string_lossy().to_string()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("/"),
        )
    }

    /// Reply to `workspace/configuration`: one entry per requested item (one
    /// entry less would let the server read out of bounds by index). Only the
    /// `ty` section carries anything (the activeEnvironment); everything else
    /// stays null, as before.
    fn configuration_reply(&self, msg: &Value) -> Value {
        let items = msg
            .pointer("/params/items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Value::Array(
            items
                .iter()
                .map(|item| {
                    let section = item.get("section").and_then(Value::as_str).unwrap_or("");
                    if (section.is_empty() || section == "ty") && !self.settings.is_null() {
                        self.settings.clone()
                    } else {
                        Value::Null
                    }
                })
                .collect(),
        )
    }

    /// Reply to `workspace/workspaceFolders`: the workspace this server was
    /// started in (the subproject for Python).
    fn workspace_folders(&self) -> Value {
        json!([{
            "uri": path_to_uri(&self.workspace),
            "name": self.workspace
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default(),
        }])
    }

    /// The state the front end should show for this language after one of its
    /// servers exited: "running" while another instance of the same language is
    /// still alive (Python runs one per subproject), otherwise "stopped".
    ///
    /// Dead entries are dropped on the way: the map must not keep corpses that
    /// `get` would hand out.
    fn state_after_exit(&self, language: &str) -> &'static str {
        let Ok(mut map) = self.clients.lock() else {
            return "stopped";
        };
        map.retain(|_, client| client.alive.load(std::sync::atomic::Ordering::Relaxed));
        if map.keys().any(|(lang, _)| lang == language) {
            "running"
        } else {
            "stopped"
        }
    }
}

impl LspSink for CodeSink {
    fn on_message<'a>(&'a self, client: &'a LspClient, msg: Value) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            let id = msg.get("id").cloned();
            let method = msg
                .get("method")
                .and_then(Value::as_str)
                .map(|s| s.to_string());
            match (id, method) {
                // A server → client request: answer each with what it expects.
                (Some(id), Some(method)) => {
                    let result = match method.as_str() {
                        "workspace/configuration" => self.configuration_reply(&msg),
                        "workspace/workspaceFolders" => self.workspace_folders(),
                        "workspace/applyEdit" => json!({ "applied": false }),
                        _ => Value::Null,
                    };
                    let _ = client
                        .send(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
                        .await;
                }
                // A notification.
                (None, Some(method)) => match method.as_str() {
                    // The server process exited: report the state back, otherwise
                    // the front end keeps believing it is alive. With a server
                    // per subproject the language may still be served by
                    // another instance.
                    "$bnote/serverExit" => {
                        let _ = self.app.emit(
                            "code-lsp-status",
                            json!({
                                "root": self.root.to_string_lossy(),
                                "language": client.language_id,
                                "workspace": self.workspace.to_string_lossy(),
                                "state": self.state_after_exit(&client.language_id),
                            }),
                        );
                    }
                    "textDocument/publishDiagnostics" => {
                        let uri = msg
                            .pointer("/params/uri")
                            .and_then(Value::as_str)
                            .unwrap_or_default();
                        let Some(abs) = decode_uri_path(uri) else {
                            return;
                        };
                        // A file outside the project is reported only while the
                        // editor has it open: the server publishes diagnostics
                        // for the whole dependency tree as well, and those must
                        // not land in the problems panel. An open external file
                        // is keyed by its absolute path (see `code_read_file`).
                        //
                        // The open document is matched by **decoded path**, not
                        // by the raw URI: the client and the server may encode
                        // the same path differently (`%20` vs a literal space,
                        // `@`), and a key mismatch here would silently drop
                        // every diagnostic of the file.
                        let path = match self.relative(&abs) {
                            Some(rel) => rel,
                            None => {
                                let open = client
                                    .docs
                                    .lock()
                                    .map(|docs| {
                                        docs.keys()
                                            .any(|u| decode_uri_path(u).as_deref() == Some(&abs))
                                    })
                                    .unwrap_or(false);
                                if !open {
                                    return;
                                }
                                abs.clone()
                            }
                        };
                        let items = msg
                            .pointer("/params/diagnostics")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                        let diagnostics: Vec<Value> = items
                            .iter()
                            .map(crate::lsp::client::diagnostic_to_json)
                            .collect();
                        let _ = self.app.emit(
                            "code-lsp-diagnostics",
                            json!({
                                "root": self.root.to_string_lossy(),
                                "path": path,
                                "diagnostics": diagnostics,
                            }),
                        );
                    }
                    "window/logMessage" => {
                        let message = msg
                            .pointer("/params/message")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let level = msg
                            .pointer("/params/type")
                            .and_then(Value::as_u64)
                            .unwrap_or(3);
                        let _ = self.app.emit(
                            "code-lsp-log",
                            json!({
                                "root": self.root.to_string_lossy(),
                                "language": client.language_id,
                                "level": level,
                                "message": message,
                            }),
                        );
                    }
                    _ => {}
                },
                _ => {}
            }
        })
    }
}
