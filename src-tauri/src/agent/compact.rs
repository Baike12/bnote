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
/// computed. ZCode reserves `min(max_tokens, max(21k, window/8))`: the reply
/// must fit after the input, but a large configured ceiling (72k on a 380k
/// window) must not push the trigger a quarter of the window down; the reserve
/// scales with the window and is capped by the actual reply ceiling.
pub const OUTPUT_RESERVE_TOKENS: u64 = 21_000;
/// Share of the window the reserve may occupy (`~ZCode`'s 8%).
const OUTPUT_RESERVE_PERCENT: u64 = 8;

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
    let scaled = OUTPUT_RESERVE_TOKENS.max(window * OUTPUT_RESERVE_PERCENT / 100);
    let reserve = u64::from(max_tokens).min(scaled).min(window / 2);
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
    let newest = &items[index..];
    if estimate_items(newest) <= keep_budget {
        return (&items[..index], newest);
    }
    // A long tool loop makes "the newest round" the whole turn. Keeping it
    // whole would leave the context where it was and compact again forever;
    // summarizing it all loses the tool outputs the model is working from.
    // Keep the newest suffix that starts at an assistant step (a tool-use
    // step starts a complete pair, a text step is the answer just reached):
    // the summary message is a user turn, so the retained suffix continues
    // the conversation with valid role alternation.
    let mut best: Option<usize> = None;
    for cut in (index + 1)..items.len() {
        if !is_assistant(&items[cut]) {
            continue;
        }
        if estimate_items(&items[cut..]) <= keep_budget {
            best = Some(cut);
            break;
        }
    }
    if let Some(cut) = best {
        if has_summarizable_content(&items[..cut]) {
            return (&items[..cut], &items[cut..]);
        }
    }
    // Nothing in the newest round fits the budget: summarize everything and
    // let the caller re-inject the recent user requests verbatim.
    (items, &[])
}

fn is_assistant(item: &ChatItem) -> bool {
    matches!(item, ChatItem::Message { role, .. } if role == "assistant")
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

/// The token overshoot named by an overflow message, when the provider states
/// it ("prompt is too long: 208813 tokens > 200000 maximum"). `None` when the
/// message carries only the window size or no number at all.
pub fn overflow_gap(message: &str) -> Option<u64> {
    let lower = message.to_ascii_lowercase();
    let at = lower.find("tokens >")?;
    let before = lower[..at].trim_end();
    let used: u64 = before
        .rsplit(|c: char| !c.is_ascii_digit())
        .next()
        .and_then(|s| s.parse().ok())?;
    let after = lower[at + "tokens >".len()..].trim_start();
    let limit: u64 = after
        .split(|c: char| !c.is_ascii_digit())
        .next()
        .and_then(|s| s.parse().ok())?;
    (used > limit).then(|| used - limit)
}

/// Trims the oldest rounds until the dropped size covers `target`: the
/// provider's stated overshoot plus a small margin, or a fifth of the body
/// when the error named no numbers (grok-build's lossy step).
pub fn trim_for_overflow(items: &[ChatItem], target: Option<u64>) -> Option<Vec<ChatItem>> {
    let prompts: Vec<usize> = items
        .iter()
        .enumerate()
        .filter(|(_, item)| is_user_prompt(item))
        .map(|(index, _)| index)
        .collect();
    if prompts.len() < 2 {
        return None;
    }
    let current = estimate_items(items);
    let wanted = target
        .map(|gap| gap.saturating_add(2_000))
        .unwrap_or_else(|| (current / 5).max(1_000));
    let summary_head = items
        .first()
        .filter(|item| is_summary_message(item) && !is_user_prompt(item))
        .cloned();
    let mut chosen: Option<Vec<ChatItem>> = None;
    for keep_from_round in 1..prompts.len() {
        let start = prompts[keep_from_round];
        let mut next = Vec::with_capacity(items.len() - start + 1);
        if let Some(head) = &summary_head {
            next.push(head.clone());
        }
        next.extend_from_slice(&items[start..]);
        if current.saturating_sub(estimate_items(&next)) >= wanted {
            chosen = Some(next);
            break;
        }
    }
    // The loops stops before the newest round is dropped; keep at least one
    // round even when the gap asked for more.
    chosen.or_else(|| {
        let start = prompts[prompts.len() - 1];
        let mut next = Vec::with_capacity(items.len() - start + 1);
        if let Some(head) = &summary_head {
            next.push(head.clone());
        }
        next.extend_from_slice(&items[start..]);
        (!next.is_empty()).then_some(next)
    })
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
            diff_stats: None,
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
        // 200k window, an 8k reply ceiling: the reserve is the ceiling itself,
        // plus the 13k buffer.
        assert_eq!(auto_compact_threshold(200_000, 8_192, 0.0), 178_808);
        // A large configured ceiling is capped at the window's 8% (21k floor
        // below 262.5k), like ZCode: input + full 64k reply need not both fit.
        assert_eq!(auto_compact_threshold(200_000, 64_000, 0.0), 166_000);
        // A 128k window scales the buffer to 10%.
        assert_eq!(auto_compact_threshold(128_000, 8_192, 0.0), 107_008);
        // Small windows no longer collapse to zero: the floor is 60%, above
        // the 55% eviction line.
        assert_eq!(auto_compact_threshold(20_000, 8_192, 0.0), 12_000);
        assert_eq!(auto_compact_threshold(32_000, 8_192, 0.0), 20_608);
        assert_eq!(auto_compact_threshold(1_000_000, 8_192, 0.0), 978_808);
        // 380k with a 72.7k reply ceiling: reserve is the 8% band (30.4k), so
        // the trigger sits at 336.6k instead of 294k.
        assert_eq!(auto_compact_threshold(380_000, 72_704, 0.0), 336_600);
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
        assert_eq!(warn_threshold(200_000, 8_192, 0.0), 158_808);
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
    fn a_round_over_the_keep_budget_keeps_the_newest_fitting_suffix() {
        let assistant = ChatItem::Message {
            role: "assistant".into(),
            content: vec![Content::ToolUse {
                id: "t".into(),
                name: "Read".into(),
                input: serde_json::json!({}),
                input_error: None,
            }],
        };
        let mut items = vec![prompt("older"), prompt("long round")];
        for _ in 0..40 {
            items.push(assistant.clone());
            items.extend(tool_results(1, 4_000));
        }
        let (older, newest) = split_before_last_round(&items, KEEP_ROUND_TOKENS);
        // Keeping the whole round would leave the context where it was and the
        // next request would compact again forever; the newest suffix that
        // starts at an assistant step stays, tool pairs intact.
        assert!(!older.is_empty(), "the older part is still summarized");
        assert!(!newest.is_empty(), "the newest work is kept verbatim");
        assert!(estimate_items(newest) <= KEEP_ROUND_TOKENS);
        assert!(matches!(&newest[0], ChatItem::Message { role, .. } if role == "assistant"));
        // When even the newest single step is over budget, nothing is kept.
        let mut huge = vec![prompt("older"), prompt("long round")];
        huge.push(assistant);
        huge.extend(tool_results(1, 80_000));
        let (older, newest) = split_before_last_round(&huge, KEEP_ROUND_TOKENS);
        assert_eq!(older.len(), huge.len());
        assert!(newest.is_empty());
    }

    #[test]
    fn an_overflow_gap_is_trimmed_by_whole_rounds() {
        let gap = overflow_gap("HTTP 400: prompt is too long: 208813 tokens > 200000 maximum");
        assert_eq!(gap, Some(8_813));
        assert_eq!(
            overflow_gap("maximum context length is 128000 tokens"),
            None
        );
        let mut items = vec![prompt("one"), prompt("two"), prompt("three")];
        items[1] = ChatItem::user_message(&"x".repeat(4_000), &[]);
        items[2] = ChatItem::user_message(&"y".repeat(4_000), &[]);
        let trimmed = trim_for_overflow(&items, Some(2_000)).expect("trimmed");
        assert!(trimmed.len() < items.len(), "older rounds were dropped");
        // The newest round is never dropped.
        assert!(trimmed.iter().any(|item| *item == items[2]));
        // No reported gap falls back to losing a fifth of the body.
        assert!(trim_for_overflow(&items, None).is_some());
        assert!(trim_for_overflow(&items[..1], Some(1)).is_none());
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
