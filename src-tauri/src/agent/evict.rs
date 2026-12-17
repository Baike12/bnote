//! The local eviction layer and the lossy projection.
//!
//! Two rules that both change the request projection, never the stored
//! history:
//!
//! - **Eviction** clears the contents of old tool results once the request is
//!   above its share of the window. Claude Code clears only the results the
//!   model can re-obtain by calling the tool again (Read / shell / search /
//!   web / edit), and keeps the newest five. This module mirrors that
//!   allowlist: a Skill body, a subagent report or an MCP result is not a
//!   cache entry — clearing it loses information the model cannot cheaply
//!   recreate.
//! - **Lossy** is the last rung of the overflow ladder: drop the oldest
//!   prompt-delimited rounds when even the summary did not get the request
//!   under the window. The leading compaction summary and the newest round
//!   are never dropped, and rounds are cut at prompt boundaries so every
//!   tool_use keeps its tool_result.
//!
//! The eviction boundary is an **absolute item index**, not "keep the newest
//! N". A count from the end shifts every time a result is appended, which
//! makes the cleared set advance one result per request and re-writes the
//! provider prefix cache each time. An absolute boundary advances in batches
//! and leaves the appended tail untouched until the next batch.

use std::collections::HashSet;

use super::compact::{estimate_tokens, is_summary_message, is_user_prompt};
use super::tools::canonical;
use super::types::{ChatItem, Content};

/// The input occupancy at which the eviction layer starts, in percent. Above
/// grok-build's 50% (it prunes with no summary to fall back on) and below every
/// agent's summary threshold, so the cheap layer always runs first.
pub const EVICT_AT_PERCENT: u64 = 55;

/// What one batch aims to leave the context at, in percent of the window. A
/// batch clears down to this target so the next one is a full band away
/// instead of one result away.
pub const EVICT_TARGET_PERCENT: u64 = 40;

/// The newest results are never cleared: the model is usually still working
/// from them.
pub const KEEP_RECENT_RESULTS: usize = 5;

/// Results worth at least this much of the window are treated as a hot tail:
/// the batch may not clear them even if the target is not reached.
pub const HOT_TAIL_PERCENT: u64 = 15;

/// What a cleared tool result reads as. Fixed text so a model that sees the
/// same placeholder twice knows it was evicted, not that the tool returned it.
pub const CLEARED_RESULT: &str = "[Old tool result content cleared]";

/// Results shorter than this are not worth clearing: the placeholder costs
/// nearly as much as the content it replaces.
const MIN_EVICT_CHARS: usize = 400;

/// The tools whose results can be re-obtained by calling again. Excluded:
/// `Skill` (its body is the instructions the model is following),
/// `TaskOutput` (a subagent report may outlive the agent), the todo/task
/// tools, `Agent`, `AskUserQuestion`, and every MCP tool (unknown, possibly
/// expensive, possibly stateful) — Claude Code's compactable set minus the
/// tools bnote does not have.
pub fn is_evictable_tool(name: &str) -> bool {
    matches!(
        canonical(name),
        "Read" | "LS" | "Glob" | "Grep" | "Bash" | "WebFetch" | "Edit" | "Write"
    )
}

/// The `tool_use` ids whose results the eviction layer may clear. Built once
/// per projection so the mutable pass below does not borrow the items twice.
fn evictable_ids(items: &[ChatItem]) -> HashSet<String> {
    let mut ids = HashSet::new();
    for item in items {
        let ChatItem::Message { content, .. } = item;
        for block in content {
            if let Content::ToolUse { id, name, .. } = block {
                if is_evictable_tool(name) {
                    ids.insert(id.clone());
                }
            }
        }
    }
    ids
}

fn eligible_result<'a>(content: &'a Content, evictable: &HashSet<String>) -> Option<&'a str> {
    let Content::ToolResult {
        tool_use_id,
        content,
        is_error,
        images,
        ..
    } = content
    else {
        return None;
    };
    if !evictable.contains(tool_use_id) || *is_error || !images.is_empty() {
        return None;
    }
    if content == CLEARED_RESULT || content.chars().count() <= MIN_EVICT_CHARS {
        return None;
    }
    Some(content)
}

/// Whether the eviction layer should advance its boundary for this occupancy.
pub fn should_evict(input: u64, window: u64) -> bool {
    if window == 0 {
        return false;
    }
    input.saturating_mul(100) >= window.saturating_mul(EVICT_AT_PERCENT)
}

/// Clears every eligible tool result at an item index below `clear_before`,
/// in place, and returns how many were cleared. Idempotent: the fixed
/// placeholder is not eligible again.
pub fn prune_old_results(items: &mut [ChatItem], clear_before: usize) -> usize {
    if clear_before == 0 {
        return 0;
    }
    let evictable = evictable_ids(items);
    let mut cleared = 0;
    for (index, item) in items.iter_mut().enumerate() {
        if index >= clear_before {
            break;
        }
        let ChatItem::Message { content, .. } = item;
        for block in content.iter_mut() {
            let Content::ToolResult {
                tool_use_id,
                content,
                is_error,
                images,
                ..
            } = block
            else {
                continue;
            };
            if !evictable.contains(tool_use_id) || *is_error || !images.is_empty() {
                continue;
            }
            if content == CLEARED_RESULT || content.chars().count() <= MIN_EVICT_CHARS {
                continue;
            }
            content.clear();
            content.push_str(CLEARED_RESULT);
            cleared += 1;
        }
    }
    cleared
}

/// The index of the oldest result among the newest `keep` eligible ones: every
/// eligible result below it is older than the kept window. `0` when there are
/// fewer than `keep` eligible results.
pub fn boundary_keeping_newest(items: &[ChatItem], keep: usize) -> usize {
    if keep == 0 {
        return 0;
    }
    let evictable = evictable_ids(items);
    let mut seen = 0usize;
    for (index, item) in items.iter().enumerate().rev() {
        let ChatItem::Message { content, .. } = item;
        if !content
            .iter()
            .any(|block| eligible_result(block, &evictable).is_some())
        {
            continue;
        }
        seen += 1;
        if seen == keep {
            return index;
        }
    }
    0
}

/// The index of the oldest eligible result whose accumulated tokens are still
/// below `hot_tokens`: the batch may clear everything before it, never it.
fn hot_tail_boundary(items: &[ChatItem], hot_tokens: u64, evictable: &HashSet<String>) -> usize {
    let mut tokens = 0u64;
    let mut boundary = items.len();
    for (index, item) in items.iter().enumerate().rev() {
        let ChatItem::Message { content, .. } = item;
        let size: u64 = content
            .iter()
            .filter_map(|block| eligible_result(block, evictable))
            .map(estimate_tokens)
            .sum();
        if size == 0 {
            continue;
        }
        if tokens.saturating_add(size) > hot_tokens {
            return boundary;
        }
        tokens += size;
        boundary = index;
    }
    boundary
}

/// Advances the eviction boundary by a batch: clear eligible results from
/// `current_before` forward until `target_savings` tokens are reclaimed, while
/// never entering the newest-`KEEP_RECENT_RESULTS` window or the hot tail.
/// Monotonic; returns the new boundary (≥ `current_before`).
pub fn advance_boundary(
    items: &[ChatItem],
    current_before: usize,
    target_savings: u64,
    hot_tokens: u64,
) -> usize {
    if target_savings == 0 {
        return current_before;
    }
    let evictable = evictable_ids(items);
    let newest = boundary_keeping_newest(items, KEEP_RECENT_RESULTS);
    let hot = hot_tail_boundary(items, hot_tokens, &evictable);
    let hard_limit = newest.min(hot);
    let mut boundary = current_before;
    let mut saved = 0u64;
    for (index, item) in items.iter().enumerate().skip(current_before) {
        if index >= hard_limit {
            break;
        }
        let ChatItem::Message { content, .. } = item;
        for block in content {
            if let Some(text) = eligible_result(block, &evictable) {
                saved = saved.saturating_add(
                    estimate_tokens(text).saturating_sub(estimate_tokens(CLEARED_RESULT)),
                );
            }
        }
        boundary = index + 1;
        if saved >= target_savings {
            break;
        }
    }
    boundary.max(current_before)
}

/// The overflow ladder's last resort: drops the oldest `rounds` prompt-delimited
/// rounds. The leading compaction summary and the newest round always stay;
/// cuts land on prompt boundaries so tool pairs are never split. `None` when
/// there is no round that can be dropped.
pub fn drop_oldest_rounds(items: &[ChatItem], rounds: usize) -> Option<Vec<ChatItem>> {
    if rounds == 0 {
        return None;
    }
    let prompts: Vec<usize> = items
        .iter()
        .enumerate()
        .filter(|(_, item)| is_user_prompt(item))
        .map(|(index, _)| index)
        .collect();
    if prompts.len() < 2 {
        return None;
    }
    let droppable = prompts.len() - 1;
    let drop = rounds.min(droppable);
    let keep_from = prompts[drop];
    let mut out = Vec::with_capacity(items.len() - keep_from + 1);
    if let Some(first) = items.first() {
        if is_summary_message(first) && !is_user_prompt(first) {
            out.push(first.clone());
        }
    }
    out.extend_from_slice(&items[keep_from..]);
    if out.is_empty() {
        return None;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(id: &str, text: &str) -> Content {
        Content::ToolResult {
            tool_use_id: id.into(),
            content: text.into(),
            is_error: false,
            images: Vec::new(),
            diff: Vec::new(),
            diff_stats: None,
        }
    }

    fn assistant_tool(id: &str, name: &str) -> ChatItem {
        ChatItem::Message {
            role: "assistant".into(),
            content: vec![Content::ToolUse {
                id: id.into(),
                name: name.into(),
                input: serde_json::json!({}),
                input_error: None,
            }],
        }
    }

    fn result_item(id: &str, text: &str) -> ChatItem {
        ChatItem::Message {
            role: "user".into(),
            content: vec![result(id, text)],
        }
    }

    fn history(tools: &[(&str, &str, usize)]) -> Vec<ChatItem> {
        let mut items = Vec::new();
        for (id, name, size) in tools {
            items.push(assistant_tool(id, name));
            items.push(result_item(id, &"x".repeat(*size)));
        }
        items
    }

    fn result_lengths(items: &[ChatItem]) -> Vec<usize> {
        items
            .iter()
            .filter_map(|item| match item {
                ChatItem::Message { content, .. } => match &content[0] {
                    Content::ToolResult { content, .. } => Some(content.chars().count()),
                    _ => None,
                },
            })
            .collect()
    }

    #[test]
    fn eviction_starts_at_its_share_of_the_window() {
        assert!(!should_evict(109_999, 200_000));
        assert!(should_evict(110_000, 200_000));
        assert!(!should_evict(1_000, 0));
    }

    #[test]
    fn only_re_readable_tools_are_evictable() {
        for name in [
            "Read",
            "read_file",
            "LS",
            "Glob",
            "Grep",
            "Bash",
            "WebFetch",
            "Edit",
            "Write",
        ] {
            assert!(is_evictable_tool(name), "{name}");
        }
        for name in [
            "Skill",
            "TaskOutput",
            "TodoRead",
            "TodoWrite",
            "Agent",
            "AskUserQuestion",
            "mcp__search__query",
        ] {
            assert!(!is_evictable_tool(name), "{name}");
        }
    }

    #[test]
    fn a_boundary_clears_only_older_allowed_results() {
        let mut items = history(&[
            ("a", "Read", 2_000),
            ("b", "Skill", 2_000),
            ("c", "Bash", 2_000),
        ]);
        // Clear everything before the last result item: the Skill body stays.
        let boundary = items.len() - 1;
        assert_eq!(prune_old_results(&mut items, boundary), 1);
        let lengths = result_lengths(&items);
        assert_eq!(lengths[0], CLEARED_RESULT.len());
        assert_eq!(lengths[1], 2_000, "a Skill body is never cleared");
        assert_eq!(lengths[2], 2_000, "the newest result is kept");
        // Idempotent.
        assert_eq!(prune_old_results(&mut items, boundary), 0);
    }

    #[test]
    fn errors_images_and_short_results_are_never_candidates() {
        let mut items = vec![
            assistant_tool("e", "Read"),
            ChatItem::Message {
                role: "user".into(),
                content: vec![Content::ToolResult {
                    tool_use_id: "e".into(),
                    content: "x".repeat(4_000),
                    is_error: true,
                    images: Vec::new(),
                    diff: Vec::new(),
                    diff_stats: None,
                }],
            },
            assistant_tool("i", "Read"),
            ChatItem::Message {
                role: "user".into(),
                content: vec![Content::ToolResult {
                    tool_use_id: "i".into(),
                    content: "x".repeat(4_000),
                    is_error: false,
                    images: vec![super::super::types::InlineImage {
                        media_type: "image/png".into(),
                        data: "AA".into(),
                    }],
                    diff: Vec::new(),
                    diff_stats: None,
                }],
            },
            assistant_tool("s", "Read"),
            result_item("s", "short"),
        ];
        let end = items.len();
        assert_eq!(prune_old_results(&mut items, end), 0);
    }

    #[test]
    fn keeping_the_newest_results_uses_an_absolute_index() {
        let items = history(&[
            ("a", "Read", 2_000),
            ("b", "Read", 2_000),
            ("c", "Read", 2_000),
            ("d", "Read", 2_000),
            ("e", "Read", 2_000),
            ("f", "Read", 2_000),
            ("g", "Read", 2_000),
        ]);
        let boundary = boundary_keeping_newest(&items, 5);
        // Results sit at indices 1,3,5,7,9,11,13; the 5th-newest is c (5).
        assert_eq!(boundary, 5);
        let mut cleared = items.clone();
        prune_old_results(&mut cleared, boundary);
        let lengths = result_lengths(&cleared);
        assert_eq!(
            lengths,
            vec![
                CLEARED_RESULT.len(),
                CLEARED_RESULT.len(),
                2_000,
                2_000,
                2_000,
                2_000,
                2_000
            ]
        );
    }

    #[test]
    fn a_batch_honours_the_target_and_the_hot_tail() {
        let items = history(&[
            ("a", "Read", 2_000),
            ("b", "Read", 2_000),
            ("c", "Read", 2_000),
            ("d", "Read", 2_000),
            ("e", "Read", 2_000),
            ("f", "Read", 2_000),
            ("g", "Read", 2_000),
            ("h", "Read", 2_000),
        ]);
        // Ask for a small saving: the first eligible result clears.
        assert_eq!(advance_boundary(&items, 0, 100, 1_000), 2);
        // Ask for far more than exists: the hot tail stops the batch.
        let all = advance_boundary(&items, 0, 1_000_000, 1_000);
        let newest = boundary_keeping_newest(&items, KEEP_RECENT_RESULTS);
        assert!(all <= newest, "the batch never enters the newest five");
        // Monotonic.
        assert_eq!(advance_boundary(&items, all, 100, 1_000), all);
    }

    /// The cost that motivated the absolute boundary: the old "keep the newest
    /// five results" rule names its cut from the end, so each appended round
    /// moves the cut and re-writes the provider's cached prefix. A stored
    /// boundary stays put until an explicit batch advances it.
    #[test]
    fn appending_results_does_not_move_the_stored_boundary() {
        let mut items = history(&[
            ("a", "Read", 2_000),
            ("b", "Read", 2_000),
            ("c", "Read", 2_000),
            ("d", "Read", 2_000),
            ("e", "Read", 2_000),
            ("f", "Read", 2_000),
            ("g", "Read", 2_000),
        ]);
        let boundary = advance_boundary(&items, 0, 1, 1_000);
        assert_eq!(boundary, 2, "the batch cleared the first result");
        let newest_before = boundary_keeping_newest(&items, KEEP_RECENT_RESULTS);
        for round in 0..5 {
            items.push(assistant_tool(&format!("n{round}"), "Read"));
            items.push(result_item(&format!("n{round}"), &"x".repeat(2_000)));
        }
        // The count-from-the-end rule moved with every append; the stored
        // boundary did not. No request in between paid for a cache rewrite.
        assert_eq!(
            boundary_keeping_newest(&items, KEEP_RECENT_RESULTS),
            newest_before + 10
        );
        assert_eq!(advance_boundary(&items, boundary, 0, 1_000), boundary);
        // A new batch moves it and never backwards.
        let next = advance_boundary(&items, boundary, 4_000, 1_000);
        assert!(next >= boundary);
        assert_eq!(advance_boundary(&items, next, 0, 1_000), next);
    }

    #[test]
    fn a_boundary_never_moves_backward() {
        let items = history(&[("a", "Read", 2_000), ("b", "Read", 2_000)]);
        assert_eq!(advance_boundary(&items, items.len(), 1_000, 0), items.len());
    }

    #[test]
    fn lossy_keeps_the_summary_and_the_newest_round() {
        let summary = ChatItem::user_text(
            "This session is being continued from a previous conversation that ran out of context. The conversation is summarized below.",
        );
        let items = vec![
            summary.clone(),
            ChatItem::user_text("old prompt"),
            assistant_tool("t", "Read"),
            result_item("t", "old"),
            ChatItem::user_text("middle prompt"),
            ChatItem::user_text("newest prompt"),
        ];
        let trimmed = drop_oldest_rounds(&items, 1).expect("one round");
        assert_eq!(trimmed[0], summary);
        assert!(trimmed
            .iter()
            .any(|i| *i == ChatItem::user_text("middle prompt")));
        assert!(trimmed
            .iter()
            .any(|i| *i == ChatItem::user_text("newest prompt")));
        assert!(!trimmed
            .iter()
            .any(|i| *i == ChatItem::user_text("old prompt")));

        // Dropping more than droppable keeps the newest round.
        let all = drop_oldest_rounds(&items, 99).expect("some round");
        assert!(all
            .iter()
            .any(|i| *i == ChatItem::user_text("newest prompt")));
        assert!(!all
            .iter()
            .any(|i| *i == ChatItem::user_text("middle prompt")));

        // A single round cannot be trimmed.
        let single = items[..2].to_vec();
        assert!(drop_oldest_rounds(&single, 1).is_none());
        assert!(drop_oldest_rounds(&items, 0).is_none());
    }
}
