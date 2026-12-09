import { useEffect, useState } from "react";
import type {
  CSSProperties,
  ClipboardEvent as ReactClipboardEvent,
  Dispatch,
  KeyboardEvent as ReactKeyboardEvent,
  RefObject,
  SetStateAction,
} from "react";
import {
  agentApi,
  type AgentConfig,
  type AgentJobInfo,
  type ModelSelection,
  type SavedSessionMeta,
  type StudyContent,
} from "@/lib/tauri";
import type { CodeProjectRef, Settings } from "@/state/appStore";
import { useAppStore } from "@/state/appStore";
import { DEFAULT_AGENT_FONT, stepAgentFont } from "@/study/agentFont";
import type { SuggestTrigger } from "@/agent/suggest";
import { stripImageTokens } from "@/agent/attachments";
import type { AgentImage } from "@/study/agentImages";
import type { AgentBinding } from "./agentBinding";
import { AgentHeader } from "./AgentHeader";
import { AgentSuggest, type SuggestItem } from "./AgentSuggest";
import { AgentTranscript, AgentWelcome } from "./Transcript";
import { AgentTodos } from "./TodoPanel";
import { AgentGoalButton, AgentGoalPanel } from "./GoalPanel";
import { AgentJobs } from "./JobsStrip";
import { AgentMeta, AgentPermissionMenu } from "./Composer";
import { ModelPicker } from "./ModelPicker";
import { AgentHistoryDrawer } from "./HistoryDrawer";
import { AgentApprovalCard } from "./ApprovalCard";
import { AgentQuestionCard } from "./QuestionCard";
import { AgentComposer, type ComposerController } from "./AgentComposer";
import type { AgentCards } from "./agentCards";
import type { Conv } from "./model";
import { transcriptViewKey, type TranscriptViewMemory } from "./transcriptView";
import type { SubagentRun } from "./subagents";
import type { PanelEditing } from "./useSendPath";
import type { QueuedMessage } from "./messageQueue";
import type { PanelInteraction } from "./useSessionPresence";

export type AgentPanelViewProps = {
  panelRef: RefObject<HTMLElement | null>;
  active: boolean;
  mode: AgentBinding["kind"];
  creativeMode: boolean;
  codeProject: CodeProjectRef | null;
  materialContent: StudyContent | null;
  agentFontScale: number;
  patchSettings: (patch: Partial<Settings>) => void;
  convs: Conv[];
  activeKey: string | null;
  activateConv: (key: string) => void;
  historyOpen: boolean;
  setHistoryOpen: Dispatch<SetStateAction<boolean>>;
  setRestartNonce: Dispatch<SetStateAction<number>>;
  parentConv: Conv | null;
  activeConv: Conv | null;
  starting: boolean;
  send: () => Promise<void>;
  startSession: (
    convKey: string,
    content: StudyContent | null,
    opts?: {
      transcriptPath?: string | null;
      model?: NonNullable<Conv["model"]> | undefined;
      selection?: ModelSelection | null;
    },
  ) => Promise<void>;
  updateConv: (key: string, patch: (c: Conv) => Conv) => void;
  scrollRef: RefObject<HTMLDivElement | null>;
  activeBusy: boolean;
  reading: boolean;
  viewMemory: TranscriptViewMemory;
  /** How often the workspace re-parented this panel's mount (see `agentPanelHost`). */
  hostMoves: number;
  atEndRef: RefObject<boolean>;
  forkFrom: (index: number) => void;
  editTargetIndex: number | null;
  editing: PanelEditing | null;
  beginEdit: (index: number) => void;
  agentCards: AgentCards;
  stopAgent: (run: SubagentRun) => void;
  activeSessionId: string | null;
  activeJobs: AgentJobInfo[];
  jobsNow: number;
  stopJob: (sessionId: string, id: string) => void;
  activeInteraction: PanelInteraction | undefined;
  resolveInteraction: (id: string) => void;
  showToast: (msg: string) => void;
  suggestTrigger: SuggestTrigger | null;
  suggestItems: SuggestItem[];
  suggestIndex: number;
  setSuggestIndex: Dispatch<SetStateAction<number>>;
  pickSuggestion: (item: SuggestItem) => void;
  pendingImages: AgentImage[];
  /** The messages queued while this conversation was generating (sent as each turn ends). */
  queued: QueuedMessage[];
  onRemoveQueued: (id: number) => void;
  onRetryQueued: (id: number) => void;
  /** Stops the running turn and sends this queued message first. */
  onSendNowQueued: (id: number) => void;
  composerRef: RefObject<ComposerController | null>;
  composingRef: RefObject<boolean>;
  /** The user-invocable skill names: a `/name` prompt opens with one is marked. */
  skillNames: readonly string[];
  input: string;
  cancelEdit: () => void;
  onComposerChange: (text: string, caret: number, docChanged: boolean) => void;
  onComposerBlur: () => void;
  onComposerKeyDownCapture: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  onComposerPasteCapture: (e: ReactClipboardEvent<HTMLDivElement>) => void;
  addImages: (files: File[]) => Promise<void>;
  permissionMode: Settings["agentPermissionMode"];
  planActive: boolean;
  /** The goal actions the strip/editor call; the backend owns the goal. */
  goalActions: {
    setGoal: (objective: string, tokenBudget: number | null, replace: boolean) => Promise<boolean>;
    editGoal: (objective: string, tokenBudget: number | null) => Promise<boolean>;
    goalAction: (action: "pause" | "resume" | "complete" | "clear") => Promise<void>;
  };
  agentConfig: AgentConfig | null;
  activeSelection: ModelSelection | null;
  activeUsage: Conv["usage"];
  /** The compaction this session is running right now (null = none). */
  activeCompacting: Conv["compacting"];
  contextLimit: number;
  changeModel: (selection: ModelSelection) => void;
  historyRef: RefObject<HTMLDivElement | null>;
  scopeLabel: { title: string; detail: string } | null;
  savedSessions: SavedSessionMeta[];
  restoreFamily: (
    anchorId: string,
    sessions: SavedSessionMeta[],
    activate: "root" | "anchor",
  ) => Promise<void>;
  abort: () => void;
  fileInputRef: RefObject<HTMLInputElement | null>;
};

/** The assistant column's markup: header, transcript, dock and composer. */
export function AgentPanelView(props: AgentPanelViewProps) {
  const {
    panelRef,
    active,
    mode,
    creativeMode,
    codeProject,
    materialContent,
    agentFontScale,
    patchSettings,
    convs,
    activeKey,
    activateConv,
    historyOpen,
    setHistoryOpen,
    setRestartNonce,
    parentConv,
    activeConv,
    starting,
    send,
    startSession,
    updateConv,
    scrollRef,
    activeBusy,
    reading,
    viewMemory,
    hostMoves,
    atEndRef,
    forkFrom,
    editTargetIndex,
    editing,
    beginEdit,
    agentCards,
    stopAgent,
    activeSessionId,
    activeJobs,
    jobsNow,
    stopJob,
    activeInteraction,
    resolveInteraction,
    showToast,
    suggestTrigger,
    suggestItems,
    suggestIndex,
    setSuggestIndex,
    pickSuggestion,
    pendingImages,
    queued,
    onRemoveQueued,
    onRetryQueued,
    onSendNowQueued,
    composerRef,
    composingRef,
    skillNames,
    input,
    cancelEdit,
    onComposerChange,
    onComposerBlur,
    onComposerKeyDownCapture,
    onComposerPasteCapture,
    addImages,
    permissionMode,
    planActive,
    goalActions,
    agentConfig,
    activeSelection,
    activeUsage,
    activeCompacting,
    contextLimit,
    changeModel,
    historyRef,
    scopeLabel,
    savedSessions,
    restoreFamily,
    abort,
    fileInputRef,
  } = props;

  // The goal editor is a popover of the composer footer. Switching the
  // conversation closes it, so it never edits another session's objective.
  const [goalOpen, setGoalOpen] = useState(false);
  useEffect(() => setGoalOpen(false), [activeKey]);
  const goal = activeConv?.goal ?? null;
  // Study without creative mode is pure Q&A (no tools, no way to close a
  // goal); a subagent conversation is read-only.
  const goalCapable = !activeConv?.agent && (mode !== "study" || creativeMode);
  const { setGoal, editGoal, goalAction } = goalActions;

  return (
    // The panel is portalled into the layout's column, so the layout's own
    // capture never sees this click: the explicit "I work here" signal (the
    // assistant takes the middle column) is written here. Click, not press:
    // swapping the columns on pointerdown moves the pressed control out from
    // under the pointer, and the click never reaches it.
    <aside
      className="agent-panel"
      ref={panelRef}
      data-key-region="agent"
      onClickCapture={() => {
        if (active) useAppStore.getState().setMainColumn("agent");
      }}
      style={{ "--agent-fs": String(agentFontScale) } as CSSProperties}
    >
      {/* Study mode has no title bar, the header is the drag area of the window; deep lets the text be dragged too,
          the buttons inside the header are let through by the drag.js of Tauri itself (see AgentHeader). */}
      <AgentHeader
        convs={convs
          // An agent's transcript is reachable from the strip, never from the
          // session switcher: the switcher lists the user's own sessions.
          .filter((c) => !c.agent)
          .map((c) => ({
            key: c.key,
            label: c.label,
            parent: c.parent,
            basedOn: c.basedOn,
          }))}
        activeKey={activeKey}
        onSelect={activateConv}
        historyOpen={historyOpen}
        onToggleHistory={() => setHistoryOpen((v) => !v)}
        onNewSession={() => {
          setHistoryOpen(false);
          setRestartNonce((n) => n + 1);
        }}
        parent={
          parentConv
            ? {
                key: parentConv.key,
                label: parentConv.label,
                parent: parentConv.parent,
                basedOn: parentConv.basedOn,
              }
            : null
        }
        parentKind={activeConv?.agent ? "agent" : "fork"}
        onBack={() => parentConv && activateConv(parentConv.key)}
        fontScale={agentFontScale}
        onFontStep={(direction) =>
          patchSettings({ agentFontScale: stepAgentFont(agentFontScale, direction) })
        }
        onFontReset={() => patchSettings({ agentFontScale: DEFAULT_AGENT_FONT })}
      />
      {activeConv && activeConv.mcpErrors.length > 0 && (
        // The reason stays visible: a bare "connection failed" left the user
        // re-checking a URL that was right (the transport dropped the session
        // id, so the server rejected every call after initialize).
        <div className="agent-mcp-warn" title={activeConv.mcpErrors.join("\n")}>
          MCP 部分服务器连接失败:{activeConv.mcpErrors[0]}
        </div>
      )}
      {starting && <div className="agent-status">正在连接模型…</div>}
      {!starting && activeConv?.error && (
        <div className="agent-status fail" role="alert">
          <span className="agent-status-text" title={activeConv.error}>
            {activeConv.errorKind === "send" ? "发送失败:" : "会话未就绪:"}
            {activeConv.error}
          </span>
          {activeConv.errorKind === "send" ? (
            <button
              className="btn btn-ghost agent-status-retry"
              title="用刚才的内容重新发送"
              onClick={() => void send()}
            >
              重试
            </button>
          ) : (
            <button
              className="btn btn-ghost agent-status-retry"
              onClick={() =>
                void startSession(activeConv.key, materialContent, {
                  transcriptPath: activeConv.transcriptPath,
                  model: activeConv.model ?? undefined,
                  selection: activeConv.selection ?? null,
                })
              }
            >
              重试
            </button>
          )}
          <button
            className="agent-status-dismiss"
            title="关闭提示"
            aria-label="关闭提示"
            onClick={() =>
              updateConv(activeConv.key, (c) => ({
                ...c,
                error: undefined,
                errorKind: undefined,
              }))
            }
          >
            ×
          </button>
        </div>
      )}
      <AgentTranscript
        conversationKey={transcriptViewKey(activeConv)}
        scrollRef={scrollRef}
        entries={activeConv?.entries ?? []}
        busy={activeBusy}
        reading={reading}
        viewMemory={viewMemory}
        visible={active}
        hostMoves={hostMoves}
        atEndRef={atEndRef}
        allowFork={!activeConv?.agent}
        onFork={forkFrom}
        editTarget={editTargetIndex}
        editingIndex={editing && editing.convKey === activeConv?.key ? editing.index : null}
        onEdit={beginEdit}
        agents={agentCards}
        onOpenAgent={activateConv}
        onStopAgent={stopAgent}
        welcome={
          activeConv?.agent ? (
            <div className="agent-welcome">
              <p className="agent-welcome-title">{activeConv.agent.label}</p>
              <p className="agent-hint">
                这是子代理自己的执行过程,完成后报告会回到主会话;按上方的「返回」回到主会话。
              </p>
            </div>
          ) : (
            <AgentWelcome mode={mode} creativeMode={creativeMode} codeProject={codeProject} />
          )
        }
      />
      {/* A compaction running right now: the summary request is a full model
          call, so the wait gets a labelled strip instead of an unexplained
          pause behind the generating spinner. */}
      {activeCompacting && (
        <div className="agent-compact-live" role="status" aria-live="polite">
          <span className="agent-meta-spinner" aria-hidden="true" />
          <span className="agent-compact-live-title">
            {activeCompacting.auto ? "正在自动压缩上下文…" : "正在压缩上下文…"}
          </span>
          <span className="agent-compact-live-hint">旧消息将被摘要,本轮随后继续</span>
        </div>
      )}
      {/* The session's background jobs, pinned above the composer: work that
          continues after the turn that started it, with its own stop button. */}
      {activeSessionId && activeJobs.length > 0 && (
        <AgentJobs
          key={`jobs:${activeSessionId}`}
          jobs={activeJobs}
          now={jobsNow}
          onStop={(id) => stopJob(activeSessionId, id)}
        />
      )}
      {/* The session's goal, above its step list: what "done" means outlives
          the current plan. Keyed by the conversation so the expand state never
          carries over. */}
      {goal && (
        <AgentGoalPanel
          key={`goal:${activeConv?.key ?? ""}`}
          goal={goal}
          onAction={(action) => void goalAction(action)}
          onEdit={() => setGoalOpen(true)}
        />
      )}
      {/* The session's plan, pinned above the composer; keyed by the session so
          the expand state never carries over to another conversation. */}
      {activeConv && <AgentTodos key={activeConv.key} todos={activeConv.todos} />}

      {/* Tool approval / model question (ZCode's bottom dock): a card stacked
          directly above the composer, not a centered modal. The backend turn
          is parked on the answer and the composer shows stop while busy, so
          the conversation stays readable and scrollable behind the card. */}
      {activeInteraction?.kind === "approval" && (
        <AgentApprovalCard
          key={activeInteraction.approval.id}
          approval={activeInteraction.approval}
          onReply={(allow, feedback) => {
            const pending = activeInteraction.approval;
            resolveInteraction(pending.id);
            void agentApi
              .permissionReply(pending.sessionId, pending.id, allow, feedback)
              .catch((e) => showToast(String(e).replace(/^[A-Z_]+:\s*/, "")));
          }}
        />
      )}
      {activeInteraction?.kind === "question" && (
        <AgentQuestionCard
          key={activeInteraction.question.id}
          pending={activeInteraction.question}
          onSubmit={(answer) => {
            const pending = activeInteraction.question;
            resolveInteraction(pending.id);
            void agentApi
              .questionReply(pending.sessionId, pending.id, answer)
              .catch((e) => showToast(String(e).replace(/^[A-Z_]+:\s*/, "")));
          }}
        />
      )}

      {/* Messages queued while this session was generating (ZCode's queued
          send): each leaves this strip for the transcript as its turn starts.
          The strip is pending work, so it sits above the composer card, like
          the jobs list. A row's own actions say what can happen to it: send it
          now (the running turn is stopped first), retry a refused send, or
          drop it from the queue. */}
      {queued.length > 0 && (
        <div className="agent-queue">
          <div className="agent-queue-head">
            <span className="agent-queue-title">排队中</span>
            <span className="agent-queue-count">{queued.length} 条 · 本轮结束后发送</span>
          </div>
          {queued.map((item) => (
            <div key={item.id} className={`agent-queue-item${item.error ? " is-failed" : ""}`}>
              <span className="agent-queue-text" title={item.text || "图片"}>
                {item.text || "[图片]"}
              </span>
              {item.images.length > 0 && (
                <span className="agent-queue-images">{item.images.length} 图</span>
              )}
              {item.error && (
                <button
                  className="agent-queue-retry"
                  title={item.error}
                  onClick={() => onRetryQueued(item.id)}
                >
                  重试
                </button>
              )}
              <button
                className="agent-queue-send"
                title="打断当前回合，立即发送这条"
                onClick={() => onSendNowQueued(item.id)}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 17V4" />
                  <path d="m6 9 6-6 6 6" />
                  <path d="M5 21h14" />
                </svg>
                立即
              </button>
              <button
                className="agent-queue-remove"
                title="从队列移除"
                aria-label="从队列移除"
                onClick={() => onRemoveQueued(item.id)}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M4 7h16" />
                  <path d="M10 4h4" />
                  <path d="M6.5 7 7.5 20h9L17.5 7" />
                </svg>
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="agent-composer">
        {editing && editing.convKey === activeConv?.key && (
          // ZCode's composer edit mode: the box says what it is rewriting, and
          // the only way out is the button (Esc belongs to vim/the editor).
          <div className="agent-edit-bar">
            <span className="agent-edit-bar-label">✎ 正在编辑上一条消息</span>
            <button className="agent-edit-bar-cancel" onClick={cancelEdit}>
              取消
            </button>
          </div>
        )}
        {suggestTrigger && suggestItems.length > 0 && (
          <AgentSuggest
            kind={suggestTrigger.kind}
            items={suggestItems}
            activeIndex={suggestIndex}
            onPick={pickSuggestion}
            onHover={setSuggestIndex}
          />
        )}
        <AgentComposer
          controller={composerRef}
          composing={composingRef}
          skillNames={skillNames}
          placeholder={
            activeConv?.agent
              ? "子代理会话只读:选中文字可复制,返回主会话继续对话"
              : mode === "code"
                ? "描述要改什么…(/ 命令、@ 文件)"
                : creativeMode
                  ? "描述要创作的内容…(输入 / 调技能、@ 引用文件,可粘贴截图)"
                  : "询问当前内容…(可直接粘贴截图)"
          }
          readOnly={Boolean(activeConv?.agent)}
          onChange={onComposerChange}
          onBlur={onComposerBlur}
          onKeyDownCapture={onComposerKeyDownCapture}
          onPasteCapture={onComposerPasteCapture}
        />
        <div className="agent-composer-foot">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            onChange={(e) => {
              void addImages(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
          <button
            className="agent-attach-btn"
            title="插入图片(也可直接粘贴截图)"
            onClick={() => fileInputRef.current?.click()}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          <div className="agent-composer-modes">
            <AgentPermissionMenu
              permissionMode={permissionMode}
              planActive={planActive}
              onChange={(id) => patchSettings({ agentPermissionMode: id })}
            />
            <AgentGoalButton
              goal={goal}
              capable={goalCapable}
              open={goalOpen}
              setOpen={setGoalOpen}
              onSet={setGoal}
              onEdit={editGoal}
            />
            <button
              className="agent-goal-btn"
              title="定时任务(到点自动运行一个 Agent 会话)"
              onClick={() => useAppStore.getState().setModal("schedules")}
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="8.5" />
                <path d="M12 7v5l3.5 2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              定时
            </button>
          </div>
          <AgentMeta
            usage={activeUsage}
            liveSpeed={activeConv?.liveSpeed ?? null}
            contextLimit={contextLimit}
            compacting={activeCompacting !== null}
            modelControl={
              <ModelPicker cfg={agentConfig} selection={activeSelection} onChange={changeModel} />
            }
            // An edit is always sendable: it is what stops the running turn.
            busy={activeBusy && !(editing && editing.convKey === activeConv?.key)}
            sessionId={activeConv?.sessionId ?? null}
            canSend={Boolean(
              !activeConv?.agent &&
              activeConv?.sessionId &&
              (stripImageTokens(input).trim() !== "" || pendingImages.length > 0),
            )}
            sendTitle={
              activeConv?.agent
                ? "子代理会话只读"
                : activeConv?.sessionId
                  ? "发送(Enter)"
                  : (activeConv?.error ?? "正在连接模型…")
            }
            onSend={() => void send()}
            onStop={abort}
          />
        </div>
      </div>

      {/* The history drawer: the conversations saved under this material, clicking one restores it and continues. */}
      {historyOpen && (
        <AgentHistoryDrawer
          containerRef={historyRef}
          scopeLabel={scopeLabel}
          savedSessions={savedSessions}
          activeSessionFileId={activeConv?.sessionFileId ?? null}
          isCode={mode === "code"}
          onClose={() => setHistoryOpen(false)}
          onNew={() => {
            setHistoryOpen(false);
            setRestartNonce((n) => n + 1);
          }}
          onPick={(id) => {
            setHistoryOpen(false);
            if (id === activeConv?.sessionFileId) return;
            // Already in this family (it is in memory) → switch directly; otherwise the family is rebuilt from it, the main session hangs back as well, only the landing spot is this one.
            const existing = convs.find((c) => c.sessionFileId === id);
            if (existing) activateConv(existing.key);
            else void restoreFamily(id, savedSessions, "anchor");
          }}
        />
      )}
    </aside>
  );
}
