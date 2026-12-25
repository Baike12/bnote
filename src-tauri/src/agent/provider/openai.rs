//! The OpenAI-compatible chat-completions stream.

use super::turn::DecodeClock;
use super::wire::*;
use super::*;

impl Provider {
    pub(super) async fn stream_openai(
        &self,
        system: &str,
        items: &[ChatItem],
        tools: &[ToolDef],
        sink: &(dyn Fn(AgentEvent) + Send + Sync),
        clock: &DecodeClock,
        opts: &TurnOptions,
    ) -> Result<TurnResult, String> {
        // OpenAI has a single system message: drop the cache boundary marker and
        // join the two halves with a blank line.
        let (static_part, dynamic_part) = crate::agent::prompt::split_cache(system);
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
        // A session with no tools (an empty whitelist): omit the field entirely
        // instead of sending an empty array.
        if !tools_json.is_empty() {
            body["tools"] = json!(tools_json);
        }
        let url = format!("{}/chat/completions", self.base_url);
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
            let cassette = crate::agent::cassette::begin(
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
                    &stream_sink,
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
                    // Keep what already streamed for steering preemption; the
                    // session decides whether this was a stop (discard) or a
                    // preempt (push the partial assistant message).
                    let partial = !turn.text.is_empty() || !turn.thinking.is_empty();
                    if partial {
                        finish_openai_turn(&mut turn, Vec::new());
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
                    let emitted = !turn.text.is_empty();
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

    pub(super) async fn read_openai_stream(
        &self,
        resp: reqwest::Response,
        sink: &(dyn Fn(AgentEvent) + Send + Sync),
        abort: &Arc<Abort>,
        turn: &mut TurnResult,
        calls: &mut Vec<(String, String, String)>,
        log: Option<&RequestLog>,
        request: u64,
        cassette: Option<&crate::agent::cassette::Interaction>,
    ) -> Result<(), StreamFailure> {
        let mut sse = SseParser::new();
        let mut stream = resp.bytes_stream();
        // Whether the payload's own end has arrived, for a gateway that never
        // sends `[DONE]` and keeps the body open. With `include_usage` the
        // usage chunk is the last data chunk before `[DONE]` (OpenAI API
        // reference, chat completions streaming), so once the finish reason
        // has arrived and a usage object follows, nothing else can come.
        let mut saw_finish = false;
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
                let usage_seen = openai_usage(&v);
                if let Some(usage) = usage_seen {
                    turn.usage = Some(usage);
                }
                // The usage object marks the payload's end (see `saw_finish`).
                // A null usage on every other chunk is not one.
                let usage_chunk = v.get("usage").is_some_and(|u| u.is_object());
                if saw_finish && usage_chunk {
                    return Ok(());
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
                    saw_finish = true;
                    if reason == "length" {
                        turn.hit_max_tokens = true;
                    }
                }
            }
        }
        Ok(())
    }
}

/// The OpenAI path accumulates calls by index; the same validation applies.
/// The ordered blocks are assembled here too: reasoning first, then text, then
/// the tool calls (the OpenAI stream carries reasoning on `reasoning_content`
/// and the MiniMax contract requires it back on the next request).
pub(super) fn finish_openai_turn(turn: &mut TurnResult, calls: Vec<(String, String, String)>) {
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
