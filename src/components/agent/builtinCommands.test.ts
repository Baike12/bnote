import { describe, expect, it, vi } from "vitest";
import type { Conv } from "@/components/agent/model";
import { parseBuiltinCommand, runBuiltinCommand, type BuiltinContext } from "./builtinCommands";

/**
 * Built-in `/` commands are panel actions that never reach the model. The
 * plain three are exact matches; `/goal` is the one command with an argument
 * (the objective or a control word).
 */

function conv(key: string, sessionId: string | null): Conv {
  // The built-ins read only these two fields (and the goal for /goal status).
  return { key, sessionId } as unknown as Conv;
}

function convWithGoal(status: string): Conv {
  return {
    key: "k",
    sessionId: "s",
    goal: {
      objective: "ship",
      status,
      turnsUsed: 2,
      maxTurns: 20,
      tokensUsed: 100,
      tokenBudget: 50000,
      note: "",
      evidence: "",
    },
  } as unknown as Conv;
}

function context() {
  const calls: string[] = [];
  const compact = vi.fn(async (sessionId: string) => {
    calls.push(`compact:${sessionId}`);
  });
  const newSession = vi.fn(() => {
    calls.push("newSession");
  });
  const notice = vi.fn((key: string, _text: string) => {
    calls.push(`notice:${key}`);
  });
  const setGoal = vi.fn(async (objective: string, tokenBudget: number | null, replace: boolean) => {
    calls.push(`setGoal:${objective}:${tokenBudget ?? "none"}:${replace}`);
  });
  const editGoal = vi.fn(async (objective: string, tokenBudget: number | null) => {
    calls.push(`editGoal:${objective}:${tokenBudget ?? "none"}`);
  });
  const goalAction = vi.fn(async (action: string) => {
    calls.push(`goalAction:${action}`);
  });
  const confirm = vi.fn((_message: string) => true);
  const ctx: BuiltinContext = {
    compact,
    newSession,
    notice,
    setGoal,
    editGoal,
    goalAction,
    confirm,
  };
  return { ctx, calls, compact, newSession, notice, setGoal, editGoal, goalAction, confirm };
}

describe("parseBuiltinCommand", () => {
  it("recognizes the plain built-ins", () => {
    expect(parseBuiltinCommand("/compact")).toEqual({ name: "compact", arg: "" });
    expect(parseBuiltinCommand("/clear")).toEqual({ name: "clear", arg: "" });
    expect(parseBuiltinCommand("/help")).toEqual({ name: "help", arg: "" });
  });

  it("recognizes /goal with and without an argument", () => {
    expect(parseBuiltinCommand("/goal")).toEqual({ name: "goal", arg: "" });
    expect(parseBuiltinCommand("/goal ship the feature")).toEqual({
      name: "goal",
      arg: "ship the feature",
    });
    expect(parseBuiltinCommand("/goal pause")).toEqual({ name: "goal", arg: "pause" });
  });

  it("leaves extra text on the plain commands, a different case or no slash to the model", () => {
    for (const text of [
      "/compact now",
      "/compact ",
      "/clear\n",
      "/help me",
      "/Compact",
      "/Goal x",
      "compact",
      " /help",
      "/restart",
      "",
    ]) {
      expect(parseBuiltinCommand(text), JSON.stringify(text)).toBeNull();
    }
  });
});

describe("runBuiltinCommand", () => {
  it("compacts the current session by id", async () => {
    const { ctx, calls, compact } = context();
    await runBuiltinCommand("compact", "", conv("main", "session-1"), ctx);
    expect(compact).toHaveBeenCalledWith("session-1");
    expect(calls).toEqual(["compact:session-1"]);
  });

  it("does nothing on compact when the session has not started", async () => {
    const { ctx, compact } = context();
    await runBuiltinCommand("compact", "", conv("main", null), ctx);
    await runBuiltinCommand("compact", "", null, ctx);
    expect(compact).not.toHaveBeenCalled();
  });

  it("clear starts a new session", async () => {
    const { ctx, calls, compact, newSession } = context();
    await runBuiltinCommand("clear", "", conv("main", "s"), ctx);
    expect(newSession).toHaveBeenCalledTimes(1);
    expect(compact).not.toHaveBeenCalled();
    expect(calls).toEqual(["newSession"]);
  });

  it("help lists the goal commands too", async () => {
    const { ctx, notice } = context();
    await runBuiltinCommand("help", "", conv("session-key", "s"), ctx);
    const [key, text] = notice.mock.calls[0] ?? ["", ""];
    expect(key).toBe("session-key");
    expect(text).toContain("/compact");
    expect(text).toContain("/goal");
    expect(text).toContain("--budget");
    expect(text).toContain("/clear");
  });

  it("help without a conversation still explains the commands", async () => {
    const { ctx, notice } = context();
    await runBuiltinCommand("help", "", null, ctx);
    expect(notice.mock.calls[0]?.[0]).toBe("");
  });

  it("goal with an objective sets it; 'replace' overrides an unfinished one", async () => {
    const { ctx, setGoal, notice } = context();
    await runBuiltinCommand("goal", "ship it", conv("main", "s"), ctx);
    expect(setGoal).toHaveBeenCalledWith("ship it", null, false);
    await runBuiltinCommand("goal", "replace ship it again", conv("main", "s"), ctx);
    expect(setGoal).toHaveBeenLastCalledWith("ship it again", null, true);
    expect(notice).not.toHaveBeenCalled();
  });

  it("goal takes a trailing --budget and refuses a budget that is not a positive integer", async () => {
    const { ctx, setGoal, notice } = context();
    await runBuiltinCommand("goal", "ship it --budget 50000", conv("main", "s"), ctx);
    expect(setGoal).toHaveBeenCalledWith("ship it", 50000, false);
    await runBuiltinCommand("goal", "ship it --budget 0", conv("main", "s"), ctx);
    await runBuiltinCommand("goal", "ship it --budget", conv("main", "s"), ctx);
    await runBuiltinCommand("goal", "--budget 50000", conv("main", "s"), ctx);
    expect(notice).toHaveBeenCalledTimes(3);
    expect(setGoal).toHaveBeenCalledTimes(1);
  });

  it("asks before replacing an unfinished goal; a completed one is replaced silently", async () => {
    const { ctx, setGoal, confirm } = context();
    await runBuiltinCommand("goal", "new aim", convWithGoal("active"), ctx);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(setGoal).toHaveBeenLastCalledWith("new aim", null, true);
    // Declining the dialog leaves the current goal alone.
    confirm.mockReturnValueOnce(false);
    await runBuiltinCommand("goal", "another aim", convWithGoal("active"), ctx);
    expect(setGoal).toHaveBeenCalledTimes(1);
    await runBuiltinCommand("goal", "next", convWithGoal("complete"), ctx);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(setGoal).toHaveBeenLastCalledWith("next", null, false);
  });

  it("edit changes the objective in place, keeping the cap unless --budget is given", async () => {
    const { ctx, editGoal, setGoal, notice } = context();
    await runBuiltinCommand("goal", "edit aim harder", convWithGoal("active"), ctx);
    expect(editGoal).toHaveBeenLastCalledWith("aim harder", 50000);
    await runBuiltinCommand("goal", "edit aim harder --budget 80000", convWithGoal("active"), ctx);
    expect(editGoal).toHaveBeenLastCalledWith("aim harder", 80000);
    expect(setGoal).not.toHaveBeenCalled();
    // Editing a goal that does not exist is a usage notice, not a set.
    await runBuiltinCommand("goal", "edit something", conv("main", "s"), ctx);
    expect(notice.mock.calls[notice.mock.calls.length - 1]?.[1]).toContain("没有目标");
    expect(editGoal).toHaveBeenCalledTimes(2);
  });

  it("goal with a control word drives the goal instead of setting one", async () => {
    const { ctx, goalAction, setGoal } = context();
    for (const action of ["pause", "resume", "complete", "clear"]) {
      await runBuiltinCommand("goal", action, conv("main", "s"), ctx);
    }
    expect(goalAction.mock.calls.map(([action]) => action)).toEqual([
      "pause",
      "resume",
      "complete",
      "clear",
    ]);
    expect(setGoal).not.toHaveBeenCalled();
  });

  it("goal status (or a bare /goal) reports the current goal as a notice", async () => {
    const { ctx, notice, setGoal } = context();
    const withGoal = convWithGoal("active");
    await runBuiltinCommand("goal", "", withGoal, ctx);
    await runBuiltinCommand("goal", "status", withGoal, ctx);
    expect(notice).toHaveBeenCalledTimes(2);
    expect(notice.mock.calls[0]?.[1]).toContain("ship");
    expect(notice.mock.calls[0]?.[1]).toContain("进行中");
    await runBuiltinCommand("goal", "", conv("k", "s"), ctx);
    expect(notice.mock.calls[2]?.[1]).toContain("没有目标");
    expect(setGoal).not.toHaveBeenCalled();
  });

  it("ignores an unknown name without touching the context", async () => {
    const { ctx, calls } = context();
    await runBuiltinCommand("restart", "", conv("main", "s"), ctx);
    expect(calls).toEqual([]);
  });
});
