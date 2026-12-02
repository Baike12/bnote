import { describe, expect, it } from "vitest";
import type { ProjectGroup, ProjectSessionItem } from "./projectGroups";
import { sessionRecencyKey } from "./sessionRecency";
import { buildSessionSwitcher } from "./sessionSwitcher";

function session(
  id: string,
  updatedAt: number,
  workdir = "/repo/alpha",
  extra: Partial<ProjectSessionItem> = {},
): ProjectSessionItem {
  return {
    id,
    title: id,
    updatedAt,
    workdir,
    sourceName: "主仓库",
    isWorktree: false,
    running: false,
    attention: null,
    origin: "local",
    ...extra,
  };
}

function group(name: string, sessions: ProjectSessionItem[], key = `/repo/${name}`): ProjectGroup {
  return {
    key,
    name,
    isGit: true,
    root: key,
    checkouts: [{ path: key, name, branch: null, isMain: true }],
    sessions,
  };
}

describe("buildSessionSwitcher", () => {
  it("groups sessions under their project, newest first", () => {
    const groups = [
      group("alpha", [session("a-old", 100), session("a-new", 300)]),
      group("beta", [session("b-1", 200, "/repo/beta")]),
    ];
    const out = buildSessionSwitcher(groups, {}, null, "");
    expect(out.map((g) => g.name)).toEqual(["alpha", "beta"]);
    expect(out[0].sessions.map((s) => s.id)).toEqual(["a-new", "a-old"]);
    expect(out[0].at).toBe(300);
    expect(out[1].sessions.map((s) => s.id)).toEqual(["b-1"]);
  });

  it("ranks a session the panel showed by that time, even against a newer record", () => {
    const opened = { [sessionRecencyKey("/repo/alpha", "a-old")]: 900 };
    const groups = [group("alpha", [session("a-old", 100), session("a-new", 300)])];
    const out = buildSessionSwitcher(groups, opened, null, "");
    expect(out[0].sessions.map((s) => s.id)).toEqual(["a-old", "a-new"]);
  });

  it("uses the later of the shown time and the record time", () => {
    // The session was shown at 50 and then written at 400: the write wins.
    const opened = { [sessionRecencyKey("/repo/alpha", "a-old")]: 50 };
    const groups = [group("alpha", [session("a-old", 400), session("a-new", 300)])];
    const out = buildSessionSwitcher(groups, opened, null, "");
    expect(out[0].sessions.map((s) => s.id)).toEqual(["a-old", "a-new"]);
  });

  it("drops the current session from the jump list but keeps it searchable", () => {
    const groups = [group("alpha", [session("a-new", 300), session("a-old", 100)])];
    const current = { workdir: "/repo/alpha", id: "a-new" };
    expect(buildSessionSwitcher(groups, {}, current, "")[0].sessions.map((s) => s.id)).toEqual([
      "a-old",
    ]);
    expect(buildSessionSwitcher(groups, {}, current, "alpha")[0].sessions.map((s) => s.id)).toEqual(
      ["a-new", "a-old"],
    );
  });

  it("searches project names, not session titles", () => {
    const groups = [
      group("alpha", [session("a-1", 300)]),
      group("beta", [session("alpha notes", 200, "/repo/beta")]),
    ];
    const out = buildSessionSwitcher(groups, {}, null, "alpha");
    expect(out.map((g) => g.name)).toEqual(["alpha"]);
  });

  it("keeps every matched project and fills the cap project by project", () => {
    const groups = [
      group("alpha", [session("a-1", 300), session("a-2", 200), session("a-3", 100)]),
      group("beta", [session("b-1", 400, "/repo/beta")]),
    ];
    // Best match first ("alpha" hits alpha exactly), then the remaining room
    // goes to beta.
    const out = buildSessionSwitcher(groups, {}, null, "a", 4);
    expect(out.map((g) => g.name)).toEqual(["alpha", "beta"]);
    expect(out[0].sessions).toHaveLength(3);
    expect(out[1].sessions.map((s) => s.id)).toEqual(["b-1"]);
    // A cap the first block already exhausts leaves no header for the second.
    const narrow = buildSessionSwitcher(groups, {}, null, "a", 2);
    expect(narrow.map((g) => g.name)).toEqual(["alpha"]);
    expect(narrow[0].sessions.map((s) => s.id)).toEqual(["a-1", "a-2"]);
  });

  it("skips projects without sessions", () => {
    const groups = [group("alpha", []), group("beta", [session("b-1", 100, "/repo/beta")])];
    expect(buildSessionSwitcher(groups, {}, null, "").map((g) => g.name)).toEqual(["beta"]);
  });

  it("carries the worktree label and origin of a session", () => {
    const groups = [
      group("alpha", [
        session("wt", 100, "/repo/worktrees/alpha-x", {
          sourceName: "alpha-x",
          isWorktree: true,
          origin: "remote",
        }),
      ]),
    ];
    const [item] = buildSessionSwitcher(groups, {}, null, "")[0].sessions;
    expect(item).toMatchObject({
      workdir: "/repo/worktrees/alpha-x",
      sourceName: "alpha-x",
      isWorktree: true,
      origin: "remote",
    });
  });
});
