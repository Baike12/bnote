//! Scheduled agent tasks: the model, its transitions and its persistence.
//!
//! A scheduled task is a prompt plus a schedule (a recurring 5-field cron in
//! local time, or one absolute instant). It is owned by the vault's agent
//! home, not by a live conversation: the scheduler in `runtime.rs` runs it
//! while the app is open and the recorder writes the conversation.
//!
//! The transition table below is the single writer of a task's state. The
//! runtime only asks "is it due" and reports a finished run; every
//! `next_run_at`, counter and status moves through `finish` / `skip` /
//! `pause` / `resume`, so a task cannot end up due twice or completed with a
//! future fire time.

pub mod cron;
pub mod runtime;

use std::path::Path;

use serde::{Deserialize, Serialize};

/// Jobs cap (Claude Code uses the same bound): a leaked recurring task must
/// not be able to crowd out the list forever.
pub const MAX_TASKS: usize = 50;
/// Run history kept per task; the panel shows the newest first.
pub const RUN_HISTORY: usize = 10;
pub const MAX_TITLE_CHARS: usize = 80;
pub const MAX_PROMPT_CHARS: usize = 8000;
pub const MAX_RUNS_LIMIT: u32 = 1000;

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Schedule {
    /// Recurring, 5-field cron in the user's local time.
    Cron { expr: String },
    /// One absolute instant (epoch ms); fires once, then completes.
    At {
        #[serde(rename = "atMs")]
        at_ms: i64,
    },
}

impl Schedule {
    pub fn label(&self) -> String {
        match self {
            Schedule::Cron { expr } => format!("cron {expr}"),
            Schedule::At { at_ms } => cron::format_local(*at_ms),
        }
    }

    fn next_after(&self, from: i64) -> Option<i64> {
        match self {
            Schedule::Cron { expr } => cron::parse(expr)
                .ok()
                .and_then(|c| cron::next_after(&c, from)),
            Schedule::At { at_ms } => (*at_ms > from).then_some(*at_ms),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskStatus {
    Active,
    Paused,
    Completed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Trigger {
    Scheduled,
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RunStatus {
    Ok,
    Failed,
    /// The previous run was still going; the occurrence was dropped.
    Skipped,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    pub at: i64,
    pub trigger: Trigger,
    pub status: RunStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// The transcript record id, so the run can be found in the session list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub id: String,
    pub title: String,
    pub prompt: String,
    pub schedule: Schedule,
    pub status: TaskStatus,
    /// Stop after this many runs (None = unbounded).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_runs: Option<u32>,
    pub runs_done: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    /// The agent mode the run session starts in (inherited from the
    /// conversation that created the task).
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workdir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invest_scope: Option<String>,
    #[serde(default)]
    pub runs: Vec<Run>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// What the tool / the create command accepts.
#[derive(Debug, Clone, Default)]
pub struct Draft {
    pub title: String,
    pub prompt: String,
    pub cron: Option<String>,
    /// "In N minutes" (one-shot); the server anchors it to the real clock —
    /// a model computing an absolute time drifts by hours (ZCode's rule).
    pub delay_minutes: Option<u32>,
    /// An absolute one-shot instant (epoch ms), mainly for the UI.
    pub at_ms: Option<i64>,
    pub max_runs: Option<u32>,
    pub mode: Option<String>,
    pub workdir: Option<String>,
    pub invest_scope: Option<String>,
}

fn trimmed(text: &str, max: usize, field: &str) -> Result<String, String> {
    let text = text.trim();
    if text.is_empty() {
        return Err(format!("{field} must not be empty"));
    }
    if text.chars().count() > max {
        return Err(format!("{field} allows at most {max} characters"));
    }
    Ok(text.to_string())
}

fn check_max_runs(max_runs: Option<u32>) -> Result<Option<u32>, String> {
    match max_runs {
        None => Ok(None),
        Some(0) => {
            Err("maxRuns must be at least 1 (leave it empty for no limit instead of 0)".into())
        }
        Some(n) if n > MAX_RUNS_LIMIT => Err(format!("maxRuns allows at most {MAX_RUNS_LIMIT}")),
        Some(n) => Ok(Some(n)),
    }
}

/// Builds a task from a draft; `now` is the authority for relative times.
pub fn create(draft: &Draft, now: i64) -> Result<Task, String> {
    let title = trimmed(&draft.title, MAX_TITLE_CHARS, "title")?;
    let prompt = trimmed(&draft.prompt, MAX_PROMPT_CHARS, "prompt")?;
    let schedule = build_schedule(draft, now)?;
    let max_runs = check_max_runs(draft.max_runs)?;
    let mode = crate::agent::session::SessionMode::parse(draft.mode.as_deref())?
        .definition_id()
        .to_string();
    let Some(next) = schedule.next_after(now) else {
        return Err(match &schedule {
            Schedule::At { .. } => "that time has already passed".to_string(),
            Schedule::Cron { expr } => {
                format!("cron {expr} will not fire again within the next year")
            }
        });
    };
    Ok(Task {
        id: format!("{:08x}", rand::random::<u32>()),
        title,
        prompt,
        schedule,
        status: TaskStatus::Active,
        max_runs,
        runs_done: 0,
        next_run_at: Some(next),
        last_run_at: None,
        last_error: None,
        mode,
        workdir: draft.workdir.clone(),
        invest_scope: draft.invest_scope.clone(),
        runs: Vec::new(),
        created_at: now,
        updated_at: now,
    })
}

fn build_schedule(draft: &Draft, now: i64) -> Result<Schedule, String> {
    let chosen = [
        draft.cron.is_some(),
        draft.delay_minutes.is_some(),
        draft.at_ms.is_some(),
    ]
    .iter()
    .filter(|set| **set)
    .count();
    if chosen != 1 {
        return Err(
            "give exactly one of cron, delayMinutes or atMs (one schedule per task)".into(),
        );
    }
    if let Some(expr) = &draft.cron {
        let cron = cron::parse(expr)?;
        if cron::next_after(&cron, now).is_none() {
            return Err(format!(
                "cron {expr} will not fire again within the next year"
            ));
        }
        return Ok(Schedule::Cron {
            expr: expr.trim().to_string(),
        });
    }
    if let Some(minutes) = draft.delay_minutes {
        if minutes == 0 {
            return Err("delayMinutes must be at least 1".into());
        }
        return Ok(Schedule::At {
            at_ms: now + i64::from(minutes) * 60_000,
        });
    }
    let at = draft.at_ms.ok_or("missing schedule time")?;
    if at <= now {
        return Err("atMs has already passed".into());
    }
    Ok(Schedule::At { at_ms: at })
}

impl Task {
    pub fn is_due(&self, now: i64) -> bool {
        self.status == TaskStatus::Active && self.next_run_at.is_some_and(|at| at <= now)
    }

    /// Replaces the editable part. A completed task that is edited starts
    /// again; a paused one stays paused (its next fire is set on resume).
    pub fn update(&mut self, draft: &Draft, now: i64) -> Result<(), String> {
        let title = trimmed(&draft.title, MAX_TITLE_CHARS, "title")?;
        let prompt = trimmed(&draft.prompt, MAX_PROMPT_CHARS, "prompt")?;
        let schedule = build_schedule(draft, now)?;
        let max_runs = check_max_runs(draft.max_runs)?;
        self.title = title;
        self.prompt = prompt;
        self.schedule = schedule;
        self.max_runs = max_runs;
        if let Some(mode) = draft.mode.as_deref() {
            self.mode = crate::agent::session::SessionMode::parse(Some(mode))?
                .definition_id()
                .to_string();
        }
        self.workdir = draft.workdir.clone();
        self.invest_scope = draft.invest_scope.clone();
        if self.status == TaskStatus::Completed {
            self.status = TaskStatus::Active;
            self.runs_done = 0;
        }
        self.next_run_at = if self.status == TaskStatus::Active {
            self.schedule.next_after(now)
        } else {
            None
        };
        self.last_error = None;
        self.updated_at = now;
        Ok(())
    }

    pub fn pause(&mut self, now: i64) -> Result<(), String> {
        if self.status != TaskStatus::Active {
            return Err("only an active task can be paused".into());
        }
        self.status = TaskStatus::Paused;
        self.next_run_at = None;
        self.updated_at = now;
        Ok(())
    }

    pub fn resume(&mut self, now: i64) -> Result<(), String> {
        if self.status != TaskStatus::Paused {
            return Err("only a paused task can be resumed".into());
        }
        self.status = TaskStatus::Active;
        // A run that was in flight when the pause landed may have used the
        // last slot: resuming must not grant another. A one-shot whose single
        // occurrence ran is finished, not due again.
        let exhausted = self.max_runs.is_some_and(|max| self.runs_done >= max);
        let occurrence_spent = matches!(self.schedule, Schedule::At { .. }) && self.runs_done > 0;
        if exhausted || occurrence_spent {
            self.status = TaskStatus::Completed;
            self.next_run_at = None;
        } else {
            // An overdue one-shot resumes now instead of silently disappearing.
            self.next_run_at = Some(self.schedule.next_after(now).unwrap_or(now));
        }
        self.updated_at = now;
        Ok(())
    }

    /// Applies a finished (or failed) run: counters, history and the next fire.
    pub fn finish(&mut self, mut run: Run, now: i64) {
        self.last_run_at = Some(now);
        match run.status {
            RunStatus::Failed => self.last_error = run.error.take(),
            RunStatus::Ok | RunStatus::Skipped => self.last_error = None,
        }
        if run.status != RunStatus::Skipped {
            self.runs_done = self.runs_done.saturating_add(1);
        }
        self.runs.insert(0, run);
        self.runs.truncate(RUN_HISTORY);
        // A pause that landed while this run was in flight wins: the run is
        // recorded, but it must not revive the clock (resume decides whether
        // any budget is left).
        if self.status != TaskStatus::Active {
            self.updated_at = now;
            return;
        }
        let exhausted = self.max_runs.is_some_and(|max| self.runs_done >= max);
        let one_shot = matches!(self.schedule, Schedule::At { .. });
        if one_shot || exhausted {
            self.status = TaskStatus::Completed;
            self.next_run_at = None;
        } else {
            self.status = TaskStatus::Active;
            self.next_run_at = self.schedule.next_after(now);
        }
        self.updated_at = now;
    }

    /// A manual run (the panel's "run now"): recorded for the history, but it
    /// consumes no budget and never moves the schedule — the next scheduled
    /// fire stays exactly where it was.
    pub fn finish_manual(&mut self, mut run: Run, now: i64) {
        self.last_run_at = Some(now);
        if run.status == RunStatus::Failed {
            self.last_error = run.error.take();
        }
        self.runs.insert(0, run);
        self.runs.truncate(RUN_HISTORY);
        self.updated_at = now;
    }

    /// One-line state, shared by the tool output and the command layer.
    pub fn summary(&self) -> String {
        let status = match self.status {
            TaskStatus::Active => "active",
            TaskStatus::Paused => "paused",
            TaskStatus::Completed => "completed",
        };
        let next = self
            .next_run_at
            .map(|at| cron::format_local(at))
            .unwrap_or_else(|| "—".to_string());
        format!(
            "{} [{}] {} · next {} · ran {}{}",
            self.title,
            status,
            self.schedule.label(),
            next,
            self.runs_done,
            self.max_runs
                .map(|max| format!("/{max}"))
                .unwrap_or_default()
        )
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct File {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    tasks: Vec<Task>,
}

pub fn load(path: &Path) -> Vec<Task> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(file) = serde_json::from_str::<File>(&raw) else {
        return Vec::new();
    };
    let mut tasks = file.tasks;
    tasks.retain(|task| !task.id.trim().is_empty() && !task.title.trim().is_empty());
    tasks
}

pub fn save(path: &Path, tasks: &[Task]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("WRITE_FAILED: {} ({e})", parent.display()))?;
    }
    let body = serde_json::to_string_pretty(&File {
        version: 1,
        tasks: tasks.to_vec(),
    })
    .map_err(|e| format!("SERIALIZE_FAILED: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, body + "\n").map_err(|e| format!("WRITE_FAILED: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("WRITE_FAILED: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft(cron: Option<&str>) -> Draft {
        Draft {
            title: "检查部署".into(),
            prompt: "看一下昨晚的部署日志,有问题就修".into(),
            cron: cron.map(str::to_string),
            ..Draft::default()
        }
    }

    #[test]
    fn a_cron_task_is_due_at_its_next_local_minute_only() {
        let now = 1_767_225_000_000;
        let task = create(&draft(Some("30 9 * * *")), now).expect("valid");
        let next = task.next_run_at.expect("scheduled");
        assert!(next > now);
        assert!(!task.is_due(next - 60_000));
        assert!(task.is_due(next));
        assert!(task.is_due(next + 3_600_000));
    }

    #[test]
    fn a_relative_delay_is_anchored_to_the_real_clock() {
        let now = 1_767_225_000_000;
        let mut d = draft(None);
        d.delay_minutes = Some(30);
        let task = create(&d, now).expect("valid");
        assert_eq!(
            task.schedule,
            Schedule::At {
                at_ms: now + 30 * 60_000
            }
        );
        assert_eq!(task.status, TaskStatus::Active);
    }

    #[test]
    fn exactly_one_schedule_form_is_required() {
        let now = 1_767_225_000_000;
        let mut both = draft(Some("0 9 * * *"));
        both.delay_minutes = Some(5);
        assert!(create(&both, now).is_err());
        assert!(create(&draft(None), now).is_err());
    }

    #[test]
    fn an_invalid_or_never_matching_cron_is_rejected() {
        let now = 1_767_225_000_000;
        assert!(create(&draft(Some("60 * * * *")), now).is_err());
        assert!(create(&draft(Some("0 9 31 2 *")), now).is_err());
    }

    #[test]
    fn a_finished_one_shot_completes_and_stops_firing() {
        let now = 1_767_225_000_000;
        let mut d = draft(None);
        d.delay_minutes = Some(1);
        let mut task = create(&d, now).expect("valid");
        let run = Run {
            id: "r1".into(),
            at: task.next_run_at.unwrap(),
            trigger: Trigger::Scheduled,
            status: RunStatus::Ok,
            session_id: Some("s1".into()),
            transcript_id: Some("s1".into()),
            error: None,
            duration_ms: Some(1200),
        };
        task.finish(run, now + 60_000);
        assert_eq!(task.status, TaskStatus::Completed);
        assert_eq!(task.next_run_at, None);
        assert_eq!(task.runs_done, 1);
        assert!(!task.is_due(now + 10 * 60_000));
    }

    #[test]
    fn a_recurring_task_reschedules_strictly_forward() {
        let now = 1_767_225_000_000;
        let mut task = create(&draft(Some("*/15 * * * *")), now).expect("valid");
        let fired_at = task.next_run_at.unwrap();
        task.finish(success(fired_at), fired_at);
        let next = task.next_run_at.expect("rescheduled");
        assert!(next > fired_at);
        assert_eq!(task.status, TaskStatus::Active);
        assert_eq!(task.runs_done, 1);
    }

    #[test]
    fn max_runs_completes_a_recurring_task() {
        let now = 1_767_225_000_000;
        let mut d = draft(Some("*/15 * * * *"));
        d.max_runs = Some(2);
        let mut task = create(&d, now).expect("valid");
        task.finish(success(now), now);
        assert_eq!(task.status, TaskStatus::Active);
        task.finish(success(task.next_run_at.unwrap()), now + 60_000);
        assert_eq!(task.status, TaskStatus::Completed);
        assert_eq!(task.next_run_at, None);
    }

    #[test]
    fn a_failed_run_keeps_the_recurrence_but_records_the_error() {
        let now = 1_767_225_000_000;
        let mut task = create(&draft(Some("0 * * * *")), now).expect("valid");
        let mut run = success(now);
        run.status = RunStatus::Failed;
        run.error = Some("NO_API_KEY: 填写 API Key".into());
        task.finish(run, now);
        assert_eq!(task.status, TaskStatus::Active);
        assert!(task.next_run_at.is_some());
        assert_eq!(task.last_error.as_deref(), Some("NO_API_KEY: 填写 API Key"));
    }

    #[test]
    fn a_skipped_run_does_not_count_and_stays_forward() {
        let now = 1_767_225_000_000;
        let mut task = create(&draft(Some("0 * * * *")), now).expect("valid");
        let mut run = success(now);
        run.status = RunStatus::Skipped;
        task.finish(run, now);
        assert_eq!(task.runs_done, 0);
        assert_eq!(task.runs[0].status, RunStatus::Skipped);
        assert!(task.next_run_at.unwrap() > now);
    }

    #[test]
    fn pause_stops_the_clock_and_resume_recomputes_it() {
        let now = 1_767_225_000_000;
        let mut task = create(&draft(Some("0 9 * * *")), now).expect("valid");
        task.pause(now).expect("active");
        assert_eq!(task.next_run_at, None);
        assert!(!task.is_due(now + 365 * 24 * 3_600_000));
        task.resume(now + 3_600_000).expect("paused");
        assert!(task.next_run_at.unwrap() > now + 3_600_000);
        assert_eq!(task.status, TaskStatus::Active);
    }

    #[test]
    fn a_pause_during_a_run_survives_the_finish() {
        let now = 1_767_225_000_000;
        let mut task = create(&draft(Some("0 * * * *")), now).expect("valid");
        let fired_at = task.next_run_at.expect("scheduled");
        task.pause(now).expect("active");
        task.finish(success(fired_at), now + 30_000);
        assert_eq!(task.status, TaskStatus::Paused);
        assert_eq!(task.next_run_at, None);
        assert_eq!(task.runs_done, 1);
    }

    #[test]
    fn resuming_after_the_last_budgeted_run_completes() {
        let now = 1_767_225_000_000;
        let mut d = draft(Some("0 * * * *"));
        d.max_runs = Some(1);
        let mut task = create(&d, now).expect("valid");
        let fired_at = task.next_run_at.expect("scheduled");
        task.pause(now).expect("active");
        task.finish(success(fired_at), now + 30_000);
        task.resume(now + 60_000).expect("paused");
        assert_eq!(task.status, TaskStatus::Completed);
        assert_eq!(task.next_run_at, None);
    }

    #[test]
    fn resuming_an_already_run_one_shot_does_not_fire_again() {
        let now = 1_767_225_000_000;
        let mut d = draft(None);
        d.delay_minutes = Some(5);
        let mut task = create(&d, now).expect("valid");
        let fired_at = task.next_run_at.expect("scheduled");
        task.pause(now).expect("active");
        task.finish(success(fired_at), now + 30_000);
        task.resume(now + 60_000).expect("paused");
        assert_eq!(task.status, TaskStatus::Completed);
        assert_eq!(task.next_run_at, None);
    }

    #[test]
    fn editing_a_completed_task_starts_it_again() {
        let now = 1_767_225_000_000;
        let mut d = draft(None);
        d.delay_minutes = Some(1);
        let mut task = create(&d, now).expect("valid");
        task.finish(success(now), now);
        assert_eq!(task.status, TaskStatus::Completed);
        let mut next = draft(Some("0 9 * * *"));
        next.title = "新的检查".into();
        task.update(&next, now + 60_000).expect("valid");
        assert_eq!(task.status, TaskStatus::Active);
        assert_eq!(task.runs_done, 0);
        assert!(task.next_run_at.is_some());
    }

    #[test]
    fn the_file_round_trips_and_survives_corruption() {
        let dir = std::env::temp_dir().join(format!(
            "bnote-schedule-test-{}-{:x}",
            std::process::id(),
            rand::random::<u32>()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let path = dir.join("schedules.json");
        let now = 1_767_225_000_000;
        let task = create(&draft(Some("0 9 * * *")), now).expect("valid");
        save(&path, std::slice::from_ref(&task)).expect("save");
        assert_eq!(load(&path), vec![task]);
        std::fs::write(&path, "{ not json").expect("corrupt");
        assert!(load(&path).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn success(at: i64) -> Run {
        Run {
            id: format!("r{}", at),
            at,
            trigger: Trigger::Scheduled,
            status: RunStatus::Ok,
            session_id: Some("s1".into()),
            transcript_id: Some("s1".into()),
            error: None,
            duration_ms: None,
        }
    }
}
