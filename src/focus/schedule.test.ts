import { describe, expect, it } from "vitest";
import {
  applyRestSelection,
  blockId,
  blockStart,
  breakBlockAt,
  cycleId,
  dayKey,
  emptySchedule,
  focusBlockAt,
  isRestHour,
  normalizeSchedule,
  pruneBefore,
  setRestHour,
  windowDays,
  type FocusSchedule,
} from "./schedule";

const DAY = "2026-11-07";

function schedule(rest: Record<string, number[]>): FocusSchedule {
  return { rest };
}

/** Local instant, so the test is independent of the machine's time zone. */
function at(day: string, hour: number, minute = 0, second = 0): number {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d, hour, minute, second).getTime();
}

describe("the two visible days", () => {
  it("starts on the local date of now and adds the next one, not 24h steps", () => {
    expect(windowDays(new Date(2026, 10, 7, 12))).toEqual(["2026-11-07", "2026-11-08"]);
  });

  it("crosses a month and a year boundary instead of stopping at it", () => {
    expect(windowDays(new Date(2026, 11, 31, 12))).toEqual(["2026-12-31", "2027-01-01"]);
    expect(windowDays(new Date(2026, 0, 30, 12))).toEqual(["2026-01-30", "2026-01-31"]);
  });

  it("builds the key from the local date, not from UTC", () => {
    // 00:30 local is still the previous UTC day in the Americas: the key must
    // follow the wall clock the grid is drawn in.
    expect(dayKey(new Date(2026, 10, 7, 0, 30))).toBe(DAY);
  });
});

describe("normalizing a persisted plan", () => {
  it("keeps valid days and sorts the hours", () => {
    expect(normalizeSchedule({ rest: { [DAY]: [12, 9, 9] } })).toEqual({
      rest: { [DAY]: [9, 12] },
    });
  });

  it("drops impossible dates, non-integers, out-of-range hours and empty days", () => {
    const raw = {
      rest: {
        "2026-02-31": [9],
        nope: [9],
        [DAY]: [9, 24, -1, 8.5, "9", 10],
        "2026-11-08": [],
      },
    };
    expect(normalizeSchedule(raw)).toEqual({ rest: { [DAY]: [9, 10] } });
  });

  it("treats a missing or malformed payload as an empty plan", () => {
    expect(normalizeSchedule(undefined)).toEqual(emptySchedule());
    expect(normalizeSchedule(null)).toEqual(emptySchedule());
    expect(normalizeSchedule({ rest: [] })).toEqual(emptySchedule());
  });

  it("ignores the old allowlist shape (`days`): that plan meant the opposite", () => {
    expect(normalizeSchedule({ days: { [DAY]: [9, 10] } })).toEqual(emptySchedule());
  });
});

describe("pruning the past", () => {
  it("drops days before today and keeps today and later", () => {
    const base = schedule({ "2026-11-06": [9], [DAY]: [10], "2026-11-08": [11] });
    expect(pruneBefore(base, DAY)).toEqual({
      rest: { [DAY]: [10], "2026-11-08": [11] },
    });
  });

  it("returns the same object when nothing is before today", () => {
    const base = schedule({ [DAY]: [10] });
    expect(pruneBefore(base, DAY)).toBe(base);
  });
});

describe("saving a selection", () => {
  it("replaces the two visible days and drops older ones", () => {
    const base = schedule({ "2026-11-06": [9], [DAY]: [9, 10] });
    const result = applyRestSelection(
      base,
      [DAY, "2026-11-08"],
      [
        { day: DAY, hour: 23 },
        { day: "2026-11-08", hour: 0 },
        { day: "2026-11-08", hour: 7 },
      ],
    );
    expect(result.rest).toBe(3);
    expect(result.schedule).toEqual({
      rest: { [DAY]: [23], "2026-11-08": [0, 7] },
    });
  });

  it("cancels a rest hour by saving a selection without it", () => {
    const base = schedule({ [DAY]: [9] });
    const result = applyRestSelection(base, [DAY, "2026-11-08"], []);
    expect(result.rest).toBe(0);
    expect(result.schedule).toEqual(emptySchedule());
  });

  it("is idempotent: an unchanged selection returns the same object", () => {
    const base = schedule({ [DAY]: [9] });
    const same = applyRestSelection(base, [DAY, "2026-11-08"], [{ day: DAY, hour: 9 }]);
    expect(same.schedule).toBe(base);
    expect(same.rest).toBe(1);
  });

  it("ignores cells outside the visible days and out of range", () => {
    const base = emptySchedule();
    const result = applyRestSelection(
      base,
      [DAY, "2026-11-08"],
      [
        { day: "2026-11-20", hour: 9 },
        { day: DAY, hour: 24 },
        { day: DAY, hour: -1 },
        { day: "2026-02-31", hour: 9 },
      ],
    );
    expect(result.rest).toBe(0);
    expect(result.schedule).toBe(base);
  });

  it("a selection saves only the visible days and keeps the rest of the plan intact", () => {
    // The plan reaches past the two-day window: saving the window must not
    // silently delete the rest hours of the later days.
    const base = schedule({ [DAY]: [9], "2026-11-20": [5] });
    const result = applyRestSelection(base, [DAY, "2026-11-08"], [{ day: DAY, hour: 10 }]);
    expect(result.schedule).toEqual({ rest: { [DAY]: [10], "2026-11-20": [5] } });
  });
});

describe("one cell at a time", () => {
  const NEXT = "2026-11-08";

  it("adds exactly the clicked hour and leaves the rest of the window alone", () => {
    const base = schedule({ [DAY]: [9], [NEXT]: [7] });
    const result = setRestHour(base, [DAY, NEXT], { day: DAY, hour: 12 }, true);
    expect(result.schedule).toEqual({ rest: { [DAY]: [9, 12], [NEXT]: [7] } });
  });

  it("takes one hour back to focus and keeps its neighbours", () => {
    const base = schedule({ [DAY]: [9, 10] });
    const result = setRestHour(base, [DAY, NEXT], { day: DAY, hour: 9 }, false);
    expect(result.schedule).toEqual({ rest: { [DAY]: [10] } });
  });

  it("is idempotent: writing the state a cell already has returns the same object", () => {
    const base = schedule({ [DAY]: [9] });
    expect(setRestHour(base, [DAY, NEXT], { day: DAY, hour: 9 }, true).schedule).toBe(base);
    expect(setRestHour(base, [DAY, NEXT], { day: DAY, hour: 10 }, false).schedule).toBe(base);
  });

  it("drops days before the window, like the whole-selection write", () => {
    const base = schedule({ "2026-11-06": [9], [DAY]: [9] });
    const result = setRestHour(base, [DAY, NEXT], { day: DAY, hour: 12 }, true);
    expect(result.schedule).toEqual({ rest: { [DAY]: [9, 12] } });
  });

  it("ignores a cell outside the visible days", () => {
    const base = schedule({ [DAY]: [9] });
    expect(setRestHour(base, [DAY, NEXT], { day: "2026-11-20", hour: 9 }, true).schedule).toBe(
      base,
    );
  });

  it("keeps the rest hours of later days intact", () => {
    const base = schedule({ [DAY]: [9], "2026-11-20": [5] });
    const result = setRestHour(base, [DAY, NEXT], { day: DAY, hour: 10 }, true);
    expect(result.schedule).toEqual({ rest: { [DAY]: [9, 10], "2026-11-20": [5] } });
  });
});

describe("block geometry", () => {
  it("maps an hour to its local wall-clock start", () => {
    expect(blockStart(DAY, 9)).toBe(at(DAY, 9));
    expect(blockStart("2026-11-08", 0)).toBe(at("2026-11-08", 0));
    expect(blockStart("2026-02-31", 9)).toBeNull();
  });

  it("puts one pomodoro cycle in every hour that is not marked as rest", () => {
    const empty = emptySchedule();
    expect(focusBlockAt(empty, at(DAY, 9))?.end).toBe(at(DAY, 9, 50));
    expect(focusBlockAt(empty, at(DAY, 9, 30))?.end).toBe(at(DAY, 9, 50));
    expect(focusBlockAt(empty, at(DAY, 9, 30))?.cycle).toBe(0);
    expect(focusBlockAt(empty, at(DAY, 3, 10))?.cell).toEqual({ day: DAY, hour: 3 });
    expect(focusBlockAt(schedule({ [DAY]: [9] }), at(DAY, 9))).toBeNull();
    expect(focusBlockAt(schedule({ [DAY]: [9] }), at(DAY, 10))?.cell).toEqual({
      day: DAY,
      hour: 10,
    });
  });

  it("is active only inside the 50-minute focus window", () => {
    const empty = emptySchedule();
    expect(focusBlockAt(empty, at(DAY, 8, 59, 59))).toBeNull();
    expect(focusBlockAt(empty, at(DAY, 9, 49, 59))).not.toBeNull();
    expect(focusBlockAt(empty, at(DAY, 9, 50))).toBeNull();
    expect(focusBlockAt(empty, at(DAY, 9, 59, 59))).toBeNull();
    expect(isRestHour(schedule({ [DAY]: [9] }), DAY, 9)).toBe(true);
    expect(isRestHour(empty, DAY, 9)).toBe(false);
  });

  it("reports the break after the focus window with the block's end", () => {
    const empty = emptySchedule();
    expect(breakBlockAt(empty, at(DAY, 9, 10))).toBeNull();
    expect(breakBlockAt(empty, at(DAY, 9, 50))?.cycleEnd).toBe(at(DAY, 10));
    expect(breakBlockAt(empty, at(DAY, 9, 59, 59))?.cycleEnd).toBe(at(DAY, 10));
    // A rest hour has no cycles at all, so no break either.
    expect(breakBlockAt(schedule({ [DAY]: [9] }), at(DAY, 9, 55))).toBeNull();
  });

  it("identifies an hour and its cycle", () => {
    const empty = emptySchedule();
    const block = focusBlockAt(empty, at(DAY, 9));
    expect(blockId({ day: DAY, hour: 9 })).toBe("2026-11-07:9");
    expect(block === null ? null : cycleId(block)).toBe("2026-11-07:9:0");
  });
});
