//! Context occupancy: the measured usage anchor and the projection estimate.

use super::*;

/// What one request was built from: the stored history it named and the
/// projection applied to it. A reported usage measures exactly this prompt;
/// any later change to the history or the projection invalidates it.
#[derive(Debug, Clone, Copy)]
pub(super) struct PromptSnapshot {
    pub(super) rewrite: u64,
    pub(super) len: usize,
    pub(super) evict_before: usize,
    pub(super) lossy_drops: usize,
}

/// Where a provider-reported usage was measured: the history generation and
/// length of the prompt that produced it.
#[derive(Debug, Clone, Copy)]
pub(super) struct UsageAnchor {
    pub(super) rewrite: u64,
    pub(super) len: usize,
    pub(super) input: u64,
    /// The projection state the measured request was built with. Moving the
    /// eviction boundary or the lossy ladder rewrites what the prompt carries
    /// without touching the history, so the old input no longer describes it.
    pub(super) evict_before: usize,
    pub(super) lossy_drops: usize,
}

impl Session {
    /// The current context occupancy: the provider's reported input when there
    /// is one, the estimate otherwise.
    ///
    /// The anchor only holds while the prompt it measured is still the one
    /// this session would send: the same history generation, the same length,
    /// and the same projection (eviction boundary and lossy drops). An eviction
    /// batch clears contents the measured request carried, so the old input
    /// would overstate the next prompt; the estimate of the projected history
    /// takes over instead.
    ///
    /// The estimate branch covers the request the usage cannot: the first one
    /// after a restore (the old session measured a history that is not this
    /// one), and the first after a model swap to a smaller window. Without it
    /// a restored long conversation sent its whole record unfiltered and the
    /// provider answered with an overflow.
    pub(super) fn occupancy(&self) -> u64 {
        let usage = self.last_usage.lock().map(|g| *g).unwrap_or(None);
        let anchor = self.usage_anchor.lock().map(|g| *g).unwrap_or(None);
        if let (Some(usage), Some(anchor)) = (usage, anchor) {
            if usage.input > 0
                && anchor.rewrite == self.history_rewrite()
                && anchor.evict_before == self.evict_before.load(Ordering::SeqCst)
                && anchor.lossy_drops == self.lossy_drops.load(Ordering::SeqCst)
            {
                let history = self.history();
                if anchor.len <= history.len() {
                    return anchor.input
                        + crate::agent::compact::estimate_items(&history[anchor.len..]);
                }
            }
        }
        self.fixed_context_tokens()
            + crate::agent::compact::estimate_items(&self.projected_history())
    }

    /// Records the usage a request reported together with the prompt snapshot
    /// it measured (history prefix and projection state).
    pub(super) fn record_measured_usage(
        &self,
        snapshot: PromptSnapshot,
        usage: crate::agent::types::TokenUsage,
    ) {
        if let Ok(mut slot) = self.usage_anchor.lock() {
            *slot = Some(UsageAnchor {
                rewrite: snapshot.rewrite,
                len: snapshot.len,
                input: usage.input,
                evict_before: snapshot.evict_before,
                lossy_drops: snapshot.lossy_drops,
            });
        }
    }

    /// Drops the measured usage and its anchor: compaction and rewind make
    /// both describe a history that no longer exists.
    pub(super) fn clear_usage(&self) {
        if let Ok(mut slot) = self.last_usage.lock() {
            *slot = None;
        }
        if let Ok(mut slot) = self.usage_anchor.lock() {
            *slot = None;
        }
    }
}
