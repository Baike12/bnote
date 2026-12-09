//! The bash tool's execution model.
//!
//! Every command is a [`Job`](super::jobs::Job): the process is supervised
//! once, output is captured once, and the only difference between a foreground
//! call and a background task is who waits. A foreground call waits for the
//! job with its timeout; when the timeout elapses the job is **detached**, not
//! killed, and becomes a background task whose completion wakes the session.
//! That is one execution path instead of two copies of process management, and
//! it means a long build or a dev server never loses its output to a timeout.
//!
//! The command still runs in a fresh `sh` per call (job control and timeouts
//! stay trivially safe) with a persisted working directory: the script `cd`s to
//! the remembered directory and prints the resulting directory through a
//! per-call sentinel, so `cd` survives across calls without a shared shell.
//!
//! Background jobs run in their own process group; stopping one kills the
//! group, so a pipeline's children cannot outlive the shell that started them.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::sync::oneshot;

use super::cancel::Abort;
use super::jobs::{Job, JobRegistry, JobStatus, MAX_LOG_BYTES};

/// Default / max foreground timeout (seconds).
pub const DEFAULT_TIMEOUT_SECS: u64 = 120;
pub const MAX_TIMEOUT_SECS: u64 = 600;

/// One session's remembered bash working directory. `None` = not yet resolved
/// (the next command anchors at the session's default directory).
#[derive(Default)]
pub struct ShellCwd(std::sync::Mutex<Option<PathBuf>>);

impl ShellCwd {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn current(&self, default_dir: &Path) -> PathBuf {
        self.0
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .unwrap_or_else(|| default_dir.to_path_buf())
    }

    fn set(&self, p: PathBuf) {
        if let Ok(mut slot) = self.0.lock() {
            *slot = Some(p);
        }
    }

    /// Back to "anchor at the default directory next time" (a failed cd).
    pub(crate) fn reset(&self) {
        if let Ok(mut slot) = self.0.lock() {
            *slot = None;
        }
    }
}

fn shell_quote(path: &Path) -> String {
    format!("'{}'", path.display().to_string().replace('\'', "'\\''"))
}

/// A no-op completion callback for callers that only want the foreground
/// result (tests, helper sessions).
pub fn noop_done() -> Arc<dyn Fn(&Job) + Send + Sync> {
    Arc::new(|_| {})
}

/// The result of one foreground `Bash` call.
pub struct ShellRun {
    pub ok: bool,
    pub text: String,
    /// Set when the call outlived its timeout: the command keeps running as
    /// this background task.
    pub background: Option<String>,
}

/// How a job's output line is turned back into a working directory.
struct MarkerCapture {
    marker: String,
    cwd: Arc<ShellCwd>,
}

/// Spawns a supervised job. `detached` = the job's completion wakes the owner
/// even if no foreground caller ever waits on it.
fn spawn_supervised(
    jobs: &Arc<JobRegistry>,
    owner: &str,
    command: String,
    label: Option<&str>,
    cwd: PathBuf,
    marker: Option<MarkerCapture>,
    detached: bool,
) -> Result<Arc<Job>, String> {
    // The remembered directory can be deleted between two calls. Spawning into
    // it would fail before the sentinel ever runs, leaving the anchor stuck on
    // a path that no longer exists; reset it here instead.
    if !cwd.is_dir() {
        if let Some(capture) = &marker {
            capture.cwd.reset();
        }
        return Err(format!(
            "working directory no longer exists: {}",
            cwd.display()
        ));
    }
    let label = job_label(&command, label);
    let script = match &marker {
        Some(capture) => format!(
            "__bnote_anchor={0}\ncd \"$__bnote_anchor\" || {{ printf '{1}\\n'; exit 97; }}\n{2}\n__bnote_ec=$?\nprintf '{3}%s\\n' \"$PWD\"\nexit $__bnote_ec\n",
            shell_quote(&cwd),
            capture.marker,
            command,
            capture.marker,
        ),
        None => format!("cd {} || exit 97\n{}\nexit $?\n", shell_quote(&cwd), command),
    };
    let job = jobs.new_job(
        super::jobs::JobKind::Shell,
        label,
        Some(command),
        Some(cwd.to_string_lossy().to_string()),
        owner,
        detached,
    );

    let mut cmd = tokio::process::Command::new("sh");
    cmd.arg("-c")
        .arg(&script)
        .current_dir(&cwd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    {
        // Its own process group: stopping the job kills the pipeline, not just
        // the shell wrapper that spawned it.
        cmd.process_group(0);
    }
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            job.push(format!("spawn failed: {e}").as_bytes());
            jobs.finish(
                &job,
                JobStatus::Done {
                    ok: false,
                    code: -1,
                },
            );
            return Err(format!("spawn failed: {}", e));
        }
    };
    let pid = child.id();
    let (kill_tx, mut kill_rx) = oneshot::channel();
    job.set_cancel(Box::new(move || {
        #[cfg(unix)]
        if let Some(pid) = pid {
            // Negative pid = the whole process group.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
        let _ = kill_tx.send(());
    }));

    let (Some(mut stdout), Some(mut stderr)) = (child.stdout.take(), child.stderr.take()) else {
        job.push(b"spawn produced no pipes");
        jobs.finish(
            &job,
            JobStatus::Done {
                ok: false,
                code: -1,
            },
        );
        return Err("spawn produced no pipes".into());
    };

    let registry = jobs.clone();
    let job_for_task = job.clone();
    tauri::async_runtime::spawn(async move {
        let mut log = job_for_task.output_file.as_ref().and_then(|path| {
            std::fs::OpenOptions::new()
                .create(true)
                .truncate(true)
                .write(true)
                .open(path)
                .ok()
        });
        let mut logged: u64 = 0;
        let mut out_buf = [0u8; 8192];
        let mut err_buf = [0u8; 8192];
        let mut stdout_open = true;
        let mut stderr_open = true;
        let mut killed = false;
        while stdout_open || stderr_open {
            tokio::select! {
                _ = &mut kill_rx, if !killed => {
                    killed = true;
                    kill_group(child.id());
                    let _ = child.kill().await;
                }
                n = stdout.read(&mut out_buf), if stdout_open => {
                    match n {
                        Ok(0) | Err(_) => stdout_open = false,
                        Ok(n) => {
                            logged = append_log(&mut log, logged, &out_buf[..n]);
                            job_for_task.push(&out_buf[..n]);
                        }
                    }
                }
                n = stderr.read(&mut err_buf), if stderr_open => {
                    match n {
                        Ok(0) | Err(_) => stderr_open = false,
                        Ok(n) => {
                            logged = append_log(&mut log, logged, &err_buf[..n]);
                            job_for_task.push(&err_buf[..n]);
                        }
                    }
                }
            }
            if logged >= MAX_LOG_BYTES && !killed {
                killed = true;
                kill_group(child.id());
                let _ = child.kill().await;
                job_for_task.push(b"\n[output limit reached; job stopped]\n");
            }
        }
        let status = child.wait().await;
        let (ok, code) = match status {
            Ok(st) => (st.success(), st.code().unwrap_or(-1)),
            Err(_) => (false, -1),
        };
        if let Some(capture) = marker {
            capture_cwd(&job_for_task, &capture);
        }
        let final_status = if killed {
            JobStatus::Stopped
        } else {
            JobStatus::Done { ok, code }
        };
        registry.finish(&job_for_task, final_status);
    });

    Ok(job)
}

fn kill_group(pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(pid) = pid {
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
}

fn append_log(log: &mut Option<std::fs::File>, logged: u64, bytes: &[u8]) -> u64 {
    use std::io::Write;
    if logged >= MAX_LOG_BYTES {
        return logged;
    }
    if let Some(file) = log.as_mut() {
        let take = (MAX_LOG_BYTES - logged).min(bytes.len() as u64) as usize;
        if let Err(e) = file.write_all(&bytes[..take]) {
            eprintln!("[bnote] job log write: {e}");
            *log = None;
            return logged;
        }
        return logged + take as u64;
    }
    logged
}

/// Splits the sentinel line out of the output, remembers the resulting
/// directory, and leaves the model-visible text clean.
fn capture_cwd(job: &Job, capture: &MarkerCapture) {
    let mut new_cwd: Option<PathBuf> = None;
    let mut cd_failed = false;
    for line in job.tail().lines() {
        if let Some(rest) = line.strip_prefix(&capture.marker) {
            let p = rest.trim();
            if p.is_empty() {
                cd_failed = true;
            } else {
                new_cwd = Some(PathBuf::from(p));
            }
        }
    }
    if let Some(p) = new_cwd {
        capture.cwd.set(p);
    } else if cd_failed {
        capture.cwd.reset();
    }
    job.strip_lines_with_prefix(&capture.marker);
}

/// The row the user watches: the model's one-line description when it gave
/// one, else the command's first non-empty line.
fn job_label(command: &str, description: Option<&str>) -> String {
    // One row line: a multi-line description keeps only its first line.
    let source = description
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(|text| {
            text.lines()
                .find(|line| !line.trim().is_empty())
                .unwrap_or(text)
                .trim()
        })
        .map(str::to_string)
        .unwrap_or_else(|| {
            command
                .lines()
                .find(|line| !line.trim().is_empty())
                .map(|line| line.trim().to_string())
                .unwrap_or_else(|| "command".into())
        });
    let mut out: String = source.chars().take(120).collect();
    if source.chars().count() > 120 {
        out.push('…');
    }
    out
}

/// Runs `command` in the session's persistent directory and waits up to
/// `timeout_secs`. On timeout the job is detached and returned as a background
/// task instead of being killed.
pub async fn run_command(
    command: &str,
    label: Option<&str>,
    timeout_secs: u64,
    cwd: &Arc<ShellCwd>,
    default_dir: &Path,
    abort: &Arc<Abort>,
    jobs: &Arc<JobRegistry>,
    owner: &str,
    on_done: Arc<dyn Fn(&Job) + Send + Sync>,
) -> ShellRun {
    let timeout = Duration::from_secs(timeout_secs.clamp(1, MAX_TIMEOUT_SECS));
    // Per-call sentinel: a command that echoes a decoy cannot forge the cwd
    // line.
    let marker = format!(
        "__BNOTE_CWD_{}__",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    let capture = MarkerCapture {
        marker,
        cwd: cwd.clone(),
    };
    let job = match spawn_supervised(
        jobs,
        owner,
        command.to_string(),
        label,
        cwd.current(default_dir),
        Some(capture),
        false,
    ) {
        Ok(job) => job,
        Err(e) => {
            return ShellRun {
                ok: false,
                text: e,
                background: None,
            }
        }
    };
    // A foreground call that times out becomes a background task: the same
    // completion callback a detached task uses must already be installed.
    job.set_on_done(on_done);

    let mut aborted = false;
    let done = tokio::select! {
        done = job.wait_done(timeout) => done,
        _ = abort.wait() => {
            aborted = true;
            job.kill();
            let _ = job.wait_done(Duration::from_secs(3)).await;
            true
        }
    };
    if aborted {
        let tail = job.tail();
        return ShellRun {
            ok: false,
            text: format!("aborted by user\n{}", truncate(&tail, 5_000)),
            background: None,
        };
    }
    if !done {
        if jobs.detach_job(&job) {
            return ShellRun {
                ok: false,
                text: format!(
                    "timeout after {}s; the command is still running as background task {} (read it with TaskOutput)",
                    timeout.as_secs(),
                    job.id
                ),
                background: Some(job.id.clone()),
            };
        }
        // The job finished between the timeout and the detach: fall through and
        // report its real result instead of a timeout.
    }
    match job.status() {
        JobStatus::Done { ok, code } => ShellRun {
            ok,
            text: format!("exit: {}\n{}", code, clipped_tail(&job, 30_000)),
            background: None,
        },
        JobStatus::Stopped => ShellRun {
            ok: false,
            text: format!("stopped\n{}", clipped_tail(&job, 5_000)),
            background: None,
        },
        _ => ShellRun {
            ok: false,
            text: format!(
                "{} is no longer running (interrupted)\n{}",
                job.id,
                clipped_tail(&job, 5_000)
            ),
            background: None,
        },
    }
}

/// The job's retained tail, with both ends kept when it is long, and a pointer
/// to the place the rest lives. A cut always names a reachable source: the log
/// file when there is one, the job's TaskOutput otherwise.
fn clipped_tail(job: &Job, n: usize) -> String {
    let raw = job.tail();
    let (body, cut) = head_tail(&raw, n);
    // The retained tail can itself have dropped earlier bytes.
    if !cut && job.total_bytes() <= raw.len() as u64 {
        return body;
    }
    let source = job
        .output_file
        .as_ref()
        .map(|path| format!("完整输出: {}", path.display()))
        .unwrap_or_else(|| format!("完整输出请用 TaskOutput(task_id: \"{}\")", job.id));
    format!("{body}\n…({source})")
}

/// Starts a command detached from the current turn. Its completion wakes the
/// session through the job's registered callback.
pub fn spawn_background(
    command: String,
    label: Option<&str>,
    cwd: PathBuf,
    jobs: &Arc<JobRegistry>,
    owner: &str,
    on_done: Arc<dyn Fn(&Job) + Send + Sync>,
) -> Result<Arc<Job>, String> {
    let job = spawn_supervised(jobs, owner, command, label, cwd, None, true)?;
    job.set_on_done(on_done);
    Ok(job)
}

/// A long command result keeps both ends: the first lines say what ran, the
/// last lines say how it ended. The middle lives in the job log, whose path
/// the caller appends. `false` means nothing was cut.
fn head_tail(s: &str, n: usize) -> (String, bool) {
    if s.len() <= n {
        return (s.to_string(), false);
    }
    let head_len = (n / 2).min(s.len());
    let mut cut = head_len;
    while cut > 0 && !s.is_char_boundary(cut) {
        cut -= 1;
    }
    let mut start = s.len() - (n - head_len);
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    let omitted = start.saturating_sub(cut);
    (
        format!(
            "{}\n…[中间省略 {} 字节]\n{}",
            &s[..cut],
            omitted,
            &s[start..]
        ),
        true,
    )
}

fn truncate(s: &str, n: usize) -> String {
    head_tail(s, n).0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::jobs::JobRegistry;

    fn temp_dir(tag: &str) -> PathBuf {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "bnote-shell-{}-{}-{}",
            tag,
            std::process::id(),
            unique
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    async fn run(command: &str, timeout: u64, cwd: &Arc<ShellCwd>, dir: &Path) -> ShellRun {
        let jobs = JobRegistry::memory();
        run_command(
            command,
            None,
            timeout,
            cwd,
            dir,
            &Abort::new(),
            &jobs,
            "test",
            noop_done(),
        )
        .await
    }

    #[test]
    fn a_long_output_keeps_both_ends_word_and_marks_the_middle() {
        let text = format!("{}{}{}", "a".repeat(20), "m".repeat(100), "z".repeat(20));
        let (out, cut) = head_tail(&text, 60);
        assert!(cut, "the middle was removed");
        assert!(out.starts_with("aaaaaaaa"));
        assert!(out.ends_with("zzzzzzzz"));
        assert!(out.contains("中间省略"), "{out}");
    }

    #[tokio::test]
    async fn cd_persists_across_calls() {
        let dir = temp_dir("cwd");
        let a = dir.join("a");
        let b = dir.join("b");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        let cwd = Arc::new(ShellCwd::new());
        let out = run("cd ../b", 10, &cwd, &a).await;
        assert!(out.ok, "{}", out.text);
        assert_eq!(cwd.current(&a), b, "cd must be remembered");
        let out = run("pwd", 10, &cwd, &a).await;
        assert!(out.ok, "{}", out.text);
        assert!(
            out.text.contains("/b"),
            "pwd must run in the remembered dir:\n{}",
            out.text
        );
        // The sentinel line never leaks into the model-visible output.
        assert!(!out.text.contains("__BNOTE_CWD_"), "{}", out.text);
    }

    #[tokio::test]
    async fn a_deleted_cwd_resets_to_the_anchor_instead_of_wedging() {
        let dir = temp_dir("gone");
        let a = dir.join("anchor");
        let gone = dir.join("gone");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&gone).unwrap();
        let cwd = Arc::new(ShellCwd::new());
        cwd.set(gone.clone());
        std::fs::remove_dir_all(&gone).unwrap();
        let out = run("echo hi", 10, &cwd, &a).await;
        assert!(!out.ok, "the command must fail when the anchor is gone");
        assert_eq!(cwd.current(&a), a, "a failed cd resets the anchor");
    }

    #[tokio::test]
    async fn a_timeout_detaches_the_command_instead_of_killing_it() {
        let dir = temp_dir("timeout");
        let cwd = Arc::new(ShellCwd::new());
        let jobs = JobRegistry::memory();
        let out = run_command(
            "echo started; sleep 5; echo finished",
            None,
            1,
            &cwd,
            &dir,
            &Abort::new(),
            &jobs,
            "test",
            noop_done(),
        )
        .await;
        assert!(!out.ok);
        let id = out
            .background
            .expect("the command must become a background task");
        assert!(out.text.contains("background task"), "{}", out.text);
        let job = jobs.get(&id).expect("the job is registered");
        assert!(job.is_running(), "the command keeps running");
        job.kill();
        let _ = job.wait_done(Duration::from_secs(3)).await;
        assert_eq!(job.status(), JobStatus::Stopped);
    }

    #[tokio::test]
    async fn a_foreground_command_is_not_a_background_task() {
        let dir = temp_dir("foreground");
        let cwd = Arc::new(ShellCwd::new());
        let jobs = JobRegistry::memory();
        let out = run_command(
            "echo hi",
            None,
            10,
            &cwd,
            &dir,
            &Abort::new(),
            &jobs,
            "test",
            noop_done(),
        )
        .await;
        assert!(out.ok, "{}", out.text);
        assert!(out.background.is_none());
        assert!(
            jobs.background_infos(64).is_empty(),
            "a foreground command belongs to its tool card, not the background table"
        );
        assert_eq!(
            jobs.list().len(),
            1,
            "the registry still supervises every command"
        );
    }

    #[tokio::test]
    async fn abort_kills_the_running_command() {
        let dir = temp_dir("abort");
        let cwd = Arc::new(ShellCwd::new());
        let abort = Abort::new();
        abort.abort();
        let jobs = JobRegistry::memory();
        let out = run_command(
            "sleep 5",
            None,
            30,
            &cwd,
            &dir,
            &abort,
            &jobs,
            "test",
            noop_done(),
        )
        .await;
        assert!(!out.ok);
        assert!(out.text.contains("aborted"), "{}", out.text);
    }

    #[tokio::test]
    async fn abort_that_arrives_while_a_silent_command_runs_still_kills_it() {
        // The stop button's real shape: the user presses it after the command
        // started. A silent command (no output for its whole life) never wakes
        // the reads, so the abort branch must wait on the token rather than on
        // a precondition evaluated once.
        let dir = temp_dir("abort-late");
        let cwd = Arc::new(ShellCwd::new());
        let abort = Abort::new();
        let started = std::time::Instant::now();
        let flag = abort.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            flag.abort();
        });
        let jobs = JobRegistry::memory();
        let out = run_command(
            "sleep 5",
            None,
            30,
            &cwd,
            &dir,
            &abort,
            &jobs,
            "test",
            noop_done(),
        )
        .await;
        assert!(!out.ok, "{}", out.text);
        assert!(out.text.contains("aborted"), "{}", out.text);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "the kill must land right after the abort"
        );
    }

    #[tokio::test]
    async fn stderr_is_captured_with_the_exit_code() {
        let dir = temp_dir("stderr");
        let cwd = Arc::new(ShellCwd::new());
        let out = run("echo out; echo err >&2; exit 1", 10, &cwd, &dir).await;
        assert!(!out.ok);
        assert!(out.text.contains("out"), "{}", out.text);
        assert!(out.text.contains("err"), "{}", out.text);
        assert!(out.text.starts_with("exit: 1"), "{}", out.text);
    }

    #[tokio::test]
    async fn a_background_job_buffers_output_and_finishes() {
        let dir = temp_dir("bg");
        let jobs = JobRegistry::memory();
        let job = spawn_background(
            "echo bg-hello".into(),
            None,
            dir.clone(),
            &jobs,
            "test",
            noop_done(),
        )
        .unwrap();
        assert!(job.wait_done(Duration::from_secs(10)).await);
        assert_eq!(job.status(), JobStatus::Done { ok: true, code: 0 });
        assert!(job.tail().contains("bg-hello"), "{}", job.tail());
    }

    #[tokio::test]
    async fn a_written_log_keeps_the_full_output() {
        let dir = temp_dir("log");
        let jobs = JobRegistry::persisted(dir.join("jobs"));
        let job = spawn_background(
            "printf 'line-one\\nline-two\\n'".into(),
            None,
            dir.clone(),
            &jobs,
            "test",
            noop_done(),
        )
        .unwrap();
        assert!(job.wait_done(Duration::from_secs(10)).await);
        let log = std::fs::read_to_string(job.output_file.as_ref().expect("log path")).unwrap();
        assert!(
            log.contains("line-one") && log.contains("line-two"),
            "{log:?}"
        );
    }
}
