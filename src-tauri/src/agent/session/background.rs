//! Background jobs and terminals as the session sees them.

use super::terminal::terminal_id_of;
use super::*;

impl Session {
    /// Forwards the job registry's signals to the panel. Installed once when
    /// the session enters its `Arc`; the observer needs the session's own
    /// emitter, so it cannot live in the registry's constructor.
    pub fn observe_jobs(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let last_emit = Arc::new(Mutex::new(HashMap::<String, std::time::Instant>::new()));
        self.ctx.jobs.observe(Arc::new(move |signal| {
            let Some(session) = weak.upgrade() else {
                return;
            };
            match signal {
                jobs::JobSignal::Started { id } | jobs::JobSignal::Changed { id } => {
                    // A foreground command is a supervision job: its start and
                    // finish reach the panel through the tool card that ran it,
                    // and re-sending the table for it would redraw the strip.
                    if !session.job_is_background(&id) {
                        return;
                    }
                    session.emit(AgentEvent::Jobs {
                        jobs: session.ctx.jobs.background_infos(512),
                    });
                }
                jobs::JobSignal::Output { id, total } => {
                    if !session.job_is_background(&id) {
                        return;
                    }
                    // At most four updates a second per job; each carries the
                    // whole tail, so a skipped chunk is never a hole.
                    let mut last = last_emit.lock().unwrap_or_else(|e| e.into_inner());
                    let now = std::time::Instant::now();
                    if last.get(&id).is_some_and(|prev| {
                        now.duration_since(*prev) < std::time::Duration::from_millis(250)
                    }) {
                        return;
                    }
                    last.insert(id.clone(), now);
                    drop(last);
                    // The signal carries only "there is more": the tail is
                    // read once, here, and only when one is actually sent.
                    let tail = session
                        .ctx
                        .jobs
                        .get(&id)
                        .map(|job| job.tail())
                        .unwrap_or_default();
                    session.emit(AgentEvent::JobOutput {
                        id,
                        tail: tail_chars(&tail, 4096),
                        total,
                    });
                }
            }
        }));
        self.spawn_stall_watchdog();
    }

    /// The panel's initial job table (the `jobs` event keeps it current). Only
    /// background tasks are listed. The terminals this session owns are
    /// projected onto the same table, so the panel lists a shell started
    /// through `Terminal` beside a background job.
    pub fn jobs_snapshot(&self) -> Vec<crate::agent::jobs::JobInfo> {
        let mut infos = self.ctx.jobs.background_infos(512);
        if let Some(terminals) = &self.ctx.terminals {
            for term in terminals.list() {
                if term.owner.as_deref() != Some(self.id.as_str()) {
                    continue;
                }
                let status = if term.running {
                    JobStatus::Running
                } else {
                    // A terminal removed from the manager without an exit
                    // status reads as a failure, never as success.
                    let code = terminals.exit_code(term.id).map(|c| c as i32).unwrap_or(-1);
                    JobStatus::Done {
                        ok: code == 0,
                        code,
                    }
                };
                infos.push(crate::agent::jobs::JobInfo {
                    id: format!("t{}", term.id),
                    kind: JobKind::Terminal,
                    label: term.title,
                    status,
                    started_at: term.started_at,
                    total_bytes: term.total_bytes,
                    // The live tail reaches the panel through `term-output`;
                    // copying the buffer into every snapshot would be waste.
                    tail: String::new(),
                    output_file: None,
                    owner: self.id.clone(),
                    background: true,
                });
            }
            infos.sort_by_key(|info| info.started_at);
        }
        infos
    }

    /// Re-emits the whole job table (terminal open/exit changes are outside the
    /// registry's signals).
    pub(super) fn emit_jobs(&self) {
        self.emit(AgentEvent::Jobs {
            jobs: self.jobs_snapshot(),
        });
    }

    /// Whether `id` is a background task of this session. The panel and the
    /// model only see background tasks; a foreground command is a supervision
    /// job whose result belongs to its tool card.
    fn job_is_background(&self, id: &str) -> bool {
        self.ctx.jobs.get(id).is_some_and(|job| job.background())
    }
}

impl Session {
    /// TaskOutput: read a job (or every job when no id is given), optionally
    /// blocking until it ends or until `wait_for` shows up in its output.
    pub(super) async fn run_bg_control(&self, input: &Value) -> ToolOutput {
        let ids = job_ids(input);
        if ids.is_empty() {
            return ToolOutput::text(true, self.list_jobs());
        }
        let block = input["block"].as_bool().unwrap_or(false);
        let timeout = std::time::Duration::from_secs(
            input["timeout"]
                .as_u64()
                .or_else(|| input["timeout_secs"].as_u64())
                .unwrap_or(30)
                .clamp(1, 300),
        );
        let needle = input["wait_for"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let mut out = String::new();
        let mut cut_short = false;
        for id in ids {
            // A missing cursor means "new output from now on" for the wait,
            // while the read below still shows the full tail. Passing `0` to
            // the wait made existing output satisfy it at once.
            let since = input["since"].as_u64();
            if let Some(job) = self.ctx.jobs.get(&id) {
                if block && job.is_running() && !cut_short {
                    tokio::select! {
                        _ = job.wait_until(since, needle, timeout) => {}
                        _ = self.wait_input_boundary() => cut_short = true,
                    }
                }
                let status = job.status();
                if status.is_terminal() {
                    // The model read the terminal state: the completion wake
                    // would only repeat it.
                    job.claim_notification();
                }
                // Any read supersedes parked notices for this job: the tool
                // result already carries the state they reported.
                self.run.drop_notice_for_job(&job.id);
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(&format_job(&job, since.unwrap_or(0)));
            } else if let Some(text) = self
                .read_terminal(&id, since, block && !cut_short, needle, timeout)
                .await
            {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(&text);
            } else {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(&format!("{}: unknown background task", id));
            }
        }
        if cut_short {
            out.push_str("\n(wait cut short by a new user message; showing the current state)");
        }
        ToolOutput::text(true, out)
    }

    /// TaskStop: `agent_id` stops that subagent's run, `task_id` stops one job
    /// (a shell command, a subagent job or a terminal).
    ///
    /// Every child owns its abort token (a child of the parent's, so the
    /// parent's stop still cascades), and `send` resets the token at the start
    /// of the next turn — a stopped agent stays resumable through SendMessage.
    pub(super) fn stop_task(&self, input: &Value) -> ToolOutput {
        let request = match stop_request(input) {
            Ok(request) => request,
            Err(e) => return ToolOutput::text(false, tool_use_error(e)),
        };
        match request {
            StopRequest::Agent(agent) => match self.stop_child(&agent) {
                None => ToolOutput::text(
                    false,
                    tool_use_error(format!("unknown subagent: {agent}")),
                ),
                Some(true) => ToolOutput::text(
                    true,
                    format!(
                        "stop signal sent to subagent {agent}: it stops at its next step and reports \"stopped\""
                    ),
                ),
                Some(false) => ToolOutput::text(
                    true,
                    format!(
                        "subagent {agent} is not running; the stop flag is cleared when it is next resumed with SendMessage"
                    ),
                ),
            },
            StopRequest::Job(id) => {
                if let Some(term_id) = terminal_id_of(&id) {
                    let Some(terminals) = &self.ctx.terminals else {
                        return ToolOutput::text(
                            false,
                            tool_use_error("the integrated terminal is unavailable"),
                        );
                    };
                    let closed = terminals.close_quiet(term_id);
                    self.emit_jobs();
                    return ToolOutput::text(true, format!("terminal {id} closed: {closed}"));
                }
                let Some(job) = self.ctx.jobs.get(&id) else {
                    return ToolOutput::text(
                        false,
                        tool_use_error(format!("unknown background task: {id}")),
                    );
                };
                let running = job.is_running();
                job.kill();
                ToolOutput::text(
                    true,
                    if running {
                        format!("stop signal sent to background task {id}")
                    } else {
                        format!("background task {id} already finished")
                    },
                )
            }
        }
    }

    /// Stops one child's running turn. Shared by the panel's stop button
    /// (`agent_stop_subagent`) and the TaskStop tool, so the abort-token rule
    /// lives in one place.
    ///
    /// Returns whether the child was running when it was stopped; `None` when
    /// the id names no child of this session. The abort ends only that child's
    /// loop — this session's turn keeps running.
    pub fn stop_child(&self, agent_id: &str) -> Option<bool> {
        let child = self
            .children
            .lock()
            .ok()
            .and_then(|map| map.get(agent_id).cloned())?;
        let running = child.run.is_running();
        if let Ok(mut attached) = self.attached.lock() {
            attached.remove(agent_id);
        }
        child.ctx.abort.abort();
        // Descendants are independent tokens too: an explicit stop of this
        // agent stops its own subtree, never its siblings.
        let grand_children: Vec<String> = child
            .children
            .lock()
            .map(|map| map.keys().cloned().collect())
            .unwrap_or_default();
        for grand_child in grand_children {
            child.stop_child(&grand_child);
        }
        Some(running)
    }

    /// Explicit shutdown (app exit): stop the turn, cancel every agent tree
    /// under this session, kill its owned jobs, and drop pending inputs.
    /// Sending or a normal turn stop never calls this.
    pub fn shutdown(&self) {
        self.stop_turn();
        let child_ids: Vec<String> = self
            .children
            .lock()
            .map(|map| map.keys().cloned().collect())
            .unwrap_or_default();
        for child_id in child_ids {
            let job_id = self
                .agent_jobs
                .lock()
                .ok()
                .and_then(|map| map.get(&child_id).cloned());
            if let Some(job_id) = job_id {
                if let Some(job) = self.ctx.jobs.get(&job_id) {
                    job.claim_notification();
                }
            }
            self.stop_child(&child_id);
        }
        self.run.clear_inputs();
        self.ctx.jobs.kill_owner(&self.id);
        self.emit_queue();
    }

    /// Stops a job by id (the panel's stop button). Returns whether it was
    /// running; `None` when the id is unknown.
    pub fn stop_job(&self, id: &str) -> Option<bool> {
        if let Some(term_id) = terminal_id_of(id) {
            let running = self
                .ctx
                .terminals
                .as_ref()
                .map(|t| t.is_running(term_id))
                .unwrap_or(false);
            if let Some(terminals) = &self.ctx.terminals {
                terminals.close(term_id);
            }
            return Some(running);
        }
        let job = self.ctx.jobs.get(id)?;
        let running = job.is_running();
        job.kill();
        Some(running)
    }

    /// Anchor directory for bash: the code project root for coding sessions,
    /// the vault otherwise.
    pub(super) fn default_dir(&self) -> std::path::PathBuf {
        self.ctx
            .workdir
            .clone()
            .or_else(|| self.ctx.vault.clone())
            .unwrap_or_else(|| self.ctx.data_dir.clone())
    }

    /// The completion callback every job of this session gets. The job already
    /// claimed its one wakeup (`Job::fire_wake`); here the notice either joins
    /// the running turn or starts a wake turn.
    pub(super) fn job_wake_callback(&self) -> Arc<dyn Fn(&Job) + Send + Sync> {
        let weak = self
            .self_ref
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .unwrap_or_default();
        Arc::new(move |job: &Job| {
            if let Some(session) = weak.upgrade() {
                session.on_job_done(job);
            }
        })
    }

    /// Background completion: notify the panel, then either park the notice for
    /// the running turn or wake the idle session through the state machine.
    fn on_job_done(&self, job: &Job) {
        let status = job_status_text(&job.status());
        self.emit(AgentEvent::Notice {
            text: format!("background task {} finished ({})", job.id, status),
        });
        // A subagent's report is the whole point of its wakeup; a command's
        // tail is what the model needs to decide the next step.
        let tail = if job.kind == JobKind::Agent {
            truncate_text(&job.tail(), 20_000)
        } else {
            last_lines(&job.tail(), 40)
        };
        let file = job
            .output_file
            .as_ref()
            .map(|p| format!("\nOutput file: {}", p.display()))
            .unwrap_or_default();
        let notice = format!(
            "<system-reminder>Background task {} ({}) finished ({}).{file}\nHere is the tail of its output:\n{tail}\nUse TaskOutput to read more; use TaskStop to stop a task still running.</system-reminder>",
            job.id,
            job.label,
            status,
        );
        self.start_or_queue(notice, Some(job.id.clone()));
    }

    /// A terminal the agent opened exited: same wake path as a job.
    pub(super) fn on_terminal_exit(&self, term_id: u64, exit_code: u32) {
        let id = format!("t{term_id}");
        self.emit(AgentEvent::Notice {
            text: format!("terminal {id} exited (exit {exit_code})"),
        });
        self.emit_jobs();
        let tail = self
            .ctx
            .terminals
            .as_ref()
            .and_then(|t| t.read(term_id, 0).ok())
            .map(|(text, _)| last_lines(&text, 30))
            .unwrap_or_default();
        let notice = format!(
            "<system-reminder>Terminal {id} exited (exit code {exit_code}). Here is its final output:\n{tail}\n</system-reminder>"
        );
        self.start_or_queue(notice, None);
    }

    /// One writer for "a notice arrived": the state machine decides whether it
    /// joins the running turn or starts one.
    pub(super) fn start_or_queue(&self, notice: String, job: Option<String>) {
        let Some(notice) = self.run.push_or_claim_job(notice, job) else {
            return;
        };
        // Take the claim as a guard before upgrading: when the session has no
        // live Arc left, the guard's drop releases the turn instead of leaving
        // it claimed with nobody to run it (the next send would be refused
        // forever).
        let guard = self.held_guard();
        let Some(session) = self
            .self_ref
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .and_then(|weak| weak.upgrade())
        else {
            return;
        };
        tauri::async_runtime::spawn(async move {
            session.run_wakeup_claimed(notice, guard).await;
        });
    }

    /// Every background task of this conversation, one line each. Used when
    /// `TaskOutput` has no id. A foreground command is not a background task,
    /// so it is never listed here.
    fn list_jobs(&self) -> String {
        let mut out = String::new();
        for info in self.ctx.jobs.background_infos(240) {
            out.push_str(&format!(
                "{:<4} {:<9} {}  {}\n",
                info.id,
                info.kind.label(),
                job_status_text(&info.status),
                info.label
            ));
        }
        if let Some(terminals) = &self.ctx.terminals {
            for info in terminals.list() {
                out.push_str(&format!(
                    "t{:<3} {:<9} {}  {}\n",
                    info.id,
                    "terminal",
                    if info.running { "running" } else { "exited" },
                    info.title
                ));
            }
        }
        if out.is_empty() {
            out.push_str("(no background tasks)");
        }
        out.trim_end().to_string()
    }
}

/// The ids named by a `TaskOutput` / `TaskStop` call: `task_ids` (array),
/// `task_id`, or the legacy `id`; a bare number is an old shell task id and
/// maps to `b<n>` so restored transcripts keep working.
pub(super) fn job_ids(input: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |value: &Value| {
        let id = match value {
            Value::String(raw) => jobs::normalize_id(raw),
            Value::Number(n) => n.as_u64().map(|n| format!("b{n}")),
            _ => None,
        };
        if let Some(id) = id {
            if !out.iter().any(|existing| existing == &id) {
                out.push(id);
            }
        }
    };
    if let Some(list) = input["task_ids"].as_array() {
        for value in list {
            push(value);
        }
    }
    push(&input["task_id"]);
    push(&input["id"]);
    // CC's deprecated spelling; old transcripts and prompts still carry it.
    push(&input["shell_id"]);
    out
}

/// What a TaskStop call names: a subagent (by its session id) or a job.
#[derive(Debug)]
pub(super) enum StopRequest {
    Agent(String),
    Job(String),
}

pub(super) fn stop_request(input: &Value) -> Result<StopRequest, String> {
    if let Some(agent) = input["agent_id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(StopRequest::Agent(agent.to_string()));
    }
    let ids = job_ids(input);
    let Some(id) = ids.into_iter().next() else {
        return Err("pass agent_id (a subagent) or task_id (a job id: b1 / a2 / t3)".into());
    };
    Ok(StopRequest::Job(id))
}

fn job_status_text(status: &JobStatus) -> String {
    match status {
        JobStatus::Running => "running".to_string(),
        JobStatus::Done { ok, code } => {
            format!("done, exit {code}{}", if *ok { "" } else { " (failed)" })
        }
        JobStatus::Stopped => "stopped".to_string(),
        JobStatus::Interrupted => "interrupted".to_string(),
    }
}

fn format_job(job: &Job, since: u64) -> String {
    // The cursor is the one this page ends at, not the job's total: a capped
    // page must continue where its visible text stopped.
    let (tail, cursor) = job.read_since_page(since, 20_000);
    let status = job.status();
    let head = match &status {
        JobStatus::Running => format!("{} [running, cursor: {}]", job.id, cursor),
        JobStatus::Done { ok, code } => format!(
            "{} [finished, exit {} ({}), cursor: {}]",
            job.id,
            code,
            if *ok { "ok" } else { "failed" },
            cursor
        ),
        JobStatus::Stopped => format!("{} [stopped, cursor: {}]", job.id, cursor),
        JobStatus::Interrupted => format!(
            "{} [interrupted: the app exited before it finished, cursor: {}]",
            job.id, cursor
        ),
    };
    let file = job
        .output_file
        .as_ref()
        .map(|p| format!("\noutput file: {}", p.display()))
        .unwrap_or_default();
    if tail.trim().is_empty() {
        format!("{head} {}{file}", job.label)
    } else {
        format!("{head} {}{file}\n{tail}", job.label)
    }
}

fn last_lines(text: &str, count: usize) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(count);
    lines[start..].join("\n")
}

fn truncate_text(text: &str, n: usize) -> String {
    if text.chars().count() <= n {
        text.to_string()
    } else {
        let mut out: String = text.chars().take(n).collect();
        out.push_str("\n…[truncated]");
        out
    }
}

/// The last `n` characters (the panel's live tail).
pub(super) fn tail_chars(text: &str, n: usize) -> String {
    let count = text.chars().count();
    if count <= n {
        return text.to_string();
    }
    text.chars().skip(count - n).collect()
}
