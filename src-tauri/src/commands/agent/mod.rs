//! Study-mode commands: agent sessions, config, and PDF→markdown conversion.

use super::CmdResult;
use crate::agent::defs;
use crate::agent::mcp::McpManager;
use crate::agent::session::{create_session, SessionMode, SessionSeed};
use crate::agent::shell::ShellCwd;
use crate::agent::skills::SkillRegistry;
use crate::agent::tools::{StudyContent, ToolContext};
use crate::agent::Provider;
use crate::state::AppState;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::webview::PageLoadEvent;
use tauri::{Emitter, State};

/// Global switch for selection translation in web pages. The page sends
/// requests through `document.title`, and any page script can forge the same
/// title -- so gate hard on this switch first, then rate-limit sentence
/// requests to one per 600ms; single words only hit the built-in dictionary
/// and cost no API quota.
static PREVIEW_TRANSLATE_ENABLED: AtomicBool = AtomicBool::new(false);
static PREVIEW_TRANSLATE_LAST: Mutex<Option<Instant>> = Mutex::new(None);

/// One job registry per conversation record, for the life of the process.
///
/// A panel remount restores the same record into a new live session; giving it
/// its own registry would start the id counter over and hand out ids the
/// conversation already used. The shared table is also what lets a restored
/// session list the jobs an earlier live session started.
fn jobs_for(task_list_id: &str) -> Arc<crate::agent::jobs::JobRegistry> {
    static REGISTRIES: std::sync::OnceLock<
        Mutex<std::collections::HashMap<String, Arc<crate::agent::jobs::JobRegistry>>>,
    > = std::sync::OnceLock::new();
    let map = REGISTRIES.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    let mut map = map.lock().unwrap_or_else(|e| e.into_inner());
    map.entry(task_list_id.to_string())
        .or_insert_with(|| {
            crate::agent::jobs::JobRegistry::persisted(crate::agent::home::jobs_dir(task_list_id))
        })
        .clone()
}

/// Fork point for a helper session: take the first `items` entries of the
/// `from` session's history (a prefix that includes the forking message) as
/// the new session's initial history. The source session is left untouched.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentForkSpec {
    pub from: String,
    pub items: usize,
}

pub(crate) mod config;
pub(crate) mod creative;
pub(crate) mod goal;
pub(crate) mod preview_study;
pub(crate) mod schedule;
pub(crate) mod session;
#[cfg(test)]
mod tests;

pub use config::{
    agent_default_levels, agent_generate_title, agent_get_config, agent_list_project_entries,
    agent_list_skills, agent_list_subagents, agent_mcp_status, agent_provider_quota,
    agent_read_skill, agent_save_config, agent_set_mode_selection, agent_trust_mcp_server,
};
pub(crate) use creative::wait_preview_shot;
pub use goal::{agent_edit_goal, agent_goal_action, agent_set_goal};
pub use schedule::{
    agent_schedule_action, agent_schedule_create, agent_schedule_delete, agent_schedule_update,
    agent_schedules,
};
pub use session::{
    agent_abort, agent_compact, agent_context_breakdown, agent_edit_user_message,
    agent_get_history, agent_jobs, agent_permission_reply, agent_question_reply,
    agent_queued_inputs, agent_remove_queued_input, agent_send, agent_send_queued_now,
    agent_set_current_note, agent_set_permission_mode, agent_set_session_model,
    agent_start_session, agent_stop_job, agent_stop_subagent, agent_submit_message,
};
