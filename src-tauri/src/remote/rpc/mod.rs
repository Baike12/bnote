//! The RPC surface the phone drives (`protocol/v2.md` §7.3).
//!
//! Every method is a thin wrapper over an existing command or Session API; the
//! dispatcher is an allowlist, not a generic command forwarder. In particular
//! `agent_get_config` and `load_app_config` are absent by construction: the
//! model catalog below is rebuilt without API keys.

use std::sync::Arc;

use serde_json::{json, Value};
use tauri::Manager;

use crate::agent::models::ModelSelection;
use crate::agent::session::Session;
use crate::agent::types::{AgentEvent, ChatItem, Content};
use crate::state::AppState;

use super::audit;
use super::checkpoint;
use super::client::ClientHandle;
use super::manager::RemoteManager;
use super::recorder;
use super::settings;
use super::transcript;
use super::Origin;

#[derive(Debug)]
pub struct RpcError {
    pub code: &'static str,
    pub message: String,
}

impl RpcError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

fn from_cmd(e: String) -> RpcError {
    let code = match e.split(':').next().unwrap_or("") {
        "SESSION_NOT_FOUND" | "NOT_FOUND" => "SESSION_NOT_FOUND",
        "NO_VAULT" => "NO_VAULT",
        "INVALID_WORKDIR" => "BAD_PARAMS",
        "SESSION_BUSY" => "SESSION_BUSY",
        "NO_API_KEY" => "NOT_FOUND",
        _ => "INTERNAL",
    };
    RpcError::new(code, e)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn project_id_for(session: &Session) -> Option<String> {
    session.ctx.workdir.as_deref().map(settings::project_id_for)
}

/// The single authorization seam for every session-scoped RPC method. A phone
/// may only touch a session whose project is on the allowlist, however it
/// learned the live id: ids are not authority. Without this, a phone could
/// drive local desktop sessions in non-allowlisted projects (the allowlist is
/// the boundary protecting against a compromised phone).
fn authorized(state: &AppState, session: &Session) -> bool {
    let Some(project_id) = project_id_for(session) else {
        return false;
    };
    settings::allowed_project(&state.data_dir(), &project_id).is_some()
}

fn live(state: &AppState, live_id: &str) -> Result<Arc<Session>, RpcError> {
    let session = {
        let registry = state
            .sessions
            .lock()
            .map_err(|_| RpcError::new("INTERNAL", "session registry poisoned"))?;
        registry.get(live_id).cloned()
    }
    .ok_or_else(|| RpcError::new("SESSION_NOT_FOUND", "session is not live"))?;
    if !authorized(state, &session) {
        return Err(RpcError::new(
            "NOT_FOUND",
            "session is not on the allowlist",
        ));
    }
    Ok(session)
}

fn live_by_transcript(state: &AppState, transcript_id: &str) -> Option<Arc<Session>> {
    // Snapshot the registry, then check the allowlist outside the lock: the
    // check reads settings from disk.
    let sessions: Vec<Arc<Session>> = {
        let registry = state.sessions.lock().ok()?;
        registry.values().cloned().collect()
    };
    sessions
        .into_iter()
        .find(|s| s.transcript_id() == transcript_id && authorized(state, s))
}

/// Runs blocking work (git, file copies) off the async runtime.
async fn blocking<T, F>(f: F) -> Result<T, RpcError>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| RpcError::new("INTERNAL", format!("JOIN_FAILED: {e}")))
}

fn title_of(session: &Session) -> String {
    session
        .history()
        .iter()
        .find_map(|item| match item {
            ChatItem::Message { role, content } if role == "user" => {
                content.iter().find_map(|c| match c {
                    Content::Text { text } if !text.trim().is_empty() => Some(
                        text.lines()
                            .next()
                            .unwrap_or("")
                            .chars()
                            .take(80)
                            .collect::<String>(),
                    ),
                    _ => None,
                })
            }
            _ => None,
        })
        .unwrap_or_else(|| session.transcript_id().to_string())
}

fn summary(session: &Arc<Session>) -> Value {
    let project = project_id_for(session);
    let pending = {
        let permission = session
            .pending_permissions
            .lock()
            .map(|g| !g.is_empty())
            .unwrap_or(false);
        let question = session
            .pending_questions
            .lock()
            .map(|g| !g.is_empty())
            .unwrap_or(false);
        if permission {
            "permission"
        } else if question {
            "question"
        } else {
            "none"
        }
    };
    json!({
        "transcriptId": session.transcript_id(),
        "liveId": session.id,
        "projectId": project,
        "title": title_of(session),
        "running": session.run.is_running(),
        "origin": match session.origin() { Origin::Local => "local", Origin::Remote => "remote" },
        "pending": if pending == "none" { Value::Null } else { json!(pending) },
        "model": session.provider().model,
        "permissionMode": session.permission_mode().id(),
        "updatedAt": 0,
    })
}

fn state_json(session: &Arc<Session>) -> Value {
    let selection = session.selection.lock().map(|g| g.clone()).ok();
    let todos = session.todos.lock().map(|g| g.clone()).unwrap_or_default();
    json!({
        "liveId": session.id,
        "transcriptId": session.transcript_id(),
        "running": session.run.is_running(),
        "origin": match session.origin() { Origin::Local => "local", Origin::Remote => "remote" },
        "model": session.provider().model,
        "selection": selection,
        "permissionMode": session.permission_mode().id(),
        "todos": todos,
        "pendingPermission": Value::Null,
        "pendingQuestion": Value::Null,
        "eventSeq": session.events.event_seq(),
        "turn": session.events.turn().map(|turn| json!({
            "startedAt": turn.started_at,
            "text": turn.text,
            "thinking": turn.thinking,
            "tools": turn.tools.iter().map(|t| json!({
                "id": t.id,
                "name": t.name,
                "input": t.input,
                "done": t.done,
                "outputSummary": t.output,
            })).collect::<Vec<_>>(),
        })),
    })
}

fn event_json(record: &super::events::EventRecord) -> Value {
    json!({
        "t": "evt",
        "name": "agent.event",
        "data": {
            "sessionId": record.session_id,
            "eventSeq": record.seq,
            "event": record.event,
        },
    })
}

/// Installs the bus forwarder for one (device, session). Idempotent: a phone
/// that attaches twice does not duplicate every event.
fn subscribe(handle: &ClientHandle, device: &str, session: &Arc<Session>) {
    if !handle.mark_subscribed(&format!("{device}|{}", session.id)) {
        return;
    }
    let mut rx = session.events.subscribe();
    let handle = handle.clone();
    let device = device.to_string();
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(record) => handle.send_app(Some(device.clone()), event_json(&record)),
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => break,
            }
        }
    });
}

async fn start_session(
    handle: &ClientHandle,
    project_id: &str,
) -> Result<(Arc<Session>, String), RpcError> {
    let state = handle.app.state::<AppState>();
    let data_dir = state.data_dir();
    let workdir = settings::allowed_project(&data_dir, project_id)
        .ok_or_else(|| RpcError::new("BAD_PARAMS", "project is not on the allowlist"))?;
    let transcript_id = super::crypto::hex_encode(&super::crypto::random::<16>());
    let value = crate::commands::agent::agent_start_session(
        handle.app.clone(),
        state,
        None,
        None,
        None,
        None,
        None,
        Some("coding".into()),
        Some(workdir.to_string_lossy().to_string()),
        None,
        Some(transcript_id.clone()),
    )
    .await
    .map_err(from_cmd)?;
    let live_id = value
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::new("INTERNAL", "start returned no sessionId"))?
        .to_string();
    let state = handle.app.state::<AppState>();
    let session = live(&state, &live_id)?;
    session.take_remote_origin();
    Ok((session, transcript_id))
}

fn str_param<'a>(params: &'a Value, key: &str) -> Result<&'a str, RpcError> {
    params
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::new("BAD_PARAMS", key))
}

// Keep the session list's timestamp meaningful without a second source.
#[allow(dead_code)]
fn _now() -> u64 {
    now_ms()
}

mod files;
mod methods;

pub use methods::dispatch;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_errors_map_onto_the_mobile_error_codes() {
        // The phone branches on these codes; an unmapped prefix degrades to
        // INTERNAL and the UI can only say "something failed".
        let code = |e: &str| from_cmd(e.to_string()).code;
        assert_eq!(code("SESSION_NOT_FOUND: gone"), "SESSION_NOT_FOUND");
        assert_eq!(code("NOT_FOUND: nope"), "SESSION_NOT_FOUND");
        assert_eq!(code("NO_VAULT: none open"), "NO_VAULT");
        assert_eq!(code("INVALID_WORKDIR: /nope"), "BAD_PARAMS");
        assert_eq!(code("SESSION_BUSY: running"), "SESSION_BUSY");
        assert_eq!(code("NO_API_KEY: configure one"), "NOT_FOUND");
        assert_eq!(code("WRITE_FAILED: disk"), "INTERNAL");
        assert_eq!(code("no prefix at all"), "INTERNAL");
        assert_eq!(code(""), "INTERNAL");
    }

    #[test]
    fn the_message_survives_the_code_mapping() {
        let err = from_cmd("NO_VAULT: open a vault first".to_string());
        assert_eq!(
            err.message, "NO_VAULT: open a vault first",
            "the phone surfaces the original text, not just the code"
        );
    }
}
