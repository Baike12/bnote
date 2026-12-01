use super::ansi::clean_ansi;
use super::shell::{clamp_size, spawn_shell, ShellSpawn};
use super::{TermLog, MAX_COLS, MAX_ROWS, MIN_COLS, MIN_ROWS, TAIL_BYTES};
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
