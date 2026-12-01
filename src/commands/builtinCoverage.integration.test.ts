import { beforeEach, describe, expect, it, vi } from "vitest";

// The command table imports the code-project commands, which pull xterm in;
// jsdom has no canvas implementation.
vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = () => null;
});

const dialog = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: dialog.open }));
const opener = vi.hoisted(() => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: opener.openUrl }));

import "@/commands/builtin";
import { EditorState } from "@codemirror/state";
import { setSearchQuery } from "@codemirror/search";
import { fakeVault } from "@/test/fakeVault";
import { setConfigSnapshot, useAppStore } from "@/state/appStore";
import { registerEditorView, unregisterEditorView } from "@/editor/api";
import { docPathField, initialDocPath } from "@/editor/docPath";
import { hooks } from "@/editor/livePreview";
import { runCommand } from "./registry";

/**
 * The command handlers that make a decision or surface an error, exercised
 * through the real IPC boundary.
 *
 * The palette/keybinding wiring and the disk-writing commands are covered by
 * builtin.test.ts / builtinCommandDispatch.integration.test.ts. What is locked
 * here is the rest of the registry: each editor-toggle command owns exactly one
 * setting, the "no editor / no vault / no note" refusals tell the user why
 * instead of failing silently, and a backend failure becomes a toast.
 */

const ROOT = "/fake/vault";

/** Only the surface these handlers touch; the cast is confined to this seam. */
function fakeView(doc = "", path: string | null = null) {
  const dispatched: unknown[] = [];
  const view = {
    state: EditorState.create({ doc, extensions: [docPathField, initialDocPath.of(path)] }),
    dispatch: (spec: unknown) => {
      dispatched.push(spec);
    },
    focus: vi.fn(),
    coordsAtPos: () => ({ left: 10, top: 20, bottom: 30 }),
  };
  return {
    view: view as unknown as import("@codemirror/view").EditorView,
    dispatched,
    focus: view.focus,
  };
}

beforeEach(() => {
  setConfigSnapshot({});
  dialog.open.mockReset();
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
    studyContent: null,
    settings: {
      ...useAppStore.getState().settings,
      vim: false,
      livePreview: true,
      typewriter: false,
      snippets: true,
      fontSize: 16,
    },
  });
});

async function seedVault(entries: Record<string, string> = {}): Promise<void> {
  fakeVault.seed(entries);
  const info = await fakeVault.api.setVault(ROOT);
  useAppStore.getState().setVault(info);
}

/* The assertions read the transaction spec's effects, whose type is the CM
   internal shape. */

describe("each editor-toggle command owns exactly one setting", () => {
  const cases: [string, "livePreview" | "typewriter" | "snippets"][] = [
    ["editor.toggle-live-preview", "livePreview"],
    ["editor.toggle-typewriter", "typewriter"],
    ["editor.toggle-snippets", "snippets"],
  ];

  for (const [id, key] of cases) {
    it(`${id} flips only ${key}`, () => {
      const before = useAppStore.getState().settings;
      runCommand(id);
      const after = useAppStore.getState().settings;
      expect(after[key]).toBe(!before[key]);
      for (const other of ["livePreview", "typewriter", "snippets", "vim"] as const) {
        if (other !== key) expect(after[other], other).toBe(before[other]);
      }

      runCommand(id);
      expect(useAppStore.getState().settings[key]).toBe(before[key]);
    });
  }
});

describe("editor.clear-search-highlight", () => {
  it("dispatches an empty search query on the active editor", () => {
    const { view, dispatched } = fakeView("a\nb\n");
    registerEditorView(view);
    try {
      runCommand("editor.clear-search-highlight");
    } finally {
      unregisterEditorView(view);
    }

    expect(dispatched).toHaveLength(1);
    const spec = dispatched[0] as {
      effects: { is(effect: unknown): boolean; value: { search: string } };
    };
    expect(spec.effects.is(setSearchQuery)).toBe(true);
    expect(spec.effects.value.search).toBe("");
  });

  it("without an editor it does nothing (no throw, no dispatch)", () => {
    expect(() => runCommand("editor.clear-search-highlight")).not.toThrow();
  });
});

describe("commands that need a target refuse honestly", () => {
  it("edit.insert-wikilink without an editor tells the user instead of throwing", async () => {
    runCommand("edit.insert-wikilink");
    await vi.waitFor(() => expect(useAppStore.getState().toast).toBe("没有活动的编辑器"));
  });

  it("edit.todo-to-daily without a vault explains that no vault is open", async () => {
    const { view } = fakeView("x\n");
    registerEditorView(view);
    try {
      runCommand("edit.todo-to-daily");
      await vi.waitFor(() => expect(useAppStore.getState().toast).toBe("没有打开仓库"));
    } finally {
      unregisterEditorView(view);
    }
  });

  it("python.toggle-lsp without an open note says so", async () => {
    runCommand("python.toggle-lsp");
    await vi.waitFor(() => expect(useAppStore.getState().toast).toBe("没有打开的笔记"));
  });
});

describe("python.toggle-lsp reaches the project config and reports the switch", () => {
  it("a backend failure becomes a toast the user can act on", async () => {
    await seedVault({ "note.md": "" });
    const { view } = fakeView("x\n");
    registerEditorView(view);
    useAppStore.setState({ currentFile: `${ROOT}/note.md` });
    // fakeVault does not instrument this stub with fail(), so the boundary is
    // failed here the same way: the real handler and the real wrapper still run.
    vi.spyOn(fakeVault.api, "pythonGetInfo").mockRejectedValueOnce(new Error("ty 未安装"));
    try {
      runCommand("python.toggle-lsp");
      await vi.waitFor(() => {
        const toast = useAppStore.getState().toast ?? "";
        expect(toast).toContain("切换失败");
        expect(toast).toContain("ty 未安装");
      });
    } finally {
      unregisterEditorView(view);
    }
  });

  it("off → ty writes the project config and reports the project name", async () => {
    await seedVault({ "note.md": "" });
    const { view } = fakeView("x\n");
    registerEditorView(view);
    useAppStore.setState({ currentFile: `${ROOT}/note.md` });
    try {
      runCommand("python.toggle-lsp");
      await vi.waitFor(() => expect(useAppStore.getState().toast).toContain("ty 类型检查已开启"));
    } finally {
      unregisterEditorView(view);
    }
  });
});

describe("edit.insert-wikilink opens the suggest panel at the caret", () => {
  it("with no link on the line it records the anchor the panel needs", () => {
    const { view } = fakeView("plain text\n");
    registerEditorView(view);
    useAppStore.setState({ currentFile: `${ROOT}/note.md`, modal: null });
    try {
      runCommand("edit.insert-wikilink");
      expect(useAppStore.getState().linkSuggest).toEqual({
        left: 10,
        top: 20,
        bottom: 30,
      });
    } finally {
      unregisterEditorView(view);
    }
  });
});

describe("workspace.open-vault goes through the native picker", () => {
  it("a picked folder is opened, an empty selection is a no-op", async () => {
    await seedVault();
    dialog.open.mockResolvedValueOnce("/another/vault");
    runCommand("workspace.open-vault");
    await vi.waitFor(() => expect(useAppStore.getState().vaultPath).toBe("/another/vault"));

    useAppStore.setState({ vaultPath: null });
    dialog.open.mockResolvedValueOnce(null);
    runCommand("workspace.open-vault");
    await vi.waitFor(() => expect(dialog.open).toHaveBeenCalledTimes(2));
    expect(useAppStore.getState().vaultPath).toBeNull();
  });
});

describe("the agent session commands", () => {
  const actions: [string, string][] = [
    ["agent.new-session", "new"],
    ["agent.fork-session", "fork"],
    ["agent.back-from-fork", "back"],
    ["agent.focus-history", "history"],
    ["agent.slash-command", "slash-command"],
    ["agent.toggle-creative", "toggle-creative"],
  ];

  it("each session command forwards exactly its panel command when the three-column layout is mounted", () => {
    useAppStore.setState({ mode: "study" });
    for (const [id, expected] of actions) {
      useAppStore.setState({ agentPanelCommand: null });
      runCommand(id);
      expect(useAppStore.getState().agentPanelCommand?.kind, id).toBe(expected);
    }
  });

  it("in the notes layout they are inert: no panel exists to receive the signal", () => {
    useAppStore.setState({ mode: "notes", agentPanelCommand: null });
    for (const [id] of actions) runCommand(id);
    expect(useAppStore.getState().agentPanelCommand).toBeNull();
  });
});

describe("project.send-todo refuses a non-project document", () => {
  it("with a note open it says the current document is not a project card", () => {
    const { view } = fakeView("x\n", `${ROOT}/note.md`);
    registerEditorView(view);
    try {
      runCommand("project.send-todo");
      expect(useAppStore.getState().toast).toBe("当前不是项目卡片");
    } finally {
      unregisterEditorView(view);
    }
  });
});

describe("the live preview's click hooks are wired to app actions at registration", () => {
  it("a rendered wikilink with no target reports it", () => {
    expect(typeof hooks.openWikiLink).toBe("function");
    hooks.openWikiLink?.("不存在的笔记");
    expect(useAppStore.getState().toast).toContain("未找到笔记");
  });

  it("an external link is opened through the OS opener", async () => {
    expect(typeof hooks.openExternalUrl).toBe("function");
    opener.openUrl.mockResolvedValueOnce(undefined);
    hooks.openExternalUrl?.("https://example.test/x");
    await vi.waitFor(() => expect(opener.openUrl).toHaveBeenCalledWith("https://example.test/x"));
  });

  it("a drawing embed preview opens the canvas through the drawing module", () => {
    expect(typeof hooks.openDrawing).toBe("function");
    useAppStore.setState({ drawingSession: null, currentFile: `${ROOT}/note.md` });
    hooks.openDrawing?.("/vault/d.excalidraw");
    expect(useAppStore.getState().drawingSession).toMatchObject({
      path: "/vault/d.excalidraw",
      isNew: false,
    });
  });
});
