//! Integrated terminals as the session's tool and TaskOutput see them.

use super::*;

impl Session {
    /// The terminal tool: open/list/read/write/close the integrated terminals.
    /// Terminals the model opens are jobs (`t<id>`) and notify the session when
    /// they exit; user terminals are readable but not writable here.
    pub(super) async fn run_terminal(&self, input: &Value) -> ToolOutput {
        let Some(terminals) = &self.ctx.terminals else {
            return ToolOutput::text(
                false,
                tool_use_error("the integrated terminal is unavailable in this session"),
            );
        };
        let action = input["action"].as_str().unwrap_or("list");
        match action {
            "open" => {
                let Some(app) = &self.ctx.app else {
                    return ToolOutput::text(
                        false,
                        tool_use_error("the integrated terminal needs a window"),
                    );
                };
                let root = input["cwd"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(std::path::PathBuf::from)
                    .unwrap_or_else(|| self.default_dir());
                let cols = input["cols"].as_u64().unwrap_or(120) as u16;
                let rows = input["rows"].as_u64().unwrap_or(30) as u16;
                let owner = self.id.clone();
                match terminals.open(
                    app,
                    &root.to_string_lossy(),
                    cols,
                    rows,
                    Some(owner.clone()),
                ) {
                    Ok(reply) => {
                        let weak = self
                            .self_ref
                            .lock()
                            .ok()
                            .and_then(|g| g.clone())
                            .unwrap_or_default();
                        let job_id = format!("t{}", reply.term_id);
                        if let Err(e) = terminals.attach_wake(
                            reply.term_id,
                            Arc::new(move |term_id, exit_code| {
                                if let Some(session) = weak.upgrade() {
                                    session.on_terminal_exit(term_id, exit_code);
                                }
                            }),
                        ) {
                            // The shell exited (or was closed) between spawn and
                            // attach: the tool still reports the open terminal,
                            // and a reader sees it as exited.
                            eprintln!("[agent] attach_wake t{}: {e}", reply.term_id);
                        }
                        // The UI opens a tab for the terminal the agent made,
                        // so the user can watch and type into it.
                        let payload = serde_json::json!({
                            "termId": reply.term_id,
                            "title": reply.title,
                            "owner": owner,
                        });
                        let _ = app.emit("term-created", payload);
                        self.emit_jobs();
                        ToolOutput::text(
                            true,
                            format!(
                                "terminal {} opened ({}) in {}\nRead it with TaskOutput(task_id: \"{}\"), send input with Terminal(action: \"write\", term_id: {}) and close it with TaskStop(task_id: \"{}\"). It wakes this session when the shell exits.",
                                job_id,
                                reply.title,
                                root.display(),
                                job_id,
                                reply.term_id,
                                job_id
                            ),
                        )
                    }
                    Err(e) => ToolOutput::text(false, tool_use_error(e)),
                }
            }
            "list" => {
                let mut out = String::new();
                for info in terminals.list() {
                    out.push_str(&format!(
                        "t{} [{}] {}  {} bytes  {}\n",
                        info.id,
                        if info.running { "running" } else { "exited" },
                        info.title,
                        info.total_bytes,
                        info.cwd
                    ));
                }
                if out.is_empty() {
                    out.push_str("(no terminals open)");
                }
                ToolOutput::text(true, out.trim_end().to_string())
            }
            "read" => {
                let Some(term_id) = input["term_id"].as_u64() else {
                    return ToolOutput::text(false, tool_use_error("term_id is required"));
                };
                let since = input["since"].as_u64();
                let block = input["block"].as_bool().unwrap_or(false);
                let needle = input["wait_for"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let timeout = std::time::Duration::from_secs(
                    input["timeout"].as_u64().unwrap_or(30).clamp(1, 300),
                );
                let mut cut_short = false;
                if block {
                    tokio::select! {
                        _ = terminals.wait_until(term_id, since, needle, timeout) => {}
                        _ = self.wait_input_boundary() => cut_short = true,
                    }
                }
                match terminals.read_page(term_id, since.unwrap_or(0), 20_000) {
                    Ok((text, mark)) => {
                        let note = if cut_short {
                            "\n(wait cut short by a new user message; showing the current output)"
                        } else {
                            ""
                        };
                        ToolOutput::text(
                            true,
                            format!(
                                "t{} [{}]\n{}\n(cursor: {}){}",
                                term_id,
                                if terminals.is_running(term_id) {
                                    "running"
                                } else {
                                    "exited"
                                },
                                text,
                                mark,
                                note
                            ),
                        )
                    }
                    Err(e) => ToolOutput::text(false, tool_use_error(e)),
                }
            }
            "write" => {
                let Some(term_id) = input["term_id"].as_u64() else {
                    return ToolOutput::text(false, tool_use_error("term_id is required"));
                };
                let Some(text) = input["input"].as_str() else {
                    return ToolOutput::text(false, tool_use_error("input is required"));
                };
                if terminals.owner(term_id).as_deref() != Some(self.id.as_str()) {
                    return ToolOutput::text(
                        false,
                        tool_use_error("that terminal was opened by the user; it is read-only"),
                    );
                }
                let mut bytes = text.as_bytes().to_vec();
                if input["newline"].as_bool().unwrap_or(true) {
                    bytes.push(b'\n');
                }
                match terminals.write(term_id, &bytes) {
                    Ok(()) => ToolOutput::text(true, format!("input sent to t{term_id}")),
                    Err(e) => ToolOutput::text(false, tool_use_error(e)),
                }
            }
            "close" => {
                let Some(term_id) = input["term_id"].as_u64() else {
                    return ToolOutput::text(false, tool_use_error("term_id is required"));
                };
                let closed = terminals.close_quiet(term_id);
                self.emit_jobs();
                ToolOutput::text(true, format!("terminal t{term_id} closed: {closed}"))
            }
            other => ToolOutput::text(
                false,
                tool_use_error(format!("unknown terminal action: {other}")),
            ),
        }
    }

    /// Reads a terminal job (`t<id>`) for `TaskOutput`.
    pub(super) async fn read_terminal(
        &self,
        id: &str,
        since: Option<u64>,
        block: bool,
        needle: Option<&str>,
        timeout: std::time::Duration,
    ) -> Option<String> {
        let term_id = terminal_id_of(id)?;
        let terminals = self.ctx.terminals.as_ref()?;
        let mut cut_short = false;
        if block {
            tokio::select! {
                _ = terminals.wait_until(term_id, since, needle, timeout) => {}
                _ = self.wait_input_boundary() => cut_short = true,
            }
        }
        let (text, mark) = terminals
            .read_page(term_id, since.unwrap_or(0), 20_000)
            .ok()?;
        let note = if cut_short {
            "\n(wait cut short by a new user message; showing the current output)"
        } else {
            ""
        };
        Some(format!(
            "{} [terminal {}]\n{}\n(cursor: {}){}",
            id,
            if terminals.is_running(term_id) {
                "running"
            } else {
                "exited"
            },
            text,
            mark,
            note
        ))
    }
}

/// The numeric id of a terminal task (`t<id>`).
pub(super) fn terminal_id_of(id: &str) -> Option<u64> {
    id.strip_prefix('t')?.parse::<u64>().ok()
}
