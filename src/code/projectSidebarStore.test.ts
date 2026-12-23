import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedSessionMeta } from "@/lib/tauri";
import type { LiveSessionOverlay, ProjectGroup, ProjectSessionItem } from "./projectGroups";

/**
 * The sidebar store's view state. The fold map is the one piece the user edits
 * directly, and it has one writer (this store) so the row's `aria-expanded`,
 * the section's toggle-all and the persisted copy cannot disagree.
 *
 * The session list has one writer too: the agent panel announces each record
 * write, and the store re-reads exactly the announced group.
 */

const storage = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
});

/** The disk the mocked home API exposes (the record directory of each project). */
const disk = vi.hoisted(() => ({
  sessions: new Map<string, unknown[]>(),
  /** A per-workdir promise the list waits on, to observe a refresh in flight. */
  gates: new Map<string, Promise<unknown[]>>(),
  /** Workdirs whose record list fails to read. */
  failing: new Set<string>(),
  reads: [] as string[],
  live: [] as unknown[],
  liveFails: false,
}));

const git = vi.hoisted(() => ({
  mainRepo: vi.fn(async (_root: string): Promise<string | null> => null),
  worktrees: vi.fn(async (_root: string): Promise<unknown[]> => []),
}));

vi.mock("@/lib/tauri", () => ({
  homeApi: {
    sessionsList: async (workdir: string) => {
      disk.reads.push(workdir);
      if (disk.failing.has(workdir)) throw new Error("EACCES");
      const gate = disk.gates.get(workdir);
      if (gate) return await gate;
      return disk.sessions.get(workdir) ?? [];
    },
  },
  remoteApi: {
    liveSessions: async () => {
      if (disk.liveFails) throw new Error("offline");
      return { sessions: disk.live };
    },
  },
}));

vi.mock("./api", () => ({
  codeApi: { gitMainRepo: git.mainRepo, worktreeList: git.worktrees },
}));

const { useProjectSidebarStore, visibleSessions } = await import("./projectSidebarStore");

const PINNED_KEY = "bnote-codeProjectsPinned";

beforeEach(() => {
  storage.clear();
  disk.sessions.clear();
  disk.gates.clear();
  disk.failing.clear();
  disk.reads.length = 0;
  disk.live.length = 0;
  disk.liveFails = false;
  git.mainRepo.mockReset();
  git.mainRepo.mockResolvedValue(null);
  git.worktrees.mockReset();
  git.worktrees.mockResolvedValue([]);
  useProjectSidebarStore.setState({
    expandedGroup: null,
    pinned: [],
    sessionsFocus: 0,
    groups: [],
    shown: {},
    activeSession: null,
    running: null,
    liveSessions: [],
    worktreeOpen: false,
    worktreeRoot: null,
    loading: false,
  });
});

const meta = (id: string, updatedAt: number): SavedSessionMeta => ({
  id,
  title: id,
  lastInput: id,
  parent: null,
  basedOn: null,
  forkAt: null,
  createdAt: updatedAt,
  updatedAt,
  bytes: 1,
});

const item = (id: string, updatedAt: number): ProjectSessionItem => ({
  id,
  title: id,
  lastInput: id,
  updatedAt,
  workdir: "/a",
  sourceName: "主仓库",
  isWorktree: false,
  running: false,
  attention: null,
  origin: "local",
});

const group = (path: string, sessions: ProjectSessionItem[]): ProjectGroup => ({
  key: path,
  name: path,
  isGit: false,
  root: path,
  checkouts: [{ path, name: path, branch: null, isMain: true }],
  sessions,
});

describe("expanding and folding a project folder", () => {
  it("opens one folder at a time (the accordion)", () => {
    useProjectSidebarStore.getState().expandGroup("/a");
    expect(useProjectSidebarStore.getState().expandedGroup).toBe("/a");
    useProjectSidebarStore.getState().expandGroup("/b");
    expect(useProjectSidebarStore.getState().expandedGroup).toBe("/b");
  });

  it("toggle folds the open folder, and opens another one", () => {
    useProjectSidebarStore.getState().toggleGroup("/a");
    expect(useProjectSidebarStore.getState().expandedGroup).toBe("/a");
    useProjectSidebarStore.getState().toggleGroup("/a");
    expect(useProjectSidebarStore.getState().expandedGroup).toBeNull();
    useProjectSidebarStore.getState().toggleGroup("/b");
    expect(useProjectSidebarStore.getState().expandedGroup).toBe("/b");
  });

  it("foldGroup closes only the folder it names", () => {
    useProjectSidebarStore.getState().expandGroup("/b");
    useProjectSidebarStore.getState().foldGroup("/a");
    expect(useProjectSidebarStore.getState().expandedGroup).toBe("/b");
    useProjectSidebarStore.getState().foldGroup("/b");
    expect(useProjectSidebarStore.getState().expandedGroup).toBeNull();
  });

  it("an already expanded folder is not a write", () => {
    const state = useProjectSidebarStore.getState();
    useProjectSidebarStore.getState().expandGroup("/a");
    expect(useProjectSidebarStore.getState()).not.toBe(state);
    const after = useProjectSidebarStore.getState();
    useProjectSidebarStore.getState().expandGroup("/a");
    expect(useProjectSidebarStore.getState()).toBe(after);
  });
});

describe("togglePin", () => {
  it("puts the newest pin first and persists the list", () => {
    useProjectSidebarStore.getState().togglePin("/a");
    useProjectSidebarStore.getState().togglePin("/b");
    expect(useProjectSidebarStore.getState().pinned).toEqual(["/b", "/a"]);
    expect(JSON.parse(storage.get(PINNED_KEY) ?? "[]")).toEqual(["/b", "/a"]);
  });

  it("pinning an already pinned project unpins it", () => {
    useProjectSidebarStore.getState().togglePin("/a");
    useProjectSidebarStore.getState().togglePin("/a");
    expect(useProjectSidebarStore.getState().pinned).toEqual([]);
    expect(storage.has(PINNED_KEY)).toBe(false);
  });

  it("a pinned project's folder cannot be folded", () => {
    useProjectSidebarStore.getState().togglePin("/a");
    useProjectSidebarStore.getState().toggleGroup("/a");
    expect(useProjectSidebarStore.getState().expandedGroup).toBeNull();
  });

  it("a project whose agent is running (or waiting) cannot be folded", () => {
    useProjectSidebarStore.setState({
      groups: [
        group("/a", [{ ...item("a1", 1), running: true }]),
        group("/b", [{ ...item("b1", 1), attention: "question" }]),
      ],
    });
    useProjectSidebarStore.getState().toggleGroup("/a");
    useProjectSidebarStore.getState().toggleGroup("/b");
    expect(useProjectSidebarStore.getState().expandedGroup).toBeNull();
    useProjectSidebarStore.getState().toggleGroup("/c");
    expect(useProjectSidebarStore.getState().expandedGroup).toBe("/c");
  });
});

describe("requestSessionsFocus", () => {
  it("bumps a one-shot request the sidebar consumes by seq", () => {
    useProjectSidebarStore.getState().requestSessionsFocus();
    expect(useProjectSidebarStore.getState().sessionsFocus).toBe(1);
    useProjectSidebarStore.getState().requestSessionsFocus();
    expect(useProjectSidebarStore.getState().sessionsFocus).toBe(2);
  });
});

describe("refreshGroup", () => {
  it("re-reads only the announced project and shows its new session first", async () => {
    const untouched = group("/b", [item("b1", 1)]);
    useProjectSidebarStore.setState({
      groups: [group("/a", [item("a1", 1)]), untouched],
    });
    disk.sessions.set("/a", [meta("a1", 1), meta("a2", 2)]);

    await useProjectSidebarStore.getState().refreshGroup("/a");

    expect(disk.reads).toEqual(["/a"]);
    const groups = useProjectSidebarStore.getState().groups;
    expect(groups[0].sessions.map((s) => s.id)).toEqual(["a2", "a1"]);
    // The other project is not replaced: a record write in one project is not
    // a full snapshot.
    expect(groups[1]).toBe(untouched);
  });

  it("an auxiliary session gets no row of its own", async () => {
    // It lives inside the session it was forked from (the header picker);
    // listed on its own it would duplicate that entry and take a visible slot.
    useProjectSidebarStore.setState({ groups: [group("/a", [])] });
    disk.sessions.set("/a", [
      meta("main", 1),
      { ...meta("fork", 3), parent: "main", basedOn: "基于这条消息" },
      { ...meta("legacy", 2), basedOn: "旧记录" },
    ]);

    await useProjectSidebarStore.getState().refreshGroup("/a");

    expect(useProjectSidebarStore.getState().groups[0].sessions.map((s) => s.id)).toEqual(["main"]);
  });

  it("ignores a workdir that is not in the list", async () => {
    useProjectSidebarStore.setState({ groups: [group("/a", [])] });
    await useProjectSidebarStore.getState().refreshGroup("/elsewhere");
    expect(disk.reads).toEqual([]);
  });

  it("overlays the backend's pending interaction on the row", async () => {
    useProjectSidebarStore.setState({
      groups: [group("/a", [item("asking", 1), item("approving", 2), item("idle", 3)])],
    });
    disk.live = [
      {
        liveId: "l1",
        transcriptId: "asking",
        projectId: "a",
        running: true,
        pendingPermission: 0,
        pendingQuestion: 1,
        origin: "local",
      },
      {
        liveId: "l2",
        transcriptId: "approving",
        projectId: "a",
        running: true,
        pendingPermission: 2,
        pendingQuestion: 0,
        origin: "local",
      },
    ];

    await useProjectSidebarStore.getState().refreshLive();

    const rows = useProjectSidebarStore.getState().groups[0].sessions;
    expect(rows.find((row) => row.id === "asking")).toMatchObject({
      running: true,
      attention: "question",
    });
    expect(rows.find((row) => row.id === "approving")).toMatchObject({
      running: true,
      attention: "permission",
    });
    expect(rows.find((row) => row.id === "idle")).toMatchObject({
      running: false,
      attention: null,
    });
    // The parked rows lead the list (a question above an approval).
    expect(rows.map((row) => row.id)).toEqual(["asking", "approving", "idle"]);
  });

  it("two queued reads of one group run in order", async () => {
    useProjectSidebarStore.setState({ groups: [group("/a", [])] });
    disk.sessions.set("/a", [meta("a1", 1)]);
    const first = useProjectSidebarStore.getState().refreshGroup("/a");
    const second = useProjectSidebarStore.getState().refreshGroup("/a");
    await Promise.all([first, second]);
    // Two reads, both after the other finished: the disk is read in order, and
    // the final list is the newest snapshot.
    expect(disk.reads).toEqual(["/a", "/a"]);
    expect(useProjectSidebarStore.getState().groups[0].sessions.map((s) => s.id)).toEqual(["a1"]);
  });
});

describe("a full refresh", () => {
  it("groups worktrees under their main repository and merges the checkouts' sessions", async () => {
    git.mainRepo.mockImplementation(async (root) =>
      root === "/repo" || root === "/linked" ? "/main" : null,
    );
    git.worktrees.mockResolvedValue([
      { path: "/linked", name: "linked", branch: "feat", isMain: false },
      { path: "/main", name: "main", branch: null, isMain: true },
    ]);
    disk.sessions.set("/main", [meta("m1", 1)]);
    disk.sessions.set("/linked", [meta("l1", 2)]);
    disk.sessions.set("/plain", [meta("p1", 3)]);

    await useProjectSidebarStore.getState().refresh(["/repo", "/linked", "/plain"]);

    const groups = useProjectSidebarStore.getState().groups;
    // The linked worktree folds into its main repository (one group), and the
    // non-git project keeps its own single-checkout shape.
    expect(groups.map((g) => g.key)).toEqual(["/main", "/plain"]);
    const main = groups[0];
    expect(main.isGit).toBe(true);
    expect(main.checkouts.map((c) => c.path)).toEqual(["/main", "/linked"]);
    expect(main.checkouts[0]?.isMain).toBe(true);
    expect(main.sessions.map((s) => s.id)).toEqual(["l1", "m1"]);
    expect(main.sessions.find((s) => s.id === "l1")).toMatchObject({
      workdir: "/linked",
      sourceName: "linked",
      isWorktree: true,
    });
    expect(main.sessions.find((s) => s.id === "m1")).toMatchObject({
      sourceName: "主仓库",
      isWorktree: false,
    });
    expect(groups[1]).toMatchObject({ key: "/plain", isGit: false, root: "/plain" });
    expect(groups[1]?.checkouts.map((c) => c.path)).toEqual(["/plain"]);
    expect(groups[1]?.sessions.map((s) => s.id)).toEqual(["p1"]);
    expect(useProjectSidebarStore.getState().loading).toBe(false);
  });

  it("a repository identity that cannot be read falls back to the project's own path", async () => {
    git.mainRepo.mockRejectedValue(new Error("ENOENT"));
    disk.sessions.set("/gone", [meta("g1", 1)]);

    await useProjectSidebarStore.getState().refresh(["/gone"]);

    const [only] = useProjectSidebarStore.getState().groups;
    expect(only).toMatchObject({ key: "/gone", isGit: false, root: "/gone" });
    expect(only?.checkouts).toEqual([{ path: "/gone", name: "gone", branch: null, isMain: true }]);
    expect(only?.sessions.map((s) => s.id)).toEqual(["g1"]);
  });

  it("a worktree list that cannot be read still leaves an openable single checkout", async () => {
    git.mainRepo.mockResolvedValue("/repo");
    git.worktrees.mockRejectedValue(new Error("not a repository"));

    await useProjectSidebarStore.getState().refresh(["/repo"]);

    const [only] = useProjectSidebarStore.getState().groups;
    expect(only?.isGit).toBe(true);
    expect(only?.checkouts).toEqual([{ path: "/repo", name: "repo", branch: null, isMain: true }]);
  });

  it("a failed record read leaves the project listed with no sessions", async () => {
    disk.failing.add("/a");

    await useProjectSidebarStore.getState().refresh(["/a"]);

    const [only] = useProjectSidebarStore.getState().groups;
    expect(only?.key).toBe("/a");
    expect(only?.sessions).toEqual([]);
  });

  it("keeps the row positions of a refresh: only a new project is inserted on top", async () => {
    useProjectSidebarStore.setState({ groups: [group("/a", []), group("/b", [])] });

    await useProjectSidebarStore.getState().refresh(["/b", "/a", "/c"]);

    // Opening a project rewrites the MRU order; the listed rows must not jump.
    expect(useProjectSidebarStore.getState().groups.map((g) => g.key)).toEqual(["/c", "/a", "/b"]);
  });

  it("a refresh queued behind another keeps loading until the newest snapshot lands", async () => {
    let releaseA!: (sessions: unknown[]) => void;
    disk.gates.set("/a", new Promise<unknown[]>((resolve) => (releaseA = resolve)));
    let releaseB!: (sessions: unknown[]) => void;
    disk.gates.set("/b", new Promise<unknown[]>((resolve) => (releaseB = resolve)));

    const first = useProjectSidebarStore.getState().refresh(["/a"]);
    const second = useProjectSidebarStore.getState().refresh(["/b"]);
    await vi.waitFor(() => expect(disk.reads).toContain("/a"));
    expect(useProjectSidebarStore.getState().loading).toBe(true);

    releaseA([]);
    await first;
    // The older snapshot finishing must not flash the empty state: generation
    // 1 is not the newest any more.
    expect(useProjectSidebarStore.getState().loading).toBe(true);

    await vi.waitFor(() => expect(disk.reads).toContain("/b"));
    releaseB([]);
    await second;
    expect(useProjectSidebarStore.getState().loading).toBe(false);
    expect(useProjectSidebarStore.getState().groups.map((g) => g.key)).toEqual(["/b"]);
  });

  it("a refresh that cannot read the live sessions still lists the disk snapshot", async () => {
    disk.liveFails = true;
    disk.sessions.set("/a", [meta("a1", 1)]);

    await useProjectSidebarStore.getState().refresh(["/a"]);

    expect(useProjectSidebarStore.getState().groups[0]?.sessions.map((s) => s.id)).toEqual(["a1"]);
  });
});

describe("how many sessions a group shows", () => {
  const many = (count: number) =>
    group(
      "/a",
      Array.from({ length: count }, (_, i) => item(`s${i}`, i)),
    );

  it("starts at the shared default limit and follows the per-group count", () => {
    const g = many(20);
    expect(visibleSessions(g, {}).map((s) => s.id)).toHaveLength(5);
    expect(visibleSessions(g, { "/a": 8 })).toHaveLength(8);
  });

  it("show more adds a step, clamps to the real list, and never shrinks it", () => {
    useProjectSidebarStore.setState({ groups: [many(20)], shown: {} });
    useProjectSidebarStore.getState().showMore("/a");
    expect(useProjectSidebarStore.getState().shown["/a"]).toBe(10);
    useProjectSidebarStore.getState().showMore("/a");
    expect(useProjectSidebarStore.getState().shown["/a"]).toBe(20);
    useProjectSidebarStore.getState().showMore("/a");
    expect(useProjectSidebarStore.getState().shown["/a"]).toBe(20);
  });

  it("a group with fewer rows is clamped instead of claiming rows it does not have", () => {
    useProjectSidebarStore.setState({ groups: [many(3)], shown: {} });
    useProjectSidebarStore.getState().showMore("/a");
    expect(useProjectSidebarStore.getState().shown["/a"]).toBe(3);
    expect(
      visibleSessions(
        useProjectSidebarStore.getState().groups[0]!,
        useProjectSidebarStore.getState().shown,
      ),
    ).toHaveLength(3);
  });

  it("a key without a group adds a step without inventing a row", () => {
    useProjectSidebarStore.setState({ groups: [], shown: {} });
    useProjectSidebarStore.getState().showMore("/missing");
    expect(useProjectSidebarStore.getState().shown["/missing"]).toBe(10);
  });

  it("show less returns the group to the default limit and leaves others alone", () => {
    useProjectSidebarStore.setState({ groups: [many(20)], shown: { "/a": 20, "/b": 15 } });
    useProjectSidebarStore.getState().showLess("/a");
    const state = useProjectSidebarStore.getState();
    expect(state.shown).toEqual({ "/b": 15 });
    expect(visibleSessions(state.groups[0]!, state.shown)).toHaveLength(5);
    // Collapsing an untouched group is a no-op (the state keeps its identity).
    useProjectSidebarStore.getState().showLess("/c");
    expect(useProjectSidebarStore.getState()).toBe(state);
  });
});

describe("the highlighted and streaming rows", () => {
  it("the active session is written once per workdir and id", () => {
    const store = useProjectSidebarStore.getState();
    store.setActiveSession("/a", "s1");
    expect(useProjectSidebarStore.getState().activeSession).toEqual({ workdir: "/a", id: "s1" });

    const after = useProjectSidebarStore.getState();
    after.setActiveSession("/a", "s1");
    expect(useProjectSidebarStore.getState()).toBe(after);

    // Clearing only applies to the session's own checkout: a stale clear of
    // another project must not wipe the highlight.
    after.setActiveSession("/b", null);
    expect(useProjectSidebarStore.getState()).toBe(after);

    after.setActiveSession("/a", null);
    expect(useProjectSidebarStore.getState().activeSession).toBeNull();
  });

  it("a streaming session leads its group without a disk read", () => {
    useProjectSidebarStore.setState({
      groups: [group("/a", [item("x", 3), item("y", 1)])],
    });
    useProjectSidebarStore.getState().setRunningSession({ workdir: "/a", id: "y" });
    expect(useProjectSidebarStore.getState().running).toEqual({ workdir: "/a", id: "y" });
    expect(useProjectSidebarStore.getState().groups[0]?.sessions.map((s) => s.id)).toEqual([
      "y",
      "x",
    ]);

    // The same session announced again is not a state write.
    const after = useProjectSidebarStore.getState();
    after.setRunningSession({ workdir: "/a", id: "y" });
    expect(useProjectSidebarStore.getState()).toBe(after);

    after.setRunningSession({ workdir: "/a", id: "x" });
    expect(useProjectSidebarStore.getState().groups[0]?.sessions.map((s) => s.id)).toEqual([
      "x",
      "y",
    ]);

    after.setRunningSession(null);
    expect(useProjectSidebarStore.getState().running).toBeNull();
    expect(useProjectSidebarStore.getState().groups[0]?.sessions.map((s) => s.id)).toEqual([
      "x",
      "y",
    ]);
  });

  it("a stopped stream falls back to the time order", () => {
    // The row carries no live flag of its own: the panel's `running` was the
    // only thing leading it, and clearing it restores the time order without
    // a disk read.
    useProjectSidebarStore.setState({
      running: { workdir: "/a", id: "y" },
      groups: [group("/a", [item("y", 1), item("x", 3)])],
    });
    expect(useProjectSidebarStore.getState().groups[0]?.sessions.map((s) => s.id)).toEqual([
      "y",
      "x",
    ]);
    useProjectSidebarStore.getState().setRunningSession(null);
    expect(useProjectSidebarStore.getState().groups[0]?.sessions.map((s) => s.id)).toEqual([
      "x",
      "y",
    ]);
  });

  it("a panel retracts only the mark it published", () => {
    const store = useProjectSidebarStore.getState();
    store.setRunningSession({ workdir: "/a", id: "y" });
    // A panel that went inactive or was disposed clears its own mark; it must
    // not erase the mark another (active) panel published in the meantime.
    store.clearRunningSession({ workdir: "/a", id: "x" });
    store.clearRunningSession({ workdir: "/b", id: "y" });
    expect(useProjectSidebarStore.getState().running).toEqual({ workdir: "/a", id: "y" });

    useProjectSidebarStore.getState().clearRunningSession({ workdir: "/a", id: "y" });
    expect(useProjectSidebarStore.getState().running).toBeNull();
  });

  it("a live-session read failure keeps the last overlay", async () => {
    const overlay: LiveSessionOverlay[] = [
      { transcriptId: "t1", running: true, attention: null, origin: "local" },
    ];
    useProjectSidebarStore.setState({
      liveSessions: overlay,
      groups: [group("/a", [item("t1", 1)])],
    });
    disk.liveFails = true;

    await useProjectSidebarStore.getState().refreshLive();

    expect(useProjectSidebarStore.getState().liveSessions).toBe(overlay);
    expect(useProjectSidebarStore.getState().groups[0]?.sessions[0]?.running).toBe(false);
  });
});

describe("the create-worktree dialog", () => {
  it("opens for the open project or a named repository, and closes cleanly", () => {
    useProjectSidebarStore.getState().openWorktreeModal();
    expect(useProjectSidebarStore.getState().worktreeOpen).toBe(true);
    expect(useProjectSidebarStore.getState().worktreeRoot).toBeNull();

    useProjectSidebarStore.getState().openWorktreeModal("/repo/other");
    expect(useProjectSidebarStore.getState().worktreeRoot).toBe("/repo/other");

    useProjectSidebarStore.getState().closeWorktreeModal();
    expect(useProjectSidebarStore.getState()).toMatchObject({
      worktreeOpen: false,
      worktreeRoot: null,
    });
  });
});
