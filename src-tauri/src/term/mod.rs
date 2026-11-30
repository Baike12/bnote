//! Integrated terminal sessions for the code pane.
//!
//! The emulation lives in the frontend (xterm.js); this module owns only the
//! real PTY: one shell per session, bytes out, keystrokes in, and its size. A
//! shell must run on a PTY rather than a pipe — job control, line editing and
//! cursor addressing all come from the terminal driver.
//!
//! Output is batched (>= 16 KiB or 8 ms idle) before it crosses the IPC
//! boundary: a single `ls -la` would otherwise turn into one event per 8 KiB
//! read and flood the window. The batching policy follows `python::runner`, but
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
    /// it, or the shell exits, or the deadline passes). Used by `TaskOutput`
    /// and the `Terminal` read action so the agent can wait on a build instead
    /// of polling.
    pub async fn wait_until(&self, id: u64, since: u64, needle: Option<&str>, timeout: Duration) {
        let Ok(session) = self.get(id) else {
            return;
        };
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

/// The user's shell, falling back to the macOS default.
fn shell_path() -> String {
    std::env::var("SHELL")
        .ok()
        .filter(|s| !s.is_empty() && Path::new(s).is_file())
        .unwrap_or_else(|| "/bin/zsh".to_string())
}

/// Everything one PTY session is made of, before it gets an id.
struct ShellSpawn {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    reader: Box<dyn Read + Send>,
    child: Box<dyn Child + Send + Sync>,
    title: String,
}

/// Allocate the PTY and start the shell on it.
///
/// Split out of `TermManager::open` so the PTY itself can be exercised without
/// a window (`cargo test --lib term::`): that is where the platform risk lives
/// (a login shell, the controlling terminal, the cwd), not in the bookkeeping.
fn spawn_shell(shell: &str, root: &str, cols: u16, rows: u16) -> Result<ShellSpawn, String> {
    let cwd = Path::new(root);
    if !cwd.is_dir() {
        return Err(format!("TERM_CWD: not a directory: {root}"));
    }
    let (cols, rows) = clamp_size(cols, rows);

    let pair = native_pty_system()
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("TERM_OPENPTY: {e}"))?;

    let mut cmd = CommandBuilder::new(shell);
    // A login shell sources .zprofile / .bash_profile, which is where Homebrew
    // and version managers put PATH on macOS. Terminal.app does the same.
    cmd.arg("-l");
    cmd.cwd(cwd);
    // Forward the app's own environment explicitly: the shell must see the same
    // LANG / PATH the app was started with, regardless of what the PTY crate
    // decided to inherit.
    for (key, value) in std::env::vars_os() {
        cmd.env(key, value);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("TERM_SPAWN: {e}"))?;
    // The slave must close in the parent, otherwise the master never reports EOF
    // when the shell exits.
    drop(pair.slave);

    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("TERM_READER: {e}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("TERM_WRITER: {e}"))?;
    let title = Path::new(shell)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("shell")
        .to_string();

    Ok(ShellSpawn {
        master: pair.master,
        writer,
        reader,
        child,
        title,
    })
}

/// Keep the PTY size sane: a bogus grid makes the kernel or the shell reject
/// the ioctl, and 0×0 makes curses programs divide by zero.
fn clamp_size(cols: u16, rows: u16) -> (u16, u16) {
    (
        cols.clamp(MIN_COLS, MAX_COLS),
        rows.clamp(MIN_ROWS, MAX_ROWS),
    )
}

/// Reader thread → channel → throttled flusher. The reader blocks on the PTY
/// (no timeout available on a file descriptor), so the two duties stay on two
/// threads: the flusher is the only one that emits.
fn spawn_pump(app: AppHandle, session: Arc<TermSession>, mut reader: Box<dyn Read + Send>) {
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                // On macOS the master read fails with EIO once the last slave
                // closes; that is the normal end of a session.
                Ok(n) => {
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    std::thread::spawn(move || {
        let mut pending: Vec<u8> = Vec::with_capacity(FLUSH_BYTES);
        loop {
            // Idle: block (no wakeups). Pending: wait briefly so a burst still
            // reaches xterm within a frame.
            let next = if pending.is_empty() {
                rx.recv().map_err(|_| RecvTimeoutError::Disconnected)
            } else {
                rx.recv_timeout(FLUSH_IDLE)
            };
            match next {
                Ok(chunk) => {
                    pending.extend_from_slice(&chunk);
                    if pending.len() >= FLUSH_BYTES {
                        flush(&app, &session, &mut pending);
                    }
                }
                Err(RecvTimeoutError::Timeout) => flush(&app, &session, &mut pending),
                Err(RecvTimeoutError::Disconnected) => {
                    flush(&app, &session, &mut pending);
                    break;
                }
            }
        }
    });
}

fn flush(app: &AppHandle, session: &TermSession, pending: &mut Vec<u8>) {
    if pending.is_empty() {
        return;
    }
    // The readable tail first: the pump is this buffer's single writer, so a
    // reader waiting on it sees each chunk exactly once.
    session.ingest(pending);
    let data = base64::engine::general_purpose::STANDARD.encode(&pending[..]);
    pending.clear();
    // A window that is gone has no terminal to feed; there is nothing to
    // recover, and failing here must not break the pump.
    let _ = app.emit(
        "term-output",
        TermOutput {
            term_id: session.id,
            data,
        },
    );
}

fn spawn_exit_watch(app: AppHandle, session: Arc<TermSession>) {
    std::thread::spawn(move || loop {
        {
            let Ok(mut child) = session.child.lock() else {
                return;
            };
            match child.try_wait() {
                Ok(Some(status)) => {
                    drop(child);
                    let code = status.exit_code();
                    let _ = app.emit(
                        "term-exit",
                        TermExit {
                            term_id: session.id,
                            exit_code: code,
                        },
                    );
                    // Mark first (the readable state and the waiters), then
                    // wake the owning session once.
                    if let Some(wake) = session.mark_exited(code) {
                        wake(session.id, code);
                    }
                    return;
                }
                Ok(None) => {}
                // A child we cannot poll is a child we cannot report; stop
                // watching instead of spinning.
                Err(_) => return,
            }
        }
        std::thread::sleep(EXIT_POLL);
    });
}

/// Strips what a terminal prints for the cursor and the screen, keeping the
/// text: CSI sequences (`ESC [ … final`), OSC titles (`ESC ] … BEL/ST`) and
/// other two-character escapes. Lone `\r` (progress bars rewinding) is turned
/// into a newline; control bytes other than `\n` and `\t` are dropped. This is
/// a reading aid, not a full emulator: xterm still gets the raw bytes.
fn clean_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\x1b' => match chars.next() {
                Some('[') => {
                    // CSI: parameter/intermediate bytes, then one final byte.
                    for c in chars.by_ref() {
                        if ('\x40'..='\x7e').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    // OSC: ended by BEL or ST (ESC \).
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {}
                None => break,
            },
            // CRLF is one line break; a lone CR only rewinds the cursor (a
            // progress bar), which reads as a line break in a log.
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push('\n');
            }
            '\n' => out.push('\n'),
            '\t' => out.push('\t'),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{
        clamp_size, clean_ansi, spawn_shell, TermLog, MAX_COLS, MAX_ROWS, MIN_COLS, MIN_ROWS,
        TAIL_BYTES,
    };
    use std::io::{Read, Write};
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn zero_sized_grids_are_clamped_up() {
        assert_eq!(clamp_size(0, 0), (MIN_COLS, MIN_ROWS));
    }

    #[test]
    fn absurd_grids_are_clamped_down() {
        assert_eq!(clamp_size(65_535, 65_535), (MAX_COLS, MAX_ROWS));
    }

    #[test]
    fn a_normal_grid_passes_through() {
        assert_eq!(clamp_size(80, 24), (80, 24));
    }

    /// The real risk of this feature is the platform part: a login shell on a
    /// freshly allocated PTY, started in the project root, with the app's
    /// environment. Everything above that (ids, batching, events) is bookkeeping.
    /// `/bin/sh` keeps the test fast and free of user dotfiles.
    #[test]
    fn a_shell_runs_on_the_pty_in_the_given_directory() {
        let root = std::env::temp_dir().join(format!("bnote-term-test-{}", std::process::id()));
        std::fs::create_dir_all(&root).expect("create the temp root");
        let root_text = root.to_string_lossy().to_string();

        let spawn = spawn_shell("/bin/sh", &root_text, 80, 24).expect("spawn the shell");
        let crate::term::ShellSpawn {
            master,
            mut writer,
            reader,
            mut child,
            title,
        } = spawn;
        assert_eq!(title, "sh");

        // The master must stay open: dropping it hangs up the session.
        let _master = master;
        writer
            .write_all(b"pwd\necho \"TERM=$TERM\"\nexit\n")
            .expect("write to the shell");
        writer.flush().expect("flush");

        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || {
            let mut reader = reader;
            let mut buf = [0u8; 4096];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if tx.send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        // Bounded: a broken PTY must fail the test, not hang the suite.
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut text = String::new();
        while std::time::Instant::now() < deadline {
            match rx.recv_timeout(Duration::from_millis(500)) {
                Ok(chunk) => text.push_str(&String::from_utf8_lossy(&chunk)),
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            if text.contains(&root_text) && text.contains("TERM=xterm-256color") {
                break;
            }
        }

        let _ = child.kill();
        drop(writer);
        std::fs::remove_dir_all(&root).ok();

        assert!(
            text.contains(&root_text),
            "the shell did not start in {root_text}; output was: {text:?}"
        );
        assert!(
            text.contains("TERM=xterm-256color"),
            "TERM was not forwarded; output was: {text:?}"
        );
    }

    /// A terminal stream is bytes for xterm; what the agent reads is text. The
    /// escape sequences stay out and CRLF must not double every line.
    #[test]
    fn ansi_escapes_are_stripped_and_crlf_is_one_line_break() {
        assert_eq!(clean_ansi("plain\r\nnext\r\n"), "plain\nnext\n");
        assert_eq!(clean_ansi("\x1b[31mred\x1b[0m"), "red");
        assert_eq!(clean_ansi("\x1b]0;title\x07text"), "text");
        assert_eq!(
            clean_ansi("\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\"),
            "link"
        );
        assert_eq!(clean_ansi("a\rb"), "a\nb");
        assert_eq!(clean_ansi("\x07\x00bell"), "bell");
        assert_eq!(clean_ansi("汉\x1b[1m字"), "汉字");
    }

    #[test]
    fn the_readable_tail_keeps_offsets_and_reports_what_was_dropped() {
        let mut log = TermLog::default();
        log.append("first\n");
        let mark = log.total;
        log.append("second\n");
        assert_eq!(log.read_since(mark), ("second\n".to_string(), 13));
        assert_eq!(log.read_since(0), ("first\nsecond\n".to_string(), 13));
        assert_eq!(log.read_since(13).0, "");

        // Over the cap, the old part is gone and the reader is told so; the
        // mark offsets stay absolute.
        let mut big = TermLog::default();
        big.append(&"x".repeat(TAIL_BYTES + 10));
        assert_eq!(big.text.len(), TAIL_BYTES);
        let (text, total) = big.read_since(0);
        assert!(text.starts_with("…(earlier output dropped)"));
        assert_eq!(total, (TAIL_BYTES + 10) as u64);
        assert_eq!(big.read_since(total - 5).0, "x".repeat(5));
    }
}
