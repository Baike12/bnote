/**
 * @vitest-environment jsdom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { FileTree } from "./FileTree";
import { codeCommandDefs } from "../commands";
import { useCodeStore } from "../store";
import type { CodeEntry, GitFileState, GitStatus } from "../types";

/**
 * The changed-files view of the tree is virtualized against the measured
 * viewport height. A tree that mounts while the project scan is still empty
 * renders `.code-tree-empty` first, so its scroll host appears on a later
 * render; the observer has to attach to that element or the list is stuck at
 * the overscan window (a dozen rows) and hides the rest of the change set.
 */

const entries: CodeEntry[] = Array.from({ length: 60 }, (_, i) => ({
  path: `file-${String(i).padStart(2, "0")}.ts`,
  name: `file-${String(i).padStart(2, "0")}.ts`,
  isDir: false,
  size: 10,
}));

const gitFiles: GitFileState[] = entries.map((entry) => ({
  path: entry.path,
  origPath: null,
  index: " ",
  worktree: "M",
  added: 1,
  removed: 1,
  stagedAdded: 0,
  stagedRemoved: 0,
}));

const git: GitStatus = {
  isRepo: true,
  root: "/repo",
  branch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  files: gitFiles,
};

function project(treeEntries: CodeEntry[]) {
  return {
    root: "/repo",
    name: "repo",
    isGit: true,
    gitRoot: "/repo",
    branch: "main",
    tree: { entries: treeEntries, truncated: false },
  };
}

const roots: Array<{ root: Root; host: HTMLDivElement }> = [];
let restoreClientHeight: (() => void) | null = null;

afterEach(async () => {
  for (const { root, host } of roots.splice(0)) {
    await act(async () => root.unmount());
    host.remove();
  }
  restoreClientHeight?.();
  restoreClientHeight = null;
  useCodeStore.setState({
    project: null,
    git: null,
    diffOpen: false,
    diffStaged: false,
    diffFile: null,
    treeFocus: null,
  });
});

describe("FileTree viewport measurement", () => {
  it("fills the viewport after the tree mounts empty and receives its changes", async () => {
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList?.contains("code-tree") ? 600 : 0;
      },
    });
    restoreClientHeight = () => {
      if (original) Object.defineProperty(HTMLElement.prototype, "clientHeight", original);
      else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    };

    useCodeStore.setState({ project: project([]), git: null, diffOpen: true });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.push({ root, host });
    await act(async () => {
      root.render(createElement(FileTree, { activePath: null, onOpen: () => {} }));
    });
    expect(host.querySelector(".code-tree")).toBeNull();

    await act(async () => {
      useCodeStore.setState({ project: project(entries), git });
    });

    const rendered = host.querySelectorAll(".code-tree-row").length;
    expect(rendered).toBeGreaterThan(12);
    expect(rendered).toBeLessThanOrEqual(entries.length);
  });
});

describe("FileTree focus request", () => {
  it("takes the keyboard when the request arrives together with the mount", async () => {
    // code.focus-tree on a closed tree sets treeOpen and the focus request in
    // one update: the tree mounts with the request pending while its scroll
    // host (a state ref) is still null on the first render.
    useCodeStore.setState({
      project: project(entries.slice(0, 2)),
      git: null,
      treeFocus: null,
    });
    useCodeStore.getState().requestTreeFocus(entries[0].path);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.push({ root, host });
    await act(async () => {
      root.render(createElement(FileTree, { activePath: entries[0].path, onOpen: () => {} }));
    });

    const tree = host.querySelector(".code-tree");
    expect(document.activeElement).toBe(tree);
    const focusedRow = () =>
      host.querySelector<HTMLElement>(".code-tree-row.is-focus")?.dataset.path;
    expect(focusedRow()).toBe(entries[0].path);

    await act(async () => {
      tree?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(tree);
    expect(focusedRow()).toBe(entries[1].path);
  });

  it("drops the request on an empty tree instead of saving it for a later mount", async () => {
    useCodeStore.setState({ project: project([]), git: null, treeFocus: null });
    useCodeStore.getState().requestTreeFocus(null);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.push({ root, host });
    await act(async () => {
      root.render(createElement(FileTree, { activePath: null, onOpen: () => {} }));
    });
    expect(useCodeStore.getState().treeFocus).toBeNull();
  });

  it("leaves the change list, so a clean worktree still has a tree to focus", async () => {
    // code.focus-tree with the diff pane open: the drawer lists changed files
    // only, and a clean (or still-loading) worktree has none — the request
    // would be dropped and the keyboard would stay in the previous column.
    const def = codeCommandDefs.find((command) => command.id === "code.focus-tree");
    expect(def).toBeDefined();
    useCodeStore.setState({
      project: project(entries.slice(0, 2)),
      git: null,
      diffOpen: true,
      treeFocus: null,
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    roots.push({ root, host });
    await act(async () => {
      root.render(createElement(FileTree, { activePath: null, onOpen: () => {} }));
    });
    expect(host.querySelector(".code-tree")).toBeNull();

    await act(async () => {
      def?.run();
    });

    expect(useCodeStore.getState().diffOpen).toBe(false);
    const tree = host.querySelector(".code-tree");
    expect(document.activeElement).toBe(tree);
    expect(host.querySelector<HTMLElement>(".code-tree-row.is-focus")?.dataset.path).toBe(
      entries[0].path,
    );
  });
});
