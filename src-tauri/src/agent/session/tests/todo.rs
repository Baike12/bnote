//! Turn-end todo gate tests.

use super::*;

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
