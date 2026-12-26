//! The model turn loop and the tool-call round.

use super::text::ToolCall;
use super::*;
use futures::stream::{FuturesUnordered, StreamExt};

/// Races one tool call against the turn's stop token.
///
/// Cancellation lives at the await boundary: dropping the tool future unwinds
/// its awaits on the next poll, so a tool that never returns — an unbounded
/// directory walk, a hung MCP call — cannot pin the turn after the user pressed
/// stop. A tool that owns an OS process or a remote request must observe the
/// token itself; Bash does (`shell::run_command` selects on it and kills the
/// child). A dropped future leaves anything it already started running outside
/// the turn — the same cooperative contract CC, codex and ZCode use.
#[cfg(test)]
async fn until_stopped(
    abort: &crate::agent::cancel::Abort,
    tool: impl std::future::Future<Output = ToolOutput>,
) -> ToolOutput {
    tokio::select! {
        out = tool => out,
        _ = abort.wait() => ToolOutput::text(false, tool_use_error("aborted by user")),
    }
}

impl Session {
    /// The turn loop. `dispatch` is erased so the subagent path never nests
    /// back into this future type (see the trait comment above).
    pub(super) async fn run_loop(
        &self,
        dispatch: &dyn ToolDispatch,
    ) -> Result<TurnOutcome, String> {
        // CC's `maxTurns`: a budget exists only when a caller supplies one.
        // The interactive loop is unbounded, so 0 means "no cap".
        let max_turns = self.def.max_turns;
        let mut turn_count = 0u32;
        // The output ceiling starts at the provider's value; one `max_tokens`
        // hit raises it, further hits inject a resume message (CC's recovery).
        let mut max_tokens_override: Option<u32> = None;
        let mut escalations = 0u32;
        let mut recoveries = 0u32;
        // `pause_turn` resumes (Anthropic long turns), capped like stop blocks.
        let mut pause_resumes = 0u32;
        // Stop hooks may force another turn; capped so a broken hook cannot
        // loop forever.
        let mut stop_blocks = 0u32;
        // The turn-end todo gate: re-open a turn that stopped with unfinished
        // todos, capped so a model that ignores it cannot spin.
        let mut todo_gates = 0u32;
        // How far the context-overflow ladder has advanced (0 = untouched).
        let mut overflow_stage = 0u8;
        loop {
            if self.ctx.abort.is_aborted() {
                return Ok(TurnOutcome::new("aborted"));
            }
            // "Start now" ends the current turn cleanly at the next boundary;
            // the queued input opens the next turn and running agents continue.
            if self.take_yield_request() {
                return Ok(TurnOutcome::new("yielded"));
            }
            // Steering messages enter at the safe boundary between rounds.
            self.inject_steer_inputs();
            // A subagent writes its transcript before each request: a crash or a
            // quota failure must not erase the work already done.
            if self.parent_id.is_some() {
                self.persist_agent("running");
            }
            self.refresh_dynamic_prompt();
            // Eviction is the cheap layer: it runs before the compaction and
            // warning checks so both read the prompt that is actually sent.
            self.prepare_projection();
            self.maybe_auto_compact().await?;
            self.inject_pending_wakeups();
            let tools = self.tool_defs();
            let sink = |event: AgentEvent| self.emit(event);
            let snapshot = self.request_items();
            let request = self.prompt_snapshot();
            let system = self
                .system_prompt
                .read()
                .map(|g| g.clone())
                .unwrap_or_default();
            let sink_ref: &(dyn Fn(AgentEvent) + Send + Sync) = &sink;
            // One provider per round: a model swap mid-turn applies to the next
            // round, never to the request that is already streaming.
            let provider = self.provider();
            // The request token is a child of the turn token: explicit stop
            // still cancels the stream, while steering preempts only this
            // request without aborting the turn.
            let request_abort = self.new_request_token();
            // Leave room for the reply inside the window: the threshold may be
            // loosened to the window's 8% band, but a configured 72k reply
            // ceiling must not make input + max_tokens exceed the window.
            let (system_tokens, tools_tokens, mcp_tokens, _) = self.fixed_context_parts();
            let prompt_estimate = crate::agent::compact::estimate_items(&snapshot)
                + system_tokens
                + tools_tokens
                + mcp_tokens;
            let configured_ceiling = max_tokens_override.unwrap_or(provider.max_tokens);
            let window = self.context_window();
            let ceiling = if window > 0 {
                let room = window
                    .saturating_sub(prompt_estimate)
                    .saturating_sub(1_000)
                    .clamp(1_024, u64::from(u32::MAX)) as u32;
                configured_ceiling.min(room).max(1_024)
            } else {
                configured_ceiling
            };
            let opts = TurnOptions {
                max_tokens: Some(ceiling),
                abort: request_abort,
                thinking: self.thinking_enabled(),
                log: self.request_log(),
                session: self.id.clone(),
                purpose: if self.parent_id.is_some() {
                    "subagent"
                } else {
                    "turn"
                },
                cache_write: true,
            };
            let turn = provider
                .stream_turn_with(&system, &snapshot, &tools, sink_ref, &opts)
                .await;
            let turn = match turn {
                Ok(t) => t,
                Err(e) if e == ABORTED => {
                    if self.ctx.abort.is_aborted() {
                        return Ok(TurnOutcome::new("aborted"));
                    }
                    // Preempted before any output (steering/start): continue at
                    // the next safe boundary without aborting the turn.
                    if self.take_yield_request() {
                        return Ok(TurnOutcome::new("yielded"));
                    }
                    continue;
                }
                // The overflow ladder: the provider refused a request the
                // usage had not seen coming. Evict first (no model call, the
                // projection is rebuilt on the retry), summarize second, then
                // drop the oldest rounds from this request's projection
                // (grok-build's Verbatim → Fitted → Lossy), and only then
                // surface the error. A compaction failure inside the ladder
                // continues to lossy instead of failing the turn; the bound of
                // five retries keeps a provider that always answers "too long"
                // from spinning.
                Err(e) if crate::agent::compact::is_context_overflow(&e) && overflow_stage < 5 => {
                    overflow_stage += 1;
                    match overflow_stage {
                        1 => self.force_evict.store(true, Ordering::SeqCst),
                        2 => {
                            self.force_evict.store(false, Ordering::SeqCst);
                            if !self.history_moved_since_compaction() {
                                // Nothing new since the last summary: another
                                // pass would summarize the summary.
                                self.escalate_lossy();
                            } else if let Err(failure) = self.compact(CompactTrigger::Auto).await {
                                self.emit(AgentEvent::Notice {
                                    text: format!("automatic compaction failed; dropping oldest rounds for this request instead: {failure}"),
                                });
                            }
                        }
                        _ => self.escalate_lossy(),
                    }
                    continue;
                }
                Err(e) => return Err(e),
            };
            // The request fit: whatever the ladder dropped is no longer needed,
            // and the full history rides on the next request.
            self.lossy_drops.store(0, Ordering::SeqCst);
            if let Some(usage) = turn.usage {
                self.record_measured_usage(request, usage);
                self.last_usage
                    .lock()
                    .map(|mut g| *g = Some(usage))
                    .unwrap_or(());
                let totals = {
                    let mut guard = self.usage_totals.lock().unwrap_or_else(|e| e.into_inner());
                    guard.add(usage);
                    *guard
                };
                // The latest request gives the current context occupancy; the
                // totals give the hit rate the session actually enjoys.
                self.emit(AgentEvent::Usage {
                    input: usage.input,
                    output: usage.output,
                    cache_read: usage.cache_read,
                    model: provider.model.clone(),
                    session_input: totals.input,
                    session_cache_read: totals.cache_read,
                    session_requests: totals.requests,
                    decode_ms: turn.decode_ms,
                });
                // The goal's token budget is the only mechanical spend guard
                // besides the turn window; a crossing parks the goal (no new
                // continuation), the current turn finishes.
                self.account_goal_usage(usage);
            }
            // Preempted mid-stream (steering/start): keep the partial text
            // and thinking, drop any incomplete tool use (an assistant tool
            // call without a result would break the next request), then yield
            // or continue with the injected input.
            if turn.stop_reason == "preempted" {
                if self.ctx.abort.is_aborted() {
                    return Ok(TurnOutcome::new("aborted"));
                }
                let partial: Vec<Content> = turn
                    .blocks
                    .into_iter()
                    .filter(|block| match block {
                        Content::ToolUse { .. } => false,
                        Content::Text { text } => !text.is_empty(),
                        Content::Thinking { text, redacted, .. } => {
                            redacted.is_some() || !text.is_empty()
                        }
                        _ => true,
                    })
                    .collect();
                if !partial.is_empty() {
                    self.push_history(ChatItem::Message {
                        role: "assistant".into(),
                        content: partial.clone(),
                    });
                    crate::remote::recorder::record_round(self, &partial, &[]);
                }
                if self.take_yield_request() {
                    return Ok(TurnOutcome::new("yielded"));
                }
                continue;
            }
            // Assemble the assistant message from the ordered blocks: an
            // interleaved-thinking model emits thinking between tool calls, and
            // the vendor contract (MiniMax-M3.1) requires the full response —
            // thinking blocks included — back in the history each round.
            let content: Vec<Content> = turn.blocks.clone();
            self.push_history(ChatItem::Message {
                role: "assistant".into(),
                content: content.clone(),
            });
            // Output-token recovery: raise the ceiling once, then ask the model
            // to resume where it stopped. That partial round still belongs in
            // the remote record: every path out of this block ends or restarts
            // the round without reaching the recorder below.
            if turn.hit_max_tokens && turn.tool_calls.is_empty() {
                crate::remote::recorder::record_round(self, &content, &[]);
                if escalations == 0 {
                    escalations += 1;
                    let escalated = escalated_ceiling(provider.max_tokens);
                    max_tokens_override = Some(escalated);
                    self.emit(AgentEvent::Notice {
                        text: format!(
                            "output hit the limit; raised to {} tokens and continuing",
                            escalated
                        ),
                    });
                    continue;
                }
                if recoveries < MAX_OUTPUT_TOKENS_RECOVERY {
                    recoveries += 1;
                    self.push_history(ChatItem::user_text(
                        "Output token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.",
                    ));
                    continue;
                }
                return Ok(TurnOutcome::new("max_tokens"));
            }
            if turn.tool_calls.is_empty() {
                crate::remote::recorder::record_round(self, &content, &[]);
                // Anthropic long-turn semantics: `pause_turn` pauses a turn that
                // grew too long server-side; the partial assistant message is
                // already in the history and the documented resume is simply
                // re-requesting. Capped so a chatty gateway cannot spin here.
                if turn.stop_reason == "pause_turn" {
                    if pause_resumes < MAX_PAUSE_RESUMES {
                        pause_resumes += 1;
                        continue;
                    }
                    self.emit(AgentEvent::Notice {
                        text: format!(
                            "pause resumes exceeded {MAX_PAUSE_RESUMES}; ending this turn"
                        ),
                    });
                }
                // A non-standard stop the user must see (refusal / context
                // exceeded / provider quirks); max_tokens has its own recovery
                // above and the truncation notice was already emitted by the
                // provider.
                if !turn.hit_max_tokens {
                    match turn.stop_reason.as_str() {
                        "" | "end_turn" | "stop" | "pause_turn" | "stream_truncated" => {}
                        other => self.emit(AgentEvent::Notice {
                            text: format!("model stop reason: {other}"),
                        }),
                    }
                }
                // A response with no tool calls ends the turn. A background
                // notice that arrived while this answer streamed must NOT
                // extend it: the queue's release hands that notice to its own
                // wake turn. A Stop hook block or the todo gate continues the
                // same backend turn, but the answer is already complete: emit
                // the segment boundary before injecting the reminder so the
                // panel closes the answer and opens the continuation below it
                // instead of swallowing the answer into the work section.
                let stop = self
                    .run_hook(
                        "Stop",
                        None,
                        serde_json::json!({"stop_hook_active": stop_blocks > 0}),
                    )
                    .await;
                if stop.block && stop_blocks < 3 {
                    stop_blocks += 1;
                    let reason = stop.reason.unwrap_or_else(|| {
                        "The stop hook blocked the end of the turn; continue the work.".to_string()
                    });
                    self.emit(AgentEvent::TurnSegment {
                        reason: "stop_hook".into(),
                    });
                    self.push_history(ChatItem::user_text(&format!(
                        "<system-reminder>{}</system-reminder>",
                        reason
                    )));
                    continue;
                }
                if todo_gates < todo::MAX_GATE_FIRES {
                    if let Some(reminder) = self.todo_gate_reminder() {
                        todo_gates += 1;
                        self.emit(AgentEvent::TurnSegment {
                            reason: "todo_gate".into(),
                        });
                        self.push_history(ChatItem::user_text(&format!(
                            "<system-reminder>{reminder}</system-reminder>"
                        )));
                        continue;
                    }
                }
                return Ok(TurnOutcome::new("end"));
            }
            turn_count += 1;
            let mut calls: Vec<ToolCall> = turn
                .tool_calls
                .iter()
                .filter_map(|c| match c {
                    Content::ToolUse {
                        id,
                        name,
                        input,
                        input_error,
                    } => Some(ToolCall {
                        id: id.clone(),
                        name: name.clone(),
                        input: input.clone(),
                        input_error: input_error.clone(),
                    }),
                    _ => None,
                })
                .collect();
            let results = self.execute_calls(dispatch, &mut calls).await;
            crate::remote::recorder::record_round(self, &content, &results);
            if !results.is_empty() {
                self.push_history(ChatItem::Message {
                    role: "user".into(),
                    content: results,
                });
            }
            // Attachments go after the tool results: the API rejects a
            // tool_result message interleaved with ordinary user messages.
            let reminders = self.take_attachments();
            if !reminders.is_empty() {
                self.extend_history(reminders.into_iter().map(|reminder| {
                    ChatItem::user_text(&format!("<system-reminder>{}</system-reminder>", reminder))
                }));
            }
            if self.ctx.abort.is_aborted() {
                return Ok(TurnOutcome::new("aborted"));
            }
            // CC's `max_turns_reached`: only an explicit budget ends the turn,
            // and it does so silently — no warning, no injected reminder, no
            // extra round. The user's next message continues the session.
            if turn_budget_reached(max_turns, turn_count) {
                return Ok(TurnOutcome::new("max_turns"));
            }
        }
    }

    /// Validates, authorizes and runs all tool calls of one assistant message.
    /// The returned results are in call order, one per call.
    pub(super) async fn execute_calls(
        &self,
        dispatch: &dyn ToolDispatch,
        calls: &mut [ToolCall],
    ) -> Vec<Content> {
        let mut outputs: Vec<Option<ToolOutput>> = (0..calls.len()).map(|_| None).collect();
        let mut ready: Vec<usize> = Vec::new();
        for (index, call) in calls.iter_mut().enumerate() {
            self.emit(AgentEvent::ToolStart {
                id: call.id.clone(),
                name: call.name.clone(),
                input: call.input.clone(),
            });
            // 1. The streamed JSON must parse.
            if let Some(error) = &call.input_error {
                outputs[index] = Some(ToolOutput::text(
                    false,
                    tool_use_error(format!("InputValidationError: {}", error)),
                ));
                continue;
            }
            // 2. The input must match the schema that was sent to the model.
            if let Some(message) = self.validate_input(&call.name, &call.input) {
                outputs[index] = Some(ToolOutput::text(
                    false,
                    tool_use_error(format!("InputValidationError: {}", message)),
                ));
                continue;
            }
            // 3. A PreToolUse hook can deny, ask, allow or rewrite the input.
            //    Its `allow` never overrides the settings' deny/ask rules
            //    (CC's toolHooks contract).
            let pre = self
                .run_hook(
                    "PreToolUse",
                    Some(&call.name),
                    serde_json::json!({
                        "tool_name": call.name,
                        "tool_input": call.input,
                    }),
                )
                .await;
            self.push_hook_context(&pre.context);
            if let Some(updated) = pre.updated_input {
                call.input = updated;
            }
            if pre.decision == Some(Decision::Deny) {
                outputs[index] = Some(ToolOutput::text(
                    false,
                    tool_use_error(permissions::denial_message(&call.name)),
                ));
                continue;
            }
            // 4. Settings rules, then the definition's permissions, then the mode.
            let settings = self.current_settings();
            let rules = permissions::Rules {
                allow: &settings.permissions.allow,
                ask: &settings.permissions.ask,
                deny: &settings.permissions.deny,
            };
            let generic_decision = match pre.decision {
                // Hook `ask` forces the prompt; `allow` only skips the mode's
                // default prompt, the rules still run.
                Some(Decision::Ask) => Decision::Ask,
                _ => permissions::decide_with_rules(
                    self.permission_mode(),
                    &self.def,
                    &rules,
                    &call.name,
                    &call.input,
                ),
            };
            let is_computer = crate::agent::tools::canonical(&call.name) == "Computer";
            let gate = is_computer
                .then(|| crate::computer_use::gate(self.ctx.computer_use.as_ref(), &call.input));
            let (decision, deny_reason) = match (generic_decision, gate) {
                (Decision::Deny, _) => (Decision::Deny, permissions::denial_message(&call.name)),
                (_, Some(crate::computer_use::GateDecision::Deny(reason))) => {
                    (Decision::Deny, reason)
                }
                (Decision::Ask, _) => (Decision::Ask, String::new()),
                (_, Some(crate::computer_use::GateDecision::Ask { .. })) => {
                    (Decision::Ask, String::new())
                }
                (Decision::Allow, _) => (Decision::Allow, String::new()),
            };
            match decision {
                Decision::Deny => {
                    outputs[index] = Some(ToolOutput::text(false, tool_use_error(&deny_reason)));
                }
                Decision::Ask => match self.ask_permission(&call.name, &call.input).await {
                    PermissionAnswer {
                        allow: true,
                        remember,
                        ..
                    } => {
                        if is_computer {
                            crate::computer_use::confirm(
                                self.ctx.computer_use.as_ref(),
                                &call.input,
                                remember,
                            );
                        }
                        ready.push(index);
                    }
                    PermissionAnswer { feedback, .. } => {
                        outputs[index] = Some(ToolOutput::text(
                            false,
                            tool_use_error(permissions::reject_message(feedback.as_deref())),
                        ));
                    }
                },
                Decision::Allow => ready.push(index),
            }
        }
        // Consecutive concurrency-safe calls share one parallel batch; anything
        // else runs alone, in call order.
        let mut cursor = 0usize;
        while cursor < ready.len() {
            if self.ctx.abort.is_aborted() {
                self.cancel_attached_agents();
                for &index in &ready[cursor..] {
                    outputs[index] =
                        Some(ToolOutput::text(false, tool_use_error("aborted by user")));
                }
                break;
            }
            let first = ready[cursor];
            let safe = crate::agent::tools::is_concurrency_safe(&calls[first].name);
            let mut group = vec![first];
            cursor += 1;
            if safe {
                while cursor < ready.len() {
                    let next = ready[cursor];
                    // Only consecutive calls form a batch (CC keeps call order).
                    if next != group[group.len() - 1] + 1
                        || !crate::agent::tools::is_concurrency_safe(&calls[next].name)
                    {
                        break;
                    }
                    group.push(next);
                    cursor += 1;
                }
            }
            if group.len() == 1 {
                let index = group[0];
                let out = tokio::select! {
                    out = dispatch.call(&calls[index].id, &calls[index].name, &calls[index].input) => out,
                    _ = self.ctx.abort.wait() => {
                        self.cancel_attached_agents();
                        ToolOutput::text(false, tool_use_error("aborted by user"))
                    }
                };
                outputs[index] = Some(out);
                continue;
            }
            let semaphore = Arc::new(tokio::sync::Semaphore::new(MAX_TOOL_CONCURRENCY));
            let mut pending: FuturesUnordered<_> = group
                .iter()
                .map(|&index| {
                    let id = calls[index].id.clone();
                    let name = calls[index].name.clone();
                    let input = calls[index].input.clone();
                    let semaphore = semaphore.clone();
                    async move {
                        let _permit = semaphore.acquire().await;
                        (index, dispatch.call(&id, &name, &input).await)
                    }
                })
                .collect();
            // Results land per call, so a stop keeps the batch's finished
            // results and drops only what is still running.
            loop {
                tokio::select! {
                    finished = pending.next() => match finished {
                        Some((index, out)) => outputs[index] = Some(out),
                        None => break,
                    },
                    _ = self.ctx.abort.wait() => {
                        self.cancel_attached_agents();
                        break;
                    }
                }
            }
            drop(pending);
            for &index in &group {
                if outputs[index].is_none() {
                    outputs[index] =
                        Some(ToolOutput::text(false, tool_use_error("aborted by user")));
                }
            }
        }
        let mut results = Vec::with_capacity(calls.len());
        for (index, call) in calls.iter().enumerate() {
            let mut out = outputs[index]
                .take()
                .unwrap_or_else(|| ToolOutput::text(false, tool_use_error("tool did not run")));
            // PostToolUse / PostToolUseFailure: the hook sees the result and can
            // add context the model needs right after acting.
            let post = self
                .run_hook(
                    if out.ok {
                        "PostToolUse"
                    } else {
                        "PostToolUseFailure"
                    },
                    Some(&call.name),
                    serde_json::json!({
                        "tool_name": call.name,
                        "tool_input": call.input,
                        "tool_response": out.text,
                        "is_error": !out.ok,
                    }),
                )
                .await;
            if !post.context.is_empty() {
                let extra = post.context.join("\n\n");
                out.text.push_str(&format!(
                    "\n\n<hook-context>\n{}\n</hook-context>",
                    extra.trim()
                ));
            }
            // Never truncate in place: a huge result goes to a file with a
            // preview, so the model can read the rest itself.
            out.text = self.results.cap(&self.id, out.text);
            if out.ok && matches!(crate::agent::tools::canonical(&call.name), "Write" | "Edit") {
                if let Some(path) = call.input["path"]
                    .as_str()
                    .or_else(|| call.input["file_path"].as_str())
                {
                    self.note_changed(path);
                }
            }
            self.emit(AgentEvent::ToolEnd {
                id: call.id.clone(),
                ok: out.ok,
                output: out.text.clone(),
                images: out.images.clone(),
                diff: out.diff.clone(),
                diff_stats: out.diff_stats,
            });
            results.push(Content::ToolResult {
                tool_use_id: call.id.clone(),
                content: out.text,
                is_error: !out.ok,
                images: out.images,
                diff: out.diff,
                diff_stats: out.diff_stats,
            });
        }
        self.results.apply_budget(&self.id, &mut results);
        results
    }
}

impl Session {
    /// The overflow ladder's last resort: drop the oldest rounds from **this
    /// request's projection** only. The stored history is untouched, so the
    /// next request (and the transcript, and the rewind anchor) still has
    /// everything; the notice says so.
    fn escalate_lossy(&self) {
        const MAX_LOSSY_ROUNDS: usize = 3;
        let drops = (self.lossy_drops.load(Ordering::SeqCst) + 1).min(MAX_LOSSY_ROUNDS);
        if drops == self.lossy_drops.load(Ordering::SeqCst) {
            return;
        }
        self.lossy_drops.store(drops, Ordering::SeqCst);
        self.emit(AgentEvent::Notice {
            text: format!("context still exceeds the window; dropping the oldest {drops} rounds for this request only (history kept)"),
        });
    }

    /// Running background work of this session that can legitimately back an
    /// `in_progress` todo: shell commands and subagents, never an open
    /// terminal (a shell sitting at a prompt is not progress) and never a
    /// foreground supervision job.
    fn running_background_tasks(&self) -> usize {
        self.ctx
            .jobs
            .background_infos(0)
            .into_iter()
            .filter(|job| {
                job.status.is_running() && job.owner == self.id && job.kind != JobKind::Terminal
            })
            .count()
    }

    /// The reminder for a turn that ended with unfinished todos, or None when
    /// there is nothing left to check off.
    pub(super) fn todo_gate_reminder(&self) -> Option<String> {
        let todos = self.todos.lock().map(|g| g.clone()).unwrap_or_default();
        todo::gate_reminder(&todos, self.running_background_tasks())
    }

    /// Moves pending background-task notices into the history. Returns true
    /// when something was injected (the caller keeps the turn alive).
    fn inject_pending_wakeups(&self) -> bool {
        let drained: Vec<String> = self.run.drain();
        if drained.is_empty() {
            return false;
        }
        self.extend_history(
            drained
                .into_iter()
                .map(|notice| ChatItem::user_text(&notice)),
        );
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    /// The LS hang that froze the panel: the tool never returned and the stop
    /// token only set a flag the running await never read. Cancellation is now
    /// at the await boundary, so the call returns as soon as stop is pressed.
    #[tokio::test]
    async fn a_stop_interrupts_a_tool_that_never_returns() {
        let abort = crate::agent::cancel::Abort::new();
        let flag = abort.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(80)).await;
            flag.abort();
        });
        let out = tokio::time::timeout(
            Duration::from_secs(3),
            until_stopped(&abort, async {
                tokio::time::sleep(Duration::from_secs(3600)).await;
                ToolOutput::text(true, "finished")
            }),
        )
        .await
        .expect("a stop must release the await");
        assert!(!out.ok, "{}", out.text);
        assert_eq!(out.text, tool_use_error("aborted by user"));
    }

    /// A tool that finishes on its own keeps its result: the stop token only
    /// wins when it fires first.
    #[tokio::test]
    async fn a_finished_tool_is_not_overwritten_by_the_token() {
        let abort = crate::agent::cancel::Abort::new();
        let out = until_stopped(&abort, async { ToolOutput::text(true, "done") }).await;
        assert!(out.ok);
        assert_eq!(out.text, "done");
    }
}
