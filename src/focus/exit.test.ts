import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXIT_QUOTA,
  EXIT_REASON_MIN_CHARS,
  MAX_EXIT_QUOTA,
  OVER_QUOTA_EXIT_CHARS,
  checkExitReason,
  dayAfter,
  exitAllowance,
  foreignChars,
  normalizeExitCount,
  normalizeExitQuota,
  quotaOverrideFor,
  reasonChars,
} from "./exit";

/** `n` distinct Han characters: the CJK block is fully assigned, so every code point is a different 字. */
function distinctHan(n: number): string {
  return Array.from({ length: n }, (_, i) => String.fromCodePoint(0x4e00 + i)).join("");
}

/** Twenty-one distinct characters: the smallest priced reason. */
const GOOD = "今天身体不舒服需要去医院检查一下顺便开点药";

const TODAY = "2026-12-11";

describe("the allowance of one day", () => {
  const ledger = (count: number) => ({ day: TODAY, count });

  it("inside the quota every exit costs the same twenty characters", () => {
    for (let used = 0; used < DEFAULT_EXIT_QUOTA; used++) {
      expect(exitAllowance(ledger(used), null, TODAY)).toEqual({
        used,
        quota: DEFAULT_EXIT_QUOTA,
        required: EXIT_REASON_MIN_CHARS,
        remaining: DEFAULT_EXIT_QUOTA - used,
      });
    }
  });

  it("past the quota the price starts at two hundred and doubles with every exit", () => {
    expect(exitAllowance(ledger(3), null, TODAY).required).toBe(OVER_QUOTA_EXIT_CHARS);
    expect(exitAllowance(ledger(4), null, TODAY).required).toBe(OVER_QUOTA_EXIT_CHARS * 2);
    expect(exitAllowance(ledger(5), null, TODAY).required).toBe(OVER_QUOTA_EXIT_CHARS * 4);
    expect(exitAllowance(ledger(3), null, TODAY).remaining).toBe(0);
  });

  it("a ledger of another day counts nothing", () => {
    expect(exitAllowance({ day: "2026-12-10", count: 6 }, null, TODAY)).toEqual({
      used: 0,
      quota: DEFAULT_EXIT_QUOTA,
      required: EXIT_REASON_MIN_CHARS,
      remaining: DEFAULT_EXIT_QUOTA,
    });
  });

  it("a quota override is read only on the day it names", () => {
    const today = { day: TODAY, limit: 5 };
    expect(exitAllowance(ledger(3), today, TODAY).required).toBe(EXIT_REASON_MIN_CHARS);
    expect(exitAllowance(ledger(5), today, TODAY).required).toBe(OVER_QUOTA_EXIT_CHARS);
    expect(exitAllowance(ledger(3), { day: "2026-12-12", limit: 5 }, TODAY).required).toBe(
      OVER_QUOTA_EXIT_CHARS,
    );
  });
});

describe("the one-day quota override", () => {
  it("is written for one day, clamped to the range the settings page offers", () => {
    expect(quotaOverrideFor(TODAY, 5)).toEqual({ day: TODAY, limit: 5 });
    expect(quotaOverrideFor(TODAY, 0)).toEqual({ day: TODAY, limit: 0 });
    expect(quotaOverrideFor(TODAY, -4)).toEqual({ day: TODAY, limit: 0 });
    expect(quotaOverrideFor(TODAY, 99)).toEqual({ day: TODAY, limit: MAX_EXIT_QUOTA });
    // Saving the default is the way back to "no exception".
    expect(quotaOverrideFor(TODAY, DEFAULT_EXIT_QUOTA)).toBeNull();
  });

  it("counts the next day across a month and a year boundary", () => {
    expect(dayAfter(new Date(2026, 11, 31, 23, 59), 1)).toBe("2027-01-01");
    expect(dayAfter(new Date(2026, 1, 28, 0, 0), 1)).toBe("2026-03-01");
  });

  it("drops malformed persisted data instead of trusting it", () => {
    expect(normalizeExitCount({ day: TODAY, count: 3 })).toEqual({ day: TODAY, count: 3 });
    expect(normalizeExitCount({ day: TODAY, count: -1 })).toBeNull();
    expect(normalizeExitCount({ day: TODAY, count: 1.5 })).toBeNull();
    expect(normalizeExitCount({ day: TODAY, count: "3" })).toBeNull();
    expect(normalizeExitCount({ day: "nope", count: 1 })).toBeNull();
    expect(normalizeExitCount(null)).toBeNull();
    // A hand-edited count cannot push the price past the 24 hours of a day.
    expect(normalizeExitCount({ day: TODAY, count: 10_000 })).toEqual({ day: TODAY, count: 24 });

    expect(normalizeExitQuota({ day: "2026-12-12", limit: 5 })).toEqual({
      day: "2026-12-12",
      limit: 5,
    });
    expect(normalizeExitQuota({ day: "2026-12-12", limit: 1.5 })).toBeNull();
    expect(normalizeExitQuota({ day: "2026-12-12", limit: "5" })).toBeNull();
    expect(normalizeExitQuota({ day: "2026-12-12", limit: 99 })).toEqual({
      day: "2026-12-12",
      limit: MAX_EXIT_QUOTA,
    });
    expect(normalizeExitQuota({ limit: 5 })).toBeNull();
  });
});

describe("the exit reason", () => {
  it("a reason of the required number of Chinese characters passes", () => {
    expect(checkExitReason(GOOD, EXIT_REASON_MIN_CHARS)).toEqual({ ok: true, message: "" });
    expect(checkExitReason(distinctHan(200), 200).ok).toBe(true);
  });

  it("rejects a reason shorter than the required count, whitespace not counted", () => {
    const verdict = checkExitReason("今天需要休息", EXIT_REASON_MIN_CHARS);
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain(String(EXIT_REASON_MIN_CHARS));
    expect(verdict.message).toContain("6");

    expect(reasonChars("今 天 需 要 休 息")).toHaveLength(6);
  });

  it("accepts one character short of the count only after the count is met", () => {
    const twenty = [...GOOD].slice(0, EXIT_REASON_MIN_CHARS).join("");
    expect(checkExitReason(twenty, EXIT_REASON_MIN_CHARS)).toEqual({ ok: true, message: "" });
    expect(checkExitReason(twenty, EXIT_REASON_MIN_CHARS + 1).ok).toBe(false);
  });

  it("rejects characters that are neither Chinese nor English", () => {
    expect(checkExitReason(`${GOOD}123`, EXIT_REASON_MIN_CHARS).message).toContain("中文和英文");
    expect(checkExitReason(GOOD, EXIT_REASON_MIN_CHARS)).toEqual({ ok: true, message: "" });
    expect(foreignChars(GOOD + "123")).toEqual(["1", "2", "3"]);
    // The message lists at most five offenders, whatever the input holds.
    expect(checkExitReason(GOOD + "123456", EXIT_REASON_MIN_CHARS).message).toContain("等");
    expect(foreignChars(GOOD + "🙂")).toEqual(["🙂"]);
    expect(foreignChars(GOOD + "かな")).toEqual(["か", "な"]);
    // Han characters alone disqualify nothing.
    expect(foreignChars(distinctHan(200))).toEqual([]);
  });

  it("lets English through without counting it", () => {
    expect(foreignChars(GOOD + " today")).toEqual([]);
    expect(reasonChars(GOOD + " today")).toHaveLength(21);
    expect(checkExitReason(GOOD + " today", EXIT_REASON_MIN_CHARS)).toEqual({
      ok: true,
      message: "",
    });
    // English is invisible to the count: two 字 stay two 字.
    expect(checkExitReason("今天 hello world", 2).ok).toBe(true);
    expect(checkExitReason("今天 hello world", 3).ok).toBe(false);
    // ...and invisible to adjacency, like punctuation.
    expect(checkExitReason("不 English 不", 2).ok).toBe(false);
  });

  it("lets punctuation and spacing through without counting them", () => {
    const spaced = "今天，身体不舒服。需要 去 医院！检查、一下，顺便……开点药";
    expect(reasonChars(spaced)).toHaveLength(21);
    expect(checkExitReason(spaced, 21).ok).toBe(true);
  });

  it("rejects a character that repeats its neighbour", () => {
    // Twenty counted characters with one pair touching: the count is met, the
    // no-neighbour rule is not.
    const fresh = distinctHan(18);
    const verdict = checkExitReason(fresh.slice(0, 9) + "啊啊" + fresh.slice(9), 20);
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain("啊");

    // Punctuation in between does not count as distance: these are neighbours.
    expect(checkExitReason(distinctHan(18) + "一，一", 20).ok).toBe(false);
  });

  it("lets a character come back later in the sentence", () => {
    // GOOD already says 不; saying it again at the end is prose, not padding.
    expect(checkExitReason(GOOD + "，不", EXIT_REASON_MIN_CHARS).ok).toBe(true);
    expect(checkExitReason(GOOD + "，休息", EXIT_REASON_MIN_CHARS).ok).toBe(true);
  });

  it("counts code points, not UTF-16 units", () => {
    // The astral Han block is one character per pair.
    const astral = Array.from({ length: 20 }, (_, i) => String.fromCodePoint(0x20000 + i)).join("");
    expect(reasonChars(astral)).toHaveLength(20);
    expect(checkExitReason(astral, 20).ok).toBe(true);
  });
});
