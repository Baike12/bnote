import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The language server and watcher events are pushed from Rust into the store.
 * Two rules are locked here:
 *
 *   - an event of a project that is no longer open is dropped (the old
 *     server keeps running until it is stopped, and its project-relative
 *     paths collide with the new project's);
 *   - a malformed payload never reaches the store (the problems panel and the
 *     linter index `range.start`, a range-less diagnostic used to crash the
 *     render).
 *
 * The subscription is application-scoped, so every handler must be able to
 * receive an event after any number of panel remounts; the teardown returned by
 * `installCodeEvents` is what a real unmount uses, and it has to unsubscribe.
 */

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  unlisten: vi.fn(),
  rescan: vi.fn(),
  openProject: vi.fn(),
  gitStatus: vi.fn(),
  lspStop: vi.fn(),
  toast: vi.fn(),
  setCodeProject: vi.fn(),
  refreshDiagnostics: vi.fn(),
  refreshLive: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, handler: (e: { payload: unknown }) => void) => {
    mocks.listeners.set(event, handler);
    return mocks.unlisten;
  },
}));

vi.mock("./api", () => ({
  codeApi: {
    webPreviewCloseAll: vi.fn(async () => {}),
    rescan: mocks.rescan,
    openProject: mocks.openProject,
    gitStatus: mocks.gitStatus,
    lspStop: mocks.lspStop,
  },
  termApi: { closeAll: vi.fn(async () => {}) },
}));

vi.mock("./editor/lsp", () => ({ refreshDiagnostics: mocks.refreshDiagnostics }));

vi.mock("./projectSidebarStore", () => ({
  useProjectSidebarStore: { getState: () => ({ refreshLive: mocks.refreshLive }) },
}));

vi.mock("@/state/appStore", () => ({
  useAppStore: {
    getState: () => ({ showToast: mocks.toast, setCodeProject: mocks.setCodeProject }),
  },
}));

import { installCodeEvents, subscribeTreeChanges, type TreeChange } from "./events";
import { useCodeStore } from "./store";
import type { CodeEntry } from "./types";

function info(root: string, entries: CodeEntry[] = []) {
  return {
    root,
    name: root.split("/").pop() ?? root,
    isGit: false,
    gitRoot: null,
    branch: null,
    tree: { entries, truncated: false },
  };
}

function emit(event: string, payload: unknown): void {
  const handler = mocks.listeners.get(event);
  expect(handler, `no handler for ${event}`).toBeDefined();
  handler?.({ payload });
}

beforeEach(async () => {
  mocks.listeners.clear();
  mocks.refreshDiagnostics.mockClear();
  mocks.rescan.mockReset();
  mocks.openProject.mockReset();
  mocks.gitStatus.mockReset();
  useCodeStore.setState({
    project: null,
    diagnostics: {},
    lspStates: {},
    lspLog: [],
    expandedDirs: new Set<string>(),
  });
  mocks.openProject.mockImplementation(async (root: string) => info(root));
  mocks.gitStatus.mockResolvedValue({
    isRepo: false,
    root: null,
    branch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    files: [],
  });
  mocks.rescan.mockImplementation(async (root: string) => info(root).tree);
});

describe("installing the subscriptions", () => {
  it("subscribes to every event channel and unsubscribes on teardown", async () => {
    const off = await installCodeEvents();
    expect([...mocks.listeners.keys()].sort()).toEqual([
      "agent-event",
      "code-git-changed",
      "code-git-status",
      "code-lsp-diagnostics",
      "code-lsp-log",
      "code-lsp-status",
      "code-tree-changed",
      "code-tree-scanned",
      "remote-event",
    ]);
    off();
    expect(mocks.unlisten).toHaveBeenCalledTimes(9);
  });
});

describe("a tree delta from the watcher", () => {
  it("is applied to the open project", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    useCodeStore.setState({
      project: {
        ...useCodeStore.getState().project!,
        tree: {
          entries: [{ path: "old.ts", name: "old.ts", isDir: false, size: 1 }],
          truncated: false,
        },
      },
    });
    await installCodeEvents();
    emit("code-tree-changed", {
      root: "/repo-a",
      reset: false,
      added: [{ path: "new.ts", name: "new.ts", isDir: false, size: 2 }],
      removed: ["old.ts"],
    });
    expect(useCodeStore.getState().project?.tree.entries).toEqual([
      { path: "new.ts", name: "new.ts", isDir: false, size: 2 },
    ]);
  });

  it("a lazy stub keeps its flag, so expanding it loads the level", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    emit("code-tree-changed", {
      root: "/repo-a",
      reset: false,
      added: [{ path: "node_modules", name: "node_modules", isDir: true, size: 0, lazy: true }],
      removed: [],
    });
    const entries = useCodeStore.getState().project?.tree.entries ?? [];
    expect(entries.find((e) => e.path === "node_modules")?.lazy).toBe(true);
  });

  it("a reset (the ignore rules moved) rescans instead of applying the delta", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    mocks.rescan.mockClear();
    emit("code-tree-changed", { root: "/repo-a", reset: true, added: [], removed: [] });
    expect(mocks.rescan).toHaveBeenCalledWith("/repo-a");
  });

  it("an event of another project is dropped", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    const before = useCodeStore.getState().project;
    await installCodeEvents();
    emit("code-tree-changed", {
      root: "/repo-b",
      reset: true,
      added: [{ path: "x.ts", name: "x.ts", isDir: false, size: 0 }],
      removed: [],
    });
    expect(useCodeStore.getState().project).toBe(before);
    expect(mocks.rescan).not.toHaveBeenCalled();
  });

  it("a malformed delta is dropped", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    const before = useCodeStore.getState().project;
    await installCodeEvents();
    emit("code-tree-changed", { root: "/repo-a", added: "nope", removed: 4 });
    expect(useCodeStore.getState().project).toBe(before);
  });
});

describe("the background scan of an opened project", () => {
  it("replaces the shallow tree with the full one", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    emit("code-tree-scanned", {
      root: "/repo-a",
      tree: {
        entries: [
          { path: "src", name: "src", isDir: true, size: 0 },
          { path: "src/a.ts", name: "a.ts", isDir: false, size: 4 },
        ],
        truncated: false,
      },
    });
    expect(useCodeStore.getState().project?.tree.entries.map((e) => e.path)).toEqual([
      "src",
      "src/a.ts",
    ]);
  });

  it("reports content changes to the preview listeners (and only for this project)", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    const seen: TreeChange[] = [];
    const off = subscribeTreeChanges((change) => seen.push(change));
    emit("code-tree-changed", {
      root: "/repo-a",
      reset: false,
      added: [],
      removed: [],
      changed: ["reports/a.html"],
    });
    expect(seen).toEqual([{ changed: ["reports/a.html"], removed: [], added: [] }]);
    // A flush that touched nothing the tree shows is not a preview change.
    emit("code-tree-changed", {
      root: "/repo-a",
      reset: false,
      added: [],
      removed: [],
      changed: [],
    });
    expect(seen).toHaveLength(1);
    // Another project's delta is dropped before the fan-out.
    emit("code-tree-changed", {
      root: "/repo-b",
      reset: false,
      added: [],
      removed: [],
      changed: ["x.html"],
    });
    expect(seen).toHaveLength(1);
    off();
    emit("code-tree-changed", {
      root: "/repo-a",
      reset: false,
      added: [],
      removed: [],
      changed: ["reports/b.html"],
    });
    expect(seen).toHaveLength(1);
  });

  it("is dropped when it belongs to another project", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    const before = useCodeStore.getState().project;
    await installCodeEvents();
    emit("code-tree-scanned", {
      root: "/repo-b",
      tree: { entries: [{ path: "x.ts", name: "x.ts", isDir: false, size: 1 }], truncated: false },
    });
    expect(useCodeStore.getState().project).toBe(before);
  });

  it("drops malformed entries instead of folding them into the tree", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    emit("code-tree-scanned", {
      root: "/repo-a",
      tree: {
        entries: [
          { path: "ok.ts", name: "ok.ts", isDir: false, size: 2 },
          { path: "bad.ts", name: "bad.ts", isDir: "no", size: 2 },
        ],
        truncated: true,
      },
    });
    expect(useCodeStore.getState().project?.tree.entries.map((e) => e.path)).toEqual(["ok.ts"]);
    expect(useCodeStore.getState().project?.tree.truncated).toBe(true);
  });
});

describe("the git status pushed after the scan", () => {
  it("lands in the store", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    emit("code-git-status", {
      root: "/repo-a",
      status: {
        isRepo: true,
        root: "/repo-a",
        branch: "main",
        upstream: "origin/main",
        ahead: 1,
        behind: 0,
        files: [
          {
            path: "a.ts",
            origPath: null,
            index: "M",
            worktree: "",
            added: 3,
            removed: 1,
            stagedAdded: 0,
            stagedRemoved: 0,
          },
        ],
      },
    });
    const status = useCodeStore.getState().git;
    expect(status?.branch).toBe("main");
    expect(status?.files.map((f) => f.path)).toEqual(["a.ts"]);
  });

  it("drops a malformed status and one of another project", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    useCodeStore.setState({ git: null });
    await installCodeEvents();
    emit("code-git-status", { root: "/repo-b", status: { isRepo: true, files: [] } });
    emit("code-git-status", { root: "/repo-a", status: { files: "nope" } });
    expect(useCodeStore.getState().git).toBeNull();
  });

  it("drops a file entry that is missing a field the row renders", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    emit("code-git-status", {
      root: "/repo-a",
      status: {
        isRepo: true,
        files: [
          {
            path: "ok.ts",
            origPath: null,
            index: "M",
            worktree: "",
            added: 1,
            removed: 0,
            stagedAdded: 0,
            stagedRemoved: 0,
          },
          // The staged counts are missing: the row would render NaN.
          { path: "bad.ts", index: "M", worktree: "", added: 1, removed: 0 },
        ],
      },
    });
    expect(useCodeStore.getState().git?.files.map((f) => f.path)).toEqual(["ok.ts"]);
  });
});

describe("a repository state change from the watcher", () => {
  // A commit or a checkout moves `.git`, which the tree ignores: the tree
  // watcher reports nothing for it, so without this signal the change list
  // stayed on the pre-commit status until the refresh button was pressed.
  it("re-reads the git status of the open project", async () => {
    vi.useFakeTimers();
    try {
      await useCodeStore.getState().openProject("/repo-a");
      await installCodeEvents();
      mocks.gitStatus.mockClear();
      emit("code-git-changed", { root: "/repo-a" });
      expect(mocks.gitStatus).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(50);
      expect(mocks.gitStatus).toHaveBeenCalledTimes(1);
      expect(mocks.gitStatus).toHaveBeenCalledWith("/repo-a");
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a change of another project and a malformed payload", async () => {
    vi.useFakeTimers();
    try {
      await useCodeStore.getState().openProject("/repo-a");
      await installCodeEvents();
      mocks.gitStatus.mockClear();
      emit("code-git-changed", { root: "/repo-b" });
      emit("code-git-changed", null);
      emit("code-git-changed", { root: "/repo-a", files: [] });
      await vi.advanceTimersByTimeAsync(50);
      // The well-formed one for this project is the only one that reads.
      expect(mocks.gitStatus).toHaveBeenCalledTimes(1);
      expect(mocks.gitStatus).toHaveBeenCalledWith("/repo-a");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a diagnostics push", () => {
  const diagnostic = {
    range: { start: { line: 2, character: 4 }, end: { line: 2, character: 8 } },
    severity: 1,
    message: "boom",
  };

  it("lands in the store keyed by path", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    emit("code-lsp-diagnostics", { root: "/repo-a", path: "src/a.ts", diagnostics: [diagnostic] });
    expect(useCodeStore.getState().diagnostics["src/a.ts"]).toEqual([
      {
        range: { start: { line: 2, character: 4 }, end: { line: 2, character: 8 } },
        severity: 1,
        code: null,
        source: null,
        message: "boom",
      },
    ]);
  });

  it("a malformed element is dropped, the valid ones stay", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    emit("code-lsp-diagnostics", {
      root: "/repo-a",
      path: "src/a.ts",
      diagnostics: [diagnostic, { message: "no range" }, null],
    });
    expect(useCodeStore.getState().diagnostics["src/a.ts"]).toHaveLength(1);
  });

  it("a non-array diagnostics field clears the file instead of keeping a ghost", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    useCodeStore.getState().setDiagnostics("src/a.ts", [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        severity: 1,
        code: null,
        source: null,
        message: "old",
      },
    ]);
    await installCodeEvents();
    emit("code-lsp-diagnostics", { root: "/repo-a", path: "src/a.ts", diagnostics: "nope" });
    expect(useCodeStore.getState().diagnostics["src/a.ts"]).toEqual([]);
  });

  it("a payload without a path is dropped", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    emit("code-lsp-diagnostics", { root: "/repo-a", diagnostics: [diagnostic] });
    expect(useCodeStore.getState().diagnostics).toEqual({});
  });

  it("a push from another project is dropped", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    emit("code-lsp-diagnostics", { root: "/repo-b", path: "src/a.ts", diagnostics: [diagnostic] });
    expect(useCodeStore.getState().diagnostics).toEqual({});
  });
});

describe("a status push", () => {
  it("is keyed by language", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    emit("code-lsp-status", { root: "/repo-a", language: "typescript", state: "running" });
    expect(useCodeStore.getState().lspStates).toEqual({ typescript: "running" });
  });

  it("a missing state is recorded as unknown instead of staying silent", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    emit("code-lsp-status", { root: "/repo-a", language: "rust" });
    expect(useCodeStore.getState().lspStates.rust).toBe("unknown");
  });

  it("a payload without a language is dropped", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    emit("code-lsp-status", { root: "/repo-a", state: "running" });
    expect(useCodeStore.getState().lspStates).toEqual({});
  });
});

describe("a log push", () => {
  it("keeps language, level and message", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    emit("code-lsp-log", {
      root: "/repo-a",
      language: "python",
      level: 1,
      message: "cannot start ty",
    });
    expect(useCodeStore.getState().lspLog).toEqual([
      { language: "python", level: 1, message: "cannot start ty" },
    ]);
  });

  it("fills the defaults for a partial payload instead of writing undefined", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    emit("code-lsp-log", { root: "/repo-a" });
    expect(useCodeStore.getState().lspLog).toEqual([{ language: "?", level: 3, message: "" }]);
  });

  it("a log from another project is dropped", async () => {
    await useCodeStore.getState().openProject("/repo-a");
    await installCodeEvents();
    emit("code-lsp-log", { root: "/repo-b", language: "python", level: 1, message: "x" });
    expect(useCodeStore.getState().lspLog).toEqual([]);
  });
});

describe("a subscription that cannot be installed", () => {
  it("outside Tauri (the browser harness) installing still resolves and drops nothing later", async () => {
    // `listen` rejects when there is no event source at all: the installer has
    // to swallow it and still return a teardown, otherwise the pane would fail
    // to mount in the browser harness.
    const listenMock = vi.fn(async () => Promise.reject(new Error("no tauri")));
    vi.resetModules();
    vi.doMock("@tauri-apps/api/event", () => ({ listen: listenMock }));
    const { installCodeEvents: install } = await import("./events");
    const off = await install();
    expect(listenMock).toHaveBeenCalledTimes(9);
    expect(typeof off).toBe("function");
    expect(() => off()).not.toThrow();
    vi.doUnmock("@tauri-apps/api/event");
    vi.resetModules();
  });
});

describe("turn boundaries refresh the sidebar's live overlay", () => {
  /** The events module uses `window.setTimeout`; the unit project has no window. */
  function stubWindowTimers(): void {
    vi.stubGlobal("window", {
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    });
  }

  /**
   * The backend's `agent-event` payload is the `{ sessionId, event }` envelope
   * (agent/session/send.rs `emit`). The test used to emit the bare event, which
   * is why the handler narrowed the wrong field and the subscription never
   * fired: a turn that ended while the sidebar was unmounted kept its spinner.
   */
  const turn = (eventType: string) => ({ sessionId: "s1", event: { type: eventType } });

  it("coalesces turn events into one debounced live read, ignoring other event types", async () => {
    vi.useFakeTimers();
    stubWindowTimers();
    try {
      await installCodeEvents();
      mocks.refreshLive.mockClear();

      emit("agent-event", turn("turn_start"));
      emit("agent-event", turn("turn_end"));
      emit("agent-event", turn("origin_changed"));
      emit("agent-event", turn("message"));
      // The bare event (no envelope) is not a payload the backend ever sends.
      emit("agent-event", { type: "turn_end" });
      emit("remote-event", { type: "status", status: "online" });
      emit("remote-event", { type: "status", status: "offline" });
      emit("remote-event", { type: "log" });

      expect(mocks.refreshLive).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(299);
      expect(mocks.refreshLive).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      // One read for the whole burst: the registry flip is read once after the
      // turn settles, not once per event.
      expect(mocks.refreshLive).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("a later turn boundary starts a new read after the first one ran", async () => {
    vi.useFakeTimers();
    stubWindowTimers();
    try {
      await installCodeEvents();
      mocks.refreshLive.mockClear();

      emit("remote-event", { type: "status", status: "online" });
      await vi.advanceTimersByTimeAsync(300);
      expect(mocks.refreshLive).toHaveBeenCalledTimes(1);

      emit("agent-event", turn("turn_end"));
      await vi.advanceTimersByTimeAsync(300);
      expect(mocks.refreshLive).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("regaining focus reconciles the overlay after a missed terminal event", async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, () => void>();
    vi.stubGlobal("window", {
      setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
      clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      addEventListener: (name: string, fn: () => void) => void listeners.set(name, fn),
      removeEventListener: (name: string) => void listeners.delete(name),
    });
    try {
      await installCodeEvents();
      mocks.refreshLive.mockClear();

      listeners.get("focus")?.();
      await vi.advanceTimersByTimeAsync(300);
      expect(mocks.refreshLive).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
