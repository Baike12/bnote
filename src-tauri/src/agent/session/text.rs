//! Text helpers shared by the turns, subagents and compaction.

use super::*;

/// Whether a restored path is an instruction or memory file, which the frozen
/// context message already re-reads for every request.
pub(super) fn is_instruction_path(path: &std::path::Path) -> bool {
    matches!(
        path.file_name().and_then(|name| name.to_str()),
        Some("AGENTS.md" | "AGENTS.local.md" | "CLAUDE.md" | "MEMORY.md" | "agent.md")
    )
}

/// One parsed tool call of an assistant message.
pub(super) struct ToolCall {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) input: Value,
    pub(super) input_error: Option<String>,
}

/// A child's session id: the parent id plus the per-spawn key (the same
/// unique directory name the transcript lives in). It must be unique among the
/// parent's children — the children map, the request log and the panel's
/// routing all key on it.
pub(super) fn subagent_session_id(parent: &str, spawn_key: &str) -> String {
    format!("{parent}-{spawn_key}")
}

/// How many tool calls the history holds: what a run without a report actually
/// did, so the tool result can say more than "empty".
pub(super) fn count_tool_uses(items: &[ChatItem]) -> usize {
    let mut count = 0;
    for item in items {
        let ChatItem::Message { content, .. } = item;
        count += content
            .iter()
            .filter(|c| matches!(c, Content::ToolUse { .. }))
            .count();
    }
    count
}

/// The text of the child's **last** assistant message: the report.
///
/// Only the last message counts. Walking back to the newest message that has
/// any text (the previous shape) returned the opening line — "I'll explore the
/// backend structure" — as the report whenever the run stopped on a tool call,
/// so a child that had read thirty files reported one sentence. An empty result
/// means "no report", which the caller states explicitly instead.
pub(super) fn last_assistant_text(items: &[ChatItem]) -> String {
    let Some(ChatItem::Message { content, .. }) = items
        .iter()
        .rev()
        .find(|item| matches!(item, ChatItem::Message { role, .. } if role == "assistant"))
    else {
        return String::new();
    };
    content
        .iter()
        .filter_map(|c| match c {
            Content::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Drops a trailing assistant message whose tool calls have no results yet: a
/// fork must not inherit a half-finished tool round (CC's
/// `filterIncompleteToolCalls`).
pub(super) fn drop_incomplete_tail(items: &mut Vec<ChatItem>) {
    let Some(ChatItem::Message { role, content }) = items.last() else {
        return;
    };
    if role != "assistant" {
        return;
    }
    // An unpaired tool_use is an interrupted round; a thinking-only tail is the
    // same interruption caught mid-thought (and replaying thinking without the
    // tool call it reasoned about is meaningless — cc strips trailing thinking).
    let has_tool_use = content.iter().any(|c| matches!(c, Content::ToolUse { .. }));
    let has_payload = content
        .iter()
        .any(|c| matches!(c, Content::Text { .. } | Content::ToolUse { .. }));
    if has_tool_use || !has_payload {
        items.pop();
    }
}

/// Removes the `<analysis>` drafting block and unwraps a `<summary>` wrapper
/// — the scratchpad and the echoed control tags stay out of the continued
/// history (Claude Code's formatCompactSummary, grok-build's summary
/// neutralization).
pub(super) fn clean_summary(text: &str) -> String {
    let mut out = text.to_string();
    // One or more analysis blocks; a stray opening tag is dropped as well.
    loop {
        let Some(start) = out.find("<analysis>") else {
            break;
        };
        let Some(relative_end) = out[start..].find("</analysis>") else {
            out.replace_range(start..start + "<analysis>".len(), "");
            continue;
        };
        let end = start + relative_end + "</analysis>".len();
        out.replace_range(start..end, "");
    }
    out = out.replace("<analysis>", "").replace("</analysis>", "");
    if let (Some(start), Some(end)) = (out.find("<summary>"), out.rfind("</summary>")) {
        if end > start {
            out = out[start + "<summary>".len()..end].to_string();
        }
    }
    out = out.replace("<summary>", "").replace("</summary>", "");
    while out.contains("\n\n\n") {
        out = out.replace("\n\n\n", "\n\n");
    }
    out.trim().to_string()
}

/// The old name: the summarizer now also unwraps `<summary>`, so callers use
/// `clean_summary`; this alias keeps the existing tests honest.
#[allow(dead_code)]
pub(super) fn strip_analysis(text: &str) -> String {
    clean_summary(text)
}

/// A file-friendly plan name from the plan's first heading or line.
pub(super) fn plan_slug(plan: &str) -> String {
    let first = plan
        .lines()
        .map(|line| line.trim_start_matches('#').trim())
        .find(|line| !line.is_empty())
        .unwrap_or("plan");
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in first.chars() {
        if ch.is_alphanumeric() {
            for lower in ch.to_lowercase() {
                slug.push(lower);
            }
            last_dash = false;
        } else if !last_dash && !slug.is_empty() {
            slug.push('-');
            last_dash = true;
        }
        if slug.chars().count() >= 40 {
            break;
        }
    }
    let slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        "plan".to_string()
    } else {
        slug
    }
}
