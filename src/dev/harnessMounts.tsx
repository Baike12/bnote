import { editorApi } from "@/editor/api";
import { getConfigSnapshot, setConfigSnapshot, useAppStore } from "@/state/appStore";
import { api, agentApi, focusApi, homeApi, type FileNode, type SkillInfo } from "@/lib/tauri";
import { FocusChip } from "@/components/focus/FocusChip";
import { createTimerState } from "@/focus/timer";
import { useFocusStore } from "@/focus/store";
import { EditorPane } from "@/components/EditorPane";
import { relDirname } from "@/lib/path";
import * as actions from "@/app/actions";
import { createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { Sidebar } from "@/components/Sidebar";
import { LinkSuggest } from "@/components/study/LinkSuggest";
import { installGlobalKeybindings } from "@/commands/globalKeys";
import { applyOverrides, normalizeOverrides } from "@/commands/keys";
import { installEditingChords } from "@/lib/editingChords";
import { setClipboardOverrides } from "@/lib/clipboard";
import { StudyLayout } from "@/components/study/StudyLayout";
import { StudyMaterialsSwitcher } from "@/components/study/StudyMaterialsSwitcher";
import { CodeLayout } from "@/components/code/CodeLayout";
import { DiffView } from "@/code/components/DiffView";
import { codeApi } from "@/code/api";
import { useCodeStore } from "@/code/store";
import { AgentWorkspace } from "@/components/agent/AgentWorkspace";
import { AgentHeader } from "@/components/agent/AgentHeader";
import { AgentComposer, type ComposerController } from "@/components/agent/AgentComposer";
import { AgentMeta } from "@/components/agent/Composer";
import { ProjectsLayout } from "@/components/projects/ProjectsLayout";
import { runCommand } from "@/commands/registry";
import { SettingsModal } from "@/components/SettingsModal";
import { AgentSkillsTab } from "@/components/settings/AgentSkillsTab";
import DrawingCanvas from "@/components/study/DrawingCanvas";
import { documentPath } from "@/editor/docPath";
import { view } from "./harnessCore";

const FAKE_MATERIAL_REL_DIR = "materials/pdfs/harness";
Object.assign(agentApi, {
  materialEnsure: async () => ({
    kind: "pdfs" as const,
    dir: "harness",
    relDir: FAKE_MATERIAL_REL_DIR,
    title: "harness.pdf",
  }),
  /** Deleting a material: the browser has no backend, so nothing is on disk (true = the registry entry was dropped). */
  materialDelete: async () => true,
});

// ---- Sidebar file tree: there is no Tauri (and no vault) in the browser, so an in-memory fake vault stands in for
// the IPC; the real <Sidebar/> is mounted and the real actions run, to verify the "new folder -> auto rename" chain.
const FAKE_ROOT = "/fake-vault";
/** The relPath the fake createDir finally lands on -- that is what the rename has to be watched on (not the name in the request). */
let lastCreatedDir: string | null = null;
/** The bytes used for the study mode PDF verification (the real backend reads them from disk by path, in the browser they can only be injected). */
let pdfBase64: string | null = null;
/** The file content table of the current fake vault (for the annotation persistence assertions). */
let fakeContents: Map<string, string> | null = null;

function installFakeVault(entries: string[]) {
  const dirs = new Set<string>();
  const files = new Set<string>();
  const contents = new Map<string, string>();
  fakeContents = contents;
  for (const e of entries) (e.endsWith("/") ? dirs : files).add(e.replace(/\/$/, ""));

  const nodeOf = (rel: string, kind: "file" | "dir"): FileNode => ({
    name: rel.slice(rel.lastIndexOf("/") + 1),
    relPath: rel,
    kind,
    children: null,
  });
  const childrenOf = (parent: string): FileNode[] => [
    ...[...dirs]
      .filter((d) => relDirname(d) === parent)
      .sort()
      .map((d) => nodeOf(d, "dir")),
    ...[...files]
      .filter((f) => relDirname(f) === parent)
      .sort()
      .map((f) => nodeOf(f, "file")),
  ];
  const created = (rel: string) => ({ path: `${FAKE_ROOT}/${rel}`, relPath: rel });

  Object.assign(api, {
    setVault: async () => ({ path: FAKE_ROOT, name: "fake-vault" }),
    readTree: async () => childrenOf(""),
    readDir: async (rel: string) => childrenOf(rel),
    listFiles: async () => ({ files: [...files].sort(), dirs: [...dirs].sort() }),
    createDir: async (parent: string, name: string) => {
      let rel = parent ? `${parent}/${name}` : name;
      let counter = 2;
      while (dirs.has(rel) || files.has(rel))
        rel = `${parent ? `${parent}/` : ""}${name} ${counter++}`;
      dirs.add(rel);
      lastCreatedDir = rel;
      return created(rel);
    },
    createFile: async (parent: string, name: string) => {
      const dot = name.lastIndexOf(".");
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : "";
      let rel = parent ? `${parent}/${name}` : name;
      let counter = 2;
      while (dirs.has(rel) || files.has(rel))
        rel = `${parent ? `${parent}/` : ""}${stem} ${counter++}${ext}`;
      files.add(rel);
      return created(rel);
    },
    renamePath: async (path: string, newName: string) => {
      const rel = path.slice(FAKE_ROOT.length + 1);
      const to = `${relDirname(rel) ? `${relDirname(rel)}/` : ""}${newName}`;
      if (dirs.delete(rel)) dirs.add(to);
      else {
        files.delete(rel);
        files.add(to);
      }
      return `${FAKE_ROOT}/${to}`;
    },
    trashPath: async (path: string) => {
      const rel = path.slice(FAKE_ROOT.length + 1);
      for (const set of [dirs, files]) {
        for (const p of set) if (p === rel || p.startsWith(`${rel}/`)) set.delete(p);
      }
    },
    // A link jump has to really change the file: readFile/writeFile go through the same in-memory content table; a
    // missing file throws -- the real backend does the same, do not paper over a "deleted" file with default content.
    readFile: async (path: string) => {
      const rel = path.startsWith(FAKE_ROOT) ? path.slice(FAKE_ROOT.length + 1) : path;
      if (!files.has(rel)) throw new Error(`文件不存在: ${rel}`);
      return contents.get(rel) ?? `# ${rel}\n`;
    },
    // The PDF reader reads from disk as base64 (JSON IPC cannot carry the raw bytes); in the browser they are
    // pre-injected with __openStudyPdf.
    readFileBase64: async (path: string) => {
      if (pdfBase64) return pdfBase64;
      throw new Error(`没有 PDF 字节: ${path}`);
    },
    writeFile: async (path: string, text: string) => {
      const rel = path.startsWith(FAKE_ROOT) ? path.slice(FAKE_ROOT.length + 1) : path;
      contents.set(rel, text);
      files.add(rel); // a written file must be readable back by readFile (annotation persistence verification)
    },
    ensureDir: async (relPath: string) => {
      const parts = relPath.split("/").filter(Boolean);
      for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
    },
    saveAppConfig: async () => {},
  });

  useAppStore.getState().setVault({
    path: FAKE_ROOT,
    name: "fake-vault",
    stateDir: `${FAKE_ROOT}/.state`,
  });
  return [...dirs].sort();
}

/**
 * A fake vault plus the real Sidebar; returns the initial directory list once the index is ready.
 * setVault clears the tree, so without a refresh the tree holds not a single row (refreshTree is what produces the root level).
 */
let sidebarRoot: ReturnType<typeof createRoot> | null = null;
let settingsRoot: ReturnType<typeof createRoot> | null = null;
let drawingRoot: ReturnType<typeof createRoot> | null = null;

window.__mountSidebar = async (entries: string[]) => {
  const dirs = installFakeVault(entries);
  const host = document.createElement("div");
  host.id = "sidebar-host";
  // display:flex is copied from the real .app: the sidebar is stretched to a fixed height, only then does .sidebar-tree scroll.
  host.style.cssText =
    "position:fixed;left:0;top:0;width:280px;height:100vh;z-index:99;display:flex";
  document.body.appendChild(host);
  sidebarRoot = createRoot(host);
  sidebarRoot.render(createElement(Sidebar));
  await actions.refreshTree();
  return dirs;
};

/** A real unmount: only removing the DOM would leave the old instance subscribed to the store (collapsing with Cmd-\ and reopening it would not show that). */
/**
 * Mount the real <EditorPane/>: the layout of the status bar (pomodoro chip + vim mode + caret position)
 * lives here, the returned status bar text makes it easy to assert "the path is gone, the chip is on the left, vim on the right".
 */
window.__mountEditorPane = async () => {
  const host = document.createElement("div");
  host.id = "editor-pane-host";
  host.style.cssText = "position:fixed;left:0;top:0;width:900px;height:600px;z-index:98";
  document.body.appendChild(host);
  const root = createRoot(host);
  root.render(createElement(EditorPane));
  await new Promise((r) => setTimeout(r, 150));
  const bar = host.querySelector<HTMLElement>(".status-bar");
  return bar ? bar.innerText : "";
};

/**
 * Mount the focus chips (the real component plus the status bar shell).
 *
 * The native side (full screen / window level / event tap) does not exist in the browser -- a fake implementation
 * is installed on focusApi here, so the chip's rendering, panel and countdown can all be verified; the real window behavior can only be measured after a deployment.
 *
 * `durations` sets the offered durations through the store this page actually
 * renders (importing the store from outside the page graph yields a second
 * instance, whose state the component never sees).
 */
let focusChipRoot: ReturnType<typeof createRoot> | null = null;
window.__mountFocusChip = (durations?: number[]) => {
  if (durations) {
    // Idle, so the chip row renders the whole list instead of the running chip.
    useFocusStore.setState({
      timer: createTimerState({ focusDurations: durations }),
      now: Date.now(),
    });
  }
  Object.assign(focusApi, {
    status: async () => ({
      locked: false,
      hard_lock: false,
      hard_active: false,
      trusted: true,
      seen: 0,
      swallowed: 0,
    }),
    lock: async () => ({
      locked: true,
      hard_lock: false,
      hard_active: false,
      trusted: true,
      seen: 0,
      swallowed: 0,
    }),
    unlock: async () => ({
      locked: false,
      hard_lock: false,
      hard_active: false,
      trusted: true,
      seen: 0,
      swallowed: 0,
    }),
    setHardLock: async (enabled: boolean) => ({
      locked: false,
      hard_lock: enabled,
      hard_active: false,
      trusted: true,
      seen: 0,
      swallowed: 0,
    }),
    setHardLockActive: async (active: boolean) => ({
      locked: false,
      hard_lock: true,
      hard_active: active,
      trusted: true,
      seen: 0,
      swallowed: 0,
    }),
  });
  const host = document.createElement("div");
  host.id = "focus-chip-host";
  host.className = "status-bar";
  host.style.cssText = "position:fixed;left:0;bottom:0;width:420px;z-index:99";
  document.body.appendChild(host);
  focusChipRoot = createRoot(host);
  focusChipRoot.render(createElement(FocusChip));
  return () => {
    focusChipRoot?.unmount();
    focusChipRoot = null;
    document.getElementById("focus-chip-host")?.remove();
  };
};

/** Mount the settings modal (the real component plus the page's own store instance), to check the wiring of the settings.
    Returns the visible text of the rendered container, so it is easy to assert whether a section shows up. */
window.__mountSettings = async () => {
  const host = document.createElement("div");
  host.id = "settings-host";
  host.style.cssText =
    "position:fixed;right:0;top:0;width:520px;height:100vh;overflow:auto;z-index:99;background:var(--bg)";
  document.body.appendChild(host);
  settingsRoot = createRoot(host);
  settingsRoot.render(createElement(SettingsModal));
  useAppStore.getState().setModal("settings");
  await new Promise((r) => setTimeout(r, 50));
  return host.innerText;
};
window.__unmountSettings = () => {
  settingsRoot?.unmount();
  settingsRoot = null;
  document.getElementById("settings-host")?.remove();
  useAppStore.getState().setModal(null);
};
window.__unmountSidebar = () => {
  sidebarRoot?.unmount();
  sidebarRoot = null;
  document.querySelectorAll("#sidebar-host").forEach((el) => el.remove());
};

/**
 * Mount the real <DrawingCanvas/> on an empty scene, to verify the floating
 * window's geometry (size, centering, edge drag) without a backend: the scene
 * is read through the fake IPC, so the fake vault is installed first.
 * Returns once `.drawing-window` is on screen (the excalidraw chunk is loaded
 * lazily, so this is a poll, not a tick).
 */
window.__mountDrawing = async (size: { width: number; height: number }) => {
  installFakeVault([]);
  await api.writeFile(
    `${FAKE_ROOT}/test.excalidraw`,
    JSON.stringify({ type: "excalidraw", elements: [], appState: {}, files: {} }),
  );
  useAppStore.getState().patchSettings({ drawingWidth: size.width, drawingHeight: size.height });
  const host = document.createElement("div");
  document.body.appendChild(host);
  drawingRoot = createRoot(host);
  useAppStore.getState().openDrawingSession({
    path: `${FAKE_ROOT}/test.excalidraw`,
    isNew: false,
    originNote: null,
    originPos: null,
  });
  drawingRoot.render(createElement(DrawingCanvas));
  for (let i = 0; i < 100 && !document.querySelector(".drawing-window"); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  return () => {
    useAppStore.getState().closeDrawingSession();
    drawingRoot?.unmount();
    drawingRoot = null;
    host.remove();
  };
};

/** A fake vault (without the sidebar) plus a ready index: the link completion panel reads flatFiles/recentFiles. */
window.__fakeVault = async (entries: string[]) => {
  const dirs = installFakeVault(entries);
  await actions.refreshTree();
  return dirs;
};

/** Mount the real <LinkSuggest/>: whether the panel is mounted is decided by the store's linkSuggest anchor. Returns the unmount function. */
window.__mountLinkSuggest = () => {
  const host = document.createElement("div");
  host.id = "link-suggest-host";
  document.body.appendChild(host);
  const root = createRoot(host);
  root.render(createElement(LinkSuggest));
  return () => {
    root.unmount();
    host.remove();
  };
};

window.__linkPanel = () => {
  const box = document.querySelector<HTMLElement>(".link-suggest");
  if (!box) return null;
  const caret = view.coordsAtPos(view.state.selection.main.head);
  const r = box.getBoundingClientRect();
  return {
    rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
    query: document.querySelector<HTMLInputElement>(".link-suggest-input")?.value ?? null,
    rows: [...document.querySelectorAll(".link-suggest-row")].map((el) => ({
      name: el.querySelector(".link-suggest-name")?.textContent ?? "",
      path: el.querySelector(".link-suggest-path")?.textContent ?? "",
      active: el.classList.contains("active"),
    })),
    caretRect: caret ? { left: caret.left, top: caret.top, bottom: caret.bottom } : null,
  };
};

/** Install the real keybinding dispatch (globalKeys -> runCommand), to verify the whole Cmd-K chain. */
window.__installGlobalKeys = () => installGlobalKeybindings();

/** Keybinding overrides (not written to disk): to verify the regional dispatch (the same key binds different commands in different regions). */
window.__applyKeyOverrides = (overrides) => {
  applyOverrides(normalizeOverrides(overrides));
};

/** The currently rendered tree rows (including the inline rename input state). */
window.__treeRows = () =>
  [...document.querySelectorAll(".sidebar-tree .tree-row")].map((row) => {
    const input = row.querySelector<HTMLInputElement>(".rename-input");
    return {
      relPath: (row as HTMLElement).dataset.path ?? null,
      name: row.querySelector(".tree-name")?.textContent ?? null,
      renaming: input !== null,
      value: input?.value ?? null,
      selection: input ? [input.selectionStart, input.selectionEnd] : null,
      focused: input !== null && document.activeElement === input,
      kbdCursor: row.classList.contains("kbd-cursor"),
    };
  });

/**
 * Run the real newFolder and return the tree rows once the chain settled: what is waited for is exactly "the row of the just-created
 * relPath has an input box and holds the focus" -- other rename inputs (a leftover from a previous run) do not count. On a timeout
 * the current rows are returned as well and the caller asserts, so the wait does not turn into an assertion.
 */
window.__newFolder = async (parent?: string, timeoutMs = 1000) => {
  lastCreatedDir = null;
  await actions.newFolder(parent);
  const want = lastCreatedDir;
  const settled = () => {
    const input = document.querySelector<HTMLInputElement>(".rename-input");
    const row = input?.closest(".tree-row") as HTMLElement | null;
    return input !== null && row?.dataset.path === want && document.activeElement === input;
  };
  const deadline = performance.now() + timeoutMs;
  while (!settled() && performance.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
  return window.__treeRows();
};

window.__renameCommit = (name: string) => {
  const input = document.querySelector<HTMLInputElement>(".rename-input");
  if (!input) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, name);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  return true;
};

// In-memory clipboard (no Tauri IPC, navigator.clipboard is unreliable in a controlled environment) plus a global Cmd chord fallback
let clipboardStub = "";
setClipboardOverrides({
  read: async () => clipboardStub,
  write: async (text) => {
    clipboardStub = text;
    return true;
  },
});
window.__setClipboard = (text) => {
  clipboardStub = text;
};
window.__readClipboard = () => clipboardStub;
installEditingChords();

// Study mode debug hook: mounts the real three-column layout (invoke is unavailable in the browser, the components have to heal themselves).
window.__mountStudyLayout = () => {
  const host = document.createElement("div");
  host.id = "study-layout-host";
  host.style.position = "fixed";
  host.style.inset = "0";
  host.style.zIndex = "9999";
  host.style.display = "flex";
  host.style.background = "var(--panel, #faf8f3)";
  document.body.appendChild(host);
  // The assistant is no longer a child of the layout: it is portalled into
  // the layout's slot by the workspace (see AgentWorkspace), so the harness
  // mounts the same pair the app does and enters the mode the binding needs.
  useAppStore.setState({ mode: "study" });
  const root = createRoot(host);
  root.render(
    createElement(Fragment, null, createElement(StudyLayout), createElement(AgentWorkspace)),
  );
  return () => {
    root.unmount();
    host.remove();
  };
};

/**
 * The materials switcher overlay (the reading region's ⌘S): a store-driven
 * modal like QuickSwitcher, so it mounts on its own — the harness's layout
 * does not include App, where the app mounts it.
 */
window.__mountStudyMaterialsSwitcher = () => {
  const host = document.createElement("div");
  host.id = "study-materials-host";
  document.body.appendChild(host);
  const root = createRoot(host);
  root.render(createElement(StudyMaterialsSwitcher));
  return () => {
    root.unmount();
    host.remove();
  };
};

window.__mountCodeLayout = () => {
  const host = document.createElement("div");
  host.id = "code-layout-host";
  host.style.position = "fixed";
  host.style.inset = "0";
  host.style.zIndex = "9999";
  host.style.display = "flex";
  host.style.background = "var(--bg0)";
  document.body.appendChild(host);
  useAppStore.setState({ mode: "code" });
  const root = createRoot(host);
  root.render(
    createElement(Fragment, null, createElement(CodeLayout), createElement(AgentWorkspace)),
  );
  return () => {
    root.unmount();
    host.remove();
  };
};

/**
 * The diff pane over one injected patch: the backend's git diff is replaced
 * for the duration of the mount, and the code store carries the one changed
 * file the pane renders. Returns the unmount function.
 */
window.__mountDiffView = (patchText) => {
  for (const stale of document.querySelectorAll("#diff-view-host")) stale.remove();
  const host = document.createElement("div");
  host.id = "diff-view-host";
  host.style.cssText =
    "position:fixed;left:0;top:0;width:520px;height:600px;z-index:9999;display:flex;background:var(--bg0)";
  document.body.appendChild(host);
  const previous = useCodeStore.getState();
  const originalDiff = codeApi.gitDiff;
  codeApi.gitDiff = async () => patchText;
  useCodeStore.setState({
    project: {
      root: "/fake/project",
      name: "project",
      isGit: true,
      gitRoot: "/fake/project",
      branch: "main",
      tree: { entries: [], truncated: false },
    },
    git: {
      isRepo: true,
      root: "/fake/project",
      branch: "main",
      upstream: null,
      ahead: 0,
      behind: 0,
      files: [
        {
          path: "long.ts",
          origPath: null,
          index: "M",
          worktree: "M",
          added: 2,
          removed: 1,
          stagedAdded: 0,
          stagedRemoved: 0,
        },
      ],
    },
    gitRev: previous.gitRev + 1,
    diffStaged: false,
    diffCollapsed: new Set(),
    diffTarget: null,
    diffOpen: true,
  });
  const root = createRoot(host);
  root.render(createElement(DiffView));
  return () => {
    root.unmount();
    host.remove();
    codeApi.gitDiff = originalDiff;
    useCodeStore.setState({
      project: previous.project,
      git: previous.git,
      gitRev: previous.gitRev,
      diffStaged: previous.diffStaged,
      diffCollapsed: previous.diffCollapsed,
      diffTarget: previous.diffTarget,
      diffOpen: previous.diffOpen,
    });
  };
};

/**
 * The study assistant header (a pure presentational component, it does not talk to the backend): to verify the geometry and the
 * interaction of the session dropdown / the auxiliary session bar. The convs of the real panel come from backend sessions, which
 * the harness cannot produce, so this layer is mounted on its own. The interaction result is written to the host's dataset.lastAction (select:<key> / back / ...).
 */
window.__mountAgentHeader = (spec) => {
  // Keep only one: on a repeated mount the old host would grab the same id (what gets measured would be the geometry of the previous one).
  for (const stale of document.querySelectorAll("#agent-header-host")) stale.remove();
  const host = document.createElement("div");
  host.id = "agent-header-host";
  host.style.cssText = `position:fixed;left:0;top:0;width:${spec.width ?? 360}px;height:100vh;z-index:9999;display:flex;background:var(--bg1)`;
  document.body.appendChild(host);
  const panel = document.createElement("aside");
  // The header geometry depends on the variables on .study-layout (--study-head-h / --study-lead):
  // only when mounted under that class do the measured pixels match the ones in the real app.
  host.className = "study-layout";
  panel.className = "agent-panel";
  panel.style.flex = "1";
  panel.style.minWidth = "0";
  host.appendChild(panel);
  const root = createRoot(panel);
  const activeKey = spec.activeKey ?? spec.convs[0]?.key ?? null;
  const active = spec.convs.find((c) => c.key === activeKey) ?? null;
  const parent = active?.parent ? (spec.convs.find((c) => c.key === active.parent) ?? null) : null;
  const record = (action: string) => {
    host.dataset.lastAction = action;
  };
  const fontScale = spec.fontScale ?? 1;
  // The font size panel measures real pixels: --agent-fs is written on the panel root element, just like in the real panel.
  panel.style.setProperty("--agent-fs", String(fontScale));
  root.render(
    createElement(AgentHeader, {
      convs: spec.convs,
      activeKey,
      onSelect: (key: string) => record(`select:${key}`),
      historyOpen: false,
      onToggleHistory: () => record("history"),
      onNewSession: () => record("new"),
      parent,
      onBack: () => record("back"),
      fontScale,
      onFontStep: (direction: 1 | -1) => record(`font:${direction}`),
      onFontReset: () => record("font:reset"),
    }),
  );
  return () => {
    root.unmount();
    host.remove();
  };
};

/**
 * The project management view: a fake vault plus the real ProjectsLayout (project navigation / kanban / daily notes).
 * entries are vault-relative paths (files or directories). Returns the unmount function.
 */
window.__mountProjects = async (entries: string[], contents: Record<string, string> = {}) => {
  installFakeVault(entries);
  for (const [rel, text] of Object.entries(contents)) {
    await api.writeFile(`${FAKE_ROOT}/${rel}`, text);
  }
  // flatFiles is the data source of the daily note dropdown (the index of listFiles is written into the store by refreshTree).
  await actions.refreshTree();
  const host = document.createElement("div");
  host.id = "projects-layout-host";
  host.style.position = "fixed";
  host.style.inset = "0";
  host.style.zIndex = "9999";
  host.style.display = "flex";
  host.style.background = "var(--bg0, #0b0b0d)";
  document.body.appendChild(host);
  const root = createRoot(host);
  root.render(createElement(ProjectsLayout));
  return () => {
    root.unmount();
    host.remove();
  };
};

window.__runCommand = (id: string) => {
  runCommand(id);
};

window.__paneDoc = () => {
  const v = editorApi.view;
  return v ? v.state.doc.toString() : null;
};

window.__paneLine = (line: number) => {
  const v = editorApi.view;
  if (!v) return null;
  const n = Math.min(Math.max(1, line), v.state.doc.lines);
  return v.state.doc.line(n).text;
};

window.__paneCursor = (line: number, col = 0) => {
  const v = editorApi.view;
  if (!v) return;
  const n = Math.min(Math.max(1, line), v.state.doc.lines);
  const l = v.state.doc.line(n);
  v.dispatch({ selection: { anchor: Math.min(l.from + col, l.to) } });
  v.focus();
};

window.__panePath = () => {
  const v = editorApi.view;
  return v ? documentPath(v.state) : null;
};

window.__editorApi = editorApi;
window.__setCursorMemory = (positions) => {
  setConfigSnapshot({ ...getConfigSnapshot(), cursorPositions: positions });
};
window.__cursorMemory = () => getConfigSnapshot().cursorPositions ?? {};

window.__paneReplaceLine = (line: number, text: string) => {
  const v = editorApi.view;
  if (!v) return;
  const n = Math.min(Math.max(1, line), v.state.doc.lines);
  const l = v.state.doc.line(n);
  v.dispatch({ changes: { from: l.from, to: l.to, insert: text } });
};

window.__openStudyPdf = async (
  base64: string,
  relPath = "pdfs/harness.pdf",
  annotationsJson?: string,
) => {
  pdfBase64 = base64;
  installFakeVault(["pdfs/", relPath]);
  // Write the annotation file to disk first, then open the reader: what the component reads on mount is the restored data.
  // One file per PDF, the path matches pdfAnnotationRelPath.
  if (annotationsJson) {
    await api.writeFile(
      `${FAKE_ROOT}/.bnote/${FAKE_MATERIAL_REL_DIR}/annotations.json`,
      annotationsJson,
    );
  }
  const path = `${FAKE_ROOT}/${relPath}`;
  useAppStore.getState().setStudyContent({ kind: "pdf", path, title: "harness.pdf" });
  return path;
};

/** Read the content of a file in the fake vault (for the annotation persistence assertions); null when it does not exist. */
window.__readFakeFile = (path: string) => {
  const rel = path.startsWith(FAKE_ROOT) ? path.slice(FAKE_ROOT.length + 1) : path;
  return fakeContents?.get(rel) ?? null;
};

/**
 * The real agent composer over a fake panel: the skill pill is a decoration
 * inside the composer's CodeMirror, so its geometry can only be measured with
 * the real styles and the real extension tree mounted. The prompt is written
 * once the controller exists (the first render is scheduled), and the host
 * then flips data-ready so a measurement knows the editor holds the text.
 */
window.__mountAgentComposer = (spec) => {
  for (const stale of document.querySelectorAll("#agent-composer-host")) stale.remove();
  const host = document.createElement("div");
  host.id = "agent-composer-host";
  host.className = "agent-panel";
  host.style.cssText = `position:fixed;left:0;top:0;width:${spec?.width ?? 560}px;z-index:9999;background:var(--bg0);padding:16px`;
  document.body.appendChild(host);
  const card = document.createElement("div");
  card.className = "agent-composer";
  host.appendChild(card);
  const controller: { current: ComposerController | null } = { current: null };
  const composing = { current: false };
  const root = createRoot(card);
  root.render(
    createElement(AgentComposer, {
      controller,
      composing,
      placeholder: "询问当前内容…",
      readOnly: false,
      skillNames: spec?.skills ?? ["structured-explainer"],
      onChange: () => {},
      onBlur: () => {},
      onKeyDownCapture: () => {},
      onPasteCapture: () => {},
    }),
  );
  const setPrompt = (attempt = 0) => {
    if (controller.current) {
      controller.current.setText(spec?.text ?? "/structured-explainer 解释这个项目");
      host.dataset.ready = "1";
      return;
    }
    // The controller is filled in the composer's first effect, which lands a
    // frame after render.
    if (attempt < 30) setTimeout(() => setPrompt(attempt + 1), 16);
  };
  setTimeout(setPrompt, 0);
  return () => {
    root.unmount();
    host.remove();
  };
};

/**
 * The real composer footnote: the provider quota badge and the context ring
 * are styled boxes in one flex row, so their order and fit can only be
 * measured with the real styles mounted.
 */
window.__mountAgentMeta = (spec) => {
  for (const stale of document.querySelectorAll("#agent-meta-host")) stale.remove();
  const host = document.createElement("div");
  host.id = "agent-meta-host";
  host.className = "agent-panel";
  host.style.cssText = `position:fixed;left:0;top:0;width:${spec?.width ?? 420}px;z-index:9999;background:var(--bg0);padding:16px`;
  document.body.appendChild(host);
  const foot = document.createElement("div");
  foot.className = "agent-composer-foot";
  host.appendChild(foot);
  const root = createRoot(foot);
  root.render(
    createElement(AgentMeta, {
      usage: {
        input: 12_000,
        output: 1_660,
        cacheRead: 0,
        sessionInput: 12_000,
        sessionCacheRead: 0,
        sessionRequests: 1,
        decodeMs: 10_000,
      },
      liveSpeed: null,
      contextLimit: 420_000,
      quota: spec?.quota ?? null,
      compacting: false,
      modelControl: createElement("span", { className: "agent-meta-model" }, "deepseek-v4"),
      busy: false,
      sessionId: "s1",
      canSend: true,
      sendTitle: "发送",
      onSend: () => {},
      onStop: () => {},
    }),
  );
  return () => {
    root.unmount();
    host.remove();
  };
};

/**
 * The real skill settings tab with stub rows: the tab reads the IPC itself, so
 * the three calls it makes are replaced for the mount. The flags on the rows
 * decide the visibility badges, which is what this hook exists to check.
 */
window.__mountAgentSkillsTab = (skills: SkillInfo[]) => {
  for (const stale of document.querySelectorAll("#skills-tab-host")) stale.remove();
  const host = document.createElement("div");
  host.id = "skills-tab-host";
  host.style.cssText =
    "position:fixed;left:0;top:0;width:560px;z-index:9999;background:var(--bg);padding:16px";
  document.body.appendChild(host);
  const previous = {
    modePaths: homeApi.modePaths,
    readSettingsScope: homeApi.readSettingsScope,
    listSkills: agentApi.listSkills,
  };
  homeApi.modePaths = async () => ({
    mode: "coding",
    root: "/tmp/harness-home/agents/coding",
    defaultRoot: "/tmp/harness-home/agents/coding",
    overridePath: null,
    files: [],
    instructions: "/tmp/harness-home/agents/coding/AGENTS.md",
    instructionsExists: false,
    skillsDir: "/tmp/harness-home/agents/coding/skills",
    skillRoots: [
      { path: "/tmp/harness-home/agents/coding/skills", source: "custom", exists: true },
    ],
  });
  homeApi.readSettingsScope = async () => "";
  agentApi.listSkills = async () => skills;
  const root = createRoot(host);
  root.render(createElement(AgentSkillsTab, { mode: "coding", workdir: null }));
  return () => {
    root.unmount();
    host.remove();
    homeApi.modePaths = previous.modePaths;
    homeApi.readSettingsScope = previous.readSettingsScope;
    agentApi.listSkills = previous.listSkills;
  };
};
