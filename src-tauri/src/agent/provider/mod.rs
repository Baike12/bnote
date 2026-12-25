//! LLM providers: Anthropic Messages API + OpenAI-compatible chat completions,
//! both streamed over SSE and normalized into AgentEvents.

use super::cancel::Abort;
use super::request_log::{RequestLog, RequestMeta};
use super::types::{AgentEvent, ChatItem, Content, TokenUsage, ToolDef, TurnResult};
use futures::StreamExt;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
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

/// Retry ordinal from which a retry burst becomes visible in the panel. The
/// first attempts of a transient failure recover within a second and a row for
/// them is noise; once the failure persists the user needs to see why the turn
/// is stalled.
const RETRY_NOTICE_AFTER: usize = 3;

/// The panel-owned status row of a retry burst (`AgentEvent::Retry`).
///
/// Silent while the burst is short. Once it persists, the row follows every
/// failed attempt, and it is removed as soon as the request recovers — or when
/// the burst ends, because a final failure reaches the user as the session's
/// error event. Dropping the guard is the single clear path, so no exit
/// (success, fatal error, abort, panic) can leave a stale row behind.
pub(super) struct RetryNotice<'a> {
    sink: &'a (dyn Fn(AgentEvent) + Send + Sync),
    shown: AtomicBool,
}

impl<'a> RetryNotice<'a> {
    pub(super) fn new(sink: &'a (dyn Fn(AgentEvent) + Send + Sync)) -> Self {
        Self {
            sink,
            shown: AtomicBool::new(false),
        }
    }

    /// One attempt failed; retry `retry` of `MAX_RETRIES` is about to run after
    /// `delay`. The wait is what the user sees once the burst is visible.
    pub(super) fn failed(&self, msg: &str, retry: usize, delay: Duration) {
        if retry < RETRY_NOTICE_AFTER {
            return;
        }
        self.shown.store(true, Ordering::Relaxed);
        (self.sink)(AgentEvent::Retry {
            text: Some(format!(
                "请求失败({}),{}s 后重试 {}/{}",
                wire::truncate(msg, 160),
                delay.as_secs_f32(),
                retry,
                MAX_RETRIES
            )),
        });
    }

    /// The request recovered (output is arriving): drop the row.
    pub(super) fn clear(&self) {
        if self.shown.swap(false, Ordering::Relaxed) {
            (self.sink)(AgentEvent::Retry { text: None });
        }
    }
}

impl Drop for RetryNotice<'_> {
    fn drop(&mut self) {
        self.clear();
    }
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

mod anthropic;
mod openai;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod transport_tests;
mod turn;
mod wire;
