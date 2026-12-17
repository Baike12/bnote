import { describe, expect, it } from "vitest";
import {
  alignmentDelta,
  boxFromRect,
  boxOf,
  centerDelta,
  centerOf,
  clippedArea,
  formatBox,
  gapBetween,
  insetBox,
  isInside,
  isLeftOf,
  isPointInBox,
  isVisible,
  overlapArea,
  overlaps,
  protrusion,
} from "./geometry";

describe("box geometry", () => {
  const a = boxOf(10, 20, 100, 50); // 10..110, 20..70

  it("builds boxes from rects and edges", () => {
    expect(boxFromRect({ left: 10, top: 20, width: 100, height: 50 })).toEqual(a);
    expect(a).toEqual({ left: 10, top: 20, right: 110, bottom: 70, width: 100, height: 50 });
    expect(formatBox(a)).toBe("[x 10..110, y 20..70, 100×50]");
  });

  it("reports visibility and positive sizes", () => {
    expect(isVisible(a)).toBe(true);
    expect(isVisible(boxOf(0, 0, 0, 10))).toBe(false);
    expect(isVisible(boxOf(0, 0, 1, 1), 2)).toBe(false);
  });

  it("computes centers, insets and centers deltas", () => {
    expect(centerOf(a)).toEqual({ x: 60, y: 45 });
    expect(insetBox(a, 5)).toEqual(boxOf(15, 25, 90, 40));
    const b = boxOf(20, 30, 100, 50);
    expect(centerDelta(a, b)).toEqual({ x: -10, y: -10 });
    expect(alignmentDelta(a, b, "left")).toBe(-10);
    expect(alignmentDelta(a, b, "centerX")).toBe(-10);
  });

  it("checks containment with a tolerance for subpixel edges", () => {
    expect(isInside(a, boxOf(0, 0, 200, 200))).toBe(true);
    expect(isInside(a, boxOf(0, 0, 109.8, 200))).toBe(true);
    expect(isInside(a, boxOf(0, 0, 109, 200))).toBe(false);
    expect(protrusion(a, boxOf(0, 0, 109.8, 200))).toBeCloseTo(0.2);
    expect(isInside(a, boxOf(0, 0, 109, 200), 0.5)).toBe(false);
    expect(isInside(a, boxOf(0, 0, 109.4, 200), 0.7)).toBe(true);
    expect(isPointInBox({ x: 10, y: 20 }, a)).toBe(true);
    expect(isPointInBox({ x: 110.1, y: 70 }, a)).toBe(false);
    expect(isPointInBox({ x: 110.1, y: 70 }, a, 0.5)).toBe(true);
  });

  it("distinguishes touching edges from real overlap", () => {
    const right = boxOf(110, 20, 50, 50);
    expect(overlapArea(a, right)).toBe(0);
    expect(overlaps(a, right)).toBe(false);
    expect(isLeftOf(a, right)).toBe(true);
    expect(gapBetween(a, right, "x")).toBe(0);

    const overlapping = boxOf(100, 20, 50, 50);
    expect(overlapArea(a, overlapping)).toBe(10 * 50);
    expect(overlaps(a, overlapping)).toBe(true);
    expect(isLeftOf(a, overlapping)).toBe(false);
    expect(gapBetween(a, overlapping, "x")).toBe(-10);
  });

  it("clips content to a container for visibility checks", () => {
    const clip = boxOf(0, 0, 50, 50);
    expect(clippedArea(a, clip)).toBe(40 * 30);
    expect(clippedArea(boxOf(100, 100, 10, 10), clip)).toBe(0);
  });
});
