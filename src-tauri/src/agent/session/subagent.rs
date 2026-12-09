//! Subagent dispatch and resumption.

use super::text::{
    count_tool_uses, drop_incomplete_tail, last_assistant_text, subagent_session_id,
};
use super::*;

impl Session {
    /// Spawns a subagent and returns its report as the tool result.
    ///
    /// CC's Agent tool shape: `subagent_type` optional (default
    /// general-purpose), `run_in_background` optional, `model` optional, and a
    /// report trailer carrying the agent id and usage. `fork: true` runs the
    /// fork child: it inherits the parent transcript and reports once.
    pub(super) async fn run_subagent(&self, tool_use_id: &str, input: &Value) -> ToolOutput {
        let prompt = input["prompt"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_string();
        if prompt.is_empty() {
            return ToolOutput::text(false, tool_use_error("prompt 不能为空"));
        }
        let description = input["description"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        let fork = input["fork"].as_bool().unwrap_or(false);
        let background = input["run_in_background"].as_bool().unwrap_or(false);
        let def_id = input["subagent_type"]
            .as_str()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                if fork {
                    "fork".to_string()
                } else {
                    "general-purpose".to_string()
                }
            });
        if fork && def_id != "fork" {
            return ToolOutput::text(
                false,
                tool_use_error("fork: true 与 subagent_type 不能同时给出"),
            );
        }
        // Whitelist: empty = every definition is allowed; otherwise the id must
        // be listed. A deny in the child's own permissions always wins.
        if !self.def.subagents.is_empty() && !self.def.subagents.iter().any(|s| *s == def_id) {
            return ToolOutput::text(
                false,
                tool_use_error(format!(
                    "子代理 {} 不在允许列表 [{}] 内",
                    def_id,
                    self.def.subagents.join(", ")
                )),
            );
        }
        let mut child_def = if fork {
            // The fork child is not a registry definition: it inherits the
            // parent's surface (CC's FALLBACK descriptor).
            AgentDefinition {
                id: "fork".into(),
                name: "Fork".into(),
                description: "Forked worker that inherits the parent conversation".into(),
                tools: Some(self.def.effective_tools()),
                ..Default::default()
            }
        } else {
            match crate::agent::defs::definition(&def_id) {
                Some(d) => d,
                None => {
                    return ToolOutput::text(
                        false,
                        tool_use_error(format!("unknown subagent: {def_id}")),
                    )
                }
            }
        };
        // A subagent explores and reports: no nested subagents, ever. `None`
        // (default set) becomes an explicit list without task.
        child_def.tools = Some(match child_def.tools {
            Some(list) => list
                .into_iter()
                .map(|t| crate::agent::tools::canonical(&t).to_string())
                .filter(|t| t != "Agent")
                .collect(),
            None => DEFAULT_TOOLS_ITER
                .into_iter()
                .filter(|t| **t != "Agent")
                .map(|s| s.to_string())
                .collect(),
        });
        // Which model the child runs on. Claude Code's precedence, plus this
        // app's subagent settings (read from disk on every spawn so an edit
        // applies without a new session):
        //
        //   Agent tool `model` → the definition's `model` → the definition's
        //   entry in `subagentModels` → the global subagent choice → inherit
        //   the parent session.
        let catalog = crate::agent::AgentConfig::load();
        let parent = self.provider();
        let parent_selection = self.selection.lock().map(|g| g.clone()).unwrap_or_default();
        let explicit_model: Option<String> = if fork {
            // CC's fork rule: a fork always inherits the parent model and
            // effort, so `model` is ignored on this path.
            None
        } else {
            input["model"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| Some(child_def.model.trim().to_string()).filter(|m| !m.is_empty()))
        };
        let mut child_selection: Option<crate::agent::models::ModelSelection> = None;
        let mut child_resolved: Option<crate::agent::models::ResolvedModel> = None;
        if fork {
            // No per-definition or global subagent model applies either.
        } else if let Some(model_id) = &explicit_model {
            if let Some(selection) = crate::agent::models::selection_for_model(
                &catalog.providers,
                &parent_selection.provider_id,
                model_id,
                &parent_selection.thinking,
            ) {
                if let Ok(resolved) = catalog.resolve(Some(&selection)) {
                    child_selection = Some(selection);
                    child_resolved = Some(resolved);
                }
            }
        } else {
            let configured = catalog
                .subagent_models
                .by_definition
                .get(&child_def.id)
                .or(catalog.subagent_models.default.as_ref())
                .cloned();
            if let Some(mut selection) = configured {
                // A definition may pin its own thinking level.
                if let Some(level) = child_def
                    .thinking
                    .as_deref()
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                {
                    selection.thinking = level.to_string();
                }
                if let Ok(resolved) = catalog.resolve(Some(&selection)) {
                    child_selection = Some(selection);
                    child_resolved = Some(resolved);
                }
            }
        }
        // A fork runs the parent model with the parent's configuration; a
        // definition's own token cap would clip a different model's reply.
        if fork {
            child_def.max_tokens = parent.max_tokens;
        } else if child_def.max_tokens == 0 {
            child_def.max_tokens = child_resolved
                .as_ref()
                .map(|r| r.max_tokens)
                .unwrap_or(parent.max_tokens);
        }
        child_def.max_turns = child_turn_budget(child_def.max_turns, fork);
        // Subagents that cannot write do not need the vault's user instructions
        // (CC's omitClaudeMd for read-only agents).
        let read_only = !child_def
            .effective_tools()
            .iter()
            .any(|t| t == "Write" || t == "Edit" || t == "Bash");
        let child_def = Arc::new(child_def);
        let child_provider = match (&child_resolved, &explicit_model) {
            (Some(resolved), _) => Arc::new(Provider::from_resolved(resolved)),
            // A raw id the catalog does not know (a hand-written Agent call):
            // keep the parent's endpoint and swap only the wire model id.
            (None, Some(model_id)) => Arc::new(parent.with_model(model_id, child_def.max_tokens)),
            (None, None) => parent.clone(),
        };
        let child_selection = child_selection.unwrap_or_else(|| parent_selection.clone());
        let child_window = child_resolved
            .as_ref()
            .map(|r| r.context_window)
            .unwrap_or_else(|| self.context_window());

        let child_ctx = Arc::new(ToolContext {
            vault: self.ctx.vault.clone(),
            data_dir: self.ctx.data_dir.clone(),
            study_content: self.ctx.study_content.clone(),
            // The child observes the parent's stop but never clears it.
            abort: self.ctx.abort.child(),
            app: None,
            preview_seq: std::sync::atomic::AtomicU64::new(0),
            workdir: self.ctx.workdir.clone(),
            shell: Arc::new(ShellCwd::new()),
            // A child shares the parent's registry: ids stay unique across a
            // conversation, and the parent can list (and stop) the child's
            // work. The child's own jobs are killed when its run ends.
            jobs: self.ctx.jobs.clone(),
            // A subagent has no window to show a terminal in.
            terminals: None,
            read_paths: Mutex::new(Vec::new()),
            // A subagent starts with an empty read state on purpose: it does
            // not inherit the parent transcript, so it has not seen the files
            // the parent read and must Read them itself before writing.
            files: Arc::new(crate::agent::file_state::FileStateCache::new()),
            // The child may run on a different model than the parent.
            vision: std::sync::atomic::AtomicBool::new(child_provider.vision),
            extra_roots: Vec::new(),
            invest_scope: self.ctx.invest_scope.clone(),
        });
        let workdir_s = self
            .ctx
            .workdir
            .as_ref()
            .map(|p| p.to_string_lossy().to_string());
        let study = self.ctx.study_content.read().ok().and_then(|g| g.clone());
        // A subagent inherits the parent's output style (the user picked how
        // answers should read; the subagent's report follows the same shape).
        let style = self
            .output_style
            .lock()
            .map(|s| s.clone())
            .unwrap_or_else(|_| crate::agent::output_style::builtin_default());
        let assemble_input = AssembleInput {
            def: &child_def,
            vault_name: &self.vault_name,
            current_note: self.current_note.as_deref(),
            workdir: workdir_s.as_deref(),
            study: study.as_ref(),
            mcp_names: &self.mcp_names,
            output_style: Some(&style),
        };
        // The initial history: the fork inherits the parent transcript (minus
        // incomplete tool calls); a normal subagent starts from one user turn.
        let items = if fork {
            let mut inherited: Vec<ChatItem> = self.history();
            drop_incomplete_tail(&mut inherited);
            inherited.push(ChatItem::user_text(&format!(
                "STOP. You are a forked worker process, not the main agent. \
                 You cannot ask the user anything, cannot spawn sub-agents, and must not \
                 narrate. Do the task below and finish with a report of at most 500 words \
                 in this shape:\n\nScope: …\nResult: …\nKey files: …\nFiles changed: …\nIssues: …\n\nTask:\n{}",
                prompt
            )));
            inherited
        } else {
            vec![ChatItem::user_text(&prompt)]
        };
        let label = child_def.display_name().to_string();
        let child_id_for_dir = format!(
            "agent-{}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0),
            self.seq.fetch_add(1, Ordering::Relaxed)
        );
        // A child id has to be unique per spawn: two agents of the same
        // definition are two different conversations (the children map, the
        // request log and the panel's routing all key on it), and the old
        // `{parent}-sub-{def}` shape made the second one overwrite the first.
        let child_session_id = subagent_session_id(&self.id, &child_id_for_dir);
        let project_root = self.ctx.workdir.clone().or_else(|| self.ctx.vault.clone());
        // A subagent records into its parent's file: one conversation is one
        // record, and the shared recorder serializes the concurrent lines.
        let log = self.request_log();
        let child = Arc::new(Session {
            id: child_session_id.clone(),
            mode: self.mode,
            mode_root: self.mode_root.clone(),
            def: child_def.clone(),
            items: Mutex::new(items),
            history_version: AtomicU64::new(0),
            history_rewrite: AtomicU64::new(0),
            evict_before: AtomicUsize::new(0),
            lossy_drops: AtomicUsize::new(0),
            compaction_warned: AtomicBool::new(false),
            compaction_lock: tokio::sync::Mutex::new(()),
            speculative: Mutex::new(None),
            spec_pending: AtomicBool::new(false),
            spec_preparing: AtomicBool::new(false),
            spec_failures: AtomicU32::new(0),
            compacted_this_turn: AtomicBool::new(false),
            // The plan the parent approved is the parent's to implement.
            approved_plan: Mutex::new(None),
            // A subagent's transcript is read-only in the panel: no prompt of
            // it is ever edited and resent.
            last_prompt: Mutex::new(None),
            system_prompt: RwLock::new(assemble(&assemble_input)),
            context_message: Mutex::new(None),
            vault_name: self.vault_name.clone(),
            current_note: self.current_note.clone(),
            mcp_names: self.mcp_names.clone(),
            ctx: child_ctx,
            skills: self.skills.clone(),
            // The child shares the parent's live inventory; its context
            // carries no listing, so it never announces a delta.
            skills_seen: Mutex::new(Default::default()),
            output_style: Mutex::new(style.clone()),
            mcp: self.mcp.clone(),
            provider: RwLock::new(child_provider),
            selection: Mutex::new(child_selection),
            run: RunState::new(),
            seq: self.seq.clone(),
            events: self.events.clone(),
            origin: Mutex::new(self.origin()),
            app: self.app.clone(),
            context_window: AtomicU64::new(child_window),
            last_usage: Mutex::new(None),
            usage_totals: Mutex::new(UsageTotals::default()),
            todos: Mutex::new(todo::load(&crate::agent::home::todo_file(
                &child_session_id,
            ))),
            todos_path: crate::agent::home::todo_file(&child_session_id),
            // A child never owns a goal: the parent's objective is not a
            // child's to complete or block.
            goal: Mutex::new(None),
            goal_path: None,
            tasks: Mutex::new(TaskList::load(crate::agent::home::tasks_dir(
                &self.task_list_id,
            ))),
            task_list_id: self.task_list_id.clone(),
            pending_permissions: Mutex::new(HashMap::new()),
            pending_questions: Mutex::new(HashMap::new()),
            results: ResultStore::new(match &project_root {
                Some(root) => crate::agent::home::tool_results_dir(root, &child_session_id),
                None => self.ctx.data_dir.join("tool-results"),
            }),
            compact_failures: AtomicU32::new(0),
            force_evict: AtomicBool::new(false),
            attachments: Mutex::new(AttachmentState::default()),
            log_requests: AtomicBool::new(self.log_requests.load(Ordering::SeqCst)),
            log_key: self.log_key.clone(),
            request_log: Mutex::new(log),
            omit_user_instructions: read_only,
            settings: Mutex::new(self.current_settings()),
            loaded_instructions: Mutex::new(std::collections::HashSet::new()),
            hook_context: Mutex::new(Vec::new()),
            permission_mode: Mutex::new(self.permission_mode()),
            plan_previous: Mutex::new(self.plan_previous.lock().ok().and_then(|g| *g)),
            children: Mutex::new(HashMap::new()),
            // A child never spawns children (the dispatch refuses), so its own
            // gate is never acquired; the parent's is the one that limits.
            agent_gate: crate::agent::concurrency::AgentGate::new(1),
            parent_id: Some(self.id.clone()),
            parent_ref: Mutex::new(self.self_ref.lock().ok().and_then(|g| g.clone())),
            agent_dir: Some(match &project_root {
                Some(root) => {
                    crate::agent::home::subagents_dir(root, &self.id).join(&child_id_for_dir)
                }
                None => self
                    .ctx
                    .data_dir
                    .join("agents")
                    .join(&self.id)
                    .join(&child_id_for_dir),
            }),
            self_ref: Mutex::new(None),
        });
        if let Ok(mut slot) = child.self_ref.lock() {
            *slot = Some(Arc::downgrade(&child));
        }
        // SubagentStart hooks may reject the launch or add context.
        let sub_start = self
            .run_hook(
                "SubagentStart",
                None,
                serde_json::json!({
                    "agent_id": child.id,
                    "agent_type": child.def.id,
                    "label": label,
                }),
            )
            .await;
        if sub_start.decision == Some(Decision::Deny) {
            return ToolOutput::text(
                false,
                tool_use_error(
                    sub_start
                        .reason
                        .unwrap_or_else(|| "SubagentStart hook rejected the launch".into()),
                ),
            );
        }
        child.push_reminder(&sub_start.context.join("\n\n"));
        // Register the child before it runs: once it is in the map, and its
        // transcript is on disk, `send_message` can continue it even after a
        // crash, a rate limit or a stop.
        if let Ok(mut map) = self.children.lock() {
            map.insert(child.id.clone(), child.clone());
        }
        child.persist_agent("running");
        let started = std::time::Instant::now();
        // What the panel shows for this run: the call's description is the
        // user-visible name (CC/Zed/ZCode all label an agent by its task), the
        // definition only names the kind. The session id stays internal.
        let ui_label = if description.trim().is_empty() {
            label.clone()
        } else {
            description.trim().to_string()
        };
        // The loop runs in its own task with the subagent dispatcher: that is
        // the type-level break the Send proof needs (see ToolDispatch) and the
        // no-nested-subagents policy.
        let runner_child = child.clone();
        let gate = self.agent_gate.clone();
        let runner_label = ui_label.clone();
        // Announcements go over the *parent's* channel: the panel routes events
        // by the payload's session id and only the parent's conversation is on
        // screen. Emitting on the child put the child id in that field, so the
        // panel dropped every start/end as an unknown session (which is exactly
        // why the agent rows never appeared while the child streamed into
        // nothing).
        let parent_handle = self.self_ref.lock().ok().and_then(|g| g.clone());
        let call_id = tool_use_id.to_string();
        // Claim the child's turn exactly as a resumed turn does. It is what
        // makes SendMessage queue during the first run instead of starting a
        // second loop, and what lets TaskStop say "running" honestly; the
        // guard inside the task hands off to queued messages when it ends.
        let Some(child_guard) = child.claim_turn() else {
            return ToolOutput::text(false, tool_use_error("subagent already running"));
        };
        let child_job = self.ctx.jobs.new_job(
            JobKind::Agent,
            ui_label.clone(),
            Some(prompt.clone()),
            None,
            &self.id,
            background,
        );
        {
            let weak = self
                .self_ref
                .lock()
                .ok()
                .and_then(|g| g.clone())
                .unwrap_or_default();
            let child_id = child.id.clone();
            child_job.set_cancel(Box::new(move || {
                if let Some(session) = weak.upgrade() {
                    session.stop_child(&child_id);
                }
            }));
        }
        child_job.set_on_done(self.job_wake_callback());
        let job_for_run = child_job.clone();
        let jobs_for_run = self.ctx.jobs.clone();
        let runner = tauri::async_runtime::spawn(async move {
            let _running = child_guard;
            // Queue here, not in the caller: a foreground call waiting for a
            // slot must not block the sibling calls of the same batch (they
            // run in parallel), and a background agent holds its own slot.
            let _slot = gate.acquire().await;
            let announce = |event: AgentEvent| {
                if let Some(parent) = parent_handle.as_ref().and_then(|w| w.upgrade()) {
                    parent.emit(event);
                }
            };
            announce(AgentEvent::SubagentStart {
                agent_id: runner_child.id.clone(),
                tool_use_id: call_id,
                label: runner_label,
                kind: runner_child.def.id.clone(),
                model: runner_child.provider().model.clone(),
                background,
            });
            runner_child.refresh_dynamic_prompt();
            let loop_result = runner_child.run_loop(&SubDispatch(&runner_child)).await;
            // `run_loop` reports a user stop as Ok("aborted"): the row must say
            // "已停止", not "完成" (the parent turn keeps running either way).
            let stopped = matches!(&loop_result, Ok(outcome) if outcome.reason == "aborted");
            let ok = loop_result.is_ok() && !stopped;
            runner_child.persist_agent(if stopped {
                "stopped"
            } else if ok {
                "completed"
            } else {
                "failed"
            });
            let _ = runner_child
                .run_hook(
                    "SubagentStop",
                    None,
                    serde_json::json!({
                        "agent_id": runner_child.id,
                        "agent_type": runner_child.def.id,
                        "ok": ok,
                    }),
                )
                .await;
            let mut report = last_assistant_text(&runner_child.history());
            if report.trim().is_empty() {
                // No closing text: say what actually happened instead of
                // handing back the opening line (the old behaviour, and the
                // reason a 20-round exploration answered with one sentence).
                let work = count_tool_uses(&runner_child.history());
                report = match &loop_result {
                    Err(e) => format!("(子代理在产出报告前中止: {e})"),
                    _ => format!("(子代理没有产出报告;执行了 {work} 次工具调用)"),
                };
            }
            let usage = runner_child.last_usage.lock().map(|g| *g).unwrap_or(None);
            // The end of the run: the panel closes the row here (the child's
            // transcript stays readable), and the report it already streamed
            // is the same text the tool result carries.
            announce(AgentEvent::SubagentEnd {
                agent_id: runner_child.id.clone(),
                ok,
                stopped,
                report: report.clone(),
                duration_ms: started.elapsed().as_millis() as u64,
                tokens: usage.map(|u| u.input + u.output).unwrap_or(0),
            });
            // The run is over: its shell jobs go with it, and the settled job
            // carries the report so TaskOutput (or the wake notice) reads it.
            job_for_run.push_text(&report);
            runner_child.run.mute();
            jobs_for_run.kill_owner(&runner_child.id);
            let status = if stopped {
                JobStatus::Stopped
            } else if ok {
                JobStatus::Done { ok: true, code: 0 }
            } else {
                JobStatus::Done { ok: false, code: 1 }
            };
            jobs_for_run.finish(&job_for_run, status);
            (report, usage, ok, stopped)
        });
        if background {
            // Background subagent: answer immediately; the job's completion
            // wakes the parent through the same notice path as a shell task.
            return ToolOutput::text(
                true,
                format!(
                    "Async agent launched successfully.\nagentId: {}\ntask_id: {}\nThe agent is working in the background. You will be notified automatically when it completes; read its report with TaskOutput(task_id: \"{}\", block: true) or stop it with TaskStop(task_id: \"{}\").\nDo not duplicate this agent's work. Briefly tell the user what you launched and why.",
                    child.id, child_job.id, child_job.id, child_job.id
                ),
            );
        }
        let (report, usage, _ok, _stopped) = match runner.await {
            Ok(v) => v,
            Err(e) => {
                return ToolOutput::text(false, tool_use_error(format!("join failed: {}", e)))
            }
        };
        let duration = started.elapsed().as_millis();
        let body = if report.trim().is_empty() {
            "(Subagent completed but returned no output.)".to_string()
        } else {
            report
        };
        // CC's trailer: the id (for a follow-up), tokens, duration.
        let trailer = format!(
            "\n\nagentId: {}\n<usage>total_tokens: {}\nduration_ms: {}</usage>",
            child.id,
            usage.map(|u| u.input + u.output).unwrap_or(0),
            duration
        );
        // "One-shot" read-only agents omit the trailer: there is nothing to
        // continue, and the ids only add noise.
        if read_only && !fork {
            ToolOutput::text(true, body)
        } else {
            ToolOutput::text(true, format!("{}{}", body, trailer))
        }
    }

    /// Writes a subagent's transcript and metadata under
    /// `<agent home>/projects/<project>/<parentId>/subagents/<agent>/`. The main
    /// session has no `agent_dir`: its record belongs to the panel's transcript.
    pub(super) fn persist_agent(&self, status: &str) {
        let Some(dir) = &self.agent_dir else { return };
        if let Err(e) = std::fs::create_dir_all(dir) {
            eprintln!("[bnote] subagent dir {}: {e}", dir.display());
            return;
        }
        if let Ok(json) = serde_json::to_string(&self.history()) {
            if let Err(e) = std::fs::write(dir.join("transcript.json"), json) {
                eprintln!("[bnote] subagent transcript: {e}");
            }
        }
        let meta = json!({
            "agentId": self.id,
            "parentId": self.parent_id,
            "defId": self.def.id,
            "label": self.def.display_name(),
            "status": status,
            "model": self.provider().model,
            "updatedAt": std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0),
        });
        if let Err(e) = std::fs::write(dir.join("metadata.json"), meta.to_string()) {
            eprintln!("[bnote] subagent metadata: {e}");
        }
    }

    /// `send_message`: deliver a message to a subagent this session spawned.
    ///
    /// Same three outcomes ZCode's SendMessage has: a running agent gets the
    /// message queued for its next turn, an agent that already finished (or
    /// died on a rate limit) is resumed in the background with its history
    /// intact, and an unknown id is refused. The resumed turn reports back
    /// through the same wakeup channel a background task uses.
    pub(super) async fn run_send_message(&self, tool_use_id: &str, input: &Value) -> ToolOutput {
        let to = input["to"].as_str().unwrap_or_default().trim().to_string();
        let message = input["message"].as_str().unwrap_or_default().to_string();
        // The summary is the row the user reads while the resumed agent runs:
        // one line, capped like a shell job's label.
        let summary = input["summary"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| {
                let line = s.lines().find(|l| !l.trim().is_empty()).unwrap_or(s).trim();
                let mut out: String = line.chars().take(120).collect();
                if line.chars().count() > 120 {
                    out.push('…');
                }
                out
            });
        if to.is_empty() || message.trim().is_empty() {
            return ToolOutput::text(false, tool_use_error("to 和 message 都不能为空"));
        }
        let child = self
            .children
            .lock()
            .ok()
            .and_then(|map| map.get(&to).cloned());
        let Some(child) = child else {
            return ToolOutput::text(
                false,
                tool_use_error(format!(
                    "No active local agent found for target {to}. Spawn a new task or fork instead."
                )),
            );
        };
        let queued = format!(
            "Message queued for running agent {to}; it will be delivered at its next turn."
        );
        // Running: queue it; the child drains the queue at its next turn
        // boundary (the same channel a background bash completion uses).
        if child.run.is_running() {
            child.run.push(format!(
                "<system-reminder>Message from the parent session:\n{}</system-reminder>",
                message
            ));
            return ToolOutput::text(true, queued);
        }
        let Some(guard) = child.claim_turn() else {
            child.run.push(format!(
                "<system-reminder>Message from the parent session:\n{}</system-reminder>",
                message
            ));
            return ToolOutput::text(true, queued);
        };
        child.push_history(ChatItem::user_text(&message));
        child.ctx.abort.reset();
        let parent = self
            .self_ref
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .unwrap_or_default();
        let child_for_task = child.clone();
        let gate = self.agent_gate.clone();
        let call_id = tool_use_id.to_string();
        // A resumed agent gets a fresh job: it keeps the panel row and the
        // TaskOutput id honest across runs.
        let resume_job = self.ctx.jobs.new_job(
            JobKind::Agent,
            summary.unwrap_or_else(|| child.def.display_name().to_string()),
            Some(message.clone()),
            None,
            &self.id,
            true,
        );
        {
            let weak = parent.clone();
            let child_id = child.id.clone();
            resume_job.set_cancel(Box::new(move || {
                if let Some(session) = weak.upgrade() {
                    session.stop_child(&child_id);
                }
            }));
        }
        resume_job.set_on_done(self.job_wake_callback());
        let job_for_run = resume_job.clone();
        let jobs_for_run = self.ctx.jobs.clone();
        tauri::async_runtime::spawn(async move {
            let _guard = guard;
            let _slot = gate.acquire().await;
            child_for_task.persist_agent("running");
            // Same channel rule as a fresh spawn: the lifecycle events go to
            // the parent's conversation (the child id rides in the payload as
            // `agentId`, never as the session id). The panel already owns a row
            // for this agent, so the start only flips it back to running.
            let parent_session = parent.upgrade();
            if let Some(parent) = &parent_session {
                parent.emit(AgentEvent::SubagentStart {
                    agent_id: child_for_task.id.clone(),
                    tool_use_id: call_id,
                    label: child_for_task.def.display_name().to_string(),
                    kind: child_for_task.def.id.clone(),
                    model: child_for_task.provider().model.clone(),
                    background: true,
                });
            }
            let started = std::time::Instant::now();
            let result = child_for_task.run_loop(&SubDispatch(&child_for_task)).await;
            let report = last_assistant_text(&child_for_task.history());
            let status = if result.is_ok() {
                "completed"
            } else {
                "failed"
            };
            child_for_task.persist_agent(status);
            let usage = child_for_task.last_usage.lock().map(|g| *g).unwrap_or(None);
            if let Some(parent) = &parent_session {
                parent.emit(AgentEvent::SubagentEnd {
                    agent_id: child_for_task.id.clone(),
                    ok: result.is_ok(),
                    stopped: matches!(&result, Ok(outcome) if outcome.reason == "aborted"),
                    report: report.clone(),
                    duration_ms: started.elapsed().as_millis() as u64,
                    tokens: usage.map(|u| u.input + u.output).unwrap_or(0),
                });
            }
            let body = if report.trim().is_empty() {
                "(agent produced no new report)".to_string()
            } else {
                report
            };
            job_for_run.push_text(&body);
            child_for_task.run.mute();
            jobs_for_run.kill_owner(&child_for_task.id);
            let status = if matches!(&result, Ok(outcome) if outcome.reason == "aborted") {
                JobStatus::Stopped
            } else if result.is_ok() {
                JobStatus::Done { ok: true, code: 0 }
            } else {
                JobStatus::Done { ok: false, code: 1 }
            };
            jobs_for_run.finish(&job_for_run, status);
        });
        ToolOutput::text(
            true,
            format!(
                "Agent {to} was resumed in the background with your message as task {}. You will be notified when it completes.",
                resume_job.id
            ),
        )
    }
}
