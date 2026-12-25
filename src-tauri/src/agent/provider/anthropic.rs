//! The Anthropic Messages stream and its incremental fold.

use super::turn::DecodeClock;
use super::wire::*;
use super::*;

impl Provider {
    // Anthropic /v1/messages
    // ------------------------------------------------------------------
    pub(super) async fn stream_anthropic(
        &self,
        system: &str,
        items: &[ChatItem],
        tools: &[ToolDef],
        sink: &(dyn Fn(AgentEvent) + Send + Sync),
        clock: &DecodeClock,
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
        // A session with no tools (an empty whitelist): omit the field entirely
        // instead of sending an empty array.
        if !tools_json.is_empty() {
            body["tools"] = json!(tools_json);
        }
        if !system.is_empty() {
            // Block array (not a bare string) so the system prompt carries its own
            // cache breakpoint. The static prefix and the per-session tail are
            // separate blocks: editing the tail (environment, git status) must
            // not invalidate the cached prefix (CC's dynamic boundary).
            let (static_part, dynamic_part) = crate::agent::prompt::split_cache(system);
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
        let notice = RetryNotice::new(sink);
        // Once a retry is visible, the first streamed output means it recovered.
        let stream_sink = |event: AgentEvent| {
            if matches!(
                &event,
                AgentEvent::TextDelta { .. }
                    | AgentEvent::ThinkingDelta { .. }
                    | AgentEvent::ToolStart { .. }
            ) {
                notice.clear();
            }
            sink(event);
        };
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
            // The response head is in: the decode window opens here (see
            // DecodeClock). It must not open on content deltas — a buffering
            // gateway delivers them in a burst at the very end.
            clock.mark_response();
            let status = resp.status().as_u16();
            let content_type = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            // Frame-level recording is env-gated (`BNOTE_CASSETTE_DIR`); it
            // writes the exact bytes this attempt receives, so a replay test
            // sees the same SSE frames and chunk boundaries.
            let cassette = crate::agent::cassette::begin(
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
                    &stream_sink,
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
                    // Partial output survives a steering preemption (the turn
                    // checks its own abort token to discard it on a stop).
                    if !turn.blocks.is_empty() {
                        turn.stop_reason = "preempted".into();
                        if let Some(log) = log {
                            log.response(request, status, &turn);
                        }
                        return Ok(turn);
                    }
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
                    if let StreamFailure::Retryable(msg) = &failure {
                        notice.failed(msg, attempt, delay);
                    }
                    tokio::select! {
                        _ = opts.abort.wait() => return Err(ABORTED.to_string()),
                        _ = tokio::time::sleep(delay) => {}
                    }
                }
            }
        }
    }

    pub(super) async fn read_anthropic_stream(
        &self,
        resp: reqwest::Response,
        sink: &(dyn Fn(AgentEvent) + Send + Sync),
        abort: &Arc<Abort>,
        turn: &mut TurnResult,
        log: Option<&RequestLog>,
        request: u64,
        cassette: Option<&crate::agent::cassette::Interaction>,
    ) -> Result<(), StreamFailure> {
        let mut state = AnthropicStreamState::default();
        let mut sse = SseParser::new();
        let mut stream = resp.bytes_stream();
        loop {
            let chunk = match next_chunk_abort(&mut stream, abort).await {
                Ok(chunk) => chunk,
                Err(failure) => {
                    state.flush_partial(turn);
                    return Err(failure);
                }
            };
            let Some(bytes) = chunk else {
                break;
            };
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
                // `message_stop` ends the message by protocol; the body may
                // still be held open afterwards (gateways keep the SSE
                // connection alive with comment heartbeats). Waiting for the
                // transport to close left the turn, and so the session's
                // running flag, alive for as long as the gateway felt like
                // holding it — the panel showed a finished reply that never
                // stopped generating. The OpenAI path stops at `[DONE]` for
                // the same reason.
                let terminal = v["type"].as_str() == Some("message_stop");
                for out in state.apply(turn, &v)? {
                    sink(out);
                }
                if terminal {
                    // A message_stop without the preceding message_delta is
                    // still a complete message, not a truncation.
                    if turn.stop_reason.is_empty() {
                        turn.stop_reason = "end_turn".to_string();
                    }
                    return Ok(());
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
pub(super) struct AnthropicStreamState {
    /// The tool_use block being streamed: (id, name, partial input JSON).
    current_tool: Option<(String, String, String)>,
    /// The thinking block being streamed: (text, signature, redacted data).
    current_thinking: Option<(String, String, Option<String>)>,
    /// Index into `blocks` of the text block being streamed (text deltas of one
    /// content block merge into it, so block boundaries survive).
    current_text: Option<usize>,
}

impl AnthropicStreamState {
    pub(super) fn apply(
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

    /// Called when the stream is aborted mid-message: keeps the partial text
    /// blocks (already in `turn.blocks`) and the open thinking block, drops the
    /// incomplete tool call (an assistant tool_use needs a matching result).
    pub(super) fn flush_partial(&mut self, turn: &mut TurnResult) {
        self.current_tool = None;
        self.current_text = None;
        if let Some((text, signature, redacted)) = self.current_thinking.take() {
            if redacted.is_some() || !text.is_empty() || !signature.is_empty() {
                turn.blocks.push(Content::Thinking {
                    text,
                    signature,
                    redacted,
                });
            }
        }
    }
}
