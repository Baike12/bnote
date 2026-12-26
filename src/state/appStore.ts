import { create } from "zustand";
import { type FileNode, type StudyContent, type VaultInfo } from "@/lib/tauri";
import {
  emptyStudyHistory,
  pushPdfEntry,
  pushUrlEntry,
  pushWereadBook,
  removeUrlEntry,
  renameUrlEntry,
  urlTitle,
  type StudyHistory,
  type StudyPdfEntry,
  type StudyUrlEntry,
  type WereadBookEntry,
} from "@/study/history";
import { resolveRestoredStudyContent } from "@/study/studyContent";
import {
  arrangedMode,
  mainColumnFor,
  DEFAULT_MAIN_COLUMNS,
  type MainColumn,
  type MainColumns,
} from "@/study/layoutModel";
import {
  Settings,
  DEFAULT_SETTINGS,
  ModalKind,
  DrawingSession,
  LinkAnchor,
  LinkHop,
  AppMode,
  CodeProjectRef,
  AgentPanelCommand,
  AgentPanelPayload,
  AgentPanelCommandRequest,
} from "./settings";
import { persistConfig, getConfigSnapshot } from "./persist";
export * from "./settings";
export * from "./persist";

interface AppState {
  vaultPath: string | null;
  vaultName: string;
  /**
   * The agent home root (`~/.bnote`). Known before any vault opens; absolute
   * paths under it are routed to the home file commands by `lib/tauri`.
   */
  homePath: string | null;
  /**
   * This vault's content state (`<home>/vaults/<key>`): materials, boards,
   * daily links, reading positions. Null without an open vault.
   */
  vaultStatePath: string | null;
  tree: FileNode[];
  /** Flat note paths across the vault (quick switcher / wikilinks). */
  flatFiles: string[];
  /** Flat media paths (images/PDFs), needed when the image rendering resolves by file name. */
  flatAssets: string[];
  /** Flat directory paths across the vault (folder picker suggestions). */
  folders: string[];
  /** Absolute paths of opened notes, most recent first. */
  recentFiles: string[];
  currentFile: string | null;
  dirty: boolean;
  settings: Settings;
  modal: ModalKind;
  /**
   * The settings section to show when the modal opens (a model picker's
   * 「管理模型」 jumps straight to the catalog). `null` = whatever page the
   * modal last showed. One-shot: the settings modal clears it.
   */
  settingsTab: string | null;
  sidebarOpen: boolean;
  /**
   * The pending "focus sidebar" request (null = none). The sidebar takes it
   * and the slot is cleared — it is a one-shot ticket, not a counter of "how
   * often it was pressed": a counter would be read as "a freshly arrived
   * request" by a newly mounted sidebar, so expanding the sidebar with ⌘\
   * would also steal the focus and throw away the editor the user is typing
   * in.
   */
  sidebarFocusRequest: number | null;
  /**
   * A row of the tree asks for an inline rename (rename right after creating
   * a folder). The sidebar takes it and the slot is cleared, so the request
   * is consumed only once and does not come back when the sidebar remounts.
   */
  renameRequest: string | null;
  /**
   * The anchor of the link suggest panel (the cursor's line of the link
   * insert). Also a one-shot request that is cleared when taken; the panel is
   * only mounted while it is non-empty — closing unmounts it and both the
   * query and the selection return to their initial state.
   */
  linkSuggest: LinkAnchor | null;
  /**
   * The link hop chain (each entry records one hop from → to) for "go back to
   * the file before the link jump". It is only pushed on a link jump; when a
   * file is opened in between, the back walk compares `to` with the current
   * file and knows the chain is broken (see popLinkBack).
   */
  linkBack: LinkHop[];
  /**
   * The ⌘⇧O jump-back slot: the file before the most recent "jump to today's
   * daily note". Pressing ⌘⇧O again inside the daily note consumes it and
   * jumps back; every new jump overwrites it (a single slot, the toggle
   * semantics have only one level). It is not mixed with linkBack — that
   * chain is the step-by-step back of wiki links, and the lazy invalidation
   * would give a toggle an outdated landing point.
   */
  dailyBackFrom: string | null;
  toast: string | null;
  /**
   * The shape of the main area (see `AppMode`): the note editor, the study
   * three columns, the code three columns, or the project board.
   */
  mode: AppMode;
  /** The code project that code mode shows (null = the project picker). Persisted with the config. */
  codeProject: CodeProjectRef | null;
  /**
   * Creative mode: which definition the agent panel runs (writing with tools and
   * an HTML preview) instead of plain study Q&A. Independent of `mode` — the
   * creative agent applies the next time the study layout is on screen.
   */
  creativeMode: boolean;
  /** The current content of the middle column in study mode (null = empty state, waiting for a dragged-in PDF or a URL) */
  studyContent: StudyContent | null;
  /** The most recently opened code projects (MRU, newest first). */
  recentCodeProjects: string[];
  /** The recent openings of study mode (PDF and web are separate). Restored from config.json on startup. */
  studyHistory: StudyHistory;
  /**
   * The book currently being read in WeChat Reading (pushed by the in-page
   * route event; null on the bookshelf / store pages).
   * studyContent holds only the entry URL in the middle column, and only the
   * page knows which book is being read — the study assistant's sessions and
   * annotations belong to "the book", not to the bookshelf.
   */
  studyWereadBook: { url: string; title: string } | null;
  /** The canvas session (null = not open). A full-screen overlay + the command keybindings are suspended. */
  drawingSession: DrawingSession | null;
  /**
   * The number of saves of the Agent config (model/Key/MCP). An open session
   * runs with the model config snapshot it started with; saving the config
   * **does not** rebuild the session — AgentPanel listens to this counter
   * only to re-read the "current config" (the footnote fallback and the
   * "session config ≠ current config" hint).
   */
  agentConfigVersion: number;
  /**
   * The request counter of "the study assistant switches session (main ↔
   * auxiliary)". The command/keybinding layer only writes this counter and
   * AgentPanel listens to it to perform the switch — the session list is
   * private panel state and does not enter the global store.
   */
  agentSwitchSessionSignal: number;
  /**
   * The command request of the study assistant panel (new / fork / back /
   * history / focus input). The command layer only writes this signal and
   * the panel runs it itself — the session and the input are private panel
   * state.
   */
  agentPanelCommand: AgentPanelCommandRequest | null;
  /**
   * Which column sits in the middle of each three-column layout: the content
   * column by default, the assistant or the notes column once the user works
   * in it. Every arranged mode owns its own slot — working in code mode never
   * reshapes study or invest, and switching shapes reveals the arrangement
   * that mode kept (the same per-mode ownership the column widths follow).
   * It is the only arrangement state the layouts keep — the rest (which
   * column is left, which is right) is derived from it, because the three
   * panes have exactly one legal order per middle occupant (the assistant
   * never goes right, the notes never go left; see `focusedClass`). Sticky
   * within a mode: it follows explicit actions (a click inside a column, a
   * focus region command), never "where the focus happens to be". The
   * page-turn command scrolls the column that sits in the middle.
   */
  mainColumns: MainColumns;

  setVault: (info: VaultInfo) => void;
  setHomePath: (path: string | null) => void;
  closeVault: () => void;
  setTree: (tree: FileNode[]) => void;
  setFlatFiles: (files: string[]) => void;
  setFlatAssets: (assets: string[]) => void;
  setFolders: (folders: string[]) => void;
  openFile: (path: string) => void;
  closeFile: () => void;
  markDirty: (dirty: boolean) => void;
  patchSettings: (patch: Partial<Settings>) => void;
  replaceSettings: (s: Settings) => void;
  setModal: (m: ModalKind) => void;
  /** Opens the settings modal on a specific section (see `settingsTab`). */
  openSettings: (tab: string) => void;
  setSettingsTab: (tab: string | null) => void;
  toggleSidebar: () => void;
  focusSidebar: () => void;
  clearSidebarFocus: () => void;
  requestRename: (relPath: string) => void;
  clearRenameRequest: () => void;
  openLinkSuggest: (anchor: LinkAnchor) => void;
  closeLinkSuggest: () => void;
  pushLinkBack: (from: string, to: string) => void;
  /** Go back one level: returns the path to open; returns null when the chain is broken or the current file was the start. */
  popLinkBack: () => string | null;
  /** The writer of the ⌘⇧O jump-back slot (null = cleared). */
  setDailyBackFrom: (path: string | null) => void;
  showToast: (msg: string) => void;
  clearToast: () => void;
  /** The only writer of the main-area shape; entering a full-screen shape collapses the sidebar. */
  setMode: (mode: AppMode) => void;
  /** Command surface: leaves the target shape when it is already active, enters it otherwise. */
  toggleMode: (target: Exclude<AppMode, "notes">) => void;
  setCodeProject: (project: CodeProjectRef | null) => void;
  setCreativeMode: (active: boolean) => void;
  setStudyContent: (content: StudyContent | null) => void;
  /** The most recently opened code projects (MRU, newest first). */
  setRecentCodeProjects: (recentCodeProjects: string[]) => void;
  setStudyHistory: (history: StudyHistory) => void;
  setStudyWereadBook: (book: { url: string; title: string } | null) => void;
  /** Record an opened PDF (de-duplicated, moved to the top, persisted). */
  recordStudyPdf: (entry: Omit<StudyPdfEntry, "at">) => void;
  recordStudyUrl: (entry: Omit<StudyUrlEntry, "at">) => void;
  /** Gives one opened web page a user name (empty restores the derived title); the open page's header follows. */
  renameStudyUrl: (url: string, name: string) => void;
  /**
   * Forgets one opened web page; the page itself (annotations, agent
   * sessions) was already removed by the material delete, and the middle
   * column closes when it shows that page.
   */
  deleteStudyUrl: (url: string) => void;
  recordWereadBook: (entry: Omit<WereadBookEntry, "at">) => void;
  openDrawingSession: (session: DrawingSession) => void;
  closeDrawingSession: () => void;
  /** The Agent config was saved: let study mode re-read the current config (no session rebuild, see agentConfigVersion). */
  bumpAgentConfigVersion: () => void;
  /** The request of "the study assistant switches session (main ↔ auxiliary)" (see agentSwitchSessionSignal). */
  bumpAgentSwitchSessionSignal: () => void;
  /** The study assistant panel command (see agentPanelCommand). */
  runAgentPanelCommand: (kind: AgentPanelCommand, payload?: AgentPanelPayload) => void;
  /** Put one column in the middle of the current mode's layout (see mainColumns). */
  setMainColumn: (column: MainColumn) => void;
  /**
   * Lock or unlock the notes column's right-hand position. Locking while the
   * notes hold the middle returns the arrangement to the default (content in
   * the middle), so the setting and `mainColumn` can never disagree.
   */
  setNotesPositionLocked: (locked: boolean) => void;
  toggleNotesPositionLocked: () => void;
  /**
   * Code mode's two layouts: normal and pure (two columns, agent left and
   * content right). Entering pure takes the notes out of the middle
   * (`mainColumn = "notes"`), so the setting and the arrangement cannot
   * disagree; leaving pure keeps whatever arrangement normal mode had.
   */
  setCodePureMode: (pure: boolean) => void;
  toggleCodePureMode: () => void;
}

export const useAppStore = create<AppState>((set, get) => ({
  vaultPath: null,
  vaultName: "",
  homePath: null,
  vaultStatePath: null,
  tree: [],
  flatFiles: [],
  flatAssets: [],
  folders: [],
  recentFiles: [],
  currentFile: null,
  dirty: false,
  settings: { ...DEFAULT_SETTINGS },
  modal: null,
  settingsTab: null,
  sidebarOpen: true,
  sidebarFocusRequest: null,
  renameRequest: null,
  linkSuggest: null,
  linkBack: [],
  dailyBackFrom: null,
  toast: null,
  mode: "notes",
  codeProject: null,
  creativeMode: false,
  studyContent: null,
  recentCodeProjects: [],
  studyHistory: emptyStudyHistory(),
  studyWereadBook: null,
  drawingSession: null,
  agentConfigVersion: 0,
  agentSwitchSessionSignal: 0,
  agentPanelCommand: null,
  // A copy: the constant stays the pristine default no writer can mutate.
  mainColumns: { ...DEFAULT_MAIN_COLUMNS },

  setVault: (info) =>
    set({
      vaultPath: info.path,
      vaultName: info.name,
      vaultStatePath: info.stateDir || null,
      tree: [],
      flatFiles: [],
      flatAssets: [],
      folders: [],
      currentFile: null,
      dirty: false,
      linkBack: [],
      dailyBackFrom: null,
    }),
  closeVault: () =>
    set({
      vaultPath: null,
      vaultName: "",
      vaultStatePath: null,
      tree: [],
      flatFiles: [],
      flatAssets: [],
      folders: [],
      currentFile: null,
      dirty: false,
      linkBack: [],
      dailyBackFrom: null,
    }),
  setHomePath: (homePath) => set({ homePath }),
  setTree: (tree) => set({ tree }),
  setFlatFiles: (flatFiles) => set({ flatFiles }),
  setFlatAssets: (flatAssets) => set({ flatAssets }),
  setFolders: (folders) => set({ folders }),
  openFile: (path) => {
    if (get().currentFile === path) return;
    // Most-recent-first list (quick switcher ordering); persisted in config.
    const recentFiles = [path, ...get().recentFiles.filter((p) => p !== path)].slice(0, 100);
    set({ currentFile: path, dirty: false, recentFiles });
    // The "last file" is remembered per vault: switching away and back
    // lands on that vault's own note.
    const vault = get().vaultPath;
    const lastFileByVault = vault
      ? { ...(getConfigSnapshot().lastFileByVault ?? {}), [vault]: path }
      : getConfigSnapshot().lastFileByVault;
    persistConfig({ ...getConfigSnapshot(), lastFileByVault, recentFiles });
  },
  closeFile: () => {
    set({ currentFile: null, dirty: false });
    // The current file is closed (deleted / changed externally): this vault's
    // restore point is cleared as well, so the next vault open does not
    // report "failed to open the last file" for a path that no longer
    // exists.
    const vault = get().vaultPath;
    if (vault && getConfigSnapshot().lastFileByVault?.[vault]) {
      const lastFileByVault = { ...getConfigSnapshot().lastFileByVault };
      delete lastFileByVault[vault];
      persistConfig({ ...getConfigSnapshot(), lastFileByVault });
    }
  },
  // No-op when unchanged: the dirty flag flips on every keystroke, and a
  // redundant set() would re-render every subscribed component per keypress.
  markDirty: (dirty) => {
    if (get().dirty !== dirty) set({ dirty });
  },
  patchSettings: (patch) => {
    const settings = { ...get().settings, ...patch };
    set({ settings });
    persistConfig({ ...getConfigSnapshot(), settings });
  },
  replaceSettings: (settings) => {
    set({ settings });
    persistConfig({ ...getConfigSnapshot(), settings });
  },
  setModal: (modal) => set({ modal }),
  openSettings: (tab) => set({ modal: "settings", settingsTab: tab }),
  setSettingsTab: (tab) => set({ settingsTab: tab }),
  toggleSidebar: () => set({ sidebarOpen: !get().sidebarOpen }),
  focusSidebar: () =>
    set({ sidebarOpen: true, sidebarFocusRequest: (get().sidebarFocusRequest ?? 0) + 1 }),
  clearSidebarFocus: () => {
    if (get().sidebarFocusRequest !== null) set({ sidebarFocusRequest: null });
  },
  // When the sidebar is collapsed, Sidebar is not mounted and the request
  // would hang forever — expand the sidebar as well so that someone
  // consumes it.
  requestRename: (relPath) => set({ sidebarOpen: true, renameRequest: relPath }),
  clearRenameRequest: () => {
    if (get().renameRequest !== null) set({ renameRequest: null });
  },
  openLinkSuggest: (anchor) => set({ linkSuggest: anchor }),
  closeLinkSuggest: () => {
    if (get().linkSuggest !== null) set({ linkSuggest: null });
  },
  pushLinkBack: (from, to) => set({ linkBack: [...get().linkBack, { from, to }] }),
  // The chain is still valid only when the landing of the last hop is the
  // current file; otherwise a file was opened in between in another way
  // (sidebar, quick switcher, new file, ...) and the chain is broken — clear
  // it on the way so no outdated path is kept around.
  popLinkBack: () => {
    const { linkBack, currentFile } = get();
    const top = linkBack[linkBack.length - 1];
    if (!top || top.to !== currentFile) {
      if (linkBack.length > 0) set({ linkBack: [] });
      return null;
    }
    set({ linkBack: linkBack.slice(0, -1) });
    return top.from;
  },
  setDailyBackFrom: (path) => set({ dailyBackFrom: path }),
  showToast: (msg) => set({ toast: msg }),
  clearToast: () => set({ toast: null }),
  // Entering a full-screen shape collapses the vault directory first: the left
  // side already holds three columns, and one more tree would be too crowded.
  // It is collapsed only at this moment; the user can expand it as usual
  // inside the mode afterwards. Leaving does not expand it back.
  //
  // Entering study mode reopens the material left in the middle column. It is
  // done here, not at startup, so the app start pays nothing for a material
  // the user may never reopen this session (the code project restores in the
  // background because its tree is cheap; a PDF parse and a web page load are
  // not). Both store writes land in one React batch, so the material opens
  // without a frame of the empty state.
  setMode: (mode) => {
    if (mode === "study" && get().mode !== "study") restoreStudyContentIfNeeded();
    set(mode === "notes" ? { mode } : { mode, sidebarOpen: false });
  },
  toggleMode: (target) => {
    const leaving = get().mode === target;
    if (target === "study" && !leaving) restoreStudyContentIfNeeded();
    set(leaving ? { mode: "notes" } : { mode: target, sidebarOpen: false });
  },
  setCodeProject: (codeProject) => {
    set({ codeProject });
    persistConfig({ ...getConfigSnapshot(), codeProject });
  },
  setCreativeMode: (active) => set({ creativeMode: active }),
  setStudyContent: (content) => {
    set({ studyContent: content, studyWereadBook: null });
    // The book belongs to the previous material: write both fields in one
    // save so the config never holds "new material + old book".
    persistConfig({ ...getConfigSnapshot(), studyContent: content, studyWereadBook: null });
  },
  setRecentCodeProjects: (recentCodeProjects: string[]) => {
    set({ recentCodeProjects });
    persistConfig({ ...getConfigSnapshot(), recentCodeProjects });
  },
  setStudyHistory: (studyHistory) => set({ studyHistory }),
  // Only a real route is persisted. The content-change reset (the pane is
  // mounted with no material at startup and clears the live book) must not
  // erase the book saved for the material that is about to be restored;
  // opening another material clears it explicitly in setStudyContent.
  setStudyWereadBook: (studyWereadBook) => {
    set({ studyWereadBook });
    if (studyWereadBook) persistConfig({ ...getConfigSnapshot(), studyWereadBook });
  },
  recordStudyPdf: (entry) => {
    const studyHistory = pushPdfEntry(get().studyHistory, entry);
    set({ studyHistory });
    persistConfig({ ...getConfigSnapshot(), studyHistory });
  },
  recordStudyUrl: (entry) => {
    const studyHistory = pushUrlEntry(get().studyHistory, entry);
    set({ studyHistory });
    persistConfig({ ...getConfigSnapshot(), studyHistory });
  },
  renameStudyUrl: (url, name) => {
    const studyHistory = renameUrlEntry(get().studyHistory, url, name);
    set({ studyHistory });
    persistConfig({ ...getConfigSnapshot(), studyHistory });
    // The page open in the middle column is the same material: its header
    // title must follow the rename, or the tab and the list disagree.
    const content = get().studyContent;
    const entry = studyHistory.urls.find((e) => e.url === url);
    if (content?.kind === "url" && content.url === url && entry) {
      const renamed = { ...content, title: urlTitle(entry) };
      set({ studyContent: renamed });
      rememberStudyContent(renamed);
    }
  },
  deleteStudyUrl: (url) => {
    const studyHistory = removeUrlEntry(get().studyHistory, url);
    set({ studyHistory });
    persistConfig({ ...getConfigSnapshot(), studyHistory });
    // The page in the middle column is gone from disk: leaving it open would
    // keep a deleted material on screen and write into it again.
    const content = get().studyContent;
    if (content?.kind === "url" && content.url === url) {
      set({ studyContent: null });
      rememberStudyContent(null);
    }
  },
  recordWereadBook: (entry) => {
    const studyHistory = pushWereadBook(get().studyHistory, entry);
    set({ studyHistory });
    persistConfig({ ...getConfigSnapshot(), studyHistory });
  },
  openDrawingSession: (session) => set({ drawingSession: session }),
  closeDrawingSession: () => {
    if (get().drawingSession !== null) set({ drawingSession: null });
  },
  bumpAgentConfigVersion: () => set({ agentConfigVersion: get().agentConfigVersion + 1 }),
  bumpAgentSwitchSessionSignal: () =>
    set({ agentSwitchSessionSignal: get().agentSwitchSessionSignal + 1 }),
  runAgentPanelCommand: (kind, payload) =>
    set({
      agentPanelCommand: {
        seq: (get().agentPanelCommand?.seq ?? 0) + 1,
        kind,
        ...payload,
      },
    }),
  // A real transition is what the layouts react to; repeated clicks inside
  // the same column must not re-render them.
  setMainColumn: (column) => {
    // A locked notes column never takes the middle: its position is fixed on
    // the right, whatever UI path asks for it.
    if (column === "notes" && get().settings.notesPositionLocked) return;
    // The write lands in the current mode's slot and nowhere else: no other
    // mode's arrangement can be touched by working in this one. Shapes
    // without an arrangement have no slot to write.
    const mode = arrangedMode(get().mode);
    if (!mode) return;
    const columns = get().mainColumns;
    if (columns[mode] !== column) set({ mainColumns: { ...columns, [mode]: column } });
  },
  setNotesPositionLocked: (locked) => {
    get().patchSettings({ notesPositionLocked: locked });
    // Locking the notes while they hold the middle sends them back to their
    // fixed right-hand position; the default arrangement takes over. The lock
    // is global, so every mode's slot yields.
    if (!locked) return;
    const columns = get().mainColumns;
    set({
      mainColumns: {
        study: columns.study === "notes" ? "content" : columns.study,
        code: columns.code === "notes" ? "content" : columns.code,
        invest: columns.invest === "notes" ? "content" : columns.invest,
      },
    });
  },
  toggleNotesPositionLocked: () => {
    get().setNotesPositionLocked(!get().settings.notesPositionLocked);
  },

  setCodePureMode: (pure) => {
    get().patchSettings({ codePureMode: pure });
    // Pure mode has no notes column: notes holding the middle would give the
    // arrangement back an invisible workspace, so they yield to the content.
    // Pure mode is code-only, so only code's slot yields.
    if (pure) {
      const columns = get().mainColumns;
      if (columns.code === "notes") set({ mainColumns: { ...columns, code: "content" } });
    }
  },
  toggleCodePureMode: () => {
    get().setCodePureMode(!get().settings.codePureMode);
  },
}));

/**
 * The middle column of the current mode (see `mainColumns`): the one selector
 * every arrangement reader goes through, so a layout or a predicate can never
 * read another mode's slot.
 */
export function selectMainColumn(s: { mode: AppMode; mainColumns: MainColumns }): MainColumn {
  return mainColumnFor(s.mode, s.mainColumns);
}

/** The single writer of the persisted "material open in study mode". */
function rememberStudyContent(studyContent: StudyContent | null): void {
  persistConfig({ ...getConfigSnapshot(), studyContent });
}

/**
 * Reopens the material left in the middle column when study mode is entered.
 * A missing/corrupt config value is a no-op (the empty state offers the
 * material history), and a PDF from another vault is skipped — it could not be
 * read through the vault-confined reader anyway (see resolveRestoredStudyContent).
 */
function restoreStudyContentIfNeeded(): void {
  const store = useAppStore.getState();
  if (store.studyContent) return;
  const config = getConfigSnapshot();
  const restored = resolveRestoredStudyContent(
    config.studyContent,
    config.studyWereadBook,
    store.vaultPath,
    store.vaultStatePath,
  );
  if (restored) store.setStudyContent(restored);
}

export function toggleStudyMode() {
  useAppStore.getState().toggleMode("study");
}

/** The project management view switch (the same main area as the other shapes). */
export function toggleProjectsMode() {
  useAppStore.getState().toggleMode("projects");
}

/** The code mode switch (the project is remembered across restarts). */
export function toggleCodeMode() {
  useAppStore.getState().toggleMode("code");
}

/** The invest mode switch (the local A-share workspace). */
export function toggleInvestMode() {
  useAppStore.getState().toggleMode("invest");
}
