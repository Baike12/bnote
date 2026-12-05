//! Provider unit tests.

use super::anthropic::*;
use super::openai::*;
use super::wire::*;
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

/// The decode clock opens on the first *content* delta, not on the request
/// head or a tool event: that is the window the footer divides output tokens
/// by, and the frontend cannot time it (the stream pacer delays display).
#[test]
fn the_decode_clock_opens_on_the_first_content_delta() {
    let clock = super::turn::DecodeClock::new();
    assert_eq!(clock.decode_ms(), None, "nothing has streamed yet");
    clock.observe(&AgentEvent::ToolStart {
        id: "t1".into(),
        name: "Read".into(),
        input: json!({}),
    });
    assert_eq!(clock.decode_ms(), None, "a tool start is not a token");
    std::thread::sleep(Duration::from_millis(20));
    clock.observe(&AgentEvent::ThinkingDelta { text: "…".into() });
    std::thread::sleep(Duration::from_millis(40));
    // A later delta must not reopen the window: the first one wins.
    clock.observe(&AgentEvent::TextDelta { text: "x".into() });
    let window = clock.decode_ms().expect("the window is open");
    assert!(
        window >= 30,
        "the window starts at the first delta, not the last: {window}ms"
    );
}
