//! LLM providers: Anthropic Messages API + OpenAI-compatible chat completions,
//! both streamed over SSE and normalized into AgentEvents.

use super::cancel::Abort;
use super::request_log::{RequestLog, RequestMeta};
use super::types::{AgentEvent, ChatItem, Content, TokenUsage, ToolDef, TurnResult};
use futures::StreamExt;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;

/// Connect timeout: fail fast when the endpoint is unreachable instead of hanging.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Stream idle timeout: the model stream is treated as failed when not a single
/// byte arrives within this window. It also bounds the wait for the response
/// **head** (see `post_stream`): `reqwest` has no request timeout of its own, so
/// a gateway that accepts the request and then stays mute would otherwise hold
/// the turn open with no event at all — the panel stays "generating" and the
/// next send is silently swallowed.
///
/// Without it, a half-open gateway/network makes `stream.next().await` never
/// return → the session stays `running` → every later send is rejected with
/// SESSION_BUSY; the front end only raises a toast that vanishes after a few
/// seconds, so the user just sees "sending again does nothing". Reasoning
/// models keep emitting thinking_delta while they think, so 180s of real
/// silence leaves exactly one explanation: a hung gateway.
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(180);

/// Retries for one request, matching Claude Code's `DEFAULT_MAX_RETRIES`.
const MAX_RETRIES: usize = 10;

/// Request-body keys the builder owns. A thinking-level patch may map any
/// gateway-specific field, but not these: changing them changes *which*
/// conversation is sent, not how the reasoning channel is spelled.
const RESERVED_BODY_KEYS: [&str; 7] = [
    "model",
    "stream",
    "messages",
    "system",
    "tools",
    "max_tokens",
    "input",
];
/// The error string that means "the user stopped the turn" — the session turns
/// it into a normal turn end, not an error bubble.
pub const ABORTED: &str = "ABORTED";

/// One streaming attempt failed in a way worth repeating: nothing has been shown
/// to the user yet, so the request can be replayed from scratch.
#[derive(Debug)]
enum StreamFailure {
    Aborted,
    Retryable(String),
    Fatal(String),
}

impl From<StreamFailure> for String {
    fn from(f: StreamFailure) -> String {
        match f {
            StreamFailure::Aborted => ABORTED.to_string(),
            StreamFailure::Retryable(m) | StreamFailure::Fatal(m) => m,
        }
    }
}

/// The message of a failure without consuming it (the record writes it, then
/// the loop turns it into the user-facing error).
fn failure_message(failure: &StreamFailure) -> &str {
    match failure {
        StreamFailure::Aborted => ABORTED,
        StreamFailure::Retryable(m) | StreamFailure::Fatal(m) => m,
    }
}

/// Exponential backoff with jitter: 0.5s, 1s, 2s … capped at 32s.
fn backoff(attempt: usize) -> Duration {
    let base = 500u64.saturating_mul(1u64 << attempt.min(6));
    let capped = base.min(32_000);
    // Deterministic-enough jitter without a rand dependency.
    let jitter = (std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0))
        % 250;
    Duration::from_millis(capped + jitter)
}

/// Retry policy for an HTTP status: 429 and 5xx are transient, everything else
/// is a real answer from the endpoint.
fn retryable_status(status: reqwest::StatusCode) -> bool {
    status.as_u16() == 429 || status.as_u16() == 529 || status.is_server_error()
}

/// Fetches the next stream chunk under the idle timeout (tests inject a shorter one).
///
/// `None` = the stream ended normally; `Err` = idle timeout (no gateway response)
/// or a connection error.
async fn next_chunk_with<S, E>(
    stream: &mut S,
    idle: Duration,
) -> Result<Option<bytes::Bytes>, String>
where
    S: futures::Stream<Item = Result<bytes::Bytes, E>> + Unpin,
    E: std::fmt::Display,
{
    match tokio::time::timeout(idle, stream.next()).await {
        Ok(Some(chunk)) => chunk.map(Some).map_err(|e| format!("stream: {}", e)),
        Ok(None) => Ok(None),
        Err(_) => Err(format!(
            "模型流空闲超时({}s 没有任何数据):网关或网络无响应,请重试",
            idle.as_secs()
        )),
    }
}

async fn next_chunk<S>(stream: &mut S) -> Result<Option<bytes::Bytes>, String>
where
    S: futures::Stream<Item = Result<bytes::Bytes, reqwest::Error>> + Unpin,
{
    next_chunk_with(stream, STREAM_IDLE_TIMEOUT).await
}

/// The same read, but a stop from the user wins immediately instead of waiting
/// for the idle timeout: an aborted turn must release the panel, not hang until
/// the gateway gives up.
async fn next_chunk_abort<S>(
    stream: &mut S,
    abort: &Arc<Abort>,
) -> Result<Option<bytes::Bytes>, StreamFailure>
where
    S: futures::Stream<Item = Result<bytes::Bytes, reqwest::Error>> + Unpin,
{
    if abort.is_aborted() {
        return Err(StreamFailure::Aborted);
    }
    tokio::select! {
        _ = abort.wait() => Err(StreamFailure::Aborted),
        chunk = next_chunk_with(stream, STREAM_IDLE_TIMEOUT) => match chunk {
            Ok(v) => Ok(v),
            Err(e) => Err(StreamFailure::Retryable(e)),
        },
    }
}

/// Anthropic content block: the wire shape of each Text/Image/ToolUse/ToolResult variant.
fn anthropic_block(c: &Content) -> Value {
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
fn openai_user_content(text_parts: &[String], images: &[Content]) -> Value {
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
fn openai_messages(system: &str, items: &[ChatItem]) -> Vec<Value> {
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
fn tool_cache_markers(tools: &[ToolDef]) -> Vec<usize> {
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
fn anthropic_start_usage(message: &Value) -> Option<TokenUsage> {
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
fn anthropic_output_usage(current: Option<TokenUsage>, usage: &Value) -> Option<TokenUsage> {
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
fn openai_usage(v: &Value) -> Option<TokenUsage> {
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
        .unwrap_or(0);
    (input > 0 || output > 0).then_some(TokenUsage {
        input,
        output,
        cache_read,
    })
}

/// Per-request options: the ceiling the loop may raise, and the turn's
/// cancellation token.
pub struct TurnOptions {
    pub max_tokens: Option<u32>,
    pub abort: Arc<Abort>,
    /// Request the model's reasoning channel. The wire field depends on the
    /// protocol (see [`Provider::apply_thinking`]); the streamed reasoning
    /// arrives back as ThinkingDelta events either way.
    pub thinking: bool,
    /// Debug record of this conversation (`None` = recording is off). Every
    /// attempt of this request is written to it (see [`RequestLog`]).
    pub log: Option<Arc<RequestLog>>,
    /// The session that issued the request. Recorded per line: subagents share
    /// their parent's file, so the lines must stay attributable.
    pub session: String,
    /// What the request is for, recorded in the log: turn | compact | title |
    /// subagent.
    pub purpose: &'static str,
    /// Whether this request writes the cache breakpoint. A sidecar request
    /// (the compaction summary) is appended to a prefix the next real turn
    /// will reuse: its breakpoint stays on the last message the prefix shares
    /// (Claude Code's `skipCacheWrite`), so the summary prompt and reply are
    /// not cached and the next turn reuses what it had.
    pub cache_write: bool,
}

pub struct Provider {
    pub kind: String, // "anthropic" | "openai"
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub max_tokens: u32,
    /// The catalog entry this provider was built from. Kept on the request
    /// path so a session can say which model it is running, and so a subagent
    /// can compare against it.
    pub provider_id: String,
    pub model_id: String,
    /// The catalog says this model accepts images. Read gates its image branch
    /// on it, so a non-vision model never receives an image block.
    pub vision: bool,
    /// The selected thinking level and its merge patch (see
    /// [`super::models::ThinkingLevel`]).
    pub thinking_level: String,
    thinking_patch: Value,
    /// The model's `off` level patch: what the request needs when the
    /// reasoning channel is switched off (a gateway-specific "disabled" field,
    /// or a delete for Anthropic).
    thinking_off_patch: Value,
    client: reqwest::Client,
}

impl Provider {
    /// Builds a client for one resolved catalog entry.
    pub fn from_resolved(resolved: &super::models::ResolvedModel) -> Provider {
        let kind = resolved.protocol.clone();
        let base = if resolved.base_url.is_empty() {
            if kind == "anthropic" {
                "https://api.anthropic.com".to_string()
            } else {
                "https://api.openai.com/v1".to_string()
            }
        } else {
            resolved.base_url.trim_end_matches('/').to_string()
        };
        Provider {
            kind,
            base_url: base,
            api_key: resolved.api_key.clone(),
            model: resolved.model.clone(),
            max_tokens: resolved.max_tokens.max(1024),
            provider_id: resolved.provider_id.clone(),
            model_id: resolved.model_id.clone(),
            vision: resolved.vision,
            thinking_level: resolved.thinking_level.clone(),
            thinking_patch: resolved.patch.clone(),
            thinking_off_patch: resolved.off_patch.clone(),
            client: reqwest::Client::builder()
                .connect_timeout(CONNECT_TIMEOUT)
                .build()
                .unwrap_or_else(|_| reqwest::Client::new()),
        }
    }

    /// The same endpoint and thinking level with a different wire model id:
    /// what an `Agent` tool `model` override means when the catalog does not
    /// list that id.
    pub fn with_model(&self, model: &str, max_tokens: u32) -> Provider {
        Provider {
            kind: self.kind.clone(),
            base_url: self.base_url.clone(),
            api_key: self.api_key.clone(),
            model: model.to_string(),
            max_tokens: max_tokens.max(1024),
            provider_id: self.provider_id.clone(),
            model_id: model.to_string(),
            // A raw id the catalog does not know: keep the parent's capability
            // rather than guessing. A wrong `true` surfaces as the provider's
            // own API error; a wrong `false` would silently hide images.
            vision: self.vision,
            thinking_level: self.thinking_level.clone(),
            thinking_patch: self.thinking_patch.clone(),
            thinking_off_patch: self.thinking_off_patch.clone(),
            client: self.client.clone(),
        }
    }

    /// Injects the reasoning-channel fields of the model's thinking level.
    ///
    /// The mapping is data (the settings page edits it), not a guess: the
    /// patch of the selected level is merged into the request body, and a
    /// request with the channel switched off applies the model's `off` level
    /// — the only place that knows how this gateway disables reasoning.
    fn apply_thinking(&self, body: &mut Value, thinking: bool) {
        let patch = if thinking {
            &self.thinking_patch
        } else {
            &self.thinking_off_patch
        };
        // A patch always lands on an object body; a level whose patch is not an
        // object is a configuration error that normalize already repaired.
        if patch.is_object() {
            // The patch is user data (agent.json), merged at the body root. The
            // keys below are owned by the request builder: a level that renamed
            // `model` or nulled `messages` would ship a conversation the picker
            // and the record never describe. Everything else stays free, which
            // is the point of a hand-written mapping.
            let mut safe = patch.clone();
            if let Some(map) = safe.as_object_mut() {
                for key in RESERVED_BODY_KEYS {
                    map.remove(key);
                }
            }
            super::models::merge_patch(body, &safe);
        }
    }

    /// Streams one turn with the default options (no token override, a fresh
    /// cancellation token). Used by tests and by callers that cannot be
    /// interrupted.
    pub async fn stream_turn(
        &self,
        system: &str,
        items: &[ChatItem],
        tools: &[ToolDef],
        sink: &(dyn Fn(AgentEvent) + Send + Sync),
    ) -> Result<TurnResult, String> {
        let opts = TurnOptions {
            max_tokens: None,
            abort: Abort::new(),
            thinking: false,
            log: None,
            session: String::new(),
            purpose: "turn",
            cache_write: true,
        };
        self.stream_turn_with(system, items, tools, sink, &opts)
            .await
    }

    /// Streams one turn. Emits TextDelta events; returns the assembled turn.
    ///
    /// Retries the whole request (up to `MAX_RETRIES`, exponential backoff) when
    /// the failure happened before anything reached the user: a connect error,
    /// a 429/5xx, or a stream that died with no delta emitted. Once a delta is
    /// out, replaying would duplicate text, so the error surfaces instead.
    pub async fn stream_turn_with(
        &self,
        system: &str,
        items: &[ChatItem],
        tools: &[ToolDef],
        sink: &(dyn Fn(AgentEvent) + Send + Sync),
        opts: &TurnOptions,
    ) -> Result<TurnResult, String> {
        if self.kind == "anthropic" {
            self.stream_anthropic(system, items, tools, sink, opts)
                .await
        } else {
            self.stream_openai(system, items, tools, sink, opts).await
        }
    }

    /// POSTs the request, retrying transport failures and 429/5xx with backoff.
    /// A stop from the user cancels both the request and the wait.
    ///
    /// `log`/`request` are the conversation's debug record: every attempt that
    /// did not produce a stream is written there (`phase: "http"`), so a retry
    /// storm is visible after the fact. The error text is recorded in full; the
    /// user-facing message still truncates.
    ///
    /// Two rules keep a slow gateway from reading as "sending does nothing":
    ///
    /// 1. **The wait for the response head is bounded** by the same `idle`
    ///    budget the body uses. `reqwest` has no request timeout of its own
    ///    (the client sets only `connect_timeout`), so a gateway that accepted
    ///    the request and then stays mute left the turn silent forever — the
    ///    panel kept "generating" with no event, and the next send was
    ///    swallowed by the busy guard.
    /// 2. **Every retry is announced** through `sink`. This loop used to retry
    ///    up to `MAX_RETRIES` (minutes of backoff) without emitting anything,
    ///    so a burst of 429/5xx after a stopped turn looked exactly like a dead
    ///    panel. The stream path already announces its retries; the HTTP path
    ///    must too.
    async fn post_stream(
        &self,
        url: &str,
        body: &str,
        abort: &Arc<Abort>,
        anthropic: bool,
        log: Option<&RequestLog>,
        request: u64,
        sink: &(dyn Fn(AgentEvent) + Send + Sync),
        idle: Duration,
    ) -> Result<reqwest::Response, String> {
        let mut attempt = 0usize;
        loop {
            let sent = tokio::select! {
                _ = abort.wait() => {
                    if let Some(log) = log {
                        log.error(request, ABORTED);
                    }
                    return Err(ABORTED.to_string());
                }
                r = async {
                    let mut req = self
                        .client
                        .post(url)
                        .header("content-type", "application/json")
                        .header("authorization", format!("Bearer {}", self.api_key));
                    if anthropic {
                        req = req
                            .header("anthropic-version", "2023-06-01")
                            .header("x-api-key", &self.api_key);
                    }
                    let sent = tokio::time::timeout(idle, req.body(body.to_string()).send()).await;
                    match sent {
                        Ok(Ok(resp)) => Ok(resp),
                        Ok(Err(e)) => Err(format!("request: {e}")),
                        // Dropping the send future closes the connection: the
                        // same transport cancel a user stop performs, so a mute
                        // gateway cannot keep the turn open on our side.
                        Err(_) => Err(format!(
                            "等待模型响应超时({}s):网关没有返回任何数据",
                            idle.as_secs()
                        )),
                    }
                } => r,
            };
            let retry_msg = match sent {
                Ok(resp) if resp.status().is_success() => return Ok(resp),
                Ok(resp) => {
                    let status = resp.status();
                    // The error body is read under the same bound: a stalled
                    // body on a 429 must not hang the turn a second time.
                    let text = match tokio::time::timeout(idle, resp.text()).await {
                        Ok(Ok(text)) => text,
                        Ok(Err(_)) => String::new(),
                        Err(_) => "<响应体读取超时>".to_string(),
                    };
                    if let Some(log) = log {
                        log.http_attempt(request, attempt, Some(status.as_u16()), &text);
                    }
                    let msg = format!("HTTP {}: {}", status, truncate(&text, 500));
                    if !retryable_status(status) {
                        if let Some(log) = log {
                            log.error(request, &msg);
                        }
                        return Err(msg);
                    }
                    msg
                }
                Err(msg) => {
                    if let Some(log) = log {
                        log.http_attempt(request, attempt, None, &msg);
                    }
                    msg
                }
            };
            if attempt >= MAX_RETRIES {
                if let Some(log) = log {
                    log.error(request, &retry_msg);
                }
                return Err(retry_msg);
            }
            let delay = backoff(attempt);
            attempt += 1;
            // Same wording as the stream path's retry notice: one shape for
            // "the provider failed, a retry is running".
            sink(AgentEvent::Notice {
                text: format!(
                    "请求失败({}),{}s 后重试 {}/{}",
                    truncate(&retry_msg, 160),
                    delay.as_secs_f32(),
                    attempt,
                    MAX_RETRIES
                ),
            });
            tokio::select! {
                _ = abort.wait() => {
                    if let Some(log) = log {
                        log.error(request, ABORTED);
                    }
                    return Err(ABORTED.to_string());
                }
                _ = tokio::time::sleep(delay) => {}
            }
        }
    }

    // ------------------------------------------------------------------
    // Anthropic /v1/messages
    // ------------------------------------------------------------------
    async fn stream_anthropic(
        &self,
        system: &str,
        items: &[ChatItem],
        tools: &[ToolDef],
        sink: &(dyn Fn(AgentEvent) + Send + Sync),
        opts: &TurnOptions,
    ) -> Result<TurnResult, String> {
        let mut messages: Vec<Value> = Vec::new();
        for item in items {
            if let ChatItem::Message { role, content } = item {
                let blocks: Vec<Value> = content.iter().map(anthropic_block).collect();
                messages.push(json!({"role": role, "content": blocks}));
            }
        }
        // Claude Code caches the conversation prefix: the newest message carries
        // the breakpoint, so each turn re-reads only what it appended. A sidecar
        // request (a compaction summary) moves the breakpoint one message back:
        // the message after it is the sidecar prompt, and the next real turn
        // appends to the prefix before it.
        let breakpoint = if opts.cache_write {
            messages.len().wrapping_sub(1)
        } else {
            messages.len().saturating_sub(2)
        };
        if let Some(last) = messages.get_mut(breakpoint) {
            if let Some(blocks) = last.get_mut("content").and_then(|c| c.as_array_mut()) {
                if let Some(block) = blocks.last_mut() {
                    block["cache_control"] = json!({"type": "ephemeral"});
                }
            }
        }
        let mut tools_json: Vec<Value> = tools
            .iter()
            .map(|t| {
                json!({
                    "name": t.name,
                    "description": t.description,
                    "input_schema": t.input_schema,
                })
            })
            .collect();
        for index in tool_cache_markers(tools) {
            if let Some(tool) = tools_json.get_mut(index) {
                tool["cache_control"] = json!({"type": "ephemeral"});
            }
        }

        let mut body = json!({
            "model": self.model,
            "max_tokens": opts.max_tokens.unwrap_or(self.max_tokens),
            "stream": true,
            "messages": messages,
        });
        self.apply_thinking(&mut body, opts.thinking);
        // A pure Q&A session has no tools: omit the tools field entirely instead of
        // sending an empty array.
        if !tools_json.is_empty() {
            body["tools"] = json!(tools_json);
        }
        if !system.is_empty() {
            // Block array (not a bare string) so the system prompt carries its own
            // cache breakpoint. The static prefix and the per-session tail are
            // separate blocks: editing the tail (environment, git status) must
            // not invalidate the cached prefix (CC's dynamic boundary).
            let (static_part, dynamic_part) = super::prompt::split_cache(system);
            let mut blocks = Vec::new();
            if !static_part.trim().is_empty() {
                blocks.push(json!({
                    "type": "text",
                    "text": static_part.trim(),
                    "cache_control": {"type": "ephemeral"},
                }));
            }
            if !dynamic_part.trim().is_empty() {
                blocks.push(json!({
                    "type": "text",
                    "text": dynamic_part.trim(),
                }));
            }
            body["system"] = json!(blocks);
        }

        let url = format!("{}/v1/messages", self.base_url);
        let body_text = body.to_string();
        let log = opts.log.as_deref();
        let mut attempt = 0usize;
        loop {
            let request = match log {
                Some(log) => log.begin(
                    &RequestMeta {
                        session: &opts.session,
                        purpose: opts.purpose,
                        url: &url,
                        protocol: "anthropic",
                        model: &self.model,
                        thinking: opts.thinking,
                    },
                    &body,
                ),
                None => 0,
            };
            let resp = self
                .post_stream(
                    &url,
                    &body_text,
                    &opts.abort,
                    true,
                    log,
                    request,
                    sink,
                    STREAM_IDLE_TIMEOUT,
                )
                .await?;
            let status = resp.status().as_u16();
            let content_type = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            // Frame-level recording is env-gated (`BNOTE_CASSETTE_DIR`); it
            // writes the exact bytes this attempt receives, so a replay test
            // sees the same SSE frames and chunk boundaries.
            let cassette = super::cassette::begin(
                "anthropic",
                &url,
                &self.model,
                &opts.session,
                opts.purpose,
                opts.thinking,
                status,
                &body,
            );
            let mut turn = TurnResult::default();
            let outcome = self
                .read_anthropic_stream(
                    resp,
                    sink,
                    &opts.abort,
                    &mut turn,
                    log,
                    request,
                    cassette.as_ref(),
                )
                .await;
            if let Some(cassette) = &cassette {
                cassette.finish(content_type.as_deref(), outcome.is_ok());
            }
            match outcome {
                Ok(()) => {
                    // A stream that ends without `message_delta` never carried a
                    // stop reason: the gateway closed the connection mid-message
                    // (observed on long tool-loop turns). Replay is only safe
                    // while nothing reached the user; afterwards the partial
                    // output is kept and the truncation is said out loud — a
                    // silent end reads like the model ignored the task.
                    if turn.stop_reason.is_empty() {
                        let emitted = !turn.text.is_empty() || !turn.tool_calls.is_empty();
                        if !emitted {
                            let msg = "模型流提前结束(网关未发送 stop 事件)".to_string();
                            if let Some(log) = log {
                                log.error(request, &msg);
                            }
                            return Err(StreamFailure::Retryable(msg).into());
                        }
                        sink(AgentEvent::Notice {
                            text: "模型流提前中断,本轮回复可能不完整".to_string(),
                        });
                        turn.stop_reason = "stream_truncated".to_string();
                    }
                    if let Some(log) = log {
                        log.response(request, status, &turn);
                    }
                    return Ok(turn);
                }
                Err(StreamFailure::Aborted) => {
                    if let Some(log) = log {
                        log.error(request, ABORTED);
                    }
                    return Err(ABORTED.to_string());
                }
                Err(failure) => {
                    if let Some(log) = log {
                        log.error(request, failure_message(&failure));
                    }
                    let emitted = !turn.text.is_empty() || !turn.tool_calls.is_empty();
                    if emitted || attempt >= MAX_RETRIES {
                        return Err(failure.into());
                    }
                    let delay = backoff(attempt);
                    attempt += 1;
                    match &failure {
                        StreamFailure::Retryable(msg) => sink(AgentEvent::Notice {
                            text: format!(
                                "请求失败({}),{}s 后重试 {}/{}",
                                truncate(msg, 160),
                                delay.as_secs_f32(),
                                attempt,
                                MAX_RETRIES
                            ),
                        }),
                        _ => {}
                    }
                    tokio::select! {
                        _ = opts.abort.wait() => return Err(ABORTED.to_string()),
                        _ = tokio::time::sleep(delay) => {}
                    }
                }
            }
        }
    }

    async fn read_anthropic_stream(
        &self,
        resp: reqwest::Response,
        sink: &(dyn Fn(AgentEvent) + Send + Sync),
        abort: &Arc<Abort>,
        turn: &mut TurnResult,
        log: Option<&RequestLog>,
        request: u64,
        cassette: Option<&super::cassette::Interaction>,
    ) -> Result<(), StreamFailure> {
        let mut state = AnthropicStreamState::default();
        let mut sse = SseParser::new();
        let mut stream = resp.bytes_stream();
        while let Some(bytes) = next_chunk_abort(&mut stream, abort).await? {
            if let Some(cassette) = cassette {
                cassette.push_chunk(&bytes);
            }
            for event in sse.feed(&bytes) {
                if let Some(log) = log {
                    log.sse(request, &event);
                }
                let v: Value = match serde_json::from_str(&event) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                for out in state.apply(turn, &v)? {
                    sink(out);
                }
            }
        }
        Ok(())
    }
}

/// Incremental state of one Anthropic SSE stream. `apply` folds one parsed
/// `data:` event into the turn and returns the UI events it produces — pure
/// logic, unit-testable without an HTTP fixture.
#[derive(Default)]
struct AnthropicStreamState {
    /// The tool_use block being streamed: (id, name, partial input JSON).
    current_tool: Option<(String, String, String)>,
    /// The thinking block being streamed: (text, signature, redacted data).
    current_thinking: Option<(String, String, Option<String>)>,
    /// Index into `blocks` of the text block being streamed (text deltas of one
    /// content block merge into it, so block boundaries survive).
    current_text: Option<usize>,
}

impl AnthropicStreamState {
    fn apply(
        &mut self,
        turn: &mut TurnResult,
        v: &Value,
    ) -> Result<Vec<AgentEvent>, StreamFailure> {
        match v["type"].as_str() {
            Some("message_start") => {
                turn.usage = anthropic_start_usage(&v["message"]);
                Ok(Vec::new())
            }
            Some("content_block_start") => {
                let block = &v["content_block"];
                match block["type"].as_str() {
                    Some("tool_use") => {
                        self.current_tool = Some((
                            block["id"].as_str().unwrap_or_default().to_string(),
                            block["name"].as_str().unwrap_or_default().to_string(),
                            String::new(),
                        ));
                    }
                    Some("thinking") | Some("redacted_thinking") => {
                        // A redacted block normally arrives complete in
                        // `content_block_start`; some gateways still stream it
                        // with thinking_delta/signature_delta, so keep both.
                        self.current_thinking = Some((
                            block["thinking"].as_str().unwrap_or_default().to_string(),
                            block["signature"].as_str().unwrap_or_default().to_string(),
                            block["data"].as_str().map(str::to_string),
                        ));
                    }
                    Some("text") => {
                        self.current_text = Some(turn.blocks.len());
                        turn.blocks.push(Content::Text {
                            text: String::new(),
                        });
                    }
                    _ => {}
                }
                Ok(Vec::new())
            }
            Some("content_block_delta") => {
                let delta = &v["delta"];
                match delta["type"].as_str() {
                    Some("text_delta") => {
                        let text = delta["text"].as_str().unwrap_or_default();
                        turn.text.push_str(text);
                        if let Some(index) = self.current_text {
                            if let Some(Content::Text { text: buf }) = turn.blocks.get_mut(index) {
                                buf.push_str(text);
                            }
                        }
                        Ok(vec![AgentEvent::TextDelta {
                            text: text.to_string(),
                        }])
                    }
                    // Streaming text of a thinking block; signature_delta is the
                    // block's integrity seal, needed when the block is sent back
                    // (MiniMax emits it, some gateways skip it — replayed as an
                    // empty string then).
                    Some("thinking_delta") => {
                        let text = delta["thinking"].as_str().unwrap_or_default();
                        if let Some((buf, _, _)) = self.current_thinking.as_mut() {
                            buf.push_str(text);
                        }
                        if text.is_empty() {
                            Ok(Vec::new())
                        } else {
                            Ok(vec![AgentEvent::ThinkingDelta {
                                text: text.to_string(),
                            }])
                        }
                    }
                    Some("signature_delta") => {
                        let sig = delta["signature"].as_str().unwrap_or_default();
                        if let Some((_, buf, _)) = self.current_thinking.as_mut() {
                            buf.push_str(sig);
                        }
                        Ok(Vec::new())
                    }
                    Some("input_json_delta") => {
                        if let Some((_, _, args)) = self.current_tool.as_mut() {
                            args.push_str(delta["partial_json"].as_str().unwrap_or_default());
                        }
                        Ok(Vec::new())
                    }
                    _ => Ok(Vec::new()),
                }
            }
            Some("content_block_stop") => {
                if let Some((id, name, args)) = self.current_tool.take() {
                    let call = push_tool_call(turn, id, name, &args);
                    turn.blocks.push(call);
                }
                self.current_text = None;
                let Some((text, signature, redacted)) = self.current_thinking.take() else {
                    return Ok(Vec::new());
                };
                turn.blocks.push(Content::Thinking {
                    text,
                    signature: signature.clone(),
                    redacted,
                });
                // The seal travels with the block boundary: the front end
                // persists both, and replays the signature on restore.
                Ok(vec![AgentEvent::ThinkingBlockEnd { signature }])
            }
            Some("message_delta") => {
                turn.stop_reason = v["delta"]["stop_reason"]
                    .as_str()
                    .unwrap_or("end_turn")
                    .to_string();
                if turn.stop_reason == "max_tokens" {
                    turn.hit_max_tokens = true;
                }
                turn.usage = anthropic_output_usage(turn.usage, &v["usage"]);
                Ok(Vec::new())
            }
            Some("error") => {
                // A stream-level error surfaces verbatim; the caller maps it to
                // a retry or a turn failure.
                Err(StreamFailure::Fatal(format!(
                    "api error: {}",
                    v["error"]["message"].as_str().unwrap_or("unknown")
                )))
            }
            _ => Ok(Vec::new()),
        }
    }
}

// ----------------------------------------------------------------------
// OpenAI-compatible /v1/chat/completions
// ----------------------------------------------------------------------
impl Provider {
    async fn stream_openai(
        &self,
        system: &str,
        items: &[ChatItem],
        tools: &[ToolDef],
        sink: &(dyn Fn(AgentEvent) + Send + Sync),
        opts: &TurnOptions,
    ) -> Result<TurnResult, String> {
        // OpenAI has a single system message: drop the cache boundary marker and
        // join the two halves with a blank line.
        let (static_part, dynamic_part) = super::prompt::split_cache(system);
        let system = match (static_part.trim(), dynamic_part.trim()) {
            (_, "") => static_part.to_string(),
            ("", tail) => tail.to_string(),
            (head, tail) => format!("{}\n\n{}", head, tail),
        };
        let messages: Vec<Value> = openai_messages(&system, items);
        let tools_json: Vec<Value> = tools
            .iter()
            .map(|t| {
                json!({
                    "type": "function",
                    "function": {
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.input_schema,
                    },
                })
            })
            .collect();

        let mut body = json!({
            "model": self.model,
            "stream": true,
            // Attach usage at the end of the request stream (OpenAI spec): the front
            // end uses it to show the context occupancy.
            "stream_options": {"include_usage": true},
            "messages": messages,
        });
        // The configured ceiling reaches both protocols: the OpenAI surface only
        // applies it when the body carries it, so an unset override still sends the
        // configured value (otherwise the gateway's own default applies and the
        // setting would do nothing here).
        body["max_tokens"] = json!(opts.max_tokens.unwrap_or(self.max_tokens));
        self.apply_thinking(&mut body, opts.thinking);
        // A pure Q&A session has no tools: omit the tools field entirely instead of
        // sending an empty array.
        if !tools_json.is_empty() {
            body["tools"] = json!(tools_json);
        }
        let url = format!("{}/chat/completions", self.base_url);
        let body_text = body.to_string();
        let log = opts.log.as_deref();
        let mut attempt = 0usize;
        loop {
            let request = match log {
                Some(log) => log.begin(
                    &RequestMeta {
                        session: &opts.session,
                        purpose: opts.purpose,
                        url: &url,
                        protocol: "openai",
                        model: &self.model,
                        thinking: opts.thinking,
                    },
                    &body,
                ),
                None => 0,
            };
            let resp = self
                .post_stream(
                    &url,
                    &body_text,
                    &opts.abort,
                    false,
                    log,
                    request,
                    sink,
                    STREAM_IDLE_TIMEOUT,
                )
                .await?;
            let status = resp.status().as_u16();
            let content_type = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let cassette = super::cassette::begin(
                "openai",
                &url,
                &self.model,
                &opts.session,
                opts.purpose,
                opts.thinking,
                status,
                &body,
            );
            let mut turn = TurnResult::default();
            let mut calls: Vec<(String, String, String)> = Vec::new();
            let outcome = self
                .read_openai_stream(
                    resp,
                    sink,
                    &opts.abort,
                    &mut turn,
                    &mut calls,
                    log,
                    request,
                    cassette.as_ref(),
                )
                .await;
            if let Some(cassette) = &cassette {
                cassette.finish(content_type.as_deref(), outcome.is_ok());
            }
            match outcome {
                Ok(()) => {
                    finish_openai_turn(&mut turn, calls);
                    if let Some(log) = log {
                        log.response(request, status, &turn);
                    }
                    return Ok(turn);
                }
                Err(StreamFailure::Aborted) => {
                    if let Some(log) = log {
                        log.error(request, ABORTED);
                    }
                    return Err(ABORTED.to_string());
                }
                Err(failure) => {
                    if let Some(log) = log {
                        log.error(request, failure_message(&failure));
                    }
                    let emitted = !turn.text.is_empty();
                    if emitted || attempt >= MAX_RETRIES {
                        return Err(failure.into());
                    }
                    let delay = backoff(attempt);
                    attempt += 1;
                    if let StreamFailure::Retryable(msg) = &failure {
                        sink(AgentEvent::Notice {
                            text: format!(
                                "请求失败({}),{}s 后重试 {}/{}",
                                truncate(msg, 160),
                                delay.as_secs_f32(),
                                attempt,
                                MAX_RETRIES
                            ),
                        });
                    }
                    tokio::select! {
                        _ = opts.abort.wait() => return Err(ABORTED.to_string()),
                        _ = tokio::time::sleep(delay) => {}
                    }
                }
            }
        }
    }

    async fn read_openai_stream(
        &self,
        resp: reqwest::Response,
        sink: &(dyn Fn(AgentEvent) + Send + Sync),
        abort: &Arc<Abort>,
        turn: &mut TurnResult,
        calls: &mut Vec<(String, String, String)>,
        log: Option<&RequestLog>,
        request: u64,
        cassette: Option<&super::cassette::Interaction>,
    ) -> Result<(), StreamFailure> {
        let mut sse = SseParser::new();
        let mut stream = resp.bytes_stream();
        while let Some(bytes) = next_chunk_abort(&mut stream, abort).await? {
            if let Some(cassette) = cassette {
                cassette.push_chunk(&bytes);
            }
            for event in sse.feed(&bytes) {
                if let Some(log) = log {
                    log.sse(request, &event);
                }
                if event == "[DONE]" {
                    return Ok(());
                }
                let v: Value = match serde_json::from_str(&event) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                if let Some(usage) = openai_usage(&v) {
                    turn.usage = Some(usage);
                }
                let delta = &v["choices"][0]["delta"];
                // Reasoning models (DeepSeek R1 / GLM / Qwen and friends) expose
                // their thinking field on the OpenAI-compatible stream: the common
                // name is reasoning_content, some GLM gateways use reasoning. It
                // accumulates into the turn so the next request carries it back
                // (the vendor contract for MiniMax's OpenAI endpoint).
                if let Some(text) = delta["reasoning_content"]
                    .as_str()
                    .or_else(|| delta["reasoning"].as_str())
                {
                    if !text.is_empty() {
                        turn.thinking.push_str(text);
                        sink(AgentEvent::ThinkingDelta {
                            text: text.to_string(),
                        });
                    }
                }
                if let Some(text) = delta["content"].as_str() {
                    if !text.is_empty() {
                        turn.text.push_str(text);
                        sink(AgentEvent::TextDelta {
                            text: text.to_string(),
                        });
                    }
                }
                if let Some(tcs) = delta["tool_calls"].as_array() {
                    for tc in tcs {
                        let idx = tc["index"].as_u64().unwrap_or(0) as usize;
                        while calls.len() <= idx {
                            calls.push((String::new(), String::new(), String::new()));
                        }
                        if let Some(id) = tc["id"].as_str() {
                            calls[idx].0 = id.to_string();
                        }
                        if let Some(name) = tc["function"]["name"].as_str() {
                            calls[idx].1.push_str(name);
                        }
                        if let Some(args) = tc["function"]["arguments"].as_str() {
                            calls[idx].2.push_str(args);
                        }
                    }
                }
                if let Some(reason) = v["choices"][0]["finish_reason"].as_str() {
                    turn.stop_reason = reason.to_string();
                    if reason == "length" {
                        turn.hit_max_tokens = true;
                    }
                }
            }
        }
        Ok(())
    }
}

/// A parsed tool call goes into the turn and is returned for the ordered
/// `blocks` list. A malformed `input_json` is recorded as `input_error` instead
/// of silently becoming `{}`: the session answers that call with an
/// InputValidationError and the model gets a chance to retry.
fn push_tool_call(turn: &mut TurnResult, id: String, name: String, args: &str) -> Content {
    // The API tool name is the Claude Code-aligned one; a legacy name from an
    // old gateway or a replayed history is normalized here once, so events,
    // history and permissions all downstream see a single vocabulary.
    let name = super::tools::canonical(&name).to_string();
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

fn parse_tool_input(args: &str) -> Result<Value, String> {
    if args.trim().is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(args).map_err(|e| format!("invalid JSON in tool input: {}", e))
}

/// The OpenAI path accumulates calls by index; the same validation applies.
/// The ordered blocks are assembled here too: reasoning first, then text, then
/// the tool calls (the OpenAI stream carries reasoning on `reasoning_content`
/// and the MiniMax contract requires it back on the next request).
fn finish_openai_turn(turn: &mut TurnResult, calls: Vec<(String, String, String)>) {
    for (id, name, args) in calls {
        if name.is_empty() {
            continue;
        }
        let id = if id.is_empty() {
            format!("call_{}", uuid_like())
        } else {
            id
        };
        let call = push_tool_call(turn, id, name, &args);
        turn.blocks.push(call);
    }
    if !turn.text.is_empty() {
        // Text arrives as deltas; one message becomes one text block.
        let text = std::mem::take(&mut turn.text);
        turn.blocks.insert(0, Content::Text { text });
    }
    if !turn.thinking.is_empty() {
        let thinking = std::mem::take(&mut turn.thinking);
        turn.blocks.insert(
            0,
            Content::Thinking {
                text: thinking,
                signature: String::new(),
                redacted: None,
            },
        );
    }
    if turn.stop_reason.is_empty() {
        turn.stop_reason = "stop".into();
    }
}

fn truncate(s: &str, n: usize) -> String {
    if s.len() <= n {
        s.to_string()
    } else {
        let mut out = s.chars().take(n).collect::<String>();
        out.push('…');
        out
    }
}

fn uuid_like() -> String {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64 ^ d.as_secs())
        .unwrap_or(0)
        .to_string()
}

/// Incremental SSE parser: yields complete `data:` payloads.
struct SseParser {
    buf: Vec<u8>,
}

impl SseParser {
    fn new() -> SseParser {
        SseParser { buf: Vec::new() }
    }

    fn feed(&mut self, bytes: &[u8]) -> Vec<String> {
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

fn find_double_newline(buf: &[u8]) -> Option<usize> {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::types::InlineImage;

    #[test]
    fn a_direct_mcp_tool_keeps_the_builtin_prefix_cached() {
        let tool = |name: &str, mcp: Option<&str>| ToolDef {
            name: name.to_string(),
            description: String::new(),
            input_schema: serde_json::json!({}),
            mcp_server: mcp.map(str::to_string),
        };
        let builtins = vec![tool("Read", None), tool("Bash", None)];
        assert_eq!(
            tool_cache_markers(&builtins),
            vec![1],
            "with no MCP tool the last tool is the only breakpoint"
        );
        let mixed = vec![tool("Read", None), tool("mcp__a__x", Some("a"))];
        assert_eq!(
            tool_cache_markers(&mixed),
            vec![0, 1],
            "a change to the MCP schema must not invalidate the built-in prefix"
        );
        assert!(tool_cache_markers(&[]).is_empty());
    }

    /// Feeds a raw SSE byte stream into the anthropic event state, the same way
    /// `read_anthropic_stream` does, without an HTTP fixture; returns the UI
    /// events so a test can assert what the stream announced.
    fn feed_anthropic_events(turn: &mut TurnResult, sse: &str) -> Vec<AgentEvent> {
        let mut state = AnthropicStreamState::default();
        let mut parser = SseParser::new();
        let mut out = Vec::new();
        for event in parser.feed(sse.as_bytes()) {
            let v: Value = serde_json::from_str(&event).unwrap();
            out.extend(state.apply(turn, &v).unwrap());
        }
        out
    }

    /// A thinking-level patch is user data merged at the request-body root. The
    /// keys the request builder owns stay untouched; a level that renamed
    /// `model` or nulled `messages` would ship a conversation the picker and the
    /// session record never describe.
    #[test]
    fn a_thinking_level_cannot_rewrite_the_request_it_lands_on() {
        let provider = Provider {
            kind: "openai".into(),
            base_url: "https://example.test/v1".into(),
            api_key: "k".into(),
            model: "m".into(),
            max_tokens: 8_192,
            provider_id: "p".into(),
            model_id: "m".into(),
            vision: false,
            thinking_level: "high".into(),
            thinking_patch: json!({
                "model": "other",
                "stream": false,
                "messages": null,
                "max_tokens": 1,
                "reasoning_effort": "high"
            }),
            thinking_off_patch: json!({}),
            client: reqwest::Client::new(),
        };
        let mut body = json!({
            "model": "m",
            "stream": true,
            "messages": [{"role": "user", "content": "hi"}],
            "max_tokens": 8_192
        });
        provider.apply_thinking(&mut body, true);
        assert_eq!(body["model"], "m");
        assert_eq!(body["stream"], true);
        assert!(body["messages"].is_array());
        assert_eq!(body["max_tokens"], 8_192);
        assert_eq!(body["reasoning_effort"], "high");
    }

    #[test]
    fn anthropic_stream_keeps_thinking_blocks_in_order_and_round_trips_them() {
        // MiniMax-M3.1's interleaved shape: thinking(+signature) → text →
        // tool_use → thinking → tool_use inside ONE message. The blocks must
        // replay in exactly this order — the vendor contract requires the full
        // response back, and dropping thinking broke long tool loops.
        let sse = concat!(
            "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":10,\"output_tokens\":1}}}\n\n",
            "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\"}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"step one\"}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"sig1\"}}\n\n",
            "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
            "data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"text\"}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"Let me look.\"}}\n\n",
            "data: {\"type\":\"content_block_stop\",\"index\":1}\n\n",
            "data: {\"type\":\"content_block_start\",\"index\":2,\"content_block\":{\"type\":\"tool_use\",\"id\":\"t1\",\"name\":\"Read\"}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\\\"a.ts\\\"}\"}}\n\n",
            "data: {\"type\":\"content_block_stop\",\"index\":2}\n\n",
            "data: {\"type\":\"content_block_start\",\"index\":3,\"content_block\":{\"type\":\"thinking\"}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":3,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"step two\"}}\n\n",
            "data: {\"type\":\"content_block_stop\",\"index\":3}\n\n",
            "data: {\"type\":\"content_block_start\",\"index\":4,\"content_block\":{\"type\":\"tool_use\",\"id\":\"t2\",\"name\":\"Grep\"}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":4,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{}\"}}\n\n",
            "data: {\"type\":\"content_block_stop\",\"index\":4}\n\n",
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":9}}\n\n",
            "data: {\"type\":\"message_stop\"}\n\n",
        );
        let mut turn = TurnResult::default();
        let events = feed_anthropic_events(&mut turn, sse);
        assert_eq!(turn.stop_reason, "tool_use");
        assert_eq!(turn.text, "Let me look.");
        assert_eq!(turn.tool_calls.len(), 2);
        let kinds: Vec<&str> = turn
            .blocks
            .iter()
            .map(|c| match c {
                Content::Thinking { .. } => "thinking",
                Content::Text { .. } => "text",
                Content::ToolUse { .. } => "tool_use",
                _ => "other",
            })
            .collect();
        assert_eq!(
            kinds,
            vec!["thinking", "text", "tool_use", "thinking", "tool_use"]
        );
        // The wire round-trip: the thinking block goes back with `thinking` as
        // the text field name plus its signature, ready for the next request.
        let wire: Vec<Value> = turn.blocks.iter().map(anthropic_block).collect();
        assert_eq!(wire[0]["type"], "thinking");
        assert_eq!(wire[0]["thinking"], "step one");
        assert_eq!(wire[0]["signature"], "sig1");
        assert_eq!(wire[3]["thinking"], "step two");
        assert_eq!(wire[2]["type"], "tool_use");
        assert_eq!(wire[2]["id"], "t1");
        // Every thinking block boundary reaches the front end with its seal, so
        // the session record can store the signature and replay it on restore.
        // A block without a signature_delta still announces the boundary (with
        // an empty seal), which is what keeps two blocks from being merged.
        let seals: Vec<&str> = events
            .iter()
            .filter_map(|e| match e {
                AgentEvent::ThinkingBlockEnd { signature } => Some(signature.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(seals, vec!["sig1", ""]);
    }

    #[test]
    fn the_retry_policy_treats_429_529_and_server_errors_as_transient() {
        use reqwest::StatusCode;
        for code in [429u16, 529, 500, 502, 503, 504] {
            assert!(
                retryable_status(StatusCode::from_u16(code).expect("status")),
                "{code} is transient"
            );
        }
        // Every other answer is the endpoint's real verdict: retrying it would
        // replay a request the provider already answered.
        for code in [400u16, 401, 403, 404, 413, 422] {
            assert!(
                !retryable_status(StatusCode::from_u16(code).expect("status")),
                "{code} is final"
            );
        }
        assert!(!retryable_status(StatusCode::OK));
        assert!(!retryable_status(StatusCode::CREATED));
    }

    #[test]
    fn backoff_grows_to_its_cap_and_stays_within_the_jitter_window() {
        // 0.5s, 1s, 2s … capped at 32s; jitter adds < 250ms.
        let base = |attempt: usize| -> u128 {
            backoff(attempt).as_millis() - (backoff(attempt).as_millis() % 1)
        };
        for (attempt, ceiling_ms) in [(0usize, 750u128), (1, 1250), (6, 32_250), (12, 32_250)] {
            let ms = base(attempt);
            assert!(ms >= 500, "attempt {attempt}: {ms}ms is below the base");
            assert!(
                ms <= ceiling_ms,
                "attempt {attempt}: {ms}ms exceeds {ceiling_ms}ms"
            );
        }
    }

    #[test]
    fn the_sse_parser_joins_multiline_data_and_drops_comments() {
        let mut parser = SseParser::new();
        // A `:` line is a keepalive comment, not data; multi-line data keeps
        // its internal newlines.
        let out = parser.feed(b": keepalive\ndata: {\"a\":\ndata: 1}\n\n");
        assert_eq!(out, vec!["{\"a\":\n1}".to_string()]);
        // An empty `data:` frame carries nothing to parse.
        assert!(parser.feed(b"data:\n\n").is_empty());
        assert!(parser.feed(b"event: ping\n\n").is_empty());
    }

    #[test]
    fn a_frame_split_across_chunks_is_assembled_once() {
        let mut parser = SseParser::new();
        assert!(parser.feed(b"data: {\"a\"").is_empty());
        assert!(parser.feed(b": 1}").is_empty());
        assert_eq!(parser.feed(b"\n\n"), vec!["{\"a\": 1}".to_string()]);
    }

    #[test]
    fn a_malformed_tool_input_is_recorded_as_an_input_error_not_dropped() {
        let mut turn = TurnResult::default();
        let call = push_tool_call(&mut turn, "t1".into(), "Read".into(), "{\"path\":");
        match &call {
            Content::ToolUse {
                input, input_error, ..
            } => {
                assert!(input_error.is_some(), "the model must be told to retry");
                assert_eq!(input, &json!({}));
            }
            other => panic!("expected a tool_use block, got {other:?}"),
        }
        assert_eq!(turn.tool_calls.len(), 1);
    }

    #[test]
    fn an_empty_tool_input_becomes_an_empty_object() {
        assert_eq!(parse_tool_input("   ").expect("empty"), json!({}));
        assert_eq!(parse_tool_input("{}").expect("object"), json!({}));
        assert!(
            parse_tool_input("[]").is_ok(),
            "valid JSON is accepted as sent"
        );
        assert!(parse_tool_input("{").is_err());
    }

    #[test]
    fn a_stream_level_error_is_fatal_and_names_the_provider_message() {
        let mut turn = TurnResult::default();
        let mut state = AnthropicStreamState::default();
        let failure = state
            .apply(
                &mut turn,
                &json!({"type": "error", "error": {"message": "overloaded"}}),
            )
            .expect_err("a stream error must not be swallowed");
        match failure {
            StreamFailure::Fatal(message) => assert!(message.contains("overloaded"), "{message}"),
            other => panic!("a stream error is final, not retryable: {other:?}"),
        }
    }

    #[test]
    fn max_tokens_stop_reason_is_flagged_for_the_ui() {
        let mut turn = TurnResult::default();
        let mut state = AnthropicStreamState::default();
        state
            .apply(
                &mut turn,
                &json!({"type": "message_delta", "delta": {"stop_reason": "max_tokens"}}),
            )
            .expect("apply");
        assert!(turn.hit_max_tokens);
        assert_eq!(turn.stop_reason, "max_tokens");

        let mut normal = TurnResult::default();
        AnthropicStreamState::default()
            .apply(
                &mut normal,
                &json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}}),
            )
            .expect("apply");
        assert!(!normal.hit_max_tokens);
    }

    #[test]
    fn an_unknown_event_type_is_ignored_without_disturbing_the_turn() {
        let mut turn = TurnResult::default();
        let events = AnthropicStreamState::default()
            .apply(&mut turn, &json!({"type": "some_new_event", "index": 0}))
            .expect("unknown events are forward compatible");
        assert!(events.is_empty());
        assert!(turn.blocks.is_empty());
    }

    #[test]
    fn openai_assistant_history_carries_reasoning_content_back() {
        let items = vec![ChatItem::Message {
            role: "assistant".into(),
            content: vec![
                Content::Thinking {
                    text: "why".into(),
                    signature: String::new(),
                    redacted: None,
                },
                Content::Text {
                    text: "answer".into(),
                },
                Content::ToolUse {
                    id: "t1".into(),
                    name: "Read".into(),
                    input: json!({}),
                    input_error: None,
                },
            ],
        }];
        let messages = openai_messages("", &items);
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["reasoning_content"], "why");
        assert_eq!(messages[0]["content"], "answer");
        assert_eq!(messages[0]["tool_calls"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn openai_turn_assembles_blocks_in_reasoning_text_tool_order() {
        let mut turn = TurnResult::default();
        turn.text = "hi".into();
        turn.thinking = "hmm".into();
        finish_openai_turn(&mut turn, vec![("t1".into(), "Read".into(), "{}".into())]);
        let kinds: Vec<&str> = turn
            .blocks
            .iter()
            .map(|c| match c {
                Content::Thinking { .. } => "thinking",
                Content::Text { .. } => "text",
                Content::ToolUse { .. } => "tool_use",
                _ => "other",
            })
            .collect();
        assert_eq!(kinds, vec!["thinking", "text", "tool_use"]);
    }

    #[tokio::test]
    async fn stream_idle_timeout_errors_instead_of_hanging_forever() {
        // With a half-open gateway the SSE stream never ends on its own: without
        // this timeout a turn hangs forever and the session's running flag never
        // resets (every later send is rejected with SESSION_BUSY).
        let mut stream = futures::stream::pending::<Result<bytes::Bytes, std::io::Error>>();
        let err = next_chunk_with(&mut stream, Duration::from_millis(30))
            .await
            .unwrap_err();
        assert!(err.contains("空闲超时"), "{}", err);
    }

    #[tokio::test]
    async fn stream_ending_normally_returns_none_without_a_timeout_error() {
        let mut stream = futures::stream::iter(Vec::<Result<bytes::Bytes, std::io::Error>>::new());
        assert!(next_chunk_with(&mut stream, Duration::from_millis(30))
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn stream_error_is_reported_unchanged() {
        let mut stream = futures::stream::iter(vec![Err::<bytes::Bytes, _>(std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "reset",
        ))]);
        let err = next_chunk_with(&mut stream, Duration::from_secs(1))
            .await
            .unwrap_err();
        assert!(err.contains("reset"), "{}", err);
    }

    #[test]
    fn anthropic_block_maps_an_image_to_a_base64_source() {
        let v = anthropic_block(&Content::Image {
            media_type: "image/png".into(),
            data: "AAAA".into(),
        });
        assert_eq!(v["type"], "image");
        assert_eq!(v["source"]["type"], "base64");
        assert_eq!(v["source"]["media_type"], "image/png");
        assert_eq!(v["source"]["data"], "AAAA");
    }

    #[test]
    fn anthropic_tool_result_stays_a_string_without_images_and_becomes_a_blocks_array() {
        let plain = anthropic_block(&Content::ToolResult {
            tool_use_id: "t1".into(),
            content: "preview updated".into(),
            is_error: false,
            images: vec![],
        });
        assert_eq!(plain["type"], "tool_result");
        assert_eq!(plain["content"], "preview updated");
        assert_eq!(plain["tool_use_id"], "t1");

        let with_img = anthropic_block(&Content::ToolResult {
            tool_use_id: "t2".into(),
            content: "preview updated: page.html".into(),
            is_error: false,
            images: vec![InlineImage {
                media_type: "image/png".into(),
                data: "AAAA".into(),
            }],
        });
        assert_eq!(with_img["type"], "tool_result");
        let blocks = with_img["content"]
            .as_array()
            .expect("content must be an array with images");
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0]["type"], "text");
        assert_eq!(blocks[0]["text"], "preview updated: page.html");
        assert_eq!(blocks[1]["type"], "image");
        assert_eq!(blocks[1]["source"]["media_type"], "image/png");
        assert_eq!(blocks[1]["source"]["data"], "AAAA");
    }

    #[test]
    fn openai_tool_result_keeps_text_in_the_tool_message_and_sends_images_after_it() {
        // The OpenAI protocol only accepts text in tool messages, so the image
        // rides in a user message placed after every tool result of the turn —
        // without it a screenshot a tool produced would never reach the model.
        let items = vec![ChatItem::Message {
            role: "user".into(),
            content: vec![Content::ToolResult {
                tool_use_id: "t1".into(),
                content: "preview updated".into(),
                is_error: false,
                images: vec![InlineImage {
                    media_type: "image/png".into(),
                    data: "AAAA".into(),
                }],
            }],
        }];
        let messages = openai_messages("", &items);
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["role"], "tool");
        assert_eq!(messages[0]["tool_call_id"], "t1");
        assert_eq!(messages[0]["content"], "preview updated");
        assert!(messages[0].get("content").unwrap().is_string());
        assert_eq!(messages[1]["role"], "user");
        let parts = messages[1]["content"].as_array().unwrap();
        assert_eq!(parts[1]["type"], "image_url");
        assert_eq!(parts[1]["image_url"]["url"], "data:image/png;base64,AAAA");
    }

    #[test]
    fn a_tool_result_without_images_adds_no_user_message() {
        // The plain path stays one message: no empty user turn is injected.
        let items = vec![ChatItem::Message {
            role: "user".into(),
            content: vec![Content::ToolResult {
                tool_use_id: "t1".into(),
                content: "ok".into(),
                is_error: false,
                images: Vec::new(),
            }],
        }];
        let messages = openai_messages("", &items);
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["role"], "tool");
    }

    #[test]
    fn anthropic_message_start_usage_counts_cache_reads_and_writes_as_input() {
        let message = json!({
            "usage": {
                "input_tokens": 100,
                "cache_creation_input_tokens": 20,
                "cache_read_input_tokens": 300,
                "output_tokens": 1,
            }
        });
        assert_eq!(
            anthropic_start_usage(&message),
            Some(TokenUsage {
                input: 420,
                output: 1,
                cache_read: 300,
            })
        );
    }

    #[test]
    fn anthropic_message_delta_updates_only_the_output_and_keeps_the_input_from_start() {
        let start = Some(TokenUsage {
            input: 420,
            output: 1,
            cache_read: 300,
        });
        assert_eq!(
            anthropic_output_usage(start, &json!({"output_tokens": 88})),
            Some(TokenUsage {
                input: 420,
                output: 88,
                cache_read: 300,
            })
        );
        // Without a start event it must not be lost either: the output still has to
        // be reported.
        assert_eq!(
            anthropic_output_usage(None, &json!({"output_tokens": 5})),
            Some(TokenUsage {
                input: 0,
                output: 5,
                cache_read: 0,
            })
        );
    }

    #[test]
    fn anthropic_message_delta_carries_the_input_when_the_gateway_skips_message_start() {
        // MiniMax's Anthropic-compatible endpoint sends no usage on
        // message_start and the whole picture only on message_delta: without
        // picking the input up here, the context occupancy degenerates to the
        // output alone.
        let usage = anthropic_output_usage(
            None,
            &json!({
                "input_tokens": 9,
                "cache_read_input_tokens": 197,
                "output_tokens": 32,
            }),
        );
        assert_eq!(
            usage,
            Some(TokenUsage {
                input: 206,
                output: 32,
                cache_read: 197,
            })
        );
        // A gateway that reports the input on both events must not double count:
        // the delta replaces, never adds.
        let started = Some(TokenUsage {
            input: 206,
            output: 0,
            cache_read: 197,
        });
        assert_eq!(
            anthropic_output_usage(started, &json!({"input_tokens": 9, "output_tokens": 32})),
            Some(TokenUsage {
                input: 9,
                output: 32,
                cache_read: 0,
            })
        );
    }

    #[test]
    fn openai_usage_accepts_prompt_completion_and_input_output() {
        assert_eq!(
            openai_usage(&json!({"usage": {"prompt_tokens": 61_800, "completion_tokens": 10_000}})),
            Some(TokenUsage {
                input: 61_800,
                output: 10_000,
                cache_read: 0,
            })
        );
        assert_eq!(
            openai_usage(&json!({"usage": {"input_tokens": 7, "output_tokens": 3}})),
            Some(TokenUsage {
                input: 7,
                output: 3,
                cache_read: 0,
            })
        );
        assert_eq!(
            openai_usage(&json!({
                "usage": {
                    "prompt_tokens": 500,
                    "completion_tokens": 40,
                    "prompt_tokens_details": {"cached_tokens": 384},
                }
            })),
            Some(TokenUsage {
                input: 500,
                output: 40,
                cache_read: 384,
            })
        );
    }

    #[test]
    fn usage_returns_none_when_missing_null_or_all_zero() {
        assert_eq!(openai_usage(&json!({})), None);
        assert_eq!(openai_usage(&json!({"usage": null})), None);
        assert_eq!(
            openai_usage(&json!({"usage": {"prompt_tokens": 0, "completion_tokens": 0}})),
            None
        );
        assert_eq!(anthropic_start_usage(&json!({})), None);
    }

    #[test]
    fn openai_keeps_a_plain_string_without_images_for_older_endpoints() {
        let v = openai_user_content(&["问题".to_string()], &[]);
        assert_eq!(v, json!("问题"));
    }

    #[test]
    fn openai_switches_to_a_multi_part_array_with_the_text_first_and_a_data_url() {
        let v = openai_user_content(
            &["这是什么".to_string()],
            vec![Content::Image {
                media_type: "image/jpeg".into(),
                data: "BBBB".into(),
            }]
            .as_slice(),
        );
        let parts = v.as_array().unwrap();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0]["type"], "text");
        assert_eq!(parts[1]["type"], "image_url");
        assert_eq!(parts[1]["image_url"]["url"], "data:image/jpeg;base64,BBBB");
    }

    #[test]
    fn openai_image_only_message_has_no_empty_text_part() {
        let v = openai_user_content(
            &[],
            vec![Content::Image {
                media_type: "image/png".into(),
                data: "AAAA".into(),
            }]
            .as_slice(),
        );
        let parts = v.as_array().unwrap();
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0]["type"], "image_url");
    }

    /// A provider pointing at a local test server; the client is the real one.
    fn local_provider(port: u16) -> Provider {
        Provider {
            kind: "anthropic".into(),
            base_url: format!("http://127.0.0.1:{port}"),
            api_key: "k".into(),
            model: "m".into(),
            max_tokens: 8_192,
            provider_id: "p".into(),
            model_id: "m".into(),
            vision: false,
            thinking_level: "high".into(),
            thinking_patch: json!({}),
            thinking_off_patch: json!({}),
            client: reqwest::Client::new(),
        }
    }

    /// The first connection is answered with silence; every later one gets an
    /// empty 200 after its request head is read. The port is live before the
    /// function returns.
    fn mute_then_answer(port_ready: impl FnOnce(u16) + Send + 'static) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a loopback port");
        let port = listener.local_addr().expect("addr").port();
        let connections = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let index = connections.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                std::thread::spawn(move || {
                    if index == 0 {
                        // Accept, read nothing, answer nothing: the gateway that
                        // took the request and went silent.
                        std::thread::sleep(Duration::from_secs(2));
                        return;
                    }
                    use std::io::{Read, Write};
                    // Consume the request head before answering, so the client
                    // is not writing into a socket this side is closing.
                    let mut head = Vec::new();
                    let mut buf = [0u8; 1024];
                    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                        match stream.read(&mut buf) {
                            Ok(0) | Err(_) => return,
                            Ok(n) => head.extend_from_slice(&buf[..n]),
                        }
                    }
                    let _ = stream.write_all(
                        b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: 0\r\n\r\n",
                    );
                    let _ = stream.flush();
                    std::thread::sleep(Duration::from_millis(50));
                });
            }
        });
        port_ready(port);
    }

    /// A request whose response head never arrives must fail within the idle
    /// budget (not hang forever) and the retry must be announced: a silent
    /// retry chain is what the user reads as "sending again does nothing".
    #[tokio::test]
    async fn a_mute_gateway_is_bounded_and_every_retry_is_announced() {
        let (port_tx, port_rx) = std::sync::mpsc::channel();
        mute_then_answer(move |port| port_tx.send(port).expect("send the port"));
        let port = port_rx.recv().expect("the server is up");

        let notices: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
        let sink = |event: AgentEvent| {
            if let AgentEvent::Notice { text } = event {
                notices.lock().expect("notices").push(text);
            }
        };
        let abort = Abort::new();
        let provider = local_provider(port);
        let resp = provider
            .post_stream(
                &format!("http://127.0.0.1:{port}/v1/messages"),
                "{}",
                &abort,
                true,
                None,
                0,
                &sink,
                Duration::from_secs(1),
            )
            .await
            .expect("the retry is answered");
        assert_eq!(resp.status().as_u16(), 200);

        let notices = notices.lock().expect("notices");
        assert_eq!(
            notices.len(),
            1,
            "the timed-out attempt must be announced exactly once: {notices:?}"
        );
        assert!(
            notices[0].contains("超时"),
            "the notice names the timeout: {notices:?}"
        );
        assert!(
            notices[0].contains("1/10"),
            "the notice names the retry count: {notices:?}"
        );
    }

    /// The stop button still wins over the head wait: aborting returns ABORTED
    /// at once instead of sitting out the idle budget.
    #[tokio::test]
    async fn a_stop_cancels_a_request_that_is_waiting_for_its_head() {
        let (port_tx, port_rx) = std::sync::mpsc::channel();
        mute_then_answer(move |port| port_tx.send(port).expect("send the port"));
        let port = port_rx.recv().expect("the server is up");

        let provider = local_provider(port);
        let abort = Abort::new();
        let stopper = abort.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            stopper.abort();
        });
        let started = std::time::Instant::now();
        let err = provider
            .post_stream(
                &format!("http://127.0.0.1:{port}/v1/messages"),
                "{}",
                &abort,
                true,
                None,
                0,
                &|_event: AgentEvent| {},
                Duration::from_secs(30),
            )
            .await
            .expect_err("a stopped request is not a response");
        assert_eq!(err, ABORTED);
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "abort must not wait for the head timeout: {:?}",
            started.elapsed()
        );
    }
}
