//! The session's turn state machine: claim, queue, hand off.

use super::*;

/// Guard for `running`: created on entry to `send`, and it puts the session back
/// into a sendable state when the scope ends (normal return / error / panic).
///
/// The turn state machine of one session.
///
/// One lock owns the running flag and the queue of notices. Every transition
/// goes through it, so the release at the end of a turn and a completion that
/// arrives at that exact instant cannot disagree: either the completion is
/// queued and the release hands it to a wake turn, or the release saw an empty
/// queue and the completion claims the turn itself. The old separate
/// `AtomicBool` + `Vec` pair had a window between the final drain and the
/// guard drop where a completion was queued and nobody ever ran it — the
/// session stayed idle until the user typed again.
pub struct RunState {
    inner: Mutex<RunInner>,
}

#[derive(Default)]
struct RunInner {
    running: bool,
    pending: Vec<String>,
    /// A finished subagent ignores its leftover job completions instead of
    /// starting a wake turn nobody reads; `try_claim` (SendMessage) unmutes it.
    muted: bool,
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
        let Ok(mut g) = self.inner.lock() else {
            return None;
        };
        if g.muted {
            return None;
        }
        if g.running {
            g.pending.push(notice);
            None
        } else {
            g.running = true;
            Some(notice)
        }
    }

    /// A finished subagent: drop the notices its leftover jobs produce.
    pub fn mute(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.muted = true;
            g.pending.clear();
        }
    }

    pub fn push(&self, notice: String) {
        if let Ok(mut g) = self.inner.lock() {
            if !g.muted {
                g.pending.push(notice);
            }
        }
    }

    /// Moves the queued notices into the next request.
    pub(super) fn drain(&self) -> Vec<String> {
        self.inner
            .lock()
            .map(|mut g| std::mem::take(&mut g.pending))
            .unwrap_or_default()
    }

    /// Ends a turn. If a notice arrived meanwhile, claims the turn again and
    /// returns it so the caller starts the wake turn; otherwise the session is
    /// idle.
    pub(super) fn release(&self) -> Option<String> {
        let Ok(mut g) = self.inner.lock() else {
            return None;
        };
        if !g.pending.is_empty() {
            let notice = g.pending.remove(0);
            g.running = true;
            return Some(notice);
        }
        g.running = false;
        None
    }

    /// Puts a notice back after a failed handoff (no live session to run it).
    fn requeue_front(&self, notice: String) {
        if let Ok(mut g) = self.inner.lock() {
            g.running = false;
            g.pending.insert(0, notice);
        }
    }
}

/// Holds the turn claim for the duration of a turn and hands off to a queued
/// notice on drop — including a panic unwind, so a crash can never leave the
/// session permanently busy.
pub struct RunningGuard {
    pub(super) run: Arc<RunState>,
    pub(super) session: Weak<Session>,
}

impl Drop for RunningGuard {
    fn drop(&mut self) {
        let Some(notice) = self.run.release() else {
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
            self.run.requeue_front(notice);
            return;
        };
        tauri::async_runtime::spawn(async move {
            session.run_wakeup(notice).await;
        });
    }
}
