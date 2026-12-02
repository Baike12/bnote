import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./commands", () => ({ openProjectAt: vi.fn() }));
vi.mock("./sessionRequest", () => ({
  requestRemoteAttach: vi.fn(),
  requestSessionRestore: vi.fn(),
  setPendingCodeSession: vi.fn(),
  setPendingRemoteAttach: vi.fn(),
  takePendingCodeSession: vi.fn(),
  takePendingRemoteAttach: vi.fn(),
}));

import { openProjectAt } from "./commands";
import {
  requestRemoteAttach,
  requestSessionRestore,
  setPendingCodeSession,
  setPendingRemoteAttach,
  takePendingCodeSession,
  takePendingRemoteAttach,
} from "./sessionRequest";
import { openSavedSession } from "./openSession";
import { useCodeStore } from "./store";
import { useAppStore } from "@/state/appStore";
import type { CodeProjectInfo } from "./types";

function project(root: string): CodeProjectInfo {
  return {
    root,
    name: "a",
    isGit: false,
    gitRoot: null,
    branch: null,
    tree: { entries: [], truncated: false },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  useCodeStore.setState({ project: null });
  useAppStore.setState({ showToast: vi.fn() });
});

describe("openSavedSession", () => {
  it("restores a local session of the open project without touching the project", async () => {
    useCodeStore.setState({ project: project("/repo/a") });
    await expect(openSavedSession({ id: "s1", workdir: "/repo/a", origin: "local" })).resolves.toBe(
      true,
    );
    expect(requestSessionRestore).toHaveBeenCalledWith("s1");
    expect(openProjectAt).not.toHaveBeenCalled();
  });

  it("attaches to a phone-driven session of the open project", async () => {
    useCodeStore.setState({ project: project("/repo/a") });
    await openSavedSession({ id: "s1", workdir: "/repo/a", origin: "remote" });
    expect(requestRemoteAttach).toHaveBeenCalledWith("s1");
    expect(openProjectAt).not.toHaveBeenCalled();
  });

  it("marks the pick and opens the other checkout first", async () => {
    vi.mocked(openProjectAt).mockResolvedValue(true);
    await expect(openSavedSession({ id: "s1", workdir: "/repo/b", origin: "local" })).resolves.toBe(
      true,
    );
    expect(setPendingCodeSession).toHaveBeenCalledWith("/repo/b", "s1");
    expect(openProjectAt).toHaveBeenCalledWith("/repo/b");
    expect(takePendingCodeSession).not.toHaveBeenCalled();
  });

  it("drops the pick and reports a checkout that did not open", async () => {
    vi.mocked(openProjectAt).mockResolvedValue(false);
    await expect(openSavedSession({ id: "s1", workdir: "/repo/b", origin: "local" })).resolves.toBe(
      false,
    );
    expect(takePendingCodeSession).toHaveBeenCalledWith("/repo/b");
    expect(useAppStore.getState().showToast).toHaveBeenCalledWith("会话所在的项目未能打开");
  });

  it("routes a remote session in another checkout through the attach pick", async () => {
    vi.mocked(openProjectAt).mockResolvedValue(true);
    await openSavedSession({ id: "s1", workdir: "/repo/b", origin: "remote" });
    expect(setPendingRemoteAttach).toHaveBeenCalledWith("/repo/b", "s1");
    expect(setPendingCodeSession).not.toHaveBeenCalled();
    expect(openProjectAt).toHaveBeenCalledWith("/repo/b");
    expect(takePendingRemoteAttach).not.toHaveBeenCalled();
  });

  it("drops a remote pick whose checkout did not open", async () => {
    vi.mocked(openProjectAt).mockResolvedValue(false);
    await openSavedSession({ id: "s1", workdir: "/repo/b", origin: "remote" });
    expect(takePendingRemoteAttach).toHaveBeenCalledWith("/repo/b");
    expect(useAppStore.getState().showToast).toHaveBeenCalledWith("会话所在的项目未能打开");
  });
});
