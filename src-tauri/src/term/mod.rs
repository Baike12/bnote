//! Integrated terminal sessions for the code pane.
//!
//! The emulation lives in the frontend (xterm.js); this module owns only the
//! real PTY: one shell per session, bytes out, keystrokes in, and its size. A
//! shell must run on a PTY rather than a pipe — job control, line editing and
//! cursor addressing all come from the terminal driver.
//!
//! Output is batched (>= 16 KiB or 8 ms idle) before it crosses the IPC
//! boundary: a single `ls -la` would otherwise turn into one event per 8 KiB
//! read and flood the window. The batching policy is the same, but
//! the payload is base64 instead of text: a terminal stream may cut a UTF-8
//! sequence across two chunks, and xterm reassembles bytes correctly while a
//! trimmed string would lose them.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

/// Chunks accumulated before a flush is forced.
const FLUSH_BYTES: usize = 16 * 1024;
/// How long a pending chunk may wait for more output before it is sent.
const FLUSH_IDLE: Duration = Duration::from_millis(8);
/// Exit polling interval. `Child::kill` needs `&mut self`, so no thread may
/// park inside `wait()` while holding the child lock (a close would deadlock).
const EXIT_POLL: Duration = Duration::from_millis(300);

/// Cleaned-output tail kept per terminal for the agent's `read`. The frontend
/// renders from the event stream itself; this buffer only has to answer "what
/// did the shell print" after the fact, so a 200 KB tail is plenty and the
/// agent truncates further before handing it to the model.
const TAIL_BYTES: usize = 200_000;

const MIN_COLS: u16 = 2;
const MAX_COLS: u16 = 500;
const MIN_ROWS: u16 = 2;
const MAX_ROWS: u16 = 400;

/// What `term_open` hands back: the session id plus the shell name as a title
/// (the frontend numbers the duplicates, see `src/code/term/tabs.ts`).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenReply {
    pub term_id: u64,
    pub title: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TermOutput {
    term_id: u64,
    /// Base64: arbitrary bytes, reassembled by xterm.
    data: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TermExit {
    term_id: u64,
    exit_code: u32,
}

/// The cleaned output stream of one terminal, trimmed to the last
/// [`TAIL_BYTES`]. Offsets are byte offsets into the cleaned stream: `text`
/// holds `[base, total)` and `total - base == text.len()`.
#[derive(Default)]
struct TermLog {
    text: String,
    base: u64,
    total: u64,
}

impl TermLog {
    fn append(&mut self, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        self.text.push_str(chunk);
        self.total += chunk.len() as u64;
        if self.text.len() > TAIL_BYTES {
            let mut cut = self.text.len() - TAIL_BYTES;
            while !self.text.is_char_boundary(cut) {
                cut += 1;
            }
            self.text.drain(..cut);
            self.base += cut as u64;
        }
    }

    /// The text added since `mark`, and the new mark.
    fn read_since(&self, mark: u64) -> (String, u64) {
        if mark >= self.total {
            return (String::new(), self.total);
        }
        let mut start = (mark.max(self.base) - self.base) as usize;
        while start < self.text.len() && !self.text.is_char_boundary(start) {
            start += 1;
        }
        let mut text = self.text[start..].to_string();
        if mark < self.base {
            text.insert_str(0, "…(earlier output dropped)\n");
        }
        (text, self.total)
    }

    /// `read_since` capped at `max_chars`, with the cursor continuing exactly
    /// after the delivered text so a capped page loses nothing.
    fn read_since_page(&self, mark: u64, max_chars: usize) -> (String, u64) {
        if mark >= self.total {
            return (String::new(), self.total);
        }
        let mut start = (mark.max(self.base) - self.base) as usize;
        while start < self.text.len() && !self.text.is_char_boundary(start) {
            start += 1;
        }
        let (body, used) = cap_chars(&self.text[start..], max_chars);
        // A lossy replacement can make the retained text longer than the
        // appended byte count; the cursor stays clamped to `total`.
        let cursor = (self.base + start as u64 + used as u64).min(self.total);
        let text = if mark < self.base {
            format!("…(earlier output dropped)\n{body}")
        } else {
            body
        };
        (text, cursor)
    }
}

/// Caps `text` at `max_chars` and reports the bytes actually delivered.
fn cap_chars(text: &str, max_chars: usize) -> (String, usize) {
    let mut end = 0usize;
    let mut taken = 0usize;
    for (idx, ch) in text.char_indices() {
        if taken >= max_chars {
            end = idx;
            break;
        }
        taken += 1;
        end = idx + ch.len_utf8();
    }
    if end >= text.len() {
        (text.to_string(), text.len())
    } else {
        (
            format!(
                "{}\n…(truncated: call again with the cursor above)",
                &text[..end]
            ),
            end,
        )
    }
}

/// What one terminal has printed so far plus its lifecycle.
#[derive(Default)]
struct TermState {
    running: bool,
    exit_code: Option<u32>,
    log: TermLog,
    notify: Arc<tokio::sync::Notify>,
    /// Fired once, on exit. Taken by an explicit close, so a terminal the
    /// agent (or the panel) stops on purpose does not wake its owner with
    /// "it exited" after the caller already reported that.
    wake: Option<Arc<dyn Fn(u64, u32) + Send + Sync>>,
}

/// One live shell: the PTY pair's master side plus the child process.
pub struct TermSession {
    pub id: u64,
    title: String,
    root: String,
    owner: Option<String>,
    started_at: u64,
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    state: Mutex<TermState>,
}

impl TermSession {
    /// Appends one output chunk to the readable tail. Called by the flusher
    /// thread — the single writer — before the chunk crosses to the window.
    fn ingest(&self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        let cleaned = clean_ansi(&String::from_utf8_lossy(chunk));
        if cleaned.is_empty() {
            return;
        }
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        state.log.append(&cleaned);
        let notify = state.notify.clone();
        drop(state);
        notify.notify_waiters();
    }

    /// Marks the shell exited and fires the completion wake exactly once. The
    /// caller of a deliberate close takes the wake first (see `close_quiet`).
    fn mark_exited(&self, code: u32) -> Option<Arc<dyn Fn(u64, u32) + Send + Sync>> {
        let (notify, wake) = {
            let Ok(mut state) = self.state.lock() else {
                return None;
            };
            if !state.running {
                return None;
            }
            state.running = false;
            state.exit_code = Some(code);
            let notify = state.notify.clone();
            (notify, state.wake.take())
        };
        notify.notify_waiters();
        wake
    }

    /// The cleaned stream from `since` (a previous `read` mark) to the end.
    fn read_since(&self, since: u64) -> Result<(String, u64), String> {
        let state = self.state.lock().map_err(|_| "TERM_POISONED".to_string())?;
        Ok(state.log.read_since(since))
    }

    fn read_page(&self, since: u64, max_chars: usize) -> Result<(String, u64), String> {
        let state = self.state.lock().map_err(|_| "TERM_POISONED".to_string())?;
        Ok(state.log.read_since_page(since, max_chars))
    }

    fn running(&self) -> bool {
        self.state.lock().map(|s| s.running).unwrap_or(false)
    }

    fn exit_code(&self) -> Option<u32> {
        self.state.lock().ok().and_then(|s| s.exit_code)
    }

    fn total_bytes(&self) -> u64 {
        self.state.lock().map(|s| s.log.total).unwrap_or(0)
    }
}

/// One terminal as the agent's `list` action reports it.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TermInfo {
    pub id: u64,
    pub title: String,
    pub owner: Option<String>,
    /// The directory the shell was started in (a live shell's own cwd is not
    /// readable from outside without parsing OSC 7, so this is the spawn root).
    pub cwd: String,
    pub running: bool,
    pub total_bytes: u64,
    pub started_at: u64,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl TermSession {
    fn write(&self, data: &[u8]) -> Result<(), String> {
        let mut writer = self
            .writer
            .lock()
            .map_err(|_| "TERM_POISONED".to_string())?;
        writer
            .write_all(data)
            .and_then(|_| writer.flush())
            .map_err(|e| format!("TERM_WRITE: {e}"))
    }

    fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        let master = self
            .master
            .lock()
            .map_err(|_| "TERM_POISONED".to_string())?;
        master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("TERM_RESIZE: {e}"))
    }
}

/// All live terminals of this app run, keyed by session id.
#[derive(Default)]
pub struct TermManager {
    next_id: AtomicU64,
    sessions: Mutex<HashMap<u64, Arc<TermSession>>>,
}

impl TermManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Spawn a login shell in `root` on a fresh PTY. `owner` is the agent
    /// session that opened it (None for the user's own terminals): the owner
    /// may write to the PTY and is woken when the shell exits.
    pub fn open(
        &self,
        app: &AppHandle,
        root: &str,
        cols: u16,
        rows: u16,
        owner: Option<String>,
    ) -> Result<OpenReply, String> {
        let spawn = spawn_shell(&shell_path(), root, cols, rows)?;
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let session = Arc::new(TermSession {
            id,
            title: spawn.title.clone(),
            root: root.to_string(),
            owner,
            started_at: now_ms(),
            master: Mutex::new(spawn.master),
            writer: Mutex::new(spawn.writer),
            child: Mutex::new(spawn.child),
            state: Mutex::new(TermState {
                running: true,
                ..Default::default()
            }),
        });
        self.sessions
            .lock()
            .map_err(|_| "TERM_POISONED".to_string())?
            .insert(id, Arc::clone(&session));

        spawn_pump(app.clone(), Arc::clone(&session), spawn.reader);
        spawn_exit_watch(app.clone(), session);

        Ok(OpenReply {
            term_id: id,
            title: spawn.title,
        })
    }

    /// Every live terminal, newest first (the agent's `list` action).
    pub fn list(&self) -> Vec<TermInfo> {
        let sessions: Vec<Arc<TermSession>> = self
            .sessions
            .lock()
            .map(|map| map.values().cloned().collect())
            .unwrap_or_default();
        let mut infos: Vec<TermInfo> = sessions
            .into_iter()
            .map(|session| TermInfo {
                id: session.id,
                title: session.title.clone(),
                owner: session.owner.clone(),
                cwd: session.root.clone(),
                running: session.running(),
                total_bytes: session.total_bytes(),
                started_at: session.started_at,
            })
            .collect();
        infos.sort_by(|a, b| b.id.cmp(&a.id));
        infos
    }

    /// Reads the cleaned output added since `mark` (0 = everything kept).
    /// Returns the text and the new mark to pass on the next read.
    pub fn read(&self, id: u64, since: u64) -> Result<(String, u64), String> {
        self.get(id)?.read_since(since)
    }

    /// A capped read that reports the cursor its visible text ends at.
    pub fn read_page(
        &self,
        id: u64,
        since: u64,
        max_chars: usize,
    ) -> Result<(String, u64), String> {
        self.get(id)?.read_page(since, max_chars)
    }

    pub fn is_running(&self, id: u64) -> bool {
        self.sessions
            .lock()
            .ok()
            .and_then(|map| map.get(&id).cloned())
            .map(|session| session.running())
            .unwrap_or(false)
    }

    pub fn owner(&self, id: u64) -> Option<String> {
        self.sessions
            .lock()
            .ok()
            .and_then(|map| map.get(&id).cloned())
            .and_then(|session| session.owner.clone())
    }

    pub fn exit_code(&self, id: u64) -> Option<u32> {
        self.sessions
            .lock()
            .ok()
            .and_then(|map| map.get(&id).cloned())
            .and_then(|session| session.exit_code())
    }

    /// Registers the exit callback. A shell that already exited fires it at
    /// once, so a fast crash cannot slip between `open` and the attach.
    pub fn attach_wake(
        &self,
        id: u64,
        wake: Arc<dyn Fn(u64, u32) + Send + Sync>,
    ) -> Result<(), String> {
        let session = self.get(id)?;
        let immediate = {
            let mut state = session
                .state
                .lock()
                .map_err(|_| "TERM_POISONED".to_string())?;
            if state.running {
                state.wake = Some(wake.clone());
                None
            } else {
                state.exit_code
            }
        };
        if let Some(code) = immediate {
            wake(id, code);
        }
        Ok(())
    }

    /// Blocks until new output after `since` arrives (or `needle` shows up in
    /// it, or the shell exits, or the deadline passes). `None` anchors the
    /// wait at the output end of this call, so output already printed never
    /// satisfies it; an explicit cursor names the read mark the caller has
    /// already seen. Used by `TaskOutput` and the `Terminal` read action so
    /// the agent can wait on a build instead of polling.
    pub async fn wait_until(
        &self,
        id: u64,
        since: Option<u64>,
        needle: Option<&str>,
        timeout: Duration,
    ) {
        let Ok(session) = self.get(id) else {
            return;
        };
        let since = since.unwrap_or_else(|| session.total_bytes());
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let (notify, done) = {
                let Ok(state) = session.state.lock() else {
                    return;
                };
                let done = if !state.running {
                    true
                } else if state.log.total > since {
                    match needle {
                        Some(needle) => state.log.read_since(since).0.contains(needle),
                        None => true,
                    }
                } else {
                    false
                };
                (state.notify.clone(), done)
            };
            if done {
                return;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return;
            }
            let _ = tokio::time::timeout(remaining, notify.notified()).await;
        }
    }

    pub fn write(&self, id: u64, data: &[u8]) -> Result<(), String> {
        self.get(id)?.write(data)
    }

    pub fn resize(&self, id: u64, cols: u16, rows: u16) -> Result<(), String> {
        let (cols, rows) = clamp_size(cols, rows);
        self.get(id)?.resize(cols, rows)
    }

    /// Kill one shell. Returns false when the id is already gone (a repeated
    /// close is not an error). The owner is still woken: from the user's side
    /// a closed terminal is news the waiting turn has to see.
    pub fn close(&self, id: u64) -> bool {
        self.close_inner(id, false)
    }

    /// A close the agent itself requested (`TaskStop`, the `Terminal` close
    /// action): the exit wake is dropped, so stopping a terminal does not wake
    /// the same turn that just reported it stopped.
    pub fn close_quiet(&self, id: u64) -> bool {
        self.close_inner(id, true)
    }

    fn close_inner(&self, id: u64, quiet: bool) -> bool {
        let removed = self
            .sessions
            .lock()
            .ok()
            .and_then(|mut sessions| sessions.remove(&id));
        let Some(session) = removed else {
            return false;
        };
        if quiet {
            if let Ok(mut state) = session.state.lock() {
                state.wake = None;
            }
        }
        if let Ok(mut child) = session.child.lock() {
            if let Err(e) = child.kill() {
                // The shell may have exited on its own a moment ago; log it and
                // let the exit watcher report the code.
                eprintln!("[term] kill {id} failed: {e}");
            }
        }
        true
    }

    pub fn close_all(&self) {
        let sessions = self
            .sessions
            .lock()
            .map(|mut map| std::mem::take(&mut *map))
            .unwrap_or_default();
        for (_, session) in sessions {
            if let Ok(mut child) = session.child.lock() {
                if let Err(e) = child.kill() {
                    eprintln!("[term] kill {} on exit failed: {e}", session.id);
                }
            }
        }
    }

    fn get(&self, id: u64) -> Result<Arc<TermSession>, String> {
        self.sessions
            .lock()
            .map_err(|_| "TERM_POISONED".to_string())?
            .get(&id)
            .cloned()
            .ok_or_else(|| format!("TERM_NOT_FOUND: {id}"))
    }
}

mod ansi;
mod pump;
mod shell;
#[cfg(test)]
mod tests;

use ansi::clean_ansi;
use pump::{spawn_exit_watch, spawn_pump};
use shell::{clamp_size, shell_path, spawn_shell};
