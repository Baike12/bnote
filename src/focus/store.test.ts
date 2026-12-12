import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FocusStatus } from "@/lib/tauri";
import { api } from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import { createTimerState, remainingMs } from "./timer";
import { blockId, dayKey, emptySchedule, windowDays } from "./schedule";

/**
 * The native side (covering the window, the window level, the event tap) is a
 * fake implementation here: the layer this test locks down is the **promise
 * rules** - pressing start means the hard lock is armed, the exclusive lock is
 * taken and the timing starts, all at once; the locks are released when the
 * stretch ran out or when the user leaves through `exitCurrent` with a written
 * reason; a failed start leaves no half state where the timer runs but the lock
 * is not on. The real window behaviour can only be verified in the real app.
 */
const openerMock = vi.hoisted(() => ({ openUrl: vi.fn(async () => {}) }));

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: openerMock.openUrl }));

const focusMock = vi.hoisted(() => ({
  status: vi.fn(async () => ({
    locked: false,
    hard_lock: false,
    hard_active: false,
    trusted: true,
    seen: 0,
    swallowed: 0,
  })),
  lock: vi.fn(async () => ({
    locked: true,
    hard_lock: false,
    hard_active: false,
    trusted: true,
    seen: 0,
    swallowed: 0,
  })),
  unlock: vi.fn(async () => ({
    locked: false,
    hard_lock: false,
    hard_active: false,
    trusted: true,
    seen: 0,
    swallowed: 0,
  })),
  setHardLock: vi.fn(async (enabled: boolean) => ({
    locked: false,
    hard_lock: enabled,
    hard_active: false,
    trusted: true,
    seen: 0,
    swallowed: 0,
  })),
  setHardLockActive: vi.fn(async (active: boolean) => ({
    locked: false,
    hard_lock: true,
    hard_active: active,
    trusted: true,
    seen: 0,
    swallowed: 0,
  })),
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    // Persisting has no IPC in the node environment: use an empty implementation
    // so the test does not spam a screen of warnings.
    api: { ...actual.api, saveAppConfig: async () => {}, appendFile: vi.fn(async () => {}) },
    focusApi: focusMock,
  };
});

const { ACCESSIBILITY_PANEL, breakCountdown, openAccessibilitySettings, useFocusStore } =
  await import("./store");

const T0 = 1_700_000_000_000;

function resetMocks() {
  focusMock.status.mockReset();
  focusMock.lock.mockReset();
  focusMock.unlock.mockReset();
  focusMock.setHardLock.mockReset();
  focusMock.setHardLockActive.mockReset();
  openerMock.openUrl.mockReset();
  openerMock.openUrl.mockResolvedValue(undefined);

  focusMock.status.mockResolvedValue({
    locked: false,
    hard_lock: false,
    hard_active: false,
    trusted: true,
    seen: 0,
    swallowed: 0,
  });
  focusMock.lock.mockResolvedValue({
    locked: true,
    hard_lock: false,
    hard_active: false,
    trusted: true,
    seen: 0,
    swallowed: 0,
  });
  focusMock.unlock.mockResolvedValue({
    locked: false,
    hard_lock: false,
    hard_active: false,
    trusted: true,
    seen: 0,
    swallowed: 0,
  });
  focusMock.setHardLock.mockImplementation(async (enabled: boolean) => ({
    locked: false,
    hard_lock: enabled,
    hard_active: false,
    trusted: true,
    seen: 0,
    swallowed: 0,
  }));
  focusMock.setHardLockActive.mockImplementation(async (active: boolean) => ({
    locked: false,
    hard_lock: true,
    hard_active: active,
    trusted: true,
    seen: 0,
    swallowed: 0,
  }));
}

function resetStore() {
  useFocusStore.setState({
    timer: createTimerState(),
    schedule: emptySchedule(),
    exitedBlock: null,
    now: T0,
    locked: false,
    hardLock: false,
    hardActive: false,
    pendingHardLock: false,
    trusted: true,
    seen: 0,
    swallowed: 0,
    error: null,
    exitLedger: { day: dayKey(new Date()), count: 0 },
    exitQuota: null,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  resetMocks();
  resetStore();
});

afterEach(async () => {
  // Let a stretch that may still be running (or a break countdown) finish, at a
  // moment inside a focus window: applyTimer(stop) clears the internal tick
  // handle, otherwise the next case would inherit a timer of the previous fake
  // clock that never fires.
  vi.setSystemTime(new Date(2026, 10, 7, 12, 10).getTime());
  await vi.advanceTimersByTimeAsync(2_000);
  vi.useRealTimers();
});

describe("start is a promise: hard lock + exclusive lock + timing all take effect together", () => {
  it("pressing start arms the hard lock first, then starts the timer and takes the lock", async () => {
    await useFocusStore.getState().start();

    expect(focusMock.setHardLock).toHaveBeenCalledWith(true);
    expect(focusMock.lock).toHaveBeenCalledTimes(1);
    expect(useFocusStore.getState().timer.phase).toBe("focus");
    expect(useFocusStore.getState().timer.endsAt).toBe(T0 + 25 * 60_000);
    expect(useFocusStore.getState().locked).toBe(true);
    expect(useFocusStore.getState().hardActive).toBe(true);

    // Order: the hard lock first, then the timer and the screen lock (there must
    // never be a "timer runs but ⌘Tab is not blocked" state).
    const arm = focusMock.setHardLock.mock.invocationCallOrder[0];
    const lock = focusMock.lock.mock.invocationCallOrder[0];
    expect(arm).toBeLessThan(lock);
  });

  it("starting again is a no-op: it does not restart and does not call the native lock a second time", async () => {
    await useFocusStore.getState().start();
    const endsAt = useFocusStore.getState().timer.endsAt;
    await useFocusStore.getState().start();
    expect(useFocusStore.getState().timer.endsAt).toBe(endsAt);
    expect(focusMock.lock).toHaveBeenCalledTimes(1);
    expect(focusMock.setHardLock).toHaveBeenCalledTimes(1);
  });

  it("the clicked duration decides the length: start(90) runs 90 minutes, not the first configured one", async () => {
    useFocusStore.setState({
      timer: createTimerState({ focusDurations: [25, 50, 90] }),
    });
    await useFocusStore.getState().start(90);

    expect(useFocusStore.getState().timer.endsAt).toBe(T0 + 90 * 60_000);
    expect(remainingMs(useFocusStore.getState().timer, T0)).toBe(90 * 60_000);
    // The offered list is untouched: it only describes what the chips show.
    expect(useFocusStore.getState().timer.config.focusDurations).toEqual([25, 50, 90]);
  });

  it("the hard lock has no permission: the stretch does not start at all (no self-deception)", async () => {
    focusMock.setHardLock.mockRejectedValueOnce(
      new Error("NEEDS_ACCESSIBILITY: 硬锁需要辅助功能权限"),
    );
    await useFocusStore.getState().start();

    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(useFocusStore.getState().timer.endsAt).toBeNull();
    expect(focusMock.lock).not.toHaveBeenCalled();
    expect(useFocusStore.getState().pendingHardLock).toBe(true);
    expect(useFocusStore.getState().hardActive).toBe(false);
  });

  it("the hard lock was armed but the tap did not come up: the stretch does not start either", async () => {
    focusMock.setHardLockActive.mockResolvedValueOnce({
      locked: false,
      hard_lock: true,
      hard_active: false,
      trusted: true,
      seen: 0,
      swallowed: 0,
    });
    await useFocusStore.getState().start();

    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(useFocusStore.getState().hardActive).toBe(false);
    expect(focusMock.lock).not.toHaveBeenCalled();
  });

  it("taking the lock fails: the stretch is taken back, the hard lock stops as well", async () => {
    focusMock.lock.mockRejectedValueOnce(new Error("LOCK_FAILED: 进不了锁"));
    await useFocusStore.getState().start();

    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(useFocusStore.getState().timer.endsAt).toBeNull();
    expect(useFocusStore.getState().locked).toBe(false);
    expect(useFocusStore.getState().hardActive).toBe(false);
    expect(focusMock.setHardLockActive).toHaveBeenLastCalledWith(false);
  });

  it("no action pauses or unlocks a stretch directly: the only exit is exitCurrent", () => {
    const api = useFocusStore.getState() as unknown as Record<string, unknown>;
    for (const gone of ["pause", "stop", "enterLock", "exitLock", "toggleLock", "setHardLock"]) {
      expect(api[gone], gone).toBeUndefined();
    }
  });

  it("changing the duration only affects the next stretch: the running endsAt does not move", async () => {
    await useFocusStore.getState().start();
    const endsAt = useFocusStore.getState().timer.endsAt;
    useFocusStore.getState().setDurations({ focusDurations: [40] });
    expect(useFocusStore.getState().timer.endsAt).toBe(endsAt);
    expect(useFocusStore.getState().timer.config.focusDurations).toEqual([40]);
  });
});

describe("wrapping up at the deadline: disarm the hard lock first, then release the lock", () => {
  it("after 25 minutes → idle + unlock + stop intercepting", async () => {
    await useFocusStore.getState().start();
    await vi.advanceTimersByTimeAsync(25 * 60_000 + 1000);

    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(useFocusStore.getState().timer.endsAt).toBeNull();
    expect(useFocusStore.getState().locked).toBe(false);
    expect(useFocusStore.getState().hardActive).toBe(false);
    expect(focusMock.unlock).toHaveBeenCalledTimes(1);
    expect(focusMock.setHardLockActive).toHaveBeenLastCalledWith(false);

    // Stop intercepting first, then release the screen lock (the other order
    // would leave a window between the two native calls).
    const order = focusMock.setHardLockActive.mock.invocationCallOrder;
    const disarm = order[order.length - 1];
    const unlock = focusMock.unlock.mock.invocationCallOrder[0];
    expect(disarm).toBeLessThan(unlock);
  });

  it("no automatic next stretch", async () => {
    await useFocusStore.getState().start();
    await vi.advanceTimersByTimeAsync(25 * 60_000 + 1000);
    expect(focusMock.lock).toHaveBeenCalledTimes(1);
    expect(useFocusStore.getState().timer.phase).toBe("idle");
  });
});

describe("the countdown is running", () => {
  it("after 3 seconds: now advances, the remaining time shrinks by 3 seconds", async () => {
    await useFocusStore.getState().start();
    const before = remainingMs(useFocusStore.getState().timer, useFocusStore.getState().now);
    expect(before).toBe(25 * 60_000);

    await vi.advanceTimersByTimeAsync(3000);
    const after = remainingMs(useFocusStore.getState().timer, useFocusStore.getState().now);
    expect(useFocusStore.getState().now).toBe(T0 + 3000);
    expect(before - after).toBe(3000);
  });

  it("the window is suspended for a long time and comes back (reconciliation): it follows the real clock, not the number of ticks", async () => {
    await useFocusStore.getState().start();
    vi.setSystemTime(T0 + 10 * 60_000);
    useFocusStore.getState().syncNow();
    const { timer, now } = useFocusStore.getState();
    expect(now).toBe(T0 + 10 * 60_000);
    expect(remainingMs(timer, now)).toBe(15 * 60_000);
  });

  it("the reconciliation finds the deadline already passed: it wraps up right away", async () => {
    await useFocusStore.getState().start();
    vi.setSystemTime(T0 + 30 * 60_000);
    useFocusStore.getState().syncNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(useFocusStore.getState().locked).toBe(false);
  });
});

describe("the plan's break after a focus block", () => {
  /** A local date and hour, independent of T0's wall clock. */
  function local(hour: number, minute: number): number {
    return new Date(2026, 10, 7, hour, minute).getTime();
  }

  it("reports the break window and its end, and omits an exited hour", () => {
    const block = breakCountdown(emptySchedule(), null, local(9, 55));
    expect(block?.cycleEnd).toBe(local(10, 0));
    expect(breakCountdown(emptySchedule(), "2026-11-07:9", local(9, 55))).toBeNull();
    expect(breakCountdown(emptySchedule(), null, local(9, 10))).toBeNull();
  });

  it("counts down while no stretch is running", async () => {
    vi.setSystemTime(local(9, 55));
    useFocusStore.setState({ now: local(9, 55) });

    useFocusStore.getState().syncNow();
    await vi.advanceTimersByTimeAsync(3000);

    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(useFocusStore.getState().now).toBe(local(9, 55) + 3000);
  });

  it("does not count down an hour the user exited", async () => {
    vi.setSystemTime(local(9, 55));
    useFocusStore.setState({ now: local(9, 55), exitedBlock: "2026-11-07:9" });

    useFocusStore.getState().syncNow();
    await vi.advanceTimersByTimeAsync(3000);

    expect(useFocusStore.getState().now).toBe(local(9, 55));
  });

  it("does not count down a rest hour", async () => {
    vi.setSystemTime(local(9, 55));
    useFocusStore.setState({
      now: local(9, 55),
      schedule: { rest: { "2026-11-07": [9] } },
    });

    useFocusStore.getState().syncNow();
    await vi.advanceTimersByTimeAsync(3000);

    expect(useFocusStore.getState().now).toBe(local(9, 55));
  });
});

describe("scheduled blocks: an absolute deadline and the rest plan", () => {
  it("startScheduled ends on the block's deadline rather than now + a configured duration", async () => {
    await useFocusStore.getState().startScheduled(T0 + 25 * 60_000);

    expect(useFocusStore.getState().timer.phase).toBe("focus");
    expect(useFocusStore.getState().timer.endsAt).toBe(T0 + 25 * 60_000);
    expect(focusMock.lock).toHaveBeenCalledTimes(1);
    expect(useFocusStore.getState().hardActive).toBe(true);
  });

  it("a window that is already over arms nothing: no lock, no timer", async () => {
    await useFocusStore.getState().startScheduled(T0);

    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(focusMock.setHardLock).not.toHaveBeenCalled();
    expect(focusMock.lock).not.toHaveBeenCalled();
  });

  it("restoring reads the persisted plan, drops malformed entries and days before today", async () => {
    await useFocusStore.getState().restore(undefined, {
      rest: { "2023-11-13": [9], "2026-11-07": [9, 9, 24], "not-a-date": [7] },
    });
    expect(useFocusStore.getState().schedule).toEqual({ rest: { "2026-11-07": [9] } });
  });
});

describe("the plan is the other way out: one hour, one written reason", () => {
  /** The same twenty-one distinct characters the exit tests use. */
  const REASON = "今天身体不舒服需要去医院检查一下顺便开点药";
  const TODAY = dayKey(new Date(T0));
  const TOMORROW = windowDays(new Date(T0))[1];

  beforeEach(() => {
    useAppStore.setState({ homePath: "/home/.bnote" });
    vi.mocked(api.appendFile).mockClear();
  });

  it("costs the same reason as an exit, spends one exit and logs the text", async () => {
    const result = await useFocusStore.getState().restHour({ day: TODAY, hour: 12 }, REASON);

    expect(result).toEqual({ ok: true, message: "" });
    expect(useFocusStore.getState().schedule.rest[TODAY]).toEqual([12]);
    expect(useFocusStore.getState().exitLedger).toEqual({ day: TODAY, count: 1 });

    const call = vi.mocked(api.appendFile).mock.calls[0];
    expect(call?.[0]).toBe("/home/.bnote/focus-exits.jsonl");
    expect(JSON.parse(call?.[1] ?? "")).toMatchObject({
      block: `${TODAY}:12`,
      reason: REASON,
    });
  });

  it("writes nothing when the reason breaks the rule", async () => {
    const result = await useFocusStore.getState().restHour({ day: TODAY, hour: 12 }, "太累");

    expect(result.ok).toBe(false);
    expect(useFocusStore.getState().schedule.rest[TODAY]).toBeUndefined();
    expect(useFocusStore.getState().exitLedger.count).toBe(0);
    expect(api.appendFile).not.toHaveBeenCalled();
  });

  it("is priced by the shared budget: past the quota the same text is refused", async () => {
    // Three cheap exits are gone: the next reduction costs 200 characters, and
    // a rest hour is not a cheaper door into the same room.
    useFocusStore.setState({ exitLedger: { day: TODAY, count: 3 } });
    const result = await useFocusStore.getState().restHour({ day: TODAY, hour: 12 }, REASON);

    expect(result.ok).toBe(false);
    expect(result.message).toContain("200");
    expect(useFocusStore.getState().schedule.rest[TODAY]).toBeUndefined();
  });

  it("one call writes one hour: two hours are two calls and two exits", async () => {
    await useFocusStore.getState().restHour({ day: TODAY, hour: 12 }, REASON);
    const second = await useFocusStore.getState().restHour({ day: TODAY, hour: 13 }, REASON);

    expect(second.ok).toBe(true);
    expect(useFocusStore.getState().schedule.rest[TODAY]).toEqual([12, 13]);
    expect(useFocusStore.getState().exitLedger.count).toBe(2);
  });

  it("refuses an hour that is already rest and an hour outside the visible days", async () => {
    useFocusStore.setState({ schedule: { rest: { [TODAY]: [12] } } });

    const already = await useFocusStore.getState().restHour({ day: TODAY, hour: 12 }, REASON);
    expect(already.ok).toBe(false);
    expect(useFocusStore.getState().exitLedger.count).toBe(0);

    const past = await useFocusStore.getState().restHour({ day: "2023-01-01", hour: 9 }, REASON);
    expect(past.ok).toBe(false);
    expect(useFocusStore.getState().exitLedger.count).toBe(0);
  });

  it("planning tomorrow spends today's budget: the price is one per day, not per row", async () => {
    await useFocusStore.getState().restHour({ day: TOMORROW, hour: 9 }, REASON);
    expect(useFocusStore.getState().schedule.rest[TOMORROW]).toEqual([9]);
    expect(useFocusStore.getState().exitLedger).toEqual({ day: TODAY, count: 1 });
  });

  it("taking an hour back to focus is free and needs no reason", () => {
    useFocusStore.setState({ schedule: { rest: { [TODAY]: [9, 10] } } });

    useFocusStore.getState().focusHour({ day: TODAY, hour: 9 });

    expect(useFocusStore.getState().schedule.rest[TODAY]).toEqual([10]);
    expect(useFocusStore.getState().exitLedger.count).toBe(0);
    expect(api.appendFile).not.toHaveBeenCalled();
  });
});

describe("leaving early: a written reason, this hour only", () => {
  /** Twenty-one distinct characters; the rule itself is locked in exit.test.ts. */
  const REASON = "今天身体不舒服需要去医院检查一下顺便开点药";
  const START_AT = new Date(T0);
  const CURRENT_BLOCK = blockId({ day: dayKey(START_AT), hour: START_AT.getHours() });

  beforeEach(() => {
    useAppStore.setState({ homePath: "/home/.bnote" });
    vi.mocked(api.appendFile).mockClear();
  });

  it("a reason that breaks the rule is rejected without stopping anything", async () => {
    await useFocusStore.getState().start();
    const result = await useFocusStore.getState().exitCurrent("太累");

    expect(result.ok).toBe(false);
    expect(result.message).not.toBe("");
    expect(useFocusStore.getState().timer.phase).toBe("focus");
    expect(focusMock.unlock).not.toHaveBeenCalled();
    expect(api.appendFile).not.toHaveBeenCalled();
  });

  it("a valid reason stops this block, releases both locks and logs the reason", async () => {
    await useFocusStore.getState().start();
    const result = await useFocusStore.getState().exitCurrent(REASON);

    expect(result).toEqual({ ok: true, message: "" });
    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(useFocusStore.getState().locked).toBe(false);
    expect(useFocusStore.getState().hardActive).toBe(false);
    expect(useFocusStore.getState().exitedBlock).toBe(CURRENT_BLOCK);
    expect(focusMock.setHardLockActive).toHaveBeenLastCalledWith(false);
    expect(focusMock.unlock).toHaveBeenCalledTimes(1);

    const call = vi.mocked(api.appendFile).mock.calls[0];
    expect(call?.[0]).toBe("/home/.bnote/focus-exits.jsonl");
    expect(JSON.parse(call?.[1] ?? "")).toMatchObject({ block: CURRENT_BLOCK, reason: REASON });
  });

  it("without a running stretch there is nothing to exit", async () => {
    const result = await useFocusStore.getState().exitCurrent(REASON);
    expect(result.ok).toBe(false);
  });

  it("a persisted exit of this hour stops a restored stretch from locking again", async () => {
    const saved = { ...createTimerState(), phase: "focus" as const, endsAt: T0 + 10 * 60_000 };
    await useFocusStore.getState().restore(saved, undefined, { block: CURRENT_BLOCK, at: T0 });

    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(useFocusStore.getState().exitedBlock).toBe(CURRENT_BLOCK);
    expect(focusMock.lock).not.toHaveBeenCalled();
  });

  it("a persisted exit of another hour means nothing", async () => {
    await useFocusStore.getState().restore(undefined, undefined, { block: "2020-01-01:3", at: T0 });

    expect(useFocusStore.getState().exitedBlock).toBeNull();
  });
});

describe("across a restart: quitting the app does not end the stretch", () => {
  it("restoring a still running stretch: the timing continues, both locks are attached again", async () => {
    const saved = { ...createTimerState(), phase: "focus" as const, endsAt: T0 + 10 * 60_000 };
    await useFocusStore.getState().restore(saved);

    expect(useFocusStore.getState().timer.endsAt).toBe(T0 + 10 * 60_000);
    expect(focusMock.lock).toHaveBeenCalledTimes(1);
    expect(focusMock.setHardLock).toHaveBeenCalledWith(true);
    expect(useFocusStore.getState().locked).toBe(true);
    expect(useFocusStore.getState().hardActive).toBe(true);
  });

  it("the restore finds the stretch already at the deadline: it wraps up immediately, it does not restart", async () => {
    const saved = { ...createTimerState(), phase: "focus" as const, endsAt: T0 - 1000 };
    await useFocusStore.getState().restore(saved);
    await vi.advanceTimersByTimeAsync(0);

    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(focusMock.lock).not.toHaveBeenCalled();
  });

  it("a break phase state from the old version is read back as idle (there is no break phase concept anymore)", async () => {
    const legacy = {
      phase: "break",
      endsAt: T0 + 5 * 60_000,
      cycle: 3,
      config: { focusMinutes: 30, breakMinutes: 5 },
    } as unknown as ReturnType<typeof createTimerState>;
    await useFocusStore.getState().restore(legacy);

    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(useFocusStore.getState().timer.endsAt).toBeNull();
    // The duration must not be thrown off by the old fields
    expect(useFocusStore.getState().timer.config.focusDurations).toEqual([30]);
  });

  it("a paused phase from the old version (without endsAt) is read back as idle: pausing has no meaning anymore", async () => {
    const legacy = {
      phase: "focus",
      endsAt: null,
      pausedRemaining: 10 * 60_000,
      config: { focusMinutes: 25 },
    } as unknown as ReturnType<typeof createTimerState>;
    await useFocusStore.getState().restore(legacy);
    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(focusMock.lock).not.toHaveBeenCalled();
  });
});

describe("reconciliation with the native state (leftover from a crash)", () => {
  it("idle but still locked: refreshStatus releases the window", async () => {
    useFocusStore.setState({ locked: true });
    focusMock.status.mockResolvedValueOnce({
      locked: true,
      hard_lock: false,
      hard_active: false,
      trusted: true,
      seen: 0,
      swallowed: 0,
    });
    await useFocusStore.getState().refreshStatus();
    expect(focusMock.unlock).toHaveBeenCalledTimes(1);
    expect(useFocusStore.getState().locked).toBe(false);
  });

  it("a session is running but the lock / hard lock was lost: refreshStatus puts it back", async () => {
    useFocusStore.setState({
      timer: { ...createTimerState(), phase: "focus", endsAt: T0 + 60_000 },
      locked: false,
      hardLock: false,
    });
    await useFocusStore.getState().refreshStatus();
    expect(focusMock.lock).toHaveBeenCalledTimes(1);
    expect(focusMock.setHardLock).toHaveBeenCalledWith(true);
    expect(useFocusStore.getState().hardActive).toBe(true);
  });
});

describe("unlocking follows the native side, the front-end flag does not block it", () => {
  it("at the deadline locked was already cleared by a stale reconciliation, the native unlock is still called", async () => {
    await useFocusStore.getState().start();
    // A stale reconciliation cleared the flag while the stretch was running.
    useFocusStore.setState({ locked: false });

    vi.setSystemTime(T0 + 26 * 60_000);
    useFocusStore.getState().syncNow();
    await vi.advanceTimersByTimeAsync(0);

    expect(focusMock.unlock).toHaveBeenCalled();
    expect(useFocusStore.getState().locked).toBe(false);
    expect(useFocusStore.getState().timer.phase).toBe("idle");
  });

  it("the idle reconciliation trusts the native read: a window that already reports normal is not released again", async () => {
    // The window is normal on the native side. Releasing it again would re-run
    // the whole restore (level, collection behavior, responder) right after
    // the session end restored it; the end of a stretch has to stay silent, so
    // a stale `locked` flag in the store must not cause a second restore.
    useFocusStore.setState({ locked: true });
    focusMock.status.mockResolvedValueOnce({
      locked: false,
      hard_lock: false,
      hard_active: false,
      trusted: true,
      seen: 0,
      swallowed: 0,
    });

    await useFocusStore.getState().refreshStatus();

    expect(focusMock.unlock).not.toHaveBeenCalled();
    expect(useFocusStore.getState().locked).toBe(false);
  });

  it("a failed release is retried on the next reconciliation", async () => {
    focusMock.status.mockResolvedValueOnce({
      locked: true,
      hard_lock: false,
      hard_active: false,
      trusted: true,
      seen: 0,
      swallowed: 0,
    });
    focusMock.unlock.mockRejectedValueOnce(new Error("MAIN_THREAD_TIMEOUT: busy"));

    await useFocusStore.getState().refreshStatus();
    expect(focusMock.unlock).toHaveBeenCalledTimes(1);

    // The native read now says normal, but the failed release means the
    // geometry was never restored: the next reconciliation retries it.
    await useFocusStore.getState().refreshStatus();
    expect(focusMock.unlock).toHaveBeenCalledTimes(2);
  });

  it("a stale reconciliation result is not written back: no repeated lock / arm", async () => {
    let release!: (status: FocusStatus) => void;
    const stale = new Promise<FocusStatus>((resolve) => {
      release = resolve;
    });
    focusMock.status.mockReturnValueOnce(stale);

    const refreshing = useFocusStore.getState().refreshStatus();
    await useFocusStore.getState().start();
    const lockCalls = focusMock.lock.mock.calls.length;

    release({
      locked: false,
      hard_lock: false,
      hard_active: false,
      trusted: true,
      seen: 0,
      swallowed: 0,
    });
    await refreshing;

    expect(focusMock.lock.mock.calls.length).toBe(lockCalls);
    expect(useFocusStore.getState().locked).toBe(true);
  });
});

describe("failure paths that must not trap or lie", () => {
  const VALID_REASON = "今天身体不舒服需要去医院检查一下顺便开点药";

  it("the native unlock failing keeps the stretch recoverable and names the reason", async () => {
    focusMock.setHardLockActive.mockRejectedValueOnce(new Error("TAP_FAILED"));
    await useFocusStore.getState().start();

    // The tap could not come up: the stretch is taken back instead of running
    // with a lock that does not intercept.
    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(useFocusStore.getState().error).toBe("Error: TAP_FAILED");
    expect(useFocusStore.getState().hardActive).toBe(false);
    expect(useAppStore.getState().toast).toContain("本次专注没有开始");
  });

  it("a status read failure treats the window as unlocked instead of throwing", async () => {
    focusMock.status.mockRejectedValueOnce(new Error("MAIN_THREAD_TIMEOUT: busy"));
    await expect(useFocusStore.getState().refreshStatus()).resolves.toBeUndefined();
    expect(useFocusStore.getState().locked).toBe(false);
  });

  it("a restoring stretch without the accessibility permission keeps the screen lock and says so", async () => {
    focusMock.setHardLock.mockRejectedValueOnce(
      new Error("NEEDS_ACCESSIBILITY: 硬锁需要辅助功能权限"),
    );
    const saved = { ...createTimerState(), phase: "focus" as const, endsAt: T0 + 10 * 60_000 };

    await useFocusStore.getState().restore(saved);

    expect(useFocusStore.getState().timer.phase).toBe("focus");
    expect(focusMock.lock).toHaveBeenCalledTimes(1);
    expect(useFocusStore.getState().hardLock).toBe(false);
    expect(useAppStore.getState().toast).toBe("硬锁未授权:本次专注只剩独占屏幕");
  });

  it("an exit whose log write fails still releases the locks and tells the user", async () => {
    useAppStore.setState({ homePath: "/home/.bnote", toast: null });
    vi.mocked(api.appendFile).mockRejectedValueOnce(new Error("EACCES"));
    await useFocusStore.getState().start();

    const result = await useFocusStore.getState().exitCurrent(VALID_REASON);

    // A disk error must not trap the user inside the lock...
    expect(result.ok).toBe(true);
    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(focusMock.unlock).toHaveBeenCalledTimes(1);
    // ...but it still reaches them.
    expect(useAppStore.getState().toast).toContain("理由没有写入日志");
  });

  it("opening the accessibility settings deep-links into the system panel", async () => {
    await openAccessibilitySettings();
    expect(openerMock.openUrl).toHaveBeenCalledWith(ACCESSIBILITY_PANEL);
  });

  it("a settings link that cannot open still points the user at the panel", async () => {
    useAppStore.setState({ toast: null });
    openerMock.openUrl.mockRejectedValueOnce(new Error("no handler"));

    await openAccessibilitySettings();

    expect(useAppStore.getState().toast).toContain("辅助功能");
  });
});
