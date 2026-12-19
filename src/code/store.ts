import { create } from "zustand";
import type { CodeState } from "./storeTypes";
import {
  clearLspDocs,
  clearLspDocsOf,
  deleteLspDoc,
  detectIndent,
  isDirty,
  lspDocText,
  reloadLazyDirs,
  setLspDoc,
  syncProjectRef,
} from "./storeRuntime";
export { detectIndent, isDirty } from "./storeRuntime";
export type { CodeState, OpenFile } from "./storeTypes";
import { listen } from "@tauri-apps/api/event";
import { codeApi, termApi, type TermCreatedEvent, type TermExitEvent } from "./api";
import { ancestorDirs } from "./tree";
import { createTreeActions } from "./treeStore";
import { disposeAllTerminals, disposeTerminal, ensureTerminalOutputListener } from "./term/session";
import { closeTab as closeTermTab, nextTitle } from "./term/tabs";
import { useAppStore } from "@/state/appStore";
import { isMarkdownPath } from "@/lib/path";
import { tabsToEvict } from "./tabLimit";
import { activeCodeEditor } from "./editor/registry";
import { cmToLspPosition } from "./editor/positions";
import { popNavBack, pushNavBack, sameLocation, type CodeLocation } from "./navHistory";
import type { CodeFile } from "./types";
import { createWebActions, webPaneReset } from "./webStore";

/**
 * State of the code project.
 *
 * **Single writer**: every change goes through an action of this store and
 * components only read. That keeps "file tree / tabs / editor content / git
 * status" from each holding a copy, which would allow a split state where the
 * tree changed but the editor did not.
 *
 * The buffers (tabs + contents) live here, not in CodeMirror: the CodeMirror
 * instance comes and goes with the component, so state cannot live there (the
 * content would be gone after switching away and back).
 */

/**
 * The project ref the rest of the app reads (`appStore.codeProject`: the
 * agent panel's scope, the persisted config). The code store is the single
 * owner of "which project is open"; this projection is written only here,
 * inside the mutators, so a startup restore or a close can never leave the
 * two disagreeing (the bug class this closes: the agent panel saw no project
 * and stayed empty while the pane clearly had one).
 */
/**
 * What each language server already holds: `root\0path` → the text the server
 * acknowledged. It exists because the code editor's didChange is **debounced**
 * (300ms, to keep the server from re-checking on every keystroke) while
 * completion requests are not: a request that outruns the push is answered
 * against the older document, and ty clamps the position into it — measured
 * on `torch.on`, it returned the module-scope keyword/builtin list instead of
 * `torch`'s members. Every path that hands text to a server goes through
 * `syncLspDocument`, so this record is the single truth about "what the
 * server can answer from".
 *
 * It is a cache of another process's state: anything that may have replaced
 * that process (a start, a stop, a project switch) drops it. Sending a
 * didChange twice costs one message; trusting a stale entry shows the user a
 * wrong completion list.
 */
const LOG_LIMIT = 200;

/** How many columns a tab occupies (the tabSize when the indent unit is "\t"). */
const TAB_DISPLAY_WIDTH = 4;

/**
 * Request sequence number of `openFile`: when two files are clicked in a row,
 * only the last one counts.
 *
 * Module-level rather than state: it does not drive rendering, it is only a
 * gate that discards a stale disk read.
 */
let openSeq = 0;

/**
 * Sequence number of the file tree focus request. Pressing the shortcut again
 * for the same path has to relocate it (the user may have moved the focus
 * away), so every request increments the counter and consumers trigger on the
 * object/sequence number.
 */
let treeFocusSeq = 0;
let diffTargetSeq = 0;

/**
 * The `term-exit` subscription is app-wide, so it is installed once on the
 * first shell instead of per terminal tab.
 */
let termExitListening = false;

function ensureTermExitListener(): void {
  if (termExitListening) return;
  termExitListening = true;
  void listen<TermExitEvent>("term-exit", (event) => {
    useCodeStore.getState().markTermExited(event.payload.termId);
  }).catch((e) => {
    termExitListening = false;
    console.warn("[term] cannot subscribe to term-exit", e);
  });
}

/** The `term-created` subscription, installed once with the exit watcher. */
let termCreatedListening = false;

/**
 * A terminal the agent opened becomes a tab of the open project.
 *
 * Output is subscribed first: the shell prints its prompt immediately, and the
 * tab is mounted a frame later — without the listener the first bytes would be
 * lost. The drawer opens so the user sees the shell the agent is driving.
 */
function ensureTermCreatedListener(): void {
  ensureTermExitListener();
  if (termCreatedListening) return;
  termCreatedListening = true;
  void listen<TermCreatedEvent>("term-created", (event) => {
    void ensureTerminalOutputListener().then(() => {
      useCodeStore.getState().attachTerminal(event.payload.termId, event.payload.title);
    });
  }).catch((e) => {
    termCreatedListening = false;
    console.warn("[term] cannot subscribe to term-created", e);
  });
}

/**
 * Kill every shell and drop the emulators: a shell is scoped to the project
 * root, so switching or closing the project ends them (the same rule as the
 * language servers).
 */
async function closeAllTerminals(): Promise<void> {
  disposeAllTerminals();
  await termApi.closeAll().catch((e) => console.warn("[term] close_all failed", e));
}

export const useCodeStore = create<CodeState>((set, get) => ({
  project: null,
  tabs: [],
  activePath: null,
  files: {},
  diagnostics: {},
  git: null,
  lspStates: {},
  lspLog: [],
  treeOpen: false,
  expandedDirs: new Set<string>(),
  treeFocus: null,
  editorFocus: 0,
  problemsOpen: false,
  diffOpen: false,
  diffStaged: false,
  diffFile: null,
  diffTarget: null,
  diffCollapsed: new Set<string>(),
  markdownPreview: {},
  gitRev: 0,
  jump: null,
  references: null,
  navBack: [],
  termOpen: false,
  terminals: [],
  activeTermId: null,
  ...webPaneReset(),

  async openProject(root) {
    // A terminal the agent opens must find a drawer to land in, even if the
    // user never opened one this session.
    ensureTermCreatedListener();
    const info = await codeApi.openProject(root);
    // Opening is where servers are (re)started per root, and a fresh process
    // holds no documents: the cache of "what the server knows" starts empty.
    clearLspDocs();
    const previous = get().project;
    // Reopening the same project (picked the current project from the history
    // menu): swap in a fresh file tree and **leave the tabs and buffers
    // alone**. Taking the reset path below would throw away the unsaved
    // changes and the undo stacks with them.
    if (previous && previous.root === info.root) {
      set({ project: info });
      syncProjectRef(info);
      reloadLazyDirs(get);
      return;
    }
    // Switching project = switching the sandbox boundary. The old project's
    // language servers have to be stopped eventually (they live by their root
    // path, and leaving them running is a set of orphan processes holding
    // their own file trees) — but a process teardown must not delay the new
    // project's first paint, so it runs after the switch below.
    //
    // The buffers are cleared with the project: capture the modified ones now
    // and write them before the reset. Shells are scoped to the project root
    // too; the backend's close-all is global, so it stays on this path (it
    // kills processes, it does not wait on a shell).
    const dirty = Object.entries(get().files)
      .filter(([, file]) => !file.external && !file.binary && file.content !== file.saved)
      .map(([path, file]) => ({ root: previous?.root ?? "", path, content: file.content }));
    if (previous) await closeAllTerminals();
    // Browser tabs belong to the project (their dev server, their reports):
    // switching projects closes every native view, listed here or not.
    void codeApi
      .webPreviewCloseAll()
      .catch((e) => console.warn("[code] closing the previous web previews failed", e));
    for (const file of dirty) {
      await codeApi.writeFile(file.root, file.path, file.content).catch((e) => {
        useAppStore.getState().showToast(`保存 ${file.path} 失败: ${String(e)}`);
      });
    }
    set({
      project: info,
      tabs: [],
      activePath: null,
      files: {},
      diagnostics: {},
      git: null,
      lspStates: {},
      lspLog: [],
      // Opening a project lands on the change list: what the agent changed is
      // what the user is here to read first. The tree column stays open (it
      // lists the changed files) with no folder expanded, so a deep repository
      // does not dump hundreds of rows; the Files button switches to the tree.
      treeOpen: true,
      expandedDirs: new Set<string>(),
      treeFocus: null,
      editorFocus: 0,
      problemsOpen: false,
      diffOpen: true,
      diffStaged: false,
      diffFile: null,
      diffTarget: null,
      diffCollapsed: new Set<string>(),
      markdownPreview: {},
      gitRev: 0,
      jump: null,
      references: null,
      navBack: [],
      termOpen: false,
      terminals: [],
      activeTermId: null,
      ...webPaneReset(),
    });
    syncProjectRef(info);
    if (previous) {
      // After the switch: the new project is already on screen, and the old
      // servers are keyed by their own root.
      void codeApi
        .lspStop(previous.root)
        .catch((e) => console.warn("[code] stopping the previous project's LSP failed", e));
    }
    // The git status is a separate disk read; the backend also pushes the
    // status with its background scan. Neither may hold up the project's paint.
    void get().refreshGit();
  },

  async closeProject() {
    // The servers stop with the project: nothing is known to be held anymore.
    clearLspDocs();
    // Flush every modified file to disk before closing the project (the
    // buffers are cleared together with the project).
    for (const path of Object.keys(get().files)) {
      if (isDirty(get(), path)) await get().saveFile(path);
    }
    const root = get().project?.root;
    if (root) {
      // Language servers are started per project: closing the project stops
      // them, leaving no orphan processes.
      await codeApi.lspStop(root).catch(() => {});
    }
    await closeAllTerminals();
    // The webviews are native views owned by the window, not the React tree:
    // closing the project must close them or they float over the next mode.
    await codeApi
      .webPreviewCloseAll()
      .catch((e) => console.warn("[code] closing web previews failed", e));
    set({
      project: null,
      tabs: [],
      activePath: null,
      files: {},
      diagnostics: {},
      git: null,
      lspStates: {},
      lspLog: [],
      treeOpen: false,
      expandedDirs: new Set<string>(),
      treeFocus: null,
      editorFocus: 0,
      problemsOpen: false,
      diffOpen: false,
      diffFile: null,
      diffTarget: null,
      diffCollapsed: new Set<string>(),
      markdownPreview: {},
      jump: null,
      references: null,
      navBack: [],
      termOpen: false,
      terminals: [],
      activeTermId: null,
      ...webPaneReset(),
    });
    syncProjectRef(null);
  },

  async rescan() {
    const root = get().project?.root;
    if (!root) return;
    const tree = await codeApi.rescan(root);
    const project = get().project;
    if (!project) return;
    set({ project: { ...project, tree } });
    // A fresh scan keeps the fold state but drops every lazily loaded level:
    // an expanded stub would look empty until it is toggled twice.
    reloadLazyDirs(get);
    // Files created or deleted outside also change the git status (new
    // untracked, deleted), so refresh it while we are here.
    await get().refreshGit();
  },

  // The tree snapshots, the watcher deltas, the lazy level reads and the git
  // status are one concern; they live with their debounce in treeStore.ts.
  ...createTreeActions(set, get),

  async openFile(path, options) {
    const root = get().project?.root;
    if (!root) return;
    // The tab strip keeps at most the setting's number of files: opening one
    // more evicts the oldest through the same close path as its × (a dirty
    // buffer is written first, never dropped). Already-open paths evict
    // nothing — switching between open files must not close one of them.
    const limitTabs = () => {
      const limit = useAppStore.getState().settings.codeTabLimit;
      for (const old of tabsToEvict(get().tabs, path, limit)) void get().closeTab(old);
    };
    // Choosing a file is a request to see that file: the diff pane is left
    // first, whichever way the file was chosen (tree, quick open, jump).
    const existing = get().files[path];
    if (existing) {
      // Already open: just switch to it, do not re-read from disk (that would
      // wipe the unsaved changes).
      limitTabs();
      set((s) => ({
        tabs: s.tabs.includes(path) ? s.tabs : [...s.tabs, path],
        activePath: path,
        diffOpen: false,
        editorFocus: options?.focus ? s.editorFocus + 1 : s.editorFocus,
      }));
      return;
    }
    // Two files clicked in a row race on the disk read: only the result of the
    // last request counts. Without the sequence check, the earlier read that
    // arrives a moment later would pull the caret back to the old file.
    const seq = ++openSeq;
    let file: CodeFile;
    try {
      file = await codeApi.readFile(root, path);
    } catch (e) {
      useAppStore.getState().showToast(`打开 ${path} 失败: ${String(e)}`);
      return;
    }
    if (seq !== openSeq) return;
    limitTabs();
    const indentUnit = detectIndent(file.content);
    // A markdown file starts in the mode the setting names; the toggle then
    // belongs to this tab and survives switching away and back.
    const previewMarkdown = isMarkdownPath(path)
      ? useAppStore.getState().settings.codeMarkdownPreview
      : false;
    set((s) => ({
      tabs: s.tabs.includes(path) ? s.tabs : [...s.tabs, path],
      activePath: path,
      diffOpen: false,
      editorFocus: options?.focus ? s.editorFocus + 1 : s.editorFocus,
      markdownPreview: isMarkdownPath(path)
        ? { ...s.markdownPreview, [path]: previewMarkdown }
        : s.markdownPreview,
      files: {
        ...s.files,
        [path]: {
          path,
          saved: file.content,
          content: file.content,
          languageId: file.languageId,
          binary: file.binary,
          size: file.size,
          indentUnit,
          tabSize: indentUnit === "\t" ? TAB_DISPLAY_WIDTH : indentUnit.length,
          external: file.external,
        },
      },
    }));
    // Once the language server is up, push the document to it so completion
    // and jumps work right away.
    if (!file.binary) void get().ensureLsp(file.languageId, file.path);
  },

  closeTab(path) {
    // Flush unsaved changes to disk first: the buffer disappears together
    // with the tab, so not saving loses them.
    if (isDirty(get(), path)) void get().saveFile(path);
    const root = get().project?.root;
    set((s) => {
      const tabs = s.tabs.filter((p) => p !== path);
      const files = { ...s.files };
      delete files[path];
      const markdownPreview = { ...s.markdownPreview };
      delete markdownPreview[path];
      const activePath = s.activePath === path ? (tabs[tabs.length - 1] ?? null) : s.activePath;
      return { tabs, files, markdownPreview, activePath };
    });
    // The document has to be closed on the server too: otherwise it keeps
    // pushing diagnostics for the closed file (a "ghost file" hanging in the
    // problems panel) and keeps holding that text.
    if (root) {
      deleteLspDoc(root, path);
      void codeApi.lspClose(root, path).catch(() => {});
    }
  },

  setActiveTab(path) {
    set({ activePath: path, diffOpen: false });
  },

  toggleMarkdownPreview() {
    const { activePath, files, markdownPreview } = get();
    if (!activePath || !files[activePath] || !isMarkdownPath(activePath)) return;
    set({
      diffOpen: false,
      markdownPreview: {
        ...markdownPreview,
        [activePath]: markdownPreview[activePath] !== true,
      },
    });
  },

  ...createWebActions(set, get),

  updateContent(path, content) {
    set((s) => {
      const file = s.files[path];
      if (!file || file.content === content) return s;
      return { files: { ...s.files, [path]: { ...file, content } } };
    });
  },

  async saveFile(path) {
    const root = get().project?.root;
    const file = get().files[path];
    if (!root || !file) return;
    // A read-only external file has nothing to write (the editor does not let
    // it change) and the backend would refuse the write anyway.
    if (file.external) return;
    // The content of a binary or oversized file was never read (the content is
    // an empty string). Writing it back would blank the whole file — better
    // to do nothing at all.
    if (file.binary) return;
    try {
      await codeApi.writeFile(root, path, file.content);
    } catch (e) {
      useAppStore.getState().showToast(`保存 ${path} 失败: ${String(e)}`);
      return;
    }
    set((s) => {
      const current = s.files[path];
      if (!current) return s;
      return { files: { ...s.files, [path]: { ...current, saved: current.content } } };
    });
    await get().refreshGit();
  },

  setDiagnostics(path, diagnostics) {
    set((s) => ({ diagnostics: { ...s.diagnostics, [path]: diagnostics } }));
  },

  setLspState(language, state) {
    // Anything but "running" means the process is gone or on its way out, and
    // a new one holds no documents: drop what was recorded for it.
    if (state !== "running") clearLspDocsOf(language);
    set((s) => ({ lspStates: { ...s.lspStates, [language]: state } }));
  },

  appendLspLog(language, level, message) {
    set((s) => ({
      lspLog: [...s.lspLog, { language, level, message }].slice(-LOG_LIMIT),
    }));
  },

  async ensureLsp(language, path, overrides) {
    const root = get().project?.root;
    if (!root || !language || language === "plaintext") return false;
    // No "already running" shortcut: with one server per workspace (Python:
    // per subproject) `path` decides which instance this file needs, and the
    // backend's `ensure` returns the live one without spawning anything. The
    // front end does not know the workspace rule, so it must not decide here.
    //
    // A server that failed to start once (not installed on this machine) is
    // not retried: every file open would spawn a process and wait out a
    // handshake timeout, which feels terrible. To retry, reopen the project
    // (or fix the server path in the settings and reopen it).
    if (get().lspStates[language] === "off") return false;
    // Where the override comes from: an explicit one from the caller wins,
    // otherwise the global layer from the settings (a project-local
    // `.agents/lsp.json` overrides that again on the backend, with the
    // highest priority).
    const global = useAppStore.getState().settings.codeLspServers?.[language];
    const override =
      overrides ?? (global ? { command: global.command, args: global.args ?? [] } : undefined);
    try {
      await codeApi.lspStart(root, language, path, override);
      get().setLspState(language, "running");
      // Files already in the editor need a didOpen to make the server aware of
      // the document. The backend routes each one to the server of its own
      // workspace and drops the ones that belong elsewhere (they get their
      // didOpen when their own workspace starts).
      const s = get();
      for (const file of Object.values(s.files)) {
        if (file.languageId === language) {
          await get().syncLspDocument(root, file.path, file.content);
        }
      }
      return true;
    } catch {
      get().setLspState(language, "off");
      return false;
    }
  },

  async syncLspDocument(root, path, text) {
    if (lspDocText(root, path) === text) return;
    const language = get().files[path]?.languageId ?? "";
    // `false` means the document's workspace has no live server: nothing was
    // sent, so nothing may be recorded and the next call has to try again.
    const sent = await codeApi.lspSync(root, path, text).catch(() => false);
    if (sent) setLspDoc(root, path, language, text);
  },

  setTreeOpen(open) {
    set({ treeOpen: open });
  },

  toggleDir(path) {
    const expanded = get().expandedDirs.has(path);
    set((s) => {
      const next = new Set(s.expandedDirs);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return { expandedDirs: next };
    });
    // Expanding an ignore-hidden row reads its one level on demand: the scan
    // never walked it (a `node_modules` is most of a repository).
    if (expanded) return;
    const entry = get().project?.tree.entries.find((e) => e.path === path);
    if (entry?.isDir && entry.lazy) void get().loadTreeDir(path);
  },

  requestTreeFocus(path) {
    treeFocusSeq += 1;
    set({ treeFocus: { path, seq: treeFocusSeq } });
  },

  clearTreeFocus() {
    set({ treeFocus: null });
  },

  expandTo(path) {
    const dirs = ancestorDirs(path);
    if (dirs.length === 0) return;
    const entries = get().project?.tree.entries ?? [];
    set((s) => {
      const next = new Set(s.expandedDirs);
      let changed = false;
      for (const dir of dirs) {
        if (!next.has(dir)) {
          next.add(dir);
          changed = true;
        }
      }
      return changed ? { expandedDirs: next } : s;
    });
    // Revealing a file under an ignore-hidden directory expands the stub; the
    // level is read the same way a click does.
    for (const dir of dirs) {
      const entry = entries.find((e) => e.path === dir);
      if (entry?.isDir && entry.lazy) void get().loadTreeDir(dir);
    }
  },

  setProblemsOpen(open) {
    set({ problemsOpen: open });
  },

  setDiff(open, staged) {
    set((s) => ({
      diffOpen: open,
      diffStaged: staged ?? s.diffStaged,
      // The change view lists the diff's own files, so the column holding it
      // has to be on screen; opening the pane opens the column, closing the
      // pane leaves the column where the user put it.
      treeOpen: open ? true : s.treeOpen,
    }));
  },

  setDiffFile(path) {
    // The tree's change view: point at the file, make sure its patch is
    // unfolded — a row the user folded earlier must not stay closed when the
    // tree names it — and ask the pane to scroll it into view. The counter
    // makes the request new even for the file already selected (the user
    // scrolled away and clicks it again).
    if (path === null) {
      set({ diffFile: null });
      return;
    }
    const next = new Set(get().diffCollapsed);
    next.delete(path);
    diffTargetSeq += 1;
    set({
      diffFile: path,
      diffCollapsed: next,
      diffTarget: { path, seq: diffTargetSeq },
    });
  },

  clearDiffTarget() {
    set({ diffTarget: null });
  },

  toggleDiffFile(path) {
    set((s) => {
      const next = new Set(s.diffCollapsed);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return { diffCollapsed: next };
    });
  },

  toggleDiffStaged() {
    set((s) => ({ diffStaged: !s.diffStaged }));
  },

  async navigateTo(path, position) {
    // Read the origin before openFile: it changes activePath, and the editor
    // handle only follows on the next render pass.
    const handle = activeCodeEditor();
    const origin: CodeLocation | null = handle
      ? {
          path: handle.path,
          position: cmToLspPosition(handle.view.state.doc, handle.view.state.selection.main.head),
        }
      : null;
    if (origin && origin.path === path && sameLocation(origin, { path, position })) return;
    await get().openFile(path);
    // openFile reports its own failure; activePath proves the target opened.
    if (get().activePath !== path) return;
    if (origin) set((s) => ({ navBack: pushNavBack(s.navBack, origin) }));
    set({ jump: { path, position } });
  },

  async goBack() {
    const before = get().navBack;
    const { target, rest } = popNavBack(before);
    if (!target) {
      useAppStore.getState().showToast("没有可返回的位置");
      return false;
    }
    await get().openFile(target.path);
    // The origin only leaves the history once it is reachable again; a failed
    // open keeps it, so the next press retries instead of losing the place.
    if (get().activePath !== target.path) return false;
    // A jump that ran during the open owns the newer history: popping the old
    // entry would drop a place the user can still reach.
    if (get().navBack !== before) return false;
    set({ navBack: rest, jump: target });
    return true;
  },

  clearJump() {
    set({ jump: null });
  },

  setReferences(refs) {
    set({ references: refs });
  },

  replaceContent(path, content) {
    set((s) => {
      const file = s.files[path];
      if (!file) return s;
      return {
        files: { ...s.files, [path]: { ...file, content, saved: content } },
      };
    });
  },

  async openTerminal() {
    const { project, terminals, activeTermId } = get();
    if (!project) return;
    // A live shell exists: "open the terminal" only reveals the drawer, it
    // does not spawn another one.
    const live = terminals.find((tab) => !tab.exited);
    if (live) {
      set({
        termOpen: true,
        activeTermId: terminals.some((tab) => tab.id === activeTermId && !tab.exited)
          ? activeTermId
          : live.id,
      });
      return;
    }
    await get().spawnTerminal();
  },

  async spawnTerminal() {
    const { project } = get();
    if (!project) return;
    ensureTermExitListener();
    // Subscribe before spawning: the shell prints its prompt immediately and a
    // listener installed after `term_open` would swallow it.
    await ensureTerminalOutputListener();
    // The initial grid is a guess; the drawer fits the real one right after
    // mounting and sends `term_resize`.
    const reply = await termApi.open(project.root, 80, 24).catch((e) => {
      useAppStore.getState().showToast(`打开终端失败: ${String(e)}`);
      return null;
    });
    if (!reply) return;
    set((s) => ({
      termOpen: true,
      terminals: [
        ...s.terminals,
        { id: reply.termId, title: nextTitle(s.terminals, reply.title), exited: false },
      ],
      activeTermId: reply.termId,
    }));
  },

  async closeTerminal(id) {
    const { terminals } = get();
    if (!terminals.some((tab) => tab.id === id)) return;
    const next = closeTermTab(terminals, get().activeTermId, id);
    set({
      terminals: next.tabs,
      activeTermId: next.activeId,
      // Closing the last shell closes the drawer: an empty drawer with no way
      // to get a shell back is a dead end (the toolbar button reopens it).
      ...(next.tabs.length === 0 ? { termOpen: false } : {}),
    });
    disposeTerminal(id);
    await termApi.close(id).catch((e) => console.warn("[term] close failed", e));
  },

  setActiveTerminal(id) {
    set({ activeTermId: id, termOpen: true });
  },

  setTermOpen(open) {
    const { terminals, activeTermId } = get();
    if (open) {
      // Opening an empty drawer must produce a shell, not an empty box.
      if (terminals.length === 0) {
        void get().openTerminal();
        return;
      }
      set({ termOpen: true, activeTermId: activeTermId ?? terminals[0].id });
      return;
    }
    set({ termOpen: false });
  },

  markTermExited(id) {
    set((s) => ({
      terminals: s.terminals.map((tab) => (tab.id === id ? { ...tab, exited: true } : tab)),
    }));
  },

  attachTerminal(id, title) {
    const { project, terminals } = get();
    // No project pane, no drawer: the shell still runs and the agent can use
    // it, the UI simply has nowhere to show it.
    if (!project) return;
    if (terminals.some((tab) => tab.id === id)) return;
    set((s) => ({
      termOpen: true,
      terminals: [...s.terminals, { id, title: nextTitle(s.terminals, title), exited: false }],
      activeTermId: id,
    }));
  },

  async restartTerminal() {
    const { activeTermId, terminals } = get();
    const current = terminals.find((tab) => tab.id === activeTermId);
    if (current) await get().closeTerminal(current.id);
    await get().spawnTerminal();
  },
}));
