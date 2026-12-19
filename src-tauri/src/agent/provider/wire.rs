//! Wire shapes for both protocols and the SSE framing.

use super::*;

/// Anthropic content block: the wire shape of each Text/Image/ToolUse/ToolResult variant.
pub(super) fn anthropic_block(c: &Content) -> Value {
    match c {
        Content::Text { text } => json!({"type": "text", "text": text}),
        // The wire name of the thinking text is `thinking`, not `text`. A
        // redacted block goes back as the opaque block the vendor issued.
        Content::Thinking {
            text,
            signature,
            redacted,
        } => match redacted {
            Some(data) => json!({"type": "redacted_thinking", "data": data}),
            None => json!({"type": "thinking", "thinking": text, "signature": signature}),
        },
        // Images only occur in user messages (see ChatItem::user_message).
        Content::Image { media_type, data } => json!({
            "type": "image",
            "source": {"type": "base64", "media_type": media_type, "data": data},
        }),
        Content::ToolUse {
            id, name, input, ..
        } => {
            json!({"type": "tool_use", "id": id, "name": name, "input": input})
        }
        // Without images keep the plain string shape (the least common multiple of
        // the existing session records and the compatibility endpoint); with images
        // the content switches to a blocks array (text + image), the standard
        // shape for tool_result in the official Anthropic protocol.
        Content::ToolResult {
            tool_use_id,
            content,
            is_error,
            images,
            ..
        } if images.is_empty() => {
            json!({
                "type": "tool_result",
                "tool_use_id": tool_use_id,
                "content": content,
                "is_error": is_error,
            })
        }
        Content::ToolResult {
            tool_use_id,
            content,
            is_error,
            images,
            ..
        } => {
            let mut blocks = Vec::with_capacity(1 + images.len());
            if !content.is_empty() {
                blocks.push(json!({"type": "text", "text": content}));
            }
            for img in images {
                blocks.push(json!({
                    "type": "image",
                    "source": {"type": "base64", "media_type": img.media_type, "data": img.data},
                }));
            }
            json!({
                "type": "tool_result",
                "tool_use_id": tool_use_id,
                "content": blocks,
                "is_error": is_error,
            })
        }
    }
}

/// OpenAI user message content: without images stay a plain string (the existing
/// shape, compatible with older endpoints), with images switch to a multi-part
/// array (text + image_url data URL).
pub(super) fn openai_user_content(text_parts: &[String], images: &[Content]) -> Value {
    if images.is_empty() {
        return json!(text_parts.join("\n\n"));
    }
    let mut parts: Vec<Value> = Vec::new();
    if !text_parts.is_empty() {
        parts.push(json!({"type": "text", "text": text_parts.join("\n\n")}));
    }
    for img in images {
        let Content::Image { media_type, data } = img else {
            continue;
        };
        parts.push(json!({
            "type": "image_url",
            "image_url": {"url": format!("data:{};base64,{}", media_type, data)},
        }));
    }
    json!(parts)
}

/// ChatItem[] → OpenAI messages array. A non-empty system prompt goes first;
/// assistant text + tool_calls; user messages go through openai_user_content;
/// tool results become one tool message each — the OpenAI protocol only
/// accepts text parts in tool messages, so the screenshots attached to a
/// ToolResult cannot be carried (the same convention as dropping images in the
/// assistant branch); the text explanation survives, so the model does not
/// believe it saw the image.
pub(super) fn openai_messages(system: &str, items: &[ChatItem]) -> Vec<Value> {
    let mut messages: Vec<Value> = Vec::new();
    if !system.is_empty() {
        messages.push(json!({"role": "system", "content": system}));
    }
    for item in items {
        // ChatItem currently has only the Message variant; adding a variant later
        // fails to compile here, which forces wiring the new variant into message
        // assembly.
        let ChatItem::Message { role, content } = item;
        if role == "assistant" {
            let mut text = String::new();
            let mut thinking = String::new();
            let mut tool_calls: Vec<&Content> = Vec::new();
            for c in content {
                match c {
                    Content::Text { text: t } => text.push_str(t),
                    Content::Thinking { text: t, .. } => thinking.push_str(t),
                    Content::ToolUse { .. } => tool_calls.push(c),
                    // Images only occur in user messages by construction; should one
                    // appear here it could not be carried anyway (OpenAI assistant
                    // content rejects image parts), so drop it.
                    Content::Image { .. } => {}
                    Content::ToolResult { .. } => {}
                }
            }
            let mut msg = json!({"role": "assistant"});
            if !thinking.is_empty() {
                // MiniMax / DeepSeek convention: the reasoning rides on the
                // assistant message and must be kept when passing it back.
                msg["reasoning_content"] = json!(thinking);
            }
            if !text.is_empty() {
                msg["content"] = json!(text);
            }
            if !tool_calls.is_empty() {
                let calls: Vec<Value> = tool_calls
                    .iter()
                    .enumerate()
                    .map(|(i, c)| match c {
                        Content::ToolUse {
                            id, name, input, ..
                        } => json!({
                            "id": id,
                            "type": "function",
                            "function": {
                                "name": name,
                                "arguments": input.to_string(),
                            },
                            "index": i,
                        }),
                        _ => json!({}),
                    })
                    .collect();
                msg["tool_calls"] = json!(calls);
            }
            if text.is_empty() && tool_calls.is_empty() {
                msg["content"] = json!("");
            }
            messages.push(msg);
        } else {
            // user message or tool results
            let mut text_parts: Vec<String> = Vec::new();
            let mut images: Vec<Content> = Vec::new();
            let mut results: Vec<&Content> = Vec::new();
            for c in content {
                match c {
                    Content::Text { text } => text_parts.push(text.clone()),
                    // Thinking belongs to an assistant message; a user message
                    // never carries one, so there is nothing to drop here.
                    Content::Thinking { .. } => {}
                    Content::Image { .. } => images.push(c.clone()),
                    Content::ToolResult { .. } => results.push(c),
                    Content::ToolUse { .. } => {}
                }
            }
            if !text_parts.is_empty() || !images.is_empty() {
                messages.push(json!({
                    "role": "user",
                    "content": openai_user_content(&text_parts, &images),
                }));
            }
            let mut result_images: Vec<Content> = Vec::new();
            for r in results {
                if let Content::ToolResult {
                    tool_use_id,
                    content,
                    images,
                    ..
                } = r
                {
                    messages.push(json!({
                        "role": "tool",
                        "tool_call_id": tool_use_id,
                        "content": content,
                    }));
                    result_images.extend(images.iter().map(|img| Content::Image {
                        media_type: img.media_type.clone(),
                        data: img.data.clone(),
                    }));
                }
            }
            // An OpenAI tool message accepts text parts only, so an image a
            // tool produced (a Read of a screenshot, a rendered preview) would
            // otherwise be dropped. Deliver it in one user message after every
            // tool result of this turn: the protocol requires all tool
            // responses to follow the assistant message before anything else.
            if !result_images.is_empty() {
                messages.push(json!({
                    "role": "user",
                    "content": openai_user_content(
                        &["Images from the tool result above.".to_string()],
                        &result_images,
                    ),
                }));
            }
        }
    }
    messages
}

/// The positions in the Anthropic `tools` array that carry a cache breakpoint:
/// the last tool always, plus the last built-in tool when MCP tools follow it.
/// MCP tools are declared after the built-ins, so the second marker keeps the
/// built-in schemas cached when a server's catalog changes.
pub(super) fn tool_cache_markers(tools: &[ToolDef]) -> Vec<usize> {
    let Some(last) = tools.len().checked_sub(1) else {
        return Vec::new();
    };
    let last_builtin = tools.iter().rposition(|tool| tool.mcp_server.is_none());
    match last_builtin {
        Some(index) if index != last => vec![index, last],
        _ => vec![last],
    }
}

/// Anthropic `message_start` usage: input_tokens excludes cache reads and writes,
/// so the occupancy has to sum all three.
pub(super) fn anthropic_start_usage(message: &Value) -> Option<TokenUsage> {
    let usage = message.get("usage")?;
    let count = |key: &str| usage.get(key).and_then(|v| v.as_u64()).unwrap_or(0);
    let input = count("input_tokens")
        + count("cache_creation_input_tokens")
        + count("cache_read_input_tokens");
    let output = count("output_tokens");
    (input > 0 || output > 0).then_some(TokenUsage {
        input,
        output,
        cache_read: count("cache_read_input_tokens"),
    })
}

/// Anthropic `message_delta` carries the cumulative output_tokens. Some
/// gateways (MiniMax's Anthropic-compatible endpoint) skip the usage on
/// `message_start` entirely and put the whole picture here instead
/// (input_tokens + cache_read_input_tokens + output_tokens) — without picking
/// the input side up, the reported context occupancy degenerates to the
/// output alone. The official API keeps input on message_start only, so a
/// zero here must not clear what message_start reported.
pub(super) fn anthropic_output_usage(
    current: Option<TokenUsage>,
    usage: &Value,
) -> Option<TokenUsage> {
    let count = |key: &str| usage.get(key).and_then(|v| v.as_u64()).unwrap_or(0);
    let mut next = current.unwrap_or_default();
    let input = count("input_tokens")
        + count("cache_creation_input_tokens")
        + count("cache_read_input_tokens");
    if input > 0 {
        next.input = input;
        next.cache_read = count("cache_read_input_tokens");
    }
    let output = count("output_tokens");
    if output > 0 {
        next.output = output;
    }
    (next.input > 0 || next.output > 0).then_some(next)
}

/// Usage at the end of an OpenAI-compatible stream (the request has to carry
/// stream_options.include_usage).
/// Some gateways name the fields input/output_tokens; accept those too.
pub(super) fn openai_usage(v: &Value) -> Option<TokenUsage> {
    let usage = v.get("usage")?;
    if usage.is_null() {
        return None;
    }
    let count = |keys: [&str; 2]| {
        keys.iter()
            .find_map(|k| usage.get(*k).and_then(|v| v.as_u64()))
            .unwrap_or(0)
    };
    let input = count(["prompt_tokens", "input_tokens"]);
    let output = count(["completion_tokens", "output_tokens"]);
    let cache_read = usage
        .pointer("/prompt_tokens_details/cached_tokens")
        .and_then(|v| v.as_u64())
        .or_else(|| {
            // DeepSeek's own API reports the cached share of prompt_tokens as
            // prompt_cache_hit_tokens (prompt_tokens = hit + miss), without
            // the OpenAI nested details object.
            usage
                .get("prompt_cache_hit_tokens")
                .and_then(|v| v.as_u64())
        })
        .unwrap_or(0);
    (input > 0 || output > 0).then_some(TokenUsage {
        input,
        output,
        cache_read,
    })
}

/// A parsed tool call goes into the turn and is returned for the ordered
/// `blocks` list. A malformed `input_json` is recorded as `input_error` instead
/// of silently becoming `{}`: the session answers that call with an
/// InputValidationError and the model gets a chance to retry.
pub(super) fn push_tool_call(
    turn: &mut TurnResult,
    id: String,
    name: String,
    args: &str,
) -> Content {
    // The API tool name is the Claude Code-aligned one; a legacy name from an
    // old gateway or a replayed history is normalized here once, so events,
    // history and permissions all downstream see a single vocabulary.
    let name = crate::agent::tools::canonical(&name).to_string();
    let call = match parse_tool_input(args) {
        Ok(input) => Content::ToolUse {
            id,
            name,
            input,
            input_error: None,
        },
        Err(error) => Content::ToolUse {
            id,
            name,
            input: json!({}),
            input_error: Some(error),
        },
    };
    turn.tool_calls.push(call.clone());
    call
}

pub(super) fn parse_tool_input(args: &str) -> Result<Value, String> {
    if args.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(args).map_err(|e| format!("invalid JSON in tool input: {}", e))
}

pub(super) fn truncate(s: &str, n: usize) -> String {
    if s.len() <= n {
        s.to_string()
    } else {
        let mut out = s.chars().take(n).collect::<String>();
        out.push('…');
        out
    }
}

pub(super) fn uuid_like() -> String {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64 ^ d.as_secs())
        .unwrap_or(0)
        .to_string()
}

/// Incremental SSE parser: yields complete `data:` payloads.
pub(super) struct SseParser {
    buf: Vec<u8>,
}

impl SseParser {
    pub(super) fn new() -> SseParser {
        SseParser { buf: Vec::new() }
    }

    pub(super) fn feed(&mut self, bytes: &[u8]) -> Vec<String> {
        self.buf.extend_from_slice(bytes);
        let mut out = Vec::new();
        loop {
            let Some(pos) = find_double_newline(&self.buf) else {
                break;
            };
            let block = String::from_utf8_lossy(&self.buf[..pos]).to_string();
            self.buf.drain(..pos + 2);
            let mut data = String::new();
            for line in block.lines() {
                if let Some(rest) = line.strip_prefix("data:") {
                    if !data.is_empty() {
                        data.push('\n');
                    }
                    data.push_str(rest.trim_start());
                }
            }
            if !data.is_empty() {
                out.push(data);
            }
        }
        out
    }
}

pub(super) fn find_double_newline(buf: &[u8]) -> Option<usize> {
    for i in 0..buf.len().saturating_sub(1) {
        if buf[i] == b'\n' && buf[i + 1] == b'\n' {
            return Some(i);
        }
        if i + 3 < buf.len() && &buf[i..i + 4] == b"\r\n\r\n" {
            return Some(i + 1);
        }
    }
    None
}
