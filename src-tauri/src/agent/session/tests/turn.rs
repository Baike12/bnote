//! In-flight turn cancellation.

use super::*;
use serde_json::json;

/// A tool that never returns must not pin the turn. The stop command only sets
/// the abort flag; before this contract the in-flight `dispatch.call` await
/// never read it, so the panel stayed on "生成中" with a stop button that did
/// nothing (the LS full-workspace walk that froze a 4.3 GB project).
#[tokio::test]
async fn stop_interrupts_an_in_flight_tool() {
    use super::text::ToolCall;

    struct Stuck;
    impl ToolDispatch for Stuck {
        fn call<'a>(&'a self, _id: &'a str, _name: &'a str, _input: &'a Value) -> BoxTool<'a> {
            Box::pin(async {
                tokio::time::sleep(std::time::Duration::from_secs(3600)).await;
                ToolOutput::text(true, "never")
            })
        }
    }

    let session = dispatch_session("s-stop-in-flight");
    *session.permission_mode.lock().expect("mode") = crate::agent::permissions::Mode::Full;
    let abort = session.ctx.abort.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        abort.abort();
    });
    let mut calls = vec![ToolCall {
        id: "t1".into(),
        name: "LS".into(),
        input: json!({}),
        input_error: None,
    }];
    let results = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        session.execute_calls(&Stuck, &mut calls),
    )
    .await
    .expect("the stop must release execute_calls");
    assert_eq!(results.len(), 1);
    match &results[0] {
        Content::ToolResult {
            content, is_error, ..
        } => {
            assert!(is_error);
            assert!(content.contains("aborted by user"), "{content}");
        }
        other => panic!("expected a tool result, got {other:?}"),
    }
}
