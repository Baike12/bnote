import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FocusStatus } from "@/lib/tauri";

/**
 * The daily exit ledger: how often a day may be left early, and what each exit
 * costs. The promise rules of starting and leaving live in store.test.ts; this
 * file locks down the price model's wiring into the store - the count is
 * written once per exit, it survives a restart of the same day, a day that
 * rolls over starts at zero, and the quota bought on one day is spent on that
 * day only.
 */
const focusMock = vi.hoisted(() => {
  const status = (patch: Partial<FocusStatus>): FocusStatus => ({
    locked: false,
    hard_lock: false,
    hard_active: false,
    trusted: true,
    seen: 0,
    swallowed: 0,
    ...patch,
  });
  return {
    status: vi.fn(async () => status({})),
    lock: vi.fn(async () => status({ locked: true })),
    unlock: vi.fn(async () => status({})),
    setHardLock: vi.fn(async (enabled: boolean) => status({ hard_lock: enabled })),
    setHardLockActive: vi.fn(async (active: boolean) =>
      status({ hard_lock: true, hard_active: active }),
    ),
  };
});

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    // Persisting has no IPC in the node environment: an empty implementation
    // keeps the test from spamming a screen of warnings.
    api: { ...actual.api, saveAppConfig: async () => {}, appendFile: vi.fn(async () => {}) },
    focusApi: focusMock,
  };
});

const { useFocusStore } = await import("./store");
const { useAppStore } = await import("@/state/appStore");
const { api } = await import("@/lib/tauri");
const { createTimerState } = await import("./timer");
const { dayKey } = await import("./schedule");
const { dayAfter, EXIT_REASON_MIN_CHARS } = await import("./exit");

const T0 = 1_700_000_000_000;
const TODAY = dayKey(new Date(T0));

/** `n` distinct Han characters: every code point of the CJK block is a different 字. */
function han(n: number): string {
  return Array.from({ length: n }, (_, i) => String.fromCodePoint(0x4e00 + i)).join("");
}

const start = () => useFocusStore.getState().start();
const exit = (reason: string) => useFocusStore.getState().exitCurrent(reason);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.mocked(api.appendFile).mockClear();
  useAppStore.setState({ homePath: "/home/.bnote", toast: null });
  useFocusStore.setState({
    timer: createTimerState(),
    schedule: { rest: {} },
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
    exitLedger: { day: TODAY, count: 0 },
    exitQuota: null,
  });
});

afterEach(async () => {
  // Let a stretch that may still be running finish, so the next case does not
  // inherit a tick of the previous fake clock.
  vi.setSystemTime(new Date(2026, 10, 7, 12, 10).getTime());
  await vi.advanceTimersByTimeAsync(2_000);
  vi.useRealTimers();
});

describe("the daily exit quota: cheap at first, doubling after it", () => {
  it("the fourth exit of the day demands two hundred distinct characters", async () => {
    for (let i = 0; i < 3; i++) {
      await start();
      expect((await exit(han(EXIT_REASON_MIN_CHARS))).ok).toBe(true);
    }
    expect(useFocusStore.getState().exitLedger).toEqual({ day: TODAY, count: 3 });

    await start();
    const result = await exit(han(EXIT_REASON_MIN_CHARS));
    expect(result.ok).toBe(false);
    expect(result.message).toContain("200");
    // A rejected reason spends nothing: the stretch runs on and the ledger
    // stays where it was.
    expect(useFocusStore.getState().timer.phase).toBe("focus");
    expect(useFocusStore.getState().exitLedger.count).toBe(3);
  });

  it("two hundred characters pass once the quota is used up, and the next exit needs four hundred", async () => {
    for (let i = 0; i < 3; i++) {
      await start();
      await exit(han(EXIT_REASON_MIN_CHARS));
    }
    await start();
    expect((await exit(han(200))).ok).toBe(true);
    expect(useFocusStore.getState().exitLedger).toEqual({ day: TODAY, count: 4 });

    await start();
    const fifth = await exit(han(200));
    expect(fifth.ok).toBe(false);
    expect(fifth.message).toContain("400");
  });

  it("the count survives a restart of the same day", async () => {
    await useFocusStore.getState().restore(undefined, undefined, undefined, {
      day: TODAY,
      count: 3,
    });
    await start();
    const result = await exit(han(EXIT_REASON_MIN_CHARS));
    expect(result.ok).toBe(false);
    expect(result.message).toContain("200");
  });

  it("a count of another day starts over", async () => {
    await useFocusStore.getState().restore(undefined, undefined, undefined, {
      day: "2020-01-01",
      count: 9,
    });
    await start();
    expect((await exit(han(EXIT_REASON_MIN_CHARS))).ok).toBe(true);
    expect(useFocusStore.getState().exitLedger).toEqual({ day: TODAY, count: 1 });
  });

  it("a quota bought for tomorrow never loosens today", async () => {
    useFocusStore.getState().setTomorrowQuota(5);
    expect(useFocusStore.getState().exitQuota).toEqual({
      day: dayAfter(new Date(T0), 1),
      limit: 5,
    });

    for (let i = 0; i < 3; i++) {
      await start();
      expect((await exit(han(EXIT_REASON_MIN_CHARS))).ok).toBe(true);
    }
    // Today was fixed before the purchase: the quota is still three.
    await start();
    expect((await exit(han(EXIT_REASON_MIN_CHARS))).ok).toBe(false);
  });

  it("the bought quota is in force on its own day and the ledger starts over", async () => {
    useFocusStore.getState().setTomorrowQuota(5);
    vi.setSystemTime(new Date(T0).getTime() + 24 * 60 * 60_000);

    for (let i = 0; i < 5; i++) {
      await start();
      expect((await exit(han(EXIT_REASON_MIN_CHARS))).ok).toBe(true);
    }
    await start();
    const sixth = await exit(han(EXIT_REASON_MIN_CHARS));
    expect(sixth.ok).toBe(false);
    expect(sixth.message).toContain("200");
  });

  it("saving the default clears the override, and a spent one is dropped on restore", async () => {
    useFocusStore.getState().setTomorrowQuota(5);
    useFocusStore.getState().setTomorrowQuota(3);
    expect(useFocusStore.getState().exitQuota).toBeNull();

    await useFocusStore.getState().restore(undefined, undefined, undefined, undefined, {
      day: "2020-01-01",
      limit: 9,
    });
    expect(useFocusStore.getState().exitQuota).toBeNull();

    const tomorrow = dayAfter(new Date(T0), 1);
    await useFocusStore.getState().restore(undefined, undefined, undefined, undefined, {
      day: tomorrow,
      limit: 5,
    });
    expect(useFocusStore.getState().exitQuota).toEqual({ day: tomorrow, limit: 5 });
  });
});
