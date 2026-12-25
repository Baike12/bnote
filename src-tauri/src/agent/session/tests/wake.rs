//! Background notices and the turn boundary.

use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

const SSE: &str = concat!(
    "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":3}}}\n\n",
    "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\"}}\n\n",
    "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"完成\"}}\n\n",
    "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
    "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":2}}\n\n",
    "data: {\"type\":\"message_stop\"}\n\n",
);

/// Serves a text-only answer to every request. On the first request it pushes
/// a background notice into the running session, the way a job finishing while
/// the final answer streams does.
fn sse_server(run: Arc<RunState>) -> (u16, Arc<AtomicUsize>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let requests = Arc::new(AtomicUsize::new(0));
    let seen = requests.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { break };
            let index = seen.fetch_add(1, Ordering::SeqCst);
            let run = run.clone();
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
                if index == 0 {
                    run.push(
                        "<system-reminder>Background task b1 (build) finished (stopped).</system-reminder>"
                            .into(),
                    );
                }
                let reply = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    SSE.len(),
                    SSE
                );
                let _ = stream.write_all(reply.as_bytes());
                let _ = stream.flush();
            });
        }
    });
    (port, requests)
}

/// A notice that arrives while a no-tool answer streams must open its own wake
/// turn, not extend the answered turn: the transcript's answer is the turn's
/// trailing text, so a continuation behind it folds the real reply into the
/// collapsed work section (2026-12-23: the estimate reply disappeared into
/// "执行了 2 命令 · 16 秒").
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_notice_during_the_final_answer_opens_a_wake_turn() {
    let session = Arc::new(dispatch_session_at(
        "s-wake-boundary",
        Arc::new(McpManager::empty()),
        "http://127.0.0.1:9",
    ));
    let (port, requests) = sse_server(session.run.clone());
    let resolved = crate::agent::models::ResolvedModel {
        provider_id: "test".into(),
        provider_name: "test".into(),
        model_id: "test".into(),
        model_name: "test".into(),
        protocol: "anthropic".into(),
        base_url: format!("http://127.0.0.1:{port}"),
        api_key: String::new(),
        model: "test".into(),
        max_tokens: 64,
        context_window: 1_000_000,
        vision: false,
        thinking_level: "off".into(),
        patch: json!({}),
        off_patch: json!({}),
    };
    *session.provider.write().expect("provider") = Arc::new(Provider::from_resolved(&resolved));
    *session.self_ref.lock().expect("self_ref") = Some(Arc::downgrade(&session));

    let mut events = session.events.subscribe();
    let guard = session.claim_turn().expect("claim");
    let runner = session.clone();
    tauri::async_runtime::spawn(async move {
        runner
            .send_claimed("问", "问", Vec::new(), "c1", guard)
            .await;
    });

    let mut turns_started = 0usize;
    let mut turns_ended = 0usize;
    let mut first_end_reason = None;
    let mut wake_notice = false;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let record = events.recv().await.expect("session event");
            match record.event {
                AgentEvent::TurnStart { .. } => turns_started += 1,
                AgentEvent::TurnEnd { reason, .. } => {
                    turns_ended += 1;
                    if turns_ended == 1 {
                        first_end_reason = Some(reason);
                    }
                }
                AgentEvent::Notice { text } if text.contains("Background task finished") => {
                    wake_notice = true
                }
                _ => {}
            }
            if turns_ended >= 2 {
                break;
            }
        }
    })
    .await
    .expect("the answer turn and its wake turn both finish");

    assert_eq!(
        first_end_reason.as_deref(),
        Some("end"),
        "the answered turn ends before the notice is handled"
    );
    assert_eq!(turns_started, 2, "the notice starts its own wake turn");
    assert!(wake_notice, "the wake turn announces itself");
    assert_eq!(
        requests.load(Ordering::SeqCst),
        2,
        "one request per turn, not two rounds inside one turn"
    );
}
