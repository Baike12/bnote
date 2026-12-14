import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The web pane's store transitions. The list rules are locked in
 * `webTabs.test.ts`; here the store's side effects are: which native view a
 * close asks for, the cap's toast, and the project switch clearing every tab
 * (the views belong to the project, not to the window).
 */

const mocks = vi.hoisted(() => ({
  close: vi.fn(async () => {}),
  closeAll: vi.fn(async () => {}),
  toast: vi.fn(),
  openProject: vi.fn(async (root: string) => ({
    root,
    name: root.split("/").pop() ?? root,
    isGit: false,
    gitRoot: null,
    branch: null,
    tree: { entries: [], truncated: false },
  })),
  gitStatus: vi.fn(async () => ({
    isRepo: false,
    root: null,
    branch: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    files: [],
  })),
  lspStop: vi.fn(async () => {}),
  rescan: vi.fn(async () => ({ entries: [], truncated: false })),
}));

vi.mock("./api", () => ({
  codeApi: {
    webPreviewClose: mocks.close,
    webPreviewCloseAll: mocks.closeAll,
    openProject: mocks.openProject,
    gitStatus: mocks.gitStatus,
    lspStop: mocks.lspStop,
    rescan: mocks.rescan,
  },
  termApi: { closeAll: vi.fn(async () => {}) },
}));

vi.mock("@/state/appStore", () => ({
  useAppStore: {
    getState: () => ({
      showToast: mocks.toast,
      setCodeProject: vi.fn(),
    }),
  },
}));

vi.mock("./projectSidebarStore", () => ({
  useProjectSidebarStore: { getState: () => ({ refreshLive: vi.fn() }) },
}));

import { useCodeStore } from "./store";
import { MAX_WEB_TABS, webTabLabel } from "./webTabs";

beforeEach(() => {
  useCodeStore.setState({
    webPane: false,
    webTabs: [],
    activeWebTabId: null,
    webAddressFocus: 0,
  });
  mocks.close.mockClear();
  mocks.closeAll.mockClear();
  mocks.toast.mockClear();
});

describe("the web pane's store", () => {
  it("a new tab is blank, active, and asks the address bar for the keyboard", () => {
    useCodeStore.getState().newWebTab();
    const state = useCodeStore.getState();
    expect(state.webPane).toBe(true);
    expect(state.webTabs).toHaveLength(1);
    expect(state.webTabs[0].url).toBe("");
    expect(state.activeWebTabId).toBe(state.webTabs[0].id);
    expect(state.webAddressFocus).toBe(1);
  });

  it("opening a URL creates a tab once; the second open focuses it", () => {
    useCodeStore.getState().openWebTab("https://example.com/a");
    const id = useCodeStore.getState().activeWebTabId;
    useCodeStore.getState().openWebTab("https://example.com/b");
    useCodeStore.getState().openWebTab("https://example.com/a");
    const state = useCodeStore.getState();
    expect(state.webTabs.map((tab) => tab.url)).toEqual([
      "https://example.com/a",
      "https://example.com/b",
    ]);
    expect(state.activeWebTabId).toBe(id);
  });

  it("the cap refuses a new tab with a toast, and the ninth tab is not created", () => {
    for (let i = 0; i < MAX_WEB_TABS; i += 1) {
      useCodeStore.getState().newWebTab();
    }
    expect(useCodeStore.getState().webTabs).toHaveLength(MAX_WEB_TABS);
    const opened = useCodeStore.getState().openWebTab("https://example.com/x");
    expect(opened).toBeNull();
    expect(mocks.toast).toHaveBeenCalledTimes(1);
  });

  it("closing a tab closes exactly that native view and moves the selection", () => {
    useCodeStore.getState().openWebTab("https://a");
    useCodeStore.getState().openWebTab("https://b");
    const [first, second] = useCodeStore.getState().webTabs;
    useCodeStore.getState().closeWebTab(second.id);
    expect(mocks.close).toHaveBeenCalledWith(webTabLabel(second.id));
    expect(useCodeStore.getState().activeWebTabId).toBe(first.id);
    expect(useCodeStore.getState().webTabs).toHaveLength(1);
  });

  it("closing the last tab returns to the code pane", () => {
    useCodeStore.getState().openWebTab("https://a");
    const id = useCodeStore.getState().activeWebTabId!;
    useCodeStore.getState().closeWebTab(id);
    expect(useCodeStore.getState().webPane).toBe(false);
    expect(useCodeStore.getState().webTabs).toEqual([]);
  });

  it("the toggle reveals the browser and puts it away again", () => {
    useCodeStore.getState().toggleWebPane();
    expect(useCodeStore.getState().webPane).toBe(true);
    useCodeStore.getState().toggleWebPane();
    expect(useCodeStore.getState().webPane).toBe(false);
    // Re-opening keeps the tab it had.
    useCodeStore.getState().toggleWebPane();
    expect(useCodeStore.getState().webTabs).toHaveLength(1);
  });

  it("an unknown tab id cannot become active", () => {
    useCodeStore.getState().newWebTab();
    const before = useCodeStore.getState().activeWebTabId;
    useCodeStore.getState().activateWebTab(999);
    expect(useCodeStore.getState().activeWebTabId).toBe(before);
  });

  it("opening another project closes every native view and clears the tabs", async () => {
    useCodeStore.getState().openWebTab("https://a");
    await useCodeStore.getState().openProject("/repo-b");
    expect(mocks.closeAll).toHaveBeenCalled();
    expect(useCodeStore.getState().webTabs).toEqual([]);
    expect(useCodeStore.getState().webPane).toBe(false);
  });
});
