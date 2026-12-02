//! Context compaction: the summary, the prompt and the file restore.

use super::text::{is_instruction_path, strip_analysis};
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
    /// The threshold reserves the reply first (`max_tokens`, floored at 21k)
    /// and then the buffer (13k), so a configured output ceiling can never
    /// leave a request that crosses the window on its own. Three consecutive
    /// failures trip the breaker: a model that cannot summarize must not burn a
    /// request per turn.
    pub(super) async fn maybe_auto_compact(&self) -> Result<(), String> {
        let window = self.context_window();
        if !self.def.compaction.enabled || window == 0 {
            return Ok(());
        }
        if self.compact_failures.load(Ordering::SeqCst) >= MAX_COMPACT_FAILURES {
            return Ok(());
        }
        let last = self.last_usage.lock().map(|g| *g).unwrap_or(None);
        let Some(usage) = last else { return Ok(()) };
        let threshold = crate::agent::compact::auto_compact_threshold(
            window,
            self.provider().max_tokens,
            self.def.compaction.threshold,
        );
        if usage.input < threshold {
            return Ok(());
        }
        // A single round has nothing older to summarize; skipping here keeps
        // the manual entry's "nothing to compress" notice out of the loop.
        if split_before_last_round(&self.history(), crate::agent::compact::KEEP_ROUND_TOKENS)
            .0
            .is_empty()
        {
            return Ok(());
        }
        match self.compact(CompactTrigger::Auto).await {
            Ok(()) => {
                self.compact_failures.store(0, Ordering::SeqCst);
                self.force_evict.store(false, Ordering::SeqCst);
                Ok(())
            }
            Err(e) => {
                let failures = self.compact_failures.fetch_add(1, Ordering::SeqCst) + 1;
                if failures >= MAX_COMPACT_FAILURES {
                    self.emit(AgentEvent::Notice {
                        text: format!("自动压缩连续失败 {failures} 次,本轮起跳过压缩: {e}"),
                    });
                }
                Err(e)
            }
        }
    }

    /// Replaces the history with a summary, the newest round kept verbatim,
    /// and the files the model was working on re-read from disk.
    ///
    /// The summary covers everything older than the newest round; that round
    /// stays as it was, because a compaction almost always lands in the middle
    /// of the work it is trying to preserve, and a paraphrase of the last tool
    /// results is worse than the results themselves (ZCode keeps one round;
    /// Codex keeps the recent user messages). The restored files answer the
    /// other half of the same loss: the model edited them and no longer knows
    /// their contents (Claude Code and ZCode both re-read five).
    ///
    /// Every path that starts a summary request emits `CompactStart` and then
    /// exactly one of `CompactEnd` / `CompactFailed`: the panel swaps its
    /// generating spinner for a labelled "compacting" state on the former, and
    /// a start without an end would leave that state on screen forever.
    pub async fn compact(&self, trigger: CompactTrigger) -> Result<(), String> {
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
        // The summarizer sees the same evicted shape a request would: the
        // oversized results it does not need are what push the summary request
        // over the window in the first place.
        let mut body = older.to_vec();
        prune_old_results(&mut body, KEEP_RECENT_RESULTS);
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
        let mut next = vec![ChatItem::user_text(&format!(
            "{}. The conversation is summarized below:\n\n{summary}\n\nContinue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary, do not preface with \"I'll continue\" or similar. Pick up the last task as if the break never happened.",
            crate::agent::compact::SUMMARY_PREAMBLE
        ))];
        next.extend_from_slice(retained);
        let restored = self.restore_files().await;
        let has_files = restored.is_some();
        next.extend(restored);
        let round_kept = retained.len();
        let before = snapshot.len();
        let after = next.len();
        if let Ok(mut items) = self.items.lock() {
            *items = next;
        }
        // The summary is not a prompt the user can edit: the old anchor points
        // into a history that no longer exists.
        if let Ok(mut anchor) = self.last_prompt.lock() {
            *anchor = None;
        }
        if let Ok(mut slot) = self.last_usage.lock() {
            *slot = None;
        }
        let kept_note = if round_kept > 0 {
            format!(" + 最近 1 轮({round_kept} 条)")
        } else {
            String::new()
        };
        let notice = format!(
            "上下文已压缩:原 {before} 条 → 摘要{kept_note}{},模型续写不受影响",
            if has_files {
                " + 重新读取的文件"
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
            summary: summary.clone(),
        });
        // A local desktop writes the record line from the event (one writer per
        // origin); a remotely driven session has no frontend writer, so the
        // backend records the boundary itself.
        crate::remote::recorder::record_compact(self, auto, before, after, &summary);
        let post = self
            .run_hook("PostCompact", None, serde_json::json!({"summary": summary}))
            .await;
        self.push_hook_context(&post.context);
        Ok(())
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
    /// and retries (Claude Code's PTL retries, grok-build's input ladder).
    /// `body` carries whichever input finally fit back to the caller.
    async fn summarize(&self, body: &mut Vec<ChatItem>) -> Result<String, String> {
        let tools = self.tool_defs();
        let system = self
            .system_prompt
            .read()
            .map(|guard| guard.clone())
            .unwrap_or_default();
        let context = self.user_context();
        let mut attempt = 0u32;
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
                max_tokens: None,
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
            match self
                .provider()
                .stream_turn_with(&system, &request, &tools, &sink, &opts)
                .await
            {
                Ok(_) => {
                    let text = collected.into_inner().map_err(|e| e.to_string())?;
                    let summary = strip_analysis(&text);
                    if summary.trim().is_empty() {
                        return Err("压缩失败:模型没有返回摘要".into());
                    }
                    return Ok(summary);
                }
                Err(e)
                    if crate::agent::compact::is_context_overflow(&e)
                        && attempt < MAX_SUMMARY_RETRIES =>
                {
                    let Some(trimmed) = trim_oldest_round(body) else {
                        return Err(e);
                    };
                    *body = trimmed;
                    attempt += 1;
                }
                Err(e) => return Err(e),
            }
        }
    }

    /// Re-reads the files the model worked on into one user message.
    ///
    /// The list is the session's read cache in most-recently-used order — the
    /// same order Write/Edit and Read keep it in. Instruction and memory files
    /// are skipped: the frozen context message already carries them. A file
    /// that cannot be read now needs no restoration: a Read would fail the
    /// same way.
    async fn restore_files(&self) -> Option<ChatItem> {
        let paths = self.ctx.files.recent(crate::agent::compact::RESTORE_FILES);
        if paths.is_empty() {
            return None;
        }
        let mut budget = crate::agent::compact::RESTORE_TOTAL_TOKENS;
        let mut sections = String::new();
        for path in paths {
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
            budget = budget.saturating_sub(crate::agent::compact::estimate_tokens(&excerpt));
            sections.push_str(&format!(
                "\n<file path=\"{}\">\n{}\n</file>\n",
                path.display(),
                excerpt
            ));
        }
        if sections.trim().is_empty() {
            return None;
        }
        Some(ChatItem::user_text(&format!(
            "<system-reminder>\nThe context was just compacted. Below are the current contents of the files you were working on, re-read from disk:\n{sections}</system-reminder>"
        )))
    }
}

/// The compaction prompt. Faithful to Claude Code's nine-section summary: the
/// analysis pass organizes the drafting, the sections pin what must survive.
const COMPACTION_PROMPT: &str = "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\nYour task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions. This summary will be used to continue the work in a fresh context without losing important information.\n\nBefore providing your final summary, wrap your analysis in <analysis> tags to organize your thoughts. In your analysis process, chronologically analyze each message: the user's explicit requests and intents, your approach, key decisions, file names and code snippets, errors and how you fixed them, and any user feedback about doing something differently.\n\nYour summary should include the following sections:\n\n1. Primary Request and Intent: Capture all of the user's explicit requests and intents in detail.\n2. Key Technical Concepts: List all important technical concepts, technologies, and frameworks discussed.\n3. Files and Code Sections: Enumerate specific files and code sections examined, modified, or created, with short code snippets where applicable and why they matter.\n4. Errors and fixes: List errors you ran into and how you fixed them, especially user feedback about doing something differently.\n5. Problem Solving: Document problems solved and any ongoing troubleshooting.\n6. All user messages: List ALL user messages that are not tool results. These are critical for understanding the user's feedback and changing intent.\n7. Pending Tasks: Outline pending tasks you have been explicitly asked to work on.\n8. Current Work: Describe precisely what was being worked on immediately before this summary request.\n9. Optional Next Step: List the next step directly in line with the user's most recent request. If the last task was concluded, say so instead of inventing new work. Include verbatim quotes from the most recent conversation so the next step is unambiguous.\n\nAfter the <analysis> block, output the summary as plain text with the nine numbered sections.\n\nIf the conversation already contains a previous compaction summary (it begins with \"This session is being continued from a previous conversation\"), treat that summary as authoritative: carry forward everything still relevant to the work, especially pending tasks, files and code sections, errors and their fixes, and the current state. Do not summarize the summary alone — merge it with what has happened since.\n\nREMINDER: Do NOT call any tools. Respond with plain text only — an <analysis> block followed by a <summary> block. Tool calls will be rejected and you will fail the task.";
