//! Debug-only loopback HTTP bridge, so the frontend can run in a plain browser
//! against the **real** vault.
//!
//! Why this exists: the app UI has to be inspectable without touching the
//! desktop window (screenshots of the window steal the screen, and macOS has no
//! WebDriver for WKWebView — `tauri-driver` supports Windows and Linux only).
//! The page Vite serves at :1430 is the very same build the window loads, so a
//! browser tab renders identically; what it lacks is `window.__TAURI_INTERNALS__`
//! and there is no HTTP backend behind it. This module supplies one by
//! forwarding `{cmd, args}` to the same `#[tauri::command]` functions the
//! webview calls — one implementation, no drift.
//!
//! The frontend half is `src/dev/browserMode.ts` (installs the official
//! `@tauri-apps/api/mocks` interceptors and points them here); Vite proxies
//! `/__dev/*` to this port so the page never issues a cross-origin request.
//!
//! Deliberately refused here:
//!
//! - `show_study_preview` / `set_study_preview_bounds` /
//!   `set_study_preview_visible` / `close_study_preview` / `open_study_url` /
//!   `set_study_preview_annotation_mode` / `set_study_preview_read_step` /
//!   `set_study_preview_read_keys` / `set_study_preview_shortcuts` /
//!   `scroll_study_preview` / `set_study_preview_zoom` / `focus_study_preview` /
//!   `merge_study_preview_annotations` —
//!   these create native child webviews and windows inside the real app. A
//!   browser tab triggering them would put a native view in someone else's
//!   window.
//! - the IME commands — they change the machine's input source. A browser tab's
//!   focus says nothing about the app window's focus, so driving the system
//!   keyboard from it is wrong. They answer with benign no-ops.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{channel, Sender};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Listener, Manager};

use crate::agent::tools::StudyContent;
use crate::commands::{
    agent, code, computer_use, config, files, focus, home, invest, materials, preview, remote,
    term, translate, vault,
};
use crate::state::AppState;

/// Fixed port; `vite.config.ts` proxies `/__dev` here.
const PORT: u16 = 1439;

/// SSE subscribers (browser tabs listening for backend events).
static SUBSCRIBERS: Mutex<Vec<Sender<String>>> = Mutex::new(Vec::new());

/// Starts the bridge. Failures are logged, never fatal: the app must come up
/// even if the port is taken (a stale instance, another checkout).
pub fn spawn(app: AppHandle) {
    subscribe_events(&app);
    std::thread::spawn(move || {
        let listener = match TcpListener::bind(("127.0.0.1", PORT)) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("[bnote] devbridge: cannot bind 127.0.0.1:{} — {}", PORT, e);
                return;
            }
        };
        eprintln!(
            "[bnote] devbridge: http://127.0.0.1:{} (browser preview)",
            PORT
        );
        for conn in listener.incoming() {
            let Ok(stream) = conn else { continue };
            let app = app.clone();
            std::thread::spawn(move || handle(app, stream));
        }
    });
}

/// Forwards backend events to every connected browser tab.
fn subscribe_events(app: &AppHandle) {
    for name in [
        "vault-changed",
        "home-changed",
        "skills-changed",
        "agent-event",
        "remote-event",
        "code-lsp-diagnostics",
        "code-lsp-status",
        "code-lsp-log",
        "code-tree-changed",
        "code-tree-scanned",
        "code-git-status",
        "code-git-changed",
        "term-output",
        "term-exit",
        "term-created",
        "creative-preview-updated",
        "schedule-changed",
        "schedule-ran",
        "daily-sync-status",
        "daily-sync-day",
    ] {
        let label = name.to_string();
        app.listen(name, move |event| {
            let frame = format!("event: {}\ndata: {}\n\n", label, event.payload());
            SUBSCRIBERS
                .lock()
                .map(|mut subs| subs.retain(|tx| tx.send(frame.clone()).is_ok()))
                .ok();
        });
    }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

fn handle(app: AppHandle, stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let Ok(peek) = stream.try_clone() else { return };
    let mut reader = BufReader::new(peek);

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("").to_string();

    let mut content_length = 0usize;
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).unwrap_or(0) == 0 {
            break;
        }
        if header == "\r\n" || header == "\n" {
            break;
        }
        if let Some((key, value)) = header.split_once(':') {
            if key.eq_ignore_ascii_case("content-length") {
                content_length = value.trim().parse().unwrap_or(0);
            }
        }
    }

    let mut body = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body).is_err() {
        return;
    }

    let (path, query) = target.split_once('?').unwrap_or((target.as_str(), ""));
    match (method.as_str(), path) {
        ("OPTIONS", _) => respond_empty(&stream, "204 No Content"),
        ("POST", "/__dev/invoke") => invoke(&app, &stream, &body),
        ("GET", "/__dev/asset") => asset(&app, &stream, query),
        ("GET", "/__dev/events") => events(stream),
        _ => respond(&stream, "404 Not Found", "text/plain", path.as_bytes()),
    }
}

fn respond(stream: &TcpStream, status: &str, ctype: &str, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\n\
         Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: content-type\r\n\
         Access-Control-Allow-Methods: GET, POST, OPTIONS\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let mut stream = stream;
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn respond_empty(stream: &TcpStream, status: &str) {
    respond(stream, status, "text/plain", b"");
}

// ---------------------------------------------------------------------------
// /__dev/invoke
// ---------------------------------------------------------------------------

/// `Ok(v)` → JSON body; `Err(e)` → the command's error string as the body.
macro_rules! json_ok {
    ($e:expr) => {
        serde_json::to_value($e?).map_err(|e| format!("SERIALIZE_FAILED: {}", e))?
    };
}

fn invoke(app: &AppHandle, stream: &TcpStream, body: &[u8]) {
    let parsed: Value = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(e) => {
            return respond(
                stream,
                "400 Bad Request",
                "text/plain",
                format!("BAD_REQUEST: {}", e).as_bytes(),
            )
        }
    };
    let cmd = parsed.get("cmd").and_then(Value::as_str).unwrap_or("");
    let args = parsed.get("args").cloned().unwrap_or(Value::Null);

    match tauri::async_runtime::block_on(dispatch(app, cmd, &args)) {
        Ok(value) => respond(
            stream,
            "200 OK",
            "application/json",
            value.to_string().as_bytes(),
        ),
        Err(e) => respond(stream, "400 Bad Request", "text/plain", e.as_bytes()),
    }
}

async fn dispatch(app: &AppHandle, cmd: &str, args: &Value) -> Result<Value, String> {
    let value = match cmd {
        // ---- vault ----
        "set_vault" => json_ok!(vault::set_vault(app.clone(), app.state(), arg_str(args, "path")?)),
        "get_vault" => json_ok!(vault::get_vault(app.state())),
        "read_tree" => json_ok!(vault::read_tree(app.state()).await),
        "read_dir" => json_ok!(vault::read_dir(app.state(), arg_str(args, "relPath")?).await),
        "list_files" => json_ok!(vault::list_files(app.state()).await),

        // ---- files ----
        "read_file" => json_ok!(files::read_file(app.state(), arg_str(args, "path")?).await),
        "read_file_base64" => {
            json_ok!(files::read_file_base64(app.state(), arg_str(args, "path")?).await)
        }
        "write_file" => json_ok!(
            files::write_file(app.state(), arg_str(args, "path")?, arg_str(args, "contents")?).await
        ),
        "append_file" => json_ok!(
            files::append_file(app.state(), arg_str(args, "path")?, arg_str(args, "contents")?).await
        ),
        "write_file_base64" => json_ok!(
            files::write_file_base64(
                app.state(),
                arg_str(args, "path")?,
                arg_str(args, "contentsBase64")?
            )
            .await
        ),
        "create_file" => json_ok!(
            files::create_file(
                app.state(),
                arg_str(args, "parent")?,
                arg_str(args, "name")?
            )
            .await
        ),
        "create_dir" => json_ok!(
            files::create_dir(
                app.state(),
                arg_str(args, "parent")?,
                arg_str(args, "name")?
            )
            .await
        ),
        "ensure_dir" => json_ok!(files::ensure_dir(app.state(), arg_str(args, "relPath")?).await),
        "rename_path" => json_ok!(
            files::rename_path(
                app.state(),
                arg_str(args, "path")?,
                arg_str(args, "newName")?
            )
            .await
        ),
        "trash_path" => json_ok!(files::trash_path(app.state(), arg_str(args, "path")?).await),
        "read_home_config" => json_ok!(files::read_home_config(arg_str(args, "name")?).await),
        "write_home_config" => json_ok!(
            files::write_home_config(arg_str(args, "name")?, arg_str(args, "contents")?).await
        ),

        // ---- config ----
        "load_app_config" => json_ok!(config::load_app_config(app.state()).await),
        "save_app_config" => {
            json_ok!(config::save_app_config(app.state(), arg_value(args, "config")?).await)
        }
        "load_keybindings" => json_ok!(config::load_keybindings(app.state()).await),
        "save_keybindings" => {
            json_ok!(config::save_keybindings(app.state(), arg_value(args, "keybindings")?).await)
        }
        "read_vimrc" => json_ok!(config::read_vimrc(app.state()).await),
        "save_vimrc" => json_ok!(config::save_vimrc(app.state(), arg_str(args, "contents")?).await),

        // ---- focus mode ----
        // Locking and unlocking really move the window (full screen, window
        // level), so there is no browser-side fake: they go through the same
        // #[tauri::command] and behave exactly like the real app. Mind this
        // while debugging — locking takes over the developer's whole screen.
        "focus_status" => json_ok!(focus::focus_status(app.clone())),
        "focus_lock" => json_ok!(focus::focus_lock(app.clone())),
        "focus_unlock" => json_ok!(focus::focus_unlock(app.clone())),
        "focus_set_hard_lock" => json_ok!(focus::focus_set_hard_lock(
            app.clone(),
            arg_bool(args, "enabled")?
        )),
        "focus_set_hard_lock_active" => json_ok!(focus::focus_set_hard_lock_active(
            app.clone(),
            arg_bool(args, "active")?
        )),

        // The browser tab owns its own cursor; there is no native pointer to
        // paint. Answer successfully so the frontend path is unchanged.
        "set_pointer_cursor" => Value::Null,

        // ---- input sources: refuse to touch the machine's keyboard ----
        "list_input_sources" => json!([]),
        "get_current_input_source" => json!(""),
        "set_input_source" => json!({
            "switched": false,
            "tisMs": 0,
            "contextApplied": null,
            "contextMs": 0,
            "contextSource": null
        }),
        "set_ime_key_capture" => Value::Null,

        // ---- agent ----
        "agent_get_config" => json_ok!(agent::agent_get_config(app.state()).await),
        "agent_provider_quota" => {
            json_ok!(agent::agent_provider_quota(arg_str(args, "providerId")?).await)
        }
        "agent_save_config" => json_ok!(agent::agent_save_config(
            app.state(),
            serde_json::from_value(arg_value(args, "config")?)
                .map_err(|e| format!("BAD_ARGS: config: {}", e))?
        )
        .await),
        "agent_set_mode_selection" => {
            let selection: crate::agent::models::ModelSelection =
                serde_json::from_value(arg_value(args, "selection")?)
                    .map_err(|e| format!("BAD_ARGS: selection: {}", e))?;
            json_ok!(agent::agent_set_mode_selection(
                arg_str(args, "mode")?,
                selection
            )
            .await)
        }
        "agent_start_session" => {
            let study: Option<StudyContent> = serde_json::from_value(arg_value(args, "study")?)
                .map_err(|e| format!("BAD_ARGS: study: {}", e))?;
            let fork = match args.get("fork") {
                None | Some(Value::Null) => None,
                Some(v) => Some(
                    serde_json::from_value(v.clone())
                        .map_err(|e| format!("BAD_ARGS: fork: {}", e))?,
                ),
            };
            let history: Option<Vec<crate::agent::types::ChatItem>> = match args.get("history") {
                None | Some(Value::Null) => None,
                Some(v) => Some(
                    serde_json::from_value(v.clone())
                        .map_err(|e| format!("BAD_ARGS: history: {}", e))?,
                ),
            };
            let model: Option<crate::agent::models::SessionModelConfig> =
                match args.get("model") {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(
                        serde_json::from_value(v.clone())
                            .map_err(|e| format!("BAD_ARGS: model: {}", e))?,
                    ),
                };
            let selection: Option<crate::agent::models::ModelSelection> =
                match args.get("selection") {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(
                        serde_json::from_value(v.clone())
                            .map_err(|e| format!("BAD_ARGS: selection: {}", e))?,
                    ),
                };
            let mode: Option<String> = match args.get("mode") {
                None | Some(Value::Null) => None,
                Some(v) => Some(
                    serde_json::from_value(v.clone())
                        .map_err(|e| format!("BAD_ARGS: mode: {}", e))?,
                ),
            };
            let workdir: Option<String> = match args.get("workdir") {
                None | Some(Value::Null) => None,
                Some(v) => Some(
                    serde_json::from_value(v.clone())
                        .map_err(|e| format!("BAD_ARGS: workdir: {}", e))?,
                ),
            };
            let task_list_id: Option<String> = match args.get("taskListId") {
                None | Some(Value::Null) => None,
                Some(v) => Some(
                    serde_json::from_value(v.clone())
                        .map_err(|e| format!("BAD_ARGS: taskListId: {}", e))?,
                ),
            };
            let invest_scope: Option<String> = match args.get("investScope") {
                None | Some(Value::Null) => None,
                Some(v) => Some(
                    serde_json::from_value(v.clone())
                        .map_err(|e| format!("BAD_ARGS: investScope: {}", e))?,
                ),
            };
            json_ok!(agent::agent_start_session(
                app.clone(),
                app.state(),
                study,
                fork,
                history,
                model,
                selection,
                mode,
                workdir,
                invest_scope,
                task_list_id
            )
            .await)
        }
        "study_material_ensure" => {
            let study: StudyContent = serde_json::from_value(arg_value(args, "study")?)
                .map_err(|e| format!("BAD_ARGS: study: {}", e))?;
            json_ok!(materials::study_material_ensure(app.state(), study).await)
        }
        "study_material_delete" => {
            let study: StudyContent = serde_json::from_value(arg_value(args, "study")?)
                .map_err(|e| format!("BAD_ARGS: study: {}", e))?;
            json_ok!(materials::study_material_delete(app.state(), study).await)
        }
        "study_sessions_list" => json_ok!(materials::study_sessions_list(
            app.state(),
            arg_str(args, "relDir")?
        )
        .await),
        "study_session_set_title" => json_ok!(materials::study_session_set_title(
            app.state(),
            arg_str(args, "relDir")?,
            arg_str(args, "id")?,
            arg_str(args, "title")?
        )
        .await),
        "agent_generate_title" => {
            let model: Option<crate::agent::models::SessionModelConfig> = match args.get("model") {
                None | Some(Value::Null) => None,
                Some(v) => Some(
                    serde_json::from_value(v.clone())
                        .map_err(|e| format!("BAD_ARGS: model: {}", e))?,
                ),
            };
            let selection: Option<crate::agent::models::ModelSelection> =
                match args.get("selection") {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(
                        serde_json::from_value(v.clone())
                            .map_err(|e| format!("BAD_ARGS: selection: {}", e))?,
                    ),
                };
            json_ok!(agent::agent_generate_title(
                app.state(),
                arg_str(args, "text")?,
                model,
                selection,
                arg_opt_str(args, "sessionId")
            )
            .await)
        }
        "agent_set_session_model" => {
            let selection: crate::agent::models::ModelSelection =
                serde_json::from_value(arg_value(args, "selection")?)
                    .map_err(|e| format!("BAD_ARGS: selection: {}", e))?;
            json_ok!(agent::agent_set_session_model(
                app.state(),
                arg_str(args, "sessionId")?,
                selection
            )
            .await)
        }
        "agent_list_subagents" => json_ok!(agent::agent_list_subagents()),
        "agent_default_levels" => json_ok!(agent::agent_default_levels(
            arg_str(args, "protocol")?,
            arg_str(args, "model")?,
            optional_str(args, "baseUrl").unwrap_or_default(),
            args.get("maxTokens")
                .and_then(|v| v.as_u64())
                .unwrap_or(8192) as u32
        )),
        "agent_list_project_entries" => {
            json_ok!(agent::agent_list_project_entries(app.state(), arg_str(args, "workdir")?).await)
        }
        "agent_mcp_status" => json_ok!(agent::agent_mcp_status(
            arg_str(args, "mode")?,
            optional_str(args, "workdir")
        )
        .await),
        "agent_trust_mcp_server" => json_ok!(agent::agent_trust_mcp_server(
            arg_str(args, "mode")?,
            arg_str(args, "workdir")?,
            arg_str(args, "name")?
        )
        .await),
        "agent_read_skill" => {
            json_ok!(agent::agent_read_skill(
                optional_str(args, "mode"),
                optional_str(args, "workdir"),
                arg_str(args, "name")?,
                optional_str(args, "args")
            )
            .await)
        },
        "agent_list_skills" => json_ok!(agent::agent_list_skills(
            optional_str(args, "mode"),
            optional_str(args, "workdir")
        )
        .await),
        "bblog_sections" => json_ok!(crate::commands::bblog::bblog_sections(
            arg_str(args, "server")?
        )
        .await),
        "bblog_publish" => json_ok!(crate::commands::bblog::bblog_publish(
            arg_str(args, "server")?,
            arg_str(args, "token")?,
            arg_str(args, "category")?,
            arg_str(args, "topic")?,
            arg_str(args, "filename")?,
            arg_str(args, "content")?
        )
        .await),
        "sync_test" => json_ok!(crate::commands::daily_sync::sync_test(
            arg_str(args, "server")?,
            arg_str(args, "key")?
        )
        .await),
        "sync_connect" => json_ok!(crate::commands::daily_sync::sync_connect(
            app.clone(),
            app.state::<crate::daily_sync::client::SyncManager>(),
            arg_str(args, "server")?,
            arg_str(args, "key")?,
            arg_str(args, "deviceId")?
        )
        .await),
        "sync_disconnect" => json_ok!(crate::commands::daily_sync::sync_disconnect(
            app.state::<crate::daily_sync::client::SyncManager>()
        )
        .await),
        "sync_status" => json_ok!(crate::commands::daily_sync::sync_status(
            app.state::<crate::daily_sync::client::SyncManager>()
        )
        .await),
        "sync_push_days" => {
            let days: Vec<crate::commands::daily_sync::PushDay> = match args.get("days") {
                None | Some(Value::Null) => Vec::new(),
                Some(v) => serde_json::from_value(v.clone())
                    .map_err(|e| format!("BAD_ARGS: days: {}", e))?,
            };
            json_ok!(crate::commands::daily_sync::sync_push_days(
                arg_str(args, "server")?,
                arg_str(args, "key")?,
                days
            )
            .await)
        },
        "sync_pull_days" => {
            let dates: Option<Vec<String>> = match args.get("dates") {
                None | Some(Value::Null) => None,
                Some(v) => serde_json::from_value(v.clone())
                    .map_err(|e| format!("BAD_ARGS: dates: {}", e))?,
            };
            json_ok!(crate::commands::daily_sync::sync_pull_days(
                arg_str(args, "server")?,
                arg_str(args, "key")?,
                dates
            )
            .await)
        },
        "agent_send" => {
            let images: Vec<crate::agent::types::InlineImage> = match args.get("images") {
                None | Some(Value::Null) => Vec::new(),
                Some(v) => serde_json::from_value(v.clone())
                    .map_err(|e| format!("BAD_ARGS: images: {}", e))?,
            };
            json_ok!(
                agent::agent_send(
                    app.state(),
                    arg_str(args, "sessionId")?,
                    arg_str(args, "text")?,
                    Some(images)
                )
                .await
            )
        }
        "agent_edit_user_message" => {
            let images: Vec<crate::agent::types::InlineImage> = match args.get("images") {
                None | Some(Value::Null) => Vec::new(),
                Some(v) => serde_json::from_value(v.clone())
                    .map_err(|e| format!("BAD_ARGS: images: {}", e))?,
            };
            json_ok!(
                agent::agent_edit_user_message(
                    app.state(),
                    arg_str(args, "sessionId")?,
                    arg_str(args, "text")?,
                    arg_opt_str(args, "prompt"),
                    Some(images)
                )
                .await
            )
        }
        "agent_submit_message" => json_ok!(agent::agent_submit_message(
            app.state(),
            arg_str(args, "sessionId")?,
            arg_str(args, "text")?,
            arg_opt_str(args, "prompt"),
            arg_opt_value(args, "images").and_then(|v| serde_json::from_value(v).ok()),
            arg_opt_str(args, "clientId"),
            arg_opt_str(args, "mode"),
        )),
        "agent_queued_inputs" => json_ok!(agent::agent_queued_inputs(
            app.state(),
            arg_str(args, "sessionId")?,
        )),
        "agent_remove_queued_input" => json_ok!(agent::agent_remove_queued_input(
            app.state(),
            arg_str(args, "sessionId")?,
            arg_u64(args, "id")?,
        )),
        "agent_send_queued_now" => json_ok!(agent::agent_send_queued_now(
            app.state(),
            arg_str(args, "sessionId")?,
            arg_u64(args, "id")?,
        )),
        "agent_abort" => json_ok!(agent::agent_abort(app.state(), arg_str(args, "sessionId")?)),
        "agent_stop_subagent" => json_ok!(agent::agent_stop_subagent(
            app.state(),
            arg_str(args, "sessionId")?,
            arg_str(args, "agentId")?
        )),
        "agent_jobs" => json_ok!(agent::agent_jobs(app.state(), arg_str(args, "sessionId")?)),
        "agent_stop_job" => json_ok!(agent::agent_stop_job(
            app.state(),
            arg_str(args, "sessionId")?,
            arg_str(args, "taskId")?
        )),
        "agent_context_breakdown" => json_ok!(agent::agent_context_breakdown(
            app.state(),
            arg_str(args, "sessionId")?
        )),
        "agent_get_history" => {
            json_ok!(agent::agent_get_history(app.state(), arg_str(args, "sessionId")?))
        }
        "agent_live_sessions" => json_ok!(remote::agent_live_sessions(app.state())),
        "agent_attach_session" => json_ok!(remote::agent_attach_session(
            app.state(),
            arg_str(args, "transcriptId")?
        )),
        "remote_status" => json_ok!(remote::remote_status(app.state(), app.state())),
        "remote_set_enabled" => json_ok!(remote::remote_set_enabled(
            app.clone(),
            app.state(),
            app.state(),
            arg_bool(args, "enabled")?
        )
        .await),
        "remote_set_base_url" => json_ok!(remote::remote_set_base_url(
            app.clone(),
            app.state(),
            app.state(),
            arg_str(args, "baseUrl")?
        )
        .await),
        "remote_key_generate" => json_ok!(remote::remote_key_generate(app.state(), app.state())),
        "remote_key_reveal" => json_ok!(remote::remote_key_reveal()),
        "remote_key_rotate" => json_ok!(remote::remote_key_rotate(
            app.clone(),
            app.state(),
            app.state()
        )
        .await),
        "remote_audit_tail" => json_ok!(remote::remote_audit_tail(
            app.state(),
            arg_opt_u64(args, "limit").map(|n| n as usize)
        )),
        "remote_set_allowed_projects" => json_ok!(remote::remote_set_allowed_projects(
            app.state(),
            serde_json::from_value(arg_value(args, "projects")?)
                .map_err(|e| format!("BAD_ARGS: projects: {}", e))?
        )),
        "remote_set_allow_invest" => json_ok!(remote::remote_set_allow_invest(
            app.state(),
            arg_bool(args, "allow")?
        )),
        "agent_set_current_note" => json_ok!(agent::agent_set_current_note(
            app.state(),
            arg_opt_str(args, "path")
        )),
        "agent_compact" => {
            json_ok!(agent::agent_compact(app.state(), arg_str(args, "sessionId")?).await)
        }
        "agent_set_goal" => json_ok!(agent::agent_set_goal(
            app.state(),
            arg_str(args, "sessionId")?,
            arg_str(args, "objective")?,
            args.get("tokenBudget").and_then(Value::as_u64),
            args.get("replace").and_then(Value::as_bool)
        )),
        "agent_edit_goal" => json_ok!(agent::agent_edit_goal(
            app.state(),
            arg_str(args, "sessionId")?,
            arg_opt_str(args, "objective"),
            args.get("tokenBudget").and_then(Value::as_u64)
        )),
        "agent_goal_action" => json_ok!(agent::agent_goal_action(
            app.state(),
            arg_str(args, "sessionId")?,
            arg_str(args, "action")?
        )),
        "agent_schedules" => json_ok!(agent::agent_schedules(app.state())),
        "agent_schedule_create" => json_ok!(agent::agent_schedule_create(
            app.clone(),
            app.state(),
            arg_str(args, "title")?,
            arg_str(args, "prompt")?,
            arg_opt_str(args, "cron"),
            arg_opt_u64(args, "delayMinutes").map(|n| n as u32),
            args.get("atMs").and_then(Value::as_i64),
            arg_opt_u64(args, "maxRuns").map(|n| n as u32),
            arg_opt_str(args, "mode"),
            arg_opt_str(args, "workdir"),
            arg_opt_str(args, "investScope")
        )),
        "agent_schedule_update" => json_ok!(agent::agent_schedule_update(
            app.clone(),
            app.state(),
            arg_str(args, "id")?,
            arg_str(args, "title")?,
            arg_str(args, "prompt")?,
            arg_opt_str(args, "cron"),
            arg_opt_u64(args, "delayMinutes").map(|n| n as u32),
            args.get("atMs").and_then(Value::as_i64),
            arg_opt_u64(args, "maxRuns").map(|n| n as u32),
            arg_opt_str(args, "mode"),
            arg_opt_str(args, "workdir"),
            arg_opt_str(args, "investScope")
        )),
        "agent_schedule_delete" => json_ok!(agent::agent_schedule_delete(
            app.clone(),
            app.state(),
            arg_str(args, "id")?
        )),
        "agent_schedule_action" => json_ok!(agent::agent_schedule_action(
            app.clone(),
            app.state(),
            arg_str(args, "id")?,
            arg_str(args, "action")?
        )),
        "agent_set_permission_mode" => json_ok!(agent::agent_set_permission_mode(
            app.state(),
            arg_str(args, "sessionId")?,
            arg_str(args, "mode")?
        )),
        "agent_permission_reply" => json_ok!(agent::agent_permission_reply(
            app.state(),
            arg_str(args, "sessionId")?,
            arg_str(args, "requestId")?,
            arg_bool(args, "allow")?,
            arg_opt_str(args, "feedback"),
            arg_opt_bool(args, "remember")
        )),
        "agent_question_reply" => json_ok!(agent::agent_question_reply(
            app.state(),
            arg_str(args, "sessionId")?,
            arg_str(args, "requestId")?,
            arg_str(args, "answer")?
        )),
        "agent_preview_put" => {
            json_ok!(preview::agent_preview_put(arg_str(args, "html")?))
        }
        // ---- agent home (`~/.bnote`) ----
        "agent_home_root" => json_ok!(home::agent_home_root().await),
        "agent_home_read_dir" => json_ok!(home::agent_home_read_dir(arg_str(args, "path")?).await),
        "agent_home_create_file" => json_ok!(home::agent_home_create_file(
            arg_str(args, "parent")?,
            arg_str(args, "name")?
        )
        .await),
        "agent_home_ensure_dir" => {
            json_ok!(home::agent_home_ensure_dir(arg_str(args, "path")?).await)
        }
        "agent_home_read_file_base64" => {
            json_ok!(home::agent_home_read_file_base64(arg_str(args, "path")?).await)
        }
        "agent_home_trash_path" => json_ok!(home::agent_home_trash_path(arg_str(args, "path")?).await),
        "agent_home_workspace" => json_ok!(home::agent_home_workspace(arg_str(args, "workdir")?).await),
        "agent_home_sessions_list" => {
            json_ok!(home::agent_home_sessions_list(arg_str(args, "workdir")?).await)
        }
        "agent_home_sessions_archived" => {
            json_ok!(home::agent_home_sessions_archived(arg_str(args, "workdir")?).await)
        }
        "agent_home_session_archive" => json_ok!(home::agent_home_session_archive(
            arg_str(args, "workdir")?,
            arg_str(args, "id")?
        )
        .await),
        "agent_home_session_unarchive" => json_ok!(home::agent_home_session_unarchive(
            arg_str(args, "workdir")?,
            arg_str(args, "id")?
        )
        .await),
        "agent_home_session_delete" => json_ok!(home::agent_home_session_delete(
            arg_str(args, "workdir")?,
            arg_str(args, "id")?
        )
        .await),
        "agent_home_read_file" => {
            json_ok!(home::agent_home_read_file(arg_str(args, "path")?).await)
        }
        "agent_home_write_file" => json_ok!(home::agent_home_write_file(
            arg_str(args, "path")?,
            arg_str(args, "contents")?
        )
        .await),
        "agent_home_append_file" => json_ok!(home::agent_home_append_file(
            arg_str(args, "path")?,
            arg_str(args, "contents")?
        )
        .await),
        "agent_home_set_session_title" => json_ok!(home::agent_home_set_session_title(
            arg_str(args, "workdir")?,
            arg_str(args, "id")?,
            arg_str(args, "title")?
        )
        .await),
        "agent_mode_paths" => json_ok!(home::modes::agent_mode_paths(
            arg_str(args, "mode")?,
            optional_str(args, "workdir")
        )
        .await),
        "agent_read_mode_settings" => json_ok!(home::modes::agent_read_mode_settings(
            arg_str(args, "mode")?
        )
        .await),
        "agent_write_mode_settings" => json_ok!(home::modes::agent_write_mode_settings(
            arg_str(args, "mode")?,
            arg_str(args, "contents")?
        )
        .await),
        "computer_use_status" => json_ok!(computer_use::computer_use_status()),
        "computer_use_set_enabled" => json_ok!(computer_use::computer_use_set_enabled(
            arg_bool(args, "enabled")?
        )),
        "computer_use_set_allow_system_input" => {
            json_ok!(computer_use::computer_use_set_allow_system_input(
                arg_bool(args, "enabled")?
            ))
        }
        "computer_use_set_app_decision" => {
            json_ok!(computer_use::computer_use_set_app_decision(
                arg_str(args, "bundleId")?,
                arg_str(args, "name")?,
                arg_str(args, "decision")?
            ))
        }
        "computer_use_revoke_app" => json_ok!(computer_use::computer_use_revoke_app(
            arg_str(args, "bundleId")?
        )),
        "computer_use_request_permission" => {
            json_ok!(computer_use::computer_use_request_permission(arg_str(
                args, "kind"
            )?))
        }
        "agent_read_settings_scope" => json_ok!(home::modes::agent_read_settings_scope(
            arg_str(args, "mode")?,
            optional_str(args, "workdir"),
            arg_str(args, "scope")?
        )
        .await),
        "agent_write_settings_scope" => json_ok!(home::modes::agent_write_settings_scope(
            arg_str(args, "mode")?,
            optional_str(args, "workdir"),
            arg_str(args, "scope")?,
            arg_str(args, "contents")?
        )
        .await),
        "agent_read_mode_instructions" => json_ok!(home::modes::agent_read_mode_instructions(
            arg_str(args, "mode")?
        )
        .await),
        "agent_write_mode_instructions" => json_ok!(home::modes::agent_write_mode_instructions(
            arg_str(args, "mode")?,
            arg_str(args, "contents")?
        )
        .await),
        "agent_set_mode_root" => json_ok!(home::modes::agent_set_mode_root(
            arg_str(args, "mode")?,
            optional_str(args, "path")
        )
        .await),
        "agent_output_styles" => json_ok!(home::modes::agent_output_styles(
            arg_str(args, "mode")?,
            optional_str(args, "project")
        )
        .await),
        "agent_history" => json_ok!(home::history::agent_history(
            optional_str(args, "project"),
            args.get("limit").and_then(|v| v.as_u64()).map(|v| v as u32)
        )
        .await),

        // ---- translate ----
        "translate_get_config" => json_ok!(translate::translate_get_config(app.state()).await),
        "translate_save_config" => json_ok!(translate::translate_save_config(
            app.state(),
            serde_json::from_value(arg_value(args, "config")?)
                .map_err(|e| format!("BAD_ARGS: config: {}", e))?
        )
        .await),
        "translate_selection" => json_ok!(
            translate::translate_selection(app.state(), arg_str(args, "text")?).await
        ),
        "translate_test" => json_ok!(translate::translate_test(
            serde_json::from_value(arg_value(args, "config")?)
                .map_err(|e| format!("BAD_ARGS: config: {}", e))?
        )
        .await),
        "study_import_pdf" => {
            let title = match args.get("title") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(s.clone()),
                Some(_) => return Err("BAD_ARGS: title".into()),
            };
            json_ok!(materials::study_import_pdf(app.state(), arg_str(args, "pdfPath")?, title).await)
        }

        // ---- code project ----
        "code_open_project" => {
            json_ok!(code::files::code_open_project(app.clone(), arg_str(args, "root")?).await)
        }
        "code_rescan" => {
            json_ok!(code::files::code_rescan(app.clone(), arg_str(args, "root")?).await)
        }
        "code_list_dir" => json_ok!(
            code::files::code_list_dir(
                app.clone(),
                arg_str(args, "root")?,
                arg_str(args, "path")?
            )
            .await
        ),
        "code_read_file" => json_ok!(
            code::files::code_read_file(arg_str(args, "root")?, arg_str(args, "path")?).await
        ),
        "code_write_file" => json_ok!(
            code::files::code_write_file(
                arg_str(args, "root")?,
                arg_str(args, "path")?,
                arg_str(args, "content")?,
            )
            .await
        ),
        "code_search" => json_ok!(
            code::files::code_search(
                app.clone(),
                arg_str(args, "root")?,
                arg_str(args, "query")?,
                arg_opt_u64(args, "limit").map(|v| v as usize),
            )
            .await
        ),
        "code_search_files" => json_ok!(
            code::files::code_search_files(
                app.clone(),
                arg_str(args, "root")?,
                arg_str(args, "query")?,
            )
            .await
        ),
        "code_git_status" => {
            json_ok!(code::repo::code_git_status(arg_str(args, "root")?).await)
        }
        "code_git_diff" => json_ok!(
            code::repo::code_git_diff(
                arg_str(args, "root")?,
                arg_str(args, "path")?,
                arg_opt_bool(args, "staged").unwrap_or(false),
            )
            .await
        ),
        "code_git_stage" => {
            json_ok!(code::repo::code_git_stage(arg_str(args, "root")?, arg_str(args, "path")?).await)
        }
        "code_git_unstage" => {
            json_ok!(code::repo::code_git_unstage(arg_str(args, "root")?, arg_str(args, "path")?).await)
        }
        "code_git_branches" => {
            json_ok!(code::repo::code_git_branches(arg_str(args, "root")?).await)
        }
        "code_git_main_repo" => {
            json_ok!(code::repo::code_git_main_repo(arg_str(args, "root")?).await)
        }
        "code_worktree_list" => {
            json_ok!(code::repo::code_worktree_list(arg_str(args, "root")?).await)
        }
        "code_worktree_create" => json_ok!(
            code::repo::code_worktree_create(
                arg_str(args, "root")?,
                arg_str(args, "name")?,
                arg_opt_bool(args, "newBranch").unwrap_or(true),
                arg_str(args, "branch")?,
                arg_opt_str(args, "base"),
            )
            .await
        ),
        "code_worktree_remove" => json_ok!(
            code::repo::code_worktree_remove(
                arg_str(args, "root")?,
                arg_str(args, "path")?,
                arg_opt_bool(args, "force").unwrap_or(false),
            )
            .await
        ),
        "code_lsp_resolve" => json_ok!(
            code::lsp::code_lsp_resolve(
                arg_str(args, "root")?,
                arg_str(args, "language")?,
                arg_opt_str(args, "path"),
                arg_opt_server_config(args, "overrides")?,
            )
            .await
        ),
        "code_lsp_start" => json_ok!(
            code::lsp::code_lsp_start(
                app.clone(),
                app.state(),
                arg_str(args, "root")?,
                arg_str(args, "language")?,
                arg_str(args, "path")?,
                arg_opt_server_config(args, "overrides")?,
            )
            .await
        ),
        "code_lsp_stop" => json_ok!(code::lsp::code_lsp_stop(app.state(), arg_str(args, "root")?).await),
        "code_lsp_status" => {
            json_ok!(code::lsp::code_lsp_status(app.state(), arg_str(args, "root")?).await)
        }
        "code_lsp_sync" => json_ok!(
            code::lsp::code_lsp_sync(
                app.clone(),
                app.state(),
                arg_str(args, "root")?,
                arg_str(args, "path")?,
                arg_str(args, "content")?,
            )
            .await
        ),
        "code_lsp_close" => {
            json_ok!(code::lsp::code_lsp_close(app.state(), arg_str(args, "root")?, arg_str(args, "path")?).await)
        }
        "code_lsp_request" => json_ok!(
            code::lsp::code_lsp_request(
                app.state(),
                arg_str(args, "root")?,
                arg_str(args, "language")?,
                arg_str(args, "method")?,
                arg_opt_str(args, "path"),
                arg_value(args, "params").unwrap_or_else(|_| serde_json::Value::Null),
            )
            .await
        ),

        // ---- integrated terminal (the PTY lives in this same process) ----
        "term_open" => json_ok!(term::term_open(
            app.clone(),
            app.state(),
            arg_str(args, "root")?,
            arg_u16(args, "cols")?,
            arg_u16(args, "rows")?,
        )),
        "term_write" => json_ok!(term::term_write(
            app.state(),
            arg_u64(args, "termId")?,
            arg_str(args, "data")?,
        )),
        "term_resize" => json_ok!(term::term_resize(
            app.state(),
            arg_u64(args, "termId")?,
            arg_u16(args, "cols")?,
            arg_u16(args, "rows")?,
        )),
        "term_close" => json_ok!(term::term_close(app.state(), arg_u64(args, "termId")?)),
        "term_close_all" => json_ok!(term::term_close_all(app.state())),

        // ---- invest mode ----
        "invest_list_instruments" => json_ok!(invest::market::invest_list_instruments(
            app.state(),
            optional_str(args, "query"),
            arg_opt_bool(args, "watchOnly"),
            arg_opt_u64(args, "limit").map(|v| v as usize),
        ).await),
        "invest_set_watch" => json_ok!(invest::market::invest_set_watch(
            app.state(),
            arg_str(args, "market")?,
            arg_str(args, "code")?,
            arg_bool(args, "watch")?,
        ).await),
        "invest_kline_query" => json_ok!(invest::market::invest_kline_query(
            app.state(),
            arg_str(args, "market")?,
            arg_str(args, "code")?,
            optional_str(args, "from"),
            optional_str(args, "to"),
            arg_opt_u64(args, "limit").map(|v| v as usize),
            optional_str(args, "period"),
        ).await),
        "invest_kline_import" => json_ok!(invest::market::invest_kline_import(
            app.state(),
            arg_str(args, "market")?,
            arg_str(args, "code")?,
            serde_json::from_value(arg_value(args, "bars")?)
                .map_err(|e| format!("BAD_ARGS: bars: {}", e))?,
        ).await),
        "invest_snapshot" => json_ok!(invest::market::invest_snapshot(
            app.state(),
            arg_str(args, "market")?,
            arg_str(args, "code")?,
        ).await),
        "invest_quote_overview" => json_ok!(invest::market::invest_quote_overview(
            app.state(),
            optional_str(args, "market"),
        ).await),
        "invest_event_add" => json_ok!(invest::events::invest_event_add(
            app.state(),
            arg_str(args, "scope")?,
            arg_str(args, "date")?,
            arg_str(args, "kind")?,
            arg_str(args, "title")?,
            optional_str(args, "body"),
            optional_str(args, "sentiment"),
        ).await),
        "invest_snapshot_refresh" => json_ok!(invest::market::invest_snapshot_refresh(
            app.state(),
            arg_str(args, "market")?,
            arg_str(args, "code")?,
        ).await),
        "invest_longbridge_sync" => json_ok!(invest::longbridge::invest_longbridge_sync(
            app.state(),
            arg_str(args, "market")?,
            arg_str(args, "code")?,
        ).await),
        "invest_longbridge_kline_sync" => json_ok!(invest::longbridge::invest_longbridge_kline_sync(
            app.state(),
            arg_str(args, "market")?,
            arg_str(args, "code")?,
        ).await),
        "invest_longbridge_account" => json_ok!(invest::longbridge::invest_longbridge_account(
            app.state(),
            args.get("refresh").and_then(|v| v.as_bool()),
        ).await),
        "invest_longbridge_watchlist" => json_ok!(invest::longbridge::invest_longbridge_watchlist(
            app.state(),
            args.get("refresh").and_then(|v| v.as_bool()),
        ).await),
        "invest_fund_flow" => json_ok!(invest::market::invest_fund_flow(
            app.state(),
            arg_str(args, "market")?,
            arg_str(args, "code")?,
            arg_opt_u64(args, "limit").map(|v| v as usize),
        ).await),
        "invest_financials" => json_ok!(invest::market::invest_financials(
            app.state(),
            arg_str(args, "market")?,
            arg_str(args, "code")?,
            arg_opt_u64(args, "limit").map(|v| v as usize),
        ).await),
        "invest_import_data" => json_ok!(invest::market::invest_import_data(
            app.state(),
            optional_str(args, "market"),
            opt_json(args, "instruments")?,
            opt_json(args, "sectors")?,
            opt_json(args, "bars")?,
            optional_str(args, "code"),
            optional_str(args, "barKind"),
            opt_json(args, "financials")?,
            opt_json(args, "fundFlow")?,
            opt_json(args, "snapshot")?,
        ).await),
        "invest_list_sectors" => json_ok!(invest::market::invest_list_sectors(app.state()).await),
        "invest_sector_bars" => json_ok!(invest::market::invest_sector_bars(
            app.state(),
            arg_str(args, "code")?,
            optional_str(args, "from"),
            optional_str(args, "to"),
            arg_opt_u64(args, "limit").map(|v| v as usize),
            optional_str(args, "period"),
        ).await),
        "invest_sector_members" => json_ok!(invest::market::invest_sector_members(
            app.state(),
            arg_str(args, "code")?,
        ).await),
        "invest_ensure_scope_docs" => json_ok!(invest::docs::invest_ensure_scope_docs(
            app.state(),
            arg_str(args, "scope")?,
            arg_str(args, "title")?,
        ).await),
        "invest_list_docs" => json_ok!(invest::docs::invest_list_docs(
            app.state(),
            arg_str(args, "scope")?,
        ).await),
        "invest_read_doc" => json_ok!(invest::docs::invest_read_doc(
            arg_str(args, "relPath")?,
        ).await),
        "invest_write_doc" => json_ok!(invest::docs::invest_write_doc(
            app.state(),
            arg_str(args, "relPath")?,
            arg_str(args, "content")?,
            arg_str(args, "scope")?,
            optional_str(args, "kind"),
        ).await),
        "invest_search_knowledge" => json_ok!(invest::docs::invest_search_knowledge(
            app.state(),
            arg_str(args, "query")?,
            arg_opt_u64(args, "limit").map(|v| v as usize),
        ).await),
        "invest_graph_view" => json_ok!(invest::docs::invest_graph_view(
            app.state(),
            arg_str(args, "name")?,
            arg_str(args, "kind")?,
        ).await),
        "invest_events" => json_ok!(invest::events::invest_events(
            app.state(),
            arg_str(args, "scope")?,
            arg_opt_u64(args, "limit").map(|v| v as usize),
        ).await),
        "invest_recent_events" => json_ok!(invest::events::invest_recent_events(
            app.state(),
            arg_opt_u64(args, "limit").map(|v| v as usize),
        ).await),
        "invest_ingest_run" => json_ok!(invest::events::invest_ingest_run(app.state()).await),
        "invest_read_sources" => json_ok!(invest::events::invest_read_sources().await),
        "invest_save_sources" => json_ok!(invest::events::invest_save_sources(
            arg_str(args, "yaml")?,
        ).await),
        "invest_read_quotes" => json_ok!(invest::events::invest_read_quotes().await),
        "invest_save_quotes" => json_ok!(invest::events::invest_save_quotes(
            arg_str(args, "yaml")?,
        ).await),
        "invest_read_skill" => json_ok!(invest::events::invest_read_skill(
            app.state(),
            arg_str(args, "scope")?,
        ).await),
        "invest_write_skill" => json_ok!(invest::events::invest_write_skill(
            app.state(),
            arg_str(args, "scope")?,
            arg_str(args, "skill")?,
            arg_str(args, "memory")?,
            arg_bool(args, "snapshot")?,
        ).await),
        "invest_skill_learned_edit" => json_ok!(invest::events::invest_skill_learned_edit(
            arg_str(args, "scope")?,
            arg_str(args, "anchor")?,
            arg_str(args, "content")?,
            arg_bool(args, "replace")?,
        ).await),
        "invest_forecast_replay" => json_ok!(invest::forecast::invest_forecast_replay(
            app.state(),
            arg_str(args, "scope")?,
            arg_str(args, "market")?,
            arg_str(args, "code")?,
            optional_str(args, "asOf"),
            arg_opt_u64(args, "horizon").map(|v| v as usize),
        ).await),
        "invest_forecast_settle" => json_ok!(invest::forecast::invest_forecast_settle(
            app.state(),
            arg_str(args, "scope")?,
            arg_str(args, "market")?,
            arg_str(args, "code")?,
            arg_opt_u64(args, "horizon").map(|v| v as usize),
        ).await),
        "invest_forecasts" => json_ok!(invest::forecast::invest_forecasts(
            app.state(),
            arg_str(args, "scope")?,
            arg_opt_u64(args, "limit").map(|v| v as usize),
        ).await),
        "invest_forecast_accuracy" => json_ok!(invest::forecast::invest_forecast_accuracy(
            app.state(),
            arg_str(args, "scope")?,
        ).await),
        "invest_backtest_run" => json_ok!(invest::forecast::invest_backtest_run(
            app.state(),
            arg_str(args, "scope")?,
            arg_str(args, "market")?,
            arg_str(args, "code")?,
            arg_str(args, "strategy")?,
            arg_opt_u64(args, "fast").map(|v| v as usize),
            arg_opt_u64(args, "slow").map(|v| v as usize),
            optional_str(args, "start"),
            optional_str(args, "end"),
            arg_opt_value(args, "initialCash").and_then(|v| v.as_f64()),
        ).await),
        "invest_backtest_list" => json_ok!(invest::forecast::invest_backtest_list(
            app.state(),
            arg_str(args, "scope")?,
            arg_opt_u64(args, "limit").map(|v| v as usize),
        ).await),
        "invest_backtest_delete" => json_ok!(invest::forecast::invest_backtest_delete(
            app.state(),
            arg_u64(args, "id")? as i64,
        ).await),

        // ---- native views: no browser equivalent ----
        "show_study_preview" | "set_study_preview_bounds" | "set_study_preview_visible"
        | "close_study_preview" | "open_study_url" | "set_study_preview_annotation_mode"
        | "set_study_preview_translate" | "set_study_preview_read_step"
        | "set_study_preview_read_keys" | "set_study_preview_shortcuts"
        | "scroll_study_preview" | "set_study_preview_zoom"
        | "focus_study_preview"
        | "merge_study_preview_annotations"
        | "show_creative_preview" | "set_creative_preview_bounds"
        | "set_creative_preview_visible" | "close_creative_preview"
        | "code_preview_show" | "code_preview_set_bounds"
        | "code_preview_set_visible" | "code_preview_close"
        | "code_preview_close_all" | "code_preview_focus"
        | "code_preview_action" => {
            return Err(format!(
                "BROWSER_MODE: `{}` creates a native webview/window in the app — not available from a browser tab",
                cmd
            ))
        }

        other => return Err(format!("UNKNOWN_COMMAND: {}", other)),
    };
    Ok(value)
}

fn arg_str(args: &Value, key: &str) -> Result<String, String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| format!("BAD_ARGS: `{}` is not a string", key))
}

/// An optional string argument (absent or null = None).
fn optional_str(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(Value::as_str).map(str::to_string)
}

fn arg_opt_u64(args: &Value, key: &str) -> Option<u64> {
    args.get(key).and_then(Value::as_u64)
}

/// A required unsigned integer argument (session ids).
fn arg_u64(args: &Value, key: &str) -> Result<u64, String> {
    args.get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("BAD_ARGS: `{}` is not an integer", key))
}

/// A terminal grid dimension: JSON numbers arrive as u64, the PTY wants u16.
fn arg_u16(args: &Value, key: &str) -> Result<u16, String> {
    u16::try_from(arg_u64(args, key)?).map_err(|_| format!("BAD_ARGS: `{}` is out of range", key))
}

fn arg_opt_bool(args: &Value, key: &str) -> Option<bool> {
    args.get(key).and_then(Value::as_bool)
}

/// Language-server override config (the layer the frontend sends from settings).
fn arg_opt_server_config(
    args: &Value,
    key: &str,
) -> Result<Option<crate::code::lsp::ServerConfig>, String> {
    match arg_opt_value(args, key) {
        None => Ok(None),
        Some(v) => serde_json::from_value(v)
            .map(Some)
            .map_err(|e| format!("BAD_OVERRIDES: {}", e)),
    }
}

/// Optional value (both a missing key and null count as "absent").
fn arg_opt_value(args: &Value, key: &str) -> Option<Value> {
    match args.get(key) {
        Some(Value::Null) | None => None,
        Some(v) => Some(v.clone()),
    }
}

/// An optional structured argument (absent or null = None).
fn opt_json<T: serde::de::DeserializeOwned>(args: &Value, key: &str) -> Result<Option<T>, String> {
    match arg_opt_value(args, key) {
        None => Ok(None),
        Some(v) => serde_json::from_value(v)
            .map(Some)
            .map_err(|e| format!("BAD_ARGS: `{}`: {}", key, e)),
    }
}

fn arg_opt_str(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(Value::as_str).map(str::to_string)
}

fn arg_value(args: &Value, key: &str) -> Result<Value, String> {
    args.get(key)
        .cloned()
        .ok_or_else(|| format!("BAD_ARGS: `{}` is missing", key))
}

fn arg_bool(args: &Value, key: &str) -> Result<bool, String> {
    args.get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| format!("BAD_ARGS: `{}` is not a boolean", key))
}

// ---------------------------------------------------------------------------
// /__dev/asset — the browser's stand-in for `asset://localhost/…`
// ---------------------------------------------------------------------------

/// Serves a file from the open vault, the agent home, the app data dir, or a
/// code project opened in this dev session (nothing else — this port is
/// unauthenticated loopback).
///
/// Code projects usually live outside the vault; their roots are exactly the
/// keys of `code_trees`, i.e. the directories the user opened through the dev
/// bridge, so the same sandbox boundary applies as for `code_read_file`.
fn asset(app: &AppHandle, stream: &TcpStream, query: &str) {
    let Some(raw) = query_param(query, "p") else {
        return respond(stream, "400 Bad Request", "text/plain", b"MISSING p");
    };
    let path = std::path::PathBuf::from(raw);

    let state = app.state::<AppState>();
    let in_code_project = state
        .code_trees
        .lock()
        .map(|trees| {
            trees.keys().any(|root| {
                crate::commands::ensure_within(std::path::Path::new(root), &path).is_ok()
            })
        })
        .unwrap_or(false);
    let allowed = state
        .vault()
        .map(|v| crate::commands::ensure_within(&v, &path).is_ok())
        == Some(true)
        || crate::commands::ensure_within(&state.data_dir(), &path).is_ok()
        // The agent home holds the PDFs and boards the browser-mode UI opens.
        || crate::commands::ensure_within(&crate::agent::home::home_dir(), &path).is_ok()
        || in_code_project;
    if !allowed {
        return respond(stream, "403 Forbidden", "text/plain", b"OUTSIDE_VAULT");
    }

    match std::fs::read(&path) {
        Ok(bytes) => respond(stream, "200 OK", mime_of(&path), &bytes),
        Err(e) => respond(
            stream,
            "404 Not Found",
            "text/plain",
            format!("READ_FAILED: {}", e).as_bytes(),
        ),
    }
}

fn mime_of(path: &std::path::Path) -> &'static str {
    match path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "tif" | "tiff" => "image/tiff",
        "heic" => "image/heic",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

/// `a=1&p=%2Ftmp%2Fx` → the value of `p`, percent-decoded.
fn query_param(query: &str, key: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=')?;
        (k == key).then(|| percent_decode(v))
    })
}

/// Decodes `%XX` — `encodeURIComponent` output, so `+` stays a literal plus.
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(byte) = u8::from_str_radix(hex, 16) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// ---------------------------------------------------------------------------
// /__dev/events — SSE, the browser's stand-in for `listen()`
// ---------------------------------------------------------------------------

fn events(mut stream: TcpStream) {
    let (tx, rx) = channel::<String>();
    if SUBSCRIBERS.lock().map(|mut s| s.push(tx)).is_err() {
        return;
    }
    // Chunked, not `Connection: keep-alive` with no length: Vite's dev proxy
    // buffers a body it cannot size and never forwards a byte (measured: 0
    // bytes through :1430, headers delivered when hitting :1439 directly).
    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n\
                Access-Control-Allow-Origin: *\r\nTransfer-Encoding: chunked\r\n\r\n";
    if stream.write_all(head.as_bytes()).is_err() {
        return;
    }
    let _ = stream.flush();
    for frame in rx {
        let chunk = format!("{:x}\r\n{}\r\n", frame.len(), frame);
        if stream.write_all(chunk.as_bytes()).is_err() {
            break;
        }
        let _ = stream.flush();
    }
}
