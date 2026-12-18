import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  type AgentConfig,
  type AgentJobInfo,
  type AgentMode,
  type AgentQueuedInput,
  type ModelSelection,
  type SessionModelConfig,
  type SkillInfo,
  type StudyContent,
} from "@/lib/tauri";
import type { CodeProjectRef, Settings } from "@/state/appStore";
import { useAppStore } from "@/state/appStore";
import { imeBeginSkillSearch, imeEndSkillSearch, imeOnComposerFocus } from "@/editor/imeSwitch";
import type { CodeSessionScope } from "@/code/sessionScope";
import type { SuggestTrigger } from "@/agent/suggest";
import type { SkillHint } from "@/agent/skillChip";
import type { AgentImage } from "@/study/agentImages";
import type { AgentBinding } from "./agentBinding";
import type { ComposerController } from "./AgentComposer";
import { buildSuggestItems } from "./AgentSuggest";
import { lastUserEntryIndex } from "./editResend";
import type { Conv, Turn } from "./model";
import type { PanelInteraction } from "./useSessionPresence";
import type { ScrollOwner } from "./usePanelStream";
import type { TranscriptWriter } from "./transcriptWriter";
import type { TranscriptViewMemory } from "./transcriptView";
import { stripImageTokens } from "@/agent/attachments";
import { useConversationDrafts } from "./useConversationDrafts";
import { usePromptHistory } from "./usePromptHistory";
import { useTranscriptScroll } from "./useTranscriptScroll";
import { useGoal } from "./useGoal";
import { useSendPath, type PanelEditing } from "./useSendPath";
import { useEditPath } from "./useEditPath";
import type { AgentModeName, SessionFlow } from "./useSessionFlow";
import { useModelSwitch } from "./useModelSwitch";
import { useComposerHandlers } from "./useComposerHandlers";
import type { ProjectEntries } from "./useProjectFiles";

/**
 * One mounted conversation view's state: composer draft and images, scroll
 * ownership, prompt history, the send/edit paths and model switching.
 *
 * The panel owns the conversation list and the stream; each view (the main
 * panel plus the floating auxiliary popup when open) calls this hook once, so
 * two conversations can be live at the same time without sharing a draft, a
 * scroll position or a sending path.
 */
export type AgentConversationArgs = {
  conv: Conv | null;
  /** Whether this conversation's view is rendered (a closed popup is not). */
  mounted: boolean;
  /** Whether its view is on screen (an off-screen host hides it). */
  visible: boolean;
  /** Which surface owns the page-turn key while on screen: main or the floating popup. */
  mainView: boolean;
  starting: boolean;
  readingKey: string | null;
  interaction: PanelInteraction | undefined;
  queued: AgentQueuedInput[];
  onRemoveQueued: (sessionId: string | null, id: number) => void;
  onSendNowQueued: (sessionId: string | null, id: number) => void;
  jobs: AgentJobInfo[];
  jobsNow: number;
  onStopJob: (sessionId: string, jobId: string) => void;
  // scope-level values shared by both views
  /** The panel scope's identity (`AgentBinding.key`): drafts are keyed under it. */
  scopeKey: string;
  mode: AgentBinding["kind"];
  /** The agent definition/mode this panel runs (`AgentModeName`): decides the fresh-session default. */
  agentMode: AgentMode;
  creativeMode: boolean;
  codeProject: CodeProjectRef | null;
  materialContent: StudyContent | null;
  vaultPath: string | null;
  flatFiles: string[];
  folders: string[];
  recentFiles: string[];
  currentFile: string | null;
  agentFontScale: number;
  skills: SkillInfo[];
  agentConfig: AgentConfig | null;
  permissionMode: Settings["agentPermissionMode"];
  sendWhileBusy: Settings["agentSendWhileBusy"];
  showToast: (msg: string) => void;
  busySessions: ReadonlySet<string>;
  busyRef: RefObject<Set<string>>;
  convsRef: RefObject<Conv[]>;
  turnsRef: RefObject<Map<string, Turn>>;
  titleSeedRef: RefObject<Map<string, string>>;
  discardingRef: RefObject<Set<string>>;
  selectionByConvRef: RefObject<Map<string, ModelSelection>>;
  modelSeqRef: RefObject<Map<string, number>>;
  modelChainRef: RefObject<Map<string, Promise<void>>>;
  modelByConvRef: RefObject<Map<string, SessionModelConfig | null>>;
  codeScopeRef: RefObject<CodeSessionScope | null>;
  projectFiles: ProjectEntries | null;
  agentModeRef: RefObject<AgentModeName>;
  setConvs: Dispatch<SetStateAction<Conv[]>>;
  updateConv: (key: string, patch: (c: Conv) => Conv) => void;
  writer: TranscriptWriter;
  dropStream: (sessionId: string) => void;
  startSession: SessionFlow["startSession"];
  markBusy: (sessionId: string) => void;
  markIdle: (sessionId: string) => void;
  viewMemory: TranscriptViewMemory;
  hostMoves: number;
  registerScroll: (convKey: string, owner: ScrollOwner) => () => void;
  resolveInteraction: (id: string) => void;
  newSession: () => void;
  openForked: (convKey: string) => void;
};

export type AgentConversationController = ReturnType<typeof useAgentConversation>;

export function useAgentConversation(args: AgentConversationArgs) {
  const {
    conv: activeConv,
    mounted,
    visible: active,
    mainView,
    starting,
    readingKey,
    interaction: activeInteraction,
    queued,
    onRemoveQueued,
    onSendNowQueued,
    jobs: activeJobs,
    jobsNow,
    onStopJob,
    scopeKey,
    mode,
    agentMode,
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
    writer,
    dropStream,
    startSession,
    markBusy,
    markIdle,
    viewMemory,
    hostMoves,
    registerScroll,
    resolveInteraction,
    newSession,
    openForked,
  } = args;

  const vim = useAppStore((s) => s.settings.vim);
  const [input, setInputState] = useState("");
  const inputRef = useRef(input);
  inputRef.current = input;
  /** The images waiting to be sent (pasted screenshots / picked files), they enter the backend session history together with the message. */
  const [pendingImages, setPendingImages] = useState<AgentImage[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** The IME composition session (bookkeeping via compositionstart/end): Enter must not send while a candidate is confirmed. */
  const composingRef = useRef(false);
  const [suggestTrigger, setSuggestTrigger] = useState<SuggestTrigger | null>(null);
  const [suggestIndex, setSuggestIndex] = useState(0);
  /** The prompt box's editor (text, caret, vim mode); null until mounted. */
  const composerRef = useRef<ComposerController | null>(null);
  /**
   * The message loaded in the composer to be rewritten and resent (ZCode's
   * composer edit mode): which conv, which row, and the draft it replaced —
   * cancel puts that draft back.
   */
  const [editing, setEditingState] = useState<PanelEditing | null>(null);
  /**
   * The same value synchronously: the composer's change listener fires inside
   * a dispatch, before React commits, and must know an edit is open (its text
   * is the message being rewritten, not the conversation's draft).
   */
  const editingRef = useRef<PanelEditing | null>(null);
  const setEditing = useCallback((next: PanelEditing | null) => {
    editingRef.current = next;
    setEditingState(next);
  }, []);
  /** The open edit belongs to the conversation that opened it: leaving abandons it and restores that conversation's draft. */
  const clearEditing = useCallback(() => setEditing(null), [setEditing]);
  /** An edit is being submitted: neither cancel nor another target may move under the backend's rewind. */
  const editSubmittingRef = useRef(false);
  /** The pending images, readable from callbacks whose identity must not follow every keystroke. */
  const pendingImagesRef = useRef<AgentImage[]>([]);
  useEffect(() => {
    pendingImagesRef.current = pendingImages;
  }, [pendingImages]);
  /** Assigned below with the prompt history refs the loading of another conversation's draft resets. */
  const resetPromptListRef = useRef<() => void>(() => {});

  // The composer's text is mirrored into per-conversation drafts: every change
  // goes through this setter (typing, history recall, a send's clear), and the
  // draft hook swaps the composer's document when the conversation changes.
  const drafts = useConversationDrafts({
    scopeKey,
    conv: activeConv,
    composerRef,
    editingRef,
    clearEditing,
    fallback: () => ({
      text: stripImageTokens(inputRef.current),
      images: pendingImagesRef.current,
    }),
    onLoad: (draft) => {
      const text = draft?.text ?? "";
      inputRef.current = text;
      setInputState(text);
      setPendingImages(draft?.images ?? []);
      setSuggestTrigger(null);
      setSuggestIndex(0);
      resetPromptListRef.current();
    },
  });
  const syncDraft = drafts.sync;
  const setInput: Dispatch<SetStateAction<string>> = useCallback(
    (action) => {
      const value = typeof action === "function" ? action(inputRef.current) : action;
      inputRef.current = value;
      setInputState(value);
      if (composerRef.current) {
        syncDraft();
      } else {
        syncDraft({ text: stripImageTokens(value), images: pendingImagesRef.current });
      }
    },
    [composerRef, syncDraft],
  );

  const scrollRef = useRef<HTMLDivElement>(null);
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

  const convKey = activeConv?.key ?? null;
  /**
   * convKey -> the last model-switch request issued. The thinking slider emits
   * one pick per level crossed, so switches overlap; only the newest request may
   * write its answer back, otherwise a slow older reply relabels the chip (and
   * appends its snapshot to the record) after a newer one already won.
   */
  const activeKeyRef = useRef<string | null>(null);
  activeKeyRef.current = convKey;

  // The composer's own auto height follows the content (CM sizes itself); a
  // font-size change re-wraps every line at a new height, and the CSS var
  // lands without an editor transaction, so the measurement is requested.
  useEffect(() => {
    composerRef.current?.view()?.requestMeasure();
  }, [agentFontScale]);

  // The composer's skill pills: user-invocable skills with their argument
  // hints (a model-only skill is not the user's to invoke).
  const skillHints = useMemo<SkillHint[]>(
    () =>
      skills
        .filter((s) => s.userInvocable)
        .map((s) => ({
          name: s.name,
          argumentHint: s.argumentHint,
          argumentNames: s.argumentNames,
        })),
    [skills],
  );

  const suggestItems = useMemo(
    () =>
      buildSuggestItems({
        trigger: suggestTrigger,
        skills,
        flatFiles,
        recentFiles,
        vaultPath,
        currentFile,
        projectFiles: mode === "code" ? (projectFiles?.files ?? []) : null,
        dirs: mode === "code" ? (projectFiles?.dirs ?? []) : folders,
      }),
    [
      suggestTrigger,
      skills,
      flatFiles,
      recentFiles,
      vaultPath,
      currentFile,
      mode,
      projectFiles,
      folders,
    ],
  );

  /**
   * The row the "edit and resend" handle sits on: the last user message of a
   * conversation that has a live session. A subagent's timeline and a session
   * that never came up have nothing to resend to.
   */
  const editTargetIndex =
    activeConv && !activeConv.agent && activeConv.sessionId
      ? lastUserEntryIndex(activeConv.entries)
      : null;
  const activeSessionId = activeConv?.sessionId ?? null;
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
  const reading = readingKey !== null && readingKey === activeConv?.key;

  // The strip's goal buttons; setting and editing the objective is `/goal`'s
  // (useSendPath). The backend owns the goal and these write its answer back.
  const goalActions = useGoal({ activeConv, updateConv, showToast });

  useTranscriptScroll({
    scrollRef,
    mounted,
    active,
    pageTurn: active ? (mainView ? "main" : "popup") : null,
    activeConv,
    followRef,
    lastFollowPosRef,
    atEndRef,
    viewMemory,
  });

  // The popup mounts after it is opened: the stream's follow path looks the
  // view's scroll refs up by conversation key.
  useEffect(() => {
    if (!mounted || !convKey) return;
    return registerScroll(convKey, { scrollRef, followRef, lastFollowPosRef, turnCapRef });
  }, [mounted, convKey, registerScroll]);

  const removeQueued = useCallback(
    (id: number) => onRemoveQueued(activeSessionId, id),
    [onRemoveQueued, activeSessionId],
  );
  const sendNowQueued = useCallback(
    (id: number) => onSendNowQueued(activeSessionId, id),
    [onSendNowQueued, activeSessionId],
  );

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
  resetPromptListRef.current = () => {
    prompt.historyIndexRef.current = -1;
    prompt.historyItemsRef.current = null;
  };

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
    queued,
    sendQueuedNow: sendNowQueued,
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
    clearDraft: drafts.clear,
    markBusy,
    markIdle,
    showToast,
    newSession,
    writeComposer: prompt.writeComposer,
    writer,
    dropStream,
  });

  const editPath = useEditPath({
    activeConv,
    editing,
    setEditing,
    composerRef,
    pendingImagesRef,
    setInput,
    setPendingImages,
    setSuggestTrigger,
    editSubmittingRef,
    showToast,
    startSession,
    setConvs,
    openForked,
    materialContent,
  });

  const { changeModel, activeSelection, contextLimit, activeUsage } = useModelSwitch({
    activeConv,
    agentConfig,
    mode: agentMode,
    activeKeyRef,
    convsRef,
    selectionByConvRef,
    modelSeqRef,
    modelChainRef,
    modelByConvRef,
    updateConv,
    writer,
    showToast,
  });

  /** The completion popup is showing: its keys are the popup's (see composerKeys). */
  const suggestOpen = Boolean(suggestTrigger && suggestItems.length > 0);

  // The `/` picker searches skill names with the English source; the moment it
  // closes (Tab pick, Esc, deleting the slash, leaving the box) the composer
  // takes its own source back. Typing "/" by hand and the ⌘/ shortcut both
  // land here, so one rule covers both entry points. A layout effect: the
  // cleanup runs in the same task as the key/click that closed the picker, so
  // the return switch is issued before the next typed character can race it.
  // Key the effect on the boolean open state: a kind change while closed (or
  // the mount from undefined to skill) must not run a cleanup that briefly
  // ends the scope and requests the writing source underneath the picker. The
  // shortcut opens the scope directly in the same task as the key; the effect
  // call is idempotent and covers typing the slash.
  const skillPickerOpen = suggestTrigger?.kind === "skill";
  useLayoutEffect(() => {
    if (!skillPickerOpen) return;
    imeBeginSkillSearch();
    return () => imeEndSkillSearch();
  }, [skillPickerOpen]);

  const { onComposerChange, onComposerKeyDownCapture, onComposerPasteCapture, onComposerBlur } =
    useComposerHandlers({
      composerRef,
      composingRef,
      input,
      setInput,
      setPendingImages,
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

  const focusInput = useCallback(() => {
    composerRef.current?.focus();
    imeOnComposerFocus(true);
  }, []);

  const stopJob = useCallback(
    (sessionId: string, jobId: string) => onStopJob(sessionId, jobId),
    [onStopJob],
  );

  return {
    conv: activeConv,
    mounted,
    visible: active,
    starting,
    reading,
    activeBusy,
    activeCompacting,
    activeSessionId,
    activeInteraction,
    editTargetIndex,
    input,
    pendingImages,
    suggestTrigger,
    suggestItems,
    suggestIndex,
    setSuggestIndex,
    editing,
    scrollRef,
    atEndRef,
    composerRef,
    composingRef,
    fileInputRef,
    skillHints,
    send: sendPath.send,
    abort: sendPath.abort,
    addImages: sendPath.addImages,
    beginEdit: editPath.beginEdit,
    cancelEdit: editPath.cancelEdit,
    forkFrom: editPath.forkFrom,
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
    markComposerReady: drafts.markReady,
    insertIntoInput: prompt.insertIntoInput,
    openSlashCommands: prompt.openSlashCommands,
    pickSuggestion: prompt.pickSuggestion,
    focusInput,
    resolveInteraction,
    hostMoves,
    showToast,
    permissionMode,
    agentConfig,
    viewMemory,
  };
}
