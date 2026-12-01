import { beforeEach, describe, expect, it, vi } from "vitest";

const dialog = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: dialog.open }));

import { EditorState } from "@codemirror/state";
import { fakeVault } from "@/test/fakeVault";
import { setConfigSnapshot, useAppStore } from "@/state/appStore";
import {
  goBackLink,
  insertPickedLink,
  linkShortcut,
  loadDirChildren,
  newFolder,
  openNote,
  pickVaultDialog,
  quickAddNote,
  refreshTree,
  renameEntry,
  saveNote,
  switchRecentVault,
  trashEntry,
} from "@/app/actions";
import { registerEditorView, unregisterEditorView } from "@/editor/api";
import { docPathField, setDocPath } from "@/editor/docPath";
import { registerJsonView, unregisterJsonView } from "@/editor/jsonDocument";
import { flushFootprintsPersist } from "@/footprint/store";
import { flushLinksPersist } from "@/daily/links";

/**
 * The app-level action seams not covered by actions.integration.test.ts.
 *
 * These are the error and ordering branches: an action that fails must leave
 * the previous state intact and tell the user; a save that is pending when a
 * path changes must land on the old path first; and the no-editor branches
 * must route through the store instead of reading a file with no target.
 */

const ROOT = "/fake/vault";

function fakeView(doc = "", path: string | null = null) {
  let state = EditorState.create({ doc, extensions: [docPathField] });
  if (path) state = state.update({ effects: setDocPath.of(path) }).state;
  return {
    state,
    dispatch: vi.fn(),
    focus: vi.fn(),
    coordsAtPos: () => ({ left: 1, top: 2, bottom: 3 }),
    dom: { isConnected: false },
  } as unknown as import("@codemirror/view").EditorView;
}

async function seedVault(entries: Record<string, string> = {}): Promise<void> {
  fakeVault.seed(entries);
  const info = await fakeVault.api.setVault(ROOT);
  useAppStore.getState().setVault(info);
}

beforeEach(() => {
  dialog.open.mockReset();
  setConfigSnapshot({});
  fakeVault.reset();
  useAppStore.setState({
    vaultPath: null,
    vaultName: "",
    tree: [],
    flatFiles: [],
    flatAssets: [],
    folders: [],
    recentFiles: [],
    currentFile: null,
    dirty: false,
    toast: null,
    modal: null,
    mode: "notes",
    sidebarOpen: true,
    linkBack: [],
    linkSuggest: null,
    drawingSession: null,
    settings: { ...useAppStore.getState().settings },
  });
});

describe("pickVaultDialog: the native picker's return contract", () => {
  it("a picked folder is returned; a cancelled dialog yields null", async () => {
    dialog.open.mockResolvedValueOnce("/picked");
    await expect(pickVaultDialog()).resolves.toBe("/picked");

    dialog.open.mockResolvedValueOnce(null);
    await expect(pickVaultDialog()).resolves.toBeNull();

    dialog.open.mockResolvedValueOnce(undefined);
    await expect(pickVaultDialog()).resolves.toBeNull();
  });
});

describe("openNote without a mounted note editor", () => {
  it("sets currentFile for the editor to mount, instead of reading with no target", async () => {
    await seedVault({ "a.md": "content" });
    await openNote(`${ROOT}/a.md`);
    expect(useAppStore.getState().currentFile).toBe(`${ROOT}/a.md`);
  });

  it("in the project view it explains that there is no note editor", async () => {
    await seedVault({ "a.md": "content" });
    useAppStore.setState({ mode: "projects" });
    await openNote(`${ROOT}/a.md`);
    expect(useAppStore.getState().toast).toBe("项目视图没有笔记编辑器，先退出项目视图");
    expect(useAppStore.getState().currentFile).toBeNull();
  });
});

describe("refreshTree / loadDirChildren: a failed directory read is not fatal", () => {
  it("the already expanded directories are re-read; one failure keeps the rest of the index", async () => {
    await seedVault({ "dir/a.md": "a", "b.md": "b" });
    await refreshTree();
    await loadDirChildren("dir");
    const loaded = useAppStore.getState().tree;
    expect(JSON.stringify(loaded)).toContain("a.md");

    fakeVault.failNext("readDir", "转圈");
    await expect(refreshTree()).resolves.toBeUndefined();
    expect(useAppStore.getState().flatFiles).toEqual(expect.arrayContaining(["b.md"]));
  });

  it("loadDirChildren reports nothing to the tree when the read fails (the tree is untouched)", async () => {
    await seedVault({ "dir/a.md": "a" });
    await refreshTree();
    const before = useAppStore.getState().tree;
    fakeVault.failNext("readDir", "失败");

    await expect(loadDirChildren("dir")).resolves.toBeUndefined();

    expect(useAppStore.getState().tree).toBe(before);
  });
});

describe("saveNote: the JSON editor is the writer for .json files", () => {
  it("delegates to the mounted JSON editor and writes no note bytes", async () => {
    await seedVault({ "config.json": "{}" });
    useAppStore.setState({ currentFile: `${ROOT}/config.json` });
    const save = vi.fn(async () => {});
    const view = fakeView("{}", `${ROOT}/config.json`);
    registerJsonView({ view, save });
    try {
      await saveNote();
    } finally {
      unregisterJsonView(view);
    }
    expect(save).toHaveBeenCalledTimes(1);
    expect(fakeVault.writes.some((w) => w.kind === "write")).toBe(false);
  });
});

describe("openVault's last-file restore is best effort", () => {
  it("a last file that cannot be read becomes a toast and does not fail the vault open", async () => {
    await seedVault();
    setConfigSnapshot({ lastFileByVault: { [ROOT]: `${ROOT}/missing.md` } });
    const view = fakeView("", null);
    registerEditorView(view);
    fakeVault.failNext("readFile", "不存在");
    try {
      const { openVault } = await import("@/app/actions");
      await openVault(ROOT);
      expect(useAppStore.getState().toast).toContain("打开上次文件失败");
    } finally {
      unregisterEditorView(view);
    }
  });
});

describe("switchRecentVault: the old vault is finalized before the switch", () => {
  it("a dirty note is written to the old vault before the new vault opens", async () => {
    await seedVault({ "a.md": "old" });
    useAppStore.setState({
      vaultPath: ROOT,
      currentFile: `${ROOT}/a.md`,
      dirty: true,
    });
    setConfigSnapshot({ recentVaults: [ROOT, "/other/vault"] });
    const view = fakeView("changed", `${ROOT}/a.md`);
    registerEditorView(view);
    try {
      await switchRecentVault();
    } finally {
      // Flush the debounced background writes while the fake boundary still
      // owns the new root (a timer firing after the test would hit a reset
      // vault and log a forbidden write).
      flushFootprintsPersist();
      flushLinksPersist();
      unregisterEditorView(view);
    }
    expect(fakeVault.read("a.md")).toBe("changed");
    expect(useAppStore.getState().vaultPath).toBe("/other/vault");
  });
});

describe("failure surfaces", () => {
  it("quickAddNote reports a failed create", async () => {
    await seedVault();
    fakeVault.failNext("createFile", "磁盘已满");
    await quickAddNote("inbox", "note");
    expect(useAppStore.getState().toast).toContain("快速添加失败");
  });

  it("newFolder reports a failed mkdir", async () => {
    await seedVault();
    fakeVault.failNext("createDir", "只读");
    await newFolder();
    expect(useAppStore.getState().toast).toContain("新建文件夹失败");
  });

  it("trashEntry reports a refused delete and keeps the current file open", async () => {
    await seedVault({ "a.md": "a" });
    useAppStore.setState({ currentFile: `${ROOT}/a.md` });
    fakeVault.failNext("trashPath", "被占用");
    await trashEntry(`${ROOT}/a.md`);
    expect(useAppStore.getState().toast).toContain("删除失败");
    expect(useAppStore.getState().currentFile).toBe(`${ROOT}/a.md`);
  });

  it("renameEntry saves the open note before renaming its path", async () => {
    await seedVault({ "a.md": "old" });
    useAppStore.setState({ currentFile: `${ROOT}/a.md`, dirty: true });
    const view = fakeView("unsaved", `${ROOT}/a.md`);
    registerEditorView(view);
    try {
      await renameEntry(`${ROOT}/a.md`, "b.md", true);
    } finally {
      unregisterEditorView(view);
    }
    expect(fakeVault.read("b.md")).toBe("unsaved");
    expect(fakeVault.read("a.md")).toBeUndefined();
  });
});

describe("goBackLink: a failed reopen is reported", () => {
  it("the toast names the file that could not be opened", async () => {
    await seedVault({ "b.md": "b" });
    useAppStore.setState({
      currentFile: `${ROOT}/a.md`,
      // The chain's landing must be the current file; its origin is b.md.
      linkBack: [{ from: `${ROOT}/b.md`, to: `${ROOT}/a.md` }],
    });
    const view = fakeView("", `${ROOT}/a.md`);
    registerEditorView(view);
    fakeVault.failNext("readFile", "已删除");
    try {
      goBackLink();
      await vi.waitFor(() => expect(useAppStore.getState().toast).toContain("无法打开 b.md"));
    } finally {
      unregisterEditorView(view);
    }
  });
});

describe("insertPickedLink: a name that cannot be a wikilink is refused", () => {
  it("the panel closes, the caret keeps the focus and the reason is shown", async () => {
    await seedVault({ "a.md": "a", "b|c.md": "bad" });
    const view = fakeView("text", `${ROOT}/a.md`);
    registerEditorView(view);
    useAppStore.setState({ currentFile: `${ROOT}/a.md` });
    try {
      linkShortcut(view);
      expect(useAppStore.getState().linkSuggest).not.toBeNull();

      insertPickedLink("b|c.md");

      expect(useAppStore.getState().toast).toContain("没法写成");
      expect(useAppStore.getState().linkSuggest).toBeNull();
      expect((view as unknown as { focus: ReturnType<typeof vi.fn> }).focus).toHaveBeenCalled();
    } finally {
      unregisterEditorView(view);
    }
  });
});
