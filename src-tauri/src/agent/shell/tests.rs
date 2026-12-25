//! Shell execution tests.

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
        std::future::pending::<()>(),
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
    assert!(out.contains("omitted in the middle"), "{out}");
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
        std::future::pending::<()>(),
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
async fn a_user_message_detaches_the_foreground_command() {
    let dir = temp_dir("preempt");
    let cwd = Arc::new(ShellCwd::new());
    let jobs = JobRegistry::memory();
    let out = run_command(
        "echo started; sleep 5; echo finished",
        None,
        30,
        &cwd,
        &dir,
        &Abort::new(),
        async {
            tokio::time::sleep(Duration::from_millis(100)).await;
        },
        &jobs,
        "test",
        noop_done(),
    )
    .await;
    assert!(!out.ok);
    let id = out
        .background
        .expect("a user message detaches the foreground command");
    assert!(out.text.contains("background task"), "{}", out.text);
    let job = jobs.get(&id).expect("the job is registered");
    assert!(job.is_running(), "the command keeps running");
    assert!(job.background(), "it is listed as a background task");
    job.kill();
    let _ = job.wait_done(Duration::from_secs(3)).await;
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
        std::future::pending::<()>(),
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
        std::future::pending::<()>(),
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
        std::future::pending::<()>(),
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
