import { describe, expect, it, vi } from "vitest";

vi.mock("@/state/appStore", () => ({ useAppStore: { getState: () => ({}) } }));

import { reloadLazyDirs } from "./storeRuntime";
import type { CodeEntry } from "./types";
import type { CodeState } from "./storeTypes";

/**
 * After a fresh scan replaces the tree, the fold state survives but the lazy
 * levels loaded on expand do not: an expanded `node_modules` would render as
 * an empty folder until it is toggled twice. The reload re-reads exactly the
 * expanded lazy directories and nothing else.
 */

function state(expandedDirs: string[], entries: CodeEntry[]) {
  const loadTreeDir = vi.fn(async () => {});
  return {
    snapshot: {
      expandedDirs: new Set(expandedDirs),
      project: { tree: { entries, truncated: false } },
      loadTreeDir,
    } as unknown as CodeState,
    loadTreeDir,
  };
}

describe("reloading lazy rows after a rescan", () => {
  it("re-reads the expanded lazy directories only", () => {
    const { snapshot, loadTreeDir } = state(
      ["node_modules", "src", "gone"],
      [
        { path: "node_modules", name: "node_modules", isDir: true, size: 0, lazy: true },
        { path: "src", name: "src", isDir: true, size: 0 },
        { path: "README.md", name: "README.md", isDir: false, size: 3 },
      ],
    );

    reloadLazyDirs(() => snapshot);

    // A plain directory is already walked by the scan; a stale fold path has
    // no row any more. Neither is a disk read.
    expect(loadTreeDir).toHaveBeenCalledTimes(1);
    expect(loadTreeDir).toHaveBeenCalledWith("node_modules");
  });

  it("without a project there is nothing to reload", () => {
    const loadTreeDir = vi.fn(async () => {});
    const snapshot = {
      expandedDirs: new Set(["node_modules"]),
      project: null,
      loadTreeDir,
    } as unknown as CodeState;

    reloadLazyDirs(() => snapshot);

    expect(loadTreeDir).not.toHaveBeenCalled();
  });
});
