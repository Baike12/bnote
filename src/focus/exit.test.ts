import { describe, expect, it } from "vitest";
import { checkExitReason, EXIT_REASON_MIN_CHARS, reasonChars } from "./exit";

/** A typed reason of 21 distinct characters: passes every rule. */
const GOOD = "今天身体不舒服需要去医院检查一下顺便开点药";

describe("the exit reason", () => {
  it("rejects anything shorter than twenty characters, whitespace not counted", () => {
    const short = "今天需要休息";
    const verdict = checkExitReason(short);
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain(String(EXIT_REASON_MIN_CHARS));

    // Spaces cannot pad the count up to the minimum.
    const padded = "今 天 需 要 休 息";
    expect(checkExitReason(padded).ok).toBe(false);
    expect(reasonChars(padded)).toHaveLength(6);
  });

  it("accepts a reason at the minimum length", () => {
    const twenty = [...GOOD].slice(0, EXIT_REASON_MIN_CHARS).join("");
    expect([...twenty]).toHaveLength(EXIT_REASON_MIN_CHARS);
    expect(checkExitReason(twenty)).toEqual({ ok: true, message: "" });
  });

  it("rejects a reason that repeats one character in a row", () => {
    expect(checkExitReason("啊".repeat(20)).ok).toBe(false);
    expect(checkExitReason(`${GOOD}，好好休息`).ok).toBe(false);
    expect(checkExitReason(`${GOOD}，休息`).ok).toBe(true);
  });

  it("counts characters, not UTF-16 units", () => {
    expect(reasonChars("🙂🎉")).toHaveLength(2);
    // A surrogate pair is one character: ten pairs make a twenty-character
    // reason with no run of repeats.
    expect(reasonChars("🙂🎉".repeat(10))).toHaveLength(20);
    expect(checkExitReason("🙂🎉".repeat(10)).ok).toBe(true);
    expect(checkExitReason("🙂🎉".repeat(9) + "🙂").ok).toBe(false);
  });
});
