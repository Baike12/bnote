import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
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
    lastInput: id,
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

const ids = (out: ReturnType<typeof buildSessionSwitcher>): string[] => out.map((s) => s.id);

describe("buildSessionSwitcher", () => {
  it("lists sessions of every project in one recency order, each tagged with its project", () => {
    const groups = [
      group("alpha", [session("a-old", 100), session("a-new", 300)]),
      group("beta", [session("b-1", 200, "/repo/beta")]),
    ];
    const out = buildSessionSwitcher(groups, {}, null, "");
    // The same project's sessions are not adjacent: one list, newest first.
    expect(ids(out)).toEqual(["a-new", "b-1", "a-old"]);
    expect(out.map((s) => s.project)).toEqual(["alpha", "beta", "alpha"]);
  });

  it("ranks a session the panel showed by that time, even against a newer record", () => {
    const opened = { [sessionRecencyKey("/repo/alpha", "a-old")]: 900 };
    const groups = [group("alpha", [session("a-old", 100), session("a-new", 300)])];
    expect(ids(buildSessionSwitcher(groups, opened, null, ""))).toEqual(["a-old", "a-new"]);
  });

  it("uses the later of the shown time and the record time", () => {
    // The session was shown at 50 and then written at 400: the write wins.
    const opened = { [sessionRecencyKey("/repo/alpha", "a-old")]: 50 };
    const groups = [group("alpha", [session("a-old", 400), session("a-new", 300)])];
    expect(ids(buildSessionSwitcher(groups, opened, null, ""))).toEqual(["a-old", "a-new"]);
  });

  it("drops the current session from the jump list but keeps it searchable", () => {
    const groups = [group("alpha", [session("a-new", 300), session("a-old", 100)])];
    const current = { workdir: "/repo/alpha", id: "a-new" };
    expect(ids(buildSessionSwitcher(groups, {}, current, ""))).toEqual(["a-old"]);
    expect(ids(buildSessionSwitcher(groups, {}, current, "alpha"))).toEqual(["a-new", "a-old"]);
  });

  it("searches a session title as well as its project name", () => {
    const groups = [
      group("alpha", [session("alpha notes", 300)]),
      group("beta", [session("plain", 200, "/repo/beta")]),
    ];
    // The title is a session hit wherever it lives...
    expect(ids(buildSessionSwitcher(groups, {}, null, "notes"))).toEqual(["alpha notes"]);
    // ...and the project name still finds its sessions.
    expect(ids(buildSessionSwitcher(groups, {}, null, "beta"))).toEqual(["plain"]);
  });

  it("lets one query split across the title and the project", () => {
    const groups = [
      group("alpha", [session("release notes", 300), session("other", 200)]),
      group("beta", [session("notes", 100, "/repo/beta")]),
    ];
    expect(ids(buildSessionSwitcher(groups, {}, null, "beta notes"))).toEqual(["notes"]);
  });

  it("ranks a title hit above a project-only hit", () => {
    const groups = [
      group("alpha", [session("zzz", 400)]),
      group("gamma", [session("alpha", 100, "/repo/gamma")]),
    ];
    // The project-only hit is newer, but the query is a session name first.
    expect(ids(buildSessionSwitcher(groups, {}, null, "alpha"))).toEqual(["alpha", "zzz"]);
  });

  it("caps the flat list at the newest rows", () => {
    const groups = [
      group("alpha", [session("a-1", 300), session("a-2", 200), session("a-3", 100)]),
      group("beta", [session("b-1", 400, "/repo/beta")]),
    ];
    expect(ids(buildSessionSwitcher(groups, {}, null, "", 3))).toEqual(["b-1", "a-1", "a-2"]);
  });

  it("skips projects without sessions", () => {
    const groups = [group("alpha", []), group("beta", [session("b-1", 100, "/repo/beta")])];
    expect(ids(buildSessionSwitcher(groups, {}, null, ""))).toEqual(["b-1"]);
  });

  it("carries the worktree label, origin and project of a session", () => {
    const groups = [
      group("alpha", [
        session("wt", 100, "/repo/worktrees/alpha-x", {
          sourceName: "alpha-x",
          isWorktree: true,
          origin: "remote",
        }),
      ]),
    ];
    const [item] = buildSessionSwitcher(groups, {}, null, "");
    expect(item).toMatchObject({
      workdir: "/repo/worktrees/alpha-x",
      sourceName: "alpha-x",
      isWorktree: true,
      origin: "remote",
      project: "alpha",
    });
  });

  it("finds a worktree session by the worktree's own name", () => {
    const groups = [
      group("alpha", [
        session("wt", 100, "/repo/worktrees/alpha-x", {
          sourceName: "alpha-x",
          isWorktree: true,
        }),
      ]),
    ];
    expect(ids(buildSessionSwitcher(groups, {}, null, "alpha-x"))).toEqual(["wt"]);
  });

  it("carries the last input as the row's label and falls back to the title", () => {
    const groups = [
      group("alpha", [
        session("answered", 300, "/repo/alpha", { title: "生成的标题", lastInput: "最后一次输入" }),
        session("legacy", 200, "/repo/alpha", { title: "旧记录标题", lastInput: "" }),
      ]),
    ];
    const out = buildSessionSwitcher(groups, {}, null, "");
    expect(out.map((s) => [s.id, s.lastInput])).toEqual([
      ["answered", "最后一次输入"],
      ["legacy", "旧记录标题"],
    ]);
  });

  it("the switcher row renders the last input instead of the title", () => {
    const source = readFileSync("src/components/agent/SessionSwitcher.tsx", "utf8");
    expect(source).toContain('<span className="switcher-name" title={session.lastInput}>');
    expect(source).toContain("{session.lastInput}");
  });

  it("searches the last input as well as the title and ranks an input hit above a project hit", () => {
    const groups = [
      group("gamma", [
        session("input-hit", 100, "/repo/gamma", {
          title: "生成的标题",
          lastInput: "修复登录 alpha",
        }),
      ]),
      group("alpha", [
        session("project-hit", 400, "/repo/alpha", { title: "别的", lastInput: "别的" }),
      ]),
    ];
    expect(ids(buildSessionSwitcher(groups, {}, null, "登录"))).toEqual(["input-hit"]);
    // Both match "alpha": one in its last input, one only in its project; the
    // older input hit still leads.
    expect(ids(buildSessionSwitcher(groups, {}, null, "alpha"))).toEqual([
      "input-hit",
      "project-hit",
    ]);
  });
});
