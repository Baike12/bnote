use super::*;

impl Job {
    pub(super) fn new(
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

    pub(super) fn from_record(record: &JobRecord) -> Arc<Job> {
        let job = Job::new(
            record.id.clone(),
            record.kind,
            record.label.clone(),
            record.command.clone(),
            record.cwd.clone(),
            record.owner.clone(),
            record.background,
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

    /// Whether the job is a background task: started detached, or promoted out
    /// of a foreground wait. Only these are listed to the panel and the model;
    /// a foreground command is a supervision job and shows on its tool card.
    pub fn background(&self) -> bool {
        self.inner.lock().map(|g| g.wake).unwrap_or(false)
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
        let base = total.saturating_sub(tail_len);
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

    /// The delta after `mark`, capped at `max_chars`, plus the cursor that
    /// continues exactly after the delivered text. The cursor must not advance
    /// past output the model never saw: `TaskOutput` tells the model to pass it
    /// back, and a cap without it makes everything after the cap unreachable.
    pub fn read_since_page(&self, mark: u64, max_chars: usize) -> (String, u64) {
        let Ok(inner) = self.inner.lock() else {
            return (String::new(), mark);
        };
        let total = inner.total_bytes;
        let base = total.saturating_sub(inner.tail.len() as u64);
        if mark >= total {
            return (String::new(), total);
        }
        let mut start = (mark.max(base) - base) as usize;
        while start < inner.tail.len() && !inner.tail.is_char_boundary(start) {
            start += 1;
        }
        let (text, used) = Job::cap_chars(&inner.tail[start..], max_chars);
        // Lossy conversion can make the retained string longer than the raw
        // byte count, so the arithmetic stays clamped to `total`.
        let cursor = (base + start as u64 + used as u64).min(total);
        let text = if mark < base {
            format!("…[earlier output omitted; read the log for the rest]\n{text}")
        } else {
            text
        };
        (text, cursor)
    }

    /// Caps `text` at `max_chars` and reports the bytes actually delivered. The
    /// truncation notice names the cursor, not an offset the model has to guess.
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
                    "{}\n…[truncated: call again with the cursor above]",
                    &text[..end]
                ),
                end,
            )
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

    pub(super) fn fire_wake(&self) {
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
    pub(super) fn settle(&self, status: JobStatus) -> bool {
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

    pub(super) fn attach_observer(&self, observer: Arc<dyn Fn(JobSignal) + Send + Sync>) {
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
            background: self.background(),
        }
    }

    pub(super) fn record(&self) -> JobRecord {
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
            background: self.background(),
        }
    }
}
