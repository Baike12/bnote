//! Tool dispatch: shared execution, MCP, permissions and questions.

use super::*;

impl Session {
    pub(super) fn validate_input(&self, name: &str, input: &Value) -> Option<String> {
        let schema = crate::agent::tools::tool_schemas()
            .iter()
            .find(|(registered, _, _)| *registered == name)
            .map(|(_, _, schema)| schema.clone())
            .or_else(|| {
                // MCP tools carry the schema the server advertised; validate it
                // the same way so a malformed call fails locally and cheaply.
                self.mcp
                    .tools()
                    .iter()
                    .find(|t| t.name == name)
                    .map(|t| t.input_schema.clone())
            })?;
        schema::validate(&schema, input).err()
    }

    /// Pauses the turn until the user approves or rejects the call in the panel.
    pub(super) async fn ask_permission(&self, tool: &str, input: &Value) -> PermissionAnswer {
        let request_id = format!(
            "{}-perm-{}",
            self.id,
            self.seq.fetch_add(1, Ordering::Relaxed)
        );
        let (tx, rx) = oneshot::channel();
        // A subagent is not in the app's session registry, so nothing could
        // answer a request carrying its own id. The wait is parked on the
        // parent and the request is emitted on the parent's channel: the panel
        // (and `agent_permission_reply`, which looks the session up by id) then
        // works unchanged. The request id keeps the child prefix, so two
        // children never collide inside the parent's map.
        let relay = self
            .parent_ref
            .lock()
            .ok()
            .and_then(|g| g.as_ref().and_then(|w| w.upgrade()));
        let target: &Session = relay.as_deref().unwrap_or(self);
        if let Ok(mut map) = target.pending_permissions.lock() {
            map.insert(request_id.clone(), tx);
        }
        target.emit(AgentEvent::PermissionRequest {
            id: request_id.clone(),
            tool: tool.to_string(),
            input: input.clone(),
        });
        let answer = tokio::select! {
            _ = self.ctx.abort.wait() => PermissionAnswer { allow: false, feedback: Some("用户中止了本轮".into()), remember: false },
            received = rx => match received {
                Ok(answer) => answer,
                // The waiter was dropped (session torn down): refuse, never run.
                Err(_) => PermissionAnswer { allow: false, feedback: None, remember: false },
            },
        };
        if let Ok(mut map) = target.pending_permissions.lock() {
            map.remove(&request_id);
        }
        answer
    }

    /// Pauses the turn until the panel answers an `ask_user_question` call.
    async fn ask_question(&self, questions: &Value) -> Result<String, String> {
        // CC's bounds, enforced here because the schema validator ignores
        // minItems/maxLength: a card with one option or a 3-line chip is a
        // malformed question, not a UI problem.
        validate_questions(questions)?;
        let request_id = format!("{}-q-{}", self.id, self.seq.fetch_add(1, Ordering::Relaxed));
        let (tx, rx) = oneshot::channel();
        // Same relay as ask_permission: a subagent's question is answered
        // through the parent's channel and pending map.
        let relay = self
            .parent_ref
            .lock()
            .ok()
            .and_then(|g| g.as_ref().and_then(|w| w.upgrade()));
        let target: &Session = relay.as_deref().unwrap_or(self);
        target
            .pending_questions
            .lock()
            .map_err(|e| e.to_string())?
            .insert(request_id.clone(), tx);
        target.emit(AgentEvent::Question {
            id: request_id.clone(),
            questions: questions.clone(),
        });
        let answer = tokio::select! {
            _ = self.ctx.abort.wait() => Err("用户中止了本轮".to_string()),
            received = rx => received.map_err(|_| "问题未回答:等待方已结束".to_string()),
        };
        if let Ok(mut map) = target.pending_questions.lock() {
            map.remove(&request_id);
        }
        answer
    }

    /// Delivers the panel's answer to a waiting `ask_permission`.
    ///
    /// The resolved event lives here, with the map removal: every view that
    /// answers (the desktop panel, the phone, a test) goes through this call,
    /// and the sidebar's live overlay only learns a card is gone from it. The
    /// command layer used to answer without emitting, which left the "授权"
    /// badge on every row the desktop answered.
    pub fn resolve_permission(
        &self,
        request_id: &str,
        answer: PermissionAnswer,
    ) -> Result<(), String> {
        let allow = answer.allow;
        let sender = self
            .pending_permissions
            .lock()
            .map_err(|e| e.to_string())?
            .remove(request_id)
            .ok_or_else(|| format!("PERMISSION_NOT_PENDING: {request_id}"))?;
        sender
            .send(answer)
            .map_err(|_| "PERMISSION_CLOSED: 等待方已结束".to_string())?;
        self.emit(AgentEvent::PermissionResolved {
            id: request_id.to_string(),
            allow,
        });
        Ok(())
    }

    /// Delivers the panel's answer to a waiting `ask_user_question`.
    pub fn resolve_question(&self, request_id: &str, answer: String) -> Result<(), String> {
        let sender = self
            .pending_questions
            .lock()
            .map_err(|e| e.to_string())?
            .remove(request_id)
            .ok_or_else(|| format!("QUESTION_NOT_PENDING: {request_id}"))?;
        sender
            .send(answer)
            .map_err(|_| "QUESTION_CLOSED: 等待方已结束".to_string())?;
        self.emit(AgentEvent::QuestionResolved {
            id: request_id.to_string(),
        });
        Ok(())
    }
}

impl Session {
    pub(super) async fn execute_tool_shared(&self, name: &str, input: &Value) -> ToolOutput {
        if name.starts_with("mcp__") {
            if !self.def.mcp_enabled() {
                return ToolOutput::text(false, tool_use_error("MCP 工具未启用"));
            }
            let Some((server, tool)) = crate::agent::mcp::split_name(name) else {
                return ToolOutput::text(
                    false,
                    tool_use_error(format!("malformed mcp tool name: {}", name)),
                );
            };
            return self.run_mcp(server, tool, input).await;
        }
        // Session-owned tools (they touch session state, not just the context).
        let name = crate::agent::tools::canonical(name);
        match name {
            "TodoWrite" => {
                // Work on a copy: a rejected call must leave the current list
                // intact, not empty the session (the write happens only after
                // validation succeeds).
                let mut current = self.todos.lock().map(|g| g.clone()).unwrap_or_default();
                return match todo::replace_list(&mut current, input) {
                    Ok(summary) => {
                        *self.todos.lock().unwrap_or_else(|e| e.into_inner()) = current.clone();
                        self.emit(AgentEvent::Todos {
                            todos: todo::render(&current),
                        });
                        // The list is already updated in memory; a failed write
                        // must reach the model (it is the one that would rely on
                        // the list after a restart), not be swallowed.
                        match todo::save(&self.todos_path, &current) {
                            Ok(()) => ToolOutput::text(true, summary),
                            Err(e) => ToolOutput::text(
                                true,
                                format!("{summary};注意:清单未能写入磁盘({e}),重启后面板会丢失"),
                            ),
                        }
                    }
                    Err(e) => ToolOutput::text(false, tool_use_error(e)),
                };
            }
            "TodoRead" => {
                let todos = self.todos.lock().map(|g| g.clone()).unwrap_or_default();
                return ToolOutput::text(true, todo::text(&todos));
            }
            "UpdateGoal" => return self.update_goal(input),
            "ScheduleTask" => return self.schedule_task(input),
            "Bash" => {
                return self.run_bash(input).await;
            }
            "TaskOutput" => return self.run_bg_control(input).await,
            "TaskStop" => return self.stop_task(input),
            "Terminal" => return self.run_terminal(input).await,
            "EnterPlanMode" => return self.enter_plan_mode(),
            "ExitPlanMode" => return self.exit_plan_mode(input).await,
            "AskUserQuestion" => {
                return match self.ask_question(&input["questions"]).await {
                    Ok(answer) => ToolOutput::text(true, answer),
                    Err(e) => ToolOutput::text(false, tool_use_error(e)),
                };
            }
            _ => {}
        }
        // The v2 task list: the same single-writer rule as the todo list.
        if matches!(name, "TaskCreate" | "TaskUpdate" | "TaskList" | "TaskGet") {
            let mut list = self
                .tasks
                .lock()
                .map(|mut g| std::mem::take(&mut *g))
                .unwrap_or_default();
            let outcome = match name {
                "TaskCreate" => list.create(input),
                "TaskUpdate" => list.update(input),
                "TaskGet" => input["id"]
                    .as_str()
                    .map(|id| list.get(id))
                    .unwrap_or_else(|| Err("id 不能为空".to_string())),
                _ => Ok(list.list()),
            };
            *self.tasks.lock().unwrap_or_else(|e| e.into_inner()) = list.clone();
            let tasks = list.render();
            self.emit(AgentEvent::Tasks { tasks });
            return match outcome {
                Ok(text) => ToolOutput::text(true, text),
                Err(e) => ToolOutput::text(false, tool_use_error(e)),
            };
        }
        // The live inventory, so a skill added after the session started is
        // loadable on the very next call.
        let (_, skills) = self.skills.snapshot();
        crate::agent::tools::execute(&self.ctx, &skills, name, input, self.permission_mode()).await
    }

    async fn run_mcp(&self, server: &str, tool: &str, input: &Value) -> ToolOutput {
        match self.mcp.call(server, tool, input).await {
            Ok((text, is_error)) => {
                if is_error {
                    ToolOutput::text(false, tool_use_error(text))
                } else {
                    ToolOutput::text(true, text)
                }
            }
            Err(e) => ToolOutput::text(false, tool_use_error(e)),
        }
    }

    /// The bash tool: every command is a job. A foreground call waits for it
    /// with its timeout; a timeout detaches the job instead of killing it, and
    /// a completion wakes the session through the registered callback.
    async fn run_bash(&self, input: &Value) -> ToolOutput {
        let command = input["command"].as_str().unwrap_or_default().to_string();
        if command.trim().is_empty() {
            return ToolOutput::text(false, tool_use_error("command must not be empty"));
        }
        // The model's one-line description labels the job row and the card.
        let description = input["description"]
            .as_str()
            .map(str::trim)
            .filter(|text| !text.is_empty());
        let on_done = self.job_wake_callback();
        if input["run_in_background"].as_bool().unwrap_or(false) {
            // A background command starts where the shell already is: `cd` in an
            // earlier call must carry over, exactly as it does in the foreground.
            // The remembered directory can be deleted between calls; a failed
            // spawn has no sentinel to reset it, so the anchor is checked here
            // and reset rather than wedging every later background call.
            let default_dir = self.default_dir();
            if !self.ctx.shell.current(&default_dir).is_dir() {
                self.ctx.shell.reset();
            }
            let cwd = self.ctx.shell.current(&default_dir);
            return match shell::spawn_background(
                command,
                description,
                cwd,
                &self.ctx.jobs,
                &self.id,
                on_done,
            ) {
                Ok(job) => {
                    let file = job
                        .output_file
                        .as_ref()
                        .map(|p| format!("\noutput file: {}", p.display()))
                        .unwrap_or_default();
                    ToolOutput::text(
                        true,
                        format!(
                            "background task {} started{file}\nRead it with TaskOutput(task_id: \"{}\", block: true) to wait; this session is woken automatically when it finishes.",
                            job.id, job.id
                        ),
                    )
                }
                Err(e) => ToolOutput::text(false, tool_use_error(e)),
            };
        }
        let timeout = input["timeout"]
            .as_u64()
            .or_else(|| input["timeout_secs"].as_u64())
            .unwrap_or(DEFAULT_TIMEOUT_SECS);
        let out = shell::run_command(
            &command,
            description,
            timeout,
            &self.ctx.shell,
            &self.default_dir(),
            &self.ctx.abort,
            &self.ctx.jobs,
            &self.id,
            on_done,
        )
        .await;
        match out.background {
            // The tool call succeeded in starting the work; it did not finish.
            Some(id) => ToolOutput::text(
                true,
                format!(
                    "{}\nThe job keeps running with its output on disk; wait with TaskOutput(task_id: \"{}\", block: true).",
                    out.text, id
                ),
            ),
            None => ToolOutput::text(out.ok, out.text),
        }
    }
}

/// The ask_user_question card's shape: 1-4 questions, each with a non-empty
/// question, a <=12-char header when present, and 2-4 labelled options.
fn validate_questions(questions: &Value) -> Result<(), String> {
    let list = questions
        .as_array()
        .ok_or("questions must be an array of 1-4 questions")?;
    if list.is_empty() || list.len() > 4 {
        return Err(format!("ask 1-4 questions at a time (got {})", list.len()));
    }
    for (qi, question) in list.iter().enumerate() {
        let question = question
            .as_object()
            .ok_or_else(|| format!("questions[{qi}] must be an object"))?;
        let text = question
            .get("question")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        if text.is_empty() {
            return Err(format!("questions[{qi}].question must not be empty"));
        }
        if let Some(header) = question.get("header").and_then(Value::as_str) {
            if header.chars().count() > 12 {
                return Err(format!(
                    "questions[{qi}].header is longer than 12 characters"
                ));
            }
        }
        let options = question
            .get("options")
            .and_then(Value::as_array)
            .ok_or_else(|| format!("questions[{qi}].options must be an array"))?;
        if !(2..=4).contains(&options.len()) {
            return Err(format!(
                "questions[{qi}] needs 2-4 options (got {})",
                options.len()
            ));
        }
        for (oi, option) in options.iter().enumerate() {
            let label = option
                .get("label")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim();
            if label.is_empty() {
                return Err(format!(
                    "questions[{qi}].options[{oi}].label must not be empty"
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn question_bounds_are_enforced() {
        assert!(
            validate_questions(&json!([{ "question": "Q?", "options": [{ "label": "a" }] }]))
                .is_err(),
            "one option is not a choice"
        );
        assert!(validate_questions(&json!([{
            "question": "Q?",
            "options": [{ "label": "a" }, { "label": "b" }]
        }]))
        .is_ok());
        assert!(
            validate_questions(&json!([{
                "question": "Q?",
                "header": "1234567890123",
                "options": [{ "label": "a" }, { "label": "b" }]
            }]))
            .is_err(),
            "the header chip is capped at 12 characters"
        );
    }
}
