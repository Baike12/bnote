use super::*;

/// Reader thread → channel → throttled flusher. The reader blocks on the PTY
/// (no timeout available on a file descriptor), so the two duties stay on two
/// threads: the flusher is the only one that emits.
pub(super) fn spawn_pump(
    app: AppHandle,
    session: Arc<TermSession>,
    mut reader: Box<dyn Read + Send>,
) {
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

pub(super) fn flush(app: &AppHandle, session: &TermSession, pending: &mut Vec<u8>) {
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

pub(super) fn spawn_exit_watch(app: AppHandle, session: Arc<TermSession>) {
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
