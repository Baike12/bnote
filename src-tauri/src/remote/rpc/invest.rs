//! The phone's window into the Mac's invest agent: local instrument search,
//! scope session history, and starting/restoring a scope session.
//!
//! Authorization is its own switch (`RemoteSettings::allow_invest`, off by
//! default): the invest database and documents are machine-level data, not a
//! code project, so the project allowlist does not cover them. Every handler
//! refuses before touching disk or the database when the switch is off.

use super::*;
use crate::commands::materials::SessionMeta;
use crate::invest::model::{Instrument, Sector};
use rusqlite::Connection;

fn require_invest(state: &AppState) -> Result<(), RpcError> {
    if settings::load_settings(&state.data_dir()).allow_invest {
        Ok(())
    } else {
        Err(RpcError::new(
            "INVEST_DISABLED",
            "invest research access is off in the Mac's remote settings",
        ))
    }
}

fn normalize_scope(raw: &str) -> Result<String, RpcError> {
    let scope = raw.trim();
    crate::invest::scope_sessions_dir(scope)
        .map_err(|_| RpcError::new("BAD_PARAMS", "scope must be stock:<code> or sector:<code>"))?;
    let (kind, code) = crate::invest::model::parse_scope(scope).ok_or_else(|| {
        RpcError::new("BAD_PARAMS", "scope must be stock:<code> or sector:<code>")
    })?;
    Ok(format!("{kind}:{code}"))
}

/// The invest database opens when a vault opens; a phone may also be the
/// first client after a restart, so open it on demand here.
fn ensure_db_open(state: &AppState) -> Result<(), RpcError> {
    let open = state
        .invest_db
        .lock()
        .map(|guard| guard.is_some())
        .unwrap_or(false);
    if open {
        return Ok(());
    }
    state
        .open_invest_db()
        .map_err(|e| RpcError::new("INTERNAL", e))
}

async fn db_rows<T, F>(state: &AppState, f: F) -> Result<T, RpcError>
where
    T: Send + 'static,
    F: FnOnce(&Connection) -> Result<T, String> + Send + 'static,
{
    ensure_db_open(state)?;
    let db = state.invest_db.clone();
    let result = blocking(move || crate::invest::db::with_conn(&db, f)).await?;
    result.map_err(|e| {
        let code = if e.starts_with("NO_DB") {
            "NOT_FOUND"
        } else {
            "INTERNAL"
        };
        RpcError::new(code, e)
    })
}

fn stock_json(inst: Instrument) -> Value {
    json!({
        "scope": format!("stock:{}", inst.code),
        "code": inst.code,
        "market": inst.market,
        "name": inst.name,
        "industry": inst.industry,
        "watch": inst.watch,
    })
}

fn sector_json(sector: Sector) -> Value {
    json!({
        "scope": format!("sector:{}", sector.code),
        "code": sector.code,
        "name": sector.name,
        "level": sector.level,
    })
}

pub(super) async fn stocks(state: &AppState, params: Value) -> Result<Value, RpcError> {
    require_invest(state)?;
    let query = params
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let watch_only = params
        .get("watchOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let limit = params
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(50)
        .clamp(1, 200) as usize;
    let items = db_rows(state, move |conn| {
        crate::invest::instruments::list(conn, &query, watch_only, limit)
    })
    .await?;
    let stocks: Vec<Value> = items.into_iter().map(stock_json).collect();
    Ok(json!({"stocks": stocks}))
}

pub(super) async fn sectors(state: &AppState) -> Result<Value, RpcError> {
    require_invest(state)?;
    let items = db_rows(state, |conn| crate::invest::sectors::list(conn)).await?;
    let sectors: Vec<Value> = items.into_iter().map(sector_json).collect();
    Ok(json!({"sectors": sectors}))
}

fn disk_summary_json(scope: &str, meta: &SessionMeta) -> Value {
    json!({
        "transcriptId": meta.id,
        "liveId": Value::Null,
        "scope": scope,
        "title": meta.title,
        "running": false,
        "origin": meta.origin.as_deref().unwrap_or("local"),
        "pending": Value::Null,
        "updatedAt": meta.updated_at,
    })
}

fn pending_of(session: &Session) -> Value {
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
        json!("permission")
    } else if question {
        json!("question")
    } else {
        Value::Null
    }
}

fn live_summary_json(session: &Session, meta: Option<&SessionMeta>) -> Value {
    let title = {
        let live_title = title_of(session);
        if live_title.trim().is_empty() {
            meta.map(|m| m.title.clone()).unwrap_or_default()
        } else {
            live_title
        }
    };
    json!({
        "transcriptId": session.transcript_id(),
        "liveId": session.id,
        "scope": session.ctx.invest_scope.clone().unwrap_or_default(),
        "title": title,
        "running": session.run.is_running(),
        "origin": match session.origin() { Origin::Local => "local", Origin::Remote => "remote" },
        "pending": pending_of(session),
        "model": session.provider().model,
        "permissionMode": session.permission_mode().id(),
        "updatedAt": meta.map(|m| m.updated_at).unwrap_or(0),
    })
}

/// Disk records overlaid by live sessions (one row per transcript id), newest
/// first; equal timestamps break on the transcript id so the order is stable.
fn merge_session_rows(scope: &str, metas: &[SessionMeta], live: Vec<Value>) -> Vec<Value> {
    let mut rows: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    for meta in metas {
        rows.insert(meta.id.clone(), disk_summary_json(scope, meta));
    }
    for value in live {
        if let Some(id) = value.get("transcriptId").and_then(Value::as_str) {
            rows.insert(id.to_string(), value);
        }
    }
    let mut out: Vec<Value> = rows.into_values().collect();
    out.sort_by(|a, b| {
        let at = |v: &Value| v.get("updatedAt").and_then(Value::as_u64).unwrap_or(0);
        let id = |v: &Value| {
            v.get("transcriptId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        at(b).cmp(&at(a)).then_with(|| id(a).cmp(&id(b)))
    });
    out
}

pub(super) async fn sessions(state: &AppState, params: Value) -> Result<Value, RpcError> {
    require_invest(state)?;
    let scope = normalize_scope(str_param(&params, "scope")?)?;
    let dir =
        crate::invest::scope_sessions_dir(&scope).map_err(|e| RpcError::new("BAD_PARAMS", e))?;
    let metas = blocking(move || crate::commands::materials::summarize_sessions_dir(&dir)).await?;
    let live_sessions: Vec<Arc<Session>> = {
        let registry = state
            .sessions
            .lock()
            .map_err(|_| RpcError::new("INTERNAL", "session registry poisoned"))?;
        registry
            .values()
            .filter(|s| {
                s.mode == SessionMode::Invest
                    && s.ctx.invest_scope.as_deref() == Some(scope.as_str())
            })
            .cloned()
            .collect()
    };
    let live = live_sessions
        .iter()
        .map(|session| {
            let meta = metas.iter().find(|m| m.id == session.transcript_id());
            live_summary_json(session, meta)
        })
        .collect();
    Ok(json!({
        "sessions": merge_session_rows(&scope, &metas, live),
    }))
}

pub(super) async fn start(
    handle: &ClientHandle,
    device: &str,
    params: Value,
) -> Result<Value, RpcError> {
    let state = handle.app.state::<AppState>();
    require_invest(&state)?;
    ensure_db_open(&state)?;
    let scope = normalize_scope(str_param(&params, "scope")?)?;
    let data_dir = state.data_dir();
    let (session, transcript_id) = launch(
        handle,
        LaunchRequest {
            mode: "invest",
            workdir: None,
            invest_scope: Some(scope.clone()),
            transcript_id: None,
            history: None,
            model: None,
            selection: None,
        },
    )
    .await?;
    subscribe(handle, device, &session);
    audit::append(
        &data_dir,
        device,
        "invest",
        &format!("started an invest session for {scope}"),
    );
    handle.send_app(
        None,
        json!({
            "t": "evt",
            "name": "session.created",
            "data": {
                "transcriptId": transcript_id,
                "liveId": session.id,
                "projectId": Value::Null,
                "scope": scope,
                "title": title_of(&session),
                "origin": "remote",
            }
        }),
    );
    Ok(json!({
        "liveId": session.id,
        "transcriptId": transcript_id,
        "scope": scope,
        "state": state_json(&session),
    }))
}

pub(super) async fn attach(
    handle: &ClientHandle,
    device: &str,
    params: Value,
) -> Result<Value, RpcError> {
    let state = handle.app.state::<AppState>();
    require_invest(&state)?;
    ensure_db_open(&state)?;
    let scope = normalize_scope(str_param(&params, "scope")?)?;
    let transcript_id = str_param(&params, "transcriptId")?.to_string();
    if !crate::invest::valid_transcript_id(&transcript_id) {
        return Err(RpcError::new("BAD_PARAMS", "transcriptId"));
    }
    if let Some(session) = live_by_transcript(&state, &transcript_id) {
        if session.mode == SessionMode::Invest
            && session.ctx.invest_scope.as_deref() == Some(scope.as_str())
        {
            subscribe(handle, device, &session);
            return Ok(json!({
                "liveId": session.id,
                "transcriptId": transcript_id,
                "scope": scope,
                "title": title_of(&session),
                "state": state_json(&session),
                "history": session.history(),
                "historyTruncated": false,
            }));
        }
        return Err(RpcError::new(
            "BAD_PARAMS",
            "transcript belongs to another session",
        ));
    }
    let path = crate::invest::scope_session_path(&scope, &transcript_id)
        .map_err(|e| RpcError::new("BAD_PARAMS", e))?;
    let loaded = transcript::load(&path).map_err(|e| RpcError::new("NOT_FOUND", e))?;
    let (session, _) = launch(
        handle,
        LaunchRequest {
            mode: "invest",
            workdir: None,
            invest_scope: Some(scope.clone()),
            transcript_id: Some(transcript_id.clone()),
            history: Some(loaded.items),
            model: loaded.model,
            selection: loaded.selection,
        },
    )
    .await?;
    subscribe(handle, device, &session);
    let title = if loaded.title.trim().is_empty() {
        title_of(&session)
    } else {
        loaded.title
    };
    Ok(json!({
        "liveId": session.id,
        "transcriptId": transcript_id,
        "scope": scope,
        "title": title,
        "state": state_json(&session),
        "history": session.history(),
        "historyTruncated": false,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(id: &str, updated: u64, origin: Option<&str>) -> SessionMeta {
        SessionMeta {
            id: id.to_string(),
            title: format!("title-{id}"),
            parent: None,
            based_on: None,
            last_input: None,
            fork_at: None,
            origin: origin.map(str::to_string),
            created_at: 1,
            updated_at: updated,
            bytes: 10,
        }
    }

    #[test]
    fn scopes_are_canonical_stock_and_sector_addresses_only() {
        assert_eq!(normalize_scope(" stock:600519 ").unwrap(), "stock:600519");
        assert_eq!(normalize_scope("sector:801120").unwrap(), "sector:801120");
        for bad in [
            "",
            "market",
            "portfolio:main",
            "stock:",
            "stock:../x",
            "a:b",
        ] {
            assert!(normalize_scope(bad).is_err(), "accepted {bad}");
        }
    }

    #[test]
    fn session_rows_merge_disk_and_live_with_live_winning() {
        let metas = vec![meta("a", 10, None), meta("b", 20, Some("remote"))];
        let live = vec![json!({
            "transcriptId": "b",
            "liveId": "s1",
            "scope": "stock:600519",
            "title": "live title",
            "running": true,
            "origin": "local",
            "pending": "permission",
            "updatedAt": 20,
        })];
        let rows = merge_session_rows("stock:600519", &metas, live);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["transcriptId"], "b");
        assert_eq!(rows[0]["liveId"], "s1");
        assert_eq!(rows[0]["title"], "live title");
        assert_eq!(rows[0]["pending"], "permission");
        assert_eq!(rows[1]["transcriptId"], "a");
        assert_eq!(rows[1]["origin"], "local");
        assert_eq!(rows[1]["liveId"], Value::Null);
    }
}
