//! Sending a user turn: the claim, the history append, the wake turn.

use super::*;

impl Session {
    /// Runs one user turn: stream → tool calls → results → repeat.
    /// `images` are the screenshots/images sent along with the message (may be empty).
    ///
    /// Contract: **every send ends with exactly one terminal event
    /// (turn_end / error)**. The front end relies on it to clear the "generating"
    /// state; miss it once and the panel stays busy forever.
    pub async fn send(&self, text: &str, images: Vec<InlineImage>) -> bool {
        self.send_with_client(text, images, "").await
    }

    /// Claims the turn for an external caller (`agent_send`, `agent_compact`,
    /// the remote RPC). The claim is synchronous, so the caller can answer
    /// SESSION_BUSY before it returns; the guard must travel into the spawned
    /// task and is released there.
    pub fn claim_turn(&self) -> Option<RunningGuard> {
        if !self.run.try_claim() {
            return None;
        }
        Some(RunningGuard {
            run: self.run.clone(),
            session: self
                .self_ref
                .lock()
                .ok()
                .and_then(|g| g.clone())
                .unwrap_or_default(),
        })
    }

    /// `send` plus the caller's message id: a remote view ignores the echo of
    /// its own optimistic line by matching `clientId`. Local IPC sends pass an
    /// empty id. Claims the turn itself; false when one is already running.
    pub async fn send_with_client(
        &self,
        text: &str,
        images: Vec<InlineImage>,
        client_id: &str,
    ) -> bool {
        let Some(guard) = self.claim_turn() else {
            return false;
        };
        self.send_claimed(text, images, client_id, guard).await;
        true
    }

    /// The turn body for a caller that already owns the claim.
    pub async fn send_claimed(
        &self,
        text: &str,
        images: Vec<InlineImage>,
        client_id: &str,
        _guard: RunningGuard,
    ) {
        // A new turn starts un-aborted. The flag is sticky inside a turn (a stop
        // that lands during the final stream must not be cleared by the loop),
        // so resetting it happens here and only here.
        self.ctx.abort.reset();
        // A new turn may compact again (the previous one already did).
        self.compacted_this_turn.store(false, Ordering::SeqCst);
        self.lossy_drops.store(0, Ordering::SeqCst);
        if text.trim().is_empty() && images.is_empty() {
            // The provider would answer an empty content with a 400, so fail here
            // instead — but never return silently, or the front end waits forever
            // for a terminal event.
            self.emit(AgentEvent::Error {
                message: "消息为空:请先输入内容或添加图片".into(),
                items: self.history().len(),
            });
            return;
        }
        // UserPromptSubmit hooks may block the prompt or add context.
        let prompt_hook = self
            .run_hook(
                "UserPromptSubmit",
                None,
                serde_json::json!({"prompt": text}),
            )
            .await;
        if prompt_hook.decision == Some(Decision::Deny) {
            self.emit(AgentEvent::Error {
                message: prompt_hook
                    .reason
                    .unwrap_or_else(|| "UserPromptSubmit hook rejected the prompt".into()),
                items: self.history().len(),
            });
            return;
        }
        for context in &prompt_hook.context {
            self.push_reminder(context);
        }
        self.attach_at_mentions(text);
        // The anchor of "edit and resend": the prompt's own index, recorded
        // before any reminder joins the history behind it. A poisoned history
        // leaves no anchor rather than one that names the previous prompt.
        let prompt_index = self.push_history(ChatItem::user_message(text, &images));
        if let Ok(mut anchor) = self.last_prompt.lock() {
            *anchor = prompt_index;
        }
        // A turn that runs no tool never reaches the attachment flush inside the
        // loop; the first request still needs the date. Appended after the user
        // message, so the cached prefix stays untouched.
        self.extend_history(self.take_attachments().into_iter().map(|reminder| {
            ChatItem::user_text(&format!("<system-reminder>{reminder}</system-reminder>"))
        }));
        self.emit(AgentEvent::UserMessage {
            text: text.to_string(),
            client_id: client_id.to_string(),
        });
        crate::remote::recorder::record_user(self, text);
        self.append_history(text);
        // Every turn announces itself, including a wake turn: the panel needs
        // the same busy state (and stop button) whatever started the turn.
        self.emit(AgentEvent::TurnStart {
            items: self.history().len(),
        });
        self.finish_turn(self.run_loop(&ParentDispatch(self)).await)
            .await;
    }

    /// CC's at-mention attachments: every `@path` in the prompt carries the
    /// file's contents (or a directory listing) as a `<system-reminder>` user
    /// message, so the model sees the referenced file without spending a Read
    /// round-trip. Quoted paths (`@"a b"`) and line ranges are not supported —
    /// the input box inserts plain space-free paths.
    fn attach_at_mentions(&self, text: &str) {
        let mentions = Self::extract_at_mentions(text);
        if mentions.is_empty() {
            return;
        }
        let Some(root) = self.ctx.workdir.clone().or_else(|| self.ctx.vault.clone()) else {
            return;
        };
        let mut blocks = String::new();
        for raw in mentions {
            let path = if raw.starts_with('/') {
                std::path::PathBuf::from(&raw)
            } else {
                root.join(&raw)
            };
            match std::fs::metadata(&path) {
                Ok(meta) if meta.is_dir() => {
                    blocks.push_str(&format!(
                        "<directory path=\"{}\">\n{}\n</directory>\n",
                        raw,
                        Self::directory_listing(&path)
                    ));
                }
                Ok(_) => match std::fs::read(&path) {
                    Ok(bytes) => {
                        let content = String::from_utf8_lossy(&bytes);
                        let content = Self::truncate_chars(&content, 40_000);
                        blocks
                            .push_str(&format!("<file path=\"{}\">\n{}\n</file>\n", raw, content));
                    }
                    Err(e) => {
                        blocks.push_str(&format!(
                            "<file path=\"{}\">\n(read failed: {e})\n</file>\n",
                            raw
                        ));
                    }
                },
                Err(e) => {
                    blocks.push_str(&format!(
                        "<file path=\"{}\">\n(not found: {e})\n</file>\n",
                        raw
                    ));
                }
            }
        }
        self.push_reminder(&format!(
            "Contents of the files and directories the user referenced with @ in their message:\n\n{}",
            blocks.trim_end()
        ));
    }

    /// One level of a directory, sorted, directories marked with a trailing
    /// slash: that is what a `@dir/` mention puts in front of the model (CC's
    /// `at-mention` directory attachment does the same `readdir`). The cap
    /// keeps a huge directory from crowding out the prompt itself.
    pub(super) fn directory_listing(path: &std::path::Path) -> String {
        const MAX_ENTRIES: usize = 1000;
        let mut entries: Vec<String> = std::fs::read_dir(path)
            .map(|rd| {
                rd.filter_map(|e| e.ok())
                    .map(|e| {
                        if e.path().is_dir() {
                            format!("{}/", e.file_name().to_string_lossy())
                        } else {
                            e.file_name().to_string_lossy().to_string()
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();
        entries.sort();
        let hidden = entries.len().saturating_sub(MAX_ENTRIES);
        entries.truncate(MAX_ENTRIES);
        if hidden > 0 {
            entries.push(format!("… and {hidden} more entries"));
        }
        entries.join("\n")
    }

    /// Appends the prompt to the home's `history.jsonl` (Claude Code's prompt
    /// history): one JSON line per user message, with the project so the ↑
    /// recall of the panel can filter by where the work happened.
    fn append_history(&self, text: &str) {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return;
        }
        let path = crate::agent::home::history_file();
        if let Some(parent) = path.parent() {
            if let Err(e) = crate::agent::home::ensure_dir(parent) {
                eprintln!("[bnote] history dir: {e}");
                return;
            }
        }
        let line = serde_json::json!({
            "display": trimmed,
            "project": self
                .project_root()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default(),
            "sessionId": self.id,
            "timestamp": std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0),
        })
        .to_string();
        use std::io::Write as _;
        match std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
        {
            Ok(mut file) => {
                if let Err(e) = writeln!(file, "{line}") {
                    eprintln!("[bnote] history write: {e}");
                }
            }
            Err(e) => eprintln!("[bnote] history open: {e}"),
        }
    }

    /// The `@` mentions in a prompt: a whitespace-delimited token that starts
    /// with `@`, or a quoted `@"path with spaces"` (the input box quotes a
    /// picked path whose name has whitespace — most folder names in a vault
    /// do). `/skill` triggers are not touched (no `@`), and code like `a@b`
    /// never matches because the `@` is not at the word start.
    pub(super) fn extract_at_mentions(text: &str) -> Vec<String> {
        fn push(out: &mut Vec<String>, raw: &str) {
            let trimmed = raw.trim_end_matches(|c: char| c == ',' || c == '.' || c == ')');
            if !trimmed.is_empty() && !out.iter().any(|p| p == trimmed) {
                out.push(trimmed.to_string());
            }
        }
        let mut out = Vec::new();
        let mut rest = text;
        while let Some(at) = rest.find('@') {
            let word_start = rest[..at]
                .chars()
                .next_back()
                .is_none_or(char::is_whitespace);
            let after = &rest[at + 1..];
            if !word_start {
                rest = after;
                continue;
            }
            if let Some(quoted) = after.strip_prefix('"') {
                if let Some(end) = quoted.find('"') {
                    push(&mut out, &quoted[..end]);
                    rest = &quoted[end + 1..];
                    continue;
                }
            }
            let end = after.find(char::is_whitespace).unwrap_or(after.len());
            push(&mut out, &after[..end]);
            rest = &after[end..];
        }
        out
    }

    /// Character-boundary-safe truncation for attached file contents.
    pub(super) fn truncate_chars(s: &str, n: usize) -> String {
        if s.chars().count() <= n {
            s.to_string()
        } else {
            let mut out: String = s.chars().take(n).collect();
            out.push_str("\n…[truncated]");
            out
        }
    }

    /// A background task woke the session while it was idle: the completion
    /// notice enters the history as a system-injected user message and the
    /// turn loop runs so the model can react to the result.
    pub async fn run_wakeup(&self, notice: String) {
        // The caller already claimed the turn (`RunState::release` or
        // `push_or_claim`); this guard hands it on when the turn ends.
        self.run_wakeup_claimed(notice, self.held_guard()).await
    }

    /// The claim this session already holds (the state machine handed it
    /// over). Dropping it releases the turn even when no body ever ran, so a
    /// wake turn that finds no live session cannot wedge the busy state.
    pub(super) fn held_guard(&self) -> RunningGuard {
        RunningGuard {
            run: self.run.clone(),
            session: self
                .self_ref
                .lock()
                .ok()
                .and_then(|g| g.clone())
                .unwrap_or_default(),
        }
    }

    /// The wake turn for a caller that already owns the claim.
    pub async fn run_wakeup_claimed(&self, notice: String, _guard: RunningGuard) {
        self.ctx.abort.reset();
        self.compacted_this_turn.store(false, Ordering::SeqCst);
        self.lossy_drops.store(0, Ordering::SeqCst);
        self.push_history(ChatItem::user_text(&notice));
        self.emit(AgentEvent::Notice {
            text: "后台任务完成,继续处理".into(),
        });
        self.emit(AgentEvent::TurnStart {
            items: self.history().len(),
        });
        self.finish_turn(self.run_loop(&ParentDispatch(self)).await)
            .await;
    }

    /// Manual compaction (the /compact entry): replaces the history with a
    /// summary and ends the turn. The caller owns the claim.
    pub async fn run_compact_claimed(&self, _guard: RunningGuard) {
        self.finish_turn(
            self.compact(CompactTrigger::Manual)
                .await
                .map(|()| TurnOutcome::new("end")),
        )
        .await;
    }

    /// Emits the turn's terminal event (the one contract every entry point
    /// must keep).
    pub(super) async fn finish_turn(&self, result: Result<TurnOutcome, String>) {
        match &result {
            Ok(outcome) if outcome.reason == "aborted" => {
                crate::remote::recorder::record_error(self, "已中止");
            }
            Err(e) => crate::remote::recorder::record_error(self, e),
            _ => {}
        }
        // The goal epilogue runs before the terminal event: a completion claim
        // is verified while the panel still shows the turn as running, so the
        // verdict cannot race a new send. A user stop or a failed turn parks
        // the goal here too (the guard's idle hook then has nothing to resume).
        let end = match &result {
            Ok(outcome) if outcome.reason == "aborted" => crate::agent::goal::TurnEnd::Aborted,
            Ok(_) => crate::agent::goal::TurnEnd::Ended,
            Err(_) => crate::agent::goal::TurnEnd::Failed,
        };
        let error = match &result {
            Err(e) => Some(e.as_str()),
            Ok(_) => None,
        };
        self.finish_goal_turn(end, error).await;
        // A turn above the speculation share leaves a pending preparation; the
        // guard's release (after this function) is the only point that runs it.
        if matches!(&result, Ok(outcome) if outcome.reason != "aborted") {
            self.request_speculation();
        }
        let count = self.history().len();
        let event = match result {
            Ok(outcome) => AgentEvent::TurnEnd {
                reason: outcome.reason.into(),
                items: count,
            },
            Err(e) => AgentEvent::Error {
                message: e,
                items: count,
            },
        };
        self.emit(event);
    }

    /// Pushes an event to the front end (the command layer also needs this for
    /// its panic fallback).
    pub fn emit(&self, event: AgentEvent) {
        // The remote bus comes first: the phone has no Tauri event loop, and a
        // headless test session (`app: None`) still has to be observable.
        self.events.publish(&self.id, event.clone());
        let Some(app) = &self.app else {
            return;
        };
        let payload = serde_json::json!({
            "sessionId": self.id,
            "event": event,
        });
        let _ = app.emit("agent-event", payload);
    }
}
