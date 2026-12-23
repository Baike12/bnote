import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { startCompletion } from "@codemirror/autocomplete";
import type { CommandDef } from "@/commands/registry";
import { setActiveKeyRegion } from "@/commands/globalKeys";
import { peekVimVisual } from "@/editor/vim/vim";
import { useAppStore } from "@/state/appStore";
import { codeVimEnabled } from "@/state/codeVim";
import { useCodeStore } from "./store";
import { codeApi } from "./api";
import { webTabLabel } from "./webTabs";
import { useProjectSidebarStore } from "./projectSidebarStore";
import { activeCodeEditor } from "./editor/registry";
import { findReferences, gotoDefinition, renameSymbol } from "./editor/goto";
import { cmToLspPosition } from "./editor/positions";
import { nextProblemTarget, type ProblemTarget } from "./problems";
import { formatCodeQuote } from "./quote";
import { requestCodeUi } from "./ui";
import { isMarkdownPath } from "@/lib/path";

/**
 * Commands of the code project.
 *
 * They all belong to the **code region** (see the region model in
 * `src/commands/keys.ts`): they apply while the focus is in the code editor,
 * and the keybindings of the notes / reading / agent panels do not leak in,
 * and vice versa. That is the dividing line behind "the shortcuts of the code
 * editor stay separate from the others".
 *
 * The commands themselves can be rebound in the `code` section of
 * `~/.bnote/keybindings.json`:
 *
 * ```json
 * { "code": { "code.go-to-definition": "F12" } }
 * ```
 */

/** Whether a project is open (used by the `when` of the commands). */
function hasProject(): boolean {
  return useCodeStore.getState().project !== null;
}

/** Whether a code editor is open. */
function hasEditor(): boolean {
  return activeCodeEditor() !== null;
}

/**
 * Only code mode has the project-and-session list: the chord is pressed while
 * the keyboard is in the assistant (the command sits in the Agent region), and
 * that list is where it should go next. The list may still be empty on screen
 * (a closed sidebar, a cold start): the command reveals it and the sidebar
 * waits for the first snapshot before taking the keyboard.
 */
function inCodeMode(): boolean {
  const app = useAppStore.getState();
  // Without a recent project the sidebar has no row at all, so there is
  // nothing to focus; requiring one also keeps a request from waiting for a
  // project the user has not opened yet.
  return app.mode === "code" && app.recentCodeProjects.length > 0;
}

/** Whether the active tab is a markdown file (the render toggle has a target). */
function activeIsMarkdown(): boolean {
  const store = useCodeStore.getState();
  return store.activePath !== null && isMarkdownPath(store.activePath);
}

/** Whether the content column currently shows the web pane (tab commands' target). */
function webPaneVisible(): boolean {
  return useCodeStore.getState().webPane;
}

/**
 * Whether "focus the editor" has a target: the open file is on screen, or the
 * change list is covering it (focusing then closes the list first).
 */
function hasEditorTarget(): boolean {
  return hasEditor() || useCodeStore.getState().diffOpen;
}

/** The current file path (null if there is none). */
function activePath(): string | null {
  return useCodeStore.getState().activePath;
}

/** Trigger the completion panel. */
function triggerCompletion(): void {
  const handle = activeCodeEditor();
  if (!handle) return;
  startCompletion(handle.view);
  handle.view.focus();
}

/** Select the next / previous tab. */
function cycleTab(dir: 1 | -1): void {
  const store = useCodeStore.getState();
  const { tabs, activePath: current } = store;
  if (tabs.length < 2) return;
  const index = current ? tabs.indexOf(current) : -1;
  const next = tabs[(index + dir + tabs.length) % tabs.length];
  store.setActiveTab(next);
}

/** Jump to the next / previous problem (diagnostic). */
function cycleProblem(direction: 1 | -1): void {
  const store = useCodeStore.getState();
  const problems: ProblemTarget[] = Object.entries(store.diagnostics).flatMap(([path, list]) =>
    list.map((d) => ({ path, position: d.range.start })),
  );
  // The cursor is the position of the **caret**, not "the first diagnostic of
  // the current file": the latter would make the second problem of a file
  // unreachable forever (see the note in problems.ts).
  const handle = activeCodeEditor();
  const target = nextProblemTarget(
    problems,
    {
      path: handle?.path ?? store.activePath,
      position: handle
        ? cmToLspPosition(handle.view.state.doc, handle.view.state.selection.main.head)
        : null,
    },
    direction,
  );
  if (!target) return;
  void store.navigateTo(target.path, target.position);
}

/** Open a project (native directory picker). */
export async function openProjectDialog(): Promise<void> {
  const selection = await openFileDialog({
    directory: true,
    title: "选择代码项目文件夹",
  });
  if (typeof selection !== "string") return;
  await openProjectAt(selection);
}

/**
 * Open the project at the given path and record it in the recent projects.
 *
 * A failure (the repository moved or was deleted) is reported and swallowed:
 * every caller is a list entry the user clicked, and an unhandled rejection
 * would leave the pane on the stale project with no explanation.
 */
export async function openProjectAt(root: string): Promise<boolean> {
  const store = useCodeStore.getState();
  try {
    await store.openProject(root);
  } catch (e) {
    useAppStore.getState().showToast(`打开项目失败: ${String(e)}`);
    return false;
  }
  const app = useAppStore.getState();
  const recent = [root, ...app.recentCodeProjects.filter((p) => p !== root)].slice(0, 10);
  app.setRecentCodeProjects(recent);
  // Code mode is its own mode (not a study material): opening a project enters
  // it and remembers the repository, so a restart lands where the user left.
  // The appStore project ref itself is written by the code store's mutator
  // (single writer); openProject already synced it above.
  app.setMode("code");
  return true;
}

/** Restore the remembered project on startup without switching modes. */
export async function restoreCodeProject(root: string): Promise<void> {
  try {
    await useCodeStore.getState().openProject(root);
  } catch {
    // The repository moved or was deleted: the empty state offers "recent
    // projects" so the user can pick another one.
  }
}

export const codeCommandDefs: CommandDef[] = [
  {
    id: "code.open-project",
    title: "打开代码项目…",
    category: "代码",
    run: () => {
      void openProjectDialog();
    },
  },
  {
    id: "code.lsp-restart",
    title: "重启代码项目的语言服务器",
    category: "代码",
    when: hasProject,
    run: () => {
      const store = useCodeStore.getState();
      const root = store.project?.root;
      if (!root) return;
      void (async () => {
        const { codeApi } = await import("./api");
        await codeApi.lspStop(root);
        // Clear the "tried and failed" bookkeeping so every language starts over.
        for (const language of Object.keys(useCodeStore.getState().lspStates)) {
          useCodeStore.getState().setLspState(language, "");
        }
        // The stop killed every server, and `ensureLsp` is otherwise reached
        // only from `openFile` — which short-circuits for a file that is
        // already open. Without this the "restart" left the project with no
        // server at all until the user closed and reopened the tab.
        for (const file of Object.values(useCodeStore.getState().files)) {
          if (!file.binary) {
            await useCodeStore.getState().ensureLsp(file.languageId, file.path);
          }
        }
      })().catch((e) => {
        useAppStore.getState().showToast(`语言服务器重启失败: ${String(e)}`);
      });
    },
  },
  {
    id: "code.close-project",
    title: "关闭代码项目",
    category: "代码",
    when: hasProject,
    run: () => {
      void useCodeStore.getState().closeProject();
    },
  },
  {
    id: "code.focus-editor",
    title: "聚焦到编辑区",
    category: "代码",
    // Available exactly when there is an editor to land in: the open file is
    // behind the change list, or on screen (focus in the tree / terminal).
    when: hasEditorTarget,
    run: focusCodeContent,
  },
  {
    id: "code.toggle-tree",
    title: "显示/隐藏文件树",
    category: "代码",
    when: hasProject,
    run: () => {
      const store = useCodeStore.getState();
      store.setTreeOpen(!store.treeOpen);
    },
  },
  {
    id: "code.toggle-projects-sidebar",
    title: "显示/隐藏项目与会话侧栏",
    category: "代码",
    when: hasProject,
    run: () => {
      const app = useAppStore.getState();
      app.patchSettings({ codeProjectsOpen: !app.settings.codeProjectsOpen });
    },
  },
  {
    id: "code.focus-sessions",
    title: "聚焦到会话列表",
    category: "代码",
    // Bound in the Agent region (see REGION_PLACEMENT): the chord is pressed
    // from the assistant, and in code mode the project-and-session column is
    // the list it jumps to. Other modes have an Agent region but no such list.
    when: inCodeMode,
    run: () => {
      const app = useAppStore.getState();
      // A closed sidebar has no rows to focus: reveal it first (the request is
      // one-shot and survives the mount, the sidebar consumes it there).
      if (!app.settings.codeProjectsOpen) app.patchSettings({ codeProjectsOpen: true });
      useProjectSidebarStore.getState().requestSessionsFocus();
    },
  },
  {
    id: "code.create-worktree",
    title: "新建 Worktree…",
    category: "代码",
    when: hasProject,
    run: () => {
      // The dialog lives in the code layout (always mounted in code mode), so
      // it opens even while the sidebar is collapsed; revealing the sidebar
      // afterwards is what makes the new checkout visible.
      const app = useAppStore.getState();
      if (!app.settings.codeProjectsOpen) app.patchSettings({ codeProjectsOpen: true });
      useProjectSidebarStore.getState().openWorktreeModal();
    },
  },
  {
    id: "code.focus-tree",
    title: "聚焦文件树",
    category: "代码",
    when: hasProject,
    run: () => {
      const store = useCodeStore.getState();
      // The change list is not the file tree: with the diff pane open the
      // drawer holds only changed files, so a clean or still-loading worktree
      // would leave nothing to focus and the request would be dropped with the
      // keyboard still in the previous column (the Files button leaves it too).
      if (store.diffOpen) store.setDiff(false);
      // Open the drawer first if it is closed: the focus target lives in the
      // tree, not in the void.
      store.setTreeOpen(true);
      // With an open file, expand to it (in a virtual scroll that row has to
      // become a visible row before it can be focused); without one, land on
      // the first row.
      const path = store.activePath;
      if (path) store.expandTo(path);
      store.requestTreeFocus(path);
    },
  },
  {
    id: "code.toggle-problems",
    title: "显示/隐藏问题面板",
    category: "代码",
    when: hasProject,
    run: () => {
      const store = useCodeStore.getState();
      store.setProblemsOpen(!store.problemsOpen);
    },
  },
  {
    id: "code.toggle-terminal",
    title: "显示/隐藏终端",
    category: "代码",
    when: hasProject,
    run: () => {
      const store = useCodeStore.getState();
      store.setTermOpen(!store.termOpen);
    },
  },
  {
    id: "code.new-terminal",
    title: "新建终端",
    category: "代码",
    when: hasProject,
    run: () => {
      void useCodeStore.getState().spawnTerminal();
    },
  },
  {
    id: "code.go-to-definition",
    title: "跳转到定义",
    category: "代码",
    when: hasEditor,
    run: () => {
      void gotoDefinition("textDocument/definition");
    },
  },
  {
    id: "code.go-to-type-definition",
    title: "跳转到类型定义",
    category: "代码",
    when: hasEditor,
    run: () => {
      void gotoDefinition("textDocument/typeDefinition");
    },
  },
  {
    id: "code.go-to-implementation",
    title: "跳转到实现",
    category: "代码",
    when: hasEditor,
    run: () => {
      void gotoDefinition("textDocument/implementation");
    },
  },
  {
    id: "code.go-back",
    title: "返回上一个位置",
    category: "代码",
    when: hasProject,
    run: () => {
      void useCodeStore.getState().goBack();
    },
  },
  {
    id: "code.find-references",
    title: "查找引用",
    category: "代码",
    when: hasEditor,
    run: () => {
      void findReferences();
    },
  },
  {
    id: "code.rename-symbol",
    title: "重命名符号…",
    category: "代码",
    when: hasEditor,
    run: () => {
      requestCodeUi({ kind: "rename" });
    },
  },
  {
    id: "code.trigger-completion",
    title: "触发代码提示",
    category: "代码",
    when: hasEditor,
    run: triggerCompletion,
  },
  {
    id: "code.quick-open",
    title: "快速打开文件",
    category: "代码",
    when: hasProject,
    run: () => {
      requestCodeUi({ kind: "quick-open" });
    },
  },
  {
    id: "code.find-in-files",
    title: "在项目中查找",
    category: "代码",
    when: hasProject,
    run: () => {
      requestCodeUi({ kind: "find-in-files" });
    },
  },
  {
    id: "code.save-file",
    title: "保存文件",
    category: "代码",
    when: hasEditor,
    run: () => {
      const path = activePath();
      if (path) void useCodeStore.getState().saveFile(path);
    },
  },
  {
    id: "code.close-tab",
    title: "关闭当前标签",
    category: "代码",
    when: hasEditor,
    run: () => {
      const path = activePath();
      if (path) useCodeStore.getState().closeTab(path);
    },
  },
  {
    id: "code.next-tab",
    title: "下一个标签",
    category: "代码",
    when: hasProject,
    run: () => cycleTab(1),
  },
  {
    id: "code.prev-tab",
    title: "上一个标签",
    category: "代码",
    when: hasProject,
    run: () => cycleTab(-1),
  },
  {
    id: "code.next-problem",
    title: "下一个问题",
    category: "代码",
    when: hasProject,
    run: () => cycleProblem(1),
  },
  {
    id: "code.prev-problem",
    title: "上一个问题",
    category: "代码",
    when: hasProject,
    run: () => cycleProblem(-1),
  },
  {
    id: "code.git-diff",
    title: "查看改动(每个文件展开看差异)",
    category: "代码",
    when: hasProject,
    run: () => {
      const store = useCodeStore.getState();
      store.setDiff(!store.diffOpen);
    },
  },
  {
    id: "code.git-stage",
    title: "暂存当前文件",
    category: "代码",
    when: hasEditor,
    run: () => {
      const path = activePath();
      if (!path) return;
      void import("./api")
        .then(({ codeApi }) => codeApi.gitStage(useCodeStore.getState().project?.root ?? "", path))
        .then(() => useCodeStore.getState().refreshGit());
    },
  },
  {
    id: "code.git-unstage",
    title: "取消暂存当前文件",
    category: "代码",
    when: hasEditor,
    run: () => {
      const path = activePath();
      if (!path) return;
      void import("./api")
        .then(({ codeApi }) =>
          codeApi.gitUnstage(useCodeStore.getState().project?.root ?? "", path),
        )
        .then(() => useCodeStore.getState().refreshGit());
    },
  },
  {
    id: "code.toggle-vim",
    title: "切换代码编辑器的 vim 模式",
    category: "代码",
    run: () => {
      const { settings, patchSettings } = useAppStore.getState();
      // Toggling pins the code side explicitly: the effective state flips,
      // and it stops following the notes switch.
      patchSettings({ codeVim: codeVimEnabled(settings) ? "off" : "on" });
    },
  },
  {
    id: "code.toggle-wrap",
    title: "切换代码折行",
    category: "代码",
    run: () => {
      const { settings, patchSettings } = useAppStore.getState();
      patchSettings({ codeWrap: !settings.codeWrap });
    },
  },
  {
    id: "code.toggle-markdown-preview",
    title: "切换 Markdown 渲染/源码",
    category: "代码",
    when: activeIsMarkdown,
    run: () => useCodeStore.getState().toggleMarkdownPreview(),
  },
  {
    id: "code.toggle-web-pane",
    title: "切换代码区 / 网页区",
    category: "代码",
    run: () => {
      const showing = !useCodeStore.getState().webPane;
      useCodeStore.getState().toggleWebPane();
      // The keyboard follows the content column: leaving the browser puts the
      // caret back in the file (or at least the code region); showing it ends
      // with the page focused (the web view hook) or the address bar, which is
      // also where the browser region comes from.
      if (!showing) focusCodeContent();
    },
  },
  {
    id: "code.new-web-tab",
    title: "新建标签页",
    category: "代码",
    run: () => useCodeStore.getState().newWebTab(),
  },
  {
    id: "code.close-web-tab",
    title: "关闭当前标签页",
    category: "代码",
    when: webPaneVisible,
    run: () => {
      const { activeWebTabId, closeWebTab } = useCodeStore.getState();
      if (activeWebTabId !== null) closeWebTab(activeWebTabId);
    },
  },
  {
    id: "code.focus-web-address",
    title: "聚焦地址栏",
    category: "代码",
    when: webPaneVisible,
    run: () => useCodeStore.getState().requestWebAddressFocus(),
  },
  // Browser habits: ⌘1-8 switches to the Nth tab. One command per slot is
  // what the command table can express (no arguments at this layer), and it
  // keeps every slot rebindable on its own.
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((index): CommandDef => ({
    id: `code.web-tab-${index}`,
    title: `切换到第 ${index} 个标签页`,
    category: "代码",
    when: webPaneVisible,
    run: () => {
      const { webTabs, activateWebTab } = useCodeStore.getState();
      const tab = webTabs[index - 1];
      if (tab) activateWebTab(tab.id);
    },
  })),
];

/** The confirm action of the rename dialog (called by the panel). */
export async function confirmRename(newName: string): Promise<boolean> {
  return renameSymbol(newName);
}

/**
 * Put the caret back in the open file — what "the content area" means in code
 * mode.
 *
 * The change list has no editor, so it is left first: choosing the content area
 * means the file. The editor is mounted by the commit that follows, which is
 * why the focus lands on the next frame rather than here.
 *
 * Reaching the code column also hands it the keyboard. Region ownership follows
 * "where the user last acted" and a command is not an input event, so without
 * this claim the previous region keeps answering the keys: with an empty pane,
 * a bitmap or the change list there is no editor to focus and no `focusin`
 * either, and pressing ⌘I right after "switch to the content column" ran the
 * Agent panel's history binding (observed).
 */
export function focusCodeContent(): void {
  const store = useCodeStore.getState();
  if (store.diffOpen) store.setDiff(false);
  setActiveKeyRegion("code");
  // The content column may be the browser: then the page is the keyboard's
  // destination (a native view, focused on the backend side), not the editor
  // hidden behind it.
  if (store.webPane) {
    const id = store.activeWebTabId;
    if (id !== null) void codeApi.webPreviewFocus(webTabLabel(id)).catch(() => {});
    return;
  }
  requestAnimationFrame(() => activeCodeEditor()?.view.focus());
}

/**
 * The selected code, formatted for the Agent input — the code-mode half of the
 * "focus the agent input" chord (Zed's `agent::AddSelectionToThread` in its
 * text form).
 *
 * Null means "nothing to quote": no code editor, or an empty caret. The chord
 * then keeps its other meaning and only moves the keyboard to the input box.
 *
 * The vim engine's selection is authoritative in visual mode — under a
 * linewise / blockwise range CM holds only part of it (see visualSelection) —
 * and it is **read**, not taken: quoting must not end visual mode.
 */
export function quoteCodeSelection(): string | null {
  const handle = activeCodeEditor();
  if (!handle) return null;
  const state = handle.view.state;
  const range = state.selection.main;
  const selection =
    peekVimVisual(handle.view) ??
    (range.empty
      ? null
      : { text: state.sliceDoc(range.from, range.to), from: range.from, to: range.to });
  if (!selection) return null;
  return formatCodeQuote({
    // The handle's path is project-relative, which is what the agent's file
    // tools address (its workdir is the project root).
    path: handle.path,
    startLine: state.doc.lineAt(selection.from).number,
    // `to` may sit at the start of the next line when the selection swallowed
    // the line break: the last selected character names the end line.
    endLine: state.doc.lineAt(Math.max(selection.from, selection.to - 1)).number,
    text: selection.text,
    language: useCodeStore.getState().files[handle.path]?.languageId ?? handle.language,
  });
}
