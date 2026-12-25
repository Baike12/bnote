//! The `ScheduleTask` tool: the agent schedules a prompt to run later.
//!
//! The task inherits this session's mode, project directory and invest scope,
//! so a coding conversation's schedule runs in a coding session anchored at
//! the same project. Timing and persistence belong to `agent::schedule`; the
//! tool only shapes the draft and renders the result.

use tauri::Manager;

use super::*;
use crate::agent::schedule::{cron, Draft};

impl Session {
    pub(super) fn schedule_task(&self, input: &Value) -> ToolOutput {
        let Some(app) = self.ctx.app.as_ref() else {
            return ToolOutput::text(
                false,
                tool_use_error("scheduled tasks are available only in the desktop app (no background process can trigger them)"),
            );
        };
        let scheduler = app.state::<crate::state::AppState>().scheduler.clone();
        let action = input["action"].as_str().unwrap_or_default();
        let id = input["id"].as_str().unwrap_or_default().trim().to_string();
        match action {
            "list" => {
                let tasks = scheduler.list();
                if tasks.is_empty() {
                    return ToolOutput::text(true, "There are no scheduled tasks yet.");
                }
                let mut text = String::from("Scheduled tasks:\n");
                for task in tasks {
                    text.push_str(&format!("- {}\n", task.summary()));
                }
                ToolOutput::text(true, text)
            }
            "create" => {
                let draft = Draft {
                    title: input["title"].as_str().unwrap_or_default().to_string(),
                    prompt: input["prompt"].as_str().unwrap_or_default().to_string(),
                    cron: input["cron"].as_str().map(str::to_string),
                    delay_minutes: input["delayMinutes"].as_u64().map(|n| n as u32),
                    at_ms: input["atMs"].as_i64(),
                    max_runs: input["maxRuns"].as_u64().map(|n| n as u32),
                    mode: Some(self.mode.definition_id().to_string()),
                    workdir: self
                        .ctx
                        .workdir
                        .as_ref()
                        .map(|p| p.to_string_lossy().to_string()),
                    invest_scope: self.ctx.invest_scope.clone(),
                };
                match scheduler.create(app, &draft) {
                    Ok(task) => {
                        let next = task
                            .next_run_at
                            .map(cron::format_local)
                            .unwrap_or_else(|| "—".into());
                        ToolOutput::text(
                            true,
                            format!(
                                "Created scheduled task {}({}), next run {}. Tasks trigger while bnote is open and run in {} mode{}.",
                                task.title,
                                task.id,
                                next,
                                task.mode,
                                task.workdir
                                    .as_ref()
                                    .map(|dir| format!(" (project {dir})"))
                                    .unwrap_or_default()
                            ),
                        )
                    }
                    Err(e) => ToolOutput::text(false, tool_use_error(e)),
                }
            }
            "cancel" | "pause" | "resume" | "run_now" => {
                if id.is_empty() {
                    return ToolOutput::text(false, tool_use_error("missing task id"));
                }
                let result = match action {
                    "cancel" => scheduler.delete(app, &id),
                    "pause" => scheduler.pause(app, &id).map(|_| ()),
                    "resume" => scheduler.resume(app, &id).map(|_| ()),
                    _ => scheduler.run_now(app, &id),
                };
                match result {
                    Ok(()) => {
                        let text = match action {
                            "cancel" => format!("Deleted scheduled task {id}."),
                            "pause" => format!("Paused scheduled task {id}; it will not trigger again until resumed."),
                            "resume" => format!("Resumed scheduled task {id}."),
                            _ => format!("Triggered scheduled task {id} now (its next run time is unchanged)."),
                        };
                        ToolOutput::text(true, text)
                    }
                    Err(e) => ToolOutput::text(false, tool_use_error(e)),
                }
            }
            other => ToolOutput::text(
                false,
                tool_use_error(format!(
                    "unknown action {other:?}; use create / list / cancel / pause / resume / run_now"
                )),
            ),
        }
    }
}
