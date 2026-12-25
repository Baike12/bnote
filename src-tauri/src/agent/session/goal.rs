//! Goal lifecycle on the session: create, continue, verify, pause, clear.
//!
//! The rules live in `agent::goal` (pure, unit-tested); this module is the only
//! writer of the session's goal and of its file. Every transition follows the
//! same shape: mutate under the goal lock, clone, drop the lock, then persist
//! and emit — no disk I/O and no event emission under a lock, and the clone is
//! what the file gets.

use super::*;
use crate::agent::goal::{self as goal_model, Goal, GoalStatus, TurnEnd, Verdict};
use crate::agent::permissions;

impl Session {
    /// The goal as the panel and the start payload see it.
    pub fn goal_snapshot(&self) -> Option<Goal> {
        self.goal.lock().ok().and_then(|guard| guard.clone())
    }

    /// Whether the turn-release hook has a goal to continue. Read-only: the
    /// hook asks before spawning the probe, because a claim that finds no goal
    /// and ends would re-enter the hook (see `RunningGuard::drop`).
    pub(super) fn goal_continuation_pending(&self) -> bool {
        self.goal
            .lock()
            .map(|slot| goal_model::continuation_pending(slot.as_ref()))
            .unwrap_or(false)
    }

    /// The tail-of-projection block. Subagents never see the parent's goal.
    pub(super) fn goal_context(&self) -> Option<String> {
        if self.is_subagent() {
            return None;
        }
        let guard = self.goal.lock().ok()?;
        guard.as_ref().map(goal_model::prompt_block)
    }

    /// Persists the current goal (or removes the file when the goal is gone).
    fn save_goal(&self, goal: Option<&Goal>) -> Result<(), String> {
        let Some(path) = &self.goal_path else {
            return Ok(());
        };
        match goal {
            Some(goal) => goal_model::save(path, goal),
            None => goal_model::remove(path),
        }
    }

    /// Writes a mutated snapshot to disk and tells the panel. A failed write is
    /// reported but never rolls the in-memory state back: a goal that could not
    /// be persisted still governs this session, and the next save retries.
    fn store_goal(&self, goal: &Goal) {
        if let Err(e) = self.save_goal(Some(goal)) {
            self.emit(AgentEvent::Notice {
                text: format!("failed to write the goal to disk: {e} (it will be lost on restart)"),
            });
        }
        self.emit_goal();
    }

    fn emit_goal(&self) {
        self.emit(AgentEvent::Goal {
            goal: self.goal_snapshot(),
        });
    }

    /// Whether this session can own a goal at all: a definition that can claim
    /// completion (study has no `UpdateGoal`) and is not a child.
    fn goal_capable(&self) -> bool {
        !self.is_subagent() && self.def.tool_enabled("UpdateGoal")
    }

    /// Installs a goal snapshot (a fork copies the source objective as a
    /// paused snapshot). Never starts a turn by itself.
    pub fn adopt_goal(&self, goal: Goal) -> Result<(), String> {
        if let Some(path) = &self.goal_path {
            goal_model::save(path, &goal)?;
        }
        if let Ok(mut guard) = self.goal.lock() {
            *guard = Some(goal);
        }
        self.emit_goal();
        Ok(())
    }

    /// Sets a new objective. An unfinished goal must be replaced explicitly;
    /// a completed one can be replaced silently (codex's rule).
    pub fn set_goal(
        self: &Arc<Self>,
        objective: &str,
        token_budget: Option<u64>,
        replace: bool,
    ) -> Result<(), String> {
        if !self.goal_capable() {
            return Err("GOAL_UNSUPPORTED: this session mode does not support goals".into());
        }
        let next = Goal::new(objective, token_budget)?;
        {
            let guard = self.goal.lock().map_err(|e| e.to_string())?;
            if let Some(existing) = guard.as_ref() {
                if existing.status.unfinished() && !replace {
                    return Err(
                        "GOAL_EXISTS: an unfinished goal exists; confirm replacement and retry"
                            .into(),
                    );
                }
            }
        }
        // Persist before publishing: a goal that cannot be written down must
        // not start spending turns.
        if let Some(path) = &self.goal_path {
            goal_model::save(path, &next)?;
        }
        if let Ok(mut guard) = self.goal.lock() {
            *guard = Some(next);
        }
        self.emit_goal();
        self.maybe_continue_goal();
        Ok(())
    }

    /// Edits the current objective/budget in place, counters kept. `None`
    /// leaves a field as it is; a budget of 0 removes the token cap.
    pub fn edit_goal(
        &self,
        objective: Option<&str>,
        token_budget: Option<u64>,
    ) -> Result<(), String> {
        let saved = {
            let mut guard = self.goal.lock().map_err(|e| e.to_string())?;
            let Some(goal) = guard.as_mut() else {
                return Err("GOAL_NONE: this session has no goal".into());
            };
            if let Some(text) = objective {
                goal.objective = goal_model::validate_objective(text)?;
            }
            goal.token_budget = token_budget.filter(|budget| *budget > 0);
            goal.updated_at = goal_model::now_ms();
            goal.clone()
        };
        self.store_goal(&saved);
        Ok(())
    }

    /// The user's controls: pause, resume, complete (skip the verifier), clear.
    pub fn goal_action(self: &Arc<Self>, action: &str) -> Result<(), String> {
        if action == "clear" {
            {
                let mut guard = self.goal.lock().map_err(|e| e.to_string())?;
                *guard = None;
            }
            self.save_goal(None)?;
            self.emit_goal();
            return Ok(());
        }
        let saved = {
            let mut guard = self.goal.lock().map_err(|e| e.to_string())?;
            let Some(goal) = guard.as_mut() else {
                return Err("GOAL_NONE: this session has no goal".into());
            };
            match action {
                "pause" => {
                    if matches!(goal.status, GoalStatus::Complete) {
                        return Err(
                            "GOAL_COMPLETE: the goal is complete and cannot be paused".into()
                        );
                    }
                    goal.pause("paused by the user");
                }
                "resume" => goal.resume()?,
                "complete" => {
                    if goal.status != GoalStatus::Complete {
                        goal.status = GoalStatus::Complete;
                        goal.evidence = "confirmed complete by the user".into();
                        goal.note.clear();
                        goal.updated_at = goal_model::now_ms();
                    }
                }
                other => return Err(format!("GOAL_ACTION: unknown action {other:?}")),
            }
            goal.clone()
        };
        self.store_goal(&saved);
        if action == "resume" {
            self.maybe_continue_goal();
        }
        Ok(())
    }

    /// The model's only goal tool: claim completion (goes through the
    /// independent check) or report a blocker. Pause/resume are the user's.
    pub(super) fn update_goal(&self, input: &Value) -> ToolOutput {
        if self.permission_mode() == permissions::Mode::Plan {
            return ToolOutput::text(
                false,
                tool_use_error("plan mode is read-only: leave plan mode before closing a goal"),
            );
        }
        let status = input["status"].as_str().unwrap_or_default();
        if !matches!(status, "complete" | "blocked") {
            return ToolOutput::text(
                false,
                tool_use_error("status must be \"complete\" or \"blocked\""),
            );
        }
        let evidence = input["evidence"].as_str().unwrap_or_default();
        let saved = {
            let mut guard = match self.goal.lock() {
                Ok(guard) => guard,
                Err(e) => return ToolOutput::text(false, tool_use_error(e.to_string())),
            };
            let Some(goal) = guard.as_mut() else {
                return ToolOutput::text(
                    false,
                    tool_use_error("this session has no goal; the user sets one"),
                );
            };
            let outcome = if status == "complete" {
                goal.claim_completion(evidence)
            } else {
                goal.claim_blocked(evidence)
            };
            if let Err(e) = outcome {
                return ToolOutput::text(false, tool_use_error(e));
            }
            goal.clone()
        };
        self.store_goal(&saved);
        if status == "complete" {
            ToolOutput::text(
                true,
                "Completion claim recorded. An independent verification request will check it after this turn ends; the goal counts as complete only once it passes.",
            )
        } else {
            ToolOutput::text(true, "The goal is marked blocked.")
        }
    }

    /// Adds one request's usage to the goal. Called from the turn loop for
    /// every request; only a token-budget crossing changes state here (the turn
    /// budget is checked before a continuation starts).
    pub(super) fn account_goal_usage(&self, usage: crate::agent::types::TokenUsage) {
        let crossed = {
            let Ok(mut guard) = self.goal.lock() else {
                return;
            };
            let Some(goal) = guard.as_mut() else {
                return;
            };
            if !matches!(goal.status, GoalStatus::Active | GoalStatus::Verifying) {
                return;
            }
            goal.account_tokens(usage.input.saturating_add(usage.output));
            let crossed = goal.status == GoalStatus::Active
                && goal
                    .token_budget
                    .is_some_and(|budget| budget > 0 && goal.tokens_used >= budget);
            if crossed {
                goal.budget_limit("token budget exhausted");
            }
            crossed
        };
        if crossed {
            if let Some(goal) = self.goal_snapshot() {
                self.store_goal(&goal);
            }
        }
    }

    /// The turn epilogue: applies the single transition table to the goal.
    /// Abort/error park the goal; a completion claim runs the verifier before
    /// the turn reports its end, so the panel keeps its busy state until the
    /// verdict exists.
    pub(super) async fn finish_goal_turn(&self, end: TurnEnd, error: Option<&str>) {
        let Some(current) = self.goal_snapshot() else {
            return;
        };
        if self.is_subagent() {
            return;
        }
        let plan = self.permission_mode() == permissions::Mode::Plan;
        let step = goal_model::after_turn(Some(&current), end, plan);
        if step == goal_model::AfterTurn::Verify {
            self.verify_goal(current).await;
            return;
        }
        let saved = {
            let Ok(mut guard) = self.goal.lock() else {
                return;
            };
            let Some(goal) = guard.as_mut() else {
                return;
            };
            // A replaced or cleared goal must not receive this turn's verdict.
            if goal.id != current.id {
                return;
            }
            match step {
                goal_model::AfterTurn::Pause => {
                    goal.pause("stopped by the user; the goal is paused")
                }
                goal_model::AfterTurn::Block => goal.block(&format!(
                    "turn failed: {}",
                    error.unwrap_or("unknown error")
                )),
                goal_model::AfterTurn::Exhaust => {
                    goal.budget_limit(&current.budget_reason().unwrap_or("budget exhausted"))
                }
                _ => {}
            }
            goal.clone()
        };
        self.store_goal(&saved);
    }

    /// The independent completion check: one request, no tools, the same
    /// projected conversation. Fail closed on any error.
    async fn verify_goal(&self, claimed: Goal) {
        let mut items = self.request_items();
        items.push(ChatItem::user_text(&goal_model::verification_prompt(
            &claimed,
        )));
        let collected = Mutex::new(String::new());
        let sink = |event: AgentEvent| {
            if let AgentEvent::TextDelta { text } = event {
                if let Ok(mut buf) = collected.lock() {
                    buf.push_str(&text);
                }
            }
        };
        let tools: Vec<ToolDef> = Vec::new();
        let opts = TurnOptions {
            max_tokens: Some(512),
            abort: self.ctx.abort.clone(),
            thinking: false,
            cache_write: false,
            log: self.request_log(),
            session: self.id.clone(),
            purpose: "goal-verify",
        };
        let turn = self
            .provider()
            .stream_turn_with(goal_model::VERIFIER_SYSTEM, &items, &tools, &sink, &opts)
            .await;
        let used = match &turn {
            Ok(turn) => turn
                .usage
                .map(|usage| usage.input.saturating_add(usage.output))
                .unwrap_or(0),
            Err(_) => 0,
        };
        let verdict = match turn {
            Ok(_) => {
                let text = collected
                    .lock()
                    .map(|guard| guard.clone())
                    .unwrap_or_default();
                goal_model::parse_verdict(&text)
            }
            Err(e) => Verdict::Error(e),
        };
        let saved = {
            let Ok(mut guard) = self.goal.lock() else {
                return;
            };
            let Some(goal) = guard.as_mut() else {
                return;
            };
            if goal.id != claimed.id || goal.status != GoalStatus::Verifying {
                return;
            }
            goal.account_tokens(used);
            match verdict {
                Verdict::Pass(reason) => {
                    goal.status = GoalStatus::Complete;
                    goal.note = if reason.is_empty() {
                        "independent verification passed".into()
                    } else {
                        format!("independent verification passed: {reason}")
                    };
                }
                Verdict::Fail(reason) => {
                    goal.status = GoalStatus::Active;
                    goal.stalled_turns = 0;
                    goal.note = format!(
                        "verification failed: {}",
                        if reason.is_empty() {
                            "insufficient evidence"
                        } else {
                            &reason
                        }
                    );
                }
                Verdict::Error(message) => {
                    goal.pause(&format!("completion verification failed: {message}"));
                }
            }
            goal.clone()
        };
        self.store_goal(&saved);
        self.emit(AgentEvent::Notice {
            text: match &saved.status {
                GoalStatus::Complete => "Goal verification passed; complete".into(),
                GoalStatus::Active => "Goal verification failed; continuing work".into(),
                _ => format!("Goal paused: {}", saved.note),
            },
        });
    }

    /// After one automatic continuation turn: any tool call is progress; three
    /// tool-less turns in a row block the goal.
    fn record_goal_progress(&self, goal_id: &str, had_tool_call: bool) {
        let changed = {
            let Ok(mut guard) = self.goal.lock() else {
                return;
            };
            let Some(goal) = guard.as_mut() else {
                return;
            };
            if goal.id != goal_id || goal.status != GoalStatus::Active {
                return;
            }
            goal.note_turn_progress(had_tool_call);
            goal.clone()
        };
        self.store_goal(&changed);
    }

    /// Starts a continuation turn when the goal allows one. Called after every
    /// turn releases (RunningGuard::drop) and after a user resume.
    pub fn maybe_continue_goal(self: &Arc<Self>) {
        if self.is_subagent() || self.permission_mode() == permissions::Mode::Plan {
            return;
        }
        let Some(guard) = self.claim_turn() else {
            return;
        };
        let turn = {
            let Ok(mut slot) = self.goal.lock() else {
                return;
            };
            let Some(goal) = slot.as_mut() else {
                return;
            };
            if !goal.status.continuable() {
                return;
            }
            if let Some(reason) = goal.budget_reason() {
                goal.budget_limit(reason);
                let snapshot = goal.clone();
                drop(slot);
                self.store_goal(&snapshot);
                return;
            }
            goal.begin_turn();
            (goal.id.clone(), goal.turns_used, goal.max_turns)
        };
        let session = self.clone();
        tauri::async_runtime::spawn(async move {
            session
                .run_goal_turn_claimed(guard, turn.0, turn.1, turn.2)
                .await;
        });
    }

    /// One automatic goal turn. The continuation message is model-only: it is
    /// appended to the history for this turn but never enters the transcript,
    /// because the goal block is re-projected on every request anyway.
    async fn run_goal_turn_claimed(
        &self,
        guard: RunningGuard,
        goal_id: String,
        turn_no: u32,
        max_turns: u32,
    ) {
        self.ctx.abort.reset();
        self.lossy_drops.store(0, Ordering::SeqCst);
        let message = {
            let Ok(guard) = self.goal.lock() else {
                return;
            };
            match guard.as_ref() {
                Some(goal) if goal.id == goal_id && goal.status == GoalStatus::Active => {
                    Some(goal_model::continuation_text(goal))
                }
                _ => None,
            }
        };
        let Some(message) = message else {
            drop(guard);
            return;
        };
        self.push_history(ChatItem::user_text(&message));
        self.emit(AgentEvent::Notice {
            text: format!("Goal continuation ({turn_no}/{max_turns})"),
        });
        self.emit(AgentEvent::TurnStart {
            items: self.history().len(),
        });
        let before = self.history().len();
        self.finish_turn(self.run_loop(&ParentDispatch(self)).await)
            .await;
        let after = self.history();
        let had_tool_call =
            after.len() > before && super::text::count_tool_uses(&after[before..]) > 0;
        self.record_goal_progress(&goal_id, had_tool_call);
        drop(guard);
    }
}
