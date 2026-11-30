//! Agent session: conversation state + the tool-call turn loop.
//!
//! A session is shaped by its [`AgentDefinition`]: the definition decides the
//! system prompt (through the assembly pipeline in `prompt.rs`), the tool
//! surface, compaction and subagent policy. Study, creative and coding only
//! choose an id from `<vault>/.bnote/agents/<id>/`; there is no per-mode
//! prompt builder left.
//!
//! The loop follows Claude Code's contract (see `query.ts` there):
//! `needsFollowUp` (a tool_use block arrived) is the only natural exit; the
//! next request is `history ++ assistants ++ tool_results`; independent tools
//! run in parallel; every tool_use gets exactly one tool_result.

use super::defs::AgentDefinition;
use super::defs::DEFAULT_TOOLS as DEFAULT_TOOLS_ITER;
use super::jobs::{self, Job, JobKind, JobStatus};
use super::mcp::McpManager;
use super::permissions::{self, Decision};
use super::prompt::{assemble, AssembleInput};
use super::provider::{Provider, TurnOptions, ABORTED};
use super::request_log::RequestLog;
use super::results::ResultStore;
use super::schema;
use super::shell::{self, ShellCwd, DEFAULT_TIMEOUT_SECS};
use super::tasks::TaskList;
use super::todo::{self, TodoItem};
use super::tools::{ToolContext, ToolOutput};
use super::types::{AgentEvent, ChatItem, Content, InlineImage, ToolDef, UsageTotals};
use crate::remote::events::SessionEventBus;
use crate::remote::Origin;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};
use tauri::Emitter;
use tokio::sync::oneshot;

/// CC's fork child cap (forkSubagent.ts): the only budget that exists without
/// a caller asking for one. Ordinary turns and subagents run unbounded.
const FORK_MAX_TURNS: u32 = 200;
/// Ceiling auto-compact failure tolerance (CC's circuit breaker).
const MAX_COMPACT_FAILURES: u32 = 3;
/// The ceiling the loop raises to once when the model hits `max_tokens`.
const ESCALATED_MAX_TOKENS: u32 = 64_000;

/// The ceiling to retry at after an output cut: the fixed escalation value,
/// never below the ceiling the user configured (raising a lower configured
/// value is the point; lowering a higher one would truncate even earlier).
fn escalated_ceiling(configured: u32) -> u32 {
    ESCALATED_MAX_TOKENS.max(configured)
}

/// Whether an explicit turn budget is used up. CC's check is `nextTurnCount >
/// maxTurns` with its counter starting at 1; here the counter already holds the
/// number of completed tool rounds, so `>=` is the same rule. 0 = no budget.
fn turn_budget_reached(max_turns: u32, turn_count: u32) -> bool {
    max_turns > 0 && turn_count >= max_turns
}

/// A child's turn budget: a definition that sets one keeps it, a fork gets
/// CC's 200, every other child is unbounded (CC's built-in agents set no
/// `maxTurns`).
fn child_turn_budget(defined: u32, fork: bool) -> u32 {
    if defined > 0 {
        defined
    } else if fork {
        FORK_MAX_TURNS
    } else {
        0
    }
}
/// How many "resume" messages the loop injects after the escalation.
const MAX_OUTPUT_TOKENS_RECOVERY: u32 = 3;
/// How often a `pause_turn` may resume the same turn (Anthropic long turns).
const MAX_PAUSE_RESUMES: u32 = 3;
/// Concurrent tools per batch (CC's CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY).
const MAX_TOOL_CONCURRENCY: usize = 10;

/// The composer's context card data: rough per-part context sizes. Serialized
/// camelCase to the front end.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextBreakdown {
    pub system: u64,
    pub tools: u64,
    pub mcp_tools: u64,
    pub messages: u64,
}

use super::compact::{
    estimate_tokens, is_user_prompt, prune_old_results, split_before_last_round, trim_oldest_round,
    KEEP_RECENT_RESULTS, MAX_SUMMARY_RETRIES,
};

/// Session shape: which definition id seeds it. The definition itself lives
/// in `Session::def`, loaded from the vault's agent directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionMode {
    Study,
    Creative,
    Coding,
    Invest,
}

impl From<SessionMode> for super::home::AgentMode {
    fn from(mode: SessionMode) -> Self {
        match mode {
            SessionMode::Study => super::home::AgentMode::Study,
            SessionMode::Creative => super::home::AgentMode::Creative,
            SessionMode::Coding => super::home::AgentMode::Coding,
            SessionMode::Invest => super::home::AgentMode::Invest,
        }
    }
}

impl SessionMode {
    pub fn reads_project(self) -> bool {
        super::home::AgentMode::from(self).reads_project()
    }

    pub fn definition_id(self) -> &'static str {
        match self {
            SessionMode::Study => "study",
            SessionMode::Creative => "creative",
            SessionMode::Coding => "coding",
            SessionMode::Invest => "invest",
        }
    }

    pub fn parse(s: Option<&str>) -> Result<SessionMode, String> {
        match s {
            None | Some("") | Some("study") => Ok(SessionMode::Study),
            Some("creative") => Ok(SessionMode::Creative),
            Some("coding") => Ok(SessionMode::Coding),
            Some("invest") => Ok(SessionMode::Invest),
            other => Err(format!("INVALID_MODE: 未知的会话模式 {other:?}")),
        }
    }
}

/// Why a turn ended. Mirrors CC's `Terminal.reason`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnOutcome {
    pub reason: &'static str,
}

impl TurnOutcome {
    fn new(reason: &'static str) -> Self {
        TurnOutcome { reason }
    }
}

/// What the user answered in the approval dialog.
pub struct PermissionAnswer {
    pub allow: bool,
    /// The optional note typed next to "reject".
    pub feedback: Option<String>,
}

/// The attachment state of one session: what changed since the last request.
#[derive(Default)]
struct AttachmentState {
    /// The date the model was last told about (a new day injects a reminder).
    date: Option<String>,
    /// Files written by tools since the last request.
    changed: Vec<String>,
}

pub struct Session {
    pub id: String,
    pub mode: SessionMode,
    /// The mode's configuration root (`<vault>/.bnote/agents/<mode>` or the
    /// `agent_roots` override): settings, AGENTS.md, skills and output styles
    /// are read from here. Fixed when the session starts, like the model
    /// snapshot.
    pub mode_root: Option<std::path::PathBuf>,
    pub def: Arc<AgentDefinition>,
    pub items: Mutex<Vec<ChatItem>>,
    /// Where the last real user prompt starts in `items`: the rewind anchor of
    /// "edit and resend" (everything from there on is the turn that gets
    /// thrown away).
    ///
    /// A prompt is not recognisable by shape — the loop injects its own user
    /// messages (`<system-reminder>` attachments, wakeups, tool results) right
    /// after it — so the index is recorded when the prompt enters the history
    /// instead of being guessed from the content. A seeded history (restore /
    /// fork) derives it once from the record shape, see `seed_history`.
    last_prompt: Mutex<Option<usize>>,
    /// Assembled system prompt, assembled once when the session starts.
    ///
    /// It is never re-assembled: it is the front of every request, and the
    /// provider's prefix cache is linear (`cache_read` measured on DeepSeek:
    /// re-using a prefix scores 82%, changing one byte inside the system
    /// prompt drops to 16% of the request — tools and the whole conversation
    /// included). Anything volatile therefore belongs in the conversation
    /// (`take_attachments`), never here.
    pub system_prompt: RwLock<String>,
    /// The opening `<system-reminder>` of the conversation (instructions,
    /// memory index, skills), assembled on first use and then frozen for the
    /// same reason: it sits before every message, so re-reading a file into it
    /// would reset the cached prefix mid-conversation.
    context_message: Mutex<Option<String>>,
    /// Snapshot fields of the assembly environment (current note / MCP list do
    /// not change mid-session — the same convention as the model snapshot).
    pub vault_name: String,
    pub current_note: Option<String>,
    pub mcp_names: Vec<String>,
    pub ctx: Arc<ToolContext>,
    pub skills: Arc<super::skills::SkillRegistry>,
    /// The resolved output style; re-resolved on every request so editing a
    /// style file or the setting takes effect on the next message.
    pub output_style: Mutex<super::output_style::OutputStyle>,
    pub mcp: Arc<McpManager>,
    /// The model this session requests with. Swappable: the composer changes
    /// the model or the thinking level of an open session and the next round
    /// picks it up. A request in flight holds its own `Arc`, so a swap never
    /// changes the provider under a running stream.
    provider: RwLock<Arc<Provider>>,
    /// The catalog selection `provider` was built from: the panel shows it and
    /// the session record writes it, so a restore starts from the same model.
    pub selection: Mutex<super::models::ModelSelection>,
    /// The turn state machine: "a turn is running" and the notices waiting for
    /// the next turn share one lock. A completion that lands in the final
    /// instant of a turn is handed to a wake turn atomically instead of
    /// sitting in a queue nobody drains.
    pub run: Arc<RunState>,
    pub seq: Arc<AtomicU64>,
    /// Remote-clients' event stream. A child session shares its root's bus, so
    /// one conversation is one ordered sequence; `event.session_id` still names
    /// the child that produced each event.
    pub events: Arc<SessionEventBus>,
    /// Who writes this conversation's transcript. Local sessions are written by
    /// the desktop frontend; a phone send flips it to `Remote` and the backend
    /// recorder becomes the only writer (never both).
    origin: Mutex<Origin>,
    /// `None` in headless tests: there is no window to emit to, and the loop
    /// must run without one (the same convention as `ToolContext.app`).
    pub app: Option<tauri::AppHandle>,
    /// Model context window (from the selected model): auto-compact measures
    /// usage.input against it. Follows a model swap.
    context_window: AtomicU64,
    /// Latest reported usage; the auto-compact trigger input.
    pub last_usage: Mutex<Option<super::types::TokenUsage>>,
    /// Token totals over every main-turn request of this session: the source of
    /// the displayed cache hit rate (one cold request must not speak for the
    /// session). Compaction summaries and other sidecar calls stay out.
    usage_totals: Mutex<UsageTotals>,
    /// The todo tool's list (single writer: the todo tool on this session).
    pub todos: Mutex<Vec<TodoItem>>,
    /// Where the list is persisted (`<agent home>/todos/<list id>.json`): the
    /// session loads it at construction and writes it after every TodoWrite, so
    /// a restored session shows the same plan it was working through.
    todos_path: std::path::PathBuf,
    /// The v2 task list (task_create / task_update / …).
    pub tasks: Mutex<TaskList>,
    /// The persisted task list this session owns (subagents share the parent's).
    pub task_list_id: String,
    /// Closeable tool approvals: request id → channel back to the loop.
    pub pending_permissions: Mutex<HashMap<String, oneshot::Sender<PermissionAnswer>>>,
    /// Closeable `ask_user_question` waits.
    pub pending_questions: Mutex<HashMap<String, oneshot::Sender<String>>>,
    /// Oversized tool results are persisted here instead of truncated.
    pub results: ResultStore,
    /// Consecutive auto-compact failures (CC's circuit breaker).
    compact_failures: AtomicU32,
    /// Set by the overflow ladder: evict old tool results from every request
    /// even below the eviction share, because the provider already refused
    /// one. Cleared once a compaction succeeds, so the request goes back to
    /// the normal projection.
    force_evict: AtomicBool,
    /// Attachments (date change, changed files) since the last request.
    attachments: Mutex<AttachmentState>,
    /// The debug switch (`agent.json` logRequests): record every model request
    /// of this conversation. Sessions inherit the value at creation; a settings
    /// save pushes a later change into the sessions already open.
    log_requests: AtomicBool,
    /// The conversation key the record file is named after: the transcript
    /// record id, so a restored conversation appends to the same file.
    log_key: String,
    /// Opened on first use while `log_requests` is on. A subagent shares its
    /// parent's recorder, so one conversation stays one file.
    request_log: Mutex<Option<Arc<RequestLog>>>,
    /// Set for subagents whose definition is read-only: `.bnote/AGENTS.md` is
    /// omitted from their context (CC's `omitClaudeMd`).
    pub omit_user_instructions: bool,
    /// Layered settings, reloaded before every model request so an edit to
    /// `settings.json` (permissions, hooks, excludes) applies without a new
    /// session.
    pub settings: Mutex<Arc<super::settings::Settings>>,
    /// Instruction files already in the context; a nested read only adds new
    /// ones, never duplicates.
    loaded_instructions: Mutex<std::collections::HashSet<std::path::PathBuf>>,
    /// Extra context returned by hooks; drained into the next request's
    /// reminders (after the tool results, where the API allows a user message).
    hook_context: Mutex<Vec<String>>,
    /// The composer's permission mode (confirm / auto / full / plan).
    permission_mode: Mutex<permissions::Mode>,
    /// The mode to return to when leaving plan mode (set by EnterPlanMode /
    /// by the shield menu selecting "plan").
    plan_previous: Mutex<Option<permissions::Mode>>,
    /// Subagents this session spawned, kept after they finish so
    /// `send_message` can continue them (CC/ZCode's agent registry).
    pub children: Mutex<HashMap<String, Arc<Session>>>,
    /// The ceiling on concurrently running children (settings → 子代理并发).
    /// Owned by the parent: a child never admits children of its own.
    pub agent_gate: Arc<super::concurrency::AgentGate>,
    /// Set on a subagent: the session that spawned it.
    parent_id: Option<String>,
    /// Set on a subagent: the session that spawned it, for the approval relay.
    /// A child lives outside the app's session registry, so the panel cannot
    /// answer its `ask` prompts by session id; `ask_permission` parks the wait
    /// on the parent and emits the request there instead.
    parent_ref: Mutex<Option<Weak<Session>>>,
    /// Where this subagent's transcript is persisted; `None` for the main
    /// session (its record lives with the material).
    agent_dir: Option<std::path::PathBuf>,
    /// Weak self-reference, set right after the session enters its `Arc` (the
    /// background-task completion callback needs to reach the session without
    /// an `Arc` cycle through the registry it owns).
    pub self_ref: Mutex<Option<Weak<Session>>>,
}

/// One erased tool-call. `Box<dyn Future + Send>` is the type-level firewall:
/// whatever the dispatcher awaits stays inside the box, so the loop's future
/// never grows by the subagent machinery.
type BoxTool<'a> = std::pin::Pin<Box<dyn std::future::Future<Output = ToolOutput> + Send + 'a>>;

trait ToolDispatch: Sync {
    fn call<'a>(&'a self, id: &'a str, name: &'a str, input: &'a Value) -> BoxTool<'a>;
}

/// The main session's dispatcher: it owns the subagent spawn.
struct ParentDispatch<'s>(&'s Session);

impl<'s> ToolDispatch for ParentDispatch<'s> {
    fn call<'a>(&'a self, id: &'a str, name: &'a str, input: &'a Value) -> BoxTool<'a> {
        Box::pin(async move {
            match super::tools::canonical(name) {
                "Agent" => return self.0.run_subagent(id, input).await,
                "SendMessage" => return self.0.run_send_message(id, input).await,
                _ => {}
            }
            self.0.execute_tool_shared(name, input).await
        })
    }
}

/// The subagent's dispatcher: no `task` branch, neither in behavior nor in the
/// future's type.
struct SubDispatch<'s>(&'s Session);

impl<'s> ToolDispatch for SubDispatch<'s> {
    fn call<'a>(&'a self, _id: &'a str, name: &'a str, input: &'a Value) -> BoxTool<'a> {
        Box::pin(async move {
            if matches!(super::tools::canonical(name), "Agent" | "SendMessage") {
                return ToolOutput::text(
                    false,
                    tool_use_error("子代理不能派生子代理,也不能给别的 agent 发消息"),
                );
            }
            self.0.execute_tool_shared(name, input).await
        })
    }
}

/// Guard for `running`: created on entry to `send`, and it puts the session back
/// into a sendable state when the scope ends (normal return / error / panic).
///
/// The turn state machine of one session.
///
/// One lock owns the running flag and the queue of notices. Every transition
/// goes through it, so the release at the end of a turn and a completion that
/// arrives at that exact instant cannot disagree: either the completion is
/// queued and the release hands it to a wake turn, or the release saw an empty
/// queue and the completion claims the turn itself. The old separate
/// `AtomicBool` + `Vec` pair had a window between the final drain and the
/// guard drop where a completion was queued and nobody ever ran it — the
/// session stayed idle until the user typed again.
pub struct RunState {
    inner: Mutex<RunInner>,
}

#[derive(Default)]
struct RunInner {
    running: bool,
    pending: Vec<String>,
    /// A finished subagent ignores its leftover job completions instead of
    /// starting a wake turn nobody reads; `try_claim` (SendMessage) unmutes it.
    muted: bool,
}

impl RunState {
    pub fn new() -> Arc<RunState> {
        Arc::new(RunState {
            inner: Mutex::new(RunInner::default()),
        })
    }

    pub fn is_running(&self) -> bool {
        self.inner.lock().map(|g| g.running).unwrap_or(false)
    }

    /// Claims the turn when idle.
    pub fn try_claim(&self) -> bool {
        let Ok(mut g) = self.inner.lock() else {
            return false;
        };
        if g.running {
            false
        } else {
            g.running = true;
            g.muted = false;
            true
        }
    }

    /// Queues a notice for a running turn. When idle, claims the turn and
    /// returns the notice to run now.
    pub fn push_or_claim(&self, notice: String) -> Option<String> {
        let Ok(mut g) = self.inner.lock() else {
            return None;
        };
        if g.muted {
            return None;
        }
        if g.running {
            g.pending.push(notice);
            None
        } else {
            g.running = true;
            Some(notice)
        }
    }

    /// A finished subagent: drop the notices its leftover jobs produce.
    pub fn mute(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.muted = true;
            g.pending.clear();
        }
    }

    pub fn push(&self, notice: String) {
        if let Ok(mut g) = self.inner.lock() {
            if !g.muted {
                g.pending.push(notice);
            }
        }
    }

    /// Moves the queued notices into the next request.
    fn drain(&self) -> Vec<String> {
        self.inner
            .lock()
            .map(|mut g| std::mem::take(&mut g.pending))
            .unwrap_or_default()
    }

    /// Ends a turn. If a notice arrived meanwhile, claims the turn again and
    /// returns it so the caller starts the wake turn; otherwise the session is
    /// idle.
    fn release(&self) -> Option<String> {
        let Ok(mut g) = self.inner.lock() else {
            return None;
        };
        if !g.pending.is_empty() {
            let notice = g.pending.remove(0);
            g.running = true;
            return Some(notice);
        }
        g.running = false;
        None
    }

    /// Puts a notice back after a failed handoff (no live session to run it).
    fn requeue_front(&self, notice: String) {
        if let Ok(mut g) = self.inner.lock() {
            g.running = false;
            g.pending.insert(0, notice);
        }
    }
}

/// Holds the turn claim for the duration of a turn and hands off to a queued
/// notice on drop — including a panic unwind, so a crash can never leave the
/// session permanently busy.
pub struct RunningGuard {
    run: Arc<RunState>,
    session: Weak<Session>,
}

impl Drop for RunningGuard {
    fn drop(&mut self) {
        let Some(notice) = self.run.release() else {
            return;
        };
        let Some(session) = self.session.upgrade() else {
            self.run.requeue_front(notice);
            return;
        };
        tauri::async_runtime::spawn(async move {
            session.run_wakeup(notice).await;
        });
    }
}

/// Wraps a tool failure the way Claude Code does, so the model can tell a tool
/// error from ordinary output.
pub fn tool_use_error(message: impl AsRef<str>) -> String {
    format!("<tool_use_error>{}</tool_use_error>", message.as_ref())
}

/// The tool definitions a session advertises: the definition's whitelist from
/// the built-in schemas, then every tool of the connected MCP servers when the
/// whitelist names `mcp`.
///
/// An MCP tool is a first-class tool: the model calls `mcp__server__tool`
/// directly, exactly like a built-in, with the schema the server advertised.
/// They are declared after the built-ins and carry `mcp_server`, so the cache
/// breakpoint on the last built-in keeps the built-in prefix cached when a
/// server's catalog changes (see `provider::tool_cache_markers`).
fn tool_defs_for(def: &super::defs::AgentDefinition, mcp: &super::mcp::McpManager) -> Vec<ToolDef> {
    let tools = def.effective_tools();
    if tools.is_empty() {
        // The study assistant is pure Q&A: it registers no tools and the prompt
        // does not steer toward them; the model answers from its own knowledge.
        return Vec::new();
    }
    let mut defs: Vec<ToolDef> = super::tools::tool_schemas()
        .iter()
        .filter(|(name, _, _)| tools.iter().any(|t| t == name))
        .map(|(name, description, schema)| ToolDef {
            name: (*name).to_string(),
            description: (*description).to_string(),
            input_schema: schema.clone(),
            mcp_server: None,
        })
        .collect();
    if def.mcp_enabled() {
        for tool in mcp.tools().iter() {
            defs.push(ToolDef {
                name: tool.name.clone(),
                description: tool.description.clone(),
                input_schema: tool.input_schema.clone(),
                mcp_server: super::mcp::split_name(&tool.name)
                    .map(|(server, _)| server.to_string()),
            });
        }
    }
    // The spawnable agent types belong in the tool description (CC's default),
    // so the model knows what `subagent_type` accepts.
    if let Some(task) = defs.iter_mut().find(|d| d.name == "Agent") {
        let listing = super::defs::subagent_listing();
        if !listing.is_empty() {
            let mut lines = String::from("\n\nAvailable agent types for subagent_type:");
            for (id, description) in listing {
                lines.push_str(&format!("\n- {}: {}", id, description));
            }
            task.description.push_str(&lines);
        }
    }
    defs
}

/// The anchor of a seeded history: the last message the user typed.
///
/// Exact only for histories rebuilt from a session record (restore / fork): a
/// record holds the user's own messages as `user` lines and never the reminders
/// the loop injects mid-turn, so no injected message can be mistaken for a
/// prompt. A live session's anchor comes from `send` instead.
fn seeded_prompt_anchor(items: &[ChatItem]) -> Option<usize> {
    items.iter().rposition(is_user_prompt)
}

/// Drops the prompt at `anchor` and everything after it. Returns the number of
/// entries kept.
///
/// The anchor is validated against the history it names: compaction replaces
/// the history with one summary message, and an anchor that survived that
/// rewrite must fail loudly instead of truncating at an arbitrary point.
fn truncate_at_prompt(items: &mut Vec<ChatItem>, anchor: Option<usize>) -> Result<usize, String> {
    let Some(index) = anchor else {
        return Err("NO_EDITABLE_MESSAGE: 这条会话没有可编辑的消息".into());
    };
    if index >= items.len() || !is_user_prompt(&items[index]) {
        return Err(format!(
            "STALE_HISTORY: 编辑锚点 {index} 与当前历史({} 条)不匹配",
            items.len()
        ));
    }
    items.truncate(index);
    Ok(index)
}

impl Session {
    pub fn history(&self) -> Vec<ChatItem> {
        self.items.lock().map(|g| g.clone()).unwrap_or_default()
    }

    /// Installs the history a restored or forked session continues from.
    ///
    /// Such a history is rebuilt from a session record, and a record stores
    /// only what the user typed as a user line: the reminders the loop injects
    /// never reach it. The last user message without a tool result is
    /// therefore the last real prompt — the anchor "edit and resend" rewinds
    /// to. A live session records its own anchor in `send`.
    pub fn seed_history(&self, items: Vec<ChatItem>) {
        let anchor = seeded_prompt_anchor(&items);
        if let Ok(mut guard) = self.items.lock() {
            *guard = items;
        }
        if let Ok(mut guard) = self.last_prompt.lock() {
            *guard = anchor;
        }
    }

    /// Drops the last user prompt and everything after it (the model's reply,
    /// its tool calls and results): the next request starts from the new text
    /// the caller sends instead.
    ///
    /// Returns the number of history entries kept — the count the message the
    /// caller is about to send will start at. `Err` when the history holds no
    /// prompt to edit (an empty session, or a subagent's seeded transcript).
    pub fn rewind_last_prompt(&self) -> Result<usize, String> {
        // The two locks are never held at once: a second writer taking them in
        // the other order must not be able to deadlock against this one.
        let anchor = {
            let guard = self.last_prompt.lock().map_err(|e| e.to_string())?;
            *guard
        };
        let kept = {
            let mut items = self.items.lock().map_err(|e| e.to_string())?;
            truncate_at_prompt(&mut items, anchor)?
        };
        if let Ok(mut guard) = self.last_prompt.lock() {
            *guard = None;
        }
        Ok(kept)
    }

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
        let prompt_index = self.items.lock().ok().map(|mut items| {
            let index = items.len();
            items.push(ChatItem::user_message(text, &images));
            index
        });
        if let Ok(mut anchor) = self.last_prompt.lock() {
            *anchor = prompt_index;
        }
        // A turn that runs no tool never reaches the attachment flush inside the
        // loop; the first request still needs the date. Appended after the user
        // message, so the cached prefix stays untouched.
        for reminder in self.take_attachments() {
            if let Ok(mut items) = self.items.lock() {
                items.push(ChatItem::user_text(&format!(
                    "<system-reminder>{reminder}</system-reminder>"
                )));
            }
        }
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
                    // A directory mention lists one level, capped like CC's ls.
                    let mut entries: Vec<String> = std::fs::read_dir(&path)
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
                    entries.truncate(1000);
                    blocks.push_str(&format!(
                        "<directory path=\"{}\">\n{}\n</directory>\n",
                        raw,
                        entries.join("\n")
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
            "Contents of the files the user referenced with @ in their message:\n\n{}",
            blocks.trim_end()
        ));
    }

    /// Appends the prompt to the home's `history.jsonl` (Claude Code's prompt
    /// history): one JSON line per user message, with the project so the ↑
    /// recall of the panel can filter by where the work happened.
    fn append_history(&self, text: &str) {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return;
        }
        let path = super::home::history_file();
        if let Some(parent) = path.parent() {
            if let Err(e) = super::home::ensure_dir(parent) {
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

    /// The `@` mentions in a prompt: every whitespace-delimited token that
    /// starts with `@` and has a body. `/skill` triggers are not touched (no
    /// `@`), and code like `a@b` never matches because the `@` is not at the
    /// word start.
    fn extract_at_mentions(text: &str) -> Vec<String> {
        let mut out = Vec::new();
        for word in text.split_whitespace() {
            if let Some(rest) = word.strip_prefix('@') {
                let trimmed = rest.trim_end_matches(|c: char| c == ',' || c == '.' || c == ')');
                if !trimmed.is_empty() && !out.iter().any(|p| p == trimmed) {
                    out.push(trimmed.to_string());
                }
            }
        }
        out
    }

    /// Character-boundary-safe truncation for attached file contents.
    fn truncate_chars(s: &str, n: usize) -> String {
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
    fn held_guard(&self) -> RunningGuard {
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
        if let Ok(mut items) = self.items.lock() {
            items.push(ChatItem::user_text(&notice));
        }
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
        self.finish_turn(self.compact().await.map(|()| TurnOutcome::new("end")))
            .await;
    }

    /// Emits the turn's terminal event (the one contract every entry point
    /// must keep).
    async fn finish_turn(&self, result: Result<TurnOutcome, String>) {
        match &result {
            Ok(outcome) if outcome.reason == "aborted" => {
                crate::remote::recorder::record_error(self, "已中止");
            }
            Err(e) => crate::remote::recorder::record_error(self, e),
            _ => {}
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

    /// Forwards the job registry's signals to the panel. Installed once when
    /// the session enters its `Arc`; the observer needs the session's own
    /// emitter, so it cannot live in the registry's constructor.
    pub fn observe_jobs(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let last_emit = Arc::new(Mutex::new(HashMap::<String, std::time::Instant>::new()));
        self.ctx.jobs.observe(Arc::new(move |signal| {
            let Some(session) = weak.upgrade() else {
                return;
            };
            match signal {
                jobs::JobSignal::Started { .. } | jobs::JobSignal::Changed { .. } => {
                    session.emit(AgentEvent::Jobs {
                        jobs: session.ctx.jobs.infos(512),
                    });
                }
                jobs::JobSignal::Output { id, total } => {
                    // At most four updates a second per job; each carries the
                    // whole tail, so a skipped chunk is never a hole.
                    let mut last = last_emit.lock().unwrap_or_else(|e| e.into_inner());
                    let now = std::time::Instant::now();
                    if last.get(&id).is_some_and(|prev| {
                        now.duration_since(*prev) < std::time::Duration::from_millis(250)
                    }) {
                        return;
                    }
                    last.insert(id.clone(), now);
                    drop(last);
                    // The signal carries only "there is more": the tail is
                    // read once, here, and only when one is actually sent.
                    let tail = session
                        .ctx
                        .jobs
                        .get(&id)
                        .map(|job| job.tail())
                        .unwrap_or_default();
                    session.emit(AgentEvent::JobOutput {
                        id,
                        tail: tail_chars(&tail, 4096),
                        total,
                    });
                }
            }
        }));
    }

    /// The panel's initial job table (the `jobs` event keeps it current). The
    /// terminals this session owns are projected onto the same table, so the
    /// panel lists a shell started through `Terminal` beside a background job.
    pub fn jobs_snapshot(&self) -> Vec<super::jobs::JobInfo> {
        let mut infos = self.ctx.jobs.infos(512);
        if let Some(terminals) = &self.ctx.terminals {
            for term in terminals.list() {
                if term.owner.as_deref() != Some(self.id.as_str()) {
                    continue;
                }
                let status = if term.running {
                    JobStatus::Running
                } else {
                    // A terminal removed from the manager without an exit
                    // status reads as a failure, never as success.
                    let code = terminals.exit_code(term.id).map(|c| c as i32).unwrap_or(-1);
                    JobStatus::Done {
                        ok: code == 0,
                        code,
                    }
                };
                infos.push(super::jobs::JobInfo {
                    id: format!("t{}", term.id),
                    kind: JobKind::Terminal,
                    label: term.title,
                    status,
                    started_at: term.started_at,
                    total_bytes: term.total_bytes,
                    // The live tail reaches the panel through `term-output`;
                    // copying the buffer into every snapshot would be waste.
                    tail: String::new(),
                    output_file: None,
                    owner: self.id.clone(),
                });
            }
            infos.sort_by_key(|info| info.started_at);
        }
        infos
    }

    /// Re-emits the whole job table (terminal open/exit changes are outside the
    /// registry's signals).
    fn emit_jobs(&self) {
        self.emit(AgentEvent::Jobs {
            jobs: self.jobs_snapshot(),
        });
    }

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

    /// `<agent home>/projects/<project>/<transcript id>.jsonl`.
    pub fn transcript_path(&self) -> Option<std::path::PathBuf> {
        let project = self
            .ctx
            .workdir
            .clone()
            .or_else(|| self.ctx.vault.clone())?;
        Some(super::home::session_transcript(&project, &self.log_key))
    }

    /// The model snapshot written into a transcript's metadata line. Carries no
    /// credential (the provider's API key stays out by construction).
    pub fn model_snapshot(&self) -> super::models::SessionModelConfig {
        let provider = self.provider();
        super::models::SessionModelConfig {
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

    /// Splits the context into its parts for the composer's context card: the
    /// system prompt, the tool schemas (built-in vs MCP) and the message
    /// history. All sizes are estimates (see estimate_tokens) — the real total
    /// comes from the provider's usage; these parts only proportion it.
    pub fn context_breakdown(&self) -> ContextBreakdown {
        let system = estimate_tokens(
            &self
                .system_prompt
                .read()
                .map(|g| g.clone())
                .unwrap_or_default(),
        );
        let mut tools = 0u64;
        let mut mcp_tools = 0u64;
        for def in self.tool_defs() {
            let schema = serde_json::to_string(&def.input_schema)
                .map(|s| estimate_tokens(&s))
                .unwrap_or(0);
            let size = estimate_tokens(&def.description) + schema;
            if def.mcp_server.is_some() {
                mcp_tools += size;
            } else {
                tools += size;
            }
        }
        let mut messages = 0u64;
        if let Ok(items) = self.items.lock() {
            for item in items.iter() {
                if let ChatItem::Message { content, .. } = item {
                    for c in content {
                        messages += match c {
                            Content::Text { text } => estimate_tokens(text),
                            // The thinking text occupies context just like the
                            // reply text does (it is replayed each round).
                            Content::Thinking { text, .. } => estimate_tokens(text),
                            // An image's token cost comes from its pixel size,
                            // not its base64 length; a screenshot lands around
                            // this order. The card only needs the magnitude.
                            Content::Image { .. } => 1500,
                            Content::ToolUse { name, input, .. } => {
                                estimate_tokens(name)
                                    + serde_json::to_string(input)
                                        .map(|s| estimate_tokens(&s))
                                        .unwrap_or(0)
                            }
                            Content::ToolResult { content, .. } => estimate_tokens(content),
                        };
                    }
                }
            }
        }
        ContextBreakdown {
            system,
            tools,
            mcp_tools,
            messages,
        }
    }

    /// The composer's permission mode.
    pub fn permission_mode(&self) -> permissions::Mode {
        self.permission_mode
            .lock()
            .map(|g| *g)
            .unwrap_or(permissions::Mode::Auto)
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
    fn enter_plan_mode(&self) -> ToolOutput {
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
            "Plan mode is on: read, search and inspect freely (read_file / glob / grep / read-only shell). \
             write_file, edit_file and mutating shell commands are denied. Do not implement anything yet. \
             When the plan is complete, call ExitPlanMode with the full plan in markdown (goal, files to \
             touch, ordered steps, how it will be verified). The user approves it in the panel; only then \
             do you leave plan mode and start editing.",
        )
    }

    /// ExitPlanMode: writes the plan into the agent home, then parks the turn
    /// on the panel's approval card.
    async fn exit_plan_mode(&self, input: &Value) -> ToolOutput {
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
        let previous = self
            .plan_previous
            .lock()
            .ok()
            .and_then(|mut slot| slot.take())
            .unwrap_or(permissions::Mode::Auto);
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
            _ => super::home::plans_dir(),
        };
        super::home::ensure_dir(&dir)?;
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
    pub fn current_settings(&self) -> Arc<super::settings::Settings> {
        self.settings
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| Arc::new(super::settings::Settings::default()))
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
        let mode = super::home::AgentMode::from(self.mode);
        let loaded = match &self.mode_root {
            Some(root) => super::settings::load(mode, root, project.as_deref()),
            None => super::settings::LoadedSettings::default(),
        };
        if let Ok(mut slot) = self.settings.lock() {
            *slot = Arc::new(loaded.settings);
        }
    }

    /// Runs the hooks registered for `event` with the project as cwd.
    async fn run_hook(
        &self,
        event: &str,
        tool: Option<&str>,
        extra: serde_json::Value,
    ) -> super::hooks::HookOutcome {
        let settings = self.current_settings();
        let project = self.project_root();
        let payload = super::hooks::payload(event, project.as_deref(), extra);
        super::hooks::run(&settings, project.as_deref(), event, tool, payload).await
    }

    /// Pushes a one-off `<system-reminder>` user message (SessionStart context).
    pub fn push_reminder(&self, text: &str) {
        if text.trim().is_empty() {
            return;
        }
        if let Ok(mut items) = self.items.lock() {
            items.push(ChatItem::user_text(&format!(
                "<system-reminder>{}</system-reminder>",
                text.trim()
            )));
        }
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
    fn push_hook_context(&self, context: &[String]) {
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
    fn refresh_dynamic_prompt(&self) {
        self.refresh_settings();
        let project = if self.mode.reads_project() {
            self.project_root()
        } else {
            None
        };
        let style = super::output_style::resolve(
            self.mode_root.as_deref(),
            project.as_deref(),
            self.current_settings().output_style.as_deref(),
        );
        if let Ok(mut slot) = self.output_style.lock() {
            *slot = style;
        }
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
    /// the model never saw. The projection is rebuilt per request, so the
    /// eviction boundary advances one result at a time as new ones arrive.
    fn request_items(&self) -> Vec<ChatItem> {
        let mut items = Vec::new();
        if let Some(context) = self.user_context() {
            items.push(ChatItem::user_text(&context));
        }
        let mut history = self.history();
        if self.evicting() {
            prune_old_results(&mut history, KEEP_RECENT_RESULTS);
        }
        items.extend(history);
        items
    }

    /// Whether the eviction layer runs for this request: at its share of the
    /// window, or always once the provider has refused a request.
    fn evicting(&self) -> bool {
        if self.force_evict.load(Ordering::SeqCst) {
            return true;
        }
        let input = self
            .last_usage
            .lock()
            .map(|guard| guard.map(|usage| usage.input))
            .unwrap_or(None);
        match input {
            Some(input) => super::compact::should_evict(input, self.context_window()),
            None => false,
        }
    }

    /// The opening context message, built once and then frozen. Empty (and
    /// therefore omitted) for a read-only subagent with nothing to load.
    fn user_context(&self) -> Option<String> {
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
        selection: super::models::ModelSelection,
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
            _ => super::home::memory_dir(project),
        };
        let path = dir.join("MEMORY.md");
        let index = std::fs::read_to_string(&path)
            .map(|text| text.trim().to_string())
            .unwrap_or_default();
        let mut section = String::from("# memory\n\n");
        section.push_str(
            "这是你的长期记忆索引(MEMORY.md)。一条记忆一个文件,索引里一行一条(约150字符以内),用 [[name]] 互链。\
             记忆分四类:user(用户的偏好与环境)、feedback(用户对做法的反馈)、project(项目的约定与决策)、\
             reference(外部资源地址)。当用户告诉了你偏好、纠正了你的做法、给出了项目约定,或你总结出了可复用的经验,\
             就用 Write 在记忆目录里新建/更新那条记忆,并在 MEMORY.md 里加一行。\
             只记代码库本身看不出来的事实:不要记录代码结构、既往修复、git 历史,也不要记录只对本次对话有用的临时状态。\
             本索引每轮都会进入上下文,保持精炼。\n\n",
        );
        section.push_str(&format!("记忆目录:{}\n\n", dir.to_string_lossy()));
        if index.is_empty() {
            section.push_str("(MEMORY.md 目前为空)");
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
            let files = super::instructions::collect(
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
            let rendered = super::instructions::render(&files);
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
                sections.push_str(&format!(
                    "# skills\n{}\n\n",
                    super::prompt::skills_section(&self.skills.skills).trim()
                ));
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
    fn take_attachments(&self) -> Vec<String> {
        let today = super::prompt::today_string();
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
                        super::instructions::nested(&target, &project, &loaded)
                    };
                    for file in nested {
                        if let Ok(path) = file.path.canonicalize() {
                            if let Ok(mut loaded) = self.loaded_instructions.lock() {
                                loaded.insert(path);
                            }
                        }
                        out.push(super::instructions::render_one(&file));
                    }
                }
            }
        }
        out
    }

    /// Records a successful write so the next request can remind the model
    /// which files changed.
    fn note_changed(&self, path: &str) {
        if let Ok(mut state) = self.attachments.lock() {
            if !state.changed.iter().any(|p| p == path) {
                state.changed.push(path.to_string());
            }
        }
    }

    /// The turn loop. `dispatch` is erased so the subagent path never nests
    /// back into this future type (see the trait comment above).
    async fn run_loop(&self, dispatch: &dyn ToolDispatch) -> Result<TurnOutcome, String> {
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
        // How far the context-overflow ladder has advanced (0 = untouched).
        let mut overflow_stage = 0u8;
        loop {
            if self.ctx.abort.is_aborted() {
                return Ok(TurnOutcome::new("aborted"));
            }
            // A subagent writes its transcript before each request: a crash or a
            // quota failure must not erase the work already done.
            if self.parent_id.is_some() {
                self.persist_agent("running");
            }
            self.refresh_dynamic_prompt();
            self.maybe_auto_compact().await?;
            self.inject_pending_wakeups();
            let tools = self.tool_defs();
            let sink = |event: AgentEvent| self.emit(event);
            let snapshot = self.request_items();
            let system = self
                .system_prompt
                .read()
                .map(|g| g.clone())
                .unwrap_or_default();
            let sink_ref: &(dyn Fn(AgentEvent) + Send + Sync) = &sink;
            // One provider per round: a model swap mid-turn applies to the next
            // round, never to the request that is already streaming.
            let provider = self.provider();
            let opts = TurnOptions {
                max_tokens: max_tokens_override,
                abort: self.ctx.abort.clone(),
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
                Err(e) if e == ABORTED => return Ok(TurnOutcome::new("aborted")),
                // The overflow ladder (grok-build's Verbatim → Fitted → Lossy):
                // the provider refused a request the usage estimate had not
                // seen coming. Evict first (no model call, the projection is
                // rebuilt on the retry), summarize second, and only then
                // surface the error. One pass per turn: a second refusal from
                // the same request is the provider's answer, not a budget
                // the loop can fix.
                Err(e) if super::compact::is_context_overflow(&e) && overflow_stage < 2 => {
                    overflow_stage += 1;
                    if overflow_stage == 1 {
                        self.force_evict.store(true, Ordering::SeqCst);
                    } else {
                        self.compact().await?;
                        self.force_evict.store(false, Ordering::SeqCst);
                    }
                    continue;
                }
                Err(e) => return Err(e),
            };
            if let Some(usage) = turn.usage {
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
                    session_input: totals.input,
                    session_cache_read: totals.cache_read,
                    session_requests: totals.requests,
                });
            }
            // Assemble the assistant message from the ordered blocks: an
            // interleaved-thinking model emits thinking between tool calls, and
            // the vendor contract (MiniMax-M3.1) requires the full response —
            // thinking blocks included — back in the history each round.
            let content: Vec<Content> = turn.blocks.clone();
            if let Ok(mut items) = self.items.lock() {
                items.push(ChatItem::Message {
                    role: "assistant".into(),
                    content: content.clone(),
                });
            }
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
                        text: format!("输出达到上限,提升到 {} tokens 继续", escalated),
                    });
                    continue;
                }
                if recoveries < MAX_OUTPUT_TOKENS_RECOVERY {
                    recoveries += 1;
                    if let Ok(mut items) = self.items.lock() {
                        items.push(ChatItem::user_text(
                            "Output token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.",
                        ));
                    }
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
                        text: format!("暂停续跑超过 {MAX_PAUSE_RESUMES} 次,本轮结束"),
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
                            text: format!("模型停止原因:{other}"),
                        }),
                    }
                }
                // The model is done — but a background task may have finished
                // while it was writing: drain the wakeups and keep the turn
                // alive so the model sees them (the wake-on-event path).
                if self.inject_pending_wakeups() {
                    continue;
                }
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
                    if let Ok(mut items) = self.items.lock() {
                        items.push(ChatItem::user_text(&format!(
                            "<system-reminder>{}</system-reminder>",
                            reason
                        )));
                    }
                    continue;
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
                if let Ok(mut items) = self.items.lock() {
                    items.push(ChatItem::Message {
                        role: "user".into(),
                        content: results,
                    });
                }
            }
            // Attachments go after the tool results: the API rejects a
            // tool_result message interleaved with ordinary user messages.
            let reminders = self.take_attachments();
            if !reminders.is_empty() {
                if let Ok(mut items) = self.items.lock() {
                    for reminder in reminders {
                        items.push(ChatItem::user_text(&format!(
                            "<system-reminder>{}</system-reminder>",
                            reminder
                        )));
                    }
                }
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
    async fn execute_calls(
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
            let decision = match pre.decision {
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
            match decision {
                Decision::Deny => {
                    outputs[index] = Some(ToolOutput::text(
                        false,
                        tool_use_error(permissions::denial_message(&call.name)),
                    ));
                }
                Decision::Ask => match self.ask_permission(&call.name, &call.input).await {
                    PermissionAnswer { allow: true, .. } => ready.push(index),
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
                for &index in &ready[cursor..] {
                    outputs[index] =
                        Some(ToolOutput::text(false, tool_use_error("aborted by user")));
                }
                break;
            }
            let first = ready[cursor];
            let safe = super::tools::is_concurrency_safe(&calls[first].name);
            let mut group = vec![first];
            cursor += 1;
            if safe {
                while cursor < ready.len() {
                    let next = ready[cursor];
                    // Only consecutive calls form a batch (CC keeps call order).
                    if next != group[group.len() - 1] + 1
                        || !super::tools::is_concurrency_safe(&calls[next].name)
                    {
                        break;
                    }
                    group.push(next);
                    cursor += 1;
                }
            }
            if group.len() == 1 {
                let index = group[0];
                let out = dispatch
                    .call(&calls[index].id, &calls[index].name, &calls[index].input)
                    .await;
                outputs[index] = Some(out);
                continue;
            }
            let semaphore = Arc::new(tokio::sync::Semaphore::new(MAX_TOOL_CONCURRENCY));
            let futures = group.iter().map(|&index| {
                let id = calls[index].id.clone();
                let name = calls[index].name.clone();
                let input = calls[index].input.clone();
                let semaphore = semaphore.clone();
                async move {
                    let _permit = semaphore.acquire().await;
                    (index, dispatch.call(&id, &name, &input).await)
                }
            });
            for (index, out) in futures::future::join_all(futures).await {
                outputs[index] = Some(out);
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
            if out.ok && matches!(super::tools::canonical(&call.name), "Write" | "Edit") {
                if let Some(path) = call.input["path"].as_str() {
                    self.note_changed(path);
                }
            }
            self.emit(AgentEvent::ToolEnd {
                id: call.id.clone(),
                ok: out.ok,
                output: out.text.clone(),
                images: out.images.clone(),
            });
            results.push(Content::ToolResult {
                tool_use_id: call.id.clone(),
                content: out.text,
                is_error: !out.ok,
                images: out.images,
            });
        }
        self.results.apply_budget(&self.id, &mut results);
        results
    }

    fn validate_input(&self, name: &str, input: &Value) -> Option<String> {
        let schema = super::tools::tool_schemas()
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
    async fn ask_permission(&self, tool: &str, input: &Value) -> PermissionAnswer {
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
            _ = self.ctx.abort.wait() => PermissionAnswer { allow: false, feedback: Some("用户中止了本轮".into()) },
            received = rx => match received {
                Ok(answer) => answer,
                // The waiter was dropped (session torn down): refuse, never run.
                Err(_) => PermissionAnswer { allow: false, feedback: None },
            },
        };
        if let Ok(mut map) = target.pending_permissions.lock() {
            map.remove(&request_id);
        }
        answer
    }

    /// Pauses the turn until the panel answers an `ask_user_question` call.
    async fn ask_question(&self, questions: &Value) -> Result<String, String> {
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
    pub fn resolve_permission(
        &self,
        request_id: &str,
        answer: PermissionAnswer,
    ) -> Result<(), String> {
        let sender = self
            .pending_permissions
            .lock()
            .map_err(|e| e.to_string())?
            .remove(request_id)
            .ok_or_else(|| format!("PERMISSION_NOT_PENDING: {request_id}"))?;
        sender
            .send(answer)
            .map_err(|_| "PERMISSION_CLOSED: 等待方已结束".to_string())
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
            .map_err(|_| "QUESTION_CLOSED: 等待方已结束".to_string())
    }

    /// Moves pending background-task notices into the history. Returns true
    /// when something was injected (the caller keeps the turn alive).
    fn inject_pending_wakeups(&self) -> bool {
        let drained: Vec<String> = self.run.drain();
        if drained.is_empty() {
            return false;
        }
        if let Ok(mut items) = self.items.lock() {
            for notice in drained {
                items.push(ChatItem::user_text(&notice));
            }
        }
        true
    }

    fn tool_defs(&self) -> Vec<ToolDef> {
        let mut defs = tool_defs_for(&self.def, &self.mcp);
        // A session without the terminal manager (a subagent has no window to
        // show one in) must not advertise a tool that can only fail.
        if self.ctx.terminals.is_none() {
            defs.retain(|def| def.name != "Terminal");
        }
        defs
    }

    async fn execute_tool_shared(&self, name: &str, input: &Value) -> ToolOutput {
        if name.starts_with("mcp__") {
            if !self.def.mcp_enabled() {
                return ToolOutput::text(false, tool_use_error("MCP 工具未启用"));
            }
            let Some((server, tool)) = super::mcp::split_name(name) else {
                return ToolOutput::text(
                    false,
                    tool_use_error(format!("malformed mcp tool name: {}", name)),
                );
            };
            return self.run_mcp(server, tool, input).await;
        }
        // Session-owned tools (they touch session state, not just the context).
        let name = super::tools::canonical(name);
        match name {
            "TodoWrite" => {
                let mut current = self
                    .todos
                    .lock()
                    .map(|mut g| std::mem::take(&mut *g))
                    .unwrap_or_default();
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
        super::tools::execute(&self.ctx, &self.skills, name, input, self.permission_mode()).await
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
        let on_done = self.job_wake_callback();
        if input["run_in_background"].as_bool().unwrap_or(false) {
            let cwd = self.bg_cwd();
            return match shell::spawn_background(command, cwd, &self.ctx.jobs, &self.id, on_done) {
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

    /// TaskOutput: read a job (or every job when no id is given), optionally
    /// blocking until it ends or until `wait_for` shows up in its output.
    async fn run_bg_control(&self, input: &Value) -> ToolOutput {
        let ids = job_ids(input);
        if ids.is_empty() {
            return ToolOutput::text(true, self.list_jobs());
        }
        let block = input["block"].as_bool().unwrap_or(false);
        let timeout = std::time::Duration::from_secs(
            input["timeout"]
                .as_u64()
                .or_else(|| input["timeout_secs"].as_u64())
                .unwrap_or(30)
                .clamp(1, 300),
        );
        let needle = input["wait_for"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let mut out = String::new();
        for id in ids {
            let since = input["since"].as_u64().unwrap_or(0);
            if let Some(job) = self.ctx.jobs.get(&id) {
                if block && job.is_running() {
                    job.wait_until(since, needle, timeout).await;
                }
                let status = job.status();
                if status.is_terminal() {
                    // The model read the terminal state: the completion wake
                    // would only repeat it.
                    job.claim_notification();
                }
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(&format_job(&job, since));
            } else if let Some(text) = self.read_terminal(&id, since, block, needle, timeout).await
            {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(&text);
            } else {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(&format!("{}: unknown background task", id));
            }
        }
        ToolOutput::text(true, out)
    }

    /// The terminal tool: open/list/read/write/close the integrated terminals.
    /// Terminals the model opens are jobs (`t<id>`) and notify the session when
    /// they exit; user terminals are readable but not writable here.
    async fn run_terminal(&self, input: &Value) -> ToolOutput {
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
                let since = input["since"].as_u64().unwrap_or(0);
                let block = input["block"].as_bool().unwrap_or(false);
                let needle = input["wait_for"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let timeout = std::time::Duration::from_secs(
                    input["timeout"].as_u64().unwrap_or(30).clamp(1, 300),
                );
                if block {
                    terminals.wait_until(term_id, since, needle, timeout).await;
                }
                match terminals.read(term_id, since) {
                    Ok((text, mark)) => ToolOutput::text(
                        true,
                        format!(
                            "t{} [{}]\n{}\n(cursor: {})",
                            term_id,
                            if terminals.is_running(term_id) {
                                "running"
                            } else {
                                "exited"
                            },
                            truncate_text(&text, 20_000),
                            mark
                        ),
                    ),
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

    /// TaskStop: `agent_id` stops that subagent's run, `task_id` stops one job
    /// (a shell command, a subagent job or a terminal).
    ///
    /// Every child owns its abort token (a child of the parent's, so the
    /// parent's stop still cascades), and `send` resets the token at the start
    /// of the next turn — a stopped agent stays resumable through SendMessage.
    fn stop_task(&self, input: &Value) -> ToolOutput {
        let request = match stop_request(input) {
            Ok(request) => request,
            Err(e) => return ToolOutput::text(false, tool_use_error(e)),
        };
        match request {
            StopRequest::Agent(agent) => match self.stop_child(&agent) {
                None => ToolOutput::text(
                    false,
                    tool_use_error(format!("unknown subagent: {agent}")),
                ),
                Some(true) => ToolOutput::text(
                    true,
                    format!(
                        "stop signal sent to subagent {agent}: it stops at its next step and reports \"stopped\""
                    ),
                ),
                Some(false) => ToolOutput::text(
                    true,
                    format!(
                        "subagent {agent} is not running; the stop flag is cleared when it is next resumed with SendMessage"
                    ),
                ),
            },
            StopRequest::Job(id) => {
                if let Some(term_id) = terminal_id_of(&id) {
                    let Some(terminals) = &self.ctx.terminals else {
                        return ToolOutput::text(
                            false,
                            tool_use_error("the integrated terminal is unavailable"),
                        );
                    };
                    let closed = terminals.close_quiet(term_id);
                    self.emit_jobs();
                    return ToolOutput::text(true, format!("terminal {id} closed: {closed}"));
                }
                let Some(job) = self.ctx.jobs.get(&id) else {
                    return ToolOutput::text(
                        false,
                        tool_use_error(format!("unknown background task: {id}")),
                    );
                };
                let running = job.is_running();
                job.kill();
                ToolOutput::text(
                    true,
                    if running {
                        format!("stop signal sent to background task {id}")
                    } else {
                        format!("background task {id} already finished")
                    },
                )
            }
        }
    }

    /// Stops one child's running turn. Shared by the panel's stop button
    /// (`agent_stop_subagent`) and the TaskStop tool, so the abort-token rule
    /// lives in one place.
    ///
    /// Returns whether the child was running when it was stopped; `None` when
    /// the id names no child of this session. The abort ends only that child's
    /// loop — this session's turn keeps running.
    pub fn stop_child(&self, agent_id: &str) -> Option<bool> {
        let child = self
            .children
            .lock()
            .ok()
            .and_then(|map| map.get(agent_id).cloned())?;
        let running = child.run.is_running();
        child.ctx.abort.abort();
        Some(running)
    }

    /// Stops a job by id (the panel's stop button). Returns whether it was
    /// running; `None` when the id is unknown.
    pub fn stop_job(&self, id: &str) -> Option<bool> {
        if let Some(term_id) = terminal_id_of(id) {
            let running = self
                .ctx
                .terminals
                .as_ref()
                .map(|t| t.is_running(term_id))
                .unwrap_or(false);
            if let Some(terminals) = &self.ctx.terminals {
                terminals.close(term_id);
            }
            return Some(running);
        }
        let job = self.ctx.jobs.get(id)?;
        let running = job.is_running();
        job.kill();
        Some(running)
    }

    /// Anchor directory for bash: the code project root for coding sessions,
    /// the vault otherwise.
    fn default_dir(&self) -> std::path::PathBuf {
        self.ctx
            .workdir
            .clone()
            .or_else(|| self.ctx.vault.clone())
            .unwrap_or_else(|| self.ctx.data_dir.clone())
    }

    fn bg_cwd(&self) -> std::path::PathBuf {
        self.ctx
            .workdir
            .clone()
            .or_else(|| self.ctx.vault.clone())
            .unwrap_or_else(|| self.ctx.data_dir.clone())
    }

    /// The completion callback every job of this session gets. The job already
    /// claimed its one wakeup (`Job::fire_wake`); here the notice either joins
    /// the running turn or starts a wake turn.
    fn job_wake_callback(&self) -> Arc<dyn Fn(&Job) + Send + Sync> {
        let weak = self
            .self_ref
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .unwrap_or_default();
        Arc::new(move |job: &Job| {
            if let Some(session) = weak.upgrade() {
                session.on_job_done(job);
            }
        })
    }

    /// Background completion: notify the panel, then either park the notice for
    /// the running turn or wake the idle session through the state machine.
    fn on_job_done(&self, job: &Job) {
        let status = job_status_text(&job.status());
        self.emit(AgentEvent::Notice {
            text: format!("后台任务 {} 已结束({})", job.id, status),
        });
        // A subagent's report is the whole point of its wakeup; a command's
        // tail is what the model needs to decide the next step.
        let tail = if job.kind == JobKind::Agent {
            truncate_text(&job.tail(), 20_000)
        } else {
            last_lines(&job.tail(), 40)
        };
        let file = job
            .output_file
            .as_ref()
            .map(|p| format!("\n输出文件: {}", p.display()))
            .unwrap_or_default();
        let notice = format!(
            "<system-reminder>后台任务 {} ({}) 已结束({})。{file}\n以下是它的输出尾部:\n{tail}\n用 TaskOutput 可读取增量；用 TaskStop 可停止仍在运行的任务。</system-reminder>",
            job.id,
            job.label,
            status,
        );
        self.start_or_queue(notice);
    }

    /// A terminal the agent opened exited: same wake path as a job.
    fn on_terminal_exit(&self, term_id: u64, exit_code: u32) {
        let id = format!("t{term_id}");
        self.emit(AgentEvent::Notice {
            text: format!("终端 {id} 已退出(exit {exit_code})"),
        });
        self.emit_jobs();
        let tail = self
            .ctx
            .terminals
            .as_ref()
            .and_then(|t| t.read(term_id, 0).ok())
            .map(|(text, _)| last_lines(&text, 30))
            .unwrap_or_default();
        let notice = format!(
            "<system-reminder>终端 {id} 已退出(exit code {exit_code})。以下是最后的输出:\n{tail}\n</system-reminder>"
        );
        self.start_or_queue(notice);
    }

    /// One writer for "a notice arrived": the state machine decides whether it
    /// joins the running turn or starts one.
    fn start_or_queue(&self, notice: String) {
        let Some(notice) = self.run.push_or_claim(notice) else {
            return;
        };
        // Take the claim as a guard before upgrading: when the session has no
        // live Arc left, the guard's drop releases the turn instead of leaving
        // it claimed with nobody to run it (the next send would be refused
        // forever).
        let guard = self.held_guard();
        let Some(session) = self
            .self_ref
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .and_then(|weak| weak.upgrade())
        else {
            return;
        };
        tauri::async_runtime::spawn(async move {
            session.run_wakeup_claimed(notice, guard).await;
        });
    }

    /// Every job of this conversation, one line each. Used when `TaskOutput`
    /// has no id.
    fn list_jobs(&self) -> String {
        let mut out = String::new();
        for info in self.ctx.jobs.infos(240) {
            out.push_str(&format!(
                "{:<4} {:<9} {}  {}\n",
                info.id,
                info.kind.label(),
                job_status_text(&info.status),
                info.label
            ));
        }
        if let Some(terminals) = &self.ctx.terminals {
            for info in terminals.list() {
                out.push_str(&format!(
                    "t{:<3} {:<9} {}  {}\n",
                    info.id,
                    "终端",
                    if info.running {
                        "运行中"
                    } else {
                        "已退出"
                    },
                    info.title
                ));
            }
        }
        if out.is_empty() {
            out.push_str("(no background tasks)");
        }
        out.trim_end().to_string()
    }

    /// Reads a terminal job (`t<id>`) for `TaskOutput`.
    async fn read_terminal(
        &self,
        id: &str,
        since: u64,
        block: bool,
        needle: Option<&str>,
        timeout: std::time::Duration,
    ) -> Option<String> {
        let term_id = terminal_id_of(id)?;
        let terminals = self.ctx.terminals.as_ref()?;
        if block {
            terminals.wait_until(term_id, since, needle, timeout).await;
        }
        let (text, mark) = terminals.read(term_id, since).ok()?;
        Some(format!(
            "{} [terminal {}]\n{}\n(cursor: {})",
            id,
            if terminals.is_running(term_id) {
                "running"
            } else {
                "exited"
            },
            truncate_text(&text, 20_000),
            mark
        ))
    }

    /// Spawns a subagent and returns its report as the tool result.
    ///
    /// CC's Agent tool shape: `subagent_type` optional (default
    /// general-purpose), `run_in_background` optional, `model` optional, and a
    /// report trailer carrying the agent id and usage. `fork: true` runs the
    /// fork child: it inherits the parent transcript and reports once.
    async fn run_subagent(&self, tool_use_id: &str, input: &Value) -> ToolOutput {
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
            match super::defs::definition(&def_id) {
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
                .map(|t| super::tools::canonical(&t).to_string())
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
        let explicit_model: Option<String> = input["model"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| Some(child_def.model.trim().to_string()).filter(|m| !m.is_empty()));
        let mut child_selection: Option<super::models::ModelSelection> = None;
        let mut child_resolved: Option<super::models::ResolvedModel> = None;
        if let Some(model_id) = &explicit_model {
            if let Some(selection) = super::models::selection_for_model(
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
        if child_def.max_tokens == 0 {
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
            files: Arc::new(super::file_state::FileStateCache::new()),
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
            .unwrap_or_else(|_| super::output_style::builtin_default());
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
            todos: Mutex::new(todo::load(&super::home::todo_file(&child_session_id))),
            todos_path: super::home::todo_file(&child_session_id),
            tasks: Mutex::new(TaskList::load(super::home::tasks_dir(&self.task_list_id))),
            task_list_id: self.task_list_id.clone(),
            pending_permissions: Mutex::new(HashMap::new()),
            pending_questions: Mutex::new(HashMap::new()),
            results: ResultStore::new(match &project_root {
                Some(root) => super::home::tool_results_dir(root, &child_session_id),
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
            agent_gate: super::concurrency::AgentGate::new(1),
            parent_id: Some(self.id.clone()),
            parent_ref: Mutex::new(self.self_ref.lock().ok().and_then(|g| g.clone())),
            agent_dir: Some(match &project_root {
                Some(root) => super::home::subagents_dir(root, &self.id).join(&child_id_for_dir),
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
    fn persist_agent(&self, status: &str) {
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
    async fn run_send_message(&self, tool_use_id: &str, input: &Value) -> ToolOutput {
        let to = input["to"].as_str().unwrap_or_default().trim().to_string();
        let message = input["message"].as_str().unwrap_or_default().to_string();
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
        if let Ok(mut items) = child.items.lock() {
            items.push(ChatItem::user_text(&message));
        }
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
            child.def.display_name(),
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

    /// Auto-compact: when the latest reported input crosses the threshold,
    /// replace the history with a summary. Runs before a model request, so the
    /// very next request already starts from the compact form.
    ///
    /// The threshold reserves the reply first (`max_tokens`, floored at 21k)
    /// and then the buffer (13k), so a configured output ceiling can never
    /// leave a request that crosses the window on its own. Three consecutive
    /// failures trip the breaker: a model that cannot summarize must not burn a
    /// request per turn.
    async fn maybe_auto_compact(&self) -> Result<(), String> {
        let window = self.context_window();
        if !self.def.compaction.enabled || window == 0 {
            return Ok(());
        }
        if self.compact_failures.load(Ordering::SeqCst) >= MAX_COMPACT_FAILURES {
            return Ok(());
        }
        let last = self.last_usage.lock().map(|g| *g).unwrap_or(None);
        let Some(usage) = last else { return Ok(()) };
        let threshold = super::compact::auto_compact_threshold(
            window,
            self.provider().max_tokens,
            self.def.compaction.threshold,
        );
        if usage.input < threshold {
            return Ok(());
        }
        // A single round has nothing older to summarize; skipping here keeps
        // the manual entry's "nothing to compress" notice out of the loop.
        if split_before_last_round(&self.history(), super::compact::KEEP_ROUND_TOKENS)
            .0
            .is_empty()
        {
            return Ok(());
        }
        match self.compact().await {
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
    pub async fn compact(&self) -> Result<(), String> {
        let snapshot = self.history();
        if snapshot.is_empty() {
            return Ok(());
        }
        let (older, retained) =
            split_before_last_round(&snapshot, super::compact::KEEP_ROUND_TOKENS);
        // One round is all there is: there is nothing older to summarize. The
        // manual entry says so; the auto path never reaches this (it checks
        // the same split before calling).
        if older.is_empty() {
            self.emit(AgentEvent::Notice {
                text: "上下文无需压缩:还没有更早的轮次可以摘要".into(),
            });
            return Ok(());
        }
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
        // The summarizer sees the same evicted shape a request would: the
        // oversized results it does not need are what push the summary request
        // over the window in the first place.
        let mut body = older.to_vec();
        prune_old_results(&mut body, KEEP_RECENT_RESULTS);
        let summary = self.summarize(&mut body).await?;
        let mut next = vec![ChatItem::user_text(&format!(
            "{}. The conversation is summarized below:\n\n{summary}\n\nContinue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary, do not preface with \"I'll continue\" or similar. Pick up the last task as if the break never happened.",
            super::compact::SUMMARY_PREAMBLE
        ))];
        next.extend_from_slice(retained);
        let restored = self.restore_files().await;
        let has_files = restored.is_some();
        next.extend(restored);
        let round_kept = retained.len();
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
        self.emit(AgentEvent::Notice {
            text: format!(
                "上下文已压缩:原 {} 条 → 摘要{kept_note}{},模型续写不受影响",
                snapshot.len(),
                if has_files {
                    " + 重新读取的文件"
                } else {
                    ""
                }
            ),
        });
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
                super::compact::summary_request(context.as_deref(), body, COMPACTION_PROMPT);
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
                    if super::compact::is_context_overflow(&e) && attempt < MAX_SUMMARY_RETRIES =>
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
        let paths = self.ctx.files.recent(super::compact::RESTORE_FILES);
        if paths.is_empty() {
            return None;
        }
        let mut budget = super::compact::RESTORE_TOTAL_TOKENS;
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
            let per_file = super::compact::RESTORE_FILE_TOKENS.min(budget);
            let excerpt = super::compact::restore_excerpt(&text, per_file);
            budget = budget.saturating_sub(super::compact::estimate_tokens(&excerpt));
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

/// Whether a restored path is an instruction or memory file, which the frozen
/// context message already re-reads for every request.
fn is_instruction_path(path: &std::path::Path) -> bool {
    matches!(
        path.file_name().and_then(|name| name.to_str()),
        Some("AGENTS.md" | "AGENTS.local.md" | "CLAUDE.md" | "MEMORY.md" | "agent.md")
    )
}

/// One parsed tool call of an assistant message.
struct ToolCall {
    id: String,
    name: String,
    input: Value,
    input_error: Option<String>,
}

/// A child's session id: the parent id plus the per-spawn key (the same
/// unique directory name the transcript lives in). It must be unique among the
/// parent's children — the children map, the request log and the panel's
/// routing all key on it.
fn subagent_session_id(parent: &str, spawn_key: &str) -> String {
    format!("{parent}-{spawn_key}")
}

/// How many tool calls the history holds: what a run without a report actually
/// did, so the tool result can say more than "empty".
fn count_tool_uses(items: &[ChatItem]) -> usize {
    let mut count = 0;
    for item in items {
        let ChatItem::Message { content, .. } = item;
        count += content
            .iter()
            .filter(|c| matches!(c, Content::ToolUse { .. }))
            .count();
    }
    count
}

/// The text of the child's **last** assistant message: the report.
///
/// Only the last message counts. Walking back to the newest message that has
/// any text (the previous shape) returned the opening line — "I'll explore the
/// backend structure" — as the report whenever the run stopped on a tool call,
/// so a child that had read thirty files reported one sentence. An empty result
/// means "no report", which the caller states explicitly instead.
fn last_assistant_text(items: &[ChatItem]) -> String {
    let Some(ChatItem::Message { content, .. }) = items
        .iter()
        .rev()
        .find(|item| matches!(item, ChatItem::Message { role, .. } if role == "assistant"))
    else {
        return String::new();
    };
    content
        .iter()
        .filter_map(|c| match c {
            Content::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Drops a trailing assistant message whose tool calls have no results yet: a
/// fork must not inherit a half-finished tool round (CC's
/// `filterIncompleteToolCalls`).
fn drop_incomplete_tail(items: &mut Vec<ChatItem>) {
    let Some(ChatItem::Message { role, content }) = items.last() else {
        return;
    };
    if role != "assistant" {
        return;
    }
    // An unpaired tool_use is an interrupted round; a thinking-only tail is the
    // same interruption caught mid-thought (and replaying thinking without the
    // tool call it reasoned about is meaningless — cc strips trailing thinking).
    let has_tool_use = content.iter().any(|c| matches!(c, Content::ToolUse { .. }));
    let has_payload = content
        .iter()
        .any(|c| matches!(c, Content::Text { .. } | Content::ToolUse { .. }));
    if has_tool_use || !has_payload {
        items.pop();
    }
}

/// Removes the `<analysis>` drafting block the compaction prompt asks for —
/// the scratchpad stays out of the continued history (Claude Code's
/// formatCompactSummary).
fn strip_analysis(text: &str) -> String {
    match (text.find("<analysis>"), text.find("</analysis>")) {
        (Some(start), Some(end)) => {
            let mut out = String::new();
            out.push_str(&text[..start]);
            out.push_str(text[end + "</analysis>".len()..].trim_start());
            out.trim().to_string()
        }
        _ => text.trim().to_string(),
    }
}

/// A file-friendly plan name from the plan's first heading or line.
fn plan_slug(plan: &str) -> String {
    let first = plan
        .lines()
        .map(|line| line.trim_start_matches('#').trim())
        .find(|line| !line.is_empty())
        .unwrap_or("plan");
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in first.chars() {
        if ch.is_alphanumeric() {
            for lower in ch.to_lowercase() {
                slug.push(lower);
            }
            last_dash = false;
        } else if !last_dash && !slug.is_empty() {
            slug.push('-');
            last_dash = true;
        }
        if slug.chars().count() >= 40 {
            break;
        }
    }
    let slug = slug.trim_matches('-').to_string();
    if slug.is_empty() {
        "plan".to_string()
    } else {
        slug
    }
}

/// The compaction prompt. Faithful to Claude Code's nine-section summary: the
/// analysis pass organizes the drafting, the sections pin what must survive.
const COMPACTION_PROMPT: &str = "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\nYour task is to create a detailed summary of the conversation so far, paying close attention to the user's explicit requests and your previous actions. This summary will be used to continue the work in a fresh context without losing important information.\n\nBefore providing your final summary, wrap your analysis in <analysis> tags to organize your thoughts. In your analysis process, chronologically analyze each message: the user's explicit requests and intents, your approach, key decisions, file names and code snippets, errors and how you fixed them, and any user feedback about doing something differently.\n\nYour summary should include the following sections:\n\n1. Primary Request and Intent: Capture all of the user's explicit requests and intents in detail.\n2. Key Technical Concepts: List all important technical concepts, technologies, and frameworks discussed.\n3. Files and Code Sections: Enumerate specific files and code sections examined, modified, or created, with short code snippets where applicable and why they matter.\n4. Errors and fixes: List errors you ran into and how you fixed them, especially user feedback about doing something differently.\n5. Problem Solving: Document problems solved and any ongoing troubleshooting.\n6. All user messages: List ALL user messages that are not tool results. These are critical for understanding the user's feedback and changing intent.\n7. Pending Tasks: Outline pending tasks you have been explicitly asked to work on.\n8. Current Work: Describe precisely what was being worked on immediately before this summary request.\n9. Optional Next Step: List the next step directly in line with the user's most recent request. If the last task was concluded, say so instead of inventing new work. Include verbatim quotes from the most recent conversation so the next step is unambiguous.\n\nAfter the <analysis> block, output the summary as plain text with the nine numbered sections.\n\nIf the conversation already contains a previous compaction summary (it begins with \"This session is being continued from a previous conversation\"), treat that summary as authoritative: carry forward everything still relevant to the work, especially pending tasks, files and code sections, errors and their fixes, and the current state. Do not summarize the summary alone — merge it with what has happened since.\n\nREMINDER: Do NOT call any tools. Respond with plain text only — an <analysis> block followed by a <summary> block. Tool calls will be rejected and you will fail the task.";

/// The ids named by a `TaskOutput` / `TaskStop` call: `task_ids` (array),
/// `task_id`, or the legacy `id`; a bare number is an old shell task id and
/// maps to `b<n>` so restored transcripts keep working.
fn job_ids(input: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |value: &Value| {
        let id = match value {
            Value::String(raw) => jobs::normalize_id(raw),
            Value::Number(n) => n.as_u64().map(|n| format!("b{n}")),
            _ => None,
        };
        if let Some(id) = id {
            if !out.iter().any(|existing| existing == &id) {
                out.push(id);
            }
        }
    };
    if let Some(list) = input["task_ids"].as_array() {
        for value in list {
            push(value);
        }
    }
    push(&input["task_id"]);
    push(&input["id"]);
    out
}

fn terminal_id_of(id: &str) -> Option<u64> {
    id.strip_prefix('t')?.parse::<u64>().ok()
}

/// What a TaskStop call names: a subagent (by its session id) or a job.
#[derive(Debug)]
enum StopRequest {
    Agent(String),
    Job(String),
}

fn stop_request(input: &Value) -> Result<StopRequest, String> {
    if let Some(agent) = input["agent_id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(StopRequest::Agent(agent.to_string()));
    }
    let ids = job_ids(input);
    let Some(id) = ids.into_iter().next() else {
        return Err("pass agent_id (a subagent) or task_id (a job id: b1 / a2 / t3)".into());
    };
    Ok(StopRequest::Job(id))
}

fn job_status_text(status: &JobStatus) -> String {
    match status {
        JobStatus::Running => "运行中".to_string(),
        JobStatus::Done { ok, code } => {
            format!("完成,exit {code}{}", if *ok { "" } else { "(失败)" })
        }
        JobStatus::Stopped => "已停止".to_string(),
        JobStatus::Interrupted => "已中断".to_string(),
    }
}

fn format_job(job: &Job, since: u64) -> String {
    let status = job.status();
    let head = match &status {
        JobStatus::Running => format!("{} [running, {} bytes]", job.id, job.total_bytes()),
        JobStatus::Done { ok, code } => format!(
            "{} [finished, exit {} ({})]",
            job.id,
            code,
            if *ok { "ok" } else { "failed" }
        ),
        JobStatus::Stopped => format!("{} [stopped]", job.id),
        JobStatus::Interrupted => format!(
            "{} [interrupted: the app exited before it finished]",
            job.id
        ),
    };
    let tail = truncate_text(&job.read_since(since), 20_000);
    let file = job
        .output_file
        .as_ref()
        .map(|p| format!("\noutput file: {}", p.display()))
        .unwrap_or_default();
    if tail.trim().is_empty() {
        format!("{head} {}{file}", job.label)
    } else {
        format!("{head} {}{file}\n{tail}", job.label)
    }
}

fn last_lines(text: &str, count: usize) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.len().saturating_sub(count);
    lines[start..].join("\n")
}

fn truncate_text(text: &str, n: usize) -> String {
    if text.chars().count() <= n {
        text.to_string()
    } else {
        let mut out: String = text.chars().take(n).collect();
        out.push_str("\n…[truncated]");
        out
    }
}

/// The last `n` characters (the panel's live tail).
fn tail_chars(text: &str, n: usize) -> String {
    let count = text.chars().count();
    if count <= n {
        return text.to_string();
    }
    text.chars().skip(count - n).collect()
}

pub struct SessionSeed {
    pub id: String,
    pub mode: SessionMode,
    pub def: Arc<AgentDefinition>,
    pub vault_name: String,
    pub current_note: Option<String>,
    pub mcp_names: Vec<String>,
    pub skills: Arc<super::skills::SkillRegistry>,
    pub mcp: Arc<McpManager>,
    pub provider: Arc<Provider>,
    /// The catalog selection the provider was resolved from (the subagent
    /// resolution starts from the parent's).
    pub selection: super::models::ModelSelection,
    pub ctx: Arc<ToolContext>,
    pub app: Option<tauri::AppHandle>,
    pub context_window: u64,
    /// The composer's mode when the session starts (default: auto).
    pub permission_mode: Option<permissions::Mode>,
    /// Which persisted task list this session owns (a restored session passes
    /// its record id so the tasks continue; a new session uses its own id).
    pub task_list_id: Option<String>,
    /// The settings' debug switch at session start (see `AgentConfig`).
    pub log_requests: bool,
    /// The mode's configuration root. The command layer resolves it with the
    /// vault and the `agent_roots` override; `None` falls back to the vault
    /// default (tests and helper sessions).
    pub mode_root: Option<std::path::PathBuf>,
    /// The subagent concurrency ceiling at session start (the settings save
    /// pushes a later change into the open sessions).
    pub subagent_concurrency: usize,
}

/// Builds one session of the given mode from the effective definition.
/// Shared by `agent_start_session` (the id is assigned there).
pub fn create_session(seed: SessionSeed) -> Session {
    // The agent's runtime files live in the home's `projects/<project>/...`; the
    // project is the code project for coding sessions and the vault otherwise.
    let project = seed.ctx.workdir.clone().or_else(|| seed.ctx.vault.clone());
    let results = match &project {
        Some(root) => ResultStore::new(super::home::tool_results_dir(root, &seed.id)),
        None => ResultStore::new(seed.ctx.data_dir.join("tool-results")),
    };
    let task_list_id = seed.task_list_id.clone().unwrap_or_else(|| seed.id.clone());
    let tasks = TaskList::load(super::home::tasks_dir(&task_list_id));
    let todos_path = super::home::todo_file(&task_list_id);
    let todos: Vec<TodoItem> = todo::load(&todos_path);
    let agent_mode = super::home::AgentMode::from(seed.mode);
    let mode_root = seed.mode_root.clone().or_else(|| {
        seed.ctx
            .vault
            .as_deref()
            .map(|vault| super::home::mode_root(agent_mode, Some(vault)))
    });
    let settings_project = if seed.mode.reads_project() {
        project.as_deref()
    } else {
        None
    };
    let loaded_settings = match &mode_root {
        Some(root) => super::settings::load(agent_mode, root, settings_project),
        None => super::settings::LoadedSettings::default(),
    };
    let permission_mode = seed.permission_mode.unwrap_or_else(|| {
        permissions::Mode::from_settings(
            loaded_settings.settings.permissions.default_mode.as_deref(),
        )
    });
    let workdir_s = seed
        .ctx
        .workdir
        .as_ref()
        .map(|p| p.to_string_lossy().to_string());
    let study = seed.ctx.study_content.read().ok().and_then(|g| g.clone());
    let style = super::output_style::resolve(
        mode_root.as_deref(),
        settings_project,
        loaded_settings.settings.output_style.as_deref(),
    );
    let input = AssembleInput {
        def: &seed.def,
        vault_name: &seed.vault_name,
        current_note: seed.current_note.as_deref(),
        workdir: workdir_s.as_deref(),
        study: study.as_ref(),
        mcp_names: &seed.mcp_names,
        output_style: Some(&style),
    };
    let log_key = task_list_id.clone();
    Session {
        id: seed.id.clone(),
        mode: seed.mode,
        mode_root,
        def: seed.def.clone(),
        items: Mutex::new(Vec::new()),
        // Empty until a turn is sent, or until `seed_history` derives it from
        // the restored record.
        last_prompt: Mutex::new(None),
        system_prompt: RwLock::new(assemble(&input)),
        context_message: Mutex::new(None),
        vault_name: seed.vault_name,
        current_note: seed.current_note,
        mcp_names: seed.mcp_names,
        ctx: seed.ctx,
        skills: seed.skills,
        output_style: Mutex::new(style),
        mcp: seed.mcp,
        provider: RwLock::new(seed.provider),
        selection: Mutex::new(seed.selection),
        run: RunState::new(),
        seq: Arc::new(AtomicU64::new(0)),
        events: Arc::new(SessionEventBus::new(seed.id.clone())),
        origin: Mutex::new(Origin::Local),
        app: seed.app,
        context_window: AtomicU64::new(seed.context_window),
        last_usage: Mutex::new(None),
        usage_totals: Mutex::new(UsageTotals::default()),
        todos: Mutex::new(todos),
        todos_path,
        tasks: Mutex::new(tasks),
        task_list_id,
        pending_permissions: Mutex::new(HashMap::new()),
        pending_questions: Mutex::new(HashMap::new()),
        results,
        compact_failures: AtomicU32::new(0),
        force_evict: AtomicBool::new(false),
        attachments: Mutex::new(AttachmentState::default()),
        log_requests: AtomicBool::new(seed.log_requests),
        log_key,
        request_log: Mutex::new(None),
        omit_user_instructions: false,
        settings: Mutex::new(Arc::new(loaded_settings.settings)),
        loaded_instructions: Mutex::new(std::collections::HashSet::new()),
        hook_context: Mutex::new(Vec::new()),
        permission_mode: Mutex::new(permission_mode),
        plan_previous: Mutex::new(None),
        children: Mutex::new(HashMap::new()),
        agent_gate: super::concurrency::AgentGate::new(seed.subagent_concurrency),
        parent_id: None,
        parent_ref: Mutex::new(None),
        agent_dir: None,
        self_ref: Mutex::new(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn mcp_tools_are_declared_like_builtins_after_them() {
        let coding = crate::agent::defs::definition("coding").expect("coding");
        let empty = crate::agent::mcp::McpManager::empty();
        let names: Vec<String> = tool_defs_for(&coding, &empty)
            .into_iter()
            .map(|d| d.name)
            .collect();
        assert!(
            !names
                .iter()
                .any(|name| name == "McpSearch" || name == "McpCall"),
            "the gateway is gone: an MCP tool is called by its own name"
        );

        let catalog = vec![
            crate::agent::mcp::McpTool {
                name: "mcp__browseros__run".into(),
                description: "run".into(),
                input_schema: json!({"type": "object"}),
            },
            crate::agent::mcp::McpTool {
                name: "mcp__browseros__tabs".into(),
                description: "tabs".into(),
                input_schema: json!({"type": "object"}),
            },
        ];
        let mcp = crate::agent::mcp::McpManager::with_tools(catalog);
        let defs = tool_defs_for(&coding, &mcp);
        // The catalog follows the built-ins, sorted, each row carrying its
        // server so the cache marker lands on the last built-in.
        let tail: Vec<(&str, Option<&str>)> = defs
            .iter()
            .rev()
            .take(2)
            .rev()
            .map(|d| (d.name.as_str(), d.mcp_server.as_deref()))
            .collect();
        assert_eq!(
            tail,
            vec![
                ("mcp__browseros__run", Some("browseros")),
                ("mcp__browseros__tabs", Some("browseros")),
            ]
        );
        assert!(defs[..defs.len() - 2]
            .iter()
            .all(|d| d.mcp_server.is_none()));
        assert_eq!(
            defs.iter().map(|d| d.name.clone()).collect::<Vec<_>>(),
            tool_defs_for(&coding, &mcp)
                .into_iter()
                .map(|d| d.name)
                .collect::<Vec<_>>(),
            "the advertised list must be byte-stable for an unchanged catalog"
        );

        let study = crate::agent::defs::definition("study").expect("study");
        assert!(tool_defs_for(&study, &empty).is_empty());
    }

    /// The "edit and resend" rewind: the prompt and the whole turn it opened
    /// go away, so the model never sees the old question or a half reply.
    #[test]
    fn a_rewind_drops_the_prompt_and_everything_the_turn_produced() {
        let assistant = ChatItem::Message {
            role: "assistant".into(),
            content: vec![Content::Text {
                text: "qwert(还没说完".into(),
            }],
        };
        let tool_result = ChatItem::Message {
            role: "user".into(),
            content: vec![Content::ToolResult {
                tool_use_id: "t1".into(),
                content: "ok".into(),
                is_error: false,
                images: Vec::new(),
            }],
        };
        let mut items = vec![
            ChatItem::user_text("上一轮"),
            assistant.clone(),
            ChatItem::user_message("abcd", &[]),
            // A reminder the loop injects behind the prompt is part of the turn.
            ChatItem::user_text("<system-reminder>今天…</system-reminder>"),
            assistant.clone(),
            tool_result,
        ];
        let kept = truncate_at_prompt(&mut items, Some(2)).expect("rewind");
        assert_eq!(kept, 2);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0], ChatItem::user_text("上一轮"));
    }

    /// A seeded history comes from a session record, so the last message the
    /// user typed is the last prompt — injected reminders are never persisted
    /// and tool results are not prompts.
    #[test]
    fn a_seeded_history_finds_the_last_typed_message_as_the_anchor() {
        let items = vec![
            ChatItem::user_message("first", &[]),
            ChatItem::Message {
                role: "assistant".into(),
                content: vec![Content::ToolUse {
                    id: "t1".into(),
                    name: "Read".into(),
                    input: json!({"path": "a.rs"}),
                    input_error: None,
                }],
            },
            ChatItem::Message {
                role: "user".into(),
                content: vec![Content::ToolResult {
                    tool_use_id: "t1".into(),
                    content: "ok".into(),
                    is_error: false,
                    images: Vec::new(),
                }],
            },
            ChatItem::user_message("second", &[]),
        ];
        assert_eq!(seeded_prompt_anchor(&items), Some(3));
        assert_eq!(seeded_prompt_anchor(&[]), None);
    }

    /// Compaction replaces the history: an anchor from before it must fail
    /// instead of truncating a history it does not describe.
    #[test]
    fn an_anchor_that_does_not_name_a_prompt_is_rejected() {
        let mut items = vec![ChatItem::user_text("summary of everything")];
        assert!(truncate_at_prompt(&mut items, None).is_err());
        assert!(truncate_at_prompt(&mut items, Some(3)).is_err());
        assert_eq!(items.len(), 1);

        let mut with_reply = vec![
            ChatItem::user_message("abcd", &[]),
            ChatItem::Message {
                role: "assistant".into(),
                content: vec![Content::Text { text: "hi".into() }],
            },
        ];
        assert!(truncate_at_prompt(&mut with_reply, Some(1)).is_err());
        assert_eq!(with_reply.len(), 2);
    }

    #[test]
    fn the_report_is_the_last_message_never_a_stale_opening_line() {
        // Measured defect: three explore agents ran exactly 20 tool rounds,
        // were cut off at the cap, and the tool result handed the parent the
        // first line they wrote ("I'll explore the backend structure") because
        // the helper walked backwards to the newest message with any text.
        let assistant_text = |text: &str| ChatItem::Message {
            role: "assistant".into(),
            content: vec![Content::Text { text: text.into() }],
        };
        let assistant_tools = || ChatItem::Message {
            role: "assistant".into(),
            content: vec![Content::ToolUse {
                id: "t1".into(),
                name: "Read".into(),
                input: json!({"path": "a.rs"}),
                input_error: None,
            }],
        };
        let items = vec![
            ChatItem::user_text("explore the repo"),
            assistant_text("I'll explore the backend structure systematically."),
            assistant_tools(),
            ChatItem::Message {
                role: "user".into(),
                content: vec![Content::ToolResult {
                    tool_use_id: "t1".into(),
                    content: "…".into(),
                    is_error: false,
                    images: Vec::new(),
                }],
            },
        ];
        assert_eq!(
            last_assistant_text(&items),
            "",
            "a run that ended on a tool call has no report, not the opening line"
        );
        assert_eq!(count_tool_uses(&items), 1);

        // A real final report is the answer.
        let mut with_report = items.clone();
        with_report.push(assistant_text("# Report"));
        assert_eq!(last_assistant_text(&with_report), "# Report");
    }

    #[test]
    fn a_task_id_accepts_the_kind_prefixes_an_array_and_the_legacy_number() {
        // A bare number is a legacy shell id; a prefixed id passes through; a
        // duplicate (in either spelling) is listed once.
        assert_eq!(job_ids(&json!({"task_id": "b3"})), vec!["b3".to_string()]);
        assert_eq!(job_ids(&json!({"task_id": 4})), vec!["b4".to_string()]);
        assert_eq!(job_ids(&json!({"task_id": "t7"})), vec!["t7".to_string()]);
        assert_eq!(
            job_ids(&json!({"task_ids": ["a2", "b3", 3]})),
            vec!["a2".to_string(), "b3".to_string()]
        );
        assert_eq!(
            job_ids(&json!({"id": "a5"})),
            vec!["a5".to_string()],
            "the bare `id` spelling stays accepted"
        );
        assert!(job_ids(&json!({})).is_empty());
    }

    #[test]
    fn task_stop_names_a_subagent_or_a_job() {
        // agent_id wins; a blank one falls through to the job; no id at all is
        // an actionable error rather than an unknown-task lookup.
        match stop_request(&json!({"agent_id": "s1-7-agent-1"})) {
            Ok(StopRequest::Agent(id)) => assert_eq!(id, "s1-7-agent-1"),
            _ => panic!("agent_id must select the subagent"),
        }
        match stop_request(&json!({"agent_id": "  ", "task_id": 5})) {
            Ok(StopRequest::Job(id)) => assert_eq!(id, "b5"),
            _ => panic!("a blank agent_id must fall through"),
        }
        assert!(stop_request(&json!({}))
            .expect_err("no id is an error")
            .contains("agent_id"));
    }

    #[test]
    fn a_turn_budget_only_exists_when_someone_sets_one() {
        // CC's optional `maxTurns`: an unset budget never ends a turn, and an
        // explicit one ends it after exactly that many tool rounds (0 = the
        // interactive loop, which has no cap).
        assert!(!turn_budget_reached(0, 0));
        assert!(!turn_budget_reached(0, 10_000));
        assert!(!turn_budget_reached(3, 2));
        assert!(turn_budget_reached(3, 3));
        assert!(turn_budget_reached(3, 4));
    }

    #[test]
    fn a_fork_child_keeps_ccs_two_hundred_round_budget() {
        assert_eq!(child_turn_budget(0, true), FORK_MAX_TURNS);
        assert_eq!(child_turn_budget(0, false), 0);
        // A definition's own budget is the caller's explicit choice: keep it.
        assert_eq!(child_turn_budget(7, true), 7);
        assert_eq!(child_turn_budget(7, false), 7);
    }

    #[test]
    fn two_children_of_one_definition_get_distinct_session_ids() {
        // Regression: the id used to be `{parent}-sub-{definition}`, so two
        // general-purpose agents of one parent collided and the second spawn
        // replaced the first in the children map (SendMessage then reached the
        // wrong agent, and the panel could not tell them apart).
        let a = subagent_session_id("s1-7", "agent-1700000000000-1");
        let b = subagent_session_id("s1-7", "agent-1700000000000-2");
        assert_ne!(a, b);
        assert!(a.starts_with("s1-7-"));
        assert!(!a.contains("-sub-"));
    }

    #[test]
    fn running_guard_releases_on_scope_exit_including_a_panic_unwind() {
        // Historical defect: running was only reset manually at the end of send,
        // so a panic or a dropped task (a hanging request) left it true forever →
        // every later agent_send was rejected.
        let guard = |run: &Arc<RunState>| RunningGuard {
            run: run.clone(),
            session: std::sync::Weak::new(),
        };
        let run = RunState::new();
        assert!(run.try_claim());
        {
            let _g = guard(&run);
        }
        assert!(!run.is_running());

        assert!(run.try_claim());
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _g = guard(&run);
            panic!("simulated panic inside the session");
        }));
        assert!(result.is_err());
        assert!(
            !run.is_running(),
            "the guard must release the claim while unwinding a panic"
        );
    }

    /// The release/handoff race the state machine exists to close: a
    /// completion that lands while the turn is still running is queued and the
    /// release hands it to the wake turn, so it can never be stranded.
    #[test]
    fn a_notice_queued_during_a_turn_is_handed_off_on_release() {
        let run = RunState::new();
        assert!(run.try_claim());
        assert_eq!(run.push_or_claim("job b1 done".into()), None);
        // Two notices: the first starts one wake turn, the second stays queued
        // for the turn after it.
        assert_eq!(run.push_or_claim("job b2 done".into()), None);
        let first = run.release().expect("the queued notice starts a wake turn");
        assert_eq!(first, "job b1 done");
        assert!(run.is_running());
        assert_eq!(run.release().as_deref(), Some("job b2 done"));
        assert_eq!(run.release(), None);
        assert!(!run.is_running());
    }

    #[test]
    fn a_muted_run_drops_notices_and_claims_again_when_resumed() {
        // A finished subagent must not start a wake turn for the jobs it left
        // behind; SendMessage (try_claim) unmutes it.
        let run = RunState::new();
        run.mute();
        assert_eq!(run.push_or_claim("leftover".into()), None);
        assert!(!run.is_running());
        assert!(run.try_claim());
        assert!(run.is_running());
    }

    #[test]
    fn mode_parse_accepts_the_three_shapes_and_rejects_the_rest() {
        assert_eq!(SessionMode::parse(None), Ok(SessionMode::Study));
        assert_eq!(SessionMode::parse(Some("")), Ok(SessionMode::Study));
        assert_eq!(
            SessionMode::parse(Some("creative")),
            Ok(SessionMode::Creative)
        );
        assert_eq!(SessionMode::parse(Some("coding")), Ok(SessionMode::Coding));
        assert!(SessionMode::parse(Some("agent")).is_err());
        assert_eq!(SessionMode::Coding.definition_id(), "coding");
    }

    #[test]
    fn at_mentions_pick_word_initial_tokens_once() {
        assert_eq!(
            Session::extract_at_mentions("look at @src/lib.rs and @src/lib.rs again"),
            vec!["src/lib.rs".to_string()]
        );
        assert_eq!(
            Session::extract_at_mentions("email me at a@b, @todo ok"),
            vec!["todo".to_string()]
        );
        assert!(Session::extract_at_mentions("no mentions /skill run").is_empty());
    }

    #[test]
    fn truncate_chars_cuts_on_a_char_boundary() {
        let long = "汉".repeat(50);
        let out = Session::truncate_chars(&long, 10);
        assert!(out.starts_with("汉".repeat(10).as_str()));
        assert!(out.ends_with("[truncated]"));
        assert_eq!(Session::truncate_chars("short", 10), "short");
    }

    #[test]
    fn strip_analysis_removes_the_drafting_block_and_keeps_the_summary() {
        let text =
            "<analysis>\nthinking...\n</analysis>\n\n1. Primary Request and Intent:\nbuild it\n";
        assert_eq!(
            strip_analysis(text),
            "1. Primary Request and Intent:\nbuild it"
        );
        assert_eq!(strip_analysis("no tags here"), "no tags here");
        assert_eq!(strip_analysis("  spaced  "), "spaced");
    }

    #[test]
    fn the_last_assistant_text_does_not_reach_back_past_a_trailing_tool_call() {
        // The old shape here asserted the opposite ("skips trailing tool-only
        // messages") and that assertion is what produced the user-visible bug:
        // a subagent cut off after twenty tool rounds reported its opening line
        // as the answer. A trailing tool-only message means "no report".
        let items = vec![
            ChatItem::user_text("do it"),
            ChatItem::Message {
                role: "assistant".into(),
                content: vec![Content::Text {
                    text: "first answer".into(),
                }],
            },
            ChatItem::Message {
                role: "assistant".into(),
                content: vec![Content::ToolUse {
                    id: "t1".into(),
                    name: "Read".into(),
                    input: json!({"file_path": "a"}),
                    input_error: None,
                }],
            },
        ];
        assert_eq!(last_assistant_text(&items), "");
    }

    #[test]
    fn a_fork_drops_a_trailing_assistant_turn_without_results() {
        let mut items = vec![
            ChatItem::user_text("do it"),
            ChatItem::Message {
                role: "assistant".into(),
                content: vec![Content::ToolUse {
                    id: "t1".into(),
                    name: "Read".into(),
                    input: json!({"file_path": "a"}),
                    input_error: None,
                }],
            },
        ];
        drop_incomplete_tail(&mut items);
        assert_eq!(items.len(), 1);
    }

    #[test]
    fn the_escalation_never_lowers_the_configured_output_ceiling() {
        assert_eq!(escalated_ceiling(8_192), 64_000);
        assert_eq!(escalated_ceiling(64_000), 64_000);
        assert_eq!(escalated_ceiling(128_000), 128_000);
    }
}
