import { describe, expect, it } from "vitest";
import { collapsedCount, type MetaFitSpec } from "./metaOverflow";

const base: MetaFitSpec = {
  widths: [50, 40, 24, 60, 70],
  available: 1000,
  gap: 7,
  overflowWidth: 22,
  tailWidth: 28,
};

describe("collapsedCount", () => {
  it("keeps everything visible when the row fits", () => {
    expect(collapsedCount(base)).toBe(0);
  });

  it("collapses from the left, one item at a time", () => {
    // Full width: 50+40+24+60+70 + 28 + 5 gaps = 307.
    expect(collapsedCount({ ...base, available: 307 })).toBe(0);
    expect(collapsedCount({ ...base, available: 306 })).toBe(1);
    // 40+24+60+70 + 22 + 28 + 5 gaps = 279 (the trigger keeps the child count).
    expect(collapsedCount({ ...base, available: 279 })).toBe(1);
    expect(collapsedCount({ ...base, available: 278 })).toBe(2);
    // 24+60+70 + 22 + 28 + 4 gaps = 232.
    expect(collapsedCount({ ...base, available: 232 })).toBe(2);
    expect(collapsedCount({ ...base, available: 231 })).toBe(3);
  });

  it("keeps the trailing control visible when everything collapses", () => {
    // Only the overflow trigger and the send button: 22 + 28 + 7 = 57.
    expect(collapsedCount({ ...base, available: 57 })).toBe(5);
    expect(collapsedCount({ ...base, available: 40 })).toBe(5);
  });

  it("leaves the row untouched when it has no measured width", () => {
    expect(collapsedCount({ ...base, available: 0 })).toBe(0);
    expect(collapsedCount({ ...base, available: Number.NaN })).toBe(0);
  });

  it("treats a non-finite item width as zero and an empty row as fitting", () => {
    expect(collapsedCount({ ...base, widths: [Number.NaN, 40], available: 200 })).toBe(0);
    expect(collapsedCount({ ...base, widths: [], available: 28 })).toBe(0);
  });

  it("does not report a collapse that hides nothing when only the tail is present", () => {
    expect(collapsedCount({ ...base, widths: [], available: 10 })).toBe(0);
  });
});
