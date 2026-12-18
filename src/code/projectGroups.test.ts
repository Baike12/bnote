import { describe, expect, it } from "vitest";
import {
  checkoutsOf,
  foldLeavingGroup,
  groupHasActivity,
  groupOpen,
  GROUP_SESSION_LIMIT,
  groupRecentProjects,
  isAuxiliarySession,
  isDirtyRefusal,
  liveOverlayFor,
  mergeGroupSessions,
  orderPinnedGroups,
  parsePinned,
  previousSessionAfter,
  projectRowIntent,
  randomWorktreeName,
  relativeTime,
  sessionMatches,
  stabilizeGroupOrder,
  validWorktreeName,
  worktreePathFor,
  worktreesDirFor,
  type ProjectCheckout,
  type ProjectSessionItem,
} from "./projectGroups";
import type { SavedSessionMeta } from "@/lib/tauri";
import type { WorktreeInfo } from "./types";

function session(
  id: string,
  updatedAt: number,
  title = id,
  lastInput: string | null = title,
): SavedSessionMeta {
  return {
    id,
    title,
    lastInput,
    parent: null,
    basedOn: null,
    forkAt: null,
    createdAt: updatedAt - 1000,
    updatedAt,
    bytes: 10,
  };
}

function worktree(path: string, isMain: boolean, branch: string | null): WorktreeInfo {
  return {
    path,
    name: path.split("/").pop() ?? path,
    branch,
    isMain,
    isDetached: branch === null,
  };
}

describe("groupRecentProjects", () => {
  it("groups a linked worktree under its main repository", () => {
    const groups = groupRecentProjects([
      { root: "/repos/worktrees/demo/fix", mainRepo: "/repos/demo" },
      { root: "/repos/demo", mainRepo: "/repos/demo" },
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe("/repos/demo");
    expect(groups[0].name).toBe("demo");
    expect(groups[0].root).toBe("/repos/demo");
    expect(groups[0].isGit).toBe(true);
  });

  it("keeps the first (most recent) position and drops duplicates", () => {
    const groups = groupRecentProjects([
      { root: "/a/one", mainRepo: null },
      { root: "/a/two", mainRepo: null },
      { root: "/a/one", mainRepo: null },
    ]);
    expect(groups.map((g) => g.key)).toEqual(["/a/one", "/a/two"]);
  });

  it("a non-repository groups by its own path", () => {
    const groups = groupRecentProjects([{ root: "/tmp/notes", mainRepo: null }]);
    expect(groups[0]).toMatchObject({ key: "/tmp/notes", name: "notes", isGit: false });
  });
});

describe("checkoutsOf", () => {
  it("puts the main worktree first", () => {
    const checkouts = checkoutsOf([
      worktree("/repos/worktrees/demo/fix", false, "fix"),
      worktree("/repos/demo", true, "main"),
    ]);
    expect(checkouts.map((c) => c.path)).toEqual(["/repos/demo", "/repos/worktrees/demo/fix"]);
    expect(checkouts[0].isMain).toBe(true);
  });
});

describe("mergeGroupSessions", () => {
  const checkouts: ProjectCheckout[] = [
    { path: "/repos/demo", name: "demo", branch: "main", isMain: true },
    { path: "/repos/worktrees/demo/fix", name: "fix", branch: "fix", isMain: false },
  ];

  it("merges the checkouts newest first and badges the worktree rows", () => {
    const items = mergeGroupSessions(checkouts, [
      { workdir: "/repos/demo", sessions: [session("main-1", 100)] },
      { workdir: "/repos/worktrees/demo/fix", sessions: [session("wt-1", 300)] },
    ]);
    expect(items.map((i) => i.id)).toEqual(["wt-1", "main-1"]);
    expect(items[0]).toMatchObject({
      sourceName: "fix",
      isWorktree: true,
      workdir: "/repos/worktrees/demo/fix",
    });
    expect(items[1]).toMatchObject({ sourceName: "主仓库", isWorktree: false });
  });

  it("carries the last user input per row and leaves it empty when the record has none", () => {
    const items = mergeGroupSessions(checkouts, [
      {
        workdir: "/repos/demo",
        sessions: [
          session("with-input", 200, "标题", "最后一次输入"),
          session("no-input", 100, "旧记录", null),
        ],
      },
    ]);
    expect(items[0].lastInput).toBe("最后一次输入");
    expect(items[1].lastInput).toBe("");
  });

  it("ignores batches of checkouts outside the group", () => {
    const items = mergeGroupSessions(checkouts, [
      { workdir: "/repos/other", sessions: [session("x", 999)] },
    ]);
    expect(items).toEqual([]);
  });

  it("applies the limit after sorting, not per batch", () => {
    const items = mergeGroupSessions(
      checkouts,
      [
        { workdir: "/repos/demo", sessions: [session("a", 1), session("b", 3)] },
        { workdir: "/repos/worktrees/demo/fix", sessions: [session("c", 2), session("d", 4)] },
      ],
      2,
    );
    expect(items.map((i) => i.id)).toEqual(["d", "b"]);
  });

  it("the default limit matches the sidebar constant", () => {
    const many = Array.from({ length: GROUP_SESSION_LIMIT + 5 }, (_, i) => session(`s${i}`, i));
    const items = mergeGroupSessions(checkouts, [{ workdir: "/repos/demo", sessions: many }]);
    expect(items).toHaveLength(GROUP_SESSION_LIMIT);
  });

  it("puts the streaming session first even when a newer record outranks it", () => {
    const batches = [
      {
        workdir: "/repos/demo",
        sessions: [session("older", 100), session("newer", 300)],
      },
    ];
    const items = mergeGroupSessions(checkouts, batches, 0, {
      workdir: "/repos/demo",
      id: "older",
    });
    expect(items.map((i) => i.id)).toEqual(["older", "newer"]);
  });

  it("applies the running-first order before the limit", () => {
    const many = Array.from({ length: 6 }, (_, i) => session(`s${i}`, i));
    const items = mergeGroupSessions(checkouts, [{ workdir: "/repos/demo", sessions: many }], 2, {
      workdir: "/repos/demo",
      id: "s0",
    });
    expect(items.map((i) => i.id)).toEqual(["s0", "s5"]);
  });

  it("carries the backend's pending interaction onto its row", () => {
    const items = mergeGroupSessions(
      checkouts,
      [
        {
          workdir: "/repos/demo",
          sessions: [session("idle", 100), session("asking", 200), session("approving", 300)],
        },
      ],
      0,
      null,
      [
        { transcriptId: "asking", running: true, attention: "question", origin: "local" },
        { transcriptId: "approving", running: true, attention: "permission", origin: "local" },
      ],
    );
    expect(items[0]).toMatchObject({ id: "asking", attention: "question", running: true });
    expect(items[1]).toMatchObject({ id: "approving", attention: "permission" });
    expect(items[2]).toMatchObject({ id: "idle", attention: null });
  });

  it("merges two live sessions of the same record instead of taking the first", () => {
    // A restore opens a second executor for the same record while the old one
    // is still registered: the busy one and its question must win.
    const overlay = liveOverlayFor(
      [
        { transcriptId: "s", running: false, attention: null, origin: "local" },
        { transcriptId: "s", running: true, attention: "permission", origin: "local" },
        { transcriptId: "s", running: false, attention: "question", origin: "remote" },
      ],
      "s",
    );
    expect(overlay).toEqual({
      transcriptId: "s",
      running: true,
      attention: "question",
      origin: "remote",
    });
    expect(liveOverlayFor([], "s")).toBeUndefined();
  });

  it("sorts a parked answer above the streaming row and idle rows", () => {
    const items = mergeGroupSessions(
      checkouts,
      [
        {
          workdir: "/repos/demo",
          sessions: [session("idle-new", 900), session("asking", 100), session("running", 50)],
        },
      ],
      0,
      { workdir: "/repos/demo", id: "running" },
      [{ transcriptId: "asking", running: true, attention: "permission", origin: "local" }],
    );
    expect(items.map((i) => i.id)).toEqual(["asking", "running", "idle-new"]);
  });
});

describe("stabilizeGroupOrder", () => {
  it("keeps a listed project where it was when the recent order changes", () => {
    const previous = [{ key: "/a" }, { key: "/b" }, { key: "/c" }];
    const next = [{ key: "/c" }, { key: "/a" }, { key: "/b" }];
    expect(stabilizeGroupOrder(previous, next).map((g) => g.key)).toEqual(["/a", "/b", "/c"]);
  });

  it("inserts a project seen for the first time on top", () => {
    const previous = [{ key: "/a" }, { key: "/b" }];
    const next = [{ key: "/d" }, { key: "/b" }, { key: "/a" }];
    expect(stabilizeGroupOrder(previous, next).map((g) => g.key)).toEqual(["/d", "/a", "/b"]);
  });

  it("drops a project that left the recent list", () => {
    const previous = [{ key: "/a" }, { key: "/b" }];
    expect(stabilizeGroupOrder(previous, [{ key: "/b" }]).map((g) => g.key)).toEqual(["/b"]);
  });

  it("the first snapshot keeps the recent order", () => {
    const next = [{ key: "/a" }, { key: "/b" }];
    expect(stabilizeGroupOrder([], next).map((g) => g.key)).toEqual(["/a", "/b"]);
  });
});

describe("projectRowIntent", () => {
  const group = {
    root: "/repos/demo",
    checkouts: [
      { path: "/repos/demo", name: "demo", branch: "main", isMain: true },
      { path: "/repos/worktrees/demo/fix", name: "fix", branch: "fix", isMain: false },
    ],
  };

  it("the group holding the open project folds, from any of its checkouts", () => {
    expect(projectRowIntent(group, "/repos/demo")).toEqual({ kind: "fold" });
    expect(projectRowIntent(group, "/repos/worktrees/demo/fix")).toEqual({ kind: "fold" });
  });

  it("another group opens its canonical checkout, not a worktree", () => {
    expect(projectRowIntent(group, "/repos/other")).toEqual({ kind: "open", root: "/repos/demo" });
    expect(projectRowIntent(group, null)).toEqual({ kind: "open", root: "/repos/demo" });
  });
});

describe("worktree paths", () => {
  it("lands in the sibling worktrees/<project> directory", () => {
    expect(worktreesDirFor("/Users/a/CodeRepo/demo")).toBe("/Users/a/CodeRepo/worktrees/demo");
    expect(worktreePathFor("/Users/a/CodeRepo/demo", "calm-river")).toBe(
      "/Users/a/CodeRepo/worktrees/demo/calm-river",
    );
  });

  it("handles a root-level repository and trailing slashes", () => {
    expect(worktreesDirFor("/demo/")).toBe("/worktrees/demo");
    expect(worktreePathFor("/demo", "x")).toBe("/worktrees/demo/x");
  });
});

describe("randomWorktreeName", () => {
  it("avoids names already taken by the group's checkouts", () => {
    // Pinned sequence: calm-river, calm-river, bright-harbor.
    const rolls = [0, 0, 0.1, 8 / 16];
    let index = 0;
    const random = () => rolls[Math.min(index++, rolls.length - 1)];
    const name = randomWorktreeName(["calm-river"], random);
    expect(name).not.toBe("calm-river");
    expect(name).toMatch(/^[a-z]+-[a-z]+$/);
  });

  it("falls back to a numbered name when every roll collides", () => {
    const name = randomWorktreeName(["calm-river", "worktree-1"], () => 0);
    expect(name).toBe("worktree-2");
  });
});

describe("validWorktreeName", () => {
  it("accepts a plain segment", () => {
    expect(validWorktreeName("fix-auth")).toBe(true);
  });

  it("rejects separators, traversal, dot files and padding", () => {
    for (const bad of ["", "a/b", "a\\b", "..", "a..b", ".hidden", " spaced "]) {
      expect(validWorktreeName(bad), bad).toBe(false);
    }
  });
});

describe("isAuxiliarySession", () => {
  it("a forked record is auxiliary (parent set)", () => {
    expect(isAuxiliarySession({ parent: "main-1", basedOn: "基于这条消息" })).toBe(true);
  });

  it("a record written before parent existed is still auxiliary (basedOn only)", () => {
    expect(isAuxiliarySession({ parent: null, basedOn: "基于这条消息" })).toBe(true);
  });

  it("a session the user started is not", () => {
    expect(isAuxiliarySession({ parent: null, basedOn: null })).toBe(false);
  });
});

describe("relativeTime", () => {
  const now = Date.parse("2026-11-22T12:00:00");

  it("reads the ZCode buckets", () => {
    expect(relativeTime(now - 30_000, now)).toBe("刚刚");
    expect(relativeTime(now - 5 * 60_000, now)).toBe("5 分钟");
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe("3 小时");
    expect(relativeTime(now - 5 * 86_400_000, now)).toBe("5 天");
  });

  it("a missing or future timestamp never renders a negative age", () => {
    expect(relativeTime(0, now)).toBe("");
    expect(relativeTime(now + 60_000, now)).toBe("刚刚");
  });
});

describe("sessionMatches", () => {
  const item = {
    title: "修复登录流程",
    workdir: "/repos/worktrees/demo/fix-auth",
    sourceName: "fix-auth",
  };

  it("matches title, checkout path and badge, case-insensitively", () => {
    expect(sessionMatches(item, "")).toBe(true);
    expect(sessionMatches(item, "登录")).toBe(true);
    expect(sessionMatches(item, "FIX-AUTH")).toBe(true);
    expect(sessionMatches(item, "/repos")).toBe(true);
    expect(sessionMatches(item, "nothing")).toBe(false);
  });
});

describe("parsePinned", () => {
  it("keeps unique non-empty strings", () => {
    expect(parsePinned('["/a","/b","/a","",3]')).toEqual(["/a", "/b"]);
    expect(parsePinned(null)).toEqual([]);
    expect(parsePinned("{}")).toEqual([]);
    expect(parsePinned("not json")).toEqual([]);
  });
});

describe("orderPinnedGroups", () => {
  const groups = [{ key: "/a" }, { key: "/b" }, { key: "/c" }];

  it("floats pinned projects to the top in pin order", () => {
    expect(orderPinnedGroups(groups, ["/c", "/a"]).map((g) => g.key)).toEqual(["/c", "/a", "/b"]);
  });

  it("ignores pinned keys without a row and keeps the list order otherwise", () => {
    expect(orderPinnedGroups(groups, ["/gone"]).map((g) => g.key)).toEqual(["/a", "/b", "/c"]);
  });

  it("an empty pin list is the untouched list", () => {
    expect(orderPinnedGroups(groups, [])).toEqual(groups);
  });
});

describe("groupOpen", () => {
  const base = { pinned: [] as string[], expandedKey: "/a", filtering: false };

  it("only the expanded folder is open", () => {
    expect(groupOpen({ ...base, key: "/a" })).toBe(true);
    expect(groupOpen({ ...base, key: "/b" })).toBe(false);
  });

  it("a pinned project stays open even when it is not the expanded folder", () => {
    expect(groupOpen({ ...base, key: "/b", pinned: ["/b"] })).toBe(true);
  });

  it("nothing is open when no folder is expanded", () => {
    expect(groupOpen({ ...base, expandedKey: null, key: "/a" })).toBe(false);
  });

  it("a search opens every group with a match", () => {
    expect(groupOpen({ ...base, key: "/b", filtering: true })).toBe(true);
  });

  it("a project with a running turn or a parked answer stays open", () => {
    expect(groupOpen({ ...base, key: "/b", active: true })).toBe(true);
    expect(groupOpen({ ...base, expandedKey: null, key: "/b", active: true })).toBe(true);
  });
});

describe("groupHasActivity", () => {
  const item = (patch: Partial<ProjectSessionItem>): ProjectSessionItem => ({
    id: "s",
    title: "s",
    lastInput: "s",
    updatedAt: 1,
    workdir: "/a",
    sourceName: "主仓库",
    isWorktree: false,
    running: false,
    attention: null,
    origin: "local",
    ...patch,
  });

  it("is true while a session runs or waits for the user", () => {
    expect(groupHasActivity({ sessions: [item({})] })).toBe(false);
    expect(groupHasActivity({ sessions: [item({ running: true })] })).toBe(true);
    expect(groupHasActivity({ sessions: [item({ attention: "question" })] })).toBe(true);
    expect(groupHasActivity({ sessions: [item({ attention: "permission" })] })).toBe(true);
  });
});

describe("foldLeavingGroup", () => {
  it("closes the folder the keyboard leaves", () => {
    expect(foldLeavingGroup("/a", "/a", "/b", null)).toBeNull();
  });

  it("keeps a folder open while the keyboard stays inside it", () => {
    expect(foldLeavingGroup("/a", "/a", "/a", null)).toBe("/a");
  });

  it("leaves another open folder alone (only one is expanded)", () => {
    expect(foldLeavingGroup("/b", "/a", "/c", null)).toBe("/b");
    expect(foldLeavingGroup(null, "/a", "/c", null)).toBeNull();
    expect(foldLeavingGroup("/a", null, "/c", null)).toBe("/a");
  });

  it("keeps the folder that holds the open session unfolded while the keyboard walks out", () => {
    expect(foldLeavingGroup("/a", "/a", "/b", "/a")).toBe("/a");
  });

  it("still folds a folder the keyboard leaves when it holds no open session", () => {
    expect(foldLeavingGroup("/a", "/a", "/b", "/b")).toBeNull();
  });
});

describe("isDirtyRefusal", () => {
  it("recognizes git's dirty-checkout refusals", () => {
    expect(isDirtyRefusal("fatal: '/x' is dirty")).toBe(true);
    expect(isDirtyRefusal("error: refusing; use --force")).toBe(true);
    expect(isDirtyRefusal("contains modified or untracked files")).toBe(true);
  });

  it("anything else is not offered a force retry", () => {
    expect(isDirtyRefusal(null)).toBe(false);
    expect(isDirtyRefusal("")).toBe(false);
    expect(isDirtyRefusal("WORKTREE_NOT_FOUND: /x")).toBe(false);
  });
});

describe("previousSessionAfter", () => {
  const item = (id: string, updatedAt: number, workdir = "/repos/demo"): ProjectSessionItem => ({
    id,
    title: id,
    lastInput: id,
    updatedAt,
    workdir,
    sourceName: "主仓库",
    isWorktree: false,
    running: false,
    attention: null,
    origin: "local",
  });
  const key = (id: string, workdir = "/repos/demo") => `${workdir}\u0000${id}`;

  it("drops the archived row and picks the session opened before it", () => {
    const sessions = [item("newest", 900), item("opened-before", 100), item("old", 50)];
    const opened = { [key("newest")]: 500, [key("opened-before")]: 300, [key("old")]: 100 };
    expect(previousSessionAfter(sessions, sessions[0], opened)?.id).toBe("opened-before");
  });

  it("falls back to the newest remaining record when no recency is known", () => {
    const sessions = [item("newest", 900), item("next", 100)];
    expect(previousSessionAfter(sessions, sessions[0], {})?.id).toBe("next");
  });

  it("is null when the archived session was the only one", () => {
    const sessions = [item("only", 900)];
    expect(previousSessionAfter(sessions, sessions[0], {})).toBeNull();
  });

  it("matches the same id under another checkout by workdir", () => {
    const main = item("s", 900, "/repos/demo");
    const worktree = item("s", 500, "/repos/demo-wt");
    expect(previousSessionAfter([main, worktree], worktree, {})?.workdir).toBe("/repos/demo");
  });
});
