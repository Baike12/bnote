import { invoke } from "@tauri-apps/api/core";
import type { AgentImage } from "@/study/agentImages";
import type {
  InvestBacktestRun,
  InvestBar,
  InvestDocInfo,
  InvestEvent,
  InvestFinancial,
  InvestForecast,
  InvestFundFlowDay,
  InvestGraphView,
  InvestIngestRunResult,
  InvestInstrument,
  InvestAccountView,
  InvestKlineSyncSummary,
  InvestLongbridgeSyncSummary,
  InvestWatchlistView,
  InvestPeriod,
  InvestQuoteSummary,
  InvestScope,
  InvestSearchHit,
  InvestSector,
  InvestSkillBundle,
  InvestSnapshot,
} from "@/invest/types";

export type { AgentImage };

export interface VaultInfo {
  path: string;
  name: string;
  /**
   * `<agent home>/vaults/<vault key>`: this vault's content state (materials,
   * boards, daily links, reading positions). Empty for an older backend.
   */
  stateDir: string;
}

/**
 * The agent home root (`$HOME/.bnote`), known at startup before any vault
 * opens. The file API routes a path under it to the home commands, so callers
 * keep passing absolute paths and never choose the command themselves.
 */
let agentHomeRoot: string | null = null;

export function setAgentHomeRoot(root: string | null): void {
  agentHomeRoot = root ? root.replace(/\/+$/, "") : null;
}

export function getAgentHomeRoot(): string | null {
  return agentHomeRoot;
}

function isHomePath(path: string): boolean {
  if (!agentHomeRoot) return false;
  const p = path.replace(/\\/g, "/");
  return p === agentHomeRoot || p.startsWith(`${agentHomeRoot}/`);
}

export interface FileNode {
  name: string;
  relPath: string;
  kind: "file" | "dir";
  /** null = the directory's children are not loaded yet (lazy), call readDir to get them */
  children: FileNode[] | null;
}

export interface CreatedEntry {
  path: string;
  relPath: string;
}

export interface VaultIndex {
  files: string[];
  dirs: string[];
  /** Media files such as images and PDFs (vault-relative path), used to resolve file-name references like `![[x.png]]`. */
  assets: string[];
}

/** Whitelisted global config files at the agent home root (`~/.bnote/`). */
export type HomeConfigFile =
  "vimrc" | "snippets.js" | "keybindings.json" | "agent.md" | "AGENTS.md";

export interface InputSourceInfo {
  id: string;
  name: string;
  isCjk: boolean;
}

export interface SetImeOutcome {
  /** Whether the system source moved. false when it was already active, or
   *  when the context missed and the select was deferred to the next
   *  context-ready update (the menu bar stays on the previous source). */
  switched: boolean;
  /** The TIS call itself, in ms — it runs inside the helper process, so this
   *  number names the input method's activation, not a UI freeze. 0 when the
   *  select was deferred. */
  tisMs: number;
  /** Whether the app's own input context accepted the source before the system
   *  menu bar changed. `null` means no input context existed yet; `false`
   *  means the transition failed. In both cases the system source stays
   *  unchanged and the native coordinator keeps the intent pending until
   *  AppKit exposes the next usable context. */
  contextApplied: boolean | null;
  /** Main-thread cost of the context hand-off, in ms. The normal path is one
   *  property transition; a destructive rebuild is a rare recovery path. */
  contextMs: number;
  /** The source the app's input context reported afterwards; `null` when no
   *  input context existed. Diagnostic only. */
  contextSource: string | null;
}

// ---------------------------------------------------------------------------
// Study mode / agent
// ---------------------------------------------------------------------------

/**
 * Middle-column content. PDFs are displayed as PDFs (the reader renders them
 * with pdf.js) — no markdown conversion happens anywhere in this flow.
 */
export type StudyContent =
  { kind: "pdf"; path: string; title: string } | { kind: "url"; url: string; title: string };

/** The agent shapes; the id is also the mode folder name. */
export type AgentMode = "coding" | "creative" | "study" | "invest";

/** One thinking level: its id and the RFC 7396 patch it merges into the request body. */
export interface ThinkingLevel {
  id: string;
  /** An object; a `null` value deletes that field from the request. */
  patch: Record<string, unknown>;
}

/** One model of a provider (see `src-tauri/src/agent/models.rs`). */
export interface ModelEntry {
  /** The wire model id and the key a selection refers to. */
  id: string;
  name: string;
  context_window: number;
  max_tokens: number;
  /** Accepts images (the picker shows a 「视觉」 tag). */
  vision: boolean;
  /** Ordered lowest → highest. */
  thinking: ThinkingLevel[];
  default_thinking: string;
}

export interface ProviderEntry {
  id: string;
  name: string;
  /** "anthropic" | "openai" */
  protocol: string;
  base_url: string;
  api_key: string;
  models: ModelEntry[];
}

/** One quota window of a provider (e.g. the 5-hour and weekly MiniMax plan windows). */
export interface QuotaWindow {
  label: string;
  remainingPercent: number;
}

/** The provider's remaining quota, as reported by its gateway. */
export interface ProviderQuota {
  providerId: string;
  providerName: string;
  /** The limiting window's remaining share (0..100). */
  remainingPercent: number;
  windows: QuotaWindow[];
}

/** What a session (or a subagent) runs on: ids, resolved against the catalog. */
export interface ModelSelection {
  provider_id: string;
  model_id: string;
  thinking: string;
}

/** The subagent model choices: a global default plus one per agent definition (absent = inherit the parent session). */
export interface SubagentModels {
  default: ModelSelection | null;
  by_definition: Record<string, ModelSelection>;
}

export interface AgentConfig {
  /** The provider → model → thinking level catalog (the source of truth). */
  providers: ProviderEntry[];
  /** The model a new session picks when its mode has no entry in `mode_selections`. */
  default_selection: ModelSelection | null;
  /** Per-mode remembered selection (mode id → selection); each mode switches its own provider. */
  mode_selections: Record<string, ModelSelection>;
  /** Which models subagents run on. */
  subagent_models: SubagentModels;
  /** How many subagents may run at once (1–10). Calls beyond it queue and start as slots free. */
  subagent_concurrency: number;
  /** Legacy single-model fields; mirror of the default selection (older builds read them). */
  provider: string;
  model: string;
  base_url: string;
  api_key: string;
  max_tokens: number;
  /** The model's context window (tokens), used to show the occupancy. */
  context_window: number;
  /**
   * Per-mode configuration root overrides (mode id → absolute path). The
   * default is `<home>/agents/<mode>`; this is the only agent setting
   * that stays in the home directory, because a path cannot be stored inside
   * the directory it moves.
   */
  agent_roots: Record<string, string>;
  /**
   * Debug switch: record every model request and response of a conversation
   * into `<home>/logs/requests/<session>.jsonl` (full prompt, tools,
   * raw SSE, assembled turn). Shared by the three modes.
   */
  log_requests: boolean;
}

/** One entry of the built-in dictionary (select-to-translate → word). */
export interface DictEntry {
  word: string;
  phonetic: string;
  translation: string;
  pos: string;
}

/**
 * The result of one select-to-translate. A word is only looked up in the
 * built-in dictionary; a word that is not listed is a `miss` and never falls
 * back to an API call. Only sentences/phrases go to `sentence`.
 */
export type TranslateSelection =
  | { kind: "word"; entry: DictEntry }
  | { kind: "miss"; word: string }
  | { kind: "sentence"; translation: string }
  | { kind: "none" };

/** Sentence translation API config (independent of the study assistant, stored in translate.json). */
export interface TranslateConfig {
  protocol: string;
  base_url: string;
  api_key: string;
  model: string;
  /** false by default; when enabled, think/thinking/enable_thinking is sent according to the protocol. */
  thinking: boolean;
  timeout_ms: number;
  extra_body: Record<string, unknown>;
}

/** Where a skill was found: the mode root, the code project, the shared `~/.agents`, a configured extra directory, or bundled with the app. */
export type SkillSource = "vault" | "project" | "home" | "custom" | "builtin";

export interface SkillInfo {
  name: string;
  description: string;
  path: string;
  source: SkillSource;
  /** The scanned root the skill belongs to (the settings page groups by it). */
  root: string;
  /** Frontmatter `user-invocable` (default true): offered in the `/` menu. */
  userInvocable: boolean;
  /**
   * Frontmatter `disable-model-invocation`: hidden from the model's catalog
   * and refused by the `Skill` tool. `/name` still works — the client expands
   * the body itself.
   */
  disableModelInvocation: boolean;
  /**
   * Listed in the mode's `disabledSkills`: the settings page shows it with the
   * switch off, and nothing (model, `/` menu, `/name`) can load it.
   */
  disabled: boolean;
  /** Frontmatter `argument-hint`: the dim hint shown after `/name `. */
  argumentHint: string;
  /** Frontmatter `arguments`: progressive `[name]` placeholders and `$name`. */
  argumentNames: string[];
}

export interface SessionInfo {
  sessionId: string;
  skills: SkillInfo[];
  mcpTools: string[];
  mcpErrors: string[];
  /** The model config actually used by this session (changing the settings does not affect an open session). */
  model?: SessionModelConfig;
  /** The catalog selection the session runs on (what a restore resolves again). */
  selection?: ModelSelection;
  /** The agent definition the session runs with (id/name shown in the panel). */
  definition?: { id: string; name: string; description: string; tools: string[] };
  /**
   * The todo list this session resumed from disk (a restored session shows its
   * plan at once; a fresh one gets an empty array).
   */
  todos?: AgentTodoItem[];
  /**
   * The goal this session resumed from disk (a restored or forked session
   * shows it at once); absent = no goal.
   */
  goal?: AgentGoal | null;
}

/** The session-level model config snapshot (written into the first line of the session record; a restored session continues with it). */
export interface SessionModelConfig {
  provider: string;
  model: string;
  baseUrl: string;
  maxTokens: number;
  contextWindow: number;
  /** The thinking level the session ran on (a level id of its model). */
  thinking?: string;
  /** The catalog entry the session was resolved from (absent on records written before the catalog). */
  providerId?: string;
  modelId?: string;
}

/**
 * Auxiliary session: forks a new session from the `items`-th history entry
 * (a prefix, including that entry) of some session. The original session is
 * left untouched; `items` comes from the backend history count carried by
 * the turn_end/error events.
 */
export interface AgentForkSpec {
  from: string;
  items: number;
}

export interface AgentQueuedInput {
  id: number;
  text: string;
  imageCount: number;
}

export type AgentEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  /** A thinking block closed; `signature` is its integrity seal (empty when the gateway sends none). */
  | { type: "thinking_block_end"; signature: string }
  | { type: "tool_start"; id: string; name: string; input: unknown }
  | {
      type: "tool_end";
      id: string;
      ok: boolean;
      output: string;
      images?: AgentImage[];
      diff?: AgentDiffRow[];
      diffStats?: AgentDiffStats;
    }
  /**
   * Token usage of one model request (the current context occupancy) plus the
   * session totals every request accumulated — the token-weighted cache hit
   * rate is computed from the totals, never from the latest request alone.
   */
  | {
      type: "usage";
      input: number;
      output: number;
      cacheRead: number;
      /** The wire model that served this request. */
      model: string;
      sessionInput: number;
      sessionCacheRead: number;
      sessionRequests: number;
      /** Decode window of this request (response head → stream end), ms; null when no response head arrived. */
      decodeMs: number | null;
    }
  /** A subagent started (its deltas then arrive under that agent's own session id). `label` is the user-visible name; `agentId` is routing only and must never be rendered. */
  | {
      type: "subagent_start";
      agentId: string;
      /** The `Agent` tool call that launched it: the card is drawn at that call. */
      toolUseId: string;
      label: string;
      /** The definition id (general-purpose / explore / fork …). */
      kind: string;
      model: string;
      background: boolean;
    }
  /** A foreground agent call was detached to a background task; the agent keeps running. */
  | { type: "subagent_detached"; agentId: string; taskId: string }
  /** The queue of messages waiting in the backend changed. */
  | { type: "input_queue"; inputs: AgentQueuedInput[] }
  /** A subagent finished (or failed): its final report, wall-clock duration and total tokens. */
  | {
      type: "subagent_end";
      agentId: string;
      ok: boolean;
      /** The user stopped this agent (ok is false then; the row says 已停止). */
      stopped: boolean;
      report: string;
      durationMs: number;
      tokens: number;
    }
  /** A dim status line: a subagent started/finished, a background task done. Never enters the history. */
  | { type: "notice"; text: string }
  /**
   * The provider is retrying a failed request: `text` once the failure has
   * persisted (one status row follows the latest attempt), `null` when the
   * request recovers or the retry burst ends. A transient retry emits nothing.
   */
  | { type: "retry"; text: string | null }
  /** Compaction began: the panel labels the generating state "正在压缩上下文…" instead of an unlabelled spinner. */
  | { type: "compact_start"; auto: boolean }
  /**
   * Compaction finished: the history went from `before` to `after` items;
   * `summary` replaces the older rounds. `history` is the replacement itself —
   * the record line stores it so a restart continues from the compact form
   * instead of replaying the transcript that overflowed.
   */
  | {
      type: "compact_end";
      auto: boolean;
      before: number;
      after: number;
      summary: string;
      history?: AgentChatItem[];
    }
  /** Compaction failed; it always follows a `compact_start` so the state can never stick. */
  | { type: "compact_failed"; auto: boolean; message: string }
  /** The whole background-job table after a start/finish/stop (the panel's job strip is a view of it). */
  | { type: "jobs"; jobs: AgentJobInfo[] }
  /** Live output tail of one job, throttled per job. Replaces the row's tail; it is never appended to. */
  | { type: "job_output"; id: string; tail: string; total: number }
  /** The todo tool's list after a `todo` call (the rendering source). */
  | { type: "todos"; todos: AgentTodoItem[] }
  /** The session goal after any change; null = it was cleared. */
  | { type: "goal"; goal: AgentGoal | null }
  /** EnterPlanMode / ExitPlanMode switched plan mode (the panel shows a chip). */
  | { type: "plan_mode"; enabled: boolean }
  /** A tool marked `ask` needs the user's approval; answer with agentApi.permissionReply. */
  | { type: "permission_request"; id: string; tool: string; input: unknown }
  /** `ask_user_question` is waiting; answer with agentApi.questionReply. */
  | { type: "question"; id: string; questions: unknown }
  /**
   * The model completed an answer (a reply with no tool calls) and the turn
   * continues anyway because the backend injected a reminder (a Stop hook
   * block or the todo gate). Display-only boundary: everything streamed so far
   * is a finished answer and the continuation opens a new segment below. The
   * model history and the record's rounds are unchanged.
   */
  | { type: "turn_segment"; reason: string }
  | { type: "turn_end"; reason: string; items: number }
  | { type: "error"; message: string; items: number }
  /** A turn is starting (the send won the busy CAS); clears the previous error. */
  | { type: "turn_start"; items: number }
  /** A user message entered the session; the sending view ignores its own echo by `clientId`. */
  | { type: "user_message"; text: string; clientId: string; images?: AgentImage[] }
  /** The other view answered a permission card: retract it. */
  | { type: "permission_resolved"; id: string; allow: boolean }
  /** The other view answered a question: retract it. */
  | { type: "question_resolved"; id: string }
  /** The phone took the session over; the desktop must stop writing its transcript. */
  | { type: "origin_changed"; origin: "local" | "remote" };

/**
 * One background job of a session: a detached (or timed-out) shell command, a
 * subagent run, or an integrated terminal the agent opened. Ids carry the kind
 * prefix (`b3` / `a2` / `t1`) and are what `TaskOutput` / `TaskStop` address.
 */
export interface AgentJobInfo {
  id: string;
  kind: "shell" | "agent" | "terminal";
  label: string;
  status:
    | { state: "running" }
    | { state: "done"; ok: boolean; code: number }
    | { state: "stopped" }
    | { state: "interrupted" };
  startedAt: number;
  totalBytes: number;
  /** Last 512 characters (empty for terminals, whose live tail arrives as `job_output`). */
  tail: string;
  outputFile: string | null;
  owner: string;
  /**
   * Whether this row is a background task. The backend only sends those (a
   * foreground command is a supervision job on its tool card), so rows are
   * already filtered; the field documents the wire and guards against a
   * regression that re-lists foreground commands.
   */
  background: boolean;
}

/** One item of the todo tool's list (Claude Code's TodoWrite schema). */
export interface AgentTodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
  active_form: string;
}

/** The session goal's lifecycle (the backend's persisted state). */
export type AgentGoalStatus =
  "active" | "verifying" | "paused" | "blocked" | "budget_limited" | "complete";

/**
 * One session's goal. The backend owns it and writes it to
 * `<agent home>/goals/<task list id>.json`; the panel is a view.
 */
export interface AgentGoal {
  /** Changes when the goal is replaced; stale async results are dropped by it. */
  id: string;
  objective: string;
  status: AgentGoalStatus;
  /** null = no token ceiling. */
  tokenBudget: number | null;
  tokensUsed: number;
  /** Automatic continuation turns used in this window. */
  turnsUsed: number;
  maxTurns: number;
  stalledTurns: number;
  /** The completion/blocked evidence (model) or the user's confirmation. */
  evidence: string;
  /** Why the current status holds (paused/blocked/verifier reason). */
  note: string;
  createdAt: number;
  updatedAt: number;
}

/** A scheduled task's timing: a local-time 5-field cron, or one instant. */
export type ScheduleSpec = { kind: "cron"; expr: string } | { kind: "at"; atMs: number };

export type ScheduleTaskStatus = "active" | "paused" | "completed";
export type ScheduleRunStatus = "ok" | "failed" | "skipped";
export type ScheduleTrigger = "scheduled" | "manual";

export interface ScheduleRun {
  id: string;
  /** The scheduled instant of this run (epoch ms). */
  at: number;
  trigger: ScheduleTrigger;
  status: ScheduleRunStatus;
  sessionId?: string;
  /** The transcript record id, so the run can be found in the session list. */
  transcriptId?: string;
  error?: string;
  durationMs?: number;
}

/**
 * One scheduled agent task. The backend owns it and writes it to
 * `<agent home>/schedules.json`; the panel is a view. A run starts a session
 * in `mode` (and `workdir` for coding) and keeps one live session per task
 * while the app runs.
 */
export interface ScheduledTask {
  id: string;
  title: string;
  prompt: string;
  schedule: ScheduleSpec;
  status: ScheduleTaskStatus;
  maxRuns?: number;
  runsDone: number;
  nextRunAt?: number;
  lastRunAt?: number;
  lastError?: string;
  mode: AgentMode;
  workdir?: string;
  investScope?: string;
  runs: ScheduleRun[];
  createdAt: number;
  updatedAt: number;
}

export interface ScheduleDraft {
  title: string;
  prompt: string;
  /** Exactly one of cron / delayMinutes / atMs. */
  cron?: string | null;
  delayMinutes?: number | null;
  atMs?: number | null;
  maxRuns?: number | null;
  mode?: AgentMode;
  workdir?: string | null;
  investScope?: string | null;
}

/** A PDF imported into the vault (`<vault>/pdfs/<stem>.pdf`). */
export interface ImportedPdf {
  pdfPath: string;
  /** Vault-relative path (for the history list / cross-vault migration). */
  relPath: string;
  title: string;
}

/** The placeholder rectangle of the embedded web preview in the middle column (logical pixels, relative to the top-left of the window's content area). */
export interface PreviewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The private directory of one study material (`<state>/materials/...`). */
export interface MaterialInfo {
  kind: "pdfs" | "webpages" | "wxreads";
  dir: string;
  relDir: string;
  title: string;
}

/** One saved session (file metadata; the body is read on demand). */
export interface SavedSessionMeta {
  id: string;
  title: string;
  /** The file id of the session this one was forked from; null for the main session (the session family is restored from it). */
  parent: string | null;
  /** The summary of the source message of an auxiliary session. */
  basedOn: string | null;
  /** The user's newest message (single line, clipped); null when the record has none. */
  lastInput: string | null;
  /** The number of prefix entries copied over when forking; the session's own messages count from this one on. */
  forkAt: number | null;
  createdAt: number;
  updatedAt: number;
  bytes: number;
  /** `"remote"` when the backend recorded the session for a phone. */
  origin?: "local" | "remote";
}

/** A model-side history entry; sent back to the backend when a session is restored (`agent_start_session.history`). */
export interface AgentChatItem {
  type: "message";
  role: "user" | "assistant";
  content: AgentContentBlock[];
}

/**
 * One row of the applied line diff a Write/Edit returns. Display only: the
 * backend keeps it out of the model content, but it is persisted in the
 * transcript so a restored card shows the change that really happened.
 */
export interface AgentDiffRow {
  kind: "context" | "add" | "remove";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

/** Exact totals of the full applied diff; rows are capped for display. */
export interface AgentDiffStats {
  added: number;
  removed: number;
}

export type AgentContentBlock =
  | { type: "text"; text: string }
  /** `redacted` is an Anthropic redacted-thinking block replayed verbatim. */
  | { type: "thinking"; text: string; signature: string; redacted?: string }
  | { type: "image"; media_type: string; data: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string;
      is_error: boolean;
      /** Screenshots handed to the model with the result (preview_html renders). */
      images?: AgentImage[];
      /** The applied diff of a Write/Edit (display only). */
      diff?: AgentDiffRow[];
      diffStats?: AgentDiffStats;
    };

/** The bblog blog service (the publishing target of creative mode). */
export const bblogApi = {
  /** The section tree (public; hand-made directories and front-end created sections have the same weight). */
  sections: (server: string) => invoke<BblogSections>("bblog_sections", { server }),
  publish: (input: {
    server: string;
    token: string;
    category: string;
    topic: string;
    filename: string;
    content: string;
  }) => invoke<BblogPublishResult>("bblog_publish", input),
};

export interface BblogTopic {
  name: string;
  count: number;
}

export interface BblogCategory {
  name: string;
  topics: BblogTopic[];
}

export interface BblogSections {
  categories: BblogCategory[];
}

export interface BblogPublishResult {
  ok: boolean;
  url: string;
  slug: string;
}

export const agentApi = {
  getConfig: () => invoke<AgentConfig>("agent_get_config"),
  saveConfig: (config: AgentConfig) => invoke<void>("agent_save_config", { config }),
  startSession: (
    study: StudyContent | null,
    fork?: AgentForkSpec,
    history?: AgentChatItem[],
    /** Restore/fork: the source session's model snapshot (a record from before the catalog has only this). */
    model?: SessionModelConfig,
    /** Restore/fork: the catalog selection of the source session; a fresh session passes the default of the settings. */
    selection?: ModelSelection | null,
    /** "creative" = creative mode (with tools/skill/MCP); "coding" = the code-project agent; omitted = study mode, plain question answering only. */
    mode?: AgentMode,
    /** Coding sessions: the project root (relative tool paths and bash anchor there). */
    workdir?: string,
    /** Restore: the transcript record id, so the persisted task list continues. */
    taskListId?: string,
    /** Invest sessions: the scope the session is bound to (stock:600519 / sector:801010). */
    investScope?: string,
  ) =>
    invoke<SessionInfo>("agent_start_session", {
      study,
      fork,
      history,
      model,
      selection: selection ?? null,
      mode,
      workdir,
      taskListId,
      investScope: investScope ?? null,
    }),
  /**
   * Switches the model / thinking level of an open session; the next round uses
   * it (a request already streaming finishes on the provider it started with).
   */
  setSessionModel: (sessionId: string, selection: ModelSelection) =>
    invoke<{ model: SessionModelConfig; selection: ModelSelection }>("agent_set_session_model", {
      sessionId,
      selection,
    }),
  /** Remembers the active provider/model of one mode for its new sessions. */
  setModeSelection: (mode: AgentMode, selection: ModelSelection) =>
    invoke<ModelSelection>("agent_set_mode_selection", { mode, selection }),
  /** The provider's remaining quota from its gateway (LiteLLM / MiniMax coding plan). */
  providerQuota: (providerId: string) =>
    invoke<ProviderQuota>("agent_provider_quota", { providerId }),
  /** The subagent definitions the settings page configures a model for. */
  listSubagents: () =>
    invoke<{ id: string; name: string; description: string }[]>("agent_list_subagents"),
  /** The thinking levels a new model of this protocol/gateway starts with. */
  defaultLevels: (protocol: string, model: string, baseUrl: string, maxTokens: number) =>
    invoke<ThinkingLevel[]>("agent_default_levels", { protocol, model, baseUrl, maxTokens }),
  /** Stores one inline HTML preview document; returns the URL its iframe loads (see commands/preview.rs). */
  putPreview: (html: string) => invoke<string>("agent_preview_put", { html }),
  /** Sets the session's permission mode (confirm / auto / full / plan). */
  setPermissionMode: (sessionId: string, mode: "confirm" | "auto" | "full" | "plan") =>
    invoke<void>("agent_set_permission_mode", { sessionId, mode }),
  /** Answers a pending tool-approval request (a definition marked the tool `ask`). */
  permissionReply: (
    sessionId: string,
    requestId: string,
    allow: boolean,
    feedback?: string,
    remember?: boolean,
  ) =>
    invoke<void>("agent_permission_reply", {
      sessionId,
      requestId,
      allow,
      feedback,
      remember,
    }),
  /** Answers a pending ask_user_question call. */
  questionReply: (sessionId: string, requestId: string, answer: string) =>
    invoke<void>("agent_question_reply", { sessionId, requestId, answer }),
  /** Manual compaction (/compact): replaces the session history with a summary. */
  compact: (sessionId: string) => invoke<void>("agent_compact", { sessionId }),
  /** Sets the session goal; an unfinished one needs `replace` (the panel asks first). */
  setGoal: (sessionId: string, objective: string, tokenBudget: number | null, replace: boolean) =>
    invoke<AgentGoal | null>("agent_set_goal", { sessionId, objective, tokenBudget, replace }),
  /** Edits the objective/budget in place (undefined = leave unchanged, 0 = no token cap). */
  editGoal: (sessionId: string, objective: string | undefined, tokenBudget: number | null) =>
    invoke<AgentGoal | null>("agent_edit_goal", { sessionId, objective, tokenBudget }),
  /** pause / resume / complete (skip the verifier) / clear. */
  goalAction: (sessionId: string, action: "pause" | "resume" | "complete" | "clear") =>
    invoke<AgentGoal | null>("agent_goal_action", { sessionId, action }),
  /** The vault's scheduled tasks (newest state; the panel refreshes on schedule-changed). */
  schedules: () => invoke<ScheduledTask[]>("agent_schedules"),
  scheduleCreate: (draft: ScheduleDraft) =>
    invoke<ScheduledTask>("agent_schedule_create", { ...draft }),
  scheduleUpdate: (id: string, draft: ScheduleDraft) =>
    invoke<ScheduledTask>("agent_schedule_update", { id, ...draft }),
  scheduleDelete: (id: string) => invoke<void>("agent_schedule_delete", { id }),
  /** pause / resume / run_now (run_now does not move the schedule). */
  scheduleAction: (id: string, action: "pause" | "resume" | "run_now") =>
    invoke<{ task: ScheduledTask | null }>("agent_schedule_action", { id, action }),
  /** The list of skills currently available on disk (settings page and input field / completion). */
  listSkills: (mode: AgentMode, workdir?: string | null) =>
    invoke<SkillInfo[]>("agent_list_skills", { mode, workdir: workdir ?? null }),
  /**
   * The rendered body of one skill — the base directory, the body with `args`
   * substituted, the sibling files — which the client inlines for a `/name`
   * send (CC's `processPromptSlashCommand`).
   */
  readSkill: (mode: AgentMode, workdir: string | null, name: string, args = "") =>
    invoke<string>("agent_read_skill", { mode, workdir, name, args }),
  /**
   * The code project's `@` index: files to reference directly and directories
   * to reference as `@dir/` (gitignore respected, both halves capped).
   */
  listProjectEntries: (workdir: string) =>
    invoke<{ files: string[]; dirs: string[] }>("agent_list_project_entries", { workdir }),
  /**
   * The settings page's MCP list: every configured server with its scope and a
   * live check result. The check really connects and lists tools, then closes.
   */
  mcpStatus: (mode: AgentMode, workdir?: string | null) =>
    invoke<McpStatusReport>("agent_mcp_status", { mode, workdir: workdir ?? null }),
  /** Approves one project-scope server's current definition (the vault records its digest). */
  trustMcpServer: (mode: AgentMode, workdir: string, name: string) =>
    invoke<void>("agent_trust_mcp_server", { mode, workdir, name }),
  send: (sessionId: string, text: string, images: AgentImage[] = []) =>
    invoke<void>("agent_send", { sessionId, text, images }),
  /**
   * Admits a user message while a turn may be running. `mode` picks what the
   * backend does when busy: queue for the next turn, steer into the current
   * turn's safe boundary, or start now (yield the turn; running agents detach
   * to background tasks and keep running). Sending never aborts any agent.
   */
  submitMessage: (
    sessionId: string,
    text: string,
    images: AgentImage[],
    clientId: string,
    mode: "queue" | "steer" | "start",
    prompt = text,
  ) =>
    invoke<{ outcome: "started" | "steered" | "yielded" | "queued" }>("agent_submit_message", {
      sessionId,
      text,
      prompt,
      images,
      clientId,
      mode,
    }),
  queuedInputs: (sessionId: string) =>
    invoke<AgentQueuedInput[]>("agent_queued_inputs", { sessionId }),
  removeQueuedInput: (sessionId: string, id: number) =>
    invoke<boolean>("agent_remove_queued_input", { sessionId, id }),
  sendQueuedNow: (sessionId: string, id: number) =>
    invoke<boolean>("agent_send_queued_now", { sessionId, id }),
  /**
   * Edit the last user message and resend it: a running turn is stopped first,
   * then that prompt and everything it produced leave the session history, and
   * the new text opens the next turn. Resolves with the number of history
   * entries kept — the new prompt is the entry right after them.
   */
  editUserMessage: (sessionId: string, text: string, images: AgentImage[] = [], prompt = text) =>
    invoke<{ keptItems: number }>("agent_edit_user_message", {
      sessionId,
      text,
      prompt,
      images,
    }),
  /** Stops the running turn; resolves false when the session is gone (no terminal event can arrive — the caller must clear busy itself). */
  abort: (sessionId: string) => invoke<boolean>("agent_abort", { sessionId }),
  /** Stops one subagent of a session (its own abort token; the parent turn keeps running). */
  stopSubagent: (sessionId: string, agentId: string) =>
    invoke<boolean>("agent_stop_subagent", { sessionId, agentId }),
  /** The session's background-job table (the initial read; the `jobs` event keeps it current). */
  jobs: (sessionId: string) => invoke<AgentJobInfo[]>("agent_jobs", { sessionId }),
  /** Stops one job by id (`b3` / `a2` / `t1`); null when the id is unknown, false when it had already finished. */
  stopJob: (sessionId: string, taskId: string) =>
    invoke<boolean | null>("agent_stop_job", { sessionId, taskId }),
  history: (sessionId: string) => invoke<unknown>("agent_get_history", { sessionId }),
  /** Rough per-part context sizes for the composer's context card (estimated tokens; the real total comes from the usage event). */
  contextBreakdown: (sessionId: string) =>
    invoke<{
      system: number;
      tools: number;
      mcpTools: number;
      messages: number;
      toolCosts: { name: string; tokens: number; mcp: boolean }[];
    }>("agent_context_breakdown", { sessionId }),
  /** Resolve/create the on-disk directory of one material (annotations + session records). */
  materialEnsure: (study: StudyContent) => invoke<MaterialInfo>("study_material_ensure", { study }),
  /**
   * Delete one material: its directory (annotations + session records) goes to
   * the trash and the material identity is forgotten, so opening the same page
   * again starts in a fresh directory. False when the vault never recorded it.
   */
  materialDelete: (study: StudyContent) => invoke<boolean>("study_material_delete", { study }),
  /** The sessions saved under one material (newest first). */
  sessionsList: (relDir: string) => invoke<SavedSessionMeta[]>("study_sessions_list", { relDir }),
  /** Write the model-generated title back into the metadata line of the session record's first line. */
  setSessionTitle: (relDir: string, id: string, title: string) =>
    invoke<void>("study_session_set_title", { relDir, id, title }),
  /**
   * Let the model name the session from its own first sentence (one short
   * request; it registers no session and enters no history). On failure the
   * caller keeps the locally truncated title.
   */
  generateTitle: (
    text: string,
    /** The session's model config snapshot (a restored session continues with it, and the title uses it too). */
    model?: SessionModelConfig,
    /** The catalog selection of the session (a current record carries it). */
    selection?: ModelSelection | null,
    /** The conversation the title belongs to: its request record joins this request. */
    sessionId?: string | null,
  ) =>
    invoke<string>("agent_generate_title", {
      text,
      model,
      selection: selection ?? null,
      sessionId: sessionId ?? null,
    }),
  setCurrentNote: (path: string | null) => invoke<void>("agent_set_current_note", { path }),
  /**
   * Import the PDF into the materials directory
   * (`materials/pdfs/<pinyin-dir>/<original-file-name>` under the vault state), next to its
   * annotations/sessions; importing the same file again opens the existing
   * copy.
   */
  importPdf: (pdfPath: string, title?: string) =>
    invoke<ImportedPdf>("study_import_pdf", { pdfPath, title }),
  /**
   * The embedded web preview of the middle column (a child webview of the
   * main window, with the native view covering the placeholder element).
   * The first call creates it, later calls only update the rectangle and
   * navigate again. `annotationScript` is the in-page annotation runtime
   * (registered as an initialization script, so it is reinstalled on every
   * navigation).
   */
  showStudyPreview: (url: string, bounds: PreviewBounds, annotationScript: string) =>
    invoke<void>("show_study_preview", { url, bounds, annotationScript }),
  /** Only update the position/size of the embedded preview (window resize, dragging the splitter). */
  setStudyPreviewBounds: (bounds: PreviewBounds) =>
    invoke<void>("set_study_preview_bounds", { bounds }),
  /** The native view always covers the DOM, so it has to be hidden while an HTML overlay is open. */
  setStudyPreviewVisible: (visible: boolean) =>
    invoke<void>("set_study_preview_visible", { visible }),
  /** The web annotation tool: highlight / text note; null exits (the page switches between cursor and selection behaviour). */
  setStudyPreviewAnnotationMode: (mode: "highlight" | "note" | null) =>
    invoke<void>("set_study_preview_annotation_mode", { mode }),
  /** The master switch for select-to-translate in the web page (annotation mode wins: once annotating, the page no longer responds to translation). */
  setStudyPreviewTranslate: (enabled: boolean) =>
    invoke<void>("set_study_preview_translate", { enabled }),
  /** Push the paging step to the in-page runtime (shared by keyboard paging and the top-half fade). */
  setStudyPreviewReadStep: (step: number) => invoke<void>("set_study_preview_read_step", { step }),
  /** Push the command layer's paging bindings to the in-page runtime (so custom keybindings work while the web page has focus). */
  setStudyPreviewReadKeys: (prev: string[], next: string[]) =>
    invoke<void>("set_study_preview_read_keys", { prev, next }),
  /** Push the reading region's keybindings that "have to go back to the main window" to the in-page runtime (the keys of the native child webview do not bubble: the page matches them and reports over the title channel). */
  setStudyPreviewShortcuts: (keys: string[]) =>
    invoke<void>("set_study_preview_shortcuts", { keys }),
  /** The page zoom of the embedded web page (1 = 100%; browser-level zoom, text reflows). */
  setStudyPreviewZoom: (zoom: number) => invoke<void>("set_study_preview_zoom", { zoom }),
  /** Hand the keyboard focus to the embedded web page (used when switching to the reading region). */
  focusStudyPreview: () => invoke<void>("focus_study_preview"),
  /** Forward one page turn to the embedded web page while the focus is in the main window. */
  scrollStudyPreview: (delta: 1 | -1) => invoke<void>("scroll_study_preview", { delta }),
  /** Push the vault's anchors back into the page (the page merges them by id and does not overwrite new data). */
  mergeStudyPreviewAnnotations: (url: string, annotations: unknown[]) =>
    invoke<void>("merge_study_preview_annotations", { url, annotations }),
  /** Close the embedded preview (leaving study mode / changing the content). */
  closeStudyPreview: () => invoke<void>("close_study_preview"),
  /** Creative mode: the live preview of the middle column (the native child webview loads the snapshot written by preview_html).
   *  The first call creates it, later calls reload on a new URL and update the rectangle. */
  showCreativePreview: (url: string, bounds: PreviewBounds) =>
    invoke<void>("show_creative_preview", { url, bounds }),
  setCreativePreviewBounds: (bounds: PreviewBounds) =>
    invoke<void>("set_creative_preview_bounds", { bounds }),
  /** The native view covers the DOM: it has to be hidden while an HTML overlay (settings / publish dialog) is open. */
  setCreativePreviewVisible: (visible: boolean) =>
    invoke<void>("set_creative_preview_visible", { visible }),
  closeCreativePreview: () => invoke<void>("close_creative_preview"),
  /** Opens/reuses the standalone study-mode preview window (backend-created so
   *  that failures come back as errors instead of a swallowed `tauri://error`). */
  openStudyUrl: (url: string) => invoke<void>("open_study_url", { url }),
};

/**
 * The per-mode configuration roots (`<home>/agents/<mode>`) and the
 * agent home (`<home>`, session records and task lists). Mode file paths are
 * reported by the backend so the UI never guesses where a file lives.
 */
/** One settings layer (the mode file and, for coding, the project's two files). */
export interface AgentSettingsPathInfo {
  path: string;
  exists: boolean;
  error: string | null;
  /** `mode` | `project` | `local` — the layer of the merge. */
  kind: string;
}

export interface AgentSkillRootInfo {
  path: string;
  source: SkillSource;
  exists: boolean;
}

/** Where an MCP server is defined: the vault's user file or the code project's files. */
export type McpScope = "user" | "project" | "local";

/** One row of the settings page's MCP list: a live-check snapshot. */
export interface McpServerStatus {
  name: string;
  scope: McpScope;
  /** The settings file the winning definition came from. */
  source: string;
  transport: "stdio" | "http";
  /** The command line or URL (never env values or headers). */
  target: string;
  enabled: boolean;
  /**
   * Whether a session may start it: a project-scope server starts only after
   * its exact definition was approved (`agent_trust_mcp_server`); the user
   * scope always does.
   */
  trusted: boolean;
  /**
   * `connected` / `error` from the check, `disabled` from the toggle,
   * `untrusted` for a project server nobody approved, `unused` when the mode
   * has no MCP tool. `unknown` is the frontend's pre-check row.
   */
  state: "connected" | "error" | "disabled" | "untrusted" | "unused" | "unknown";
  tools: number;
  error: string | null;
}

export interface McpStatusReport {
  mode: AgentMode;
  project: string | null;
  /** Whether the mode's tool set registers `mcp` at all. */
  mcpEnabled: boolean;
  servers: McpServerStatus[];
}

/** Everything the settings page shows about where a mode's files live. */
export interface AgentModePaths {
  mode: AgentMode;
  root: string;
  defaultRoot: string;
  overridePath: string | null;
  files: AgentSettingsPathInfo[];
  instructions: string;
  instructionsExists: boolean;
  skillsDir: string;
  skillRoots: AgentSkillRootInfo[];
}

export interface AgentOutputStyle {
  id: string;
  name: string;
  description: string;
  keepCodingInstructions: boolean;
  source: "builtin" | "user" | "project";
}

/** One prompt of `<home>/history.jsonl` in the agent home (the ↑ recall). */
export interface AgentHistoryEntry {
  display: string;
  project: string;
  sessionId: string;
  timestamp: number;
}

/** One phone currently handshaken over the relay (read-only, self-reported). */
export interface RemoteConnection {
  deviceId: string;
  name: string;
  connectedAt: number;
  lastSeenAt: number;
  connected: boolean;
}

export interface RemoteStatus {
  enabled: boolean;
  status: "disabled" | "connecting" | "online" | "offline";
  lastError: string | null;
  /** `https://host/prefix`; `/todo` and `/relay/ws` are derived from it. */
  baseUrl: string;
  relayUrl: string | null;
  room: string;
  deviceId: string;
  hasKey: boolean;
  /** Last four hex characters of the remote key; never the key itself. */
  keySuffix: string | null;
  connections: RemoteConnection[];
  allowedProjects: string[];
  /** Whether the phone may drive the Mac's invest agent over local data. */
  allowInvest: boolean;
}

/** A freshly generated or deliberately revealed key. Shown once. */
export interface RemoteKey {
  key: string;
  keySuffix: string | null;
}

export interface RemoteAuditEntry {
  at: number;
  deviceId: string;
  kind: "send" | "permission" | "abort" | "rollback" | "invest" | "connect" | "key" | "system";
  summary: string;
}

export interface LiveSession {
  liveId: string;
  transcriptId: string;
  projectId: string | null;
  running: boolean;
  /** Requests the backend is parked on: a waiting `ask_user_question` / a tool approval. */
  pendingPermission: number;
  pendingQuestion: number;
  origin: "local" | "remote";
}

/** Remote access settings, the remote key and the recent connections. */
export const remoteApi = {
  status: () => invoke<RemoteStatus>("remote_status"),
  setEnabled: (enabled: boolean) =>
    invoke<RemoteStatus & { newKey: string | null }>("remote_set_enabled", { enabled }),
  setBaseUrl: (baseUrl: string) => invoke<RemoteStatus>("remote_set_base_url", { baseUrl }),
  keyGenerate: () => invoke<RemoteKey>("remote_key_generate"),
  keyReveal: () => invoke<RemoteKey>("remote_key_reveal"),
  keyRotate: () => invoke<RemoteKey>("remote_key_rotate"),
  auditTail: (limit?: number) =>
    invoke<{ entries: RemoteAuditEntry[]; nextCursor: string | null }>("remote_audit_tail", {
      limit: limit ?? null,
    }),
  setAllowedProjects: (projects: string[]) =>
    invoke<{ allowedProjects: string[] }>("remote_set_allowed_projects", { projects }),
  setAllowInvest: (allow: boolean) =>
    invoke<{ allowInvest: boolean }>("remote_set_allow_invest", { allow }),
  liveSessions: () => invoke<{ sessions: LiveSession[] }>("agent_live_sessions"),
  attachSession: (transcriptId: string) =>
    invoke<{
      live: boolean;
      liveId?: string;
      transcriptId?: string;
      title?: string;
      running?: boolean;
      origin?: "local" | "remote";
      history?: AgentChatItem[];
      eventSeq?: number;
    }>("agent_attach_session", { transcriptId }),
};

export const homeApi = {
  /** Resolve (and create) the record directory of a code project. */
  workspace: (workdir: string) => invoke<{ dir: string }>("agent_home_workspace", { workdir }),
  /** The sessions saved for a code project (newest first). */
  sessionsList: (workdir: string) =>
    invoke<SavedSessionMeta[]>("agent_home_sessions_list", { workdir }),
  /** The sessions archived out of a project's main list. */
  sessionsArchived: (workdir: string) =>
    invoke<SavedSessionMeta[]>("agent_home_sessions_archived", { workdir }),
  /** Hide a session from the project list; the transcript is kept. */
  archiveSession: (workdir: string, id: string) =>
    invoke<void>("agent_home_session_archive", { workdir, id }),
  /** Restore an archived session to the project list. */
  unarchiveSession: (workdir: string, id: string) =>
    invoke<void>("agent_home_session_unarchive", { workdir, id }),
  /** Permanently delete an archived session (transcript and its runtime dir). */
  deleteSession: (workdir: string, id: string) =>
    invoke<void>("agent_home_session_delete", { workdir, id }),
  readFile: (path: string) => invoke<string | null>("agent_home_read_file", { path }),
  writeFile: (path: string, contents: string) =>
    invoke<void>("agent_home_write_file", { path, contents }),
  appendFile: (path: string, contents: string) =>
    invoke<void>("agent_home_append_file", { path, contents }),
  /** Write the model-generated title back into the metadata line of a coding session record. */
  setSessionTitle: (workdir: string, id: string, title: string) =>
    invoke<void>("agent_home_set_session_title", { workdir, id, title }),
  /**
   * The effective paths of one mode: root (with its override), settings files
   * and their parse state, AGENTS.md, every scanned skills root.
   */
  modePaths: (mode: AgentMode, workdir?: string | null) =>
    invoke<AgentModePaths>("agent_mode_paths", { mode, workdir: workdir ?? null }),
  /** The raw text of `<mode root>/settings.json`. */
  readModeSettings: (mode: AgentMode) => invoke<string>("agent_read_mode_settings", { mode }),
  writeModeSettings: (mode: AgentMode, contents: string) =>
    invoke<void>("agent_write_mode_settings", { mode, contents }),
  /** The raw text of one MCP scope's settings file (`user`, `project`, `local`). */
  readSettingsScope: (mode: AgentMode, workdir: string | null, scope: McpScope) =>
    invoke<string>("agent_read_settings_scope", { mode, workdir, scope }),
  /** Writes one MCP scope's settings file (validated as a JSON object). */
  writeSettingsScope: (
    mode: AgentMode,
    workdir: string | null,
    scope: McpScope,
    contents: string,
  ) => invoke<void>("agent_write_settings_scope", { mode, workdir, scope, contents }),
  readModeInstructions: (mode: AgentMode) =>
    invoke<string | null>("agent_read_mode_instructions", { mode }),
  writeModeInstructions: (mode: AgentMode, contents: string) =>
    invoke<void>("agent_write_mode_instructions", { mode, contents }),
  /** Moves the mode root; null restores the vault default. */
  setModeRoot: (mode: AgentMode, path: string | null) =>
    invoke<void>("agent_set_mode_root", { mode, path }),
  /** The output styles available for a mode (built-ins, mode root, code project). */
  outputStyles: (mode: AgentMode, project: string | null) =>
    invoke<AgentOutputStyle[]>("agent_output_styles", { mode, project }),
  /** Recent prompts from `<home>/history.jsonl`, newest first. */
  history: (project: string | null, limit = 50) =>
    invoke<AgentHistoryEntry[]>("agent_history", { project, limit }),
};

/**
 * Select-to-translate. The word/sentence split and the "an unlisted word
 * never falls back to the API" rule are decided by Rust; the front end only
 * sends the selected text and gets a discriminated union back.
 */
export const translateApi = {
  selection: (text: string) => invoke<TranslateSelection>("translate_selection", { text }),
  getConfig: () => invoke<TranslateConfig>("translate_get_config"),
  saveConfig: (config: TranslateConfig) => invoke<void>("translate_save_config", { config }),
  /** Test the connection with the current form values (nothing is written to disk). */
  test: (config: TranslateConfig) => invoke<string>("translate_test", { config }),
};

/** One day document handed to the sync server (plaintext here; Rust encrypts). */
export interface SyncDayPush {
  date: string;
  content: string;
  /** Server revision the content was built on; the server answers 409 when stale. */
  baseRev: number;
  /** Force overwrites the server copy (the explicit local→remote alignment). */
  force: boolean;
  /** This device's sync id; the server stamps it onto the broadcast event. */
  deviceId?: string;
}

export interface SyncPushResult {
  date: string;
  ok: boolean;
  rev: number | null;
  /** Set on a 409: the server's current revision and decrypted content. */
  conflictRev: number | null;
  conflictContent: string | null;
  error: string | null;
}

export interface SyncPulledDay {
  date: string;
  rev: number;
  updatedBy: string;
  updatedAt: number;
  content: string;
}

export interface SyncStatusInfo {
  connected: boolean;
  server: string | null;
  lastSeq: number | null;
}

/**
 * The b-todo sync client. The connection itself (SSE) and the crypto live in
 * Rust (`daily_sync/`); these wrappers only carry settings values and
 * plaintext day documents, mirroring the bblog credential-as-argument style.
 */
export const syncApi = {
  /** Tests the (possibly unsaved) form values; returns a human message. */
  test: (server: string, key: string) => invoke<string>("sync_test", { server, key }),
  /** Starts the SSE session; returns false when it was already up. */
  connect: (server: string, key: string, deviceId: string) =>
    invoke<boolean>("sync_connect", { server, key, deviceId }),
  disconnect: () => invoke<void>("sync_disconnect"),
  status: () => invoke<SyncStatusInfo>("sync_status"),
  pushDays: (server: string, key: string, days: SyncDayPush[]) =>
    invoke<SyncPushResult[]>("sync_push_days", { server, key, days }),
  /** `dates: null` pulls every stored day (list endpoint + one GET each). */
  pullDays: (server: string, key: string, dates: string[] | null) =>
    invoke<SyncPulledDay[]>("sync_pull_days", { server, key, dates }),
};

export const api = {
  setVault: (path: string) => invoke<VaultInfo>("set_vault", { path }),
  getVault: () => invoke<VaultInfo | null>("get_vault"),
  readTree: () => invoke<FileNode[]>("read_tree"),
  readDir: (relPath: string) => invoke<FileNode[]>("read_dir", { relPath }),
  listFiles: () => invoke<VaultIndex>("list_files"),

  /**
   * Reads a UTF-8 file. An absolute path under the agent home goes through the
   * home command (the vault command confines to the vault); a missing file
   * rejects with READ_FAILED in both cases.
   */
  readFile: async (path: string): Promise<string> => {
    if (isHomePath(path)) {
      const text = await invoke<string | null>("agent_home_read_file", { path });
      if (text === null) throw new Error(`READ_FAILED: ${path}`);
      return text;
    }
    return invoke<string>("read_file", { path });
  },
  /** Binary read (base64): used by the PDF reader, because `read_file` decodes as UTF-8 and would corrupt the PDF. */
  readFileBase64: async (path: string): Promise<string> => {
    if (isHomePath(path)) {
      const text = await invoke<string | null>("agent_home_read_file_base64", { path });
      if (text === null) throw new Error(`READ_FAILED: ${path}`);
      return text;
    }
    return invoke<string>("read_file_base64", { path });
  },
  writeFile: (path: string, contents: string) =>
    isHomePath(path)
      ? invoke<void>("agent_home_write_file", { path, contents })
      : invoke<void>("write_file", { path, contents }),
  /** Append to a file (session records): the existing content is not cleared, and the file is created when it does not exist. */
  appendFile: (path: string, contents: string) =>
    isHomePath(path)
      ? invoke<void>("agent_home_append_file", { path, contents })
      : invoke<void>("append_file", { path, contents }),
  /** Binary write (the PNG preview exported by the canvas); the base64 payload travels as JSON, use writeFile for UTF-8 text. */
  writeFileBase64: (path: string, contentsBase64: string) =>
    invoke<void>("write_file_base64", { path, contentsBase64 }),
  createFile: (parent: string, name: string) =>
    invoke<CreatedEntry>("create_file", { parent, name }),
  createDir: (parent: string, name: string) => invoke<CreatedEntry>("create_dir", { parent, name }),
  /** mkdir -p for a vault-relative path; missing directories only, no dedup. */
  ensureDir: (relPath: string) => invoke<void>("ensure_dir", { relPath }),
  renamePath: (path: string, newName: string) => invoke<string>("rename_path", { path, newName }),
  trashPath: (path: string) =>
    isHomePath(path)
      ? invoke<void>("agent_home_trash_path", { path })
      : invoke<void>("trash_path", { path }),
  readHomeConfig: (name: HomeConfigFile) => invoke<string | null>("read_home_config", { name }),
  writeHomeConfig: (name: HomeConfigFile, contents: string) =>
    invoke<void>("write_home_config", { name, contents }),
  /** The agent home root; available before a vault opens. */
  homeRoot: () => invoke<string>("agent_home_root"),
  /** One directory level under an absolute home path (the vault tree's shape). */
  homeReadDir: (path: string) => invoke<FileNode[]>("agent_home_read_dir", { path }),
  /** Creates `parent/name` under the home; returns the absolute path. */
  homeCreateFile: (parent: string, name: string) =>
    invoke<string>("agent_home_create_file", { parent, name }),
  /** mkdir -p for an absolute home path. */
  homeEnsureDir: (path: string) => invoke<void>("agent_home_ensure_dir", { path }),

  loadAppConfig: () => invoke<unknown>("load_app_config"),
  saveAppConfig: (config: unknown) => invoke<void>("save_app_config", { config }),
  loadKeybindings: () => invoke<unknown>("load_keybindings"),
  saveKeybindings: (keybindings: unknown) => invoke<void>("save_keybindings", { keybindings }),
  readVimrc: () => invoke<string | null>("read_vimrc"),
  saveVimrc: (contents: string) => invoke<void>("save_vimrc", { contents }),

  listInputSources: () => invoke<InputSourceInfo[]>("list_input_sources"),
  getCurrentInputSource: () => invoke<string>("get_current_input_source"),
  setInputSource: (id: string) => invoke<SetImeOutcome>("set_input_source", { id }),
  setImeKeyCapture: (enabled: boolean) => invoke<void>("set_ime_key_capture", { enabled }),

  /**
   * Tells the native layer which shape the pointer shows at its resting point
   * (see `lib/pointerShape` and `commands/cursor`). The page resolves the shape
   * from the CSS under the pointer and the platform paints it, so a dropped
   * engine cursor request cannot leave a stale pointer on screen.
   */
  setPointerCursor: (payload: PointerCursorPayload) =>
    invoke<void>("set_pointer_cursor", {
      shape: payload.shape,
      image: payload.image ?? null,
    }),
};

/** One `setPointerCursor` report: a shape token plus, for a `url(...)` cursor, its image. */
export interface PointerCursorPayload {
  /** The shape token; for an image cursor this is its fallback keyword. */
  shape: string;
  /** The image cursor itself (base64 bytes + hot spot in pixels). */
  image?: { data: string; hotX: number; hotY: number };
}

/** The native state of focus mode (fake full-screen lock + hard lock). The field names match the Rust side. */
export interface FocusStatus {
  /** Whether the fake full-screen lock is on. */
  locked: boolean;
  /** Whether the hard lock is armed (the user turned the switch on, meaning "swallow system-level shortcuts during focus"). */
  hard_lock: boolean;
  /** Whether the hard lock is currently intercepting: only true while a pomodoro is running. */
  hard_active: boolean;
  /** Whether the accessibility permission has been granted — the prerequisite of the hard lock. */
  trusted: boolean;
  /** The number of key events the hard lock's tap has seen (proof that the tap is alive). */
  seen: number;
  /** The number of key events swallowed by the hard lock. */
  swallowed: number;
}

export const focusApi = {
  status: () => invoke<FocusStatus>("focus_status"),
  /** Enter the lock: fake full-screen + exclusive window level + focus taken back. */
  lock: () => invoke<FocusStatus>("focus_lock"),
  /** Leave the lock: put the window's level / decorations / geometry back exactly as they were. */
  unlock: () => invoke<FocusStatus>("focus_unlock"),
  /** Arm/disarm the hard lock. It is only an intention: the real interception happens while the pomodoro runs. */
  setHardLock: (enabled: boolean) => invoke<FocusStatus>("focus_set_hard_lock", { enabled }),
  /** Start/stop the real interception (on when the pomodoro starts, off when it stops). */
  setHardLockActive: (active: boolean) =>
    invoke<FocusStatus>("focus_set_hard_lock_active", { active }),
};

// ---------------------------------------------------------------------------
// Invest mode (the local A-share workspace)
// ---------------------------------------------------------------------------

export interface InvestImportInput extends Record<string, unknown> {
  market?: string;
  instruments?: InvestInstrument[];
  sectors?: InvestSector[];
  bars?: InvestBar[];
  code?: string;
  /** "sector" routes the bars to the sector-index table (B11). */
  barKind?: "stock" | "sector";
  financials?: InvestFinancial[];
  fundFlow?: InvestFundFlowDay[];
  snapshot?: InvestSnapshot;
}

export const investApi = {
  listInstruments: (query?: string, watchOnly?: boolean, limit?: number) =>
    invoke<InvestInstrument[]>("invest_list_instruments", {
      query: query ?? null,
      watchOnly: watchOnly ?? null,
      limit: limit ?? null,
    }),
  klineQuery: (
    market: string,
    code: string,
    opts?: { from?: string; to?: string; limit?: number; period?: InvestPeriod },
  ) =>
    invoke<InvestBar[]>("invest_kline_query", {
      market,
      code,
      from: opts?.from ?? null,
      to: opts?.to ?? null,
      limit: opts?.limit ?? null,
      period: opts?.period ?? null,
    }),
  klineImport: (market: string, code: string, bars: InvestBar[]) =>
    invoke<number>("invest_kline_import", { market, code, bars }),
  snapshot: (market: string, code: string) =>
    invoke<InvestSnapshot | null>("invest_snapshot", { market, code }),
  snapshotRefresh: (market: string, code: string) =>
    invoke<InvestSnapshot | null>("invest_snapshot_refresh", { market, code }),
  longbridgeSync: (market: string, code: string) =>
    invoke<InvestLongbridgeSyncSummary>("invest_longbridge_sync", { market, code }),
  longbridgeKlineSync: (market: string, code: string) =>
    invoke<InvestKlineSyncSummary>("invest_longbridge_kline_sync", { market, code }),
  longbridgeAccount: (refresh = false) =>
    invoke<InvestAccountView>("invest_longbridge_account", { refresh }),
  longbridgeWatchlist: (refresh = false) =>
    invoke<InvestWatchlistView>("invest_longbridge_watchlist", { refresh }),
  fundFlow: (market: string, code: string, limit?: number) =>
    invoke<InvestFundFlowDay[]>("invest_fund_flow", { market, code, limit: limit ?? null }),
  financials: (market: string, code: string, limit?: number) =>
    invoke<InvestFinancial[]>("invest_financials", { market, code, limit: limit ?? null }),
  importData: (input: InvestImportInput) =>
    invoke<Record<string, number>>("invest_import_data", input),
  listSectors: () => invoke<InvestSector[]>("invest_list_sectors"),
  quoteOverview: (market?: string) =>
    invoke<InvestQuoteSummary[]>("invest_quote_overview", { market: market ?? null }),
  sectorBars: (
    code: string,
    opts?: { from?: string; to?: string; limit?: number; period?: InvestPeriod },
  ) =>
    invoke<InvestBar[]>("invest_sector_bars", {
      code,
      from: opts?.from ?? null,
      to: opts?.to ?? null,
      limit: opts?.limit ?? null,
      period: opts?.period ?? null,
    }),
  sectorMembers: (code: string) => invoke<InvestInstrument[]>("invest_sector_members", { code }),
  ensureScopeDocs: (scope: InvestScope, title: string) =>
    invoke<InvestDocInfo[]>("invest_ensure_scope_docs", { scope, title }),
  listDocs: (scope: InvestScope) => invoke<InvestDocInfo[]>("invest_list_docs", { scope }),
  readDoc: (relPath: string) => invoke<string>("invest_read_doc", { relPath }),
  writeDoc: (relPath: string, content: string, scope: InvestScope, kind?: string) =>
    invoke<void>("invest_write_doc", { relPath, content, scope, kind: kind ?? null }),
  searchKnowledge: (query: string, limit?: number) =>
    invoke<InvestSearchHit[]>("invest_search_knowledge", { query, limit: limit ?? null }),
  graphView: (name: string, kind: string) =>
    invoke<InvestGraphView | null>("invest_graph_view", { name, kind }),
  events: (scope: InvestScope, limit?: number) =>
    invoke<InvestEvent[]>("invest_events", { scope, limit: limit ?? null }),
  eventAdd: (input: {
    scope: InvestScope;
    date: string;
    kind: string;
    title: string;
    body?: string;
    sentiment?: string;
  }) => invoke<boolean>("invest_event_add", input),
  recentEvents: (limit?: number) =>
    invoke<InvestEvent[]>("invest_recent_events", { limit: limit ?? null }),
  ingestRun: () => invoke<InvestIngestRunResult>("invest_ingest_run"),
  readSources: () => invoke<string>("invest_read_sources"),
  saveSources: (yaml: string) => invoke<void>("invest_save_sources", { yaml }),
  /** H7: the pluggable quote-source spec (`quotes.yaml`); validated on save. */
  readQuotes: () => invoke<string>("invest_read_quotes"),
  saveQuotes: (yaml: string) => invoke<void>("invest_save_quotes", { yaml }),
  readSkill: (scope: InvestScope) => invoke<InvestSkillBundle>("invest_read_skill", { scope }),
  writeSkill: (scope: InvestScope, skill: string, memory: string, snapshot: boolean) =>
    invoke<number>("invest_write_skill", { scope, skill, memory, snapshot }),
  skillLearnedEdit: (scope: InvestScope, anchor: string, content: string, replace: boolean) =>
    invoke<void>("invest_skill_learned_edit", { scope, anchor, content, replace }),
  forecastReplay: (
    scope: InvestScope,
    market: string,
    code: string,
    /** Omitted → the backend anchors to the last settleable point in the data. */
    asOf?: string,
    horizon?: number,
  ) =>
    invoke<InvestForecast>("invest_forecast_replay", {
      scope,
      market,
      code,
      asOf: asOf ?? null,
      horizon: horizon ?? null,
    }),
  forecastSettle: (scope: InvestScope, market: string, code: string, horizon?: number) =>
    invoke<number>("invest_forecast_settle", { scope, market, code, horizon: horizon ?? null }),
  forecasts: (scope: InvestScope, limit?: number) =>
    invoke<InvestForecast[]>("invest_forecasts", { scope, limit: limit ?? null }),
  forecastAccuracy: (scope: InvestScope) =>
    invoke<[number, number, number] | null>("invest_forecast_accuracy", { scope }),
  backtestRun: (
    scope: InvestScope,
    market: string,
    code: string,
    strategy: "ma_cross" | "skill_signal",
    opts?: { fast?: number; slow?: number; start?: string; end?: string; initialCash?: number },
  ) =>
    invoke<InvestBacktestRun>("invest_backtest_run", {
      scope,
      market,
      code,
      strategy,
      fast: opts?.fast ?? null,
      slow: opts?.slow ?? null,
      start: opts?.start ?? null,
      end: opts?.end ?? null,
      initialCash: opts?.initialCash ?? null,
    }),
  backtestList: (scope: InvestScope, limit?: number) =>
    invoke<InvestBacktestRun[]>("invest_backtest_list", { scope, limit: limit ?? null }),
  backtestDelete: (id: number) => invoke<boolean>("invest_backtest_delete", { id }),
};

export interface ComputerUseApp {
  bundleId: string;
  name: string;
  decision: "allow" | "deny";
}

export interface ComputerUseStatus {
  enabled: boolean;
  allowSystemInput: boolean;
  apps: ComputerUseApp[];
  accessibility: boolean;
  screenRecording: boolean;
  platform: string;
  configError: string | null;
}

export const computerUseApi = {
  status: () => invoke<ComputerUseStatus>("computer_use_status"),
  setEnabled: (enabled: boolean) =>
    invoke<ComputerUseStatus>("computer_use_set_enabled", { enabled }),
  setAllowSystemInput: (enabled: boolean) =>
    invoke<ComputerUseStatus>("computer_use_set_allow_system_input", { enabled }),
  setAppDecision: (bundleId: string, name: string, decision: "allow" | "deny" | "revoke") =>
    invoke<ComputerUseStatus>("computer_use_set_app_decision", { bundleId, name, decision }),
  revokeApp: (bundleId: string) =>
    invoke<ComputerUseStatus>("computer_use_revoke_app", { bundleId }),
  requestPermission: (kind: "accessibility" | "screenRecording") =>
    invoke<ComputerUseStatus>("computer_use_request_permission", { kind }),
};
