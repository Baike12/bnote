//! The session's turn state machine: claim, queue, hand off.

use super::*;
use std::collections::VecDeque;

/// One user message accepted while its session is running. It belongs to the
/// backend, not the panel: it survives a view switch, a phone send and a panel
/// remount, and it is delivered in the mode it was admitted with.
#[derive(Debug, Clone)]
pub struct PendingInput {
    pub id: u64,
    /// What the user typed: the transcript bubble, the queue strip and the
    /// prompt history show this text.
    pub text: String,
    /// What the model receives: the same text, except that a `/skill args`
    /// send expands to the command metadata plus the skill body.
    pub prompt: String,
    pub images: Vec<InlineImage>,
    pub client_id: String,
}

impl PendingInput {
    pub fn info(&self) -> crate::agent::types::QueuedInputInfo {
        crate::agent::types::QueuedInputInfo {
            id: self.id,
            text: self.text.clone(),
            image_count: self.images.len(),
        }
    }
}

/// What a turn release hands over: a background notice to wake the model, or
/// a user message accepted while the previous turn was running.
pub enum QueuedTurn {
    Notice(String),
    Input(PendingInput),
}

/// How a busy-session input was admitted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputMode {
    /// Wait for the current turn to finish, then start the next one.
    Queue,
    /// Inject at the next safe boundary of the running turn.
    Steer,
    /// Detach the running turn's attached agents, end it cleanly, start now.
    Start,
}

/// What the admission of an input did.
pub enum InputAdmission {
    /// The session was idle and this input now owns a turn claim.
    Started(PendingInput),
    /// A turn is running; the input waits for it to end.
    Queued,
    /// A turn is running; the input is queued for mid-turn injection.
    Steered(PendingInput),
    /// A turn is running; this input starts the next turn after the current
    /// one yields.
    Yield(PendingInput),
    /// A finished subagent drops its inputs instead of starting work.
    Ignored,
}

/// Guard for `running`: created on entry to `send`, and it puts the session back
/// into a sendable state when the scope ends (normal return / error / panic).
///
/// The turn state machine of one session.
///
/// One lock owns the running flag, the queued notices and the queued user
/// inputs. Every transition goes through it, so the release at the end of a
/// turn and a completion that arrives at that exact instant cannot disagree:
/// either the completion is queued and the release hands it to a wake turn, or
/// the release saw an empty queue and the completion claims the turn itself.
pub struct RunState {
    inner: Mutex<RunInner>,
}

#[derive(Default)]
struct RunInner {
    running: bool,
    pending: Vec<PendingNotice>,
    /// User messages waiting for the next turn, FIFO.
    inputs: VecDeque<PendingInput>,
    /// Messages waiting for the next safe boundary of the running turn.
    steers: Vec<PendingInput>,
    /// The input that starts the turn after the running one yields ("start").
    yield_input: Option<PendingInput>,
    /// A finished subagent ignores its leftover job completions instead of
    /// starting a wake turn nobody reads; `try_claim` (SendMessage) unmutes it.
    muted: bool,
}

/// A parked wake notice. `job` names the job whose state it reports: a
/// `TaskOutput` read that delivers that job's terminal state drops the parked
/// duplicate before the next request sees it.
#[derive(Debug, Clone)]
struct PendingNotice {
    text: String,
    job: Option<String>,
}

impl RunState {
    pub fn new() -> Arc<RunState> {
        Arc::new(RunState {
            inner: Mutex::new(RunInner::default()),
        })
    }

    pub fn is_running(&self) -> bool {
        self.inner.lock().map(|g| g.running).unwrap_or(false)
    }

    /// Claims the turn when idle.
    pub fn try_claim(&self) -> bool {
        let Ok(mut g) = self.inner.lock() else {
            return false;
        };
        if g.running {
            false
        } else {
            g.running = true;
            g.muted = false;
            true
        }
    }

    /// Queues a notice for a running turn. When idle, claims the turn and
    /// returns the notice to run now.
    pub fn push_or_claim(&self, notice: String) -> Option<String> {
        self.push_or_claim_job(notice, None)
    }

    /// Queues a job-scoped notice (completion or stall reminder). The tag lets
    /// a terminal `TaskOutput` read drop the parked duplicate.
    pub fn push_or_claim_job(&self, notice: String, job: Option<String>) -> Option<String> {
        let Ok(mut g) = self.inner.lock() else {
            return None;
        };
        if g.muted {
            return None;
        }
        if g.running {
            g.pending.push(PendingNotice { text: notice, job });
            None
        } else {
            g.running = true;
            Some(notice)
        }
    }

    /// Admits a user message: it claims the idle session or joins the queue
    /// according to `mode`.
    pub fn admit_input(&self, input: PendingInput, mode: InputMode) -> InputAdmission {
        let Ok(mut g) = self.inner.lock() else {
            return InputAdmission::Ignored;
        };
        if g.muted {
            return InputAdmission::Ignored;
        }
        if !g.running {
            g.running = true;
            return InputAdmission::Started(input);
        }
        match mode {
            InputMode::Queue => {
                g.inputs.push_back(input);
                InputAdmission::Queued
            }
            InputMode::Steer => {
                g.steers.push(input.clone());
                InputAdmission::Steered(input)
            }
            InputMode::Start => {
                if g.yield_input.is_none() {
                    g.yield_input = Some(input.clone());
                } else {
                    g.inputs.push_back(input.clone());
                }
                InputAdmission::Yield(input)
            }
        }
    }

    /// The queued user inputs in FIFO order.
    pub fn pending_inputs(&self) -> Vec<PendingInput> {
        self.inner
            .lock()
            .map(|g| g.inputs.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// Removes one queued input (the strip's delete). Returns whether it was
    /// still queued.
    pub fn remove_input(&self, id: u64) -> bool {
        let Ok(mut g) = self.inner.lock() else {
            return false;
        };
        let before = g.inputs.len();
        g.inputs.retain(|input| input.id != id);
        g.inputs.len() != before
    }

    /// Returns one queued input to the head; returns it so "send now" can
    /// start it at the next turn boundary.
    pub fn promote_input(&self, id: u64) -> Option<PendingInput> {
        let Ok(mut g) = self.inner.lock() else {
            return None;
        };
        let index = g.inputs.iter().position(|input| input.id == id)?;
        let input = g.inputs.remove(index)?;
        g.inputs.push_front(input.clone());
        Some(input)
    }

    /// Removes and returns one queued input (send-now while idle).
    pub fn take_input(&self, id: u64) -> Option<PendingInput> {
        let Ok(mut g) = self.inner.lock() else {
            return None;
        };
        let index = g.inputs.iter().position(|input| input.id == id)?;
        g.inputs.remove(index)
    }

    /// Moves one queued input into the yield slot (send-now from the strip).
    pub fn promote_input_to_start(&self, id: u64) -> Option<PendingInput> {
        let Ok(mut g) = self.inner.lock() else {
            return None;
        };
        let index = g.inputs.iter().position(|input| input.id == id)?;
        let input = g.inputs.remove(index)?;
        if g.yield_input.is_none() {
            g.yield_input = Some(input.clone());
        } else {
            g.inputs.push_front(input.clone());
        }
        Some(input)
    }

    /// Whether a steer message is waiting for the loop's safe boundary.
    pub(super) fn has_steers(&self) -> bool {
        self.inner
            .lock()
            .map(|g| !g.steers.is_empty())
            .unwrap_or(false)
    }

    /// Drains the steer inputs at the loop's safe boundary.
    pub(super) fn take_steers(&self) -> Vec<PendingInput> {
        self.inner
            .lock()
            .map(|mut g| std::mem::take(&mut g.steers))
            .unwrap_or_default()
    }

    /// Drops every queued/steering input (edit-and-resend rewinds the branch
    /// they were addressed to).
    pub fn clear_inputs(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.inputs.clear();
            g.steers.clear();
            g.yield_input = None;
        }
    }

    /// A finished subagent: drop the notices and inputs its leftover work
    /// produces.
    pub fn mute(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.muted = true;
            g.pending.clear();
            g.inputs.clear();
            g.steers.clear();
            g.yield_input = None;
        }
    }

    pub fn push(&self, notice: String) {
        if let Ok(mut g) = self.inner.lock() {
            if !g.muted {
                g.pending.push(PendingNotice {
                    text: notice,
                    job: None,
                });
            }
        }
    }

    /// Removes parked notices mentioning a cancelled job/agent (edit rewind):
    /// a late completion of the cut branch must not reach the next request.
    pub fn drop_notices_containing(&self, needle: &str) {
        if let Ok(mut g) = self.inner.lock() {
            g.pending.retain(|notice| !notice.text.contains(needle));
        }
    }

    /// Removes the parked notice of exactly one job: the tool result already
    /// carries that job's state, so delivering the notice too would repeat it.
    pub fn drop_notice_for_job(&self, job_id: &str) {
        if let Ok(mut g) = self.inner.lock() {
            g.pending
                .retain(|notice| notice.job.as_deref() != Some(job_id));
        }
    }

    /// Moves the queued notices into the next request.
    pub(super) fn drain(&self) -> Vec<String> {
        self.inner
            .lock()
            .map(|mut g| {
                std::mem::take(&mut g.pending)
                    .into_iter()
                    .map(|notice| notice.text)
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Ends a turn. A queued user message wins over a background notice (the
    /// user's next request is the next turn); otherwise a notice starts a wake
    /// turn; otherwise the session is idle.
    pub(super) fn release(&self) -> Option<QueuedTurn> {
        let Ok(mut g) = self.inner.lock() else {
            return None;
        };
        if let Some(input) = g.yield_input.take() {
            g.running = true;
            return Some(QueuedTurn::Input(input));
        }
        if !g.steers.is_empty() {
            let input = g.steers.remove(0);
            g.running = true;
            return Some(QueuedTurn::Input(input));
        }
        if let Some(input) = g.inputs.pop_front() {
            g.running = true;
            return Some(QueuedTurn::Input(input));
        }
        if !g.pending.is_empty() {
            let notice = g.pending.remove(0);
            g.running = true;
            return Some(QueuedTurn::Notice(notice.text));
        }
        g.running = false;
        None
    }

    /// Puts a handed-off item back after a failed handoff (no live session to
    /// run it).
    fn requeue_front(&self, item: QueuedTurn) {
        if let Ok(mut g) = self.inner.lock() {
            g.running = false;
            match item {
                QueuedTurn::Notice(text) => g.pending.insert(0, PendingNotice { text, job: None }),
                QueuedTurn::Input(input) => g.inputs.push_front(input),
            }
        }
    }
}

/// Holds the turn claim for the duration of a turn and hands off to a queued
/// input or notice on drop — including a panic unwind, so a crash can never
/// leave the session permanently busy.
pub struct RunningGuard {
    pub(super) run: Arc<RunState>,
    pub(super) session: Weak<Session>,
}

impl Drop for RunningGuard {
    fn drop(&mut self) {
        let Some(item) = self.run.release() else {
            // Idle again. A goal that is still active starts its next
            // continuation turn here: this is the single release point every
            // turn (user send, wake turn, remote send) goes through, so no
            // entry point can forget to continue the goal. Work is spawned,
            // not done in Drop.
            if let Some(session) = self.session.upgrade() {
                // A turn that ended high up the window left a pending summary.
                // Preparation is spawned, never done in Drop; it re-checks that
                // the session is still idle after taking the compaction lock.
                session.spawn_pending_speculation();
                // Only a goal that is waiting to continue earns the probe.
                // Spawning it unconditionally makes this hook re-enter itself:
                // the probe claims a turn, finds no goal and drops its guard —
                // which is another turn released — so the process spawns tasks
                // forever with no I/O and no events (observed 2026-12-11:
                // 425% CPU for hours after one turn ended).
                if session.goal_continuation_pending() {
                    tauri::async_runtime::spawn(async move {
                        session.maybe_continue_goal();
                    });
                }
            }
            return;
        };
        let Some(session) = self.session.upgrade() else {
            self.run.requeue_front(item);
            return;
        };
        // The queue head is leaving the backend queue to open the next turn:
        // broadcast the shorter queue now, ordered before the new turn's
        // `user_message`, so no view keeps showing a delivered message.
        if matches!(&item, QueuedTurn::Input(_)) {
            session.emit_queue();
        }
        tauri::async_runtime::spawn(async move {
            match item {
                QueuedTurn::Notice(notice) => session.run_wakeup(notice).await,
                QueuedTurn::Input(input) => {
                    session
                        .run_input(input.text, input.prompt, input.images, input.client_id)
                        .await;
                }
            }
        });
    }
}
