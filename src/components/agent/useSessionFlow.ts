import { useCallback, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import {
  agentApi,
  homeApi,
  remoteApi,
  type AgentChatItem,
  type MaterialInfo,
  type ModelSelection,
  type SavedSessionMeta,
  type SessionModelConfig,
  type StudyContent,
} from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import { sessionFilePath, sessionRecordRoot, sessionRecordsInHome } from "@/study/materials";
import { transcriptIO } from "@/study/transcriptIO";
import { codeSessionPath, type CodeSessionScope } from "@/code/sessionScope";
import { notifySessionsChanged } from "@/code/sessionRequest";
import { cleanGeneratedTitle, displayTitle } from "@/study/sessionTitle";
import { resolveFamily } from "@/study/sessionTree";
import {
  buildSessionMeta,
  historyFromTranscript,
  serializeTranscript,
  sessionTitleFromLines,
  type TranscriptLine,
} from "@/study/transcript";
import { entriesFromLines, nextConvKey, toSessionNode, type Conv } from "./model";
import { createTranscriptWriter } from "./transcriptWriter";
import { createTranscriptCache, type ParsedTranscript } from "./transcriptCache";
import { createRecordPrefetch, type RecordPrefetch } from "./recordPrefetch";

/**
 * Warm parses of the recently opened session records. Switching between
 * sessions re-reads the same files, and parsing a long record is two full
 * passes over its lines; the cache is the module's one owner (bounded LRU,
 * shape-checked per hit, see `transcriptCache`).
 */
const transcriptCache = createTranscriptCache();

export type AgentModeName = "study" | "creative" | "coding" | "invest";
export type SessionFlow = ReturnType<typeof useSessionFlow>;

/**
 * Absolute path of one session record, resolved from the session kind: a
 * coding session lives in its project's agent-home directory, every other
 * mode (a material, creative, invest) under the material's record root.
 * Starting and restoring both call this. Deriving the path only in the start
 * path once wrote creative/invest records to a null path (the home branch
 * required a code home directory), so those sessions were never saved while
 * the history list read a root that was never written.
 */
export function sessionRecordPath(
  mode: AgentModeName,
  code: CodeSessionScope | null,
  relDir: string | null,
  vaultStatePath: string | null,
  homePath: string | null,
  id: string,
): string | null {
  if (mode === "coding") return codeSessionPath(code?.homeDir ?? null, id);
  if (!relDir) return null;
  const root = sessionRecordRoot(relDir, vaultStatePath, homePath);
  return root ? sessionFilePath(root, relDir, id) : null;
}

/** The refs and setters the session flow reads (the panel owns them). */
export type SessionFlowArgs = {
  codeScopeRef: RefObject<CodeSessionScope | null>;
  materialRef: RefObject<{ identity: string; info: MaterialInfo | null } | null>;
  agentModeRef: RefObject<AgentModeName>;
  creativeModeRef: RefObject<boolean>;
  investScope: string | null;
  convsRef: RefObject<Conv[]>;
  busyRef: RefObject<Set<string>>;
  restoreTokenRef: RefObject<number>;
  startTokenRef: RefObject<number>;
  lazyStartingRef: RefObject<Set<string>>;
  transcriptRef: RefObject<Map<string, string>>;
  transcriptHomeRef: RefObject<Map<string, boolean>>;
  sessionIndexRef: RefObject<Map<string, { convKey: string; path: string | null; home: boolean }>>;
  modelByConvRef: RefObject<Map<string, SessionModelConfig | null>>;
  selectionByConvRef: RefObject<Map<string, ModelSelection>>;
  titleAskedRef: RefObject<Set<string>>;
  materialContent: StudyContent | null;
  setConvs: Dispatch<SetStateAction<Conv[]>>;
  setActiveKey: Dispatch<SetStateAction<string | null>>;
  /** The auxiliary conversation shown in the floating side-question popup. */
  setPopupKey: Dispatch<SetStateAction<string | null>>;
  setSavedSessions: Dispatch<SetStateAction<SavedSessionMeta[]>>;
  setReadingKey: Dispatch<SetStateAction<string | null>>;
  /** The conversation currently starting (shown as connecting in its own view only). */
  setStarting: Dispatch<SetStateAction<string | null>>;
  updateConv: (key: string, patch: (c: Conv) => Conv) => void;
  showToast: (msg: string) => void;
};

/**
 * Opening, restoring and titling sessions: the record writer, `startSession`,
 * the family restore, the remote attach and the lazy activation of a
 * switched-to conversation.
 */
export function useSessionFlow(args: SessionFlowArgs) {
  const {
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
    setStarting,
    updateConv,
    showToast,
  } = args;

  /** Fetch the session list of this material again (the history drawer + the restore of the most recent one). */
  const refreshSessions = useCallback(async (): Promise<SavedSessionMeta[]> => {
    const code = codeScopeRef.current;
    if (code) {
      const list = await homeApi.sessionsList(code.workdir).catch(() => []);
      if (codeScopeRef.current !== code) return list;
      setSavedSessions(list);
      // The sidebar owns its own disk snapshot and is not a subscriber of
      // this list: announce the write, or a session created by the first
      // message stays invisible there until a project switch or a manual
      // refresh (ZCode's task_created refresh, same contract).
      notifySessionsChanged(code.workdir);
      return list;
    }
    const material = materialRef.current;
    if (!material?.info) {
      setSavedSessions([]);
      return [];
    }
    const list = await agentApi.sessionsList(material.info.relDir).catch(() => []);
    // The material changed while the disk was read: the result belongs to the previous material and must not be written into the current list.
    if (materialRef.current !== material) return list;
    setSavedSessions(list);
    return list;
  }, [codeScopeRef, materialRef, setSavedSessions]);

  // The family's not-yet-started records, read off the switch path (see
  // recordPrefetch): the activation takes their parse from here.
  const prefetchRef = useRef<RecordPrefetch | null>(null);
  if (!prefetchRef.current) prefetchRef.current = createRecordPrefetch(transcriptCache);
  const prefetch = prefetchRef.current;

  // The record writer: its queue and metadata bookkeeping are private to it
  // (see transcriptWriter), the panel only says where a conv's record is.
  const writerRef = useRef<ReturnType<typeof createTranscriptWriter> | null>(null);
  if (!writerRef.current) {
    writerRef.current = createTranscriptWriter({
      pathOf: (key) => transcriptRef.current.get(key),
      homeOf: (key) => transcriptHomeRef.current.get(key) === true,
      modelOf: (key) => modelByConvRef.current.get(key) ?? null,
      originOf: (key) => convsRef.current.find((c) => c.key === key)?.origin,
      refreshSessions: () => void refreshSessions(),
    });
  }
  const writer = writerRef.current;

  /**
   * The conversations a new/restored session must not evict: every one whose
   * backend turn is still streaming. An idle conversation is replaced (its
   * record is on disk); a running one keeps its rows, writer and events.
   */
  const keepRunning = useCallback(
    (convs: Conv[]): Conv[] =>
      convs.some((c) => c.sessionId != null && busyRef.current.has(c.sessionId)) ? convs : [],
    [busyRef],
  );

  const startSession = useCallback(
    async (
      convKey: string,
      content: StudyContent | null,
      opts?: {
        /** Restore: the model side history that was restored. */
        history?: AgentChatItem[];
        /** Restore: keep writing to this file; without it a new file is created for a new session. */
        transcriptPath?: string | null;
        /** The record lives in the agent home (`~/.bnote`) instead of the vault. */
        transcriptHome?: boolean;
        /** Fork: the prefix of the parent session is written into the new file first. */
        seedLines?: TranscriptLine[];
        /** Fork: the parent relation written into the metadata line (the restore after a restart rebuilds the session family from it). */
        forkMeta?: {
          parent: string | null;
          basedOn: string;
          forkAt: number;
          /** The fork title, the same as the in-memory label (only when it is missing does it fall back to the first line of the prefix). */
          title?: string;
        };
        /** Restore/fork: reuse the model config of the source session; without it the current config of the settings is used. */
        model?: SessionModelConfig;
        /** Restore/fork: the catalog selection of the source session (a current record carries it). */
        selection?: ModelSelection | null;
        /** Restore: the session record id, so the persisted task list continues. */
        taskListId?: string;
      },
    ) => {
      const token = ++startTokenRef.current;
      setStarting(convKey);
      updateConv(convKey, (c) => ({ ...c, error: undefined, errorKind: undefined }));
      try {
        const mode = agentModeRef.current;
        // The model the session starts on: the restored/forked one when given,
        // else the choice the picker made for this conv (null = the default of
        // the settings, resolved by the backend).
        const selection = opts?.selection ?? selectionByConvRef.current.get(convKey) ?? null;
        const info = await agentApi.startSession(
          content,
          undefined,
          opts?.history,
          opts?.model,
          selection,
          mode === "study" ? undefined : mode,
          // A coding session anchors relative paths and bash in the repository.
          mode === "coding" ? codeScopeRef.current?.workdir : undefined,
          opts?.taskListId,
          // An invest session binds to one scope: the read_skill tool reads
          // exactly that instrument's bundle, nothing else.
          mode === "invest" ? (investScope ?? undefined) : undefined,
        );
        // Dropped when it expired: the content changed in the meantime (a new material / a new session), a new start has taken over.
        if (startTokenRef.current !== token) return;
        // The path of the session record: a restore keeps the old file, a new session uses "the scope directory + the session id of the backend". Creative mode is fixed at ~/.bnote/creative/sessions/, so it never mixes with the sessions of a material. A coding session writes into the agent home instead (the repository is not the notebook). The store follows the session kind — coding, creative and invest records live in `~/.bnote` and must read and write through the home commands, so `home` is derived from the mode and the material namespace here (no caller passes the flag; deriving it made a transcript silently land on a null path).
        const { vaultStatePath, homePath } = useAppStore.getState();
        const relDir = creativeModeRef.current
          ? "creative"
          : (materialRef.current?.info?.relDir ?? null);
        const home =
          opts?.transcriptHome ??
          (agentModeRef.current === "coding" || (relDir !== null && sessionRecordsInHome(relDir)));
        // Materials are this vault's content state; creative and invest
        // sessions live in the agent home (see the Rust sessions commands).
        const transcriptPath =
          opts?.transcriptPath ??
          sessionRecordPath(
            agentModeRef.current,
            codeScopeRef.current,
            relDir,
            vaultStatePath,
            homePath,
            info.sessionId,
          );
        const fileName = transcriptPath?.split("/").pop() ?? null;
        const sessionFileId = fileName ? fileName.replace(/\.jsonl$/, "") : null;
        if (transcriptPath) transcriptRef.current.set(convKey, transcriptPath);
        transcriptHomeRef.current.set(convKey, home);
        sessionIndexRef.current.set(info.sessionId, { convKey, path: transcriptPath, home });
        const model = info.model ?? opts?.model ?? null;
        modelByConvRef.current.set(convKey, model);
        // The backend resolved the model; its selection is what the picker
        // shows and what a restore resolves again.
        const resolvedSelection = info.selection ?? selection;
        if (resolvedSelection) selectionByConvRef.current.set(convKey, resolvedSelection);
        if (transcriptPath && opts?.seedLines && opts.seedLines.length > 0) {
          // Fork: the new file (the new session id) holds no old content, the metadata line and the prefix are written in one go. The metadata has to be the first line — the list side only reads the head of the file to get the title and the model snapshot.
          const meta = buildSessionMeta({
            at: Date.now(),
            // The same as the in-memory label (the summary of the fork point): after a restart the list and the header show the same title.
            title: opts.forkMeta?.title ?? sessionTitleFromLines(opts.seedLines),
            model,
            parent: opts.forkMeta?.parent ?? null,
            basedOn: opts.forkMeta?.basedOn,
            forkAt: opts.forkMeta?.forkAt,
          });
          await transcriptIO(home)
            .write(transcriptPath, serializeTranscript([meta, ...opts.seedLines]))
            .catch((e) => console.warn("[agent] failed to write the fork prefix", e));
          writer.markMetaWritten(convKey, true);
        } else {
          // Restore: the file already has the metadata (old records have none, the title falls back to the parsing on the list side); a new session: the metadata line is written together with the first message when it reaches the disk, so that an empty session never enters the list.
          writer.markMetaWritten(convKey, Boolean(opts?.transcriptPath));
        }
        if (startTokenRef.current !== token) return;
        setConvs((prev) =>
          prev.map((c) =>
            c.key === convKey
              ? {
                  ...c,
                  sessionId: info.sessionId,
                  mcpErrors: info.mcpErrors,
                  transcriptPath,
                  sessionFileId,
                  transcriptHome: home,
                  model,
                  selection: resolvedSelection,
                  // The list the backend loaded for this session record (a
                  // restored session shows the plan it was working through).
                  todos: info.todos ?? c.todos,
                  // The goal the backend resumed or the fork copied (paused by
                  // the loader when it was active).
                  goal: info.goal ?? null,
                }
              : c,
          ),
        );
        if (opts?.seedLines && opts.seedLines.length > 0) void refreshSessions();
      } catch (e) {
        if (startTokenRef.current !== token) return;
        const msg = String(e).replace(/^[A-Z_]+:\s*/, "");
        updateConv(convKey, (c) => ({ ...c, error: msg, errorKind: "start" }));
        showToast(msg);
      } finally {
        if (startTokenRef.current === token) {
          setStarting((key) => (key === convKey ? null : key));
        }
      }
    },
    [
      showToast,
      updateConv,
      refreshSessions,
      investScope,
      writer,
      agentModeRef,
      creativeModeRef,
      materialRef,
      codeScopeRef,
      startTokenRef,
      selectionByConvRef,
      transcriptRef,
      transcriptHomeRef,
      sessionIndexRef,
      modelByConvRef,
      setConvs,
      setStarting,
    ],
  );

  /**
   * Restore a saved session: read the record back → rebuild the messages of
   * the UI and the model history → continue the conversation.
   * The session record is the only source, the backend only opens a new live
   * session with that history.
   *
   * The token is the restore generation: if the material / a new session
   * changed while the disk was read, the result is void and nothing is
   * written to a conv that is no longer in the list.
   */
  const launchRestored = useCallback(
    async (conv: Conv, token: number) => {
      const path = conv.transcriptPath;
      if (!path) return;
      const applyRecord = (parsed: ParsedTranscript | null) => {
        const lines = parsed?.lines ?? [];
        if (lines.length === 0) {
          showToast("这条会话记录是空的");
          return;
        }
        // The model config snapshot of the session itself: later setting changes do not affect this session, and a restore continues with it.
        const sessionMeta = parsed?.meta ?? null;
        updateConv(conv.key, (c) => ({
          ...c,
          entries: entriesFromLines(lines),
          label: sessionMeta?.title?.trim() ? sessionMeta.title : c.label,
          basedOn: sessionMeta?.basedOn ?? c.basedOn,
          forkAt: sessionMeta?.forkAt ?? c.forkAt,
          titleSource: sessionMeta?.titleSource === "llm" ? "llm" : "first-message",
          model: sessionMeta?.model ?? c.model,
          // The session's own last-request occupancy, so switching to it shows
          // its context ring right away instead of "本轮回复后显示".
          usage: parsed?.usage ?? null,
          usageRequests: parsed?.usageRequests ?? [],
        }));
        transcriptRef.current.set(conv.key, path);
        // The record file already has the metadata (old records have none, the title falls back to the list side); it is not written twice, and the bookkeeping of the other sessions is not cleared either — the round that is still streaming needs it when it closes.
        writer.markMetaWritten(conv.key, true);
        void startSession(conv.key, materialContent, {
          history: historyFromTranscript(lines),
          transcriptPath: path,
          transcriptHome: conv.transcriptHome === true,
          model: sessionMeta?.model,
          taskListId: conv.sessionFileId ?? undefined,
        });
      };
      const readRecord = () => transcriptIO(conv.transcriptHome === true).read(path);
      // The record was prefetched when the family was restored: the entries
      // land synchronously, in the same task as the click, so the popup's
      // first commit is the populated transcript (no placeholder frame, no
      // disk read on the switch path).
      const settled = prefetch.peek(path);
      if (settled !== undefined) {
        if (restoreTokenRef.current !== token) return;
        applyRecord(settled);
        return;
      }
      // The placeholder holds until the entries land: the welcome state must
      // not flash for the turn it takes to read the record. Every exit clears
      // it for this conv only (a newer restore may own the slot).
      setReadingKey(conv.key);
      try {
        const parsed = await prefetch.wait(path, readRecord);
        if (restoreTokenRef.current !== token) return;
        applyRecord(parsed);
      } finally {
        setReadingKey((key) => (key === conv.key ? null : key));
      }
    },
    [
      materialContent,
      showToast,
      startSession,
      updateConv,
      writer,
      prefetch,
      setReadingKey,
      restoreTokenRef,
      transcriptRef,
    ],
  );

  /**
   * Restore a session family: along the parent chain the main session and
   * the auxiliary sessions forked from it are restored together.
   *
   * Earlier only the "most recently updated one" was hung up, and that is
   * often exactly the auxiliary session that was just forked, so after a
   * restart the panel stayed on the child session and the main session had
   * no entry at all. Now the root (the main session) is the default landing
   * spot, the auxiliary sessions first stand in the list and only read the
   * disk + start the backend session when they are switched to.
   */
  const restoreFamily = useCallback(
    async (anchorId: string, sessions: SavedSessionMeta[], activate: "root" | "anchor") => {
      const info = materialRef.current?.info;
      const code = codeScopeRef.current;
      const { vaultStatePath, homePath } = useAppStore.getState();
      const relDir = creativeModeRef.current ? "creative" : (info?.relDir ?? null);
      const recordPath = (id: string): string | null =>
        sessionRecordPath(agentModeRef.current, code, relDir, vaultStatePath, homePath, id);
      if (!code && (!info || !vaultStatePath)) return;
      const family = resolveFamily(anchorId, sessions.map(toSessionNode));
      if (!family) return;
      const token = ++restoreTokenRef.current;

      // A running session of this project stays loaded: opening another
      // session switches what the reader sees, it does not stop the reply
      // (ZCode keeps every task running the same way). Idle conversations are
      // still dropped — their record on disk is the restore source, and
      // keeping every visited family alive would grow without bound.
      const now = convsRef.current;
      const retainBackground = now.some(
        (c) => c.sessionId != null && busyRef.current.has(c.sessionId),
      );
      const kept = retainBackground ? now : [];
      const keptByFile = new Map(
        kept
          .filter((c) => c.sessionFileId !== null)
          .map((c) => [c.sessionFileId as string, c] as const),
      );

      const keyByFile = new Map<string, string>();
      for (const member of family.members) {
        keyByFile.set(member.id, keptByFile.get(member.id)?.key ?? nextConvKey());
      }
      const keyFor = (id: string): string | null =>
        keptByFile.get(id)?.key ?? keyByFile.get(id) ?? null;
      const additions: Conv[] = family.members
        .filter((member) => !keptByFile.has(member.id))
        .map((member) => ({
          key: keyByFile.get(member.id)!,
          sessionId: null,
          entries: [],
          label: member.title,
          parent: member.parent ? keyFor(member.parent) : null,
          basedOn: member.basedOn,
          forkAt: member.forkAt,
          titleSource: "first-message",
          mcpErrors: [],
          transcriptPath: recordPath(member.id),
          // The record store follows the session kind (the same rule as
          // startSession): coding, creative and invest records live in the
          // agent home and must read and write through the home IPC, not the
          // vault commands.
          transcriptHome: code !== null || sessionRecordsInHome(info?.relDir ?? ""),
          sessionFileId: member.id,
          model: null,
          usage: null,
          compacting: null,
          todos: [],
          goal: null,
        }));
      setConvs([...kept, ...additions]);
      // Every member's record is read in the background now, so switching to
      // a not-yet-started session later takes its entries from memory instead
      // of waiting on the disk inside the click.
      prefetch.reset();
      for (const member of additions) {
        const path = member.transcriptPath;
        if (!path) continue;
        const home = member.transcriptHome === true;
        prefetch.request(path, () => transcriptIO(home).read(path));
      }

      const focusId = activate === "anchor" && keyByFile.has(anchorId) ? anchorId : family.rootId;
      const focusKey = keyFor(focusId);
      if (!focusKey) return;
      // The main panel always shows the family root; an auxiliary session
      // picked from the history opens in the floating popup instead of
      // replacing the main conversation.
      const focusIsAux = Boolean(
        family.members.find((member) => member.id === focusId)?.parent &&
        focusKey !== keyFor(family.rootId),
      );
      if (focusIsAux) {
        setActiveKey(keyFor(family.rootId) ?? focusKey);
        setPopupKey(focusKey);
      } else {
        setActiveKey(focusKey);
        setPopupKey(null);
      }
      // Only the landing one is started: a backend session is globally single
      // flight (the token of startSession), starting two at once voids the one
      // that arrives first. The others start lazily when they are switched to.
      const keptFocus = keptByFile.get(focusId);
      if (keptFocus?.sessionId) {
        // Already live in this panel (the background session the user came
        // back to): activating is enough, a second start would fork the
        // backend state.
        return;
      }
      const focus = keptFocus ?? additions.find((c) => c.sessionFileId === focusId);
      if (!focus) return;
      if (lazyStartingRef.current.has(focus.key)) return;
      lazyStartingRef.current.add(focus.key);
      void launchRestored(focus, token).finally(() => lazyStartingRef.current.delete(focus.key));
    },
    [
      launchRestored,
      prefetch,
      materialRef,
      codeScopeRef,
      agentModeRef,
      creativeModeRef,
      convsRef,
      busyRef,
      restoreTokenRef,
      lazyStartingRef,
      setConvs,
      setActiveKey,
      setPopupKey,
    ],
  );

  /**
   * Attach to a session that is already live on the Mac (normally one a phone
   * is driving). This deliberately does not call `agent_start_session`: the
   * backend session exists and is the only executor, so the panel becomes a
   * second view over it. The record's lines rebuild the UI; the backend keeps
   * writing the transcript (`origin: "remote"` turns the local writer off).
   */
  const attachRemoteSession = useCallback(
    async (transcriptId: string, token: number): Promise<boolean> => {
      const code = codeScopeRef.current;
      const homeDir = code?.homeDir;
      if (!homeDir) return false;
      try {
        const result = await remoteApi.attachSession(transcriptId);
        if (!result.live || !result.liveId) return false;
        const liveId = result.liveId;
        if (restoreTokenRef.current !== token) return true;
        const path = codeSessionPath(homeDir, transcriptId);
        if (!path) return false;
        const raw = await transcriptIO(true)
          .read(path)
          .catch(() => null);
        if (restoreTokenRef.current !== token) return true;
        const lines = raw === null ? [] : (transcriptCache.get(path, raw)?.lines ?? []);
        const conv: Conv = {
          key: nextConvKey(),
          sessionId: liveId,
          entries: entriesFromLines(lines),
          label: result.title?.trim() || "远程会话",
          parent: null,
          basedOn: "",
          forkAt: 0,
          titleSource: "first-message",
          mcpErrors: [],
          transcriptPath: path,
          transcriptHome: true,
          sessionFileId: transcriptId,
          model: null,
          usage: null,
          compacting: null,
          todos: [],
          goal: null,
          origin: "remote",
        };
        setConvs((prev) => [...keepRunning(prev), conv]);
        setActiveKey(conv.key);
        transcriptRef.current.set(conv.key, path);
        writer.markMetaWritten(conv.key, true);
        return true;
      } catch (e) {
        showToast(String(e).replace(/^[A-Z_]+:\s*/, ""));
        return false;
      }
    },
    [
      showToast,
      writer,
      codeScopeRef,
      restoreTokenRef,
      setConvs,
      setActiveKey,
      transcriptRef,
      keepRunning,
    ],
  );

  /**
   * Switch to a session. In a family only the landing one was started during
   * the restore, the other sessions read the disk + start the backend session
   * the first time they are switched to (a session that is never switched to
   * never pays that cost).
   */
  const activateConv = useCallback(
    (key: string) => {
      const conv = convsRef.current.find((c) => c.key === key);
      // Auxiliary (forked) conversations open in the floating popup; the main
      // panel keeps its own conversation behind it. Subagent timelines remain
      // a main-panel view.
      if (conv && conv.parent && !conv.agent) setPopupKey(key);
      else setActiveKey(key);
      if (!conv || conv.sessionId || !conv.transcriptPath) return;
      if (lazyStartingRef.current.has(key)) return;
      lazyStartingRef.current.add(key);
      void launchRestored(conv, restoreTokenRef.current).finally(() =>
        lazyStartingRef.current.delete(key),
      );
    },
    [launchRestored, convsRef, setActiveKey, setPopupKey, lazyStartingRef, restoreTokenRef],
  );

  /**
   * After the first reply the model names the session (from the **own** first
   * message of that session).
   *
   * The local fallback title (the truncated first message / the ↳ fork point)
   * is already in the label, here it is only replaced by something that
   * reads more like a title; on a failure it stays as it is. The title is
   * also written back into the first line of the record file, the history
   * list and the restore after a restart both read it.
   */
  const generateTitle = useCallback(
    (convKey: string, seed: string) => {
      if (titleAskedRef.current.has(convKey)) return;
      const conv = convsRef.current.find((c) => c.key === convKey);
      if (!conv || conv.titleSource === "llm") return;
      titleAskedRef.current.add(convKey);
      const relDir = materialRef.current?.info?.relDir;
      const codeWorkdir = codeScopeRef.current?.workdir;
      void agentApi
        .generateTitle(
          seed,
          conv.model ?? undefined,
          conv.selection ?? null,
          conv.sessionId ?? null,
        )
        .then((raw) => {
          const clean = cleanGeneratedTitle(raw);
          if (!clean) return;
          const label = displayTitle(clean, conv.parent !== null);
          updateConv(convKey, (c) => ({ ...c, label, titleSource: "llm" }));
          const id = conv.sessionFileId;
          if (!id) return;
          // The title rewrite is a read-modify-write of the same record: it
          // queues on the conversation's transcript chain, or it would race a
          // concurrent append and drop the appended line.
          const write = codeWorkdir
            ? () => homeApi.setSessionTitle(codeWorkdir, id, label)
            : relDir
              ? () => agentApi.setSessionTitle(relDir, id, label)
              : null;
          if (write) writer.enqueue(convKey, write, "[agent] failed to write the title");
        })
        .catch(() => {
          // No key / network failure / the model refused: keep the local fallback title and do not bother the user.
        });
    },
    [updateConv, writer, titleAskedRef, convsRef, materialRef, codeScopeRef],
  );

  return {
    refreshSessions,
    writer,
    startSession,
    launchRestored,
    restoreFamily,
    attachRemoteSession,
    activateConv,
    generateTitle,
    keepRunning,
  };
}
