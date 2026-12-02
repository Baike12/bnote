import { describe, expect, it } from "vitest";
import {
  DEFAULT_REPEAT,
  defaultOneShot,
  formatDateTime,
  formatNextRun,
  fromDateTimeLocal,
  parseRepeat,
  presetCron,
  scheduleLabel,
  toDateTimeLocal,
  WEEKDAY_LABELS,
} from "./schedule";

describe("presetCron", () => {
  it("emits the canonical expression for every preset", () => {
    expect(presetCron({ ...DEFAULT_REPEAT, kind: "minutely", interval: 15 })).toBe("*/15 * * * *");
    expect(presetCron({ ...DEFAULT_REPEAT, kind: "hourly", minute: 7 })).toBe("7 * * * *");
    expect(presetCron({ ...DEFAULT_REPEAT, kind: "daily", hour: 9, minute: 30 })).toBe(
      "30 9 * * *",
    );
    expect(presetCron({ ...DEFAULT_REPEAT, kind: "weekdays", hour: 8, minute: 5 })).toBe(
      "5 8 * * 1-5",
    );
  });

  it("sorts and dedupes weekly days, folds a full week into *", () => {
    expect(
      presetCron({ ...DEFAULT_REPEAT, kind: "weekly", hour: 9, minute: 0, days: [3, 1, 1] }),
    ).toBe("0 9 * * 1,3");
    expect(presetCron({ ...DEFAULT_REPEAT, kind: "weekly", days: [0, 1, 2, 3, 4, 5, 6] })).toBe(
      "0 9 * * *",
    );
    expect(presetCron({ ...DEFAULT_REPEAT, kind: "weekly", days: [] })).toBeNull();
  });

  it("clamps out-of-range values instead of producing an invalid cron", () => {
    expect(presetCron({ ...DEFAULT_REPEAT, kind: "minutely", interval: 0 })).toBe("*/1 * * * *");
    expect(presetCron({ ...DEFAULT_REPEAT, kind: "daily", hour: 99, minute: -1 })).toBe(
      "0 23 * * *",
    );
  });
});

describe("parseRepeat", () => {
  it("round-trips every preset the editor can emit", () => {
    for (const repeat of [
      { ...DEFAULT_REPEAT, kind: "minutely" as const, interval: 5 },
      { ...DEFAULT_REPEAT, kind: "hourly" as const, minute: 12 },
      { ...DEFAULT_REPEAT, kind: "daily" as const, hour: 21, minute: 45 },
      { ...DEFAULT_REPEAT, kind: "weekdays" as const, hour: 8, minute: 0 },
      { ...DEFAULT_REPEAT, kind: "weekly" as const, days: [1, 3, 5] },
    ]) {
      const cron = presetCron(repeat);
      expect(cron).not.toBeNull();
      expect(parseRepeat(cron!)).toEqual(repeat);
    }
  });

  it("anything else is custom", () => {
    expect(parseRepeat("0 9 1 * *").kind).toBe("custom");
    expect(parseRepeat("0 9 * 6 1").kind).toBe("custom");
  });
});

describe("labels", () => {
  it("describes stored schedules in user terms", () => {
    expect(scheduleLabel({ kind: "cron", expr: "*/20 * * * *" })).toBe("每 20 分钟");
    expect(scheduleLabel({ kind: "cron", expr: "5 * * * *" })).toBe("每小时第 5 分");
    expect(scheduleLabel({ kind: "cron", expr: "30 9 * * *" })).toBe("每天 09:30");
    expect(scheduleLabel({ kind: "cron", expr: "0 8 * * 1-5" })).toBe("工作日 08:00");
    expect(scheduleLabel({ kind: "cron", expr: "0 8 * * 2,4" })).toBe(
      `每${WEEKDAY_LABELS[2]}、${WEEKDAY_LABELS[4]} 08:00`,
    );
    expect(scheduleLabel({ kind: "cron", expr: "0 9 1 * *" })).toBe("cron 0 9 1 * *");
  });

  it("formats a one-shot instant in local time", () => {
    const at = new Date(2026, 11, 3, 9, 5).getTime();
    expect(scheduleLabel({ kind: "at", atMs: at })).toBe("一次性 · 2026-12-03 09:05");
  });
});

describe("formatting", () => {
  it("formats absolute local time", () => {
    const at = new Date(2026, 0, 2, 3, 4).getTime();
    expect(formatDateTime(at)).toBe("2026-01-02 03:04");
  });

  it("adds a relative hint to the next run", () => {
    const now = new Date(2026, 0, 2, 3, 0).getTime();
    const at = new Date(2026, 0, 2, 3, 25).getTime();
    expect(formatNextRun(at, now)).toBe("2026-01-02 03:25(25 分钟后)");
    expect(formatNextRun(at, at)).toBe("2026-01-02 03:25");
  });

  it("round-trips the datetime-local input value", () => {
    const at = new Date(2026, 5, 7, 18, 9).getTime();
    expect(toDateTimeLocal(at)).toBe("2026-06-07T18:09");
    expect(fromDateTimeLocal("2026-06-07T18:09")).toBe(at);
    expect(fromDateTimeLocal("not a date")).toBeNaN();
  });

  it("defaults a one-shot an hour ahead on the next minute", () => {
    const now = new Date(2026, 0, 2, 3, 0, 30).getTime();
    expect(defaultOneShot(now)).toBe(new Date(2026, 0, 2, 4, 1).getTime());
  });
});
