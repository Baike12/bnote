//! Summary-request hygiene: what the summarizer sees, and how much its reply
//! is allowed to cost.
//!
//! The summary call is a full model request. Two things keep it from being the
//! request that finally overflows:
//!
//! - **Images are stripped.** A screenshot costs tokens twice (the pixels and
//!   the base64), and the summarizer only needs the fact that an image was
//!   seen. Claude Code replaces images with `[image]` before summarizing.
//! - **The summary is capped and judged.** Claude Code caps the summary at
//!   20k output tokens; grok-build rejects a reply under 500 characters as a
//!   degenerate summary and retries. Both guards keep a stub from silently
//!   replacing the history.

use super::compact::{estimate_tokens, is_user_prompt};
use super::types::{ChatItem, Content};

/// The summary request's output ceiling (Claude Code's
/// `MAX_OUTPUT_TOKENS_FOR_SUMMARY`).
pub const SUMMARY_MAX_TOKENS: u64 = 20_000;

/// The latest user request is re-injected verbatim when the newest round was
/// too large to keep (Codex keeps its recent user messages within 20k).
pub const RECENT_PROMPTS_TOKENS: u64 = 20_000;

/// How many times the summary request is sent when the reply is empty or
/// degenerate. A retry costs one request; installing a stub costs the
/// conversation.
pub const MAX_SUMMARY_ATTEMPTS: u32 = 2;

/// A degenerate summary is shorter than this (grok-build's floor), scaled down
/// for a small summarized body so a short honest summary is not rejected.
pub const MIN_SUMMARY_CHARS: usize = 500;
pub const MIN_SUMMARY_CHARS_SMALL: usize = 120;

/// Replaces image blocks and tool-result images with a text placeholder. The
/// stored history is not touched; only the summary request body is.
///
/// Stripping changes the request prefix at the first image, so the summary
/// may lose cache from there on. That is the deliberate trade: the alternative
/// is a summary request that carries every screenshot and overflows.
pub fn strip_images(items: &mut [ChatItem]) {
    for item in items.iter_mut() {
        let ChatItem::Message { content, .. } = item;
        for block in content.iter_mut() {
            match block {
                Content::Image { .. } => {
                    *block = Content::Text {
                        text: "[image omitted from compaction summary]".into(),
                    };
                }
                Content::ToolResult {
                    images, content, ..
                } if !images.is_empty() => {
                    let count = images.len();
                    images.clear();
                    if !content.is_empty() {
                        content.push('\n');
                    }
                    content.push_str(&format!(
                        "[{count} image(s) omitted from compaction summary]"
                    ));
                }
                _ => {}
            }
        }
    }
}

/// Caps a text at `max_tokens` of [`estimate_tokens`], appending a marker when
/// cut.
///
/// The cap is measured in tokens, not characters: CJK characters cost two of
/// every three, so a fixed "three characters per token" limit overshoots the
/// budget by 2x on Chinese text. The largest fitting prefix is binary-searched
/// for (the estimate is monotone in prefix length), which also never splits a
/// character.
pub fn cap_text(text: &str, max_tokens: u64) -> String {
    if estimate_tokens(text) <= max_tokens {
        return text.to_string();
    }
    let marker = "\n…[truncated to fit the summary budget]";
    // A budget too small for the marker drops it instead of overshooting.
    let marker = if estimate_tokens(marker) < max_tokens {
        marker
    } else {
        ""
    };
    let budget = max_tokens.saturating_sub(estimate_tokens(marker));
    let chars: Vec<char> = text.chars().collect();
    let (mut lo, mut hi) = (0usize, chars.len());
    while lo < hi {
        let mid = (lo + hi).div_ceil(2);
        let prefix: String = chars[..mid].iter().collect();
        if estimate_tokens(&prefix) <= budget {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    let head: String = chars[..lo].iter().collect();
    format!("{head}{marker}")
}

/// The text of the last user prompt, with attached images counted. `None`
/// when the history has no user prompt.
pub fn latest_user_prompt(items: &[ChatItem]) -> Option<String> {
    let item = items.iter().rev().find(|item| is_user_prompt(item))?;
    let ChatItem::Message { content, .. } = item;
    let mut text = String::new();
    let mut images = 0usize;
    for block in content {
        match block {
            Content::Text { text: block } => {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(block);
            }
            Content::Image { .. } => images += 1,
            _ => {}
        }
    }
    if images > 0 {
        text.push_str(&format!("\n[{images} image(s) attached]"));
    }
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// The text of a user prompt item (text blocks only, images counted).
fn prompt_text(item: &ChatItem) -> Option<String> {
    if !is_user_prompt(item) {
        return None;
    }
    let ChatItem::Message { content, .. } = item;
    let mut text = String::new();
    let mut images = 0usize;
    for block in content {
        match block {
            Content::Text { text: block } => {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(block);
            }
            Content::Image { .. } => images += 1,
            _ => {}
        }
    }
    if images > 0 {
        text.push_str(&format!("\n[{images} image(s) attached]"));
    }
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// The user message appended after a summary when the newest round was too
/// large to keep verbatim: the recent user requests, newest first, within the
/// budget (Codex keeps recent user messages the same way). Keeping more than
/// the last one preserves the constraints the user stated a few rounds back,
/// which a summary often compresses into a paraphrase.
pub fn recent_prompts_block(items: &[ChatItem], budget: u64) -> Option<ChatItem> {
    let mut prompts: Vec<String> = Vec::new();
    for item in items.iter().rev() {
        let Some(text) = prompt_text(item) else {
            continue;
        };
        if prompts.iter().any(|existing| existing == &text) {
            continue;
        }
        prompts.push(text);
        if prompts.len() >= 5 {
            break;
        }
    }
    if prompts.is_empty() {
        return None;
    }
    let mut body = String::new();
    for (index, prompt) in prompts.iter().enumerate() {
        if index > 0 {
            body.push_str("\n\n");
        }
        body.push_str(&format!("{}. {prompt}", index + 1));
    }
    let body = cap_text(&body, budget);
    Some(ChatItem::user_text(&format!(
        "The user's recent requests (verbatim; the newest round was too large to keep), most recent first:\n\n{body}"
    )))
}

/// True when a summary is too short to be a summary of a body this size.
pub fn is_degenerate_summary(text: &str, body_tokens: u64) -> bool {
    let floor = (body_tokens / 4).clamp(MIN_SUMMARY_CHARS_SMALL as u64, MIN_SUMMARY_CHARS as u64);
    (text.trim().chars().count() as u64) < floor
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool_result(id: &str, text: &str, images: usize) -> Content {
        Content::ToolResult {
            tool_use_id: id.into(),
            content: text.into(),
            is_error: false,
            images: (0..images)
                .map(|_| super::super::types::InlineImage {
                    media_type: "image/png".into(),
                    data: "AA".into(),
                })
                .collect(),
            diff: Vec::new(),
            diff_stats: None,
        }
    }

    #[test]
    fn images_are_replaced_not_deleted() {
        let mut items = vec![
            ChatItem::Message {
                role: "user".into(),
                content: vec![Content::Image {
                    media_type: "image/png".into(),
                    data: "AA".into(),
                }],
            },
            ChatItem::Message {
                role: "user".into(),
                content: vec![tool_result("t", "read output", 2)],
            },
        ];
        strip_images(&mut items);
        match &items[0] {
            ChatItem::Message { content, .. } => {
                assert!(
                    matches!(&content[0], Content::Text { text } if text.contains("image omitted"))
                );
            }
        }
        match &items[1] {
            ChatItem::Message { content, .. } => match &content[0] {
                Content::ToolResult {
                    images, content, ..
                } => {
                    assert!(images.is_empty());
                    assert!(content.contains("read output"));
                    assert!(content.contains("2 image(s) omitted"));
                }
                _ => panic!("not a tool result"),
            },
        }
    }

    #[test]
    fn a_summary_cap_keeps_character_boundaries() {
        let text = "中".repeat(10_000);
        let capped = cap_text(&text, 100);
        assert!(estimate_tokens(&capped) <= 110, "the cap holds");
        assert!(capped.contains("[truncated"));
        assert!(capped.chars().count() < text.chars().count());
    }

    #[test]
    fn recent_prompts_are_kept_newest_first_within_budget() {
        let items = vec![
            ChatItem::user_text("first request"),
            ChatItem::user_text("second request"),
            ChatItem::user_text("<system-reminder>today</system-reminder>"),
            ChatItem::user_text("third request"),
        ];
        let block = recent_prompts_block(&items, 1_000).expect("block");
        let ChatItem::Message { content, .. } = block else {
            panic!("not a message");
        };
        let Content::Text { text } = &content[0] else {
            panic!("not text");
        };
        let third = text.find("third request").expect("newest");
        let second = text.find("second request").expect("second");
        let first = text.find("first request").expect("first");
        assert!(third < second && second < first, "newest first: {text}");
        assert!(estimate_tokens(text) <= 1_100);
        assert!(recent_prompts_block(&[], 1_000).is_none());
    }

    #[test]
    fn the_latest_prompt_prefers_the_last_real_prompt() {
        let items = vec![
            ChatItem::user_text("first"),
            ChatItem::user_text("<system-reminder>Today's date is ...</system-reminder>"),
        ];
        assert_eq!(latest_user_prompt(&items), Some("first".to_string()));
        let block = recent_prompts_block(&items, RECENT_PROMPTS_TOKENS).expect("block");
        match block {
            ChatItem::Message { content, .. } => {
                assert!(matches!(&content[0], Content::Text { text } if text.contains("first")));
            }
        }
        assert_eq!(latest_user_prompt(&[]), None);
    }

    #[test]
    fn a_stub_summary_is_degenerate() {
        assert!(is_degenerate_summary("已总结", 20_000));
        assert!(!is_degenerate_summary(&"x".repeat(500), 20_000));
        // The floor scales with the body between 120 and 500 characters: a
        // 1k-token body demands 250, a 800-token body only 200.
        assert!(is_degenerate_summary(&"x".repeat(249), 1_000));
        assert!(!is_degenerate_summary(&"x".repeat(200), 800));
        assert!(is_degenerate_summary(&"x".repeat(100), 800));
    }
}
