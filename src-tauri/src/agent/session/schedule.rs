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
                tool_use_error("定时任务只在桌面端可用(没有后台进程可以触发它)"),
            );
        };
        let scheduler = app.state::<crate::state::AppState>().scheduler.clone();
        let action = input["action"].as_str().unwrap_or_default();
        let id = input["id"].as_str().unwrap_or_default().trim().to_string();
        match action {
            "list" => {
                let tasks = scheduler.list();
                if tasks.is_empty() {
                    return ToolOutput::text(true, "还没有定时任务。");
                }
                let mut text = String::from("定时任务:\n");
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
                                "已创建定时任务 {}({}),下次运行 {}。任务在 bnote 打开时触发,运行在{}模式下{}。",
                                task.title,
                                task.id,
                                next,
                                task.mode,
                                task.workdir
                                    .as_ref()
                                    .map(|dir| format!("(项目 {dir})"))
                                    .unwrap_or_default()
                            ),
                        )
                    }
                    Err(e) => ToolOutput::text(false, tool_use_error(e)),
                }
            }
            "cancel" | "pause" | "resume" | "run_now" => {
                if id.is_empty() {
                    return ToolOutput::text(false, tool_use_error("缺少任务 id"));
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
                            "cancel" => format!("已删除定时任务 {id}。"),
                            "pause" => format!("已暂停定时任务 {id},继续之前不会再触发。"),
                            "resume" => format!("已继续定时任务 {id}。"),
                            _ => format!("已立即触发定时任务 {id}(不改变原定下次运行时间)。"),
                        };
                        ToolOutput::text(true, text)
                    }
                    Err(e) => ToolOutput::text(false, tool_use_error(e)),
                }
            }
            other => ToolOutput::text(
                false,
                tool_use_error(format!(
                    "未知 action {other:?};用 create / list / cancel / pause / resume / run_now"
                )),
            ),
        }
    }
}
