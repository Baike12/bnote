//! One registry for every background execution of a session.
//!
//! A job is the single model of work that outlives the call that started it:
//! a shell command (foreground or detached), a subagent run, or an integrated
//! terminal. The registry owns ids, status, the output tail, the cancel
//! handle and the completion notification. A waiter — the foreground bash
//! call, `TaskOutput(block)`, the panel — waits on the same notify, so there
//! is one source of truth for "is it done".
//!
//! Two invariants keep it honest:
//!
//! 1. **One lock owns status and the wake flag.** `finish` and `detach` are
//!    the only transitions, so a completion that lands exactly at the
//!    foreground deadline is reported exactly once (either the waiter reads
//!    the result, or the job becomes a background task and wakes later).
//! 2. **Ids carry a kind prefix and a persisted high-water mark** (`b`/`a`/`t`),
//!    so a restored conversation never addresses a different task with an id
//!    it saw before the restart.
//!
//! Output has two homes: the full stream is appended to `<jobs dir>/<id>.log`
//! (the model can `Read` it), while memory keeps a bounded tail for cheap
//! polling and for the panel.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::Notify;

/// How much output stays in memory (the rest is on disk).
pub const TAIL_CAP: usize = 200_000;
/// A runaway log is cut here and the job is stopped.
pub const MAX_LOG_BYTES: u64 = 100 * 1024 * 1024;
/// The high-water mark file inside a jobs directory.
const HIGH_WATER: &str = ".highwatermark";

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobKind {
    Shell,
    Agent,
    Terminal,
}

impl JobKind {
    pub fn prefix(self) -> &'static str {
        match self {
            JobKind::Shell => "b",
            JobKind::Agent => "a",
            JobKind::Terminal => "t",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            JobKind::Shell => "命令",
            JobKind::Agent => "子代理",
            JobKind::Terminal => "终端",
        }
    }
}

/// The wire shape of a job's state (`status.state` on the front end).
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum JobStatus {
    Running,
    Done {
        ok: bool,
        code: i32,
    },
    /// The user (or the model through `TaskStop`) asked for it to end.
    Stopped,
    /// The process died with the app; a restored session marks it instead of
    /// pretending it still runs.
    Interrupted,
}

impl JobStatus {
    pub fn is_running(&self) -> bool {
        matches!(self, JobStatus::Running)
    }

    pub fn is_terminal(&self) -> bool {
        !self.is_running()
    }
}

/// One background execution.
pub struct Job {
    pub id: String,
    pub kind: JobKind,
    pub label: String,
    pub command: Option<String>,
    pub cwd: Option<String>,
    /// The session that started it: a subagent's jobs die with the subagent.
    pub owner: String,
    pub started_at: u64,
    pub output_file: Option<PathBuf>,
    inner: Mutex<JobInner>,
    notify: Notify,
    /// The completion wake is delivered at most once, and not at all when the
    /// model already read the terminal state through `TaskOutput`.
    notification_pending: AtomicBool,
    /// Set once the job outlives its foreground waiter (or was started detached).
    /// Every live session watching this job (two live sessions of one
    /// conversation share a registry, so the observer slot is a list).
    observers: Mutex<Vec<Arc<dyn Fn(JobSignal) + Send + Sync>>>,
    /// The owner's completion wake (queues a notice or starts a wake turn).
    on_done: Mutex<Option<Arc<dyn Fn(&Job) + Send + Sync>>>,
}

struct JobInner {
    status: JobStatus,
    tail: String,
    total_bytes: u64,
    /// Fire the owner wakeup when the job ends (background / detached jobs).
    wake: bool,
    /// `kill` arrived before the cancel handle was installed.
    stop_requested: bool,
    /// The first `kill` wins; the second is a no-op.
    cancel: Option<Box<dyn FnOnce() + Send + Sync>>,
}

/// What the UI observer receives. The session throttles and forwards these as
/// agent events.
#[derive(Debug, Clone)]
pub enum JobSignal {
    Started {
        id: String,
    },
    /// New output. The signal names the job and its new total rather than
    /// carrying a copy of the tail: the tail can be 200 KB and output arrives
    /// in 8 KB chunks, so copying it per chunk would make a chatty build
    /// quadratic in the tail size. The panel's throttled emitter reads the
    /// tail itself when it decides to send one (see `Session::observe_jobs`).
    Output {
        id: String,
        total: u64,
    },
    Changed {
        id: String,
    },
}

/// One persisted job record (`<jobs dir>/<id>.json`).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRecord {
    pub id: String,
    pub kind: JobKind,
    pub label: String,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub owner: String,
    pub started_at: u64,
    pub status: JobStatus,
    #[serde(default)]
    pub output_file: Option<String>,
}

/// The snapshot the panel and `TaskOutput` list.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobInfo {
    pub id: String,
    pub kind: JobKind,
    pub label: String,
    pub status: JobStatus,
    pub started_at: u64,
    pub total_bytes: u64,
    /// Last 512 characters: enough for a row, not a payload.
    pub tail: String,
    pub output_file: Option<String>,
    pub owner: String,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl Job {
    fn new(
        id: String,
        kind: JobKind,
        label: String,
        command: Option<String>,
        cwd: Option<String>,
        owner: String,
        wake: bool,
        output_file: Option<PathBuf>,
    ) -> Arc<Job> {
        Arc::new(Job {
            id,
            kind,
            label,
            command,
            cwd,
            owner,
            started_at: now_ms(),
            output_file,
            inner: Mutex::new(JobInner {
                status: JobStatus::Running,
                tail: String::new(),
                total_bytes: 0,
                wake,
                stop_requested: false,
                cancel: None,
            }),
            notify: Notify::new(),
            notification_pending: AtomicBool::new(wake),
            observers: Mutex::new(Vec::new()),
            on_done: Mutex::new(None),
        })
    }

    fn from_record(record: &JobRecord) -> Arc<Job> {
        let job = Job::new(
            record.id.clone(),
            record.kind,
            record.label.clone(),
            record.command.clone(),
            record.cwd.clone(),
            record.owner.clone(),
            false,
            record.output_file.as_ref().map(PathBuf::from),
        );
        if let Ok(mut inner) = job.inner.lock() {
            inner.status = record.status.clone();
        }
        job
    }

    pub fn status(&self) -> JobStatus {
        self.inner
            .lock()
            .map(|g| g.status.clone())
            .unwrap_or(JobStatus::Interrupted)
    }

    pub fn is_running(&self) -> bool {
        self.status().is_running()
    }

    pub fn tail(&self) -> String {
        self.inner
            .lock()
            .map(|g| g.tail.clone())
            .unwrap_or_default()
    }

    pub fn total_bytes(&self) -> u64 {
        self.inner.lock().map(|g| g.total_bytes).unwrap_or(0)
    }

    /// The cursor to pass to `read_since`: everything appended so far.
    pub fn mark(&self) -> u64 {
        self.total_bytes()
    }

    /// Output appended after `mark`. Returns an empty string when nothing new
    /// arrived; prefixes an omission note only when part of the requested
    /// window has already left the retained tail.
    pub fn read_since(&self, mark: u64) -> String {
        let Ok(inner) = self.inner.lock() else {
            return String::new();
        };
        let total = inner.total_bytes;
        let tail_len = inner.tail.len() as u64;
        let base = total - tail_len;
        if mark >= total {
            return String::new();
        }
        let from = mark.max(base);
        let mut start = (from - base) as usize;
        while start < inner.tail.len() && !inner.tail.is_char_boundary(start) {
            start += 1;
        }
        let text = &inner.tail[start..];
        if mark < base {
            format!("…[earlier output omitted; read the log for the rest]\n{text}")
        } else {
            text.to_string()
        }
    }

    /// Appends one chunk. Safe to call from any thread; the observer runs
    /// outside the lock.
    pub fn push(&self, bytes: &[u8]) {
        let chunk = String::from_utf8_lossy(bytes);
        let total = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            inner.total_bytes += bytes.len() as u64;
            inner.tail.push_str(&chunk);
            if inner.tail.len() > TAIL_CAP {
                let mut cut = inner.tail.len() - TAIL_CAP;
                while cut < inner.tail.len() && !inner.tail.is_char_boundary(cut) {
                    cut += 1;
                }
                inner.tail.drain(..cut);
            }
            inner.total_bytes
        };
        self.notify.notify_waiters();
        let observers = self.observers.lock().map(|g| g.clone()).unwrap_or_default();
        for observer in observers {
            observer(JobSignal::Output {
                id: self.id.clone(),
                total,
            });
        }
    }

    /// Appends text that did not come from a process (a subagent's report).
    pub fn push_text(&self, text: &str) {
        self.push(text.as_bytes());
    }

    /// Installs the cancel handle. The closure kills the process/terminal; the
    /// supervisor reports the final status. A kill that arrived first is
    /// honoured at once, so the handle can never be lost to the install race.
    pub fn set_cancel(&self, cancel: Box<dyn FnOnce() + Send + Sync>) {
        let mut pending = Some(cancel);
        let run_now = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            if !inner.status.is_running() {
                return;
            }
            if inner.stop_requested {
                true
            } else {
                inner.cancel = pending.take();
                false
            }
        };
        if run_now {
            if let Some(cancel) = pending {
                cancel();
            }
        }
    }

    /// Requests cancellation. A second call is a no-op (the handle was taken).
    pub fn kill(&self) {
        let mut inner = match self.inner.lock() {
            Ok(inner) => inner,
            Err(_) => return,
        };
        if !inner.status.is_running() {
            return;
        }
        if let Some(cancel) = inner.cancel.take() {
            drop(inner);
            cancel();
        } else {
            inner.stop_requested = true;
        }
    }

    /// Registers the owner wakeup. A job that already finished with its wake
    /// still pending fires immediately, so a fast command cannot outrun the
    /// callback installation.
    pub fn set_on_done(&self, callback: Arc<dyn Fn(&Job) + Send + Sync>) {
        if let Ok(mut slot) = self.on_done.lock() {
            *slot = Some(callback);
        }
        let finished = !self.is_running();
        if finished && self.notification_pending.load(Ordering::SeqCst) {
            self.fire_wake();
        }
    }

    fn fire_wake(&self) {
        if !self.claim_notification() {
            return;
        }
        let callback = self.on_done.lock().ok().and_then(|g| g.clone());
        if let Some(callback) = callback {
            callback(self);
        }
    }

    /// Removes whole lines starting with `prefix` (the cwd sentinel) from the
    /// retained tail.
    pub fn strip_lines_with_prefix(&self, prefix: &str) {
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        if !inner.tail.contains(prefix) {
            return;
        }
        let cleaned: String = inner
            .tail
            .lines()
            .filter(|line| !line.starts_with(prefix))
            .collect::<Vec<_>>()
            .join("\n");
        inner.tail = if cleaned.is_empty() {
            String::new()
        } else {
            format!("{cleaned}\n")
        };
    }

    /// The foreground waiter gave up: the job becomes a background task and its
    /// completion will wake the session. Returns false when it finished in the
    /// race window — the caller must read the result instead of reporting a
    /// timeout, so no output is lost.
    pub fn detach(&self) -> bool {
        if let Ok(mut inner) = self.inner.lock() {
            // Already detached (or started detached): a second detach must not
            // hand out a second completion.
            if !inner.status.is_running() || inner.wake {
                return false;
            }
            inner.wake = true;
            self.notification_pending.store(true, Ordering::SeqCst);
            return true;
        }
        false
    }

    /// Claims the right to wake the session for this completion. `TaskOutput`
    /// claims it when the model already read the terminal state, so the model
    /// is not told twice.
    pub fn claim_notification(&self) -> bool {
        self.notification_pending
            .compare_exchange(true, false, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    /// The state transition. Returns whether the owner wake must fire. Waiters
    /// (`wait_done` / `wait_until`) are woken here — a completion that only set
    /// the status left them waiting for their full timeout.
    fn settle(&self, status: JobStatus) -> bool {
        let wake = {
            let Ok(mut inner) = self.inner.lock() else {
                return false;
            };
            if !inner.status.is_running() {
                return false;
            }
            inner.status = status;
            inner.cancel = None;
            inner.wake
        };
        self.notify.notify_waiters();
        wake
    }

    /// Waits until the job stops being running (or the timeout elapses).
    pub async fn wait_done(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            let notified = self.notify.notified();
            if !self.is_running() {
                return true;
            }
            if tokio::time::timeout(deadline.saturating_duration_since(Instant::now()), notified)
                .await
                .is_err()
            {
                return !self.is_running();
            }
        }
    }

    /// Waits until the job ends, the needle shows up in output after `mark`, or
    /// the timeout elapses. A `None` needle waits for the end only.
    pub async fn wait_until(&self, mark: u64, needle: Option<&str>, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        loop {
            let notified = self.notify.notified();
            if !self.is_running() {
                return;
            }
            if let Some(needle) = needle {
                if !needle.is_empty() && self.read_since(mark).contains(needle) {
                    return;
                }
            }
            if tokio::time::timeout(deadline.saturating_duration_since(Instant::now()), notified)
                .await
                .is_err()
            {
                return;
            }
        }
    }

    fn attach_observer(&self, observer: Arc<dyn Fn(JobSignal) + Send + Sync>) {
        if let Ok(mut list) = self.observers.lock() {
            if !list.iter().any(|existing| Arc::ptr_eq(existing, &observer)) {
                list.push(observer);
            }
        }
    }

    pub fn info(&self, tail_chars: usize) -> JobInfo {
        let (status, total, mut tail) = {
            let inner = self.inner.lock();
            match inner {
                Ok(g) => (g.status.clone(), g.total_bytes, g.tail.clone()),
                Err(_) => (JobStatus::Interrupted, 0, String::new()),
            }
        };
        if tail.chars().count() > tail_chars {
            let skip = tail.chars().count() - tail_chars;
            let cut = tail
                .char_indices()
                .nth(skip)
                .map(|(i, _)| i)
                .unwrap_or(tail.len());
            tail = tail[cut..].to_string();
        }
        JobInfo {
            id: self.id.clone(),
            kind: self.kind,
            label: self.label.clone(),
            status,
            started_at: self.started_at,
            total_bytes: total,
            tail,
            output_file: self
                .output_file
                .as_ref()
                .map(|p| p.to_string_lossy().to_string()),
            owner: self.owner.clone(),
        }
    }

    fn record(&self) -> JobRecord {
        JobRecord {
            id: self.id.clone(),
            kind: self.kind,
            label: self.label.clone(),
            command: self.command.clone(),
            cwd: self.cwd.clone(),
            owner: self.owner.clone(),
            started_at: self.started_at,
            status: self.status(),
            output_file: self
                .output_file
                .as_ref()
                .map(|p| p.to_string_lossy().to_string()),
        }
    }
}

/// All jobs of one session, keyed by id. A subagent shares its parent's
/// registry (ids stay unique; the parent can list the child's work), and the
/// child's jobs are killed when the child ends.
#[derive(Default)]
pub struct JobRegistry {
    next: AtomicU64,
    jobs: Mutex<HashMap<String, Arc<Job>>>,
    dir: Option<PathBuf>,
    observers: Mutex<Vec<Arc<dyn Fn(JobSignal) + Send + Sync>>>,
}

impl JobRegistry {
    /// A registry with no disk footprint (tests, helper sessions).
    pub fn memory() -> Arc<JobRegistry> {
        Arc::new(JobRegistry::default())
    }

    /// A registry backed by `<dir>/<id>.json` + `<id>.log`. Records left by a
    /// previous process are loaded with `Interrupted`, so a restore never
    /// believes a dead job is still running, and the high-water mark keeps new
    /// ids from colliding with any the conversation already saw.
    pub fn persisted(dir: PathBuf) -> Arc<JobRegistry> {
        let mut next = 0u64;
        if let Ok(raw) = std::fs::read_to_string(dir.join(HIGH_WATER)) {
            next = raw.trim().parse::<u64>().unwrap_or(0);
        }
        let mut registry = JobRegistry {
            next: AtomicU64::new(next),
            jobs: Mutex::new(HashMap::new()),
            dir: Some(dir.clone()),
            observers: Mutex::new(Vec::new()),
        };
        registry.load_records();
        Arc::new(registry)
    }

    fn load_records(&mut self) {
        let Some(dir) = self.dir.clone() else {
            return;
        };
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return;
        };
        let mut max = self.next.load(Ordering::SeqCst);
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Ok(raw) = std::fs::read_to_string(&path) else {
                continue;
            };
            let Ok(mut record) = serde_json::from_str::<JobRecord>(&raw) else {
                continue;
            };
            if let Some(n) = record.id.get(1..).and_then(|s| s.parse::<u64>().ok()) {
                max = max.max(n);
            }
            if record.status.is_running() {
                record.status = JobStatus::Interrupted;
                let _ = write_json(&path, &record);
            }
            if let Ok(mut map) = self.jobs.lock() {
                map.insert(record.id.clone(), Job::from_record(&record));
            }
        }
        self.next.store(max, Ordering::SeqCst);
    }

    /// The observer receives output/change signals (the session forwards them
    /// to the panel). Set once, after the first session exists.
    pub fn observe(&self, observer: Arc<dyn Fn(JobSignal) + Send + Sync>) {
        if let Ok(mut list) = self.observers.lock() {
            if !list.iter().any(|existing| Arc::ptr_eq(existing, &observer)) {
                list.push(observer.clone());
            }
        }
        if let Ok(map) = self.jobs.lock() {
            for job in map.values() {
                job.attach_observer(observer.clone());
            }
        }
    }

    pub fn dir(&self) -> Option<&Path> {
        self.dir.as_deref()
    }

    /// Creates and registers a job. `wake` = its completion wakes the owner.
    pub fn new_job(
        &self,
        kind: JobKind,
        label: impl Into<String>,
        command: Option<String>,
        cwd: Option<String>,
        owner: impl Into<String>,
        wake: bool,
    ) -> Arc<Job> {
        let n = self.next.fetch_add(1, Ordering::SeqCst) + 1;
        let id = format!("{}{}", kind.prefix(), n);
        let output_file = match &self.dir {
            Some(dir) => {
                let _ = std::fs::create_dir_all(dir);
                Some(dir.join(format!("{id}.log")))
            }
            None => None,
        };
        let job = Job::new(
            id,
            kind,
            label.into(),
            command,
            cwd,
            owner.into(),
            wake,
            output_file,
        );
        let observers = self.observers.lock().map(|g| g.clone()).unwrap_or_default();
        for observer in &observers {
            job.attach_observer(observer.clone());
            observer(JobSignal::Started { id: job.id.clone() });
        }
        if let Ok(mut map) = self.jobs.lock() {
            map.insert(job.id.clone(), job.clone());
        }
        self.persist(&job);
        self.write_highwater();
        job
    }

    pub fn get(&self, id: &str) -> Option<Arc<Job>> {
        self.jobs.lock().ok().and_then(|g| g.get(id).cloned())
    }

    pub fn list(&self) -> Vec<Arc<Job>> {
        let mut jobs: Vec<Arc<Job>> = self
            .jobs
            .lock()
            .map(|g| g.values().cloned().collect())
            .unwrap_or_default();
        jobs.sort_by(|a, b| a.started_at.cmp(&b.started_at).then(a.id.cmp(&b.id)));
        jobs
    }

    /// Jobs loaded from a previous process (already marked `Interrupted`).
    pub fn interrupted(&self) -> Vec<Arc<Job>> {
        self.list()
            .into_iter()
            .filter(|j| j.status() == JobStatus::Interrupted)
            .collect()
    }

    pub fn infos(&self, tail_chars: usize) -> Vec<JobInfo> {
        self.list().iter().map(|j| j.info(tail_chars)).collect()
    }

    /// Reports a terminal state exactly once and persists it. Returns whether
    /// the owner wake fired.
    pub fn finish(&self, job: &Job, status: JobStatus) -> bool {
        let wake = job.settle(status);
        self.persist(job);
        let observers = self.observers.lock().map(|g| g.clone()).unwrap_or_default();
        for observer in observers {
            observer(JobSignal::Changed { id: job.id.clone() });
        }
        if wake {
            job.fire_wake();
        }
        wake
    }

    /// Kills every running job of `owner` (a subagent's jobs die with it).
    pub fn kill_owner(&self, owner: &str) {
        for job in self.list() {
            if job.owner == owner && job.is_running() {
                job.kill();
            }
        }
    }

    pub fn kill_all(&self) {
        for job in self.list() {
            if job.is_running() {
                job.kill();
            }
        }
    }

    fn write_highwater(&self) {
        if let Some(dir) = &self.dir {
            let _ = std::fs::create_dir_all(dir);
            let _ = std::fs::write(
                dir.join(HIGH_WATER),
                self.next.load(Ordering::SeqCst).to_string(),
            );
        }
    }

    fn persist(&self, job: &Job) {
        let Some(dir) = &self.dir else {
            return;
        };
        if std::fs::create_dir_all(dir).is_err() {
            return;
        }
        let path = dir.join(format!("{}.json", job.id));
        let _ = write_json(&path, &job.record());
    }
}

/// Writes JSON through a sibling temp file + rename: a crash mid-write must
/// not leave a half record the loader then reports as corrupt.
fn write_json(path: &Path, value: &impl serde::Serialize) -> std::io::Result<()> {
    let json = serde_json::to_string_pretty(value).map_err(std::io::Error::other)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)?;
    std::fs::rename(&tmp, path)
}

/// Is `id` a job id of this kind shape (`b12`, `a3`, `t4`)? Legacy numeric ids
/// from older transcripts are mapped to shell jobs by the caller.
pub fn is_job_id(id: &str) -> bool {
    let mut chars = id.chars();
    let Some(prefix) = chars.next() else {
        return false;
    };
    matches!(prefix, 'b' | 'a' | 't') && chars.next().is_some_and(|c| c.is_ascii_digit())
}

/// Normalizes a tool-supplied id: a bare number is a legacy shell task id.
pub fn normalize_id(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    if is_job_id(raw) {
        return Some(raw.to_string());
    }
    if raw.chars().all(|c| c.is_ascii_digit()) {
        return Some(format!("b{raw}"));
    }
    Some(raw.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "bnote-jobs-{}-{}-{}",
            tag,
            std::process::id(),
            unique
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[tokio::test]
    async fn a_detached_job_reports_its_completion_once() {
        let registry = JobRegistry::memory();
        let job = registry.new_job(JobKind::Shell, "cmd", None, None, "s1", false);
        assert!(job.detach(), "a running job can be detached");
        assert!(!job.detach(), "the second detach is a no-op");
        assert!(job.claim_notification());
        assert!(
            !job.claim_notification(),
            "the completion wake is delivered once"
        );
        job.push(b"hello");
        assert!(registry.finish(&job, JobStatus::Done { ok: true, code: 0 }));
        assert_eq!(job.status(), JobStatus::Done { ok: true, code: 0 });
        assert!(!registry.finish(&job, JobStatus::Stopped));
    }

    #[tokio::test]
    async fn a_finish_in_the_detach_window_is_not_lost() {
        let registry = JobRegistry::memory();
        let job = registry.new_job(JobKind::Shell, "cmd", None, None, "s1", false);
        registry.finish(&job, JobStatus::Done { ok: true, code: 0 });
        assert!(
            !job.detach(),
            "a finished job must not become a background task"
        );
    }

    #[test]
    fn ids_are_prefixed_and_never_reused_after_a_reload() {
        let dir = temp_dir("ids");
        {
            let registry = JobRegistry::persisted(dir.clone());
            let a = registry.new_job(JobKind::Shell, "one", None, None, "s1", false);
            let b = registry.new_job(JobKind::Agent, "two", None, None, "s1", false);
            assert_eq!(a.id, "b1");
            assert_eq!(b.id, "a2");
            registry.finish(&a, JobStatus::Done { ok: true, code: 0 });
        }
        let registry = JobRegistry::persisted(dir.clone());
        let c = registry.new_job(JobKind::Shell, "three", None, None, "s1", false);
        assert_eq!(c.id, "b3", "the high-water mark survives the reload");
        assert_eq!(
            registry.interrupted().len(),
            1,
            "a running job from the previous process is reported as interrupted"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn output_read_since_returns_only_the_new_part() {
        let registry = JobRegistry::memory();
        let job = registry.new_job(JobKind::Shell, "cmd", None, None, "s1", false);
        job.push(b"first\n");
        let mark = job.mark();
        job.push(b"second\n");
        assert_eq!(job.read_since(mark), "second\n");
        assert_eq!(job.read_since(0), "first\nsecond\n");
    }

    #[test]
    fn normalize_accepts_legacy_numeric_ids() {
        assert_eq!(normalize_id("3"), Some("b3".into()));
        assert_eq!(normalize_id("b3"), Some("b3".into()));
        assert_eq!(normalize_id("a-1"), Some("a-1".into()));
        assert_eq!(normalize_id("  "), None);
    }
}
