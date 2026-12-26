//! Turn-end todo gate tests.

use super::*;

const SSE_ANSWER: &str = concat!(
    "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":3}}}\n\n",
    "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\"}}\n\n",
    "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"完成\"}}\n\n",
    "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
    "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":2}}\n\n",
    "data: {\"type\":\"message_stop\"}\n\n",
);

/// The gate continues the same backend turn after the model answered. The
/// answer is complete, so the backend emits the display-only `TurnSegment`
/// boundary before the injected reminder: the panel closes the answer there
/// and the continuation streams into its own entry below it. The model history
/// is unchanged — the reminder still lands right after the answer, before the
/// next request.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_todo_gate_emits_a_turn_segment_without_changing_the_history() {
    let session = Arc::new(dispatch_session_at(
        "s-turn-segment",
        Arc::new(McpManager::empty()),
        "http://127.0.0.1:9",
    ));
    if let Ok(mut todos) = session.todos.lock() {
        *todos = vec![crate::agent::todo::TodoItem {
            content: "汇总报告".into(),
            status: "in_progress".into(),
            active_form: "汇总报告中".into(),
        }];
    }
    let bodies: Arc<std::sync::Mutex<Vec<String>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let bodies_for_server = bodies.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { break };
            let bodies = bodies_for_server.clone();
            std::thread::spawn(move || {
                use std::io::{Read, Write};
                let mut data = Vec::new();
                let mut buf = [0u8; 4096];
                loop {
                    match stream.read(&mut buf) {
                        Ok(0) | Err(_) => return,
                        Ok(n) => data.extend_from_slice(&buf[..n]),
                    }
                    if let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&data[..pos]).to_ascii_lowercase();
                        let len = head
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length:"))
                            .and_then(|v| v.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        if data.len() >= pos + 4 + len {
                            let body = String::from_utf8_lossy(&data[pos + 4..pos + 4 + len]);
                            if let Ok(mut list) = bodies.lock() {
                                list.push(body.to_string());
                            }
                            break;
                        }
                    }
                }
                let reply = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    SSE_ANSWER.len(),
                    SSE_ANSWER
                );
                let _ = stream.write_all(reply.as_bytes());
                let _ = stream.flush();
            });
        }
    });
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
    let mut segments: Vec<String> = Vec::new();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let record = events.recv().await.expect("session event");
            match record.event {
                AgentEvent::TurnStart { .. } => turns_started += 1,
                AgentEvent::TurnSegment { reason } => segments.push(reason),
                AgentEvent::TurnEnd { .. } => {
                    turns_ended += 1;
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("the gated turn finishes");

    assert_eq!(turns_started, 1, "the gate continues the same backend turn");
    assert_eq!(turns_ended, 1);
    assert_eq!(
        segments,
        vec!["todo_gate".to_string(), "todo_gate".to_string()],
        "each gate continuation opens a new display segment"
    );
    let requests = bodies.lock().expect("bodies").clone();
    assert_eq!(
        requests.len(),
        3,
        "one request per gate fire plus the answer"
    );
    let message_counts: Vec<usize> = requests
        .iter()
        .map(|body| {
            serde_json::from_str::<serde_json::Value>(body)
                .expect("request body")
                .get("messages")
                .and_then(|m| m.as_array())
                .map(|m| m.len())
                .unwrap_or(0)
        })
        .collect();
    // Each continuation appends the answer and its injected reminder: the
    // history grows by exactly two messages, in the same order as before.
    for pair in message_counts.windows(2) {
        assert_eq!(pair[1], pair[0] + 2, "answer + reminder per continuation");
    }
    let second = serde_json::from_str::<serde_json::Value>(&requests[1]).expect("second body");
    let messages = second["messages"].as_array().expect("messages");
    let reminder = messages
        .iter()
        .position(|m| m["content"].to_string().contains("unfinished todos"))
        .expect("the reminder reached the model");
    assert_eq!(
        reminder,
        messages.len() - 1,
        "the reminder is the last message"
    );
    assert_eq!(messages[reminder]["role"], "user");
    assert_eq!(
        messages[reminder - 1]["role"],
        "assistant",
        "the reminder sits right after the answer, as before the split"
    );
    assert!(messages[reminder - 1]["content"]
        .to_string()
        .contains("完成"));
}

/// The turn-end gate reminds the model about unfinished todos, but an
/// in-progress item backed by this session's running background work is
/// honest: a terminal sitting open is not progress, and another session's job
/// never counts.
#[test]
fn the_todo_gate_counts_only_this_sessions_running_background_tasks() {
    let session = dispatch_session("s-todo-gate");
    if let Ok(mut todos) = session.todos.lock() {
        *todos = vec![crate::agent::todo::TodoItem {
            content: "修 bug".into(),
            status: "in_progress".into(),
            active_form: "修 bug 中".into(),
        }];
    }
    assert!(session.todo_gate_reminder().is_some());
    let shell = session
        .ctx
        .jobs
        .new_job(JobKind::Shell, "build", None, None, &session.id, true);
    assert!(
        session.todo_gate_reminder().is_none(),
        "a running background shell backs the active item"
    );
    session
        .ctx
        .jobs
        .finish(&shell, JobStatus::Done { ok: true, code: 0 });
    assert!(session.todo_gate_reminder().is_some());
    let terminal =
        session
            .ctx
            .jobs
            .new_job(JobKind::Terminal, "shell", None, None, &session.id, true);
    assert!(
        session.todo_gate_reminder().is_some(),
        "an open terminal is not progress"
    );
    session.ctx.jobs.finish(&terminal, JobStatus::Stopped);
    let other = session
        .ctx
        .jobs
        .new_job(JobKind::Agent, "agent", None, None, "other", true);
    assert!(session.todo_gate_reminder().is_some());
    session
        .ctx
        .jobs
        .finish(&other, JobStatus::Done { ok: true, code: 0 });
    {
        let mut todos = session.todos.lock().expect("todos");
        *todos = vec![crate::agent::todo::TodoItem {
            content: "待处理".into(),
            status: "pending".into(),
            active_form: "待处理".into(),
        }];
    }
    let agent = session
        .ctx
        .jobs
        .new_job(JobKind::Agent, "agent", None, None, &session.id, true);
    assert!(
        session.todo_gate_reminder().is_some(),
        "pending items still need a decision even with background work"
    );
    session
        .ctx
        .jobs
        .finish(&agent, JobStatus::Done { ok: true, code: 0 });
}
