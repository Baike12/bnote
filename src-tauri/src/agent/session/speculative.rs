//! Speculative compaction: prepare the summary before the threshold reaches
//! it, adopt it only if the history still agrees.
//!
//! The summary call is slow (it is a full model request over the whole
//! history) and used to run inside the turn that crossed the threshold, so the
//! user waited for it after every long tool loop. The fix is the one Claude
//! Code applies with its background compaction: once a turn ends a while below
//! the threshold, summarize then — while the user is reading the reply — and
//! keep the result as a candidate. When the threshold is actually reached the
//! candidate is installed instantly instead of after a pause.
//!
//! Safety rests on one invariant of `history.rs`: an append never rewrites the
//! prefix, and every replacement (compaction install, restore seed, rewind,
//! rollback) bumps `rewrite`. A candidate therefore records the generation and
//! the prefix length it summarized; the adoption re-checks both under the
//! `items` lock, and drops the candidate when anything rewrote the history in
//! between. The suffix (what the user appended since) needs no comparison —
//! it is kept verbatim on top of the summary.
//!
//! A preparation is spawned only from `RunningGuard::drop` when the session
//! went idle: `finish_turn` still sees `is_running() == true`, so spawning
//! there would race the next queued turn.

use super::*;

/// Below this share of the window there is no point paying for a summary the
/// next request may not need. Above it, a turn that ends leaves a candidate.
const SPECULATIVE_AT_PERCENT: u64 = 65;

/// Two consecutive failed preparations stop the speculation. Its budget is
/// separate from the auto-compaction breaker: a failure here costs one
/// background request, not a turn, and must not disable compaction itself.
const MAX_SPEC_FAILURES: u32 = 2;

/// A summary prepared while idle, anchored to the history it summarized.
pub(super) struct SpeculativeCandidate {
    /// The rewrite generation at preparation time; any replacement invalidates
    /// the candidate.
    pub(super) rewrite: u64,
    /// `older.len()` at preparation: the prefix `head` replaces.
    pub(super) prefix_len: usize,
    /// The replacement head: the summary message and, when the newest round
    /// was over its budget, the latest prompt block.
    pub(super) head: Vec<ChatItem>,
    /// What the model was working from (files, todos, plan), re-read at
    /// preparation time.
    pub(super) restored: Option<ChatItem>,
    /// The unformatted summary, for the panel and the record line.
    pub(super) summary: String,
}

impl Session {
    /// Called at the end of a turn: remember that the context is high enough to
    /// be worth summarizing in the background. The actual spawn happens in
    /// `RunningGuard::drop`, once the session is idle.
    pub(super) fn request_speculation(&self) {
        if self.is_subagent() || !self.def.compaction.enabled {
            return;
        }
        if self.compacted_this_turn.load(Ordering::SeqCst) {
            return;
        }
        if self.spec_failures.load(Ordering::SeqCst) >= MAX_SPEC_FAILURES {
            return;
        }
        let window = self.context_window();
        if window == 0 {
            return;
        }
        let Some(usage) = self.last_usage.lock().map(|g| *g).unwrap_or(None) else {
            return;
        };
        if usage.input.saturating_mul(100) < window.saturating_mul(SPECULATIVE_AT_PERCENT) {
            return;
        }
        if self.speculative.lock().map(|g| g.is_some()).unwrap_or(true) {
            return;
        }
        self.spec_pending.store(true, Ordering::SeqCst);
    }

    /// The idle hook: spawn the preparation when a turn asked for one. Never
    /// blocks the release path.
    pub(super) fn spawn_pending_speculation(self: &Arc<Self>) {
        if !self.spec_pending.swap(false, Ordering::SeqCst) {
            return;
        }
        if self.spec_preparing.swap(true, Ordering::SeqCst) {
            return;
        }
        let session = self.clone();
        tauri::async_runtime::spawn(async move {
            session.prepare_speculation().await;
            session.spec_preparing.store(false, Ordering::SeqCst);
        });
    }

    /// Summarizes the current history and stores the candidate. Silent: no
    /// event, no record line — nothing happened to the conversation yet.
    async fn prepare_speculation(&self) {
        let _lock = self.compaction_lock.lock().await;
        // A turn may have started between the release and this task; a wake
        // turn or a goal continuation claims it first.
        if self.run.is_running() || self.compacted_this_turn.load(Ordering::SeqCst) {
            return;
        }
        if self.speculative.lock().map(|g| g.is_some()).unwrap_or(true) {
            return;
        }
        let (rewrite, snapshot) = self.history_snapshot();
        let (older, retained) =
            split_before_last_round(&snapshot, crate::agent::compact::KEEP_ROUND_TOKENS);
        if older.is_empty() {
            return;
        }
        // The same hook the synchronous path runs, at the same moment: before
        // the summary request, on the history it is about to summarize.
        let pre = self
            .run_hook(
                "PreCompact",
                None,
                serde_json::json!({"message_count": snapshot.len(), "speculative": true}),
            )
            .await;
        if pre.decision == Some(Decision::Deny) {
            return;
        }
        self.push_hook_context(&pre.context);
        let mut body = older.to_vec();
        self.project_for_summary(&mut body);
        let Ok(summary) = self.summarize(&mut body).await else {
            self.spec_failures.fetch_add(1, Ordering::SeqCst);
            return;
        };
        let mut head = vec![super::compaction::summary_message(&summary)];
        if retained.is_empty() {
            if let Some(block) = crate::agent::summary::latest_prompt_block(
                &snapshot,
                crate::agent::summary::LATEST_PROMPT_TOKENS,
            ) {
                head.push(block);
            }
        }
        let restored = self.restore_context().await;
        let candidate = SpeculativeCandidate {
            rewrite,
            prefix_len: older.len(),
            head,
            restored,
            summary,
        };
        if let Ok(mut slot) = self.speculative.lock() {
            *slot = Some(candidate);
            self.spec_failures.store(0, Ordering::SeqCst);
        }
    }

    /// Installs the prepared candidate if it is still valid and the result
    /// fits under `threshold`. Returns false (candidate dropped) so the caller
    /// falls back to the synchronous compaction.
    pub(super) async fn try_adopt_speculative(&self, threshold: u64) -> bool {
        let candidate = match self.speculative.lock() {
            Ok(mut slot) => slot.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };
        let Some(candidate) = candidate else {
            return false;
        };
        if candidate.rewrite != self.history_rewrite() {
            return false;
        }
        let snapshot = self.history();
        if candidate.prefix_len > snapshot.len() {
            return false;
        }
        let mut estimate = crate::agent::compact::estimate_items(&candidate.head)
            + crate::agent::compact::estimate_items(&snapshot[candidate.prefix_len..]);
        if let Some(tail) = &candidate.restored {
            estimate += crate::agent::compact::estimate_items(std::slice::from_ref(tail));
        }
        let fixed = self.fixed_context_tokens();
        if estimate + fixed >= threshold {
            // The suffix grew since the preparation: the candidate would not
            // get the request under the threshold. Summarize the real thing.
            return false;
        }
        let Some(next) = self.adopt_history(
            candidate.rewrite,
            candidate.prefix_len,
            candidate.head.clone(),
            candidate.restored.clone(),
        ) else {
            return false;
        };
        let before = snapshot.len();
        self.emit(AgentEvent::CompactStart { auto: true });
        let kept = next.len().saturating_sub(candidate.head.len());
        let kept_note = if kept > 0 {
            format!(" + 保留的 {kept} 条消息")
        } else {
            String::new()
        };
        self.after_compaction(
            true,
            before,
            &next,
            &candidate.summary,
            &kept_note,
            candidate.restored.is_some(),
        )
        .await;
        true
    }
}
