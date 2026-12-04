import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  agentApi,
  type MaterialInfo,
  type ModelSelection,
  type SavedSessionMeta,
  type SessionModelConfig,
} from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import { imeBeginSkillSearch, imeEndSkillSearch } from "@/editor/imeSwitch";
import type { CodeSessionScope } from "@/code/sessionScope";
import { useActiveSessionReport } from "@/components/agent/useActiveSessionReport";
import { useProjectSidebarStore } from "@/code/projectSidebarStore";
import { agentEditedPath } from "@/code/agentEdits";
import { useCodeStore } from "@/code/store";
import type { SuggestTrigger } from "@/agent/suggest";
import type { AgentImage } from "@/study/agentImages";
import { type Conv, type Turn } from "@/components/agent/model";
import { collectAgentCards, createAgentCards } from "@/components/agent/agentCards";
import { lastUserEntryIndex } from "@/components/agent/editResend";
import { buildSuggestItems } from "@/components/agent/AgentSuggest";
import type { AgentBinding } from "@/components/agent/agentBinding";
import type { ComposerController } from "@/components/agent/AgentComposer";
import { AgentPanelView } from "@/components/agent/AgentPanelView";
import { useBusySessions, useInteractions } from "@/components/agent/useSessionPresence";
import { usePanelCatalog } from "@/components/agent/usePanelCatalog";
import { useSessionJobs } from "@/components/agent/useSessionJobs";
import { useSessionFlow } from "@/components/agent/useSessionFlow";
import { useSessionBootstrap } from "@/components/agent/useSessionBootstrap";
import { useAgentModeRef } from "@/components/agent/useAgentMode";
import { useProjectFiles } from "@/components/agent/useProjectFiles";
import { usePromptHistory } from "@/components/agent/usePromptHistory";
import { useTranscriptScroll } from "@/components/agent/useTranscriptScroll";
import { agentTranscriptViews } from "@/components/agent/transcriptView";
import { onPanelHostMoved } from "@/components/agent/agentPanelHost";
import { usePanelStream } from "@/components/agent/usePanelStream";
import { useComposerHandlers } from "@/components/agent/useComposerHandlers";
import { useSendPath, type PanelEditing } from "@/components/agent/useSendPath";
import { useEditPath } from "@/components/agent/useEditPath";
import { usePanelCommands } from "@/components/agent/usePanelCommands";
import { useModelSwitch } from "@/components/agent/useModelSwitch";
import { useGoal } from "@/components/agent/useGoal";

/**
 * The assistant column of one scope: study content, a code project or an
 * invest instrument.
 *
 * The session model: a main session (follows the scope, it is reopened when
 * the content or the config changes) plus a few auxiliary sessions (forked
 * from any message with the "fork" button, the backend copies the history
 * prefix and the original session stays untouched). The dropdown in the
 * header and ⌘⇧Y switch between the sessions.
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
  const [modeOpen, setModeOpen] = useState(false);
  const modeRef = useRef<HTMLDivElement | null>(null);
  const [convs, setConvs] = useState<Conv[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [input, setInput] = useState("");
  /** The images waiting to be sent (pasted screenshots / picked files), they enter the backend session history together with the message. */
  const [pendingImages, setPendingImages] = useState<AgentImage[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** The IME composition session (bookkeeping via compositionstart/end): Enter must not send while a candidate is confirmed. */
  const composingRef = useRef(false);
  const [starting, setStarting] = useState(false);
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
  const scrollRef = useRef<HTMLDivElement>(null);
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
  /** The prompt box's editor (text, caret, vim mode); null until mounted. */
  const composerRef = useRef<ComposerController | null>(null);
  /** The global vim switch: with it on, the composer is a vim surface too. */
  const vim = useAppStore((s) => s.settings.vim);

  // The composer's own auto height follows the content (CM sizes itself); a
  // font-size change re-wraps every line at a new height, and the CSS var
  // lands without an editor transaction, so the measurement is requested.
  useEffect(() => {
    composerRef.current?.view()?.requestMeasure();
  }, [agentFontScale]);
  /**
   * The message loaded in the composer to be rewritten and resent (ZCode's
   * composer edit mode): which conv, which row, and the draft it replaced —
   * cancel puts that draft back.
   */
  const [editing, setEditing] = useState<PanelEditing | null>(null);
  /**
   * The convs whose in-flight turn is being thrown away by an edit: the stream
   * handler must draw and record nothing for them until the rewrite is done.
   */
  const discardingRef = useRef<Set<string>>(new Set());
  /** An edit is being submitted: neither cancel nor another target may move under the backend's rewind. */
  const editSubmittingRef = useRef(false);
  /** The pending images, readable from callbacks whose identity must not follow every keystroke. */
  const pendingImagesRef = useRef<AgentImage[]>([]);
  useEffect(() => {
    pendingImagesRef.current = pendingImages;
  }, [pendingImages]);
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
   * Streaming auto-follow is on while a turn streams; an upward scroll by the
   * user (wheel / trackpad / a page flip) turns it off for the rest of the
   * turn — once they take the scroll, the view must not fight back.
   */
  const followRef = useRef(true);
  /**
   * The freeze cap of the running turn: the scrollTop at which the reply start
   * (the line right below the newest user message) sits on the shade line. The
   * follow never scrolls past it — reached it, the view stays put and the
   * growing reply below is read by scrolling manually. Null = no shade, no cap.
   */
  const turnCapRef = useRef<number | null>(null);
  /** The scrollTop the follow last left the view at: any decrease below it
   *  while streaming is the user taking over (see the scroll listener). */
  const lastFollowPosRef = useRef<number | null>(null);
  /**
   * The reader is parked at the end. A column swap, a window resize or a
   * divider drag reflows every row, so the same scrollTop then sits above the
   * end; this is what tells the resize handler to go back there.
   */
  const atEndRef = useRef(true);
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
  /** A live copy of the key of the current session (the shortcut effect must not rerun when the session changes). */
  const activeKeyRef = useRef<string | null>(null);
  useEffect(() => {
    activeKeyRef.current = activeKey;
  }, [activeKey]);

  const agentMode =
    mode === "code" ? "coding" : mode === "invest" ? "invest" : creativeMode ? "creative" : "study";
  const agentWorkdir = agentMode === "coding" ? (codeProject?.path ?? null) : null;
  const { skills, agentConfig } = usePanelCatalog(agentConfigVersion, agentMode, agentWorkdir);

  const [suggestTrigger, setSuggestTrigger] = useState<SuggestTrigger | null>(null);
  const [suggestIndex, setSuggestIndex] = useState(0);

  const suggestItems = useMemo(
    () =>
      buildSuggestItems({
        trigger: suggestTrigger,
        skills,
        flatFiles,
        recentFiles,
        vaultPath,
        currentFile,
        projectFiles: mode === "code" ? (projectFiles ?? []) : null,
      }),
    [suggestTrigger, skills, flatFiles, recentFiles, vaultPath, currentFile, mode, projectFiles],
  );

  const activeConv = convs.find((c) => c.key === activeKey) ?? null;
  /** The visible session's own parked card: a background session's card stays hidden until it is activated. */
  const activeInteraction = activeConv ? interactions[activeConv.key] : undefined;
  /**
   * The visible session's background jobs. Keyed by session id: two panels (or
   * a switched-away session) each keep their own table, and the backend's
   * `jobs` event is what writes it.
   */
  const activeSessionId = activeConv?.sessionId ?? null;
  const {
    jobs: activeJobs,
    jobsNow,
    onJobs,
    onJobOutput,
    stopJob,
  } = useSessionJobs(activeSessionId, showToast);
  /**
   * The row the "edit and resend" handle sits on: the last user message of a
   * conversation that has a live session. A subagent's timeline and a session
   * that never came up have nothing to resend to.
   */
  const editTargetIndex =
    activeConv && !activeConv.agent && activeConv.sessionId
      ? lastUserEntryIndex(activeConv.entries)
      : null;
  const activeSessionFileId = activeConv?.sessionFileId ?? null;
  // The sidebar's highlight and the switcher's order follow what is on screen.
  useActiveSessionReport(active, mode, codeProject, activeSessionFileId);
  /**
   * The sidebar's running indicator for the session on screen. The store
   * holds one local mark; the backend's live-session overlay carries every
   * other running session of the project, so this only needs to publish the
   * visible one (the immediate spinner before the next overlay read).
   */
  const runningFileId =
    activeConv?.sessionId != null && busySessions.has(activeConv.sessionId)
      ? activeConv.sessionFileId
      : null;
  useEffect(() => {
    // A background panel must not speak for the row: the visible project's
    // panel publishes the local busy mark, and the backend's live-session
    // overlay carries every other running session.
    if (!active) return;
    const sidebar = useProjectSidebarStore.getState();
    if (mode !== "code" || !codeProject || runningFileId === null) {
      sidebar.setRunningSession(null);
      return;
    }
    sidebar.setRunningSession({ workdir: codeProject.path, id: runningFileId });
  }, [active, mode, codeProject, runningFileId]);
  // Only a non-empty sessionId counts as "generating": while the session is
  // not up yet (or the start failed) it is not in the busy set.
  // A subagent's own transcript streams while its row is running — it is not
  // the panel's busy session (that one is the parent's), so it is derived from
  // the run record instead.
  const activeBusy = activeConv?.agent
    ? activeConv.agent.status === "running"
    : activeConv?.sessionId != null && busySessions.has(activeConv.sessionId);
  /** The active session's compaction (it runs before the next model request of a turn). */
  const activeCompacting = activeConv?.compacting ?? null;

  const updateConv = useCallback((key: string, patch: (c: Conv) => Conv) => {
    setConvs((prev) => prev.map((c) => (c.key === key ? patch(c) : c)));
  }, []);

  // Goal actions the strip, the editor and `/goal` share; the backend owns
  // the goal and these write its answer back into the conversation.
  const goalActions = useGoal({ activeConv, updateConv, showToast });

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
    setSavedSessions,
    setReadingKey,
    setStarting,
    updateConv,
    showToast,
  });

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
    activeKeyRef,
    codeScopeRef,
    materialRef,
    startedKeyRef,
    restartKeyRef,
    startTokenRef,
    restoreTokenRef,
    lastAgentSwitchSignal,
    wasActiveRef,
    agentSwitchSignal,
  });

  /**
   * The assistant column owns its own placement. Working in it puts it in the
   * middle (mainColumn); that swap is **sticky** — moving the focus to the
   * notes column does not move it back, only a click in the content column or
   * the focus-reading command does. The same state decides what the page-turn
   * key scrolls, so the visible layout and the key target cannot disagree.
   */
  useEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const onFocusIn = () => useAppStore.getState().setMainColumn("agent");
    el.addEventListener("focusin", onFocusIn);
    return () => el.removeEventListener("focusin", onFocusIn);
  }, []);

  useTranscriptScroll({
    scrollRef,
    active,
    activeConv,
    followRef,
    lastFollowPosRef,
    atEndRef,
    viewMemory,
  });

  const prompt = usePromptHistory({
    composerRef,
    input,
    setInput,
    setSuggestTrigger,
    setSuggestIndex,
    suggestTrigger,
    codeScopeRef,
    vaultPath,
  });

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
    setInteraction,
    resolveInteraction,
    setPlanActive,
    onToolEdited: (_convKey, tool) => {
      // The change view belongs to the code project on screen; its scope is the
      // workdir the coding session writes into. A background coding session
      // that edits files is exactly when the user wants to see the change set.
      // A project without git has no change view to show — leave the editor be.
      const workdir = codeScopeRef.current?.workdir;
      if (!workdir) return;
      if (useCodeStore.getState().git?.isRepo !== true) return;
      const path = agentEditedPath(workdir, tool.name, tool.input);
      if (path) useCodeStore.getState().revealDiffFiles([path]);
    },
    titleSeedRef,
    generateTitle: flow.generateTitle,
    activeKeyRef,
    discardingRef,
    scrollRef,
    followRef,
    lastFollowPosRef,
    turnCapRef,
  });

  // Stream events; route by sessionId into the owning conversation.
  // The composer mode is a settings value (new sessions inherit it) mirrored
  // onto the live session, which is where the tool dispatch reads it.
  useEffect(() => {
    if (!activeSessionId) return;
    void agentApi
      .setPermissionMode(activeSessionId, permissionMode)
      .catch((e) => console.warn("[agent] failed to set permission mode", e));
  }, [activeSessionId, permissionMode]);

  // The mode popover closes on any click outside it.
  useEffect(() => {
    if (!modeOpen) return;
    const onDown = (event: MouseEvent) => {
      if (modeRef.current && !modeRef.current.contains(event.target as Node)) {
        setModeOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [modeOpen]);

  const sendPath = useSendPath({
    composerRef,
    input,
    pendingImages,
    setPendingImages,
    activeConv,
    editing,
    setEditing,
    setSuggestTrigger,
    skills,
    mode,
    codeProject,
    sendWhileBusy,
    agentModeRef,
    busyRef,
    convsRef,
    turnsRef,
    titleSeedRef,
    discardingRef,
    editSubmittingRef,
    scrollRef,
    followRef,
    lastFollowPosRef,
    turnCapRef,
    updateConv,
    resetHistory: () => {
      prompt.historyIndexRef.current = -1;
      prompt.historyItemsRef.current = null;
    },
    markBusy,
    markIdle,
    showToast,
    setRestartNonce,
    writeComposer: prompt.writeComposer,
    writer: flow.writer,
    dropStream,
  });

  /**
   * A queued message is pending work, not conversation: an idle panel holding
   * one (a refused send waiting for retry) must stay mounted like a busy one,
   * or switching away would lose the message.
   */
  const queuedCount = Object.keys(sendPath.queues).length;
  useEffect(() => {
    onActivityRef.current(
      busySessions.size > 0 || starting || Object.keys(interactions).length > 0 || queuedCount > 0,
    );
  }, [busySessions, starting, interactions, queuedCount]);

  /**
   * The queue drains on every idle transition: a message queued while a turn
   * was generating starts as soon as that turn ends (or, in the immediate
   * mode, as soon as the aborted turn has unwound). The busy set's identity
   * changes on each transition, which is what wakes this effect.
   */
  useEffect(() => {
    sendPath.drainQueues();
  }, [busySessions, sendPath.drainQueues]);

  const editPath = useEditPath({
    activeConv,
    activeKey,
    editing,
    setEditing,
    composerRef,
    pendingImagesRef,
    setInput,
    setPendingImages,
    setSuggestTrigger,
    editSubmittingRef,
    showToast,
    startSession: flow.startSession,
    setConvs,
    setActiveKey,
    materialContent,
  });

  const parentConv = activeConv?.parent
    ? (convs.find((c) => c.key === activeConv.parent) ?? null)
    : null;

  // Publish the subagent cards after every conv change: the transcript rows
  // read them through their own subscription (an effect, so the write never
  // happens during a render).
  useEffect(() => {
    agentCards.replace(collectAgentCards(convs));
  }, [convs, agentCards]);

  const { stopAgent } = usePanelCommands({
    command: agentPanelCommand,
    lastCommandSeq: lastAgentCommandSeq,
    active,
    insertIntoInput: prompt.insertIntoInput,
    openSlashCommands: prompt.openSlashCommands,
    suggestTrigger,
    activeConv,
    parentConv,
    showToast,
    forkFrom: editPath.forkFrom,
    activateConv: flow.activateConv,
    pendingImages,
    setPendingImages,
    setRestartNonce,
    setHistoryOpen,
    historyOpen,
    setCreativeMode,
    creativeModeRef,
    composerRef,
    historyRef,
    historyFocusPending,
    convsRef,
  });

  const { changeModel, activeSelection, contextLimit, activeUsage } = useModelSwitch({
    activeConv,
    agentConfig,
    activeKeyRef,
    convsRef,
    selectionByConvRef,
    modelSeqRef,
    modelChainRef,
    modelByConvRef,
    updateConv,
    writer: flow.writer,
    showToast,
  });

  /** The completion popup is showing: its keys are the popup's (see composerKeys). */
  const suggestOpen = Boolean(suggestTrigger && suggestItems.length > 0);

  // The `/` picker searches skill names with the English source; the moment it
  // closes (Tab pick, Esc, deleting the slash, leaving the box) the composer
  // takes its own source back. Typing "/" by hand and the ⌘/ shortcut both
  // land here, so one rule covers both entry points.
  useEffect(() => {
    if (suggestTrigger?.kind === "skill") imeBeginSkillSearch();
    return () => imeEndSkillSearch();
  }, [suggestTrigger?.kind]);

  const { onComposerChange, onComposerKeyDownCapture, onComposerPasteCapture, onComposerBlur } =
    useComposerHandlers({
      composerRef,
      composingRef,
      input,
      setInput,
      setSuggestTrigger,
      setSuggestIndex,
      vim,
      suggestOpen,
      suggestItems,
      suggestIndex,
      pickSuggestion: prompt.pickSuggestion,
      historyBack: prompt.historyBack,
      stepHistory: prompt.stepHistory,
      historyIndexRef: prompt.historyIndexRef,
      send: sendPath.send,
      addImages: sendPath.addImages,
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
      activeConv={activeConv}
      starting={starting}
      send={sendPath.send}
      startSession={flow.startSession}
      updateConv={updateConv}
      scrollRef={scrollRef}
      activeBusy={activeBusy}
      reading={readingKey !== null && readingKey === activeConv?.key}
      viewMemory={viewMemory}
      hostMoves={hostMoves}
      atEndRef={atEndRef}
      forkFrom={editPath.forkFrom}
      editTargetIndex={editTargetIndex}
      editing={editing}
      beginEdit={editPath.beginEdit}
      agentCards={agentCards}
      stopAgent={stopAgent}
      activeSessionId={activeSessionId}
      activeJobs={activeJobs}
      jobsNow={jobsNow}
      stopJob={stopJob}
      activeInteraction={activeInteraction}
      resolveInteraction={resolveInteraction}
      showToast={showToast}
      suggestTrigger={suggestTrigger}
      suggestItems={suggestItems}
      suggestIndex={suggestIndex}
      setSuggestIndex={setSuggestIndex}
      pickSuggestion={prompt.pickSuggestion}
      pendingImages={pendingImages}
      setPendingImages={setPendingImages}
      queued={activeConv ? (sendPath.queues[activeConv.key] ?? []) : []}
      onRemoveQueued={(id) => {
        if (activeConv) sendPath.removeQueued(activeConv.key, id);
      }}
      onRetryQueued={(id) => {
        if (activeConv) sendPath.retryQueued(activeConv.key, id);
      }}
      composerRef={composerRef}
      composingRef={composingRef}
      input={input}
      cancelEdit={editPath.cancelEdit}
      onComposerChange={onComposerChange}
      onComposerBlur={onComposerBlur}
      onComposerKeyDownCapture={onComposerKeyDownCapture}
      onComposerPasteCapture={onComposerPasteCapture}
      addImages={sendPath.addImages}
      permissionMode={permissionMode}
      planActive={planActive}
      goalActions={goalActions}
      agentConfig={agentConfig}
      activeSelection={activeSelection}
      activeUsage={activeUsage}
      activeCompacting={activeCompacting}
      contextLimit={contextLimit}
      changeModel={changeModel}
      historyRef={historyRef}
      scopeLabel={scopeLabel}
      savedSessions={savedSessions}
      restoreFamily={flow.restoreFamily}
      abort={sendPath.abort}
      fileInputRef={fileInputRef}
    />
  );
}
