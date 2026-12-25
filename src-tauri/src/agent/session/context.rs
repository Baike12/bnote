//! Context assembly: prompts, hooks and the session's accessors.

use super::text::plan_slug;
use super::*;

impl Session {
    pub fn origin(&self) -> Origin {
        self.origin.lock().map(|g| *g).unwrap_or(Origin::Local)
    }

    /// Marks the session as remotely driven and tells the desktop to stop
    /// writing the transcript. Returns false when it was already remote.
    pub fn take_remote_origin(&self) -> bool {
        {
            let mut guard = self.origin.lock().unwrap_or_else(|e| e.into_inner());
            if *guard == Origin::Remote {
                return false;
            }
            *guard = Origin::Remote;
        }
        self.emit(AgentEvent::OriginChanged {
            origin: "remote".into(),
        });
        true
    }

    pub fn is_subagent(&self) -> bool {
        self.parent_id.is_some()
    }

    /// The stable record id (the transcript file name); not the live id.
    pub fn transcript_id(&self) -> &str {
        &self.log_key
    }

    /// `<agent home>/projects/<project>/<transcript id>.jsonl` for coding and
    /// study-shaped sessions; an invest session records next to its scope's
    /// documents (`<invest root>/<stocks|sectors>/<code>/sessions/<id>.jsonl`)
    /// so the desktop and the phone share one record per scope.
    pub fn transcript_path(&self) -> Option<std::path::PathBuf> {
        if self.mode == SessionMode::Invest {
            if let Some(scope) = self.ctx.invest_scope.as_deref() {
                return crate::invest::scope_session_path(scope, &self.log_key).ok();
            }
        }
        let project = self
            .ctx
            .workdir
            .clone()
            .or_else(|| self.ctx.vault.clone())?;
        Some(crate::agent::home::session_transcript(
            &project,
            &self.log_key,
        ))
    }

    /// The model snapshot written into a transcript's metadata line. Carries no
    /// credential (the provider's API key stays out by construction).
    pub fn model_snapshot(&self) -> crate::agent::models::SessionModelConfig {
        let provider = self.provider();
        crate::agent::models::SessionModelConfig {
            provider: provider.kind.clone(),
            model: provider.model.clone(),
            base_url: provider.base_url.clone(),
            max_tokens: provider.max_tokens,
            context_window: self.context_window.load(Ordering::SeqCst),
            thinking: provider.thinking_level.clone(),
            provider_id: provider.provider_id.clone(),
            model_id: provider.model_id.clone(),
        }
    }

    /// The parts of a request that compaction does not shrink: the system
    /// prompt, the tool catalog and the frozen context message (instructions,
    /// memory index, skills). Estimated, like every budget decision here.
    pub(super) fn fixed_context_tokens(&self) -> u64 {
        let (system, tools, mcp_tools, _) = self.fixed_context_parts();
        let context = self
            .user_context()
            .map(|text| estimate_tokens(&text))
            .unwrap_or(0);
        system + tools + mcp_tools + context
    }

    /// The auto-compact threshold ratio: settings `compactionThreshold`
    /// overrides, then the definition, 0 = the arithmetic formula.
    pub(super) fn compaction_ratio(&self) -> f64 {
        self.current_settings()
            .compaction_threshold
            .unwrap_or(self.def.compaction.threshold)
    }

    /// The composer's permission mode.
    pub fn permission_mode(&self) -> permissions::Mode {
        self.permission_mode
            .lock()
            .map(|g| *g)
            .unwrap_or(permissions::Mode::Auto)
    }

    /// The mode the session's settings ask for; the fallback when a session
    /// that began in plan mode has no mode to return to.
    /// The mode the session's settings ask for; the fallback when a session
    /// that began in plan mode has no mode to return to. A settings default of
    /// `plan` must not be returned here: it would keep plan mode on while the
    /// tool reports leaving it, and every implement step would be denied.
    fn default_permission_mode(&self) -> permissions::Mode {
        match self
            .settings
            .lock()
            .ok()
            .map(|settings| {
                permissions::Mode::from_settings(settings.permissions.default_mode.as_deref())
            })
            .unwrap_or(permissions::Mode::Auto)
        {
            permissions::Mode::Plan => permissions::Mode::Auto,
            mode => mode,
        }
    }

    pub fn set_permission_mode(&self, mode: permissions::Mode) {
        let current = self.permission_mode();
        if let Ok(mut previous) = self.plan_previous.lock() {
            if mode == permissions::Mode::Plan {
                if current != permissions::Mode::Plan {
                    *previous = Some(current);
                }
            } else {
                *previous = None;
            }
        }
        if let Ok(mut slot) = self.permission_mode.lock() {
            *slot = mode;
        }
    }

    /// EnterPlanMode: read-only exploration, then ExitPlanMode presents the plan.
    pub(super) fn enter_plan_mode(&self) -> ToolOutput {
        if self.permission_mode() == permissions::Mode::Plan {
            return ToolOutput::text(
                true,
                "Already in plan mode. Explore, then call ExitPlanMode with the plan.",
            );
        }
        self.set_permission_mode(permissions::Mode::Plan);
        self.emit(AgentEvent::PlanMode { enabled: true });
        ToolOutput::text(
            true,
            "Plan mode is on: read, search and inspect freely (Read / Glob / Grep / LS / WebFetch, and \
             read-only shell commands). Write, Edit and mutating shell commands are denied. Do not \
             implement anything yet. When the plan is complete, call ExitPlanMode with the full plan in \
             markdown (goal, files to touch, ordered steps, how it will be verified). The user approves \
             it in the panel; only then do you leave plan mode and start editing.",
        )
    }

    /// ExitPlanMode: writes the plan into the agent home, then parks the turn
    /// on the panel's approval card.
    pub(super) async fn exit_plan_mode(&self, input: &Value) -> ToolOutput {
        let plan = input["plan"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_string();
        if plan.is_empty() {
            return ToolOutput::text(
                false,
                tool_use_error("ExitPlanMode needs a non-empty `plan`"),
            );
        }
        if self.permission_mode() != permissions::Mode::Plan {
            return ToolOutput::text(
                false,
                tool_use_error(
                    "ExitPlanMode is only valid in plan mode (call EnterPlanMode first)",
                ),
            );
        }
        let path = match self.save_plan(&plan) {
            Ok(path) => path,
            Err(e) => return ToolOutput::text(false, tool_use_error(e)),
        };
        let payload = serde_json::json!({"plan": plan, "file": path.to_string_lossy()});
        let answer = self.ask_permission("ExitPlanMode", &payload).await;
        if !answer.allow {
            let feedback = answer
                .feedback
                .as_deref()
                .map(str::trim)
                .filter(|f| !f.is_empty())
                .map(|f| format!("\nThe user said: {}", f))
                .unwrap_or_default();
            return ToolOutput::text(
                false,
                tool_use_error(format!(
                    "The user rejected this plan; you are still in plan mode. Revise it and call ExitPlanMode again.{}",
                    feedback
                )),
            );
        }
        // The plan is now the work; a compaction later re-injects it so the
        // summary cannot erase what the model is implementing.
        if let Ok(mut slot) = self.approved_plan.lock() {
            *slot = Some(path.clone());
        }
        // A session that STARTED in plan mode has no previous: return to the
        // mode its settings ask for, not to Auto.
        let previous = self
            .plan_previous
            .lock()
            .ok()
            .and_then(|mut slot| slot.take())
            .unwrap_or_else(|| self.default_permission_mode());
        self.set_permission_mode(previous);
        self.emit(AgentEvent::PlanMode { enabled: false });
        ToolOutput::text(
            true,
            format!(
                "The user approved the plan (saved to {}). You are out of plan mode — implement it now.",
                path.to_string_lossy()
            ),
        )
    }

    /// Writes the plan into the home's `plans/` (or `settings.plansDirectory`)
    /// and returns the path. The slug comes from the plan's first line.
    fn save_plan(&self, plan: &str) -> Result<std::path::PathBuf, String> {
        let settings = self.current_settings();
        let dir = match &settings.plans_directory {
            Some(raw) if !raw.trim().is_empty() => std::path::PathBuf::from(raw.trim()),
            _ => crate::agent::home::plans_dir(),
        };
        crate::agent::home::ensure_dir(&dir)?;
        let slug = plan_slug(plan);
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let path = dir.join(format!("{}-{}.md", slug, stamp));
        std::fs::write(&path, format!("{}\n", plan.trim()))
            .map_err(|e| format!("WRITE_FAILED: {}", e))?;
        Ok(path)
    }

    /// The project the session belongs to: the code project for coding, the
    /// vault otherwise. Instruction discovery, settings and hooks all anchor
    /// here.
    pub fn project_root(&self) -> Option<std::path::PathBuf> {
        self.ctx.workdir.clone().or_else(|| self.ctx.vault.clone())
    }

    /// The current layered settings (cloned `Arc`, so a reader never holds the
    /// lock across work).
    pub fn current_settings(&self) -> Arc<crate::agent::settings::Settings> {
        self.settings
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| Arc::new(crate::agent::settings::Settings::default()))
    }

    /// Reloads `settings.json` from disk. Cheap (three small files) and called
    /// before every request, so a permission/hook edit applies on the next
    /// message.
    fn refresh_settings(&self) {
        // Only the coding agent reads the code project's settings; study and
        // creative sessions are confined to their mode root.
        let project = if self.mode.reads_project() {
            self.project_root()
        } else {
            None
        };
        let mode = crate::agent::home::AgentMode::from(self.mode);
        let loaded = match &self.mode_root {
            Some(root) => crate::agent::settings::load(mode, root, project.as_deref()),
            None => crate::agent::settings::LoadedSettings::default(),
        };
        if let Ok(mut slot) = self.settings.lock() {
            *slot = Arc::new(loaded.settings);
        }
    }

    /// Runs the hooks registered for `event` with the project as cwd.
    pub(super) async fn run_hook(
        &self,
        event: &str,
        tool: Option<&str>,
        extra: serde_json::Value,
    ) -> crate::agent::hooks::HookOutcome {
        let settings = self.current_settings();
        let project = self.project_root();
        let payload = crate::agent::hooks::payload(event, project.as_deref(), extra);
        crate::agent::hooks::run(&settings, project.as_deref(), event, tool, payload).await
    }

    /// Pushes a one-off `<system-reminder>` user message (SessionStart context).
    pub fn push_reminder(&self, text: &str) {
        if text.trim().is_empty() {
            return;
        }
        self.push_history(ChatItem::user_text(&format!(
            "<system-reminder>{}</system-reminder>",
            text.trim()
        )));
    }

    /// Runs the SessionStart hook and feeds its context into the first request.
    pub async fn run_start_hook(&self) {
        let outcome = self
            .run_hook(
                "SessionStart",
                None,
                serde_json::json!({"source": "startup", "session_id": self.id}),
            )
            .await;
        self.push_reminder(&outcome.context.join("\n\n"));
    }

    /// Queues hook `additionalContext` for the next request's reminders.
    pub(super) fn push_hook_context(&self, context: &[String]) {
        if context.is_empty() {
            return;
        }
        if let Ok(mut pending) = self.hook_context.lock() {
            for item in context {
                if !item.trim().is_empty() {
                    pending.push(item.trim().to_string());
                }
            }
        }
    }

    /// Re-reads the settings and the output style before a model request.
    ///
    /// The system prompt is deliberately **not** re-assembled here. It used to
    /// be, so the environment line and the git snapshot were rebuilt (three
    /// `git` processes each) before every tool round; a repository the agent is
    /// editing has a new `git status` after almost every write, which moved a
    /// byte inside the system prompt — and that invalidates the provider's
    /// whole linear prefix cache, tools and conversation included (measured:
    /// 82% hit on an unchanged prefix, 16% after the tail changed). The prompt
    /// file a user edits takes effect on the next session, like the
    /// compiled-in layers already do.
    pub(super) fn refresh_dynamic_prompt(&self) {
        self.refresh_settings();
        let project = if self.mode.reads_project() {
            self.project_root()
        } else {
            None
        };
        let style = crate::agent::output_style::resolve(
            self.mode_root.as_deref(),
            project.as_deref(),
            self.current_settings().output_style.as_deref(),
        );
        if let Ok(mut slot) = self.output_style.lock() {
            *slot = style;
        }
    }

    /// Advances the eviction boundary before the compaction/warning check so
    /// those decisions read the request that will actually be sent: the cheap
    /// layer runs first and can drop the context below every threshold. An
    /// advanced boundary also invalidates the measured usage anchor, so
    /// `occupancy` switches to the projected-history estimate immediately.
    pub(super) fn prepare_projection(&self) {
        let history = self.history();
        self.advance_eviction(&history);
    }

    /// The request messages: the user-context meta message, then the history.
    ///
    /// CC puts CLAUDE.md in a `<system-reminder>` user message in front of the
    /// conversation instead of inside the system prompt. The message is built
    /// once per session (`user_context` caches it): it precedes every turn, so
    /// re-reading the instructions or the memory index into it mid-session
    /// would change the head of the prompt and reset the cached prefix. A new
    /// session is what re-reads them.
    ///
    /// The cheap eviction layer lives here, in the projection: clearing old
    /// tool results in the history itself would erase them from the transcript
    /// and from the edit-and-resend anchor, and a rewind would restore content
    /// the model never saw.
    ///
    /// The eviction boundary is **absolute** and advances in batches (see
    /// `evict::advance_boundary`). Clearing "the newest five results" instead
    /// shifted the cleared set by one result on every request, so the provider
    /// prefix cache was rewritten every request; a batch moves the boundary a
    /// whole band at a time and leaves the appended tail cached.
    pub(super) fn request_items(&self) -> Vec<ChatItem> {
        let mut history = self.history();
        self.advance_eviction(&history);
        self.project(&mut history);
        self.build_request(history)
    }

    /// The projection both a request and the context card see: the eviction
    /// boundary applied, then the lossy ladder's dropped rounds. Read-only —
    /// the boundary itself only moves in `advance_eviction`.
    pub(super) fn projected_history(&self) -> Vec<ChatItem> {
        let mut history = self.history();
        self.project(&mut history);
        history
    }

    /// Applies the projection in place (one clone per request, not two).
    fn project(&self, history: &mut Vec<ChatItem>) {
        let boundary = self.evict_before.load(Ordering::SeqCst);
        if boundary > 0 {
            prune_old_results(history, boundary);
        }
        // The lossy ladder trims rounds at prompt boundaries, after the
        // eviction so the boundary keeps naming stored-history indices.
        let drops = self.lossy_drops.load(Ordering::SeqCst);
        if drops > 0 {
            if let Some(trimmed) = crate::agent::evict::drop_oldest_rounds(history, drops) {
                *history = trimmed;
            }
        }
    }

    /// Moves the eviction boundary for this request when the occupancy calls
    /// for it: at the layer's share of the window, or always after the provider
    /// has refused a request (`force_evict`). A batch clears down to the target
    /// share, never into the newest results or the hot tail.
    fn advance_eviction(&self, history: &[ChatItem]) {
        let window = self.context_window();
        if window == 0 {
            return;
        }
        let occupancy = self.occupancy();
        let force = self.force_evict.load(Ordering::SeqCst);
        let trigger = force || crate::agent::evict::should_evict(occupancy, window);
        if !trigger {
            return;
        }
        let target_savings = if occupancy > 0 {
            occupancy.saturating_sub(
                window.saturating_mul(crate::agent::evict::EVICT_TARGET_PERCENT) / 100,
            )
        } else {
            u64::MAX
        };
        let hot_tokens = window.saturating_mul(crate::agent::evict::HOT_TAIL_PERCENT) / 100;
        let current = self.evict_before.load(Ordering::SeqCst);
        let next =
            crate::agent::evict::advance_boundary(history, current, target_savings, hot_tokens);
        self.evict_before.store(next.max(current), Ordering::SeqCst);
    }

    fn build_request(&self, history: Vec<ChatItem>) -> Vec<ChatItem> {
        let mut items = Vec::new();
        if let Some(context) = self.user_context() {
            items.push(ChatItem::user_text(&context));
        }
        items.extend(history);
        // The goal rides at the tail of the projection. It is not part of the
        // stored history (a compaction would summarize it away, and a restored
        // record cannot rebuild it) and not part of the frozen system prompt
        // (the prefix cache). A tail block keeps the head byte-stable while the
        // objective follows every request; see goal::prompt_block.
        if let Some(block) = self.goal_context() {
            items.push(ChatItem::user_text(&block));
        }
        items
    }

    /// The opening context message, built once and then frozen. Empty (and
    /// therefore omitted) for a read-only subagent with nothing to load.
    pub(super) fn user_context(&self) -> Option<String> {
        let mut slot = self.context_message.lock().ok()?;
        let text = slot.get_or_insert_with(|| self.build_user_context().unwrap_or_default());
        (!text.is_empty()).then(|| text.clone())
    }

    /// The reasoning-channel switch: settings `thinking` overrides, default
    /// on (CC keeps thinking enabled unless the user turns it off).
    pub fn thinking_enabled(&self) -> bool {
        self.current_settings().thinking != Some(false)
    }

    /// The provider a request runs on. Read per round, so a mid-turn swap (the
    /// composer changing the model) applies from the next round on.
    pub fn provider(&self) -> Arc<Provider> {
        match self.provider.read() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    /// The conversation's debug record, opened on the first request that needs
    /// it. `None` while the switch is off, and also when the file cannot be
    /// opened: a debug record must never take a turn down.
    pub fn request_log(&self) -> Option<Arc<RequestLog>> {
        if !self.log_requests.load(Ordering::SeqCst) {
            return None;
        }
        if let Some(log) = self
            .request_log
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            return Some(log);
        }
        let model = self.provider().model.clone();
        // The file opens outside the lock: no blocking IO under a mutex, and a
        // concurrent first caller just sees the winner's recorder.
        let log = match RequestLog::open_key(
            &self.log_key,
            &self.id,
            self.mode.definition_id(),
            &model,
        ) {
            Ok(log) => log,
            Err(e) => {
                eprintln!("[bnote] request log: {e}");
                return None;
            }
        };
        let mut slot = self.request_log.lock().unwrap_or_else(|e| e.into_inner());
        let stored = slot.get_or_insert(log);
        Some(stored.clone())
    }

    /// Pushes a settings change into an open session (`agent_save_config`), so
    /// the switch applies from the next request instead of the next session.
    pub fn set_log_requests(&self, enabled: bool) {
        self.log_requests.store(enabled, Ordering::SeqCst);
    }

    /// The selected model's context window (auto-compact measures against it).
    pub fn context_window(&self) -> u64 {
        self.context_window.load(Ordering::SeqCst)
    }

    /// Switches the model of an open session.
    ///
    /// `provider` is already resolved by the command layer. The swap is a
    /// single write: the request in flight keeps the `Arc` it started with and
    /// finishes with it, the next round reads the new one.
    pub fn set_model(
        &self,
        provider: Arc<Provider>,
        context_window: u64,
        selection: crate::agent::models::ModelSelection,
    ) {
        self.ctx.vision.store(provider.vision, Ordering::SeqCst);
        if let Ok(mut slot) = self.provider.write() {
            *slot = provider;
        }
        self.context_window.store(context_window, Ordering::SeqCst);
        if let Ok(mut slot) = self.selection.lock() {
            *slot = selection;
        }
        crate::remote::recorder::record_model(self);
    }

    /// The auto-memory block for a coding session: the behavior prompt plus
    /// the current `MEMORY.md` index (empty index still gets the prompt, so the
    /// agent knows where to write memory the first time).
    fn memory_section(&self) -> Option<String> {
        if self.mode != SessionMode::Coding {
            return None;
        }
        let settings = self.current_settings();
        if settings.auto_memory_enabled == Some(false) {
            return None;
        }
        let project = self.ctx.workdir.as_deref()?;
        let dir = match &settings.auto_memory_directory {
            Some(raw) if !raw.trim().is_empty() => std::path::PathBuf::from(raw.trim()),
            _ => crate::agent::home::memory_dir(project),
        };
        let path = dir.join("MEMORY.md");
        let index = std::fs::read_to_string(&path)
            .map(|text| text.trim().to_string())
            .unwrap_or_default();
        let mut section = String::from("# memory\n\n");
        section.push_str(
            "This is your long-term memory index (MEMORY.md). One memory per file, one line per memory in the index (at most ~150 characters), cross-linked with [[name]].\n\
             Memories fall into four kinds: user (the user's preferences and environment), feedback (the user's feedback on how to work), project (project conventions and decisions), \
             reference (external resource locations). When the user tells you a preference, corrects your approach, gives a project convention, or you distill a reusable lesson, \
             create or update that memory with Write in the memory directory and add a line to MEMORY.md. \
             Record only facts that the codebase itself cannot reveal: do not record code structure, past fixes, git history, or transient state useful only for this conversation. \
             This index enters the context every turn, so keep it lean.\n\n",
        );
        section.push_str(&format!("Memory directory: {}\n\n", dir.to_string_lossy()));
        if index.is_empty() {
            section.push_str("(MEMORY.md is currently empty)");
        } else {
            section.push_str(&index);
        }
        Some(section)
    }

    /// Assembles the opening context: the instruction files, the memory index
    /// and the skill listing. Read once per session (see `user_context`).
    fn build_user_context(&self) -> Option<String> {
        let mut sections = String::new();
        if !self.omit_user_instructions {
            let project = self.ctx.workdir.as_deref().or(self.ctx.vault.as_deref());
            let excludes = self.current_settings().instructions_excludes.clone();
            let files = crate::agent::instructions::collect(
                self.mode_root.as_deref(),
                project,
                self.mode == SessionMode::Coding,
                &excludes,
            );
            if let Ok(mut loaded) = self.loaded_instructions.lock() {
                for file in &files {
                    if let Ok(path) = file.path.canonicalize() {
                        loaded.insert(path);
                    }
                }
            }
            let rendered = crate::agent::instructions::render(&files);
            if !rendered.trim().is_empty() {
                sections.push_str(&format!("# AGENTS.md\n{}\n\n", rendered.trim()));
            }
            // Auto memory: the project's MEMORY.md index plus how to keep it
            // current. It is a user-editable file in the agent home, so it is
            // read like an instruction file — once, at session start: a memory
            // the agent writes mid-session must not move the head of the
            // prompt (that resets the cached prefix).
            if let Some(memory) = self.memory_section() {
                sections.push_str(&memory);
                sections.push_str("\n\n");
            }
            // The skill inventory travels in the conversation (CC's
            // `skill_listing` attachment), never as a system segment.
            if self.def.tool_enabled("skill") {
                let (generation, snapshot) = self.skills.snapshot();
                sections.push_str(&format!(
                    "# skills\n{}\n\n",
                    crate::agent::prompt::skills_section(&snapshot.skills).trim()
                ));
                // This listing is what the model has seen; a later refresh
                // announces only what is newer than this snapshot.
                if let Ok(mut seen) = self.skills_seen.lock() {
                    seen.reset(generation, &snapshot);
                }
            }
        }
        // Deferred MCP tools are announced by name only; ToolSearch fetches
        // the schemas on demand, so the tool block stays small.
        if let Some(listing) = self.mcp_catalog_listing() {
            sections.push_str(listing.trim_end());
            sections.push_str("\n\n");
        }
        // The spawnable agent types travel in the conversation instead of the
        // Agent tool's description: the description stays short and identical
        // across sessions, so the tool block's cached prefix never changes
        // with the listing.
        if self.def.tool_enabled("Agent") {
            let listing = crate::agent::defs::subagent_listing();
            if !listing.is_empty() {
                sections.push_str(
                    "# subagents\n\nAvailable subagent_type values (started with the Agent tool):\n",
                );
                for (id, description) in listing {
                    sections.push_str(&format!("- {}: {}\n", id, description));
                }
                sections.push('\n');
            }
        }
        if sections.trim().is_empty() {
            return None;
        }
        Some(format!(
            "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n{}\nIMPORTANT: this context may or may not be relevant to your tasks. You should not respond to this context unless it is highly relevant to your task.\n</system-reminder>",
            sections.trim_end()
        ))
    }

    /// System-reminder attachments for this request: a new day, files changed by
    /// tools since the last request. CC injects these after tool results so the
    /// model sees them at the point where they matter.
    pub(super) fn take_attachments(&self) -> Vec<String> {
        let today = crate::agent::prompt::today_string();
        let mut out = Vec::new();
        let mut state = match self.attachments.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        // The date is no longer carried by the (frozen) context message: the
        // first request of the session announces it, and every later day change
        // announces itself. Both are appended, never prepended.
        if state.date.as_deref() != Some(today.as_str()) {
            out.push(format!("Today's date is {}.", today));
            state.date = Some(today);
        }
        if !state.changed.is_empty() {
            let mut files = std::mem::take(&mut state.changed);
            files.sort();
            files.dedup();
            out.push(format!(
                "The following files were modified since the last message:\n{}",
                files
                    .iter()
                    .map(|f| format!("- {}", f))
                    .collect::<Vec<_>>()
                    .join("\n")
            ));
        }
        drop(state);
        // Hook context queued during the tool batch.
        if let Ok(mut pending) = self.hook_context.lock() {
            out.extend(std::mem::take(&mut *pending));
        }
        // Skills added or edited while the session runs. Appended as a delta,
        // never rewritten into the opening listing: the cached prefix stays.
        if !self.omit_user_instructions && self.def.tool_enabled("skill") {
            if let Some(delta) = self.take_skill_delta() {
                out.push(delta);
            }
        }
        if let Some(delta) = self.take_mcp_delta() {
            out.push(delta);
        }
        // Reading a file under a directory with its own AGENTS.md loads it
        // (CC's nested_memory attachment): a subdirectory's rules reach the
        // model as soon as it starts working there, not only at session start.
        if !self.omit_user_instructions {
            let project = self.ctx.workdir.clone().or_else(|| self.ctx.vault.clone());
            if let Some(project) = project {
                for target in self.ctx.take_read_paths() {
                    let nested = {
                        let Ok(loaded) = self.loaded_instructions.lock() else {
                            break;
                        };
                        crate::agent::instructions::nested(&target, &project, &loaded)
                    };
                    for file in nested {
                        if let Ok(path) = file.path.canonicalize() {
                            if let Ok(mut loaded) = self.loaded_instructions.lock() {
                                loaded.insert(path);
                            }
                        }
                        out.push(crate::agent::instructions::render_one(&file));
                    }
                }
            }
        }
        out
    }

    /// The model-visible skills added or updated since the opening listing.
    /// Announcing only after that listing exists keeps the first turn from
    /// repeating the whole catalog.
    fn take_skill_delta(&self) -> Option<String> {
        let built = {
            let slot = match self.context_message.lock() {
                Ok(slot) => slot,
                Err(e) => e.into_inner(),
            };
            slot.as_deref().is_some_and(|text| !text.is_empty())
        };
        if !built {
            return None;
        }
        let (generation, snapshot) = self.skills.snapshot();
        let mut seen = match self.skills_seen.lock() {
            Ok(seen) => seen,
            Err(e) => e.into_inner(),
        };
        let added = seen.take_delta(generation, &snapshot);
        if added.is_empty() {
            return None;
        }
        let lines: String = added.iter().map(crate::agent::prompt::skill_line).collect();
        Some(format!(
            "The following skills were added or updated since the session started:\n{}",
            lines.trim_end()
        ))
    }

    /// Records a successful write so the next request can remind the model
    /// which files changed.
    pub(super) fn note_changed(&self, path: &str) {
        if let Ok(mut state) = self.attachments.lock() {
            if !state.changed.iter().any(|p| p == path) {
                state.changed.push(path.to_string());
            }
        }
    }
}
