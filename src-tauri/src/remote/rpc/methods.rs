use super::files::{checkpoint_for, diff_file, diff_files};
use super::*;

#[allow(clippy::too_many_lines)]
pub async fn dispatch(
    handle: ClientHandle,
    device: &str,
    method: &str,
    params: Value,
) -> Result<Value, RpcError> {
    let state = handle.app.state::<AppState>();
    let data_dir = state.data_dir();
    match method {
        "projects.list" => {
            let projects = settings::load_settings(&data_dir)
                .allowed_projects
                .iter()
                .map(|path| {
                    let path = std::path::PathBuf::from(path);
                    json!({
                        "id": settings::project_id_for(&path),
                        "name": path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
                    })
                })
                .collect::<Vec<_>>();
            Ok(json!({"projects": projects}))
        }
        "sessions.list" => {
            let project_id = params
                .get("projectId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::new("BAD_PARAMS", "projectId"))?;
            if settings::allowed_project(&data_dir, project_id).is_none() {
                return Err(RpcError::new(
                    "BAD_PARAMS",
                    "project is not on the allowlist",
                ));
            }
            let registry = state
                .sessions
                .lock()
                .map_err(|_| RpcError::new("INTERNAL", "registry poisoned"))?;
            let sessions = registry
                .values()
                .filter(|s| project_id_for(s).as_deref() == Some(project_id))
                .map(summary)
                .collect::<Vec<_>>();
            Ok(json!({"sessions": sessions}))
        }
        "sessions.start" => {
            let project_id = params
                .get("projectId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::new("BAD_PARAMS", "projectId"))?;
            let (session, transcript_id) = start_session(&handle, project_id).await?;
            if let Some(mode) = params.get("permissionMode").and_then(Value::as_str) {
                if let Some(mode) = crate::agent::permissions::Mode::parse(mode) {
                    session.set_permission_mode(mode);
                }
            }
            subscribe(&handle, device, &session);
            audit::append(&data_dir, device, "pair", "started a coding session");
            handle.send_app(
                None,
                json!({
                    "t": "evt",
                    "name": "session.created",
                    "data": {
                        "transcriptId": transcript_id,
                        "liveId": session.id,
                        "projectId": project_id,
                        "title": title_of(&session),
                        "origin": "remote",
                    }
                }),
            );
            Ok(json!({
                "liveId": session.id,
                "transcriptId": transcript_id,
                "state": state_json(&session),
            }))
        }
        "sessions.attach" => {
            let project_id = params
                .get("projectId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::new("BAD_PARAMS", "projectId"))?;
            let transcript_id = params
                .get("transcriptId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::new("BAD_PARAMS", "transcriptId"))?;
            if let Some(session) = live_by_transcript(&state, transcript_id) {
                subscribe(&handle, device, &session);
                return Ok(json!({
                    "liveId": session.id,
                    "transcriptId": transcript_id,
                    "title": title_of(&session),
                    "state": state_json(&session),
                    "history": session.history(),
                    "historyTruncated": false,
                }));
            }
            // Not live: restore from disk exactly as the desktop's restore
            // does, with the record's own id as the task list.
            let workdir = settings::allowed_project(&data_dir, project_id)
                .ok_or_else(|| RpcError::new("BAD_PARAMS", "project is not on the allowlist"))?;
            let path = crate::agent::home::session_transcript(&workdir, transcript_id);
            let loaded = transcript::load(&path).map_err(|e| RpcError::new("NOT_FOUND", e))?;
            let (session, _) = launch(
                &handle,
                LaunchRequest {
                    mode: "coding",
                    workdir: Some(workdir.to_string_lossy().to_string()),
                    invest_scope: None,
                    transcript_id: Some(transcript_id.to_string()),
                    history: Some(loaded.items),
                    model: loaded.model,
                    selection: loaded.selection,
                },
            )
            .await?;
            subscribe(&handle, device, &session);
            Ok(json!({
                "liveId": session.id,
                "transcriptId": transcript_id,
                "title": loaded.title,
                "state": state_json(&session),
                "history": session.history(),
                "historyTruncated": false,
            }))
        }
        "sessions.history" => {
            let live_id = str_param(&params, "liveId")?;
            let session = live(&state, live_id)?;
            Ok(json!({"items": session.history(), "truncated": false}))
        }
        "sessions.send" => {
            let live_id = str_param(&params, "liveId")?;
            let text = str_param(&params, "text")?;
            let client_id = params
                .get("clientId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            // The desktop ignores `user_message` events carrying an empty
            // clientId (they are its own echo). A remote send must therefore
            // never be empty, even when the phone omits the field.
            let client_id = if client_id.is_empty() {
                crate::remote::crypto::hex_encode(&crate::remote::crypto::random::<8>())
            } else {
                client_id
            };
            let session = live(&state, live_id)?;
            if text.trim().is_empty() {
                return Err(RpcError::new("BAD_PARAMS", "empty message"));
            }
            let Some(guard) = session.claim_turn() else {
                // Busy: admit as a queued input (no abort of any agent).
                session
                    .submit_input(
                        &text,
                        &text,
                        Vec::new(),
                        &client_id,
                        crate::agent::session::InputMode::Queue,
                    )
                    .map_err(|e| RpcError::new("INTERNAL", e))?;
                audit::append(&data_dir, device, "send", text);
                return Ok(json!({"accepted": true, "queued": true}));
            };
            if let Some(workdir) = session.ctx.workdir.clone() {
                let items = session.history().len();
                let live_id = session.id.clone();
                let dir = data_dir.clone();
                // git + file copies: never on the async worker.
                let created =
                    blocking(move || checkpoint::create(&workdir, &dir, &live_id, items)).await?;
                if let Ok(cp) = created {
                    handle.app.state::<RemoteManager>().remember_checkpoint(cp);
                }
            }
            // Flip the writer only after the busy claim: a rejected send must not
            // stop the desktop from recording a turn it is already running.
            session.take_remote_origin();
            audit::append(&data_dir, device, "send", text);
            let turn = session.clone();
            let client_id = client_id.clone();
            let text = text.to_string();
            tauri::async_runtime::spawn(async move {
                use futures::FutureExt;
                let fut = std::panic::AssertUnwindSafe(turn.send_claimed(
                    &text,
                    &text,
                    Vec::new(),
                    &client_id,
                    guard,
                ));
                if fut.catch_unwind().await.is_err() {
                    turn.emit(AgentEvent::Error {
                        message: "会话内部错误,本轮已中止(可重试)".into(),
                        items: turn.history().len(),
                    });
                }
            });
            Ok(json!({"accepted": true}))
        }
        "sessions.abort" => {
            let live_id = str_param(&params, "liveId")?;
            let session = live(&state, live_id)?;
            session.stop_turn();
            audit::append(&data_dir, device, "abort", "aborted the turn");
            Ok(json!({}))
        }
        "sessions.setPermissionMode" => {
            let live_id = str_param(&params, "liveId")?;
            let mode = str_param(&params, "mode")?;
            let mode = crate::agent::permissions::Mode::parse(mode)
                .ok_or_else(|| RpcError::new("BAD_PARAMS", "unknown mode"))?;
            let session = live(&state, live_id)?;
            session.set_permission_mode(mode);
            Ok(json!({"mode": mode.id()}))
        }
        "sessions.models" => {
            let live_id = str_param(&params, "liveId")?;
            let session = live(&state, live_id)?;
            let selection = session.selection.lock().map(|g| g.clone()).ok();
            let cfg = blocking(crate::agent::AgentConfig::load).await?;
            let mut models = model_catalog(&cfg);
            if models.is_empty() {
                // A hand-edited or pre-catalog session may outlive an empty
                // catalog; the session's own provider still describes one model.
                let provider = session.provider();
                let mut levels: Vec<String> = Vec::new();
                if !provider.thinking_level.is_empty() {
                    levels.push(provider.thinking_level.clone());
                }
                models.push(json!({
                    "providerId": provider.provider_id,
                    "providerName": provider.provider_id,
                    "modelId": provider.model_id,
                    "modelName": provider.model,
                    "thinkingLevels": levels,
                    "contextWindow": session.context_window(),
                }));
            }
            Ok(json!({"models": models, "selection": selection}))
        }
        "sessions.setModel" => {
            let live_id = str_param(&params, "liveId")?.to_string();
            let selection: ModelSelection = serde_json::from_value(
                params
                    .get("selection")
                    .cloned()
                    .ok_or_else(|| RpcError::new("BAD_PARAMS", "selection"))?,
            )
            .map_err(|_| RpcError::new("BAD_PARAMS", "selection"))?;
            let value = crate::commands::agent::agent_set_session_model(
                handle.app.state::<AppState>(),
                live_id,
                selection,
            )
            .await
            .map_err(from_cmd)?;
            Ok(json!({"selection": value.get("selection").cloned().unwrap_or(Value::Null)}))
        }
        "permission.reply" => {
            let live_id = str_param(&params, "liveId")?;
            let request_id = str_param(&params, "requestId")?;
            let allow = params
                .get("allow")
                .and_then(Value::as_bool)
                .ok_or_else(|| RpcError::new("BAD_PARAMS", "allow"))?;
            let feedback = params
                .get("feedback")
                .and_then(Value::as_str)
                .map(str::to_string);
            let session = live(&state, live_id)?;
            let remember = params
                .get("remember")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            session
                .resolve_permission(
                    request_id,
                    crate::agent::session::PermissionAnswer {
                        allow,
                        feedback,
                        remember,
                    },
                )
                .map_err(from_cmd)?;
            audit::append(
                &data_dir,
                device,
                "permission",
                if allow {
                    "allowed a tool"
                } else {
                    "denied a tool"
                },
            );
            Ok(json!({}))
        }
        "question.reply" => {
            let live_id = str_param(&params, "liveId")?;
            let request_id = str_param(&params, "requestId")?;
            let answer = str_param(&params, "answer")?;
            let session = live(&state, live_id)?;
            session
                .resolve_question(request_id, answer.to_string())
                .map_err(from_cmd)?;
            Ok(json!({}))
        }
        "resume" => {
            let transcript_id = str_param(&params, "transcriptId")?;
            let after = params
                .get("afterEventSeq")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let session = live_by_transcript(&state, transcript_id)
                .ok_or_else(|| RpcError::new("SESSION_NOT_FOUND", "not live"))?;
            let (events, gap) = session.events.replay_after(after);
            if gap {
                Ok(json!({
                    "replayed": [],
                    "snapshot": {
                        "liveId": session.id,
                        "transcriptId": session.transcript_id(),
                        "state": state_json(&session),
                        "history": session.history(),
                        "historyTruncated": false,
                    }
                }))
            } else {
                Ok(json!({
                    "replayed": events.iter().map(event_json).collect::<Vec<_>>(),
                    "snapshot": Value::Null,
                }))
            }
        }
        "checkpoint.create" => {
            let live_id = str_param(&params, "liveId")?;
            let session = live(&state, live_id)?;
            let workdir = session
                .ctx
                .workdir
                .clone()
                .ok_or_else(|| RpcError::new("BAD_PARAMS", "session has no workdir"))?;
            let live_id = session.id.clone();
            let dir = data_dir.clone();
            let items = session.history().len();
            let cp = blocking(move || checkpoint::create(&workdir, &dir, &live_id, items))
                .await?
                .map_err(|e| RpcError::new("INTERNAL", e))?;
            handle
                .app
                .state::<RemoteManager>()
                .remember_checkpoint(cp.clone());
            serde_json::to_value(cp).map_err(|e| RpcError::new("INTERNAL", e.to_string()))
        }
        "checkpoint.rollback" => {
            let live_id = str_param(&params, "liveId")?;
            let checkpoint_id = str_param(&params, "checkpointId")?;
            let session = live(&state, live_id)?;
            if session.run.is_running() {
                return Err(RpcError::new("SESSION_BUSY", "stop the turn first"));
            }
            let cp = checkpoint::load(&data_dir, checkpoint_id)
                .map_err(|e| RpcError::new("NOT_FOUND", e))?;
            if cp.live_id != session.id {
                return Err(RpcError::new(
                    "BAD_PARAMS",
                    "checkpoint belongs to another session",
                ));
            }
            let workdir = session
                .ctx
                .workdir
                .clone()
                .ok_or_else(|| RpcError::new("BAD_PARAMS", "session has no workdir"))?;
            let dir = data_dir.clone();
            let restore = cp.clone();
            blocking(move || checkpoint::rollback(&workdir, &dir, &restore))
                .await?
                .map_err(|e| RpcError::new("INTERNAL", e))?;
            // A rollback is a history rewrite: it bumps the generation a
            // speculative compaction candidate is validated against, so a
            // summary prepared over the pre-rollback history cannot install.
            session.truncate_history_to(cp.items_len);
            session.push_history(crate::agent::types::ChatItem::user_text(
                "<system-reminder>本轮改动已回滚到检查点，相关文件回到回合开始前的状态。</system-reminder>",
            ));
            recorder::record_reset(&session, checkpoint_id);
            audit::append(&data_dir, device, "rollback", checkpoint_id);
            Ok(json!({"restored": true}))
        }
        "diff.files" => {
            let live_id = str_param(&params, "liveId")?;
            let session = live(&state, live_id)?;
            let workdir = session
                .ctx
                .workdir
                .clone()
                .ok_or_else(|| RpcError::new("BAD_PARAMS", "session has no workdir"))?;
            let cp = checkpoint_for(&handle, &params, &session)?;
            let checkpoint_id = cp.checkpoint_id.clone();
            let dir = data_dir.clone();
            let (files, _) = blocking(move || diff_files(&workdir, &dir, &cp)).await??;
            Ok(json!({"files": files, "checkpointId": checkpoint_id}))
        }
        "diff.file" => {
            let live_id = str_param(&params, "liveId")?;
            let path = str_param(&params, "path")?;
            let session = live(&state, live_id)?;
            let workdir = session
                .ctx
                .workdir
                .clone()
                .ok_or_else(|| RpcError::new("BAD_PARAMS", "session has no workdir"))?;
            let cp = checkpoint_for(&handle, &params, &session)?;
            let dir = data_dir.clone();
            let rel = path.to_string();
            let (patch, truncated) =
                blocking(move || diff_file(&workdir, &dir, &cp, &rel)).await??;
            Ok(json!({"path": path, "patch": patch, "truncated": truncated}))
        }
        "invest.stocks" => invest::stocks(&state, params).await,
        "invest.sectors" => invest::sectors(&state).await,
        "invest.sessions" => invest::sessions(&state, params).await,
        "invest.start" => invest::start(&handle, device, params).await,
        "invest.attach" => invest::attach(&handle, device, params).await,
        _ => Err(RpcError::new("UNKNOWN_METHOD", method)),
    }
}
