import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  agentApi,
  type AgentMode,
  type MaterialInfo,
  type ModelSelection,
  type SavedSessionMeta,
  type SessionModelConfig,
} from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import type { CodeSessionScope } from "@/code/sessionScope";
import { useActiveSessionReport } from "@/components/agent/useActiveSessionReport";
import { useRunningSessionReport } from "@/components/agent/useRunningSessionReport";
import { type Conv, type Turn } from "@/components/agent/model";
import { collectAgentCards, createAgentCards } from "@/components/agent/agentCards";
import type { AgentBinding } from "@/components/agent/agentBinding";
import { AgentPanelView } from "@/components/agent/AgentPanelView";
import {
  useBusySessions,
  useInputQueue,
  useInteractions,
} from "@/components/agent/useSessionPresence";
import { usePanelCatalog } from "@/components/agent/usePanelCatalog";
import { useSessionJobs } from "@/components/agent/useSessionJobs";
import { useSessionFlow } from "@/components/agent/useSessionFlow";
import { useSessionBootstrap } from "@/components/agent/useSessionBootstrap";
import { useAgentModeRef } from "@/components/agent/useAgentMode";
import { useProjectFiles } from "@/components/agent/useProjectFiles";
import { agentTranscriptViews } from "@/components/agent/transcriptView";
import { onPanelHostMoved } from "@/components/agent/agentPanelHost";
import { usePanelStream, type ScrollOwner } from "@/components/agent/usePanelStream";
import { useAgentConversation } from "@/components/agent/useAgentConversation";
import { usePanelCommands } from "@/components/agent/usePanelCommands";
import {
  findModel,
  findProvider,
  nextProvider,
  resolveSelection,
} from "@/components/agent/modelSelection";

/**
 * The assistant column of one scope: study content, a code project or an
 * invest instrument.
 *
 * The session model: a main session (follows the scope, it is reopened when
 * the content or the config changes) plus a few auxiliary sessions (forked
 * from any message with the "fork" button, the backend copies the history
 * prefix and the original session stays untouched). An auxiliary session is a
 * mid-conversation side question and lives in a floating popup anchored
 * bottom-right over the panel (half the panel's width and height), so the main
 * conversation stays visible behind it; Esc collapses it. The header dropdown
 * and ⌘⇧Y open the latest auxiliary session in that popup.
 *
 * The events are routed by sessionId: a streaming reply of a background
 * session (one that is not displayed) is still written into its own entries
 * and is complete when the user switches back to it.
 *
 * The scope arrives as a prop, never from the app store: `AgentWorkspace`
 * keeps one panel per scope and keeps a running one mounted after the user
 * moves elsewhere (another project, another material, another mode), so the
 * reader's input and the reply's writer survive the move. `active` says
 * whether this panel is the one on screen; only the active panel consumes the
 * global commands (a background panel must not react to a shortcut pressed in
 * the visible column).
 */
export function AgentPanel({
  binding,
  active,
  onActivity,
}: {
  binding: AgentBinding;
  /** Whether this panel is the one on screen (the global commands belong to it). */
  active: boolean;
  /** Report a live turn / a waiting answer, so the workspace keeps the panel mounted while it is in the background. */
  onActivity: (active: boolean) => void;
}) {
  /**
   * The scope is frozen at the binding: a background panel whose project or
   * material is no longer the store's current one must keep reading and
   * writing its own scope (the store moved on when the user switched).
   */
  const mode = binding.kind;
  const codeProject = binding.codeProject;
  const creativeMode = binding.creative;
  const investScope = binding.investScope;
  const materialContent = binding.materialContent;
  const setCreativeMode = useAppStore((s) => s.setCreativeMode);
  const flatFiles = useAppStore((s) => s.flatFiles);
  const folders = useAppStore((s) => s.folders);
  const recentFiles = useAppStore((s) => s.recentFiles);
  const currentFile = useAppStore((s) => s.currentFile);
  const vaultPath = useAppStore((s) => s.vaultPath);
  const agentConfigVersion = useAppStore((s) => s.agentConfigVersion);
  const agentSwitchSignal = useAppStore((s) => s.agentSwitchSessionSignal);
  const agentPanelCommand = useAppStore((s) => s.agentPanelCommand);
  const showToast = useAppStore((s) => s.showToast);
  const patchSettings = useAppStore((s) => s.patchSettings);
  /** The conversation font scale: it is written to the --agent-fs of the panel root, and both the body text and the derived sizes in the CSS multiply it. */
  const agentFontScale = useAppStore((s) => s.settings.agentFontScale);
  const permissionMode = useAppStore((s) => s.settings.agentPermissionMode);
  const sendWhileBusy = useAppStore((s) => s.settings.agentSendWhileBusy);
  /**
   * The session entered plan mode through EnterPlanMode. This is session
   * state, not the composer preference: the composer mode is what the next
   * session starts with, and the agent must not change the user's default.
   */
  const [planActive, setPlanActive] = useState(false);
  const [convs, setConvs] = useState<Conv[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  /** The auxiliary conversation shown in the floating side-question popup (null = collapsed). */
  const [popupKey, setPopupKey] = useState<string | null>(null);
  /** The conversation currently starting (connecting status shows in its own view only). */
  const [startingKey, setStartingKey] = useState<string | null>(null);
  /** The conv whose record is being read from disk (the transcript shows a placeholder, not the welcome state). */
  const [readingKey, setReadingKey] = useState<string | null>(null);
  /**
   * The backend sessions this panel is streaming right now. A panel holds
   * more than one while a session runs in the background (another session of
   * the same project was opened), so the flag is a set, never one id.
   */
  const { busySessions, busyRef, markBusy, markIdle } = useBusySessions();
  /** convKey → the catalog selection that session runs on (the picker's single source; a not-yet-started session keeps the choice its start will use). */
  const selectionByConvRef = useRef<Map<string, ModelSelection>>(new Map());
  /**
   * convKey → the last model-switch request issued. The thinking slider emits
   * one pick per level crossed, so switches overlap; only the newest request may
   * write its answer back, otherwise a slow older reply relabels the chip (and
   * appends its snapshot to the record) after a newer one already won.
   */
  const modelSeqRef = useRef<Map<string, number>>(new Map());
  /** convKey → the queue that keeps the backend's `set_model` calls in issue order. */
  const modelChainRef = useRef<Map<string, Promise<void>>>(new Map());
  const panelRef = useRef<HTMLElement>(null);
  const convsRef = useRef<Conv[]>([]);
  /** The restore generation: after switching the material, starting a new session or restoring the family again, the old read results are all void. */
  const restoreTokenRef = useRef(0);
  /** The sessions whose lazy start was already kicked off (it is started only once per switch, it does not wait for the first one to come back). */
  const lazyStartingRef = useRef<Set<string>>(new Set());
  /** convKey -> the first message of that session itself: after the first turn succeeded it is used to let the model name the session. */
  const titleSeedRef = useRef<Map<string, string>>(new Map());
  /** The sessions whose title was already requested (a failure is not retried, the local fallback title stays). */
  const titleAskedRef = useRef<Set<string>>(new Set());
  const turnsRef = useRef<Map<string, Turn>>(new Map());
  /** The content plus config a main session was already created for. */
  const startedKeyRef = useRef<string | null>(null);
  /** The request sequence number of the session start: an expired callback (the content or the config changed) is dropped instead of writing blindly. */
  const startTokenRef = useRef(0);
  /** The "restart the main session" button of ⌘⇧Y shares the same start path. */
  const [restartNonce, setRestartNonce] = useState(0);
  /** The heading of the history drawer: which material / project these sessions belong to. */
  const [scopeLabel, setScopeLabel] = useState<{ title: string; detail: string } | null>(null);
  const [savedSessions, setSavedSessions] = useState<SavedSessionMeta[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  /**
   * convKey -> the backend interaction parked on the user (a tool approval or
   * `ask_user_question`). Keyed by conversation, not held as one panel-wide
   * card: two sessions can be waiting at once in the background, and
   * activating one must show its own card. ZCode draws the same status from
   * the task's pending interaction; the sidebar's badge comes from the
   * backend (`agent_live_sessions`), this map is the card itself.
   */
  const { interactions, setInteraction, resolveInteraction, clearSessionInteractions } =
    useInteractions(convsRef);
  /**
   * The convs whose in-flight turn is being thrown away by an edit: the stream
   * handler must draw and record nothing for them until the rewrite is done.
   */
  const discardingRef = useRef<Set<string>>(new Set());
  const historyRef = useRef<HTMLDivElement>(null);
  const historyFocusPending = useRef(false);
  /**
   * agentPanelCommand is an increasing counter: only the entry that is newer
   * than the last one is executed. A panel mounted after a command existed
   * starts at that sequence — the command belonged to the panel that was on
   * screen then, not to this one.
   */
  const lastAgentCommandSeq = useRef(agentPanelCommand?.seq ?? 0);
  /** The last session-switch signal this panel acted on (each panel has its own). */
  const lastAgentSwitchSignal = useRef(agentSwitchSignal);
  const materialRef = useRef<{ identity: string; info: MaterialInfo | null } | null>(null);
  /**
   * The coding session scope: its transcript lives in the agent home
   * (`~/.bnote/projects/<project>/`), not in the vault. The identity is
   * `code:<project root>` so switching projects switches the session family
   * while a restart within one project restores the previous one.
   */
  const codeScopeRef = useRef<CodeSessionScope | null>(null);
  /** convKey -> the session record file. It is written when the start succeeded or the session was restored and appended after every turn. */
  const transcriptRef = useRef<Map<string, string>>(new Map());
  /** sessionId -> { convKey, record file }: the closing events of a session that was switched away still have to be written to disk. */
  const sessionIndexRef = useRef<
    Map<string, { convKey: string; path: string | null; home: boolean }>
  >(new Map());
  /** convKey -> whether the record lives in the agent home (coding sessions). Read by persistTurn, which may run after the conv left the list. */
  const transcriptHomeRef = useRef<Map<string, boolean>>(new Map());
  /** convKey -> the model config snapshot of the session (used to write the metadata line; it also has to be available for the closing turn of a session that was switched away). */
  const modelByConvRef = useRef<Map<string, SessionModelConfig | null>>(new Map());
  /** The restart counter (the reload / the plus for a new session): when it changes a new session is opened instead of restoring the most recent one. */
  const restartKeyRef = useRef<number | null>(null);
  /** The latest value of creativeMode (read through the ref inside the useCallback closure of startSession). */
  const creativeModeRef = useRef(creativeMode);
  useEffect(() => {
    creativeModeRef.current = creativeMode;
  }, [creativeMode]);
  /** The agent definition of this binding (coding / creative / study / invest), readable from long-lived callbacks. */
  const agentModeRef = useAgentModeRef(mode, creativeMode);
  /** The code project's file index for `@` completion (CC's ls-files snapshot). */
  const projectFiles = useProjectFiles(mode, codeProject);
  /**
   * Each conversation's reading position (unit + delta + whether it followed
   * the tail). The transcript restores it before paint on a switch; this is
   * also what tells the streaming follow whether the new conversation's
   * reader was at its end. The memory is app-wide: leaving this scope and
   * coming back mounts a new panel, and the positions must survive it.
   */
  const viewMemory = agentTranscriptViews;
  /**
   * How often the workspace re-parented this panel's mount. A move keeps the
   * React tree (and this state) but drops the browser's scroll offsets, so the
   * transcript puts the reader's place back on every bump.
   */
  const [hostMoves, setHostMoves] = useState(0);
  useEffect(() => onPanelHostMoved(binding.key, () => setHostMoves((n) => n + 1)), [binding.key]);

  useEffect(() => {
    convsRef.current = convs;
  }, [convs]);
  /**
   * A live copy of the saved sessions: the one-shot restore channel (the
   * project sidebar asking for a session of the open project) must read the
   * newest list without re-subscribing on every refresh.
   */
  const savedSessionsRef = useRef<SavedSessionMeta[]>([]);
  useEffect(() => {
    savedSessionsRef.current = savedSessions;
  }, [savedSessions]);
  /** A live copy of the key of the current main session (the shortcut effect must not rerun when the session changes). */
  const activeKeyRef = useRef<string | null>(null);
  useEffect(() => {
    activeKeyRef.current = activeKey;
  }, [activeKey]);
  /** A live copy of the popup conversation key (read by the command / stream effects). */
  const popupKeyRef = useRef<string | null>(null);
  useEffect(() => {
    popupKeyRef.current = popupKey;
  }, [popupKey]);

  const agentMode: AgentMode =
    mode === "code" ? "coding" : mode === "invest" ? "invest" : creativeMode ? "creative" : "study";
  const agentWorkdir = agentMode === "coding" ? (codeProject?.path ?? null) : null;
  const { skills, agentConfig } = usePanelCatalog(agentConfigVersion, agentMode, agentWorkdir);

  const updateConv = useCallback((key: string, patch: (c: Conv) => Conv) => {
    setConvs((prev) => prev.map((c) => (c.key === key ? patch(c) : c)));
  }, []);

  /**
   * The workspace's keep-alive signal: a turn that streams, a session that is
   * still starting and a card waiting for the user all mean the panel must
   * stay mounted after the user looks elsewhere — unmounting would end the
   * transcript writer in the middle of a reply or lose the card's answer.
   */
  const onActivityRef = useRef(onActivity);
  onActivityRef.current = onActivity;

  const flow = useSessionFlow({
    codeScopeRef,
    materialRef,
    agentModeRef,
    creativeModeRef,
    investScope,
    convsRef,
    busyRef,
    restoreTokenRef,
    startTokenRef,
    lazyStartingRef,
    transcriptRef,
    transcriptHomeRef,
    sessionIndexRef,
    modelByConvRef,
    selectionByConvRef,
    titleAskedRef,
    materialContent,
    setConvs,
    setActiveKey,
    setPopupKey,
    setSavedSessions,
    setReadingKey,
    setStarting: setStartingKey,
    updateConv,
    showToast,
  });

  const closePopup = useCallback(() => setPopupKey(null), []);
  const openForked = useCallback((key: string) => setPopupKey(key), []);

  const wasActiveRef = useRef(active);
  useSessionBootstrap({
    active,
    mode,
    codeProject,
    materialContent,
    creativeMode,
    investScope,
    investTitle: binding.investTitle,
    restartNonce,
    activateConv: flow.activateConv,
    attachRemoteSession: flow.attachRemoteSession,
    restoreFamily: flow.restoreFamily,
    refreshSessions: flow.refreshSessions,
    startSession: flow.startSession,
    keepRunning: flow.keepRunning,
    setRestartNonce,
    setSavedSessions,
    setScopeLabel,
    setConvs,
    setActiveKey,
    setPlanActive,
    showToast,
    convsRef,
    savedSessionsRef,
    codeScopeRef,
    materialRef,
    startedKeyRef,
    restartKeyRef,
    startTokenRef,
    restoreTokenRef,
    lastAgentSwitchSignal,
    wasActiveRef,
    agentSwitchSignal,
    popupKeyRef,
    closePopup,
  });

  /**
   * The assistant column owns its own placement. Working in it puts it in the
   * middle (the current mode's slot in `mainColumns`); the arrangement is
   * **sticky within the mode** — only working in another column moves it: a
   * click in the reader (or the focus-reading command) puts the content back
   * in the middle, a click in the notes column puts the notes there. The same
   * state decides what the page-turn key scrolls, so the visible layout and
   * the key target cannot disagree.
   */
  useEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const onFocusIn = () => useAppStore.getState().setMainColumn("agent");
    el.addEventListener("focusin", onFocusIn);
    return () => el.removeEventListener("focusin", onFocusIn);
  }, []);

  const activeConv = convs.find((c) => c.key === activeKey) ?? null;
  const popupConv = popupKey ? (convs.find((c) => c.key === popupKey) ?? null) : null;

  // The popup conversation can leave the list (new main session / family
  // restore / scope switch): collapse the popup instead of showing a ghost.
  useEffect(() => {
    if (popupKey && !convs.some((c) => c.key === popupKey)) setPopupKey(null);
  }, [convs, popupKey]);

  /**
   * The visible session's background jobs. Keyed by session id: two panels (or
   * a switched-away session) each keep their own table, and the backend's
   * `jobs` event is what writes it.
   */
  const sessionIds = useMemo(
    () => [activeConv?.sessionId ?? null, popupConv?.sessionId ?? null],
    [activeConv?.sessionId, popupConv?.sessionId],
  );
  const { queuedCount, setQueue, queueFor, removeQueued, sendQueuedNow } = useInputQueue(
    sessionIds,
    showToast,
  );
  const { jobsFor, jobsNow, onJobs, onJobOutput, stopJob } = useSessionJobs(sessionIds, showToast);

  const activeSessionFileId = activeConv?.sessionFileId ?? null;
  // The sidebar's highlight and the switcher's order follow what is on screen.
  useActiveSessionReport(active, mode, codeProject, activeSessionFileId);
  // The sidebar's running indicator for the session on screen (the immediate
  // spinner before the backend's live-session overlay read lands).
  const runningFileId =
    activeConv?.sessionId != null && busySessions.has(activeConv.sessionId)
      ? activeConv.sessionFileId
      : null;
  useRunningSessionReport(active, mode, codeProject, runningFileId);

  /**
   * Each mounted conversation view lends its scroll state to the streaming
   * follow path by conversation key; a hidden or closed view is not here, so
   * a background reply never moves the view the reader is looking at.
   */
  const scrollOwnersRef = useRef(new Map<string, ScrollOwner>());
  const registerScroll = useCallback((convKey: string, owner: ScrollOwner) => {
    scrollOwnersRef.current.set(convKey, owner);
    return () => {
      if (scrollOwnersRef.current.get(convKey) === owner) scrollOwnersRef.current.delete(convKey);
    };
  }, []);
  const scrollOwnerFor = useCallback(
    (convKey: string) => scrollOwnersRef.current.get(convKey) ?? null,
    [],
  );
  const isVisibleConv = useCallback(
    (convKey: string) => convKey === activeKeyRef.current || convKey === popupKeyRef.current,
    [],
  );

  /**
   * The live subagent cards, keyed by the `Agent` tool call. The panel is the
   * only writer (it owns `convs`); the transcript's rows subscribe, so a child
   * delta wakes that one card instead of the whole conversation.
   */
  const agentCards = useRef(createAgentCards()).current;
  const { dropStream } = usePanelStream({
    convsRef,
    turnsRef,
    sessionIndexRef,
    setConvs,
    updateConv,
    writer: flow.writer,
    clearSessionInteractions,
    markIdle,
    markBusy,
    onJobs,
    onJobOutput,
    onQueue: setQueue,
    setInteraction,
    resolveInteraction,
    setPlanActive,
    titleSeedRef,
    generateTitle: flow.generateTitle,
    discardingRef,
    isVisibleConv,
    scrollOwnerFor,
  });

  // Stream events; route by sessionId into the owning conversation.
  // The composer mode is a settings value (new sessions inherit it) mirrored
  // onto the live session, which is where the tool dispatch reads it.
  useEffect(() => {
    if (!activeConv?.sessionId) return;
    void agentApi
      .setPermissionMode(activeConv.sessionId, permissionMode)
      .catch((e) => console.warn("[agent] failed to set permission mode", e));
  }, [activeConv?.sessionId, permissionMode]);

  /**
   * A queued message is pending work, not conversation: an idle panel holding
   * one (a message waiting for the next turn) must stay mounted like a busy
   * one, so its strip stays visible; the backend still delivers it either way.
   */
  useEffect(() => {
    onActivityRef.current(
      busySessions.size > 0 ||
        startingKey !== null ||
        Object.keys(interactions).length > 0 ||
        queuedCount > 0,
    );
  }, [busySessions, startingKey, interactions, queuedCount]);

  const conversationBase = {
    scopeKey: binding.key,
    mode,
    agentMode,
    creativeMode,
    codeProject,
    materialContent,
    vaultPath,
    flatFiles,
    folders,
    recentFiles,
    currentFile,
    agentFontScale,
    skills,
    agentConfig,
    permissionMode,
    sendWhileBusy,
    showToast,
    busySessions,
    busyRef,
    convsRef,
    turnsRef,
    titleSeedRef,
    discardingRef,
    selectionByConvRef,
    modelSeqRef,
    modelChainRef,
    modelByConvRef,
    codeScopeRef,
    projectFiles,
    agentModeRef,
    setConvs,
    updateConv,
    writer: flow.writer,
    dropStream,
    startSession: flow.startSession,
    markBusy,
    markIdle,
    viewMemory,
    hostMoves,
    registerScroll,
    resolveInteraction,
    openForked,
  };

  const mainConversation = useAgentConversation({
    ...conversationBase,
    conv: activeConv,
    mounted: true,
    visible: active,
    mainView: true,
    starting: startingKey !== null && startingKey === activeConv?.key,
    readingKey,
    interaction: activeConv ? interactions[activeConv.key] : undefined,
    queued: queueFor(activeConv?.sessionId ?? null),
    onRemoveQueued: removeQueued,
    onSendNowQueued: sendQueuedNow,
    jobs: jobsFor(activeConv?.sessionId ?? null),
    jobsNow,
    onStopJob: stopJob,
    newSession: () => setRestartNonce((n) => n + 1),
  });

  const popupConversation = useAgentConversation({
    ...conversationBase,
    conv: popupConv,
    mounted: popupConv !== null,
    visible: active && popupConv !== null,
    mainView: false,
    starting: startingKey !== null && startingKey === popupConv?.key,
    readingKey,
    interaction: popupConv ? interactions[popupConv.key] : undefined,
    queued: queueFor(popupConv?.sessionId ?? null),
    onRemoveQueued: removeQueued,
    onSendNowQueued: sendQueuedNow,
    jobs: jobsFor(popupConv?.sessionId ?? null),
    jobsNow,
    onStopJob: stopJob,
    newSession: closePopup,
  });

  // Opening (or replacing) the side-question popup hands the keyboard to its
  // composer and leaves it insert-ready: an auxiliary session exists to type a
  // question right away, not to land in vim's normal mode. The panel behind
  // keeps its own draft and focus target.
  useEffect(() => {
    if (!popupKey) return;
    const frame = requestAnimationFrame(() => {
      popupConversation.focusInput();
      popupConversation.composerRef.current?.enterInsert();
    });
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [popupKey]);

  const parentConv = activeConv?.parent
    ? (convs.find((c) => c.key === activeConv.parent) ?? null)
    : null;

  // Publish the subagent cards after every conv change: the transcript rows
  // read them through their own subscription (an effect, so the write never
  // happens during a render).
  useEffect(() => {
    agentCards.replace(collectAgentCards(convs));
  }, [convs, agentCards]);

  const switchProvider = useCallback(() => {
    if (!agentConfig) {
      showToast("模型配置尚未加载");
      return;
    }
    if (agentConfig.providers.filter((p) => p.models.length > 0).length < 2) {
      showToast("只有一个可用供应商,无法切换");
      return;
    }
    const current =
      mainConversation.activeSelection ??
      resolveSelection(agentConfig, null, agentMode)?.selection ??
      null;
    const next = nextProvider(agentConfig, current, 1);
    if (!next) {
      showToast("没有其他供应商可切换");
      return;
    }
    const provider = findProvider(agentConfig, next.provider_id);
    const model = findModel(provider, next.model_id);
    void agentApi
      .setModeSelection(agentMode, next)
      .then((saved) => {
        // Apply the new provider to the open conversation too; the persisted
        // per-mode selection covers every session created after this.
        mainConversation.changeModel(saved);
        useAppStore.getState().bumpAgentConfigVersion();
        showToast(
          `已切换供应商: ${provider?.name ?? saved.provider_id}${model ? ` / ${model.name || model.id}` : ""}`,
        );
      })
      .catch((e) => showToast(`切换供应商失败: ${String(e)}`));
  }, [agentConfig, agentMode, mainConversation, showToast]);

  const { stopAgent } = usePanelCommands({
    command: agentPanelCommand,
    lastCommandSeq: lastAgentCommandSeq,
    active,
    insertIntoInput: mainConversation.insertIntoInput,
    openSlashCommands: mainConversation.openSlashCommands,
    suggestTrigger: mainConversation.suggestTrigger,
    openPopupSlashCommands: popupConversation.openSlashCommands,
    popupSuggestTrigger: popupConversation.suggestTrigger,
    activeConv,
    parentConv,
    showToast,
    forkFrom: mainConversation.forkFrom,
    switchProvider,
    activateConv: flow.activateConv,
    pendingImages: mainConversation.pendingImages,
    setRestartNonce,
    setHistoryOpen,
    historyOpen,
    setCreativeMode,
    creativeModeRef,
    composerRef: mainConversation.composerRef,
    historyRef,
    historyFocusPending,
    convsRef,
    popupOpen: popupConv !== null,
    focusPopup: popupConversation.focusInput,
    closePopup,
  });

  return (
    <AgentPanelView
      panelRef={panelRef}
      active={active}
      mode={mode}
      creativeMode={creativeMode}
      codeProject={codeProject}
      materialContent={materialContent}
      agentFontScale={agentFontScale}
      patchSettings={patchSettings}
      convs={convs}
      activeKey={activeKey}
      activateConv={flow.activateConv}
      historyOpen={historyOpen}
      setHistoryOpen={setHistoryOpen}
      setRestartNonce={setRestartNonce}
      parentConv={parentConv}
      startSession={flow.startSession}
      updateConv={updateConv}
      agentCards={agentCards}
      stopAgent={stopAgent}
      historyRef={historyRef}
      scopeLabel={scopeLabel}
      savedSessions={savedSessions}
      restoreFamily={flow.restoreFamily}
      planActive={planActive}
      main={mainConversation}
      popup={popupConv ? popupConversation : null}
      onClosePopup={closePopup}
    />
  );
}
