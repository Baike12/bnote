import {
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  agentApi,
  type ModelSelection,
  type SavedSessionMeta,
  type StudyContent,
} from "@/lib/tauri";
import type { CodeProjectRef, Settings } from "@/state/appStore";
import { useAppStore } from "@/state/appStore";
import { DEFAULT_AGENT_FONT, stepAgentFont } from "@/study/agentFont";
import { stripImageTokens } from "@/agent/attachments";
import { registerHighlightSurface } from "@/app/highlightTool";
import type { AgentBinding } from "./agentBinding";
import { openAgentLink } from "./agentLinks";
import { AgentHeader } from "./AgentHeader";
import { AgentHighlightProvider } from "./AgentHighlights";
import { requestPointerResolve } from "@/lib/pointerOwner";
import { AgentSuggest } from "./AgentSuggest";
import { AgentTranscript, AgentWelcome } from "./Transcript";
import { AgentTodos } from "./TodoPanel";
import { AgentGoalPanel } from "./GoalPanel";
import { AgentJobs } from "./JobsStrip";
import { AgentMeta, AgentPermissionMenu } from "./Composer";
import { ModelPicker } from "./ModelPicker";
import { AgentHistoryDrawer } from "./HistoryDrawer";
import { AgentApprovalCard } from "./ApprovalCard";
import { AgentQuestionCard } from "./QuestionCard";
import { AgentComposer } from "./AgentComposer";
import { AgentForkPopup } from "./AgentForkPopup";
import type { AgentCards } from "./agentCards";
import type { Conv } from "./model";
import { transcriptViewKey } from "./transcriptView";
import type { SubagentRun } from "./subagents";
import type { AgentConversationController } from "./useAgentConversation";
import { useProviderQuota } from "./useProviderQuota";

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
  agentCards: AgentCards;
  stopAgent: (run: SubagentRun) => void;
  historyRef: RefObject<HTMLDivElement | null>;
  scopeLabel: { title: string; detail: string } | null;
  savedSessions: SavedSessionMeta[];
  restoreFamily: (
    anchorId: string,
    sessions: SavedSessionMeta[],
    activate: "root" | "anchor",
  ) => Promise<void>;
  planActive: boolean;
  /** The main conversation shown in the panel. */
  main: AgentConversationController;
  /** The auxiliary conversation shown in the floating popup (null = closed). */
  popup: AgentConversationController | null;
  onClosePopup: () => void;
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
    startSession,
    updateConv,
    agentCards,
    stopAgent,
    historyRef,
    scopeLabel,
    savedSessions,
    restoreFamily,
    planActive,
    main,
    popup,
    onClosePopup,
  } = props;
  const activeConv = main.conv;
  // The highlight tool: one switch for the panel, off by default (a reply is
  // normally read and copied with the ordinary selection). ⌘Esc toggles it.
  const [highlightTool, setHighlightTool] = useState(false);
  // The global shortcut (⌘Esc) reaches the panel through the active scope's
  // registration: a parked panel never claims the key.
  useEffect(() => {
    if (!active) return;
    return registerHighlightSurface("agent", {
      enabled: () => true,
      active: () => highlightTool,
      toggle: () => setHighlightTool((v) => !v),
    });
  }, [active, highlightTool]);
  // The tool changes the cursor under a pointer that may not move (turning it
  // on or off from the button or ⌘Esc): resolve the CSS again.
  useEffect(() => {
    requestPointerResolve();
  }, [highlightTool]);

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
      // A link in the reply's prose: code mode shows it in the web pane (a
      // local HTML path resolves against the open project), every other mode
      // hands it to the system browser. The markdown anchors of a reply are
      // the only target here — links in tool cards are not documents.
      onClick={(event) => {
        const anchor = event.target instanceof Element ? event.target.closest("a") : null;
        if (!(anchor instanceof HTMLAnchorElement) || !anchor.closest(".agent-md")) return;
        if (openAgentLink(anchor)) event.preventDefault();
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
        highlightTool={highlightTool}
        onToggleHighlight={() => setHighlightTool((v) => !v)}
      />
      <ConversationBody
        c={main}
        highlightTool={highlightTool}
        mode={mode}
        creativeMode={creativeMode}
        codeProject={codeProject}
        materialContent={materialContent}
        agentCards={agentCards}
        onOpenConv={activateConv}
        stopAgent={stopAgent}
        startSession={startSession}
        updateConv={updateConv}
        planActive={planActive}
        patchSettings={patchSettings}
      />
      {popup?.conv && (
        <AgentForkPopup
          conv={popup.conv}
          holdEscape={Boolean(popup.suggestTrigger && popup.suggestItems.length > 0)}
          scopeRef={panelRef}
          onClose={onClosePopup}
        >
          <ConversationBody
            c={popup}
            highlightTool={highlightTool}
            mode={mode}
            creativeMode={creativeMode}
            codeProject={codeProject}
            materialContent={materialContent}
            agentCards={agentCards}
            onOpenConv={activateConv}
            stopAgent={stopAgent}
            startSession={startSession}
            updateConv={updateConv}
            planActive={planActive}
            patchSettings={patchSettings}
          />
        </AgentForkPopup>
      )}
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

type ConversationBodyProps = {
  c: AgentConversationController;
  highlightTool: boolean;
  mode: AgentBinding["kind"];
  creativeMode: boolean;
  codeProject: CodeProjectRef | null;
  materialContent: StudyContent | null;
  agentCards: AgentCards;
  onOpenConv: (key: string) => void;
  stopAgent: (run: SubagentRun) => void;
  startSession: AgentPanelViewProps["startSession"];
  updateConv: (key: string, patch: (c: Conv) => Conv) => void;
  planActive: boolean;
  patchSettings: (patch: Partial<Settings>) => void;
};

/** One conversation's transcript, strips, approval dock and composer. */
function ConversationBody({
  c,
  highlightTool,
  mode,
  creativeMode,
  codeProject,
  materialContent,
  agentCards,
  onOpenConv,
  stopAgent,
  startSession,
  updateConv,
  planActive,
  patchSettings,
}: ConversationBodyProps) {
  const {
    conv: activeConv,
    visible,
    starting,
    reading,
    activeBusy,
    activeCompacting,
    activeSessionId,
    activeInteraction,
    resolveInteraction,
    editTargetIndex,
    editing,
    input,
    pendingImages,
    suggestTrigger,
    suggestItems,
    suggestIndex,
    setSuggestIndex,
    pickSuggestion,
    scrollRef,
    atEndRef,
    viewMemory,
    hostMoves,
    composerRef,
    composingRef,
    fileInputRef,
    skillHints,
    send,
    abort,
    addImages,
    beginEdit,
    cancelEdit,
    forkFrom,
    goalActions,
    changeModel,
    activeSelection,
    contextLimit,
    activeUsage,
    queued,
    removeQueued,
    sendNowQueued,
    activeJobs,
    jobsNow,
    stopJob,
    onComposerChange,
    onComposerBlur,
    onComposerKeyDownCapture,
    onComposerPasteCapture,
    markComposerReady,
    permissionMode,
    agentConfig,
    showToast,
  } = c;

  const goal = activeConv?.goal ?? null;
  // The root the backend resolves relative tool paths against: the code
  // project for a coding session, the open vault for every other mode. File
  // rows show the resolved absolute path; see `FileRootContext`.
  const vaultPath = useAppStore((s) => s.vaultPath);
  const fileRoot = mode === "code" ? (codeProject?.path ?? null) : vaultPath;
  // The strip's buttons are the same actions as `/goal pause|resume|complete|clear`.
  const { goalAction } = goalActions;
  const quota = useProviderQuota(
    activeSelection?.provider_id ?? null,
    activeUsage?.sessionRequests ?? 0,
  );
  // Stable nodes and array for the memoized transcript: a fresh empty list or
  // welcome element every panel render (each composer keystroke) would defeat
  // its memo and re-run the scroll/layout pass.
  const entries = useMemo(() => activeConv?.entries ?? [], [activeConv?.entries]);
  const agentLabel = activeConv?.agent?.label ?? null;
  const welcome = useMemo(
    () =>
      agentLabel ? (
        <div className="agent-welcome">
          <p className="agent-welcome-title">{agentLabel}</p>
          <p className="agent-hint">
            这是子代理自己的执行过程,完成后报告会回到主会话;按上方的「返回」回到主会话。
          </p>
        </div>
      ) : (
        <AgentWelcome mode={mode} creativeMode={creativeMode} codeProject={codeProject} />
      ),
    [agentLabel, mode, creativeMode, codeProject],
  );

  return (
    <>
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
      <AgentHighlightProvider
        convKey={activeConv?.key ?? ""}
        transcriptPath={activeConv?.transcriptPath ?? null}
        tool={highlightTool}
        scrollRef={scrollRef}
      >
        <AgentTranscript
          conversationKey={transcriptViewKey(activeConv)}
          scrollRef={scrollRef}
          entries={entries}
          busy={activeBusy}
          fileRoot={fileRoot}
          reading={reading}
          viewMemory={viewMemory}
          visible={visible}
          hostMoves={hostMoves}
          atEndRef={atEndRef}
          allowFork={!activeConv?.agent}
          onFork={forkFrom}
          editTarget={editTargetIndex}
          editingIndex={editing && editing.convKey === activeConv?.key ? editing.index : null}
          onEdit={beginEdit}
          agents={agentCards}
          onOpenAgent={onOpenConv}
          onStopAgent={stopAgent}
          welcome={welcome}
        />
      </AgentHighlightProvider>
      {/* A compaction running right now: the summary request is a full model
          call, so the wait gets a labelled strip instead of an unexplained
          pause behind the generating spinner. */}
      {activeCompacting && (
        <div className="agent-compact-live" role="status" aria-live="polite">
          <span className="agent-compact-live-badge" aria-hidden="true">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M4 7h16M4 12h16M4 17h10" />
            </svg>
          </span>
          <span className="agent-compact-live-body">
            <span className="agent-compact-live-title">
              {activeCompacting.auto ? "正在自动压缩上下文…" : "正在压缩上下文…"}
            </span>
            <span className="agent-compact-live-hint">旧消息将被摘要，本轮随后继续</span>
          </span>
          <span className="agent-meta-spinner" aria-hidden="true" />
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
          onReply={(allow, feedback, remember) => {
            const pending = activeInteraction.approval;
            resolveInteraction(pending.id);
            void agentApi
              .permissionReply(pending.sessionId, pending.id, allow, feedback, remember)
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

      {/* Messages waiting in the backend queue: the strip is a view of the
          session's pending inputs. Sending never aborts a running agent; 立即
          (or Enter on an empty composer) lets the current turn yield and starts
          this message next. */}
      {queued.length > 0 && (
        <div className="agent-queue">
          <div className="agent-queue-head">
            <span className="agent-queue-title">排队中</span>
            <span className="agent-queue-count">
              {queued.length} 条 · 当前轮结束后发送 ·
              空输入框按回车立即发送第一条（不中止运行中的代理）
            </span>
          </div>
          {queued.map((item) => (
            <div key={item.id} className="agent-queue-item">
              <span className="agent-queue-text" title={item.text || "图片"}>
                {item.text || "[图片]"}
              </span>
              {item.imageCount > 0 && (
                <span className="agent-queue-images">{item.imageCount} 图</span>
              )}
              <button
                className="agent-queue-send"
                title="让当前轮让路并立即发送这条（运行中的代理继续运行）"
                onClick={() => sendNowQueued(item.id)}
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
                onClick={() => removeQueued(item.id)}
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
          skills={skillHints}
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
          onReady={markComposerReady}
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
          </div>
          <AgentMeta
            usage={activeUsage}
            liveSpeed={activeConv?.liveSpeed ?? null}
            contextLimit={contextLimit}
            quota={quota}
            compacting={activeCompacting !== null}
            modelControl={
              <ModelPicker cfg={agentConfig} selection={activeSelection} onChange={changeModel} />
            }
            // An edit is always sendable: it is what stops the running turn.
            busy={activeBusy && !(editing && editing.convKey === activeConv?.key)}
            sessionId={activeConv?.sessionId ?? null}
            usageRequests={activeConv?.usageRequests ?? []}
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
    </>
  );
}
