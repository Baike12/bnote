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
            JobKind::Shell => "command",
            JobKind::Agent => "subagent",
            JobKind::Terminal => "terminal",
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
    /// Incomplete trailing UTF-8 sequence held for the next chunk: a multibyte
    /// character split across two pipe reads is reassembled, not replaced per
    /// chunk.
    pending: Vec<u8>,
    /// Decoded bytes ever appended to `tail` (trimmed bytes included). The
    /// cursor coordinates of `read_since_page` live in this space.
    total_bytes: u64,
    /// Live blocking readers (`wait_until`). While one waits, `settle` does
    /// not fire the owner wake: the waiter delivers the terminal state in its
    /// tool result instead.
    waiters: usize,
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
    /// Whether this job is a background task (started detached or promoted on
    /// timeout). Older records have no field and read as foreground commands.
    #[serde(default)]
    pub background: bool,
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
    /// A background task; a foreground command is a supervision job only and
    /// must never be listed as one (see `JobRegistry::background_infos`).
    pub background: bool,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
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

mod job;
mod registry;
#[cfg(test)]
mod tests;

pub use registry::JobRegistry;
