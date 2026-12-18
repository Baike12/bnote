//! The single gateway for conversation-history writes.
//!
//! Two derived facts hang off the history's shape, and they are invalidated by
//! different kinds of change:
//!
//! - **`version`** moves on every write, appends included. It lets a reader
//!   tell whether a snapshot it holds is still current.
//! - **`rewrite`** moves only when the history is replaced or truncated:
//!   compaction installs, restore seeds, rewinds and rollbacks. An append
//!   never rewrites the prefix, so a summary prepared over `history[..n]`
//!   stays valid as long as `rewrite` has not moved and `n` is still in
//!   range. That is the adoption gate of the speculative compaction.
//!
//! A rewrite also invalidates every cursor that names an item index: the
//! eviction boundary and the lossy ladder are both reset here, so no caller
//! can forget one.
//!
//! Nothing in this module takes a second session lock while holding `items`:
//! the counters are atomics and the callers reset `last_prompt` / `last_usage`
//! separately.

use super::*;

impl Session {
    /// Bumped on every write; readers compare it before trusting a snapshot.
    pub fn history_version(&self) -> u64 {
        self.history_version.load(Ordering::SeqCst)
    }

    /// The generation of replacements/truncations only (see the module doc).
    pub(super) fn history_rewrite(&self) -> u64 {
        self.history_rewrite.load(Ordering::SeqCst)
    }

    fn bump(&self, rewritten: bool) {
        self.history_version.fetch_add(1, Ordering::SeqCst);
        if rewritten {
            self.history_rewrite.fetch_add(1, Ordering::SeqCst);
            // Item indices no longer name what they named: a boundary or a
            // lossy count carried across a rewrite would trim at random.
            self.evict_before.store(0, Ordering::SeqCst);
            self.lossy_drops.store(0, Ordering::SeqCst);
        }
    }

    /// The history length, rewrite generation and projection state a request
    /// is built from. The length is read under the lock and the rest are
    /// atomics owned by the same loop, so the snapshot names one prompt.
    pub(super) fn prompt_snapshot(&self) -> PromptSnapshot {
        let len = self.items.lock().map(|g| g.len()).unwrap_or(0);
        PromptSnapshot {
            rewrite: self.history_rewrite.load(Ordering::SeqCst),
            len,
            evict_before: self.evict_before.load(Ordering::SeqCst),
            lossy_drops: self.lossy_drops.load(Ordering::SeqCst),
        }
    }

    /// The history and the rewrite generation it belongs to, read under the
    /// same lock. A speculative preparation anchors its candidate to this pair;
    /// reading them separately could pair an old snapshot with a newer
    /// generation and install a summary over a history it never saw.
    pub(super) fn history_snapshot(&self) -> (u64, Vec<ChatItem>) {
        let Ok(items) = self.items.lock() else {
            return (self.history_rewrite(), Vec::new());
        };
        let rewrite = self.history_rewrite.load(Ordering::SeqCst);
        let snapshot = items.clone();
        (rewrite, snapshot)
    }

    /// Appends one item and returns its index. Public because the remote
    /// rollback (outside this module) records its reminder the same way.
    pub fn push_history(&self, item: ChatItem) -> Option<usize> {
        let mut items = self.items.lock().ok()?;
        let index = items.len();
        items.push(item);
        self.bump(false);
        Some(index)
    }

    /// Appends several items in one write.
    pub(super) fn extend_history(&self, more: impl IntoIterator<Item = ChatItem>) {
        let Ok(mut items) = self.items.lock() else {
            return;
        };
        let before = items.len();
        items.extend(more);
        if items.len() != before {
            drop(items);
            self.bump(false);
        }
    }

    /// Replaces the whole history (a compaction install, a restore seed).
    pub(super) fn replace_history(&self, next: Vec<ChatItem>) {
        if let Ok(mut items) = self.items.lock() {
            *items = next;
            drop(items);
            self.bump(true);
        }
    }

    /// Drops the prompt at `anchor` and everything after it: the rewind of
    /// "edit and resend". Returns the number of entries kept.
    pub(super) fn truncate_history_at_prompt(
        &self,
        anchor: Option<usize>,
    ) -> Result<usize, String> {
        let mut items = self.items.lock().map_err(|e| e.to_string())?;
        let kept = super::truncate_at_prompt(&mut items, anchor)?;
        drop(items);
        self.bump(true);
        Ok(kept)
    }

    /// Drops everything from `index` on (the remote rollback's truncation).
    pub fn truncate_history_to(&self, index: usize) {
        if let Ok(mut items) = self.items.lock() {
            let index = index.min(items.len());
            items.truncate(index);
            drop(items);
            self.bump(true);
        }
    }

    /// Installs a prepared replacement: `head` replaces `items[..prefix_len]`,
    /// the suffix (everything the session appended after preparation) is kept,
    /// and `tail` follows it. Returns the installed history.
    ///
    /// Re-validates the rewrite generation and the prefix length under the
    /// `items` lock: a rewind, a restore or another compaction that raced the
    /// candidate changed the history it summarized, so the candidate is
    /// dropped instead of being installed over a prefix it never saw. The
    /// suffix needs no comparison because appends only ever extend it.
    pub(super) fn adopt_history(
        &self,
        rewrite: u64,
        prefix_len: usize,
        head: Vec<ChatItem>,
        tail: Option<ChatItem>,
    ) -> Option<Vec<ChatItem>> {
        let mut items = self.items.lock().ok()?;
        if self.history_rewrite.load(Ordering::SeqCst) != rewrite || prefix_len > items.len() {
            return None;
        }
        let mut next = head;
        next.extend_from_slice(&items[prefix_len..]);
        if let Some(tail) = tail {
            next.push(tail);
        }
        *items = next.clone();
        drop(items);
        self.bump(true);
        Some(next)
    }
}
