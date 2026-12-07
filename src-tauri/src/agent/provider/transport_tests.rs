//! Transport-level provider tests: the real HTTP client against loopback
//! servers.
//!
//! These belong to the request path, not to the SSE/wire decoding `tests.rs`
//! covers: each one starts a server with a specific misbehavior (a mute
//! gateway, a body that never ends, a stop landing mid-flight) and asserts the
//! turn still terminates. A transport that never gives up is what the panel
//! shows as a reply that stays "generating" forever.

use super::anthropic::*;
use super::*;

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

/// The same, on the OpenAI-compatible protocol (`/chat/completions`).
fn local_openai_provider(port: u16) -> Provider {
    Provider {
        kind: "openai".into(),
        ..local_provider(port)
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

/// Serves one SSE response whose body never ends: the events arrive as one
/// chunk, the terminating chunk never does — a gateway that keeps the
/// connection alive after `message_stop`.
fn serve_sse_then_hold(
    payload: &'static str,
    hold: Duration,
    port_ready: impl FnOnce(u16) + Send + 'static,
) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind a loopback port");
    let port = listener.local_addr().expect("addr").port();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { break };
            std::thread::spawn(move || {
                use std::io::{Read, Write};
                let mut head = Vec::new();
                let mut buf = [0u8; 1024];
                while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                    match stream.read(&mut buf) {
                        Ok(0) | Err(_) => return,
                        Ok(n) => head.extend_from_slice(&buf[..n]),
                    }
                }
                let chunk = format!("{:x}\r\n{payload}\r\n", payload.len());
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n",
                );
                let _ = stream.write_all(chunk.as_bytes());
                let _ = stream.flush();
                // No terminating chunk: the body stays open, like a proxy
                // that answers the message and then keeps the SSE session.
                std::thread::sleep(hold);
            });
        }
    });
    port_ready(port);
}

/// `message_stop` is the end of the message, not the end of the connection.
/// The failure this locks: a gateway that answered completely and then held
/// the body open left the turn running forever — the transcript showed the
/// final reply, the panel and the session list kept "generating", and every
/// later send was refused with SESSION_BUSY.
#[tokio::test]
async fn a_gateway_that_holds_the_stream_open_after_message_stop_does_not_wedge_the_turn() {
    const SSE: &str = concat!(
        "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":3}}}\n\n",
        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\"}}\n\n",
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"完成了\"}}\n\n",
        "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":2}}\n\n",
        "data: {\"type\":\"message_stop\"}\n\n",
    );
    let (port_tx, port_rx) = std::sync::mpsc::channel();
    serve_sse_then_hold(SSE, Duration::from_secs(5), move |port| {
        port_tx.send(port).expect("send the port")
    });
    let port = port_rx.recv().expect("the server is up");

    let provider = local_provider(port);
    let abort = Abort::new();
    let url = format!("http://127.0.0.1:{port}/v1/messages");
    let resp = provider
        .post_stream(
            &url,
            "{}",
            &abort,
            true,
            None,
            0,
            &|_event: AgentEvent| {},
            Duration::from_secs(5),
        )
        .await
        .expect("the head is answered");

    let mut turn = TurnResult::default();
    let started = std::time::Instant::now();
    provider
        .read_anthropic_stream(
            resp,
            &|_event: AgentEvent| {},
            &abort,
            &mut turn,
            None,
            0,
            None,
        )
        .await
        .expect("a complete message");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "message_stop must end the read, not the body: {:?}",
        started.elapsed()
    );
    assert_eq!(turn.stop_reason, "end_turn");
    assert_eq!(turn.text, "完成了");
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

/// The OpenAI path has the same end-of-message problem in its own protocol:
/// a gateway that never sends `[DONE]` and holds the body open. With
/// `stream_options.include_usage` the usage chunk is the last data chunk
/// before `[DONE]` (OpenAI API reference, chat completions streaming), so the
/// finish reason plus that chunk is the payload's end — no wait on the
/// transport, and no cost to the token accounting.
#[tokio::test]
async fn a_gateway_that_never_sends_done_still_ends_the_openai_turn() {
    const SSE: &str = concat!(
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"完成了\"}}],\"usage\":null}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":null}\n\n",
        "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":2,\"total_tokens\":7}}\n\n",
    );
    let (port_tx, port_rx) = std::sync::mpsc::channel();
    serve_sse_then_hold(SSE, Duration::from_secs(5), move |port| {
        port_tx.send(port).expect("send the port")
    });
    let port = port_rx.recv().expect("the server is up");

    let provider = local_openai_provider(port);
    let abort = Abort::new();
    let url = format!("http://127.0.0.1:{port}/chat/completions");
    let started = std::time::Instant::now();
    // `stream_turn_with` on the OpenAI protocol: it returns the finished turn,
    // which cannot happen while the read waits for the connection to close.
    let turn = provider
        .stream_turn_with(
            "system",
            &[],
            &[],
            &|_event: AgentEvent| {},
            &TurnOptions {
                max_tokens: Some(64),
                abort: abort.clone(),
                thinking: false,
                cache_write: false,
                log: None,
                session: "s".into(),
                purpose: "test",
            },
        )
        .await
        .expect("a complete message");
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "the finish reason and usage chunk must end the read: {:?}",
        started.elapsed()
    );
    assert_eq!(turn.stop_reason, "stop");
    // `finish_openai_turn` folds the deltas into the ordered blocks.
    assert!(
        matches!(turn.blocks.first(), Some(Content::Text { text }) if text == "完成了"),
        "the text survives: {:?}",
        turn.blocks
    );
    assert!(
        turn.usage
            .is_some_and(|usage| usage.input == 5 && usage.output == 2),
        "the usage chunk before the close is kept: {:?}",
        turn.usage
    );
}
