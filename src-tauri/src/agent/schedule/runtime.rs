//! The scheduler process: the tick loop, the single writer of task state,
//! and the fire path that runs a scheduled prompt as a backend-owned turn.
//!
//! A scheduled run has no panel open, so it cannot go through the desktop's
//! normal send path (which owns the transcript). It starts a session with the
//! shared `start_session` helper, flips it to the backend origin so
//! `remote::recorder` becomes the only transcript writer, and runs the turn
//! headlessly — the same contract the phone's remote sends use.
//!
//! One live session is kept per task while the app runs, so consecutive fires
//! share a conversation; after a restart the first fire starts a fresh one.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{Emitter, Manager};

use super::{now_ms, Draft, Run, RunStatus, Task, TaskStatus, Trigger};
use crate::agent::home;
use crate::commands::agent::session::{start_session, StartSessionRequest};
use crate::state::AppState;

/// The tick granularity. A minute-resolution cron does not need a 1s timer;
/// 10s keeps a due task within 10 seconds of its minute without waking the
/// CPU every second.
const TICK: Duration = Duration::from_secs(10);

pub fn schedules_file() -> PathBuf {
    home::home_dir().join("schedules.json")
}

// App-level emits, not `emit_to`: the dev bridge forwards these by listening
// at the app target (devbridge.rs), and a window-targeted emit would skip it.
fn emit_changed(app: &tauri::AppHandle, tasks: &[Task]) {
    if let Err(error) = app.emit("schedule-changed", serde_json::json!({ "tasks": tasks })) {
        eprintln!("[schedule] emit schedule-changed failed: {error}");
    }
}

fn emit_ran(app: &tauri::AppHandle, task: &Task, run: &Run) {
    let payload = serde_json::json!({
        "taskId": task.id,
        "title": task.title,
        "ok": run.status == RunStatus::Ok,
        "error": run.error,
        "sessionId": run.session_id,
        "transcriptId": run.transcript_id,
    });
    if let Err(error) = app.emit("schedule-ran", payload) {
        eprintln!("[schedule] emit schedule-ran failed: {error}");
    }
}

#[derive(Default)]
struct Store {
    home: Option<PathBuf>,
    tasks: Vec<Task>,
}

/// Process-wide scheduler state. Owned by `AppState`; every mutation passes
/// through `mutate`, which reloads on a vault switch, writes the file and
/// broadcasts the new list.
#[derive(Default)]
pub struct Scheduler {
    store: Mutex<Store>,
    in_flight: Mutex<HashSet<String>>,
    /// task id -> live session id (in-memory only: a run session does not
    /// survive a restart, its transcript does).
    live: Mutex<HashMap<String, String>>,
}

impl Scheduler {
    fn lock(&self) -> std::sync::MutexGuard<'_, Store> {
        self.store.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn reload_if_needed(&self, store: &mut Store) {
        let path = schedules_file();
        if store.home.as_deref() != Some(path.as_path()) {
            store.tasks = super::load(&path);
            store.home = Some(path);
            // A vault switch replaces the task set; a session mapped for the
            // old vault's task must not be reused under the new one.
            self.live.lock().unwrap_or_else(|e| e.into_inner()).clear();
        }
    }

    fn mutate<R>(
        &self,
        app: &tauri::AppHandle,
        f: impl FnOnce(&mut Vec<Task>) -> Result<R, String>,
    ) -> Result<R, String> {
        let path = schedules_file();
        let mut store = self.lock();
        self.reload_if_needed(&mut store);
        let out = f(&mut store.tasks)?;
        super::save(&path, &store.tasks)?;
        let tasks = store.tasks.clone();
        drop(store);
        emit_changed(app, &tasks);
        Ok(out)
    }

    pub fn list(&self) -> Vec<Task> {
        let mut store = self.lock();
        self.reload_if_needed(&mut store);
        store.tasks.clone()
    }

    pub fn create(&self, app: &tauri::AppHandle, draft: &Draft) -> Result<Task, String> {
        let now = now_ms();
        let task = super::create(draft, now)?;
        self.mutate(app, |tasks| {
            if tasks.len() >= super::MAX_TASKS {
                return Err(format!(
                    "at most {} scheduled tasks; delete one before creating another",
                    super::MAX_TASKS
                ));
            }
            if tasks.iter().any(|t| t.id == task.id) {
                return Err("SCHEDULE_ID_COLLISION: task id collision, try again".into());
            }
            tasks.push(task.clone());
            Ok(task)
        })
    }

    pub fn update(&self, app: &tauri::AppHandle, id: &str, draft: &Draft) -> Result<Task, String> {
        let now = now_ms();
        let mut rescope = false;
        let task = self.mutate(app, |tasks| {
            let task = tasks
                .iter_mut()
                .find(|t| t.id == id)
                .ok_or_else(|| "SCHEDULE_NOT_FOUND: no such task".to_string())?;
            let before = (
                task.mode.clone(),
                task.workdir.clone(),
                task.invest_scope.clone(),
            );
            task.update(draft, now)?;
            rescope = before
                != (
                    task.mode.clone(),
                    task.workdir.clone(),
                    task.invest_scope.clone(),
                );
            Ok(task.clone())
        })?;
        // The live session carries the old mode's tools and instructions; the
        // next fire must start one in the new scope.
        if rescope {
            self.forget_session(id);
        }
        Ok(task)
    }

    pub fn delete(&self, app: &tauri::AppHandle, id: &str) -> Result<(), String> {
        self.live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        self.mutate(app, |tasks| {
            let before = tasks.len();
            tasks.retain(|t| t.id != id);
            if tasks.len() == before {
                return Err("SCHEDULE_NOT_FOUND: no such task".into());
            }
            Ok(())
        })
    }

    pub fn pause(&self, app: &tauri::AppHandle, id: &str) -> Result<Task, String> {
        let now = now_ms();
        self.mutate(app, |tasks| {
            let task = tasks
                .iter_mut()
                .find(|t| t.id == id)
                .ok_or_else(|| "SCHEDULE_NOT_FOUND: no such task".to_string())?;
            task.pause(now)?;
            Ok(task.clone())
        })
    }

    pub fn resume(&self, app: &tauri::AppHandle, id: &str) -> Result<Task, String> {
        let now = now_ms();
        self.mutate(app, |tasks| {
            let task = tasks
                .iter_mut()
                .find(|t| t.id == id)
                .ok_or_else(|| "SCHEDULE_NOT_FOUND: no such task".to_string())?;
            task.resume(now)?;
            Ok(task.clone())
        })
    }

    /// Runs a task now without touching its schedule (ZCode's manual-run
    /// contract). Refused while any run of the task is still in flight.
    pub fn run_now(&self, app: &tauri::AppHandle, id: &str) -> Result<(), String> {
        let task = self
            .list()
            .into_iter()
            .find(|t| t.id == id)
            .ok_or_else(|| "SCHEDULE_NOT_FOUND: no such task".to_string())?;
        if task.status == TaskStatus::Completed {
            return Err("SCHEDULE_COMPLETED: the task is complete; edit it before running".into());
        }
        if !self.claim(&task.id) {
            return Err("SCHEDULE_BUSY: the previous run has not finished".into());
        }
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            fire(app, task, Trigger::Manual).await;
        });
        Ok(())
    }

    fn claim(&self, id: &str) -> bool {
        self.in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.to_string())
    }

    fn release(&self, id: &str) {
        self.in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
    }

    fn is_in_flight(&self, id: &str) -> bool {
        self.in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(id)
    }

    /// Called by the tick loop. Collects due tasks and either claims them for
    /// a fire or records the occurrence as skipped when the previous run is
    /// still going.
    fn take_due(&self, app: &tauri::AppHandle) -> Vec<Task> {
        let now = now_ms();
        let mut due = Vec::new();
        let mut store = self.lock();
        self.reload_if_needed(&mut store);
        let mut changed = false;
        for task in store.tasks.iter_mut() {
            if !task.is_due(now) {
                continue;
            }
            if self.is_in_flight(&task.id) {
                // The previous run outlived its interval: drop this
                // occurrence (recorded) instead of stacking a second turn on
                // the same conversation.
                task.finish(
                    Run {
                        id: format!("r{:08x}", rand::random::<u32>()),
                        at: task.next_run_at.unwrap_or(now),
                        trigger: Trigger::Scheduled,
                        status: RunStatus::Skipped,
                        session_id: None,
                        transcript_id: None,
                        error: Some(
                            "the previous run has not finished; this run was skipped".into(),
                        ),
                        duration_ms: None,
                    },
                    now,
                );
                changed = true;
                continue;
            }
            self.claim(&task.id);
            due.push(task.clone());
        }
        if changed {
            let path = schedules_file();
            if let Err(e) = super::save(&path, &store.tasks) {
                eprintln!("[schedule] save skipped runs failed: {e}");
            }
            let tasks = store.tasks.clone();
            drop(store);
            emit_changed(app, &tasks);
        }
        due
    }

    fn finish(&self, app: &tauri::AppHandle, task: &Task, run: Run, manual: bool) {
        let now = now_ms();
        let mut store = self.lock();
        self.reload_if_needed(&mut store);
        if let Some(current) = store.tasks.iter_mut().find(|t| t.id == task.id) {
            if manual {
                current.finish_manual(run.clone(), now);
            } else {
                current.finish(run.clone(), now);
            }
        }
        let path = schedules_file();
        if let Err(e) = super::save(&path, &store.tasks) {
            eprintln!("[schedule] save run failed: {e}");
        }
        let tasks = store.tasks.clone();
        drop(store);
        emit_changed(app, &tasks);
        emit_ran(app, task, &run);
    }

    fn live_session(&self, id: &str) -> Option<String> {
        self.live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .cloned()
    }

    fn remember_session(&self, task: &str, session: &str) {
        self.live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(task.to_string(), session.to_string());
    }

    fn forget_session(&self, task: &str) {
        self.live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(task);
    }
}

/// Spawns the scheduler loop: an immediate catch-up tick (tasks overdue while
/// the app was closed), then one tick every `TICK`.
pub fn start(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tick(&app).await;
            tokio::time::sleep(TICK).await;
        }
    });
}

async fn tick(app: &tauri::AppHandle) {
    let app_handle = app.clone();
    let scheduler = app.state::<AppState>().scheduler.clone();
    let due = scheduler.take_due(&app_handle);
    for task in due {
        let app = app_handle.clone();
        tauri::async_runtime::spawn(async move {
            fire(app, task, Trigger::Scheduled).await;
        });
    }
}

/// Resolves (or starts) the backend session a task runs in and keeps the
/// mapping for the next fire.
async fn session_for(
    app: &tauri::AppHandle,
    task: &Task,
) -> Result<std::sync::Arc<crate::agent::session::Session>, String> {
    let state = app.state::<AppState>();
    let scheduler = state.scheduler.clone();
    if let Some(id) = scheduler.live_session(&task.id) {
        let live = state
            .sessions
            .lock()
            .map_err(|e| e.to_string())?
            .get(&id)
            .cloned();
        if let Some(session) = live {
            return Ok(session);
        }
        scheduler.forget_session(&task.id);
    }
    if task.mode == "coding" && task.workdir.is_none() {
        return Err(
            "INVALID_WORKDIR: coding scheduled tasks need the code project directory to work in"
                .into(),
        );
    }
    let started = start_session(
        app.clone(),
        &state,
        StartSessionRequest {
            study: None,
            fork: None,
            history: None,
            model: None,
            selection: None,
            mode: Some(task.mode.clone()),
            workdir: task.workdir.clone(),
            invest_scope: task.invest_scope.clone(),
            task_list_id: None,
        },
    )
    .await?;
    let id = started
        .get("sessionId")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "SESSION_START_FAILED: no session id returned".to_string())?
        .to_string();
    let session = state
        .sessions
        .lock()
        .map_err(|e| e.to_string())?
        .get(&id)
        .cloned()
        .ok_or_else(|| "SESSION_NOT_FOUND: the new session was not registered".to_string())?;
    scheduler.remember_session(&task.id, &id);
    Ok(session)
}

async fn fire(app: tauri::AppHandle, task: Task, trigger: Trigger) {
    let started = Instant::now();
    let manual = trigger == Trigger::Manual;
    // A scheduled run's history entry belongs to the occurrence that fired;
    // a manual run is an ad-hoc event at the moment it was asked for.
    let at = if manual {
        now_ms()
    } else {
        task.next_run_at.unwrap_or_else(now_ms)
    };
    let state = app.state::<AppState>();
    let scheduler = state.scheduler.clone();
    let session = match session_for(&app, &task).await {
        Ok(session) => session,
        Err(error) => {
            scheduler.release(&task.id);
            scheduler.finish(&app, &task, failed_run(trigger, at, error, started), manual);
            return;
        }
    };
    // The desktop is not writing this conversation; the recorder is.
    session.take_remote_origin();
    let Some(guard) = session.claim_turn() else {
        scheduler.release(&task.id);
        scheduler.finish(
            &app,
            &task,
            failed_run(
                trigger,
                at,
                "SESSION_BUSY: the session is still generating a reply".into(),
                started,
            ),
            manual,
        );
        return;
    };
    let text = format!("Scheduled task \"{}\"\n\n{}", task.title, task.prompt);
    let sid = session.id.clone();
    let record = session.transcript_id().to_string();
    session
        .send_claimed(&text, &text, Vec::new(), "", guard)
        .await;
    scheduler.release(&task.id);
    scheduler.finish(
        &app,
        &task,
        Run {
            id: format!("r{:08x}", rand::random::<u32>()),
            at,
            trigger,
            status: RunStatus::Ok,
            session_id: Some(sid),
            transcript_id: Some(record),
            error: None,
            duration_ms: Some(started.elapsed().as_millis() as u64),
        },
        manual,
    );
}

fn failed_run(trigger: Trigger, at: i64, error: String, started: Instant) -> Run {
    Run {
        id: format!("r{:08x}", rand::random::<u32>()),
        at,
        trigger,
        status: RunStatus::Failed,
        session_id: None,
        transcript_id: None,
        error: Some(error),
        duration_ms: Some(started.elapsed().as_millis() as u64),
    }
}
