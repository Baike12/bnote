import { describe, expect, it } from "vitest";
import {
  UNIT_ESTIMATE,
  UNIT_GAP,
  UNIT_OVERSCAN,
  anchorAt,
  measurementShift,
  scrollTopForAnchor,
  unitGeometry,
  visibleUnitRange,
} from "./transcriptVirtual";
import type { TranscriptUnit } from "./transcriptUnits";

const units: TranscriptUnit[] = [
  { start: 0, end: 2 },
  { start: 2, end: 4 },
  { start: 4, end: 6 },
  { start: 6, end: 8 },
];

describe("unitGeometry", () => {
  it("uses measured heights and the estimate for unknown units, separated by the gap", () => {
    const geometry = unitGeometry(units, new Map([[0, 100]]));
    expect(geometry.starts).toEqual([
      0,
      100 + UNIT_GAP,
      100 + UNIT_GAP * 2 + UNIT_ESTIMATE,
      100 + UNIT_GAP * 3 + UNIT_ESTIMATE * 2,
    ]);
    expect(geometry.heights).toEqual([100, UNIT_ESTIMATE, UNIT_ESTIMATE, UNIT_ESTIMATE]);
    expect(geometry.total).toBe(100 + UNIT_GAP * 4 + UNIT_ESTIMATE * 3);
  });

  it("is empty for no units", () => {
    expect(unitGeometry([], new Map())).toEqual({ starts: [], heights: [], total: 0 });
  });
});

describe("visibleUnitRange", () => {
  const geometry = unitGeometry(
    units,
    new Map([
      [0, 100],
      [2, 100],
      [4, 100],
      [6, 100],
    ]),
  );
  // starts = 0, 112, 224, 336; each unit 100 + 12 gap → total 448.

  it("mounts the viewport plus the overscan on both sides", () => {
    const range = visibleUnitRange(geometry, 112, 100);
    expect(range).toEqual({ first: 0, last: 3 });
  });

  it("keeps the overscan bounded by the list", () => {
    const range = visibleUnitRange(geometry, 0, 100, 1);
    expect(range).toEqual({ first: 0, last: 1 });
    const tail = visibleUnitRange(geometry, 348, 100, 1);
    expect(tail).toEqual({ first: 2, last: 3 });
  });

  it("renders at least one unit when the viewport is empty", () => {
    expect(visibleUnitRange(geometry, 0, 0, 0)).toEqual({ first: 0, last: 0 });
  });

  it("has an empty range for an empty list", () => {
    expect(visibleUnitRange(unitGeometry([], new Map()), 0, 800)).toEqual({ first: 0, last: -1 });
  });

  it("defaults to the ZCode overscan", () => {
    const range = visibleUnitRange(geometry, 112, 100);
    expect(range.first).toBe(Math.max(0, 1 - UNIT_OVERSCAN));
    expect(range.last).toBe(Math.min(3, 1 + UNIT_OVERSCAN));
  });
});

describe("anchorAt / scrollTopForAnchor", () => {
  const geometry = unitGeometry(
    units,
    new Map([
      [0, 100],
      [2, 200],
      [4, 300],
      [6, 400],
    ]),
  );
  const padTop = 16;

  it("round-trips a content offset", () => {
    const anchor = anchorAt(units, geometry, 130);
    expect(anchor).toEqual({ start: 2, delta: 112 - 130 });
    const scrollTop = scrollTopForAnchor(units, geometry, anchor!, padTop);
    expect(scrollTop).toBe(padTop + 130);
  });

  it("anchors the viewport padding above the first unit", () => {
    const anchor = anchorAt(units, geometry, 0);
    expect(anchor).toEqual({ start: 0, delta: 0 });
    expect(scrollTopForAnchor(units, geometry, anchor!, padTop)).toBe(padTop);
  });

  it("anchors inside the top padding too, so a restore keeps the exact offset", () => {
    const anchor = anchorAt(units, geometry, -10);
    expect(anchor).toEqual({ start: 0, delta: 10 });
    expect(scrollTopForAnchor(units, geometry, anchor!, padTop)).toBe(padTop - 10);
  });

  it("returns null when the anchored unit no longer exists", () => {
    expect(scrollTopForAnchor(units, geometry, { start: 99, delta: 0 }, padTop)).toBeNull();
  });

  it("never yields a negative scrollTop", () => {
    expect(scrollTopForAnchor(units, geometry, { start: 0, delta: 500 }, padTop)).toBe(0);
  });

  it("has no anchor for an empty transcript", () => {
    expect(anchorAt([], unitGeometry([], new Map()), 0)).toBeNull();
  });
});

describe("measurementShift", () => {
  // The viewport top is 0. `before` is the height the last render assumed
  // (measurement, or the estimate for a unit that had never been mounted).
  // (rectTop, before, viewportTop, delta, first)

  it("pays the first measurement of a unit above the viewport", () => {
    // Top -1000, estimate 220 → its estimated bottom was -780, above the top.
    // It measured 700 → the rows below moved down by 480.
    expect(measurementShift(-1000, 220, 0, 480, true)).toBe(480);
  });

  it("pays a first measurement that straddles the top edge", () => {
    // The estimate placed it above; its real top is still above the viewport
    // top while its bottom is not. Its own content is new, so paying the
    // delta keeps the rows the reader was reading below it in place.
    expect(measurementShift(-300, 220, 0, 900, true)).toBe(900);
  });

  it("leaves a first measurement at or below the viewport top alone", () => {
    expect(measurementShift(0, 220, 0, 300, true)).toBe(0);
    expect(measurementShift(120, 220, 0, 300, true)).toBe(0);
  });

  it("pays a re-measured unit that sat entirely above the viewport", () => {
    // Old bottom = top + previous height: -300 + 220 = -80 ≤ 0.
    expect(measurementShift(-300, 220, 0, 900, false)).toBe(900);
  });

  it("leaves a re-measured unit that straddles the top edge to the block observer", () => {
    // Old bottom = -300 + 500 = 200 > 0: growth may sit on either side of the
    // reader's eyes.
    expect(measurementShift(-300, 500, 0, 400, false)).toBe(0);
  });

  it("pays a shrink the same way as growth", () => {
    expect(measurementShift(-1000, 800, 0, -500, true)).toBe(-500);
  });

  it("does nothing when the measurement is unchanged", () => {
    expect(measurementShift(-1000, 800, 0, 0, true)).toBe(0);
  });
});
