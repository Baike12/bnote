//! Busy-session input admission and cancellation-scope tests.

use super::*;

/// Busy-session admission: the backend owns queue / steer / start and none of
/// them aborts a running agent.
#[test]
fn busy_send_is_admitted_as_queue_steer_or_start_without_aborting() {
    let session = dispatch_session("s-admission");
    let guard = session.claim_turn().expect("claim turn");
    session.active_turn_id.store(1, Ordering::SeqCst);

    // Queue: listed in the backend queue, removable, broadcast as an event.
    // A `/skill args` message carries a different model prompt; the queue and
    // transcript keep the text the user typed.
    let mut events = session.events.subscribe();
    assert_eq!(
        session
            .submit_input(
                "/queued args",
                "<command-name>/queued</command-name>\n\nskill body",
                vec![],
                "c1",
                InputMode::Queue,
            )
            .expect("queue"),
        "queued"
    );
    let pending = session.run.pending_inputs();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].text, "/queued args");
    assert_eq!(
        pending[0].prompt,
        "<command-name>/queued</command-name>\n\nskill body"
    );
    assert_eq!(pending[0].info().text, "/queued args");
    let id = pending[0].id;
    assert!(matches!(
        events.try_recv().map(|r| r.event),
        Ok(AgentEvent::InputQueue { inputs }) if inputs.len() == 1
    ));
    assert!(session.remove_queued_input(id));
    assert!(session.run.pending_inputs().is_empty());
    while events.try_recv().is_ok() {}

    // Steer: injected at the next safe boundary, not a new turn. The model
    // history receives the expanded prompt; the transcript event receives the
    // command the user typed.
    assert_eq!(
        session
            .submit_input(
                "steer me",
                "expanded steer body",
                vec![],
                "c2",
                InputMode::Steer
            )
            .expect("steer"),
        "steered"
    );
    assert!(session.inject_steer_inputs());
    let hist = session.history();
    let has_user_text = |wanted: &str| {
        hist.iter().any(|item| {
            matches!(
                item,
                ChatItem::Message { role, content }
                    if role == "user"
                        && matches!(
                            content.first(),
                            Some(Content::Text { text }) if text == wanted
                        )
            )
        })
    };
    assert!(has_user_text("expanded steer body"), "history = {hist:?}");
    assert!(
        !has_user_text("steer me"),
        "the model must not receive the display text: {hist:?}"
    );
    assert!(matches!(
        events.try_recv().map(|r| r.event),
        Ok(AgentEvent::UserMessage { text, client_id, .. }) if text == "steer me" && client_id == "c2"
    ));

    // Start: yields the running turn; the next turn claims the input and keeps
    // both the display text and the model prompt.
    assert_eq!(
        session
            .submit_input(
                "start now",
                "expanded start body",
                vec![],
                "c3",
                InputMode::Start,
            )
            .expect("start"),
        "yielded"
    );
    assert!(session.take_yield_request());
    drop(guard);
    match session.run.release() {
        Some(QueuedTurn::Input(input)) => {
            assert_eq!(input.text, "start now");
            assert_eq!(input.prompt, "expanded start body");
        }
        _ => panic!("the yielded input must open the next turn"),
    }
}

#[test]
fn edit_clear_drops_all_pending_inputs() {
    let session = dispatch_session("s-clear-inputs");
    let _guard = session.claim_turn().expect("claim");
    session
        .submit_input("a", "a", vec![], "c1", InputMode::Queue)
        .unwrap();
    session
        .submit_input("b", "b", vec![], "c2", InputMode::Steer)
        .unwrap();
    session
        .submit_input("c", "c", vec![], "c3", InputMode::Start)
        .unwrap();
    session.run.clear_inputs();
    assert!(session.run.pending_inputs().is_empty());
    assert!(!session.inject_steer_inputs());
    assert!(!session.take_yield_request());
}

/// A turn stop cancels only the foreground agents it is waiting on;
/// independent (background/detached) agents and other children keep running.
#[test]
fn stop_turn_cancels_attached_agents_only() {
    let parent = dispatch_session("s-stop-parent");
    let attached = Arc::new(dispatch_session("s-stop-attached"));
    let background = Arc::new(dispatch_session("s-stop-background"));
    {
        let mut children = parent.children.lock().expect("children");
        children.insert(attached.id.clone(), attached.clone());
        children.insert(background.id.clone(), background.clone());
    }
    parent
        .attached
        .lock()
        .expect("attached")
        .insert(attached.id.clone(), "a1".into());

    parent.stop_turn();
    assert!(parent.ctx.abort.is_aborted());
    assert!(
        attached.ctx.abort.is_aborted(),
        "foreground awaited agent stops"
    );
    assert!(
        !background.ctx.abort.is_aborted(),
        "background agent has an independent token and keeps running"
    );
}

#[test]
fn edit_branch_cancellation_is_scoped_to_the_cut_prompt_epoch() {
    let parent = dispatch_session("s-branch-parent");
    let cut = Arc::new(dispatch_session("s-branch-cut"));
    let kept = Arc::new(dispatch_session("s-branch-kept"));
    cut.spawn_prompt_epoch.store(5, Ordering::SeqCst);
    kept.spawn_prompt_epoch.store(4, Ordering::SeqCst);
    {
        let mut children = parent.children.lock().expect("children");
        children.insert(cut.id.clone(), cut.clone());
        children.insert(kept.id.clone(), kept.clone());
    }
    parent.cancel_branch_agents(5);
    assert!(cut.ctx.abort.is_aborted());
    assert!(!kept.ctx.abort.is_aborted());
}

/// Detaching a foreground agent call promotes its job to a background task and
/// wakes the wait with a synthetic result: the agent's own token is untouched.
#[test]
fn detaching_attached_agents_promotes_jobs_without_cancelling_them() {
    let parent = dispatch_session("s-detach-parent");
    let child = Arc::new(dispatch_session("s-detach-child"));
    {
        let mut children = parent.children.lock().expect("children");
        children.insert(child.id.clone(), child.clone());
    }
    let job = parent.ctx.jobs.new_job(
        crate::agent::jobs::JobKind::Agent,
        "explore".to_string(),
        None,
        None,
        &parent.id,
        false,
    );
    assert!(!job.background());
    parent
        .agent_jobs
        .lock()
        .expect("agent jobs")
        .insert(child.id.clone(), job.id.clone());
    parent
        .attached
        .lock()
        .expect("attached")
        .insert(child.id.clone(), job.id.clone());
    let mut events = parent.events.subscribe();

    parent.detach_attached_agents();

    assert!(
        job.background(),
        "the job is now listed as a background task"
    );
    assert!(
        !child.ctx.abort.is_aborted(),
        "the detached agent keeps its independent token"
    );
    assert!(parent.attached.lock().expect("attached").is_empty());
    let mut saw_detached = false;
    let mut saw_jobs = false;
    while let Ok(record) = events.try_recv() {
        match record.event {
            AgentEvent::SubagentDetached { agent_id, task_id } => {
                assert_eq!(agent_id, child.id);
                assert_eq!(task_id, job.id);
                saw_detached = true;
            }
            AgentEvent::Jobs { .. } => saw_jobs = true,
            _ => {}
        }
    }
    assert!(saw_detached, "the panel row learns it became background");
    assert!(saw_jobs, "the job strip is refreshed");
}

/// Stopping one agent cancels its subtree only: siblings and the parent turn
/// are untouched.
#[test]
fn stopping_a_subagent_cancels_only_its_subtree() {
    let parent = dispatch_session("s-tree-parent");
    let child = Arc::new(dispatch_session("s-tree-child"));
    let grandchild = Arc::new(dispatch_session("s-tree-grandchild"));
    let sibling = Arc::new(dispatch_session("s-tree-sibling"));
    child
        .children
        .lock()
        .expect("grandchildren")
        .insert(grandchild.id.clone(), grandchild.clone());
    {
        let mut children = parent.children.lock().expect("children");
        children.insert(child.id.clone(), child.clone());
        children.insert(sibling.id.clone(), sibling.clone());
    }

    assert!(parent.stop_child(&child.id).is_some());
    assert!(child.ctx.abort.is_aborted());
    assert!(grandchild.ctx.abort.is_aborted());
    assert!(!sibling.ctx.abort.is_aborted());
    assert!(!parent.ctx.abort.is_aborted());
}

/// Rewinding a branch claims the cut agents' wake notifications and drops
/// their parked notices, so a late report cannot enter the rewritten history.
#[test]
fn cancelling_a_branch_claims_its_job_notification_and_drops_notices() {
    let parent = dispatch_session("s-branch-notify");
    let child = Arc::new(dispatch_session("s-branch-notify-child"));
    child.spawn_prompt_epoch.store(3, Ordering::SeqCst);
    {
        let mut children = parent.children.lock().expect("children");
        children.insert(child.id.clone(), child.clone());
    }
    let job = parent.ctx.jobs.new_job(
        crate::agent::jobs::JobKind::Agent,
        "cut".to_string(),
        None,
        None,
        &parent.id,
        false,
    );
    assert!(job.detach(), "the job was still foreground/detached");
    parent
        .agent_jobs
        .lock()
        .expect("agent jobs")
        .insert(child.id.clone(), job.id.clone());
    parent
        .run
        .push(format!("job {} finished: late report", job.id));

    parent.cancel_branch_agents(3);

    assert!(child.ctx.abort.is_aborted());
    assert!(
        !job.claim_notification(),
        "the completion notification was claimed by the cancel"
    );
    assert!(
        !parent.run.drain().iter().any(|n| n.contains(&job.id)),
        "parked notices of the cut job are gone"
    );
}
