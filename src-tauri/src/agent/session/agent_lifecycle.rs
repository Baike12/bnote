//! Background/detached agent lifecycle and branch cancellation.

use super::*;
use crate::agent::session::text::last_assistant_text;

impl Session {
    /// Records which job currently represents a child (resume replaces it).
    pub(super) fn track_agent_job(&self, child_id: &str, job_id: &str) {
        if let Ok(mut map) = self.agent_jobs.lock() {
            map.insert(child_id.to_string(), job_id.to_string());
        }
    }

    pub(super) fn untrack_attached(&self, child_id: &str) {
        if let Ok(mut map) = self.attached.lock() {
            map.remove(child_id);
        }
    }

    /// Waits until the foreground wait started at `epoch` is detached.
    pub(super) async fn wait_detach_epoch(&self, epoch: u64) {
        loop {
            let notified = self.detach_notify.notified();
            if self.detach_epoch.load(Ordering::SeqCst) != epoch {
                return;
            }
            notified.await;
        }
    }

    /// Moves every foreground-awaited agent to a background job. Their runs
    /// keep going; each waiting call returns a synthetic tool result.
    pub(super) fn detach_attached_agents(&self) {
        let drained: Vec<(String, String)> = self
            .attached
            .lock()
            .map(|mut map| map.drain().collect())
            .unwrap_or_default();
        if drained.is_empty() {
            return;
        }
        let mut changed = false;
        for (child_id, job_id) in drained {
            if let Some(job) = self.ctx.jobs.get(&job_id) {
                changed |= self.ctx.jobs.detach_job(&job);
            }
            self.emit(AgentEvent::SubagentDetached {
                agent_id: child_id,
                task_id: job_id,
            });
        }
        if changed {
            self.emit_jobs();
        }
        self.detach_epoch.fetch_add(1, Ordering::SeqCst);
        self.detach_notify.notify_waiters();
    }

    /// Explicit stop: cancels the foreground agents this turn is still waiting
    /// on. Background and already-detached agents are untouched.
    pub(super) fn cancel_attached_agents(&self) {
        let drained: Vec<(String, String)> = self
            .attached
            .lock()
            .map(|mut map| map.drain().collect())
            .unwrap_or_default();
        for (child_id, _) in drained {
            self.stop_child(&child_id);
        }
    }

    /// Edit-and-resend cut a branch: cancel every agent spawned from that
    /// prompt generation (attached, detached or background) and claim its wake
    /// notification so a late report cannot enter the rewritten history.
    pub(super) fn cancel_branch_agents(&self, epoch: u64) {
        let ids: Vec<String> = self
            .children
            .lock()
            .map(|map| {
                map.values()
                    .filter(|child| child.spawn_prompt_epoch.load(Ordering::SeqCst) == epoch)
                    .map(|child| child.id.clone())
                    .collect()
            })
            .unwrap_or_default();
        for child_id in ids {
            let job_id = self
                .agent_jobs
                .lock()
                .ok()
                .and_then(|map| map.get(&child_id).cloned());
            if let Some(job_id) = job_id {
                if let Some(job) = self.ctx.jobs.get(&job_id) {
                    job.claim_notification();
                }
                self.run.drop_notices_containing(&job_id);
            }
            self.untrack_attached(&child_id);
            self.stop_child(&child_id);
        }
    }
}

impl Session {
    /// `send_message`: deliver a message to a subagent this session spawned.
    ///
    /// Same three outcomes ZCode's SendMessage has: a running agent gets the
    /// message queued for its next turn, an agent that already finished (or
    /// died on a rate limit) is resumed in the background with its history
    /// intact, and an unknown id is refused. The resumed turn reports back
    /// through the same wakeup channel a background task uses.
    pub(super) async fn run_send_message(&self, tool_use_id: &str, input: &Value) -> ToolOutput {
        let to = input["to"].as_str().unwrap_or_default().trim().to_string();
        let message = input["message"].as_str().unwrap_or_default().to_string();
        // The summary is the row the user reads while the resumed agent runs:
        // one line, capped like a shell job's label.
        let summary = input["summary"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| {
                let line = s.lines().find(|l| !l.trim().is_empty()).unwrap_or(s).trim();
                let mut out: String = line.chars().take(120).collect();
                if line.chars().count() > 120 {
                    out.push('…');
                }
                out
            });
        if to.is_empty() || message.trim().is_empty() {
            return ToolOutput::text(false, tool_use_error("to 和 message 都不能为空"));
        }
        let child = self
            .children
            .lock()
            .ok()
            .and_then(|map| map.get(&to).cloned());
        let Some(child) = child else {
            return ToolOutput::text(
                false,
                tool_use_error(format!(
                    "No active local agent found for target {to}. Spawn a new task or fork instead."
                )),
            );
        };
        let queued = format!(
            "Message queued for running agent {to}; it will be delivered at its next turn."
        );
        // Running: queue it; the child drains the queue at its next turn
        // boundary (the same channel a background bash completion uses).
        if child.run.is_running() {
            child.run.push(format!(
                "<system-reminder>Message from the parent session:\n{}</system-reminder>",
                message
            ));
            return ToolOutput::text(true, queued);
        }
        let Some(guard) = child.claim_turn() else {
            child.run.push(format!(
                "<system-reminder>Message from the parent session:\n{}</system-reminder>",
                message
            ));
            return ToolOutput::text(true, queued);
        };
        child.push_history(ChatItem::user_text(&message));
        child.ctx.abort.reset();
        let parent = self
            .self_ref
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .unwrap_or_default();
        let child_for_task = child.clone();
        let gate = self.agent_gate.clone();
        let call_id = tool_use_id.to_string();
        // A resumed agent gets a fresh job: it keeps the panel row and the
        // TaskOutput id honest across runs.
        let resume_job = self.ctx.jobs.new_job(
            JobKind::Agent,
            summary.unwrap_or_else(|| child.def.display_name().to_string()),
            Some(message.clone()),
            None,
            &self.id,
            true,
        );
        {
            let weak = parent.clone();
            let child_id = child.id.clone();
            resume_job.set_cancel(Box::new(move || {
                if let Some(session) = weak.upgrade() {
                    session.stop_child(&child_id);
                }
            }));
        }
        resume_job.set_on_done(self.job_wake_callback());
        self.track_agent_job(&child.id, &resume_job.id);
        let job_for_run = resume_job.clone();
        let jobs_for_run = self.ctx.jobs.clone();
        tauri::async_runtime::spawn(async move {
            let _guard = guard;
            let _slot = gate.acquire().await;
            child_for_task.persist_agent("running");
            // Same channel rule as a fresh spawn: the lifecycle events go to
            // the parent's conversation (the child id rides in the payload as
            // `agentId`, never as the session id). The panel already owns a row
            // for this agent, so the start only flips it back to running.
            let parent_session = parent.upgrade();
            if let Some(parent) = &parent_session {
                parent.emit(AgentEvent::SubagentStart {
                    agent_id: child_for_task.id.clone(),
                    tool_use_id: call_id,
                    label: child_for_task.def.display_name().to_string(),
                    kind: child_for_task.def.id.clone(),
                    model: child_for_task.provider().model.clone(),
                    background: true,
                });
            }
            let started = std::time::Instant::now();
            let result = child_for_task.run_loop(&SubDispatch(&child_for_task)).await;
            let report = last_assistant_text(&child_for_task.history());
            let status = if result.is_ok() {
                "completed"
            } else {
                "failed"
            };
            child_for_task.persist_agent(status);
            let usage = child_for_task.last_usage.lock().map(|g| *g).unwrap_or(None);
            if let Some(parent) = &parent_session {
                parent.emit(AgentEvent::SubagentEnd {
                    agent_id: child_for_task.id.clone(),
                    ok: result.is_ok(),
                    stopped: matches!(&result, Ok(outcome) if outcome.reason == "aborted"),
                    report: report.clone(),
                    duration_ms: started.elapsed().as_millis() as u64,
                    tokens: usage.map(|u| u.input + u.output).unwrap_or(0),
                });
            }
            let body = if report.trim().is_empty() {
                "(agent produced no new report)".to_string()
            } else {
                report
            };
            job_for_run.push_text(&body);
            child_for_task.run.mute();
            jobs_for_run.kill_owner(&child_for_task.id);
            let status = if matches!(&result, Ok(outcome) if outcome.reason == "aborted") {
                JobStatus::Stopped
            } else if result.is_ok() {
                JobStatus::Done { ok: true, code: 0 }
            } else {
                JobStatus::Done { ok: false, code: 1 }
            };
            jobs_for_run.finish(&job_for_run, status);
        });
        ToolOutput::text(
            true,
            format!(
                "Agent {to} was resumed in the background with your message as task {}. You will be notified when it completes.",
                resume_job.id
            ),
        )
    }
}
