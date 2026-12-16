import { useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import {
  agentApi,
  homeApi,
  type MaterialInfo,
  type SavedSessionMeta,
  type StudyContent,
} from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import { ensureMaterial } from "@/study/materials";
import { codeSessionIdentity, type CodeSessionScope } from "@/code/sessionScope";
import {
  onNewSessionRequest,
  onRemoteAttachRequest,
  onSessionRestore,
  requestSessionRestore,
  takePendingCodeNewSession,
  takePendingCodeSession,
  takePendingRemoteAttach,
} from "@/code/sessionRequest";
import { scopeDocDir } from "@/invest/layoutModel";
import { nextConvKey, studyContentKey, type Conv } from "./model";

export type SessionBootstrapArgs = {
  active: boolean;
  mode: "study" | "code" | "invest";
  codeProject: { path: string; title: string } | null;
  materialContent: StudyContent | null;
  creativeMode: boolean;
  investScope: string | null;
  investTitle: string;
  restartNonce: number;
  activateConv: (key: string) => void;
  attachRemoteSession: (transcriptId: string, token: number) => Promise<boolean>;
  restoreFamily: (
    anchorId: string,
    sessions: SavedSessionMeta[],
    activate: "root" | "anchor",
  ) => Promise<void>;
  refreshSessions: () => Promise<SavedSessionMeta[]>;
  startSession: (convKey: string, content: StudyContent | null) => Promise<void>;
  keepRunning: (convs: Conv[]) => Conv[];
  setRestartNonce: Dispatch<SetStateAction<number>>;
  setSavedSessions: Dispatch<SetStateAction<SavedSessionMeta[]>>;
  setScopeLabel: Dispatch<SetStateAction<{ title: string; detail: string } | null>>;
  setConvs: Dispatch<SetStateAction<Conv[]>>;
  setActiveKey: Dispatch<SetStateAction<string | null>>;
  setPlanActive: Dispatch<SetStateAction<boolean>>;
  showToast: (msg: string) => void;
  // Refs the effects read through (stable, but typed here for the flow).
  convsRef: RefObject<Conv[]>;
  savedSessionsRef: RefObject<SavedSessionMeta[]>;
  codeScopeRef: RefObject<CodeSessionScope | null>;
  materialRef: RefObject<{ identity: string; info: MaterialInfo | null } | null>;
  startedKeyRef: RefObject<string | null>;
  restartKeyRef: RefObject<number | null>;
  startTokenRef: RefObject<number>;
  restoreTokenRef: RefObject<number>;
  lastAgentSwitchSignal: RefObject<number>;
  wasActiveRef: RefObject<boolean>;
  agentSwitchSignal: number;
  /** The auxiliary conversation shown in the floating popup (null = closed). */
  popupKeyRef: RefObject<string | null>;
  closePopup: () => void;
};

/**
 * The scope's session bootstrap: the sidebar's one-shot channels, the
 * restore of the newest session when the scope (material / project / invest
 * instrument) changes, the forced-new restart and the ⌘⇧Y session switch.
 */
export function useSessionBootstrap(args: SessionBootstrapArgs) {
  const {
    active,
    mode,
    codeProject,
    materialContent,
    creativeMode,
    investScope,
    investTitle,
    restartNonce,
    activateConv,
    attachRemoteSession,
    restoreFamily,
    refreshSessions,
    startSession,
    keepRunning,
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
  } = args;

  /** The sidebar's click on a remote row while the project is already open. */
  useEffect(() => {
    if (!active || mode !== "code") return;
    return onRemoteAttachRequest((id) => {
      // Any in-memory conv for this record is already a view over the same
      // conversation (the phone may have taken over a session this panel
      // opened): activating it is the attach, a second conv would duplicate
      // the rows and the writer.
      const existing = convsRef.current.find((c) => c.sessionFileId === id);
      if (existing) {
        activateConv(existing.key);
        return;
      }
      void attachRemoteSession(id, restoreTokenRef.current).then((ok) => {
        if (!ok) requestSessionRestore(id);
      });
    });
  }, [active, mode, activateConv, attachRemoteSession, convsRef, restoreTokenRef]);

  useEffect(() => {
    if (!active || mode !== "code") return;
    return onSessionRestore((id) => {
      const existing = convsRef.current.find((c) => c.sessionFileId === id);
      if (existing) {
        activateConv(existing.key);
        return;
      }
      const restore = (sessions: SavedSessionMeta[]) => {
        if (sessions.some((s) => s.id === id)) void restoreFamily(id, sessions, "anchor");
      };
      if (savedSessionsRef.current.some((s) => s.id === id)) {
        restore(savedSessionsRef.current);
        return;
      }
      // The sidebar's list can be newer than this panel's snapshot (a session
      // created elsewhere, or the archived one that just left): re-read the
      // records before deciding the pick does not exist.
      void refreshSessions().then(restore);
    });
  }, [active, mode, activateConv, refreshSessions, restoreFamily, convsRef, savedSessionsRef]);

  /**
   * The sidebar's "new session": the same restart the history drawer's
   * "＋ 新会话" performs (the nonce forces a fresh conversation instead of
   * restoring the newest one). Separate channel because that action lives
   * inside the panel and the sidebar is a sibling column.
   */
  useEffect(() => {
    if (!active || mode !== "code") return;
    return onNewSessionRequest(() => setRestartNonce((n) => n + 1));
  }, [active, mode, setRestartNonce]);

  /**
   * A kept-alive code panel becoming visible again: the sidebar may have been
   * clicked for a session of this project while another project was open, and
   * the first-mount bootstrap does not run for a panel that already exists.
   * Consume the pending pick here (a session already in memory is simply
   * activated; one of another family is rebuilt from disk).
   */
  useEffect(() => {
    const becameActive = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!becameActive || mode !== "code") return;
    const path = codeProject?.path;
    if (!path) return;
    const startFresh = takePendingCodeNewSession(path);
    const remote = startFresh ? null : takePendingRemoteAttach(path);
    const picked = startFresh || remote ? null : takePendingCodeSession(path);
    if (!startFresh && !remote && !picked) return;
    void (async () => {
      if (startFresh) {
        setRestartNonce((n) => n + 1);
        return;
      }
      if (remote) {
        const existing = convsRef.current.find((c) => c.sessionFileId === remote);
        if (existing) {
          activateConv(existing.key);
          return;
        }
        if (await attachRemoteSession(remote, restoreTokenRef.current)) return;
        const sessions = await refreshSessions();
        if (sessions.some((s) => s.id === remote)) {
          await restoreFamily(remote, sessions, "anchor");
        }
        return;
      }
      if (!picked) return;
      const existing = convsRef.current.find((c) => c.sessionFileId === picked);
      if (existing) {
        activateConv(existing.key);
        return;
      }
      let sessions = savedSessionsRef.current;
      if (!sessions.some((s) => s.id === picked)) sessions = await refreshSessions();
      if (sessions.some((s) => s.id === picked)) {
        await restoreFamily(picked, sessions, "anchor");
      }
    })();
  }, [
    active,
    mode,
    codeProject?.path,
    attachRemoteSession,
    refreshSessions,
    restoreFamily,
    activateConv,
    codeProject,
    convsRef,
    savedSessionsRef,
    restoreTokenRef,
    setRestartNonce,
    wasActiveRef,
  ]);

  // - Switching the scope (material / code project): restore the most recent session of that scope (only when there is none a new one is opened);
  // - Clicking ⟳ / ＋ new session: force a new session (the old one stays in the history, the config is the current one from the settings);
  // - Saving the settings: nothing happens — the sessions that are already open keep using their own model config snapshot.
  // - Leaving and re-entering study / code mode: the panel is mounted again and restores per scope.
  useEffect(() => {
    // An invest session is bound to its scope (read_skill reads exactly that
    // bundle): with no scope selected yet there is nothing to bind, so wait —
    // the identity below changes to a real scope as soon as the layout's
    // initialize lands, and the session starts then. Starting one with
    // `invest_scope: null` froze the tool's scope at None forever (blind
    // test: every read_skill call failed until the user re-entered the mode).
    if (mode === "invest" && !investScope) return;
    const identity =
      mode === "code"
        ? codeSessionIdentity(codeProject?.path ?? null)
        : mode === "invest"
          ? `invest|${investScope ?? "none"}`
          : creativeMode
            ? `creative|${restartNonce}`
            : studyContentKey(materialContent);
    const key = `${mode === "code" ? "d" : mode === "invest" ? "n" : creativeMode ? "c" : "s"}|${identity}|${restartNonce}`;
    if (startedKeyRef.current === key) return;
    startedKeyRef.current = key;
    // A new scope starts outside plan mode (the plan belonged to the previous
    // conversation's session).
    setPlanActive(false);

    const forcedNew = restartKeyRef.current !== null && restartKeyRef.current !== restartNonce;
    restartKeyRef.current = restartNonce;

    const token = ++startTokenRef.current;
    void (async () => {
      const vault = useAppStore.getState().vaultPath;
      let info: MaterialInfo | null = null;
      if (mode === "code") {
        // A coding session belongs to the repository: its records live in the
        // agent home (`~/.bnote/projects/<project>/`), never in the vault.
        materialRef.current = null;
        codeScopeRef.current = null;
        setSavedSessions([]);
        if (!codeProject) {
          setScopeLabel(null);
          setConvs([]);
          setActiveKey(null);
          return;
        }
        const workspace = await homeApi.workspace(codeProject.path).catch(() => null);
        if (startTokenRef.current !== token) return;
        codeScopeRef.current = workspace
          ? { identity, workdir: codeProject.path, homeDir: workspace.dir }
          : null;
        setScopeLabel({ title: codeProject.title, detail: codeProject.path });
        const sessions = workspace
          ? await homeApi.sessionsList(codeProject.path).catch(() => [])
          : [];
        if (startTokenRef.current !== token) return;
        setSavedSessions(sessions);
        // A pending pick from the project sidebar wins over the default
        // "restore the newest one": the click named the landing spot. "New
        // session in that project" is the same channel and outranks a restore.
        const startFresh = takePendingCodeNewSession(codeProject.path);
        const remotePick = startFresh ? null : takePendingRemoteAttach(codeProject.path);
        if (remotePick) {
          if (await attachRemoteSession(remotePick, token)) return;
          // The phone session ended between the click and the attach (or the
          // app restarted): fall back to restoring the record, the same
          // fallback the same-project click path performs.
          if (sessions.some((s) => s.id === remotePick)) {
            await restoreFamily(remotePick, sessions, "anchor");
            return;
          }
        }
        const picked = startFresh ? null : takePendingCodeSession(codeProject.path);
        if (picked && sessions.some((s) => s.id === picked)) {
          await restoreFamily(picked, sessions, "anchor");
          return;
        }
        if (!forcedNew && sessions.length > 0) {
          await restoreFamily(sessions[0].id, sessions, "root");
          return;
        }
        const conv: Conv = {
          key: nextConvKey(),
          sessionId: null,
          entries: [],
          label: "主会话",
          parent: null,
          basedOn: "",
          forkAt: 0,
          titleSource: "first-message",
          fresh: true,
          mcpErrors: [],
          transcriptPath: null,
          sessionFileId: null,
          model: null,
          usage: null,
          compacting: null,
          todos: [],
          goal: null,
        };
        setConvs((prev) => [...keepRunning(prev), conv]);
        setActiveKey(conv.key);
        void startSession(conv.key, null);
        return;
      }
      codeScopeRef.current = null;
      if (mode === "invest") {
        // An invest session belongs to the scope (stock:<code> /
        // sector:<code>): its transcripts live under the scope's document
        // directory, next to the analysis notes (the same layout the study
        // material directories follow). The backend's sessions-list
        // whitelist accepts `invest/…` (see commands/materials.rs).
        if (!investScope) {
          info = null;
        } else {
          const dir = scopeDocDir(investScope);
          info = dir
            ? {
                kind: "pdfs",
                dir: "invest",
                relDir: `invest/${dir}`,
                title: investTitle || investScope,
              }
            : null;
        }
      } else if (creativeMode) {
        // Creative mode has no material directory: its sessions all land in .bnote/creative/sessions/.
        info = { kind: "pdfs", dir: "creative", relDir: "creative", title: "创作模式" };
      } else {
        info = vault && materialContent ? await ensureMaterial(vault, materialContent) : null;
      }
      if (startTokenRef.current !== token) return;
      materialRef.current = { identity, info };
      setScopeLabel(info ? { title: info.title, detail: info.relDir } : null);
      const sessions = info ? await agentApi.sessionsList(info.relDir).catch(() => []) : [];
      if (startTokenRef.current !== token) return;
      setSavedSessions(sessions);

      if (!forcedNew && sessions.length > 0) {
        // The family of the most recent one: the root (the main session) is the landing spot, the auxiliary sessions hang off the session switcher.
        await restoreFamily(sessions[0].id, sessions, "root");
        return;
      }
      const conv: Conv = {
        key: nextConvKey(),
        sessionId: null,
        entries: [],
        label: "主会话",
        parent: null,
        basedOn: "",
        forkAt: 0,
        titleSource: "first-message",
        fresh: true,
        mcpErrors: [],
        transcriptPath: null,
        sessionFileId: null,
        model: null,
        usage: null,
        compacting: null,
        todos: [],
        goal: null,
      };
      setConvs((prev) => [...keepRunning(prev), conv]);
      setActiveKey(conv.key);
      void startSession(conv.key, materialContent);
    })();
  }, [
    materialContent,
    creativeMode,
    mode,
    codeProject,
    restartNonce,
    startSession,
    restoreFamily,
    attachRemoteSession,
    investScope,
    investTitle,
    keepRunning,
    setPlanActive,
    setSavedSessions,
    setScopeLabel,
    setConvs,
    setActiveKey,
    codeScopeRef,
    materialRef,
    startedKeyRef,
    restartKeyRef,
    startTokenRef,
  ]);

  // ⌘⇧Y / the command: switch between the main session and the floating
  // auxiliary-session popup (open the most recent auxiliary session, or close
  // the popup when it is already showing).
  useEffect(() => {
    if (!active || agentSwitchSignal === 0) {
      lastAgentSwitchSignal.current = agentSwitchSignal;
      return;
    }
    if (agentSwitchSignal === lastAgentSwitchSignal.current) return;
    lastAgentSwitchSignal.current = agentSwitchSignal;
    if (popupKeyRef.current) {
      closePopup();
      return;
    }
    const aux = convsRef.current.filter((c) => c.parent && !c.agent);
    if (aux.length === 0) {
      showToast("还没有辅助会话:悬停消息点「⤷」创建");
      return;
    }
    const next = aux[aux.length - 1].key;
    activateConv(next);
  }, [
    active,
    agentSwitchSignal,
    showToast,
    activateConv,
    lastAgentSwitchSignal,
    convsRef,
    popupKeyRef,
    closePopup,
  ]);
}
