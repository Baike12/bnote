//! Scheduled-task IPC: list, create, update, delete, pause/resume/run now.
//!
//! Timing and persistence live in `agent::schedule`; these commands only
//! shape the draft and forward to the single writer. Every mutation broadcasts
//! `schedule-changed` from the scheduler, so an open panel refreshes itself.

use super::*;
use crate::agent::schedule::{runtime::Scheduler, Draft, Task};

fn draft(
    title: String,
    prompt: String,
    cron: Option<String>,
    delay_minutes: Option<u32>,
    at_ms: Option<i64>,
    max_runs: Option<u32>,
    mode: Option<String>,
    workdir: Option<String>,
    invest_scope: Option<String>,
) -> Draft {
    Draft {
        title,
        prompt,
        cron,
        delay_minutes,
        at_ms,
        max_runs,
        mode,
        workdir,
        invest_scope,
    }
}

#[tauri::command]
pub fn agent_schedules(state: State<'_, AppState>) -> CmdResult<Vec<Task>> {
    Ok(state.scheduler.list())
}

#[tauri::command]
pub fn agent_schedule_create(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    title: String,
    prompt: String,
    cron: Option<String>,
    delay_minutes: Option<u32>,
    at_ms: Option<i64>,
    max_runs: Option<u32>,
    mode: Option<String>,
    workdir: Option<String>,
    invest_scope: Option<String>,
) -> CmdResult<Task> {
    state.scheduler.create(
        &app,
        &draft(
            title,
            prompt,
            cron,
            delay_minutes,
            at_ms,
            max_runs,
            mode,
            workdir,
            invest_scope,
        ),
    )
}

#[tauri::command]
pub fn agent_schedule_update(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    title: String,
    prompt: String,
    cron: Option<String>,
    delay_minutes: Option<u32>,
    at_ms: Option<i64>,
    max_runs: Option<u32>,
    mode: Option<String>,
    workdir: Option<String>,
    invest_scope: Option<String>,
) -> CmdResult<Task> {
    state.scheduler.update(
        &app,
        &id,
        &draft(
            title,
            prompt,
            cron,
            delay_minutes,
            at_ms,
            max_runs,
            mode,
            workdir,
            invest_scope,
        ),
    )
}

#[tauri::command]
pub fn agent_schedule_delete(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> CmdResult<()> {
    state.scheduler.delete(&app, &id)
}

/// `pause` / `resume` / `run_now`; run-now returns `task: null` because it
/// only schedules the work (the panel refreshes on `schedule-ran`).
#[tauri::command]
pub fn agent_schedule_action(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    action: String,
) -> CmdResult<serde_json::Value> {
    let scheduler: &Scheduler = &state.scheduler;
    match action.as_str() {
        "pause" => scheduler
            .pause(&app, &id)
            .map(|task| serde_json::json!({ "task": task })),
        "resume" => scheduler
            .resume(&app, &id)
            .map(|task| serde_json::json!({ "task": task })),
        "run_now" => scheduler
            .run_now(&app, &id)
            .map(|()| serde_json::json!({ "task": null })),
        other => Err(format!("INVALID_ACTION: 未知的定时任务操作 {other:?}")),
    }
}
