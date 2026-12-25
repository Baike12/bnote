//! Built-in tools: file access, URL reading, skills, glob/grep.
//!
//! Session-owned tools (bash, todo, task) live on the session; everything that
//! only needs the shared context runs here. `bash` moved to `shell.rs` for the
//! persistent-cwd execution model; the session's `execute_tool_shared` routes to it.

use crate::commands::normalize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::SystemTime;

use super::file_state::{FileState, FileStateCache};
use super::shell::ShellCwd;
use super::types::{DiffRow, DiffStats, InlineImage};

/// The Read tool's output cap, in bytes of formatted text (~40k ASCII
/// characters). Long files are Read in ranges.
const MAX_RESULT_BYTES: usize = 40_000;

/// WebFetch reads at most this much of a response body. Docs pages are well
/// under it; a binary or an endless stream stops here instead of filling
/// memory.
const MAX_FETCH_BYTES: usize = 2 * 1024 * 1024;

/// Edit/Write read the whole file to preserve its encoding and line endings;
/// the cap keeps a multi-GB path from being buffered and edited by accident.
const MAX_TEXT_FILE_BYTES: u64 = 1024 * 1024 * 1024;

/// One image attachment limit lives in `read` (input cap, send budget and
/// downscale rules all sit together in the image path).

/// Tool execution result. Text tools only carry `text`; a rich-output tool may
/// attach images, which the session writes into ToolResult.images: a rendered
/// preview screenshot (preview_html) or a file the agent looked at (Read).
/// `diff` is display-only: the applied line diff of a Write/Edit, kept out of
/// the model content and shown in the transcript's diff card.
pub struct ToolOutput {
    pub ok: bool,
    pub text: String,
    pub images: Vec<InlineImage>,
    pub diff: Vec<DiffRow>,
    /// Exact totals of the full applied diff; display rows are capped.
    pub diff_stats: Option<DiffStats>,
}

impl ToolOutput {
    pub fn text(ok: bool, text: impl Into<String>) -> Self {
        Self {
            ok,
            text: text.into(),
            images: Vec::new(),
            diff: Vec::new(),
            diff_stats: None,
        }
    }
}

pub struct ToolContext {
    pub vault: Option<PathBuf>,
    pub data_dir: PathBuf,
    /// The study-mode content the session was opened with.
    pub study_content: Arc<std::sync::RwLock<Option<StudyContent>>>,
    pub abort: Arc<super::cancel::Abort>,
    /// In creation mode preview_html has to push a "preview updated" event to the
    /// front end; the test environment has no AppHandle, and with None the
    /// preview degrades to writing the file only.
    pub app: Option<tauri::AppHandle>,
    /// Version counter of the preview_html snapshot on disk (the file name carries
    /// the version, so the child webview swaps the URL and bypasses the browser
    /// cache for a same-named file://).
    pub preview_seq: std::sync::atomic::AtomicU64,
    /// Working directory of a coding session (the code project root). Relative
    /// tool paths anchor here first; writes are confined to it as well.
    pub workdir: Option<PathBuf>,
    /// The bash tool's persistent working directory (one per session).
    pub shell: Arc<ShellCwd>,
    /// Every background execution of this conversation (shell commands,
    /// subagents, terminals). A subagent shares its parent's registry.
    pub jobs: Arc<super::jobs::JobRegistry>,
    /// The integrated terminal of the code pane. `None` in headless sessions
    /// (a subagent has no window to show a terminal in).
    pub terminals: Option<Arc<crate::term::TermManager>>,
    /// Files this session read since the last request. The session uses them to
    /// load nested instruction files (`nested_memory`), the way CC does.
    pub read_paths: std::sync::Mutex<Vec<PathBuf>>,
    /// What the model has read in this session: path → (mtime, range). Write
    /// and Edit gate on it; Read records into it. Session-owned, never shared
    /// between a parent and its subagents — a child that was spawned without
    /// the parent's transcript has not seen those tool results either.
    pub files: Arc<FileStateCache>,
    /// The current model accepts images (the catalog's per-model flag). Read
    /// refuses to attach an image to a model that cannot see it; the session
    /// updates this on a model switch.
    pub vision: AtomicBool,
    /// Extra writable roots from `settings.permissions.additionalDirectories`.
    pub extra_roots: Vec<PathBuf>,
    /// The invest session's scope (`stock:600519` / `sector:801010`). The
    /// `read_skill` tool reads ONLY this scope's skill through
    /// `invest::skill::read` — scope isolation lives in the model, not in the
    /// prompt: the tool has no path parameter to misuse.
    pub invest_scope: Option<String>,
    /// The invest database handle the research tools read. Only invest
    /// sessions carry one; a subagent inherits its parent's handle.
    pub invest_db: Option<crate::invest::db::Db>,
    /// The session's evidence store (`e1`, `e2`, ...): invest tools record their
    /// answers here so the model cites `[eN]` and the transcript builds the
    /// source list. Shared with subagents so ids stay unique per conversation.
    pub invest_evidence: Option<crate::invest::evidence::SharedEvidence>,
    /// The Longbridge data source (resident `longbridge serve` + live cache).
    /// Only invest sessions carry it; a subagent inherits its parent's handle.
    pub longbridge: Option<Arc<crate::invest::longbridge::LongbridgeService>>,
    /// Per-session Computer Use grants and snapshot frames. `None` for
    /// subagents: computer control is never inherited by a child agent.
    pub computer_use: Option<Arc<crate::computer_use::SessionState>>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StudyContent {
    Pdf { path: String, title: String },
    Url { url: String, title: String },
}

impl ToolContext {
    /// Records a successful read; the session turns these into nested
    /// instruction-file attachments on the next request.
    pub fn note_read(&self, path: &Path) {
        if let Ok(mut paths) = self.read_paths.lock() {
            if !paths.iter().any(|p| p == path) {
                paths.push(path.to_path_buf());
            }
        }
    }

    /// Drains the read paths recorded since the last call.
    pub fn take_read_paths(&self) -> Vec<PathBuf> {
        self.read_paths
            .lock()
            .map(|mut paths| std::mem::take(&mut *paths))
            .unwrap_or_default()
    }

    /// Cache key for a file: symlinked spellings of the same file share one
    /// entry. A path that does not exist yet keeps its lexical form; Write
    /// records it only after the file exists.
    fn cache_key(path: &Path) -> PathBuf {
        path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
    }

    /// The write gate shared by Write and Edit, mirroring Claude Code: an
    /// existing file must have been Read (or written) in this session and must
    /// not have changed on disk since. A range Read counts — only an unread
    /// file or a partial view (a truncated compaction restore) is refused.
    /// When only the mtime moved while the bytes stayed identical (a touch or
    /// an equivalent formatter rewrite) the recorded fingerprint lets the
    /// write proceed. `Ok(None)` means the file does not exist; creating it
    /// needs no prior Read.
    ///
    /// Bash writes are covered without a hook: the next Write/Edit compares
    /// the disk content and mtime against the recorded state and refuses.
    async fn writable_file(&self, path: &Path) -> Result<Option<DiskFile>, String> {
        let meta = match tokio::fs::metadata(path).await {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("cannot stat {}: {e}", path.display())),
        };
        if meta.len() > MAX_TEXT_FILE_BYTES {
            return Err(format!(
                "{} is too large to edit ({} bytes; the limit is {} GiB)",
                path.display(),
                meta.len(),
                MAX_TEXT_FILE_BYTES / (1024 * 1024 * 1024)
            ));
        }
        let mtime = meta
            .modified()
            .map_err(|e| format!("cannot read the mtime of {}: {e}", path.display()))?;
        let key = Self::cache_key(path);
        let Some(state) = self.files.get(&key).filter(|s| !s.partial_view) else {
            return Err(format!(
                "{} has not been read with the Read tool in this session: Read it before writing (viewing it through Bash — cat, sed, grep — does not count)",
                path.display()
            ));
        };
        let bytes = tokio::fs::read(path)
            .await
            .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        if mtime != state.mtime {
            let unchanged = state
                .whole_sha256
                .is_some_and(|expected| sha256(&bytes) == expected);
            if unchanged {
                self.files.record(&key, FileState { mtime, ..state });
            } else {
                return Err(format!(
                    "{} changed on disk after it was read (by the user, a formatter, or a shell command): Read it again before writing",
                    path.display()
                ));
            }
        }
        Ok(Some(DiskFile { mtime, bytes }))
    }

    /// Records a file the tool just wrote, so the next Write/Edit needs no new
    /// Read and a following Read re-sends the new content instead of a stub.
    /// The entry carries no range (like Claude Code's Write/Edit entries), so
    /// `covers` never matches it.
    ///
    /// A failed stat is ignored on purpose: the write already succeeded, and
    /// dropping the record only forces the model to Read again (the safe
    /// direction). Returning an error here would report a false write failure.
    async fn note_written(&self, path: &Path, sha256: [u8; 32]) {
        if let Ok(meta) = tokio::fs::metadata(path).await {
            if let Ok(mtime) = meta.modified() {
                self.files.record(
                    &Self::cache_key(path),
                    FileState {
                        mtime,
                        offset: None,
                        limit: None,
                        partial_view: false,
                        whole_sha256: Some(sha256),
                    },
                );
            }
        }
    }

    /// Resolves a tool-supplied path: `~` expands to the user's home (the
    /// instructions and the invest prompt address the machine-level home that
    /// way); absolute paths pass through; relative paths anchor at the working
    /// directory (coding sessions: the project root) and fall back to the
    /// vault. Writing is confined to these roots (see ensure_confined).
    fn resolve(&self, path: &str) -> Result<PathBuf, String> {
        let expanded;
        let path = if let Some(rest) = path.strip_prefix("~/") {
            expanded = crate::agent::home::user_home().join(rest);
            expanded.to_str().unwrap_or(path)
        } else if path == "~" {
            expanded = crate::agent::home::user_home();
            expanded.to_str().unwrap_or(path)
        } else {
            path
        };
        let p = Path::new(path);
        if p.is_absolute() {
            return Ok(normalize(p));
        }
        if let Some(workdir) = &self.workdir {
            return Ok(normalize(&workdir.join(path)));
        }
        let vault = self
            .vault
            .as_ref()
            .ok_or_else(|| "NO_VAULT: no vault is open".to_string())?;
        Ok(normalize(&vault.join(path)))
    }

    /// The directory relative paths and `list_files`/`glob`/`grep` anchor at.
    fn root(&self) -> Result<PathBuf, String> {
        if let Some(workdir) = &self.workdir {
            return Ok(workdir.clone());
        }
        self.vault
            .clone()
            .ok_or_else(|| "NO_VAULT: no vault is open".to_string())
    }

    /// Writes are confined to the working directory (the code project for a
    /// coding session) or the vault, plus the agent home (memory,
    /// skills, plans) and the system temp directories. The vault is *not*
    /// writable from a coding session: the repository and the notebook are
    /// unrelated stores.
    ///
    /// `mode` is the session's permission mode, and it is the outer gate:
    /// `full` ("完全访问") means no path boundary at all — a boundary here would
    /// veto a write the user already granted, which is how every `/tmp` write
    /// failed in full mode.
    fn ensure_confined(&self, path: &Path, mode: super::permissions::Mode) -> Result<(), String> {
        if mode == super::permissions::Mode::Full {
            return Ok(());
        }
        // A path that does not exist yet (a new file) resolves through its
        // deepest existing ancestor: comparing the raw lexical form against
        // the canonicalized roots fails on symlinked parents (/var →
        // /private/var on macOS) and would forbid every legitimate new file.
        let checked = match path.canonicalize() {
            Ok(p) => p,
            Err(_) => {
                let name = path.file_name().ok_or_else(|| {
                    format!(
                        "FORBIDDEN: path is outside the writable roots: {}",
                        path.display()
                    )
                })?;
                let mut dir = path.parent();
                loop {
                    match dir {
                        Some(d) => match d.canonicalize() {
                            Ok(base) => break base.join(name),
                            Err(_) => dir = d.parent(),
                        },
                        None => {
                            return Err(format!(
                                "FORBIDDEN: path is outside the writable roots: {}",
                                path.display()
                            ));
                        }
                    }
                }
            }
        };
        let mut roots: Vec<PathBuf> = Vec::new();
        match &self.workdir {
            Some(workdir) => roots.push(workdir.clone()),
            None => {
                if let Some(vault) = &self.vault {
                    roots.push(vault.clone());
                }
            }
        }
        roots.push(super::home::home_dir());
        // Scratch space is always writable: a temporary artifact is not a
        // file the user has to approve, and the tools' own caches land here
        // too. `/tmp` is added next to `temp_dir()` because on macOS they are
        // different trees (`$TMPDIR` is `/var/folders/…`, `/tmp` is
        // `/private/tmp`), and the model writes the one it knows.
        roots.push(std::env::temp_dir());
        roots.push(PathBuf::from("/tmp"));
        roots.extend(self.extra_roots.iter().cloned());
        let roots = roots
            .iter()
            .map(|r| r.canonicalize().unwrap_or_else(|_| r.clone()));
        for root in roots {
            if checked.starts_with(root) {
                return Ok(());
            }
        }
        Err(format!(
            "FORBIDDEN: path is outside the writable roots: {}",
            path.display()
        ))
    }
}

/// Legacy snake_case names map onto their Claude Code names so restored
/// transcripts and hand-written settings keep dispatching after the rename.
/// Unknown names (MCP) pass through unchanged.
pub fn canonical(name: &str) -> &str {
    match name {
        "read_file" => "Read",
        "write_file" => "Write",
        "edit_file" => "Edit",
        "list_files" => "LS",
        "glob" => "Glob",
        "grep" => "Grep",
        "bash" => "Bash",
        "bash_output" => "TaskOutput",
        "bash_kill" => "TaskStop",
        "terminal" => "Terminal",
        "todo" => "TodoWrite",
        "todo_read" => "TodoRead",
        "task" => "Agent",
        "send_message" => "SendMessage",
        "ask_user_question" => "AskUserQuestion",
        "read_url" => "WebFetch",
        "skill" => "Skill",
        "computer" | "computer_use" => "Computer",
        _ => name,
    }
}

mod edit_match;
mod execute;
mod file_io;
mod invest;
mod invest_live;
mod pdf;
pub(crate) mod read;
mod schemas;
#[cfg(test)]
mod tests;
mod web;

use edit_match::*;
use file_io::*;
use pdf::read_pdf;

/// An existing file loaded by the write gate: the raw bytes are needed to
/// keep the encoding and line endings and to snapshot the old version.
pub(super) struct DiskFile {
    pub mtime: SystemTime,
    pub bytes: Vec<u8>,
}

pub use execute::execute;
pub use schemas::{is_concurrency_safe, tool_schemas};
