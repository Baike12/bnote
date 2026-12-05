//! The turn driver: build one request, stream it with retries.

use super::wire::*;
use super::*;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

/// Times one request's decode phase: from the first content delta to the
/// provider returning.
///
/// It lives here because this is where the bytes actually arrive: the UI's
/// stream pacer queues deltas behind a display clock (a ~120 ms lag), so a
/// timestamp taken in the panel would report the painter's rate, not the
/// model's. The clock is lock-free — the first delta only ever wins one
/// compare-exchange, every later event just reads an atomic.
pub(super) struct DecodeClock {
    started: Instant,
    /// The first delta's offset + 1 in milliseconds; 0 = no delta yet, so
    /// the encoding is unambiguous (a delta at t=0 is still a delta).
    first_ms: AtomicU64,
}

impl DecodeClock {
    pub(super) fn new() -> Self {
        Self {
            started: Instant::now(),
            first_ms: AtomicU64::new(0),
        }
    }

    /// Opens the window on the first text or thinking delta; anything else
    /// (tool starts, notices) and every later delta is ignored.
    pub(super) fn observe(&self, event: &AgentEvent) {
        if !matches!(
            event,
            AgentEvent::TextDelta { .. } | AgentEvent::ThinkingDelta { .. }
        ) {
            return;
        }
        let _ = self.first_ms.compare_exchange(
            0,
            self.offset_ms() + 1,
            Ordering::Relaxed,
            Ordering::Relaxed,
        );
    }

    /// The window so far; `None` while no content delta has arrived.
    pub(super) fn decode_ms(&self) -> Option<u64> {
        let first = self.first_ms.load(Ordering::Relaxed);
        (first > 0).then(|| self.offset_ms().saturating_sub(first - 1))
    }

    fn offset_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }
}

impl Provider {
    /// Builds a client for one resolved catalog entry.
    pub fn from_resolved(resolved: &crate::agent::models::ResolvedModel) -> Provider {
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
    pub(super) fn apply_thinking(&self, body: &mut Value, thinking: bool) {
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
            crate::agent::models::merge_patch(body, &safe);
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
        let clock = DecodeClock::new();
        let timed_sink = |event: AgentEvent| {
            clock.observe(&event);
            sink(event);
        };
        let provider = if self.kind == "anthropic" {
            self.stream_anthropic(system, items, tools, &timed_sink, opts)
                .await
        } else {
            self.stream_openai(system, items, tools, &timed_sink, opts)
                .await
        };
        let mut turn = provider?;
        turn.decode_ms = clock.decode_ms();
        Ok(turn)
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
    pub(super) async fn post_stream(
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
}
