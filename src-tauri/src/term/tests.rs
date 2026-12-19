use super::ansi::clean_ansi;
use super::shell::{clamp_size, spawn_shell, ShellSpawn};
use super::{TermLog, TermManager, TermSession, TermState};
use super::{MAX_COLS, MAX_ROWS, MIN_COLS, MIN_ROWS, TAIL_BYTES};
use std::io::{Read, Write};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// A live session for the manager-level tests.
///
/// The PTY is real (`/bin/sh`, like the platform test above): the session owns
/// trait objects whose implementations live inside `portable_pty`, and the
/// manager logic under test (wake bookkeeping, ordering, clamping) does not
/// depend on what the shell prints. Every test closes its shells, so no child
/// outlives the suite.
fn live_session(
    id: u64,
    root: &std::path::Path,
    owner: Option<&str>,
    started_at: u64,
) -> Arc<TermSession> {
    let spawn = spawn_shell("/bin/sh", &root.to_string_lossy(), 80, 24)
        .expect("spawn a shell for the session");
    // The reader is the pump's side; dropping it closes only this handle.
    drop(spawn.reader);
    Arc::new(TermSession {
        id,
        title: spawn.title,
        root: root.to_string_lossy().to_string(),
        owner: owner.map(str::to_string),
        started_at,
        master: Mutex::new(spawn.master),
        writer: Mutex::new(spawn.writer),
        child: Mutex::new(spawn.child),
        state: Mutex::new(TermState {
            running: true,
            ..Default::default()
        }),
    })
}

fn temp_root(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("bnote-term-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp root");
    dir
}

fn manager_with(sessions: &[Arc<TermSession>]) -> TermManager {
    let manager = TermManager::new();
    {
        let mut map = manager.sessions.lock().expect("sessions lock");
        for session in sessions {
            map.insert(session.id, Arc::clone(session));
        }
    }
    manager
}

/// Recording callback for `attach_wake`; the manager may fire it on the caller
/// thread, so it only touches this vector.
type WakeLog = Arc<Mutex<Vec<(u64, u32)>>>;

fn wake_log() -> (WakeLog, Arc<dyn Fn(u64, u32) + Send + Sync>) {
    let calls: WakeLog = Arc::new(Mutex::new(Vec::new()));
    let recorder = Arc::clone(&calls);
    let wake: Arc<dyn Fn(u64, u32) + Send + Sync> =
        Arc::new(move |id, code| recorder.lock().expect("wake log").push((id, code)));
    (calls, wake)
}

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
    let ShellSpawn {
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

/// A multibyte tail is cut on a character boundary: `String::drain` on a
/// non-boundary offset panics, and terminal output is routinely CJK.
#[test]
fn the_readable_tail_drains_on_a_character_boundary() {
    let mut log = TermLog::default();
    let chunk = "汉".repeat(TAIL_BYTES / 3 + 10);
    log.append(&chunk);
    assert!(log.text.len() <= TAIL_BYTES);
    // 3 bytes per `汉`: a valid cut keeps the whole tail on codepoint starts.
    assert_eq!(log.text.len() % 3, 0);
    assert_eq!(log.total, chunk.len() as u64);
    let (text, total) = log.read_since(0);
    assert!(text.starts_with("…(earlier output dropped)"));
    assert_eq!(total, chunk.len() as u64);
    assert_eq!(log.read_since(total - 3).0, "汉");
}

/// A chunk that ends in the middle of an escape sequence is dropped entirely:
/// the reading aid never prints half of a control sequence as text.
#[test]
fn an_incomplete_escape_at_the_end_of_a_chunk_is_dropped() {
    for input in [
        "\x1b",
        "\x1b[",
        "\x1b[31",
        "\x1b]0;title",
        "\x1b]8;;http://x",
    ] {
        assert_eq!(clean_ansi(input), String::new(), "{input:?}");
    }
    // Text before the truncated sequence is kept.
    assert_eq!(clean_ansi("done\x1b[3"), "done");
}

/// The exit report is the terminal's lifecycle contract: the first report
/// sets the code and flips `running`, and a later report (the close racing the
/// exit watcher) cannot overwrite it or wake the owner a second time.
#[test]
fn an_exit_is_reported_exactly_once_with_its_code() {
    let root = temp_root("exit-once");
    let session = live_session(1, &root, Some("agent-1"), 10);
    assert!(session.running());
    assert!(session.exit_code().is_none());

    assert!(session.mark_exited(3).is_none(), "no wake was registered");
    assert!(!session.running());
    assert_eq!(session.exit_code(), Some(3));

    assert!(
        session.mark_exited(9).is_none(),
        "a second report must be ignored"
    );
    assert_eq!(session.exit_code(), Some(3));

    let manager = manager_with(&[Arc::clone(&session)]);
    manager.close_all();
    std::fs::remove_dir_all(&root).ok();
}

/// The wake fires once when the shell exits, and a shell that already exited
/// fires it at attach time: a fast crash cannot slip between `open` and the
/// owner's attach.
#[test]
fn the_exit_wake_fires_once_and_an_already_exited_shell_reports_at_attach() {
    let root = temp_root("wake");
    let session = live_session(7, &root, Some("agent-7"), 20);
    let (calls, wake) = wake_log();
    let manager = manager_with(&[Arc::clone(&session)]);
    manager
        .attach_wake(7, Arc::clone(&wake))
        .expect("attach to a running shell");
    assert!(calls.lock().expect("calls").is_empty());

    let fired = session.mark_exited(4).expect("the wake is handed out once");
    fired(7, 4);
    assert_eq!(&*calls.lock().expect("calls"), &[(7, 4)]);
    assert!(session.mark_exited(5).is_none(), "never a second wake");

    // A shell that ends before the owner attaches reports immediately.
    let dead = live_session(8, &root, None, 21);
    assert!(dead.mark_exited(6).is_none());
    manager
        .sessions
        .lock()
        .expect("sessions lock")
        .insert(8, Arc::clone(&dead));
    let (calls, wake) = wake_log();
    manager
        .attach_wake(8, Arc::clone(&wake))
        .expect("attach to an exited shell");
    assert_eq!(&*calls.lock().expect("calls"), &[(8, 6)]);

    manager.close_all();
    std::fs::remove_dir_all(&root).ok();
}

/// A deliberate close (`TaskStop`) drops the wake so the turn that stopped the
/// terminal is not woken by its own action; a user close keeps it, because the
/// exit is news a waiting turn has to see.
#[test]
fn a_quiet_close_drops_the_wake_while_a_normal_close_keeps_it() {
    let root = temp_root("close-wake");
    let quiet = live_session(1, &root, Some("agent"), 10);
    let (quiet_calls, quiet_wake) = wake_log();
    let manager = manager_with(&[Arc::clone(&quiet)]);
    manager
        .attach_wake(1, Arc::clone(&quiet_wake))
        .expect("attach");
    assert!(manager.close_quiet(1));
    assert!(quiet.mark_exited(1).is_none(), "the wake was dropped");
    assert!(quiet_calls.lock().expect("calls").is_empty());
    // A repeated quiet close is not an error.
    assert!(!manager.close_quiet(1));

    let normal = live_session(2, &root, None, 11);
    let (normal_calls, normal_wake) = wake_log();
    let manager = manager_with(&[Arc::clone(&normal)]);
    manager
        .attach_wake(2, Arc::clone(&normal_wake))
        .expect("attach");
    assert!(manager.close(2));
    let fired = normal
        .mark_exited(2)
        .expect("a normal close keeps the wake for the exit report");
    fired(2, 2);
    assert_eq!(&*normal_calls.lock().expect("calls"), &[(2, 2)]);

    std::fs::remove_dir_all(&root).ok();
}

/// The agent's `list` answers newest first and carries the spawn facts; close
/// removes a session from every read path.
#[test]
fn listing_is_newest_first_and_closing_removes_every_read_path() {
    let root = temp_root("list");
    let a = live_session(1, &root, None, 100);
    let b = live_session(2, &root, Some("agent-2"), 200);
    let c = live_session(3, &root, Some("agent-3"), 300);
    let manager = manager_with(&[Arc::clone(&a), Arc::clone(&b), Arc::clone(&c)]);

    let infos = manager.list();
    assert_eq!(
        infos.iter().map(|info| info.id).collect::<Vec<_>>(),
        vec![3, 2, 1]
    );
    assert_eq!(infos[0].owner.as_deref(), Some("agent-3"));
    assert_eq!(infos[0].cwd, root.to_string_lossy());
    assert_eq!(infos[0].started_at, 300);
    assert!(infos.iter().all(|info| info.running));
    assert_eq!(manager.owner(2).as_deref(), Some("agent-2"));
    assert_eq!(manager.owner(1), None);

    assert!(manager.close(2));
    assert!(!manager.is_running(2));
    assert_eq!(manager.owner(2), None);
    assert_eq!(manager.exit_code(2), None);
    assert_eq!(manager.list().len(), 2);

    manager.close_all();
    assert!(manager.list().is_empty());
    assert!(!manager.close(1), "already closed");
    assert!(!manager.is_running(1));
    std::fs::remove_dir_all(&root).ok();
}

/// Output reaches the readable tail through the same `ingest` the flusher
/// uses, marks advance exactly once, and an escape-only chunk advances nothing.
#[test]
fn ingesting_output_advances_the_read_mark_exactly_once() {
    let root = temp_root("ingest");
    let session = live_session(1, &root, None, 10);
    let manager = manager_with(&[Arc::clone(&session)]);

    assert_eq!(manager.read(1, 0).expect("read"), (String::new(), 0));
    session.ingest(b"first\n\x1b[31mred\x1b[0m");
    assert_eq!(
        manager.read(1, 0).expect("read all"),
        ("first\nred".to_string(), 9)
    );
    assert_eq!(manager.read(1, 9).expect("nothing new"), (String::new(), 9));
    // Escape-only output has no text: the mark must not move (a reader that
    // got a new mark with no text would still be correct, but the contract is
    // that `total` counts cleaned bytes).
    session.ingest(b"\x1b[0m");
    assert_eq!(
        manager.read(1, 9).expect("still nothing"),
        (String::new(), 9)
    );
    session.ingest(b"");
    assert_eq!(manager.exit_code(1), None);
    assert!(manager.is_running(1));

    manager.close_all();
    std::fs::remove_dir_all(&root).ok();
}

/// A block wait without a cursor anchors at the call: output already in the
/// tail must not release it, while an explicit cursor drains the backlog.
#[tokio::test]
async fn wait_without_a_cursor_ignores_output_already_ingested() {
    let root = temp_root("wait-cursor");
    let session = live_session(1, &root, None, 10);
    let manager = manager_with(&[Arc::clone(&session)]);
    session.ingest(b"old progress\n");

    let waiter = {
        let manager = manager_with(&[Arc::clone(&session)]);
        tokio::spawn(async move {
            manager
                .wait_until(1, None, None, Duration::from_secs(5))
                .await;
        })
    };
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert!(
        !waiter.is_finished(),
        "output printed before the call must not release the wait"
    );
    session.ingest(b"new progress\n");
    tokio::time::timeout(Duration::from_secs(1), waiter)
        .await
        .expect("new output must release the block wait")
        .expect("the waiter task joins");

    tokio::time::timeout(
        Duration::from_millis(200),
        manager.wait_until(1, Some(0), None, Duration::from_secs(5)),
    )
    .await
    .expect("the named cursor already has unread output");

    manager.close_all();
    std::fs::remove_dir_all(&root).ok();
}

/// Writes reach the PTY, and a resize is clamped before it reaches the kernel:
/// a 0x0 or 65535 grid makes the ioctl fail or curses programs divide by zero.
#[test]
fn writes_reach_the_pty_and_resizes_are_clamped() {
    let root = temp_root("write-resize");
    let session = live_session(1, &root, None, 10);
    let manager = manager_with(&[Arc::clone(&session)]);

    manager.write(1, b"echo term-test\n").expect("write");
    assert!(manager.is_running(1));

    manager.resize(1, 0, 65_535).expect("clamped resize");
    let size = session
        .master
        .lock()
        .expect("master lock")
        .get_size()
        .expect("pty size");
    assert_eq!((size.cols, size.rows), (MIN_COLS, MAX_ROWS));

    manager.resize(1, 80, 24).expect("normal resize");
    let size = session
        .master
        .lock()
        .expect("master lock")
        .get_size()
        .expect("pty size");
    assert_eq!((size.cols, size.rows), (80, 24));

    manager.close_all();
    std::fs::remove_dir_all(&root).ok();
}

/// Every manager entry point names an unknown id instead of answering a silent
/// default; a close of a gone id is the only non-error.
#[test]
fn unknown_ids_are_named_errors_on_every_read_path() {
    let manager = TermManager::new();
    for error in [
        manager.read(42, 0).expect_err("read"),
        manager.write(42, b"x").expect_err("write"),
        manager.resize(42, 80, 24).expect_err("resize"),
        manager
            .attach_wake(42, wake_log().1)
            .expect_err("attach_wake"),
    ] {
        assert_eq!(error, "TERM_NOT_FOUND: 42");
    }
    assert!(!manager.close(42));
    assert!(!manager.close_quiet(42));
    assert!(!manager.is_running(42));
    assert_eq!(manager.owner(42), None);
    assert_eq!(manager.exit_code(42), None);
    assert!(manager.list().is_empty());
}
