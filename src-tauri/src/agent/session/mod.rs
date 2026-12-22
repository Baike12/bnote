//! Agent session: conversation state + the tool-call turn loop.
//!
//! A session is shaped by its [`AgentDefinition`]: the definition decides the
//! system prompt (through the assembly pipeline in `prompt.rs`), the tool
//! surface, compaction and subagent policy. Study, creative and coding only
//! choose an id from `~/.bnote/agents/<id>/`; there is no per-mode
//! prompt builder left.
//!
//! The loop follows Claude Code's contract (see `query.ts` there):
//! `needsFollowUp` (a tool_use block arrived) is the only natural exit; the
//! next request is `history ++ assistants ++ tool_results`; independent tools
//! run in parallel; every tool_use gets exactly one tool_result.

mod agent_lifecycle;
mod background;
mod breakdown;
mod compaction;
mod context;
mod dispatch;
mod goal;
mod history;
mod loops;
mod schedule;
mod send;
mod speculative;
mod state;
mod subagent;
#[cfg(test)]
mod tests;
mod text;

pub use breakdown::{ContextBreakdown, ToolTokenCost};
pub use state::{InputAdmission, InputMode, PendingInput, QueuedTurn, RunState, RunningGuard};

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
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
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

use super::compact::{
    estimate_tokens, is_user_prompt, split_before_last_round, trim_oldest_round,
    MAX_SUMMARY_RETRIES,
};
use super::evict::{prune_old_results, KEEP_RECENT_RESULTS};
use compaction::CompactTrigger;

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
    /// Computer Use: persist the target app's allow decision across sessions.
    /// Ignored for system-input approval, which is session-scoped only.
    pub remember: bool,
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
    /// The mode's configuration root (`~/.bnote/agents/<mode>` or the
    /// `agent_roots` override): settings, AGENTS.md, skills and output styles
    /// are read from here. Fixed when the session starts, like the model
    /// snapshot.
    pub mode_root: Option<std::path::PathBuf>,
    pub def: Arc<AgentDefinition>,
    /// The conversation history. **Every write goes through `history.rs`**:
    /// replacement and truncation bump `history_rewrite`, appends only bump
    /// `history_version`, and a speculative compaction candidate is adopted
    /// only when the generation it was prepared from is still current.
    pub items: Mutex<Vec<ChatItem>>,
    /// Bumped on every write, appended ones included.
    history_version: AtomicU64,
    /// Bumped only when the history is replaced or truncated (compaction
    /// install, seed, rewind, rollback). An append never changes the prefix,
    /// which is what lets a prepared summary stay adoptable.
    history_rewrite: AtomicU64,
    /// The absolute item index the eviction layer has cleared up to (0 = it
    /// never ran). A boundary, not "keep the newest N": a count from the end
    /// shifts with every appended result and rewrites the provider's prefix
    /// cache on every request.
    evict_before: AtomicUsize,
    /// How many of the oldest rounds the overflow ladder is dropping from this
    /// request's projection (never from the stored history). 0 = none.
    lossy_drops: AtomicUsize,
    /// Whether the "approaching the compaction threshold" notice already
    /// fired at the current occupancy; reset once usage falls back.
    compaction_warned: AtomicBool,
    /// The compaction entry's lock. A manual `/compact`, the auto trigger and
    /// the speculative preparation all take it, so exactly one summary request
    /// runs at a time even when a turn ends while the user compacts manually.
    compaction_lock: tokio::sync::Mutex<()>,
    /// A summary prepared while the session was idle (see `speculative.rs`);
    /// adopted at the threshold if the history only appended since.
    speculative: Mutex<Option<speculative::SpeculativeCandidate>>,
    /// Set when a turn ends above the speculation share; the guard's idle hook
    /// spawns the preparation outside `Drop`.
    spec_pending: AtomicBool,
    spec_preparing: AtomicBool,
    /// Consecutive failed preparations (2 stops the speculation; not the
    /// auto-compaction breaker's budget).
    spec_failures: AtomicU32,
    /// The history version the newest compaction installed (`u64::MAX` = none
    /// yet). The auto trigger and speculation skip while the history is
    /// unchanged: there is nothing newer than the summary to summarize, and a
    /// turn that keeps working is allowed to compact again as soon as it
    /// appends. A per-turn flag instead kept a long tool loop un-compacted
    /// until the next user message, letting the context grow far past the
    /// threshold.
    compacted_version: AtomicU64,
    /// The plan the user last approved (`ExitPlanMode`): re-injected after a
    /// compaction so the model keeps the plan it is implementing.
    approved_plan: Mutex<Option<std::path::PathBuf>>,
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
    /// The live inventory: a skill added, edited or removed while the session
    /// runs reaches the `Skill` tool and the model's catalog after a refresh.
    pub skills: Arc<super::skills::SkillCatalog>,
    /// What the model has been told about the inventory: the opening listing
    /// (recorded when the context is assembled) plus every announced delta.
    skills_seen: Mutex<super::skills::SeenSkills>,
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
    /// The session's goal (one per session, `None` until the user sets one).
    /// Subagents never own a goal: the parent's objective stays the parent's.
    pub goal: Mutex<Option<crate::agent::goal::Goal>>,
    /// Where the goal is persisted; `None` on a subagent, which has no file.
    goal_path: Option<std::path::PathBuf>,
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
    /// Set for subagents whose definition is read-only: `.agents/AGENTS.md` is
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
    /// The per-request preemption token for the current model stream. Typing
    /// a message while the model writes aborts only this token; the turn keeps
    /// running and re-requests with the new message.
    request_abort: Mutex<Option<Arc<super::cancel::Abort>>>,
    /// Incremented when the next turn starts; a yield request is matched
    /// against it so it can never leak into the following turn.
    active_turn_id: AtomicU64,
    /// The id and generation of a "start now" request: the running turn yields
    /// at its next boundary, and the queued input opens the next turn.
    yield_turn_id: AtomicU64,
    /// Monotonic wake counter for foreground agent waits. Detaching bumps it
    /// and notifies; each waiting Agent call returns a synthetic tool result and
    /// leaves its agent running as a background task.
    detach_epoch: AtomicU64,
    detach_notify: tokio::sync::Notify,
    /// Foreground agents currently awaited by this turn: child id → job id.
    attached: Mutex<HashMap<String, String>>,
    /// Every child's current job id (resume replaces it): used to cancel a
    /// rewound branch and claim its wake notification.
    agent_jobs: Mutex<HashMap<String, String>>,
    /// Prompt generation: a child records the generation it was spawned from,
    /// so edit-and-resend can cancel exactly the branch it cut.
    prompt_epoch: AtomicU64,
    last_prompt_epoch: AtomicU64,
    spawn_prompt_epoch: AtomicU64,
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
        // Defensive: a definition may deliberately register no tools. The
        // provider then omits the tools field instead of sending an empty one.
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
        let listing = super::defs::subagent_listing_for(def);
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
        self.replace_history(items);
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
        let epoch = self.last_prompt_epoch.load(Ordering::SeqCst);
        let kept = self.truncate_history_at_prompt(anchor)?;
        if let Ok(mut guard) = self.last_prompt.lock() {
            *guard = None;
        }
        // The rewritten branch owns nothing: cancel every agent spawned from
        // it and drop its pending wake notifications and queued inputs.
        self.cancel_branch_agents(epoch);
        self.run.clear_inputs();
        self.emit_queue();
        // The context just got smaller: the old occupancy would make the next
        // turn compact immediately.
        if let Ok(mut slot) = self.last_usage.lock() {
            *slot = None;
        }
        Ok(kept)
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
}

pub struct SessionSeed {
    pub id: String,
    pub mode: SessionMode,
    pub def: Arc<AgentDefinition>,
    pub vault_name: String,
    pub current_note: Option<String>,
    pub mcp_names: Vec<String>,
    pub skills: Arc<super::skills::SkillCatalog>,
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
    // A restored session finds the goal it was working toward; an interrupted
    // one is paused by the loader, never resumed into token spend on startup.
    let goal_path = super::home::goal_file(&task_list_id);
    let goal = super::goal::load_resumed(&goal_path);
    let agent_mode = super::home::AgentMode::from(seed.mode);
    let mode_root = seed
        .mode_root
        .clone()
        .or_else(|| Some(super::home::mode_root(agent_mode)));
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
    let invest_context = if seed.mode == SessionMode::Invest {
        crate::invest::research::session_context(
            seed.ctx.invest_db.as_ref(),
            seed.ctx.invest_scope.as_deref(),
        )
    } else {
        None
    };
    let input = AssembleInput {
        def: &seed.def,
        vault_name: &seed.vault_name,
        current_note: seed.current_note.as_deref(),
        workdir: workdir_s.as_deref(),
        study: study.as_ref(),
        mcp_names: &seed.mcp_names,
        output_style: Some(&style),
        invest_context: invest_context.as_deref(),
    };
    let log_key = task_list_id.clone();
    Session {
        id: seed.id.clone(),
        mode: seed.mode,
        mode_root,
        def: seed.def.clone(),
        items: Mutex::new(Vec::new()),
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
        compacted_version: AtomicU64::new(u64::MAX),
        approved_plan: Mutex::new(None),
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
        skills_seen: Mutex::new(super::skills::SeenSkills::default()),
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
        goal: Mutex::new(goal),
        goal_path: Some(goal_path),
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
        request_abort: Mutex::new(None),
        active_turn_id: AtomicU64::new(0),
        yield_turn_id: AtomicU64::new(0),
        detach_epoch: AtomicU64::new(0),
        detach_notify: tokio::sync::Notify::new(),
        attached: Mutex::new(HashMap::new()),
        agent_jobs: Mutex::new(HashMap::new()),
        prompt_epoch: AtomicU64::new(1),
        last_prompt_epoch: AtomicU64::new(1),
        spawn_prompt_epoch: AtomicU64::new(0),
    }
}
