//! History, compaction and restore rules.

use super::*;

/// The gateway's two counters separate the two kinds of history change: an
/// append keeps the prefix (a prepared summary stays adoptable), a replacement
/// or truncation moves the prefix (it does not).
#[test]
fn an_append_keeps_the_rewrite_generation_and_a_replacement_moves_it() {
    let session = dispatch_session("s-history-gen");
    session.push_history(ChatItem::user_text("a"));
    let version = session.history_version();
    let rewrite = session.history_rewrite();
    session.push_history(ChatItem::user_text("b"));
    assert!(
        session.history_version() > version,
        "a write moves the version"
    );
    assert_eq!(
        session.history_rewrite(),
        rewrite,
        "an append never rewrites the prefix"
    );
    session.replace_history(vec![ChatItem::user_text("summary")]);
    assert_eq!(session.history_rewrite(), rewrite + 1);
    // A rewrite invalidates every index: the eviction boundary and the lossy
    // ladder are reset inside the gateway so no caller can forget one.
    session.evict_before.store(7, Ordering::SeqCst);
    session.lossy_drops.store(2, Ordering::SeqCst);
    session.replace_history(vec![ChatItem::user_text("again")]);
    assert_eq!(session.evict_before.load(Ordering::SeqCst), 0);
    assert_eq!(session.lossy_drops.load(Ordering::SeqCst), 0);
}

/// A speculative candidate installs only over the history it summarized:
/// appends after the preparation are kept verbatim, a rewrite in between drops
/// the candidate, and the checks happen under the `items` lock.
#[test]
fn a_prepared_summary_is_adopted_only_over_the_history_it_saw() {
    let session = dispatch_session("s-history-adopt");
    session.push_history(ChatItem::user_text("first"));
    let rewrite = session.history_rewrite();
    // The user appends while the summary is being prepared: the suffix must
    // survive the adoption.
    session.push_history(ChatItem::user_text("second"));
    let summary = ChatItem::user_text("summary");
    let installed = session
        .adopt_history(rewrite, 1, vec![summary.clone()], None)
        .expect("the append-only candidate is adoptable");
    assert_eq!(
        installed,
        vec![summary.clone(), ChatItem::user_text("second")]
    );
    assert_eq!(session.history(), installed);

    // A replacement between preparation and adoption drops the candidate: it
    // summarized a history that no longer exists.
    let stale = session.history_rewrite();
    session.replace_history(vec![ChatItem::user_text("rewritten")]);
    assert!(session
        .adopt_history(stale, 1, vec![summary.clone()], None)
        .is_none());
    assert!(session
        .adopt_history(rewrite, 0, vec![summary.clone()], None)
        .is_none());
    // A prefix longer than the history is the same failure.
    let current = session.history_rewrite();
    assert!(session
        .adopt_history(current, 9, vec![summary], None)
        .is_none());
    assert_eq!(session.history(), vec![ChatItem::user_text("rewritten")]);
}

/// Injected reminders never delimit a round and never become the rewind
/// anchor: the real prompt behind them is what a compaction summarizes and
/// what "edit and resend" edits.
#[test]
fn an_injected_reminder_is_not_a_prompt() {
    let items = vec![
        ChatItem::user_text("the real request"),
        ChatItem::user_text("<system-reminder>Today's date is ...</system-reminder>"),
    ];
    assert_eq!(seeded_prompt_anchor(&items), Some(0));
    let mut rewound = items.clone();
    assert!(
        truncate_at_prompt(&mut rewound, Some(1)).is_err(),
        "a reminder is not an editable message"
    );
    // The recovery prompt and the compaction summary are synthetic too.
    assert!(!is_user_prompt(&ChatItem::user_text(
        "Output token limit hit. Resume directly."
    )));
    assert!(!is_user_prompt(&ChatItem::user_text(&format!(
        "{}. The conversation is summarized below:",
        crate::agent::compact::SUMMARY_PREAMBLE
    ))));
}

/// A rewind makes the context smaller: the stale occupancy would trigger a
/// compaction immediately, and the item-index cursors no longer name anything.
#[test]
fn a_rewind_clears_the_occupancy_and_the_cursors() {
    let session = dispatch_session("s-rewind-cursors");
    session.seed_history(vec![
        ChatItem::user_text("first"),
        ChatItem::user_text("second"),
    ]);
    if let Ok(mut slot) = session.last_usage.lock() {
        *slot = Some(crate::agent::types::TokenUsage {
            input: 900,
            output: 10,
            cache_read: 0,
        });
    }
    session.evict_before.store(4, Ordering::SeqCst);
    session.lossy_drops.store(1, Ordering::SeqCst);
    let kept = session.rewind_last_prompt().expect("a prompt to edit");
    assert_eq!(kept, 1);
    assert!(session.last_usage.lock().expect("usage").is_none());
    assert_eq!(session.evict_before.load(Ordering::SeqCst), 0);
    assert_eq!(session.lossy_drops.load(Ordering::SeqCst), 0);
    assert_eq!(session.history(), vec![ChatItem::user_text("first")]);
}

/// The guard against re-summarizing the summary is the history version, not
/// the turn: a long tool loop that keeps appending stays eligible for the
/// next compaction inside the same turn, while an unchanged history is never
/// compacted twice in a row.
#[tokio::test]
async fn a_growing_history_is_eligible_for_another_compaction_in_the_same_turn() {
    use crate::agent::compact::SUMMARY_PREAMBLE;
    let session = dispatch_session("s-compaction-version");
    let next = vec![ChatItem::user_text(&format!(
        "{SUMMARY_PREAMBLE}. The conversation is summarized below: ..."
    ))];
    session.replace_history(next.clone());
    session
        .after_compaction(true, 4, &next, "summary", "", false)
        .await;
    assert!(
        !session.history_moved_since_compaction(),
        "the just-installed summary is not eligible again"
    );
    session.push_history(ChatItem::user_text("more work"));
    assert!(
        session.history_moved_since_compaction(),
        "appending inside the same turn makes it eligible"
    );
}

/// A compaction keeps the two pieces of working state that live outside the
/// message history: the todo list and the plan the user approved. Both are
/// capped and ride in one `<system-reminder>` with the restored files.
#[tokio::test]
async fn a_compaction_restores_the_todo_list_and_the_approved_plan() {
    let session = dispatch_session("s-restore-context");
    if let Ok(mut todos) = session.todos.lock() {
        *todos = vec![crate::agent::todo::TodoItem {
            content: "write the regression test".into(),
            status: "in_progress".into(),
            active_form: "writing the regression test".into(),
        }];
    }
    let plan_path = std::env::temp_dir().join(format!(
        "bnote-plan-{}-{}.md",
        std::process::id(),
        session.history_version()
    ));
    std::fs::write(&plan_path, "# the plan\n\n1. do the thing\n").expect("plan file");
    if let Ok(mut slot) = session.approved_plan.lock() {
        *slot = Some(plan_path.clone());
    }
    let restored = session.restore_context().await.expect("context");
    let ChatItem::Message { content, .. } = &restored else {
        panic!("not a message");
    };
    let text = match &content[0] {
        Content::Text { text } => text.clone(),
        other => panic!("not text: {other:?}"),
    };
    assert!(text.starts_with("<system-reminder>"));
    assert!(text.contains("write the regression test"), "{text}");
    assert!(text.contains("<plan path="), "{text}");
    assert!(text.contains("do the thing"), "{text}");
    assert!(!text.contains("Plan mode is still on"));
    let _ = std::fs::remove_file(&plan_path);
}

/// Occupancy adds the estimate of everything appended after the request the
/// provider reported: without it a long tool loop checked the previous
/// round's input and compacted a whole round late. A rewrite invalidates the
/// measured prefix instead of pairing an old count with a new history.
#[test]
fn occupancy_adds_what_was_appended_since_the_measured_request() {
    let session = dispatch_session("s-occupancy-anchor");
    session.push_history(ChatItem::user_text("first prompt"));
    let snapshot = session.prompt_snapshot();
    let usage = crate::agent::types::TokenUsage {
        input: 900,
        output: 40,
        cache_read: 0,
    };
    session.record_measured_usage(snapshot, usage);
    if let Ok(mut slot) = session.last_usage.lock() {
        *slot = Some(usage);
    }
    assert_eq!(session.occupancy(), 900);

    let appended = "x".repeat(9_000);
    session.push_history(ChatItem::user_text(&appended));
    let after = session.occupancy();
    let delta = crate::agent::compact::estimate_tokens(&appended);
    assert!(
        after >= 900 + delta - 2 && after <= 900 + delta + 2,
        "expected 900 + {delta}, got {after}"
    );

    // Compaction / rewind / restore rewrite the history: the old measurement
    // describes items that are gone, so occupancy falls back to the estimate.
    session.replace_history(Vec::new());
    assert_eq!(session.occupancy(), session.fixed_context_tokens());
}

/// An eviction batch clears contents the measured request carried without
/// rewriting the stored history: the anchor has to see the boundary move,
/// otherwise the old measured input keeps counting content the next request
/// no longer sends (the warning read 326k when the real prompt was 143k).
#[test]
fn an_eviction_batch_invalidates_the_measured_usage_anchor() {
    let session = dispatch_session("s-anchor-evict");
    for i in 0..7 {
        session.push_history(ChatItem::Message {
            role: "assistant".into(),
            content: vec![Content::ToolUse {
                id: format!("t{i}"),
                name: "Read".into(),
                input: json!({}),
                input_error: None,
            }],
        });
        session.push_history(ChatItem::Message {
            role: "user".into(),
            content: vec![tool_result(&format!("t{i}"), &"x".repeat(3_000))],
        });
    }
    let usage = crate::agent::types::TokenUsage {
        input: 900,
        output: 0,
        cache_read: 0,
    };
    session.record_measured_usage(session.prompt_snapshot(), usage);
    if let Ok(mut slot) = session.last_usage.lock() {
        *slot = Some(usage);
    }
    assert_eq!(session.occupancy(), 900);

    // 900 crosses the eviction line of the 1000-window test session; the batch
    // clears the oldest results and the anchor stops describing the prompt.
    session.prepare_projection();
    assert!(
        session.evict_before.load(Ordering::SeqCst) > 0,
        "the eviction batch cleared old tool results"
    );
    let expected = session.fixed_context_tokens()
        + crate::agent::compact::estimate_items(&session.projected_history());
    assert_eq!(session.occupancy(), expected);
    assert_ne!(session.occupancy(), 900);
}

/// The warning is state, not a log line: it is emitted when the occupancy
/// enters the band, updated when the figure moves, and withdrawn when it
/// leaves (eviction cleared the context, a compaction ran, usage fell).
#[test]
fn the_context_warning_follows_the_band_state() {
    let session = dispatch_session("s-context-warning");
    let window = session.context_window();
    let max_tokens = session.provider().max_tokens;
    let ratio = session.compaction_ratio();
    let threshold = crate::agent::compact::auto_compact_threshold(window, max_tokens, ratio);
    let warn = crate::agent::compact::warn_threshold(window, max_tokens, ratio);
    let input = (warn + threshold) / 2;
    session.push_history(ChatItem::user_text("prompt"));
    let usage = crate::agent::types::TokenUsage {
        input,
        output: 0,
        cache_read: 0,
    };
    session.record_measured_usage(session.prompt_snapshot(), usage);
    if let Ok(mut slot) = session.last_usage.lock() {
        *slot = Some(usage);
    }
    let mut events = session.events.subscribe();

    // The anchor sits between the warning line and the compaction threshold.
    assert_eq!(session.occupancy(), input);
    assert!(
        warn < input && input < threshold,
        "{warn} < {input} < {threshold}"
    );
    session.sync_context_warning();
    let record = events.try_recv().expect("warning event");
    let AgentEvent::ContextWarning { text } = &record.event else {
        panic!("expected the warning, got {:?}", record.event);
    };
    let shown = text.clone().expect("warning shown");
    assert!(
        shown.contains(&input.to_string()) && shown.contains(&threshold.to_string()),
        "{shown}"
    );

    // Same figure twice: no duplicate line.
    session.sync_context_warning();
    assert!(
        events.try_recv().is_err(),
        "an unchanged band emits nothing"
    );

    // The figure moved: the same line is updated.
    session.push_history(ChatItem::user_text(&"x".repeat(60)));
    let next = session.occupancy();
    assert!(
        next > input && next < threshold,
        "{input} < {next} < {threshold}"
    );
    session.sync_context_warning();
    let record = events.try_recv().expect("updated warning");
    assert!(
        matches!(&record.event, AgentEvent::ContextWarning { text: Some(updated) } if updated != &shown),
        "{:?}",
        record.event
    );

    // Leaving the band (compaction, rewind, a smaller measured usage) clears it.
    session.clear_usage();
    let record = events.try_recv().expect("cleared warning");
    assert!(matches!(
        record.event,
        AgentEvent::ContextWarning { text: None }
    ));
}

/// A settings ratio overrides the definition's threshold ratio, the same
/// override Claude Code offers; 0 keeps the arithmetic formula.
#[test]
fn the_settings_ratio_overrides_the_definition() {
    let session = dispatch_session("s-compaction-ratio");
    assert_eq!(session.compaction_ratio(), 0.0);
    if let Ok(mut slot) = session.settings.lock() {
        *slot = Arc::new(crate::agent::settings::Settings {
            compaction_threshold: Some(0.9),
            ..crate::agent::settings::Settings::default()
        });
    }
    assert_eq!(session.compaction_ratio(), 0.9);
}
