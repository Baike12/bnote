//! CC's LocalShellTask stall watchdog: a background shell whose output stops
//! growing and whose last line looks like an interactive prompt earns one
//! reminder to the model, so a shell blocked on `(y/N)` does not sit silent
//! until the task is killed.

use super::*;
use crate::agent::session::background::tail_chars;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// CC's LocalShellTask cadence and threshold.
const STALL_CHECK_INTERVAL: Duration = Duration::from_secs(5);
const STALL_THRESHOLD: Duration = Duration::from_secs(45);
/// Only the tail is inspected, like CC's `STALL_TAIL_BYTES`.
const STALL_TAIL_CHARS: usize = 1024;

/// The line-end patterns that suggest a command blocked on keyboard input.
/// Same set as CC's `PROMPT_PATTERNS`.
const PROMPT_PATTERNS: [&str; 7] = [
    r"(?i)\(y/n\)",
    r"(?i)\[y/n\]",
    r"(?i)\(yes/no\)",
    r"(?i)\b(?:do you|would you|shall i|are you sure|ready to)\b.*\? *$",
    r"(?i)press (?:any key|enter)",
    r"(?i)continue\?",
    r"(?i)overwrite\?",
];

/// Whether the last output line asks for input that a background job can
/// never receive.
pub(super) fn looks_like_prompt(tail: &str) -> bool {
    let last_line = tail.trim_end().rsplit('\n').next().unwrap_or("");
    if last_line.is_empty() {
        return false;
    }
    static PATTERNS: OnceLock<Option<regex::RegexSet>> = OnceLock::new();
    let patterns = PATTERNS.get_or_init(|| regex::RegexSet::new(PROMPT_PATTERNS).ok());
    patterns.as_ref().is_some_and(|set| set.is_match(last_line))
}

/// CC's two gates, pure so tests can drive the clock.
pub(super) fn stalled_on_prompt(tail: &str, stalled: Duration, threshold: Duration) -> bool {
    stalled >= threshold && looks_like_prompt(tail)
}

struct WatchState {
    total: u64,
    growth: Instant,
    reminded: bool,
}

impl Session {
    /// One session-wide scanner every 5s. CC keeps one timer per shell task;
    /// the registry holds few jobs, so one scan covers every background shell
    /// and starts covering a foreground command promoted by a timeout.
    pub(super) fn spawn_stall_watchdog(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        tauri::async_runtime::spawn(async move {
            let mut ticker = tokio::time::interval(STALL_CHECK_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut watches: HashMap<String, WatchState> = HashMap::new();
            loop {
                ticker.tick().await;
                let Some(session) = weak.upgrade() else {
                    break;
                };
                let now = Instant::now();
                for job in session.ctx.jobs.list() {
                    let watched =
                        job.kind == JobKind::Shell && job.background() && job.is_running();
                    if !watched {
                        watches.remove(&job.id);
                        continue;
                    }
                    let total = job.total_bytes();
                    let state = watches.entry(job.id.clone()).or_insert_with(|| WatchState {
                        total,
                        growth: now,
                        reminded: false,
                    });
                    if state.reminded {
                        continue;
                    }
                    if total != state.total {
                        state.total = total;
                        state.growth = now;
                        continue;
                    }
                    let stalled = now.saturating_duration_since(state.growth);
                    let tail = tail_chars(&job.tail(), STALL_TAIL_CHARS);
                    if !stalled_on_prompt(&tail, stalled, STALL_THRESHOLD) {
                        // CC resets the clock, so a slow build without a
                        // prompt is re-checked 45s later rather than on every
                        // tick, while a prompt-shaped line still latches.
                        if stalled >= STALL_THRESHOLD {
                            state.growth = now;
                        }
                        continue;
                    }
                    state.reminded = true;
                    let notice = format!(
                        "<system-reminder>The output of background task {} ({}) has not grown for {} seconds and its last line looks like it is waiting for interactive input. It is still running in the background and nobody will type for it:\n{}\nIf needed, stop it with TaskStop and rerun it non-interactively (for example `echo y | command`, or add a flag such as --yes / --non-interactive).</system-reminder>",
                        job.id,
                        job.label,
                        stalled.as_secs(),
                        tail.trim_end()
                    );
                    session.start_or_queue(notice, Some(job.id.clone()));
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_patterns_match_interactive_questions() {
        assert!(looks_like_prompt("Continue anyway? (y/n) "));
        assert!(looks_like_prompt("Overwrite foo.txt? [y/N]"));
        assert!(looks_like_prompt("Are you sure you want to delete it?"));
        assert!(looks_like_prompt("Press Enter to continue"));
        assert!(looks_like_prompt("head\nDo you want to proceed? "));
    }

    #[test]
    fn slow_builds_without_a_prompt_do_not_match() {
        assert!(!looks_like_prompt("   Compiling bnote v0.1.0"));
        assert!(!looks_like_prompt("2/6 构建 (tauri build)"));
        assert!(!looks_like_prompt(""));
    }

    #[test]
    fn a_prompt_earlier_in_the_tail_does_not_count() {
        assert!(!looks_like_prompt("Continue? (y/n)\nCompiling bnote"));
    }

    #[test]
    fn the_threshold_gates_the_reminder() {
        let prompt = "Overwrite output? [y/N]";
        assert!(!stalled_on_prompt(
            prompt,
            Duration::from_secs(44),
            Duration::from_secs(45)
        ));
        assert!(stalled_on_prompt(
            prompt,
            Duration::from_secs(45),
            Duration::from_secs(45)
        ));
        assert!(!stalled_on_prompt(
            "Compiling",
            Duration::from_secs(600),
            Duration::from_secs(45)
        ));
    }
}
