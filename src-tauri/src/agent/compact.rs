//! Context compaction: budget arithmetic and the shapes the replacement
//! history can take.
//!
//! Three layers, in the order the four production agents this project measures
//! against run them (Claude Code, Codex, grok-build, ZCode):
//!
//! 1. **Evict** old tool results locally, well below the window (see
//!    [`super::evict`]). No model call, and the model can re-read anything it
//!    still needs.
//! 2. **Summarize** the history at the threshold, keeping the newest round
//!    verbatim (ZCode, Codex) and re-reading the files the model was working
//!    on (Claude Code, ZCode).
//! 3. **Retry the ladder** when the provider rejects a request anyway: evict,
//!    then summarize, then drop the oldest rounds (grok-build's Verbatim →
//!    Fitted → Lossy).
//!
//! This module holds the pure rules only; the session owns the model call, the
//! history write and the disk reads.

use super::evict::EVICT_AT_PERCENT;
use super::types::{ChatItem, Content};

/// Output tokens held free below the window before an input threshold is
/// computed. ZCode reserves `max(max_tokens, 21k)`; the floor matters because
/// the reply itself must fit after the input, and a configured `max_tokens`
/// above it raises the reserve.
pub const OUTPUT_RESERVE_TOKENS: u64 = 21_000;

/// Headroom kept between the threshold and the window's end (Claude Code's
/// 13k, the same number its cache math uses). Scaled down for small windows.
pub const BUFFER_TOKENS: u64 = 13_000;

/// The lowest share of the window the arithmetic threshold may occupy. It
/// must stay above the eviction line so the cheap layer always runs first; a
/// 20k window used to compute a threshold of 0 and compact on every turn.
const MIN_THRESHOLD_PERCENT: u64 = 60;

/// The warning fires this many tokens before the threshold (Claude Code's
/// warning buffer).
pub const WARN_BEFORE_TOKENS: u64 = 20_000;

/// Retries of a summary request that is itself too long for the window.
pub const MAX_SUMMARY_RETRIES: u32 = 3;

/// The newest round is kept verbatim only within this many tokens (Codex
/// keeps its recent user messages within 20k).
pub const KEEP_ROUND_TOKENS: u64 = 20_000;

/// Files re-read into the fresh history after a compaction (Claude Code and
/// ZCode use five).
pub const RESTORE_FILES: usize = 5;
/// Per-file budget of a restored file, in estimated tokens.
pub const RESTORE_FILE_TOKENS: u64 = 5_000;
/// Total budget of the restored batch, in estimated tokens.
pub const RESTORE_TOTAL_TOKENS: u64 = 50_000;
/// Budget of each non-file block restored after a compaction (the todo list and
/// the approved plan), in estimated tokens.
pub const RESTORE_CONTEXT_TOKENS: u64 = 5_000;

/// The token count auto-compact triggers at.
///
/// The reserve keeps the reply inside the window; the buffer keeps headroom
/// between the trigger and the end. Both scale down with the window, and the
/// threshold never falls below 60% of it: the arithmetic path must stay above
/// the 55% eviction line, otherwise a small window compacts on every turn
/// (20k used to compute 0).
///
/// `ratio` (a definition's `compaction.threshold`) replaces the arithmetic
/// when set; it is clamped so a misconfiguration cannot disable the trigger or
/// make it fire on an empty history. A deliberate ratio below the eviction
/// line is the user asking for earlier compaction, like Claude Code's
/// percentage override.
pub fn auto_compact_threshold(window: u64, max_tokens: u32, ratio: f64) -> u64 {
    if window == 0 {
        return 0;
    }
    if ratio > 0.0 {
        return (ratio.clamp(0.3, 1.0) * window as f64) as u64;
    }
    let reserve = u64::from(max_tokens)
        .max(OUTPUT_RESERVE_TOKENS)
        .min(window / 2);
    let buffer = BUFFER_TOKENS.min(window / 10);
    window
        .saturating_sub(reserve)
        .saturating_sub(buffer)
        .max(window.saturating_mul(MIN_THRESHOLD_PERCENT) / 100)
}

/// The occupancy a "context is running low" notice fires at: the warning
/// buffer before the threshold, but never below the eviction line (a small
/// window would otherwise warn at zero).
pub fn warn_threshold(window: u64, max_tokens: u32, ratio: f64) -> u64 {
    auto_compact_threshold(window, max_tokens, ratio)
        .saturating_sub(WARN_BEFORE_TOKENS)
        .max(window.saturating_mul(EVICT_AT_PERCENT) / 100)
}

/// The opening of the synthetic message a compaction leaves behind. It is a
/// user-role message the user never typed, so no round or anchor may start at
/// it (a second compaction summarizes it like any other history, not as a
/// fresh user turn).
pub const SUMMARY_PREAMBLE: &str =
    "This session is being continued from a previous conversation that ran out of context";

/// Whether a user message is the compaction summary.
pub fn is_summary_message(item: &ChatItem) -> bool {
    match item {
        ChatItem::Message { content, .. } => content.iter().any(
            |c| matches!(c, Content::Text { text } if text.trim_start().starts_with(SUMMARY_PREAMBLE)),
        ),
    }
}

/// Text the loop injected as a user message: compaction summaries, injected
/// reminders (`<system-reminder>`) and the output-token recovery prompt. None
/// of them starts a round; a boundary that lands on one summarizes the real
/// prompt and keeps only the synthetic line.
fn is_synthetic_text(text: &str) -> bool {
    let trimmed = text.trim_start();
    trimmed.starts_with(SUMMARY_PREAMBLE)
        || trimmed.starts_with("<system-reminder>")
        || trimmed.starts_with("Output token limit hit.")
}

/// Whether an item carries only loop-injected text (a compaction summary, a
/// system reminder, the output-token recovery prompt). Nothing in it is work
/// the user or the model did, so a compaction over only these would just
/// re-summarize its own summary.
pub fn is_synthetic_item(item: &ChatItem) -> bool {
    match item {
        ChatItem::Message { role, content } if role == "user" => content
            .iter()
            .all(|c| matches!(c, Content::Text { text } if is_synthetic_text(text))),
        _ => false,
    }
}

/// Whether the slice to summarize holds any real conversation at all. The
/// head of a just-compacted history is the summary plus synthetic reminders;
/// re-running on them would replace a summary with a summary.
pub fn has_summarizable_content(items: &[ChatItem]) -> bool {
    items.iter().any(|item| !is_synthetic_item(item))
}

/// Whether an item is a prompt the user typed (a user role without a tool
/// result, and not a synthetic message). Rounds are delimited by these; tool
/// results ride in user-role messages as well, so the role alone says nothing.
pub fn is_user_prompt(item: &ChatItem) -> bool {
    match item {
        ChatItem::Message { role, content } => {
            role == "user"
                && !content
                    .iter()
                    .any(|c| matches!(c, Content::ToolResult { .. }))
                && !content
                    .iter()
                    .any(|c| matches!(c, Content::Text { text } if is_synthetic_text(text)))
        }
    }
}

/// Splits the history into the part to summarize and the newest round, which
/// stays verbatim.
///
/// A history with a single round has nothing older to summarize: the older
/// half is empty and the newest round is the whole history, so the caller's
/// "nothing older" check skips. (Returning the whole history as *older* made
/// a single round look like an over-budget round, and the caller summarized
/// the only prompt away.)
pub fn split_before_last_round(items: &[ChatItem], keep_budget: u64) -> (&[ChatItem], &[ChatItem]) {
    let Some(index) = items.iter().rposition(is_user_prompt) else {
        return (&[], items);
    };
    if index == 0 {
        return (&[], items);
    }
    let kept = &items[index..];
    // A long tool loop makes "the newest round" the whole turn: keeping it
    // would leave the context where it was, and the next request would pass
    // the threshold again — a compaction that compacts nothing, in a loop.
    // Past the budget the round is summarized like everything else and the
    // restored files carry what the model was holding.
    if estimate_items(kept) > keep_budget {
        return (items, &[]);
    }
    (&items[..index], kept)
}

/// The summary request's message list: the session's frozen context message,
/// the history being summarized, then the prompt.
///
/// It must share its prefix with every real request — same context message,
/// same system prompt, same tool catalog — because that is what makes the
/// summary read the prompt cache instead of paying for the whole history
/// again. Claude Code forks the main loop for this reason; ZCode notes that a
/// different tool set means the request misses the cache entirely.
pub fn summary_request(context: Option<&str>, body: &[ChatItem], prompt: &str) -> Vec<ChatItem> {
    let mut request = Vec::with_capacity(body.len() + 2);
    if let Some(context) = context {
        request.push(ChatItem::user_text(context));
    }
    request.extend_from_slice(body);
    request.push(ChatItem::user_text(prompt));
    request
}

/// Rough token total of a message list (the same estimate the context card
/// uses; only budgets decide on it, never the occupancy display).
pub fn estimate_items(items: &[ChatItem]) -> u64 {
    items
        .iter()
        .map(|item| match item {
            ChatItem::Message { content, .. } => content
                .iter()
                .map(|block| match block {
                    Content::Text { text } | Content::Thinking { text, .. } => {
                        estimate_tokens(text)
                    }
                    Content::Image { .. } => 1_500,
                    Content::ToolUse { name, input, .. } => {
                        estimate_tokens(name)
                            + serde_json::to_string(input)
                                .map(|json| estimate_tokens(&json))
                                .unwrap_or(0)
                    }
                    Content::ToolResult { content, .. } => estimate_tokens(content),
                })
                .sum::<u64>(),
        })
        .sum()
}

/// Drops the oldest round so a request that is itself too long can be retried.
/// `None` when no round can be dropped without emptying the input.
pub fn trim_oldest_round(items: &[ChatItem]) -> Option<Vec<ChatItem>> {
    let second = items
        .iter()
        .enumerate()
        .skip(1)
        .find(|(_, item)| is_user_prompt(item))
        .map(|(index, _)| index)?;
    Some(items[second..].to_vec())
}

/// Whether a provider error means "the request was longer than the window".
///
/// Only this class advances the overflow ladder. A rate limit, an auth failure
/// or an output-token error must surface as it is — compacting on those would
/// delete history and retry into the same failure.
pub fn is_context_overflow(message: &str) -> bool {
    let text = message.to_ascii_lowercase();
    const SIGNALS: &[&str] = &[
        "prompt_too_long",
        "prompt is too long",
        "context_length_exceeded",
        "context_window_exceeded",
        "modelcontextwindowexceeded",
        "maximum context length",
        "input is too long",
        "too many input tokens",
        "exceeds the maximum number of tokens",
        "tokens exceeded",
    ];
    if SIGNALS.iter().any(|signal| text.contains(signal)) {
        return true;
    }
    // Anthropic's overload class carries the status instead of a phrase.
    text.contains("http 413")
}

/// The neutralized form of one file for the restored batch: whole when it fits
/// `budget`, head-only when not (the model can Read the rest with an offset).
pub fn restore_excerpt(text: &str, budget: u64) -> String {
    let limit = budget as usize * 3;
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let head: String = text.chars().take(limit).collect();
    format!("{head}\n…[rest of this file omitted; read it with an offset to see more]")
}

/// Rough token estimate of a text: CJK characters cost two of every three, the
/// rest one. The provider's usage stays the source of truth for occupancy;
/// this only sizes budgets the session cannot measure.
pub fn estimate_tokens(text: &str) -> u64 {
    let mut cjk = 0u64;
    let mut other = 0u64;
    for ch in text.chars() {
        let code = ch as u32;
        if (0x3400..=0x9FFF).contains(&code) {
            cjk += 1;
        } else {
            other += 1;
        }
    }
    (cjk * 2 + other).div_ceil(3)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(text: &str) -> Content {
        Content::ToolResult {
            tool_use_id: "t".into(),
            content: text.into(),
            is_error: false,
            images: Vec::new(),
            diff: Vec::new(),
        }
    }

    fn prompt(text: &str) -> ChatItem {
        ChatItem::user_text(text)
    }

    fn tool_results(count: usize, size: usize) -> Vec<ChatItem> {
        (0..count)
            .map(|_| ChatItem::Message {
                role: "user".into(),
                content: vec![result(&"x".repeat(size))],
            })
            .collect()
    }

    #[test]
    fn the_threshold_reserves_the_reply_and_the_buffer() {
        // 200k window, a small reply: 21k reserve, 13k buffer.
        assert_eq!(auto_compact_threshold(200_000, 8_192, 0.0), 166_000);
        // A configured ceiling above the floor raises the reserve: the reply
        // must still fit after the input.
        assert_eq!(auto_compact_threshold(200_000, 64_000, 0.0), 123_000);
        // A 128k window keeps the same reserve and scales the buffer to 10%.
        assert_eq!(auto_compact_threshold(128_000, 8_192, 0.0), 94_200);
        // Small windows no longer collapse to zero: the floor is 60%, above
        // the 55% eviction line.
        assert_eq!(auto_compact_threshold(20_000, 8_192, 0.0), 12_000);
        assert_eq!(auto_compact_threshold(32_000, 8_192, 0.0), 19_200);
        assert_eq!(auto_compact_threshold(1_000_000, 8_192, 0.0), 966_000);
    }

    #[test]
    fn the_arithmetic_threshold_always_sits_above_the_eviction_line() {
        for window in [10_000, 20_000, 32_000, 64_000, 128_000, 200_000, 1_000_000] {
            let threshold = auto_compact_threshold(window, 8_192, 0.0);
            assert!(
                threshold * 100 > window * 55,
                "{window}: {threshold} must stay above the eviction line"
            );
            assert!(
                threshold < window,
                "{window}: the threshold leaves headroom"
            );
        }
    }

    #[test]
    fn a_ratio_replaces_the_arithmetic() {
        assert_eq!(auto_compact_threshold(200_000, 8_192, 0.7), 140_000);
        // Out of range ratios are clamped, never disabling the trigger. An
        // explicit ratio below the eviction line is the user's own choice.
        assert_eq!(auto_compact_threshold(200_000, 8_192, 0.01), 60_000);
        assert_eq!(auto_compact_threshold(200_000, 8_192, 9.0), 200_000);
    }

    #[test]
    fn an_empty_window_never_triggers() {
        assert_eq!(auto_compact_threshold(0, 8_192, 0.0), 0);
    }

    #[test]
    fn the_warning_fires_before_the_threshold_but_not_at_zero() {
        assert_eq!(warn_threshold(200_000, 8_192, 0.0), 146_000);
        // A 20k window warns at the eviction line (11k), just below its 12k
        // threshold, instead of at a negative number.
        assert_eq!(warn_threshold(20_000, 8_192, 0.0), 11_000);
    }

    #[test]
    fn injected_messages_are_not_round_boundaries() {
        let items = vec![
            prompt("the real request"),
            ChatItem::user_text("<system-reminder>Today's date is ...</system-reminder>"),
        ];
        let (older, newest) = split_before_last_round(&items, KEEP_ROUND_TOKENS);
        assert!(older.is_empty());
        assert_eq!(newest.len(), 2);

        let recovery =
            ChatItem::user_text("Output token limit hit. Resume directly — no apology, no recap.");
        assert!(!is_user_prompt(&recovery));
        assert!(!is_user_prompt(&ChatItem::user_text(&format!(
            "{SUMMARY_PREAMBLE}."
        ))));
        assert!(!is_user_prompt(&ChatItem::Message {
            role: "user".into(),
            content: vec![result("tool output")],
        }));
        assert!(is_user_prompt(&prompt("typed")));
    }

    #[test]
    fn the_newest_round_is_split_off_for_the_summarizer() {
        let items = vec![
            prompt("first"),
            ChatItem::Message {
                role: "assistant".into(),
                content: vec![Content::Text { text: "a1".into() }],
            },
            prompt("second"),
            ChatItem::Message {
                role: "user".into(),
                content: vec![result("tool output")],
            },
        ];
        let (older, newest) = split_before_last_round(&items, KEEP_ROUND_TOKENS);
        assert_eq!(older.len(), 2);
        assert_eq!(newest.len(), 2);
        assert!(matches!(&newest[0], ChatItem::Message { role, .. } if role == "user"));
    }

    #[test]
    fn a_single_round_has_nothing_to_summarize() {
        let items = vec![
            prompt("only"),
            ChatItem::Message {
                role: "assistant".into(),
                content: vec![Content::Text {
                    text: "reply".into(),
                }],
            },
        ];
        let (older, newest) = split_before_last_round(&items, KEEP_ROUND_TOKENS);
        assert!(older.is_empty());
        assert_eq!(newest.len(), 2);
    }

    #[test]
    fn a_round_over_the_keep_budget_is_summarized_too() {
        let mut items = vec![prompt("older"), prompt("long round")];
        items.extend(tool_results(40, 4_000));
        let (older, newest) = split_before_last_round(&items, KEEP_ROUND_TOKENS);
        // Keeping it would leave the context where it was and the next
        // request would compact again, forever.
        assert_eq!(older.len(), items.len());
        assert!(newest.is_empty());
    }

    #[test]
    fn the_summary_request_shares_the_prefix_a_real_request_has() {
        let context = "instructions and memory";
        let history = vec![
            prompt("first"),
            ChatItem::Message {
                role: "assistant".into(),
                content: vec![Content::Text { text: "a1".into() }],
            },
            prompt("second"),
        ];
        let real = summary_request(Some(context), &history, "a new prompt");
        let (older, _) = split_before_last_round(&history, KEEP_ROUND_TOKENS);
        let summary = summary_request(Some(context), older, "summarize");
        // Everything up to the appended prompt is byte-identical, which is the
        // condition for the summary to read the cache.
        assert_eq!(&summary[..older.len() + 1], &real[..older.len() + 1]);
        assert_eq!(&summary[older.len() + 1], &ChatItem::user_text("summarize"));
    }

    #[test]
    fn a_summary_only_head_has_nothing_to_summarize() {
        let summary = ChatItem::user_text(&format!(
            "{SUMMARY_PREAMBLE}. The conversation is summarized below: ..."
        ));
        let reminder = ChatItem::user_text("<system-reminder>today</system-reminder>");
        let tool_result = ChatItem::Message {
            role: "user".into(),
            content: vec![result("file contents")],
        };
        assert!(is_synthetic_item(&summary));
        assert!(is_synthetic_item(&reminder));
        assert!(!is_synthetic_item(&tool_result));
        assert!(!has_summarizable_content(&[summary.clone(), reminder]));
        assert!(!has_summarizable_content(&[]));
        assert!(has_summarizable_content(&[summary, tool_result]));
    }

    #[test]
    fn a_compaction_summary_is_never_a_round_boundary() {
        let summary = ChatItem::user_text(&format!("{SUMMARY_PREAMBLE}."));
        assert!(!is_user_prompt(&summary));
        let items = vec![summary.clone(), prompt("after the summary")];
        let (older, newest) = split_before_last_round(&items, KEEP_ROUND_TOKENS);
        assert_eq!(older.len(), 1);
        assert_eq!(newest.len(), 1);
    }

    #[test]
    fn a_too_long_summary_request_drops_its_oldest_round() {
        let items = vec![prompt("one"), prompt("two"), prompt("three")];
        let trimmed = trim_oldest_round(&items).unwrap_or_default();
        assert_eq!(trimmed.len(), 2);
        assert_eq!(trimmed[0], prompt("two"));
        // One round cannot be trimmed further.
        assert!(trim_oldest_round(&items[2..]).is_none());
    }

    #[test]
    fn overflow_is_recognized_across_providers() {
        for message in [
            "HTTP 400: prompt is too long: 208813 tokens > 200000 maximum",
            "HTTP 400: This model's maximum context length is 128000 tokens",
            "context_length_exceeded",
            "ModelContextWindowExceeded",
            "HTTP 413: request entity too large",
        ] {
            assert!(is_context_overflow(message), "{message}");
        }
        for message in [
            "HTTP 401: invalid api key",
            "HTTP 429: rate limit exceeded",
            "HTTP 400: max_tokens must be less than the context window",
            "HTTP 500: upstream error",
        ] {
            assert!(!is_context_overflow(message), "{message}");
        }
    }

    #[test]
    fn a_restored_file_is_whole_until_its_budget() {
        let small = "a".repeat(100);
        assert_eq!(restore_excerpt(&small, 1_000), small);
        let large = "a".repeat(10_000);
        let excerpt = restore_excerpt(&large, 1_000);
        assert!(excerpt.contains("rest of this file omitted"));
        assert!(excerpt.chars().count() < large.chars().count());
    }
}
