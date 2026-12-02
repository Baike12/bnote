//! Goal commands: the user's create / edit / control surface.
//!
//! The model has exactly one goal tool (UpdateGoal, handled inside the
//! session); everything that starts or stops autonomy is a user command here.

use super::*;
use crate::agent::goal::Goal;
use crate::agent::session::Session;

fn session_for(state: &State<'_, AppState>, session_id: &str) -> Result<Arc<Session>, String> {
    let registry = state.sessions.lock().map_err(|e| e.to_string())?;
    registry
        .get(session_id)
        .cloned()
        .ok_or_else(|| "SESSION_NOT_FOUND: 会话已不存在".to_string())
}

/// Sets the session's goal. An unfinished goal is only replaced when `replace`
/// is true; the panel asks the user before it sends that flag.
#[tauri::command]
pub fn agent_set_goal(
    state: State<'_, AppState>,
    session_id: String,
    objective: String,
    token_budget: Option<u64>,
    replace: Option<bool>,
) -> CmdResult<Option<Goal>> {
    let session = session_for(&state, &session_id)?;
    session.set_goal(&objective, token_budget, replace.unwrap_or(false))?;
    Ok(session.goal_snapshot())
}

/// Edits the current objective / token budget in place. `None` leaves a field
/// unchanged; `tokenBudget: 0` removes the token cap.
#[tauri::command]
pub fn agent_edit_goal(
    state: State<'_, AppState>,
    session_id: String,
    objective: Option<String>,
    token_budget: Option<u64>,
) -> CmdResult<Option<Goal>> {
    let session = session_for(&state, &session_id)?;
    session.edit_goal(objective.as_deref(), token_budget)?;
    Ok(session.goal_snapshot())
}

/// pause / resume / complete / clear. Resume starts a continuation turn when
/// the session is idle; clear deletes the persisted goal.
#[tauri::command]
pub fn agent_goal_action(
    state: State<'_, AppState>,
    session_id: String,
    action: String,
) -> CmdResult<Option<Goal>> {
    let session = session_for(&state, &session_id)?;
    session.goal_action(&action)?;
    Ok(session.goal_snapshot())
}
