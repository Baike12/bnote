//! Context compaction: the summary, the prompt and the context restore.

use super::text::{clean_summary, is_instruction_path};
use super::*;

/// Who asked for the compaction. It decides the copy the transcript boundary
/// carries ("自动" vs the user's `/compact`), nothing else.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactTrigger {
    Manual,
    Auto,
}

impl CompactTrigger {
    fn is_auto(self) -> bool {
        matches!(self, CompactTrigger::Auto)
    }
}

impl Session {
    /// Auto-compact: when the latest reported input crosses the threshold,
    /// replace the history with a summary. Runs before a model request, so the
    /// very next request already starts from the compact form.
    ///
    /// Failure is not a turn failure. The user's message is already in the
    /// history; a summarizer that errors or is aborted must not discard the
    /// turn that triggered it. The failure becomes a notice, the request goes
    /// out as it is, and only three consecutive failures trip the breaker —
    /// after that the automatic path stops paying for summaries until a
    /// manual `/compact` or a new session.
    pub(super) async fn maybe_auto_compact(&self) -> Result<(), String> {
        let window = self.context_window();
        if !self.def.compaction.enabled || window == 0 {
            return Ok(());
        }
        if self.compact_failures.load(Ordering::SeqCst) >= MAX_COMPACT_FAILURES {
            return Ok(());
        }
        let ratio = self.compaction_ratio();
        let threshold = crate::agent::compact::auto_compact_threshold(
            window,
            self.provider().max_tokens,
            ratio,
        );
        let occupancy = self.occupancy();
        // The warning is informational and fires once per crossing. A small
        // window computes its warning at the eviction line, not at zero.
        let warn = crate::agent::compact::warn_threshold(window, self.provider().max_tokens, ratio);
        // Warning is only for the band before the trigger: at or above the
        // threshold the compaction itself (live strip + boundary row) speaks,
        // so the two indicators never contradict each other in one breath.
        if occupancy < warn {
            self.compaction_warned.store(false, Ordering::SeqCst);
        } else if occupancy < threshold {
            if !self.compaction_warned.swap(true, Ordering::SeqCst) {
                self.emit(AgentEvent::Notice {
                    text: format!(
                        "上下文已接近压缩阈值:约 {} / {} tokens",
                        format_token_count(occupancy),
                        format_token_count(threshold)
                    ),
                });
            }
        } else if self.compaction_warned.load(Ordering::SeqCst) {
            self.compaction_warned.store(false, Ordering::SeqCst);
        }
        if occupancy < threshold {
            return Ok(());
        }
        // The compaction we just installed has not been followed by any new
        // work: a second pass would summarize the summary. A turn that keeps
        // appending is eligible again on its next round.
        if !self.history_moved_since_compaction() {
            return Ok(());
        }
        // A single round (or a history holding only synthetic head lines) has
        // nothing to summarize; skipping keeps the manual entry's "nothing to
        // compress" notice out of the loop.
        let history = self.history();
        let (older, _) =
            split_before_last_round(&history, crate::agent::compact::KEEP_ROUND_TOKENS);
        if older.is_empty() || !crate::agent::compact::has_summarizable_content(older) {
            return Ok(());
        }
        let _lock = self.compaction_lock.lock().await;
        // The occupancy (and the model's window/ceiling) may have moved while
        // waiting: a manual compaction ran, the composer swapped the model, a
        // provider reported the real count.
        let threshold = crate::agent::compact::auto_compact_threshold(
            self.context_window(),
            self.provider().max_tokens,
            self.compaction_ratio(),
        );
        if self.occupancy() < threshold || !self.history_moved_since_compaction() {
            return Ok(());
        }
        if self.try_adopt_speculative(threshold).await {
            self.compact_failures.store(0, Ordering::SeqCst);
            return Ok(());
        }
        match self.compact_locked(CompactTrigger::Auto).await {
            Ok(()) => {
                self.compact_failures.store(0, Ordering::SeqCst);
                Ok(())
            }
            Err(e) => {
                self.compact_failures.fetch_add(1, Ordering::SeqCst);
                self.emit(AgentEvent::Notice {
                    text: format!("自动压缩失败,本轮继续,上下文保持原样: {e}"),
                });
                Ok(())
            }
        }
    }

    /// Whether the history has changed since the newest compaction installed
    /// its replacement. Nothing changed means there is nothing newer than the
    /// summary to summarize: the auto path and the speculation skip it.
    pub(super) fn history_moved_since_compaction(&self) -> bool {
        self.compacted_version.load(Ordering::SeqCst) != self.history_version()
    }

    /// Manual compaction (`/compact`): replaces the history with a summary and
    /// ends the turn. Failures reach the caller (the panel reports them).
    pub async fn compact(&self, trigger: CompactTrigger) -> Result<(), String> {
        let _lock = self.compaction_lock.lock().await;
        self.compact_locked(trigger).await
    }

    /// The compaction body for a caller that already holds `compaction_lock`:
    /// the auto trigger, the overflow ladder and the speculative adoption all
    /// come here so exactly one summary request can run at a time.
    ///
    /// Replaces the history with a summary, the newest round kept verbatim,
    /// and the context the model was working from re-read from disk.
    ///
    /// The summary covers everything older than the newest round; that round
    /// stays as it was, because a compaction almost always lands in the middle
    /// of the work it is trying to preserve, and a paraphrase of the last tool
    /// results is worse than the results themselves (ZCode keeps one round;
    /// Codex keeps the recent user messages). When the newest round itself was
    /// over the keep budget the latest prompt is re-injected verbatim instead,
    /// so the user's request survives even a tool round that is summarized
    /// whole. The restored files, todos and approved plan answer the other half
    /// of the same loss: the model edited them and no longer knows their
    /// contents (Claude Code and ZCode both re-read five files).
    ///
    /// Every path that starts a summary request emits `CompactStart` and then
    /// exactly one of `CompactEnd` / `CompactFailed`: the panel swaps its
    /// generating spinner for a labelled "compacting" state on the former, and
    /// a start without an end would leave that state on screen forever.
    pub(super) async fn compact_locked(&self, trigger: CompactTrigger) -> Result<(), String> {
        let auto = trigger.is_auto();
        let snapshot = self.history();
        if snapshot.is_empty() {
            return Ok(());
        }
        let (older, retained) =
            split_before_last_round(&snapshot, crate::agent::compact::KEEP_ROUND_TOKENS);
        // One round is all there is: there is nothing older to summarize. The
        // manual entry says so; the auto path never reaches this (it checks
        // the same split before calling).
        if older.is_empty() {
            self.emit(AgentEvent::Notice {
                text: "上下文无需压缩:还没有更早的轮次可以摘要".into(),
            });
            return Ok(());
        }
        // The hook runs before the start event: a rejected compaction never
        // opened an operation the panel would have to watch end.
        let pre = self
            .run_hook(
                "PreCompact",
                None,
                serde_json::json!({"message_count": snapshot.len()}),
            )
            .await;
        if pre.decision == Some(Decision::Deny) {
            return Err(pre
                .reason
                .unwrap_or_else(|| "PreCompact hook rejected compaction".into()));
        }
        self.push_hook_context(&pre.context);
        self.emit(AgentEvent::CompactStart { auto });
        let mut body = older.to_vec();
        self.project_for_summary(&mut body);
        let summary = match self.summarize(&mut body).await {
            Ok(summary) => summary,
            Err(e) => {
                self.emit(AgentEvent::CompactFailed {
                    auto,
                    message: e.clone(),
                });
                return Err(e);
            }
        };
        let threshold = crate::agent::compact::auto_compact_threshold(
            self.context_window(),
            self.provider().max_tokens,
            self.compaction_ratio(),
        );
        let fixed = self.fixed_context_tokens();
        let over = |items: &[ChatItem]| {
            threshold > 0 && crate::agent::compact::estimate_items(items) + fixed >= threshold
        };
        let mut next = vec![summary_message(&summary)];
        // Retain the newest suffix only when the compacted form actually fits
        // under the threshold; otherwise the very next round would compact
        // again. A dropped suffix falls back to the recent user requests.
        let mut kept_count = 0usize;
        if !retained.is_empty()
            && (threshold == 0
                || crate::agent::compact::estimate_items(&next)
                    + crate::agent::compact::estimate_items(retained)
                    + fixed
                    < threshold)
        {
            next.extend_from_slice(retained);
            kept_count = retained.len();
        } else if let Some(block) = crate::agent::summary::recent_prompts_block(
            &snapshot,
            crate::agent::summary::RECENT_PROMPTS_TOKENS,
        ) {
            next.push(block);
        }
        let restored = self.restore_context().await;
        let mut has_context = restored.is_some();
        if let Some(item) = restored {
            let mut probe = next.clone();
            probe.push(item.clone());
            if !over(&probe) {
                next.push(item);
            } else {
                has_context = false;
            }
        }
        // Still above the trigger: drop the oldest droppable rounds (the lossy
        // rule) before the request goes out.
        while over(&next) {
            match crate::agent::evict::drop_oldest_rounds(&next, 1) {
                Some(trimmed) => next = trimmed,
                None => break,
            }
        }
        let before = snapshot.len();
        self.replace_history(next.clone());
        let kept_note = if kept_count == 0 {
            String::new()
        } else {
            format!(" + 最近 1 轮({kept_count} 条)")
        };
        self.after_compaction(auto, before, &next, &summary, &kept_note, has_context)
            .await;
        Ok(())
    }

    /// The shared tail of every successful compaction (synchronous or an
    /// adopted candidate): cursors, events, the record line and the hook.
    ///
    /// The history has already been installed by the caller. `before` is the
    /// history length the summary replaced.
    pub(super) async fn after_compaction(
        &self,
        auto: bool,
        before: usize,
        next: &[ChatItem],
        summary: &str,
        kept_note: &str,
        restored_context: bool,
    ) {
        // The summary is not a prompt the user can edit: the old anchor points
        // into a history that no longer exists. The reported usage described
        // the pre-compaction request; the next one measures the new form.
        if let Ok(mut anchor) = self.last_prompt.lock() {
            *anchor = None;
        }
        self.clear_usage();
        self.force_evict.store(false, Ordering::SeqCst);
        self.compaction_warned.store(false, Ordering::SeqCst);
        self.compacted_version
            .store(self.history_version(), Ordering::SeqCst);
        self.spec_pending.store(false, Ordering::SeqCst);
        if let Ok(mut slot) = self.speculative.lock() {
            *slot = None;
        }
        let after = next.len();
        let notice = format!(
            "上下文已压缩:原 {before} 条 → 摘要{kept_note}{},模型续写不受影响",
            if restored_context {
                " + 恢复的上下文"
            } else {
                ""
            }
        );
        // The phone ignores an event type it does not know; publishing the
        // sentence to the remote bus keeps the readable line it always had.
        // The desktop renders the structured event instead (one row, not two).
        self.events
            .publish(&self.id, AgentEvent::Notice { text: notice });
        self.emit(AgentEvent::CompactEnd {
            auto,
            before,
            after,
            summary: summary.to_string(),
            history: next.to_vec(),
        });
        // A local desktop writes the record line from the event (one writer per
        // origin); a remotely driven session has no frontend writer, so the
        // backend records the boundary itself.
        crate::remote::recorder::record_compact(self, auto, before, after, summary, next);
        let post = self
            .run_hook("PostCompact", None, serde_json::json!({"summary": summary}))
            .await;
        self.push_hook_context(&post.context);
    }

    /// The summary projection: the same evicted shape a real request would
    /// carry, and images replaced by placeholders. The summarizer only needs
    /// to know that an image was seen; carrying every screenshot is what pushes
    /// the summary request itself over the window.
    pub(super) fn project_for_summary(&self, body: &mut Vec<ChatItem>) {
        let current = self.evict_before.load(Ordering::SeqCst);
        let boundary = if current == 0 {
            // The session never evicted (a fresh restore, a short session):
            // still keep the newest results, which the model is using.
            crate::agent::evict::boundary_keeping_newest(body, KEEP_RECENT_RESULTS)
        } else {
            current.min(body.len())
        };
        prune_old_results(body, boundary);
        crate::agent::summary::strip_images(body);
    }

    /// The summary call. It runs on the session's own system prompt and tool
    /// catalog with the compaction prompt appended as the last user message,
    /// so it hits the prefix cache the conversation already has: Claude Code
    /// forks the main loop for exactly this, and ZCode keeps the main loop's
    /// tool catalog because a different set means the whole summary request
    /// misses the cache. Only the appended prompt and the reply are billed at
    /// the full rate; the cache write is left to the next real turn.
    ///
    /// A summary request that is itself over the window drops its oldest round
    /// and retries (Claude Code's PTL retries, grok-build's input ladder). An
    /// empty or degenerate reply is retried once: a stub summary silently
    /// replacing the history loses the conversation. `body` carries whichever
    /// input finally fit back to the caller.
    pub(super) async fn summarize(&self, body: &mut Vec<ChatItem>) -> Result<String, String> {
        let tools = self.tool_defs();
        let system = self
            .system_prompt
            .read()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        let context = self.user_context();
        let provider = self.provider();
        let ceiling = crate::agent::summary::SUMMARY_MAX_TOKENS
            .min(u64::from(provider.max_tokens.max(1))) as u32;
        let mut attempts = 0u32;
        let mut overflows = 0u32;
        loop {
            let collected = Mutex::new(String::new());
            let sink = |event: AgentEvent| {
                if let AgentEvent::TextDelta { text } = event {
                    if let Ok(mut buf) = collected.lock() {
                        buf.push_str(&text);
                    }
                }
            };
            let opts = TurnOptions {
                max_tokens: Some(ceiling),
                abort: self.ctx.abort.clone(),
                // The compaction summary does not need the reasoning channel.
                thinking: false,
                cache_write: false,
                log: self.request_log(),
                session: self.id.clone(),
                purpose: "compact",
            };
            let request =
                crate::agent::compact::summary_request(context.as_deref(), body, COMPACTION_PROMPT);
            match provider
                .stream_turn_with(&system, &request, &tools, &sink, &opts)
                .await
            {
                Ok(_) => {
                    let text = collected.into_inner().map_err(|e| e.to_string())?;
                    let summary = clean_summary(&text);
                    if summary.trim().is_empty() {
                        attempts += 1;
                        if attempts < crate::agent::summary::MAX_SUMMARY_ATTEMPTS {
                            continue;
                        }
                        return Err("压缩失败:模型没有返回摘要".into());
                    }
                    if crate::agent::summary::is_degenerate_summary(
                        &summary,
                        crate::agent::compact::estimate_items(body),
                    ) {
                        attempts += 1;
                        if attempts < crate::agent::summary::MAX_SUMMARY_ATTEMPTS {
                            continue;
                        }
                        return Err("压缩失败:模型返回的摘要过短,未替换历史".into());
                    }
                    return Ok(summary);
                }
                Err(e)
                    if crate::agent::compact::is_context_overflow(&e)
                        && overflows < MAX_SUMMARY_RETRIES =>
                {
                    // Drop enough whole rounds to cover the provider's stated
                    // overshoot (a fifth of the body when it named no numbers),
                    // not just one small round per retry.
                    let gap = crate::agent::compact::overflow_gap(&e);
                    let Some(trimmed) = crate::agent::compact::trim_for_overflow(body, gap) else {
                        return Err(e);
                    };
                    *body = trimmed;
                    overflows += 1;
                }
                Err(e) => return Err(e),
            }
        }
    }

    /// Re-reads what the model was working from into one user message: the
    /// files of the session's read cache (most-recently-used first, the same
    /// order Write/Edit and Read keep), the todo list and the approved plan.
    ///
    /// Instruction and memory files are skipped: the frozen context message
    /// already carries them. A file that cannot be read now needs no
    /// restoration: a Read would fail the same way. Todos and the plan are the
    /// two pieces of working state that live outside the message history, so
    /// they are the first things a summary loses and the most expensive to
    /// rebuild by asking the user.
    pub(super) async fn restore_context(&self) -> Option<ChatItem> {
        let mut sections = String::new();
        let mut budget = crate::agent::compact::RESTORE_TOTAL_TOKENS;
        for path in self.ctx.files.recent(crate::agent::compact::RESTORE_FILES) {
            if budget == 0 {
                break;
            }
            if is_instruction_path(&path) {
                continue;
            }
            let text = match tokio::fs::read_to_string(&path).await {
                Ok(text) => text,
                Err(_) => continue,
            };
            let per_file = crate::agent::compact::RESTORE_FILE_TOKENS.min(budget);
            let excerpt = crate::agent::compact::restore_excerpt(&text, per_file);
            // A truncated excerpt is a partial view: the model's context no
            // longer holds the whole file, so Write/Edit must wait for a fresh
            // Read (Claude Code marks injected content the same way).
            if excerpt != text {
                self.ctx.files.mark_partial(&path);
            }
            budget = budget.saturating_sub(crate::agent::compact::estimate_tokens(&excerpt));
            sections.push_str(&format!(
                "\n<file path=\"{}\">\n{}\n</file>\n",
                path.display(),
                excerpt
            ));
        }
        let todos = self
            .todos
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        if !todos.is_empty() {
            let text = crate::agent::summary::cap_text(
                &todo::text(&todos),
                crate::agent::compact::RESTORE_CONTEXT_TOKENS,
            );
            sections.push_str(&format!("\n<todos>\n{text}\n</todos>\n"));
        }
        let plan_path = self
            .approved_plan
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or(None);
        if let Some(path) = plan_path {
            if let Ok(text) = tokio::fs::read_to_string(&path).await {
                let text = crate::agent::summary::cap_text(
                    &text,
                    crate::agent::compact::RESTORE_CONTEXT_TOKENS,
                );
                sections.push_str(&format!(
                    "\n<plan path=\"{}\">\n{}\n</plan>\n",
                    path.display(),
                    text
                ));
            }
        }
        let mut running: Vec<String> = Vec::new();
        for info in self.ctx.jobs.background_infos(512) {
            if info.status.is_running() {
                running.push(format!(
                    "{:<4} {:<9} {}",
                    info.id,
                    info.kind.label(),
                    info.label
                ));
            }
        }
        if !running.is_empty() {
            let text = crate::agent::summary::cap_text(
                &running.join("\n"),
                crate::agent::compact::RESTORE_CONTEXT_TOKENS,
            );
            sections.push_str(&format!(
                "\n<background_tasks>\n{text}\n</background_tasks>\n"
            ));
        }
        let plan_mode = self.permission_mode() == permissions::Mode::Plan;
        if sections.trim().is_empty() && !plan_mode {
            return None;
        }
        let mode_note = if plan_mode {
            "\nPlan mode is still on: the user must approve a revised plan before you edit anything."
        } else {
            ""
        };
        Some(ChatItem::user_text(&format!(
            "<system-reminder>\nThe context was just compacted. Below are the current contents of the files you were working on, the todo list, the approved plan and any running background tasks, re-read from disk:\n{sections}{mode_note}</system-reminder>"
        )))
    }
}

/// Compact token count for the notice, decimal units: 517 / 3.1k / 380k /
/// 1.2M — the same reading as the composer's context footer.
fn format_token_count(n: u64) -> String {
    fn scaled(v: f64) -> String {
        if v >= 100.0 {
            format!("{}", v.round() as u64)
        } else {
            format!("{}", (v * 10.0).round() / 10.0)
        }
    }
    if n < 1_000 {
        n.to_string()
    } else if n < 1_000_000 {
        format!("{}k", scaled(n as f64 / 1_000.0))
    } else {
        format!("{}M", scaled(n as f64 / 1_000_000.0))
    }
}

/// The synthetic user message a compaction leaves at the head of the history:
/// the summary plus the instruction to continue without a recap.
pub(super) fn summary_message(summary: &str) -> ChatItem {
    ChatItem::user_text(&format!(
        "{}. The conversation is summarized below:\n\n{summary}\n\nContinue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary, do not preface with \"I'll continue\" or similar. Pick up the last task as if the break never happened.",
        crate::agent::compact::SUMMARY_PREAMBLE
    ))
}

/// The compaction prompt. Faithful to Claude Code's nine-section summary: the
/// analysis pass organizes the drafting, the sections pin what must survive.
const COMPACTION_PROMPT: &str = "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\nYour task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions. This summary will be used to continue the work in a fresh context without losing important information.\n\nBefore providing your final summary, wrap your analysis in <analysis> tags to organize your thoughts. In your analysis process, chronologically analyze each message: the user's explicit requests and intents, your approach, key decisions, file names and code snippets, errors and how you fixed them, and any user feedback about doing something differently.\n\nYour summary should include the following sections:\n\n1. Primary Request and Intent: Capture all of the user's explicit requests and intents in detail. Preserve the user's explicit constraints, preferences and security-relevant instructions verbatim.\n2. Key Technical Concepts: List all important technical concepts, technologies, and frameworks discussed.\n3. Files and Code Sections: Enumerate specific files and code sections examined, modified, or created, with short code snippets where applicable and why they matter.\n4. Errors and fixes: List errors you ran into and how you fixed them, especially user feedback about doing something differently.\n5. Problem Solving: Document problems solved and any ongoing troubleshooting.\n6. All user messages: List ALL user messages that are not tool results. These are critical for understanding the user's feedback and changing intent.\n7. Pending Tasks: Outline pending tasks you have been explicitly asked to work on.\n8. Current Work: Describe precisely what was being worked on immediately before this summary request.\n9. Optional Next Step: List the next step directly in line with the user's most recent request. If the last task was concluded, say so instead of inventing new work. Include verbatim quotes from the most recent conversation so the next step is unambiguous.\n\nAfter the <analysis> block, output the summary as plain text with the nine numbered sections.\n\nIf the conversation already contains a previous compaction summary (it begins with \"This session is being continued from a previous conversation\"), treat that summary as authoritative: carry forward everything still relevant to the work, especially pending tasks, files and code sections, errors and their fixes, and the current state. Do not summarize the summary alone — merge it with what has happened since.\n\nREMINDER: Do NOT call any tools. Respond with plain text only — an <analysis> block followed by a <summary> block. Tool calls will be rejected and you will fail the task.";
