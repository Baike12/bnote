import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayKey } from "./schedule";
import { createTimerState } from "./timer";

/**
 * The scheduler is the only automatic start path. The native side is faked
 * here; what is locked down is the clock rule: every 25-minute focus window
 * starts a stretch that ends with it, the five-minute break starts nothing
 * but keeps the display clock alive, and a stretch that is already running
 * (or a cycle that was already observed) is not replaced by a late start.
 */
const focusMock = vi.hoisted(() => ({
  status: vi.fn(),
  lock: vi.fn(),
  unlock: vi.fn(),
  setHardLock: vi.fn(),
  setHardLockActive: vi.fn(),
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    api: { ...actual.api, saveAppConfig: async () => {} },
    focusApi: focusMock,
  };
});

const { useFocusStore } = await import("./store");
const { installFocusScheduler } = await import("./scheduler");

/** 09:00:05 local: the tick fires after the block's start, inside its window. */
const START = new Date(2026, 10, 7, 9, 0, 5).getTime();
const DAY = dayKey(new Date(START));

function at(hour: number, minute = 0): number {
  return new Date(2026, 10, 7, hour, minute, 0).getTime();
}

let stop: (() => void) | null = null;

function resetMocks() {
  focusMock.status.mockReset();
  focusMock.lock.mockReset();
  focusMock.unlock.mockReset();
  focusMock.setHardLock.mockReset();
  focusMock.setHardLockActive.mockReset();

  const status = (locked: boolean, hardLock: boolean, hardActive: boolean) => ({
    locked,
    hard_lock: hardLock,
    hard_active: hardActive,
    trusted: true,
    seen: 0,
    swallowed: 0,
  });
  focusMock.status.mockResolvedValue(status(false, false, false));
  focusMock.lock.mockResolvedValue(status(true, false, false));
  focusMock.unlock.mockResolvedValue(status(false, false, false));
  focusMock.setHardLock.mockImplementation(async (enabled: boolean) =>
    status(false, enabled, false),
  );
  focusMock.setHardLockActive.mockImplementation(async (active: boolean) =>
    status(false, true, active),
  );
}

function resetStore() {
  useFocusStore.setState({
    timer: createTimerState(),
    // An empty plan focuses every hour: that is what the scheduler must start.
    schedule: { rest: {} },
    exitedBlock: null,
    now: START,
    locked: false,
    hardLock: false,
    hardActive: false,
    pendingHardLock: false,
    trusted: true,
    seen: 0,
    swallowed: 0,
    error: null,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  resetMocks();
  resetStore();
});

afterEach(async () => {
  stop?.();
  stop = null;
  // Let the store's own expiry tick release a stretch that is still running;
  // otherwise the next case inherits a chain from the previous fake clock.
  vi.setSystemTime(at(23));
  await vi.advanceTimersByTimeAsync(2_000);
  vi.useRealTimers();
});

describe("scheduled focus", () => {
  it("starts the open cycle and ends the stretch at its :25", async () => {
    stop = installFocusScheduler();
    await vi.advanceTimersByTimeAsync(1_500);

    const timer = useFocusStore.getState().timer;
    expect(timer.phase).toBe("focus");
    expect(timer.endsAt).toBe(at(9, 25));
    expect(focusMock.setHardLock).toHaveBeenCalledWith(true);
    expect(focusMock.lock).toHaveBeenCalledTimes(1);
    expect(useFocusStore.getState().hardActive).toBe(true);
  });

  it("starts nothing during the five-minute break", async () => {
    vi.setSystemTime(at(9, 25));
    useFocusStore.setState({ now: Date.now() });

    stop = installFocusScheduler();
    await vi.advanceTimersByTimeAsync(1_500);

    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(focusMock.setHardLock).not.toHaveBeenCalled();
    expect(focusMock.lock).not.toHaveBeenCalled();
  });

  it("a rest hour starts nothing", async () => {
    useFocusStore.setState({ schedule: { rest: { [DAY]: [9] } } });

    stop = installFocusScheduler();
    await vi.advanceTimersByTimeAsync(1_500);

    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(focusMock.setHardLock).not.toHaveBeenCalled();
  });

  it("an hour the user exited is not restarted, and the next hour still focuses", async () => {
    useFocusStore.setState({ exitedBlock: `${DAY}:9` });

    stop = installFocusScheduler();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(focusMock.lock).not.toHaveBeenCalled();

    // 10:00: a new hour, so the exit no longer applies.
    vi.setSystemTime(at(10) + 5_000);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(useFocusStore.getState().timer.phase).toBe("focus");
    expect(useFocusStore.getState().timer.endsAt).toBe(at(10, 25));
  });

  it("does not queue a late start after a manual stretch covered the cycle", async () => {
    // A manual 25-minute stretch starting at 09:00:05 is the focus of the
    // first cycle, and when it ends at 09:25 the break is not filled with a
    // late start of the same cycle.
    await useFocusStore.getState().start(25);
    stop = installFocusScheduler();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(focusMock.lock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(at(9, 26));
    await vi.advanceTimersByTimeAsync(2_000);

    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(focusMock.lock).toHaveBeenCalledTimes(1);
    expect(focusMock.unlock).toHaveBeenCalled();

    // The second cycle is a new one: it starts on its own at 09:30.
    vi.setSystemTime(at(9, 30) + 5_000);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(useFocusStore.getState().timer.endsAt).toBe(at(9, 55));
    expect(focusMock.lock).toHaveBeenCalledTimes(2);
  });

  it("starts the second cycle after the first one ran out", async () => {
    stop = installFocusScheduler();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(useFocusStore.getState().timer.endsAt).toBe(at(9, 25));

    // The stretch ran out at 09:25; the break starts nothing, the next cycle
    // does at 09:30.
    await vi.advanceTimersByTimeAsync(26 * 60_000);
    expect(useFocusStore.getState().timer.phase).toBe("idle");
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(useFocusStore.getState().timer.phase).toBe("focus");
    expect(useFocusStore.getState().timer.endsAt).toBe(at(9, 55));
  });

  it("the break counts down: the display clock advances while nothing runs", async () => {
    vi.setSystemTime(at(9, 25) + 200);
    useFocusStore.setState({ now: Date.now() });

    stop = installFocusScheduler();
    await vi.advanceTimersByTimeAsync(1_500);

    // The scheduler observed the break and the store's chain took over.
    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(useFocusStore.getState().now).toBe(at(9, 25) + 1_700);
  });

  it("a failed start is not retried on every tick", async () => {
    // Arming succeeds but the tap never really intercepts: the stretch is
    // rolled back, and the block is still observed only once - otherwise the
    // user would get the same toast every second.
    focusMock.setHardLockActive.mockResolvedValue({
      locked: false,
      hard_lock: true,
      hard_active: false,
      trusted: true,
      seen: 0,
      swallowed: 0,
    });

    stop = installFocusScheduler();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(useFocusStore.getState().timer.phase).toBe("idle");
    expect(focusMock.setHardLock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(focusMock.setHardLock).toHaveBeenCalledTimes(1);
    expect(focusMock.lock).not.toHaveBeenCalled();
  });
});
