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
import { unitKey, type TranscriptUnit } from "./transcriptUnits";

const units: TranscriptUnit[] = [
  { start: 0, end: 2 },
  { start: 2, end: 4 },
  { start: 4, end: 6 },
  { start: 6, end: 8 },
];

describe("unitGeometry", () => {
  it("uses measured heights and the estimate for unknown units, separated by the gap", () => {
    const geometry = unitGeometry(units, new Map([["0", 100]]));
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
      ["0", 100],
      ["2", 100],
      ["4", 100],
      ["6", 100],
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
      ["0", 100],
      ["2", 200],
      ["4", 300],
      ["6", 400],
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
  // (its previous measurement, or the estimate for a unit never mounted).
  // (rectTop, before, viewportTop, delta)

  it("pays the first measurement of a unit above the viewport", () => {
    // Top -1000, estimate 220 → its estimated bottom was -780, above the top.
    // It measured 700 → every visible row moved down by 480.
    expect(measurementShift(-1000, 220, 0, 480)).toBe(480);
  });

  it("pays a first measurement whose estimated box ended above the top edge", () => {
    // Top -300, estimate 220 → old bottom -80, above the anchor. The real
    // height straddles the edge, but the anchor (the rows below the estimate)
    // did move by the whole delta.
    expect(measurementShift(-300, 220, 0, 900)).toBe(900);
  });

  it("leaves a first measurement whose estimated box reaches into the viewport alone", () => {
    // Top -100, estimate 220 → old bottom 120: the anchor sits inside the
    // unit's estimated box, so the unit's own content did not move. Paying the
    // delta here dragged the view by the height of the tall live rows (an html
    // preview mounting at its real height).
    expect(measurementShift(-100, 220, 0, 7000)).toBe(0);
    expect(measurementShift(0, 220, 0, 300)).toBe(0);
    expect(measurementShift(120, 220, 0, 300)).toBe(0);
  });

  it("pays a re-measured unit that sat entirely above the viewport", () => {
    // Old bottom = top + previous height: -300 + 220 = -80 ≤ 0.
    expect(measurementShift(-300, 220, 0, 900)).toBe(900);
  });

  it("leaves a re-measured unit that straddles the top edge to the block observer", () => {
    // Old bottom = -300 + 500 = 200 > 0: the anchor is inside the unit.
    expect(measurementShift(-300, 500, 0, 400)).toBe(0);
  });

  it("pays a shrink the same way as growth", () => {
    expect(measurementShift(-1000, 800, 0, -500)).toBe(-500);
  });

  it("does nothing when the measurement is unchanged", () => {
    expect(measurementShift(-1000, 800, 0, 0)).toBe(0);
  });
});

describe("sliced turn units", () => {
  const sliced: TranscriptUnit[] = [
    { start: 0, end: 2, blockEnd: 8 },
    { start: 1, end: 2, blockStart: 8, blockEnd: 16 },
    { start: 1, end: 2, blockStart: 16 },
  ];
  const geometry = unitGeometry(
    sliced,
    new Map([
      ["0", 100],
      ["1:8", 200],
      ["1:16", 300],
    ]),
  );

  it("gives every slice of one entry its own key and height slot", () => {
    expect(sliced.map(unitKey)).toEqual(["0", "1:8", "1:16"]);
    expect(geometry.starts).toEqual([0, 112, 324]);
    expect(geometry.heights).toEqual([100, 200, 300]);
  });

  it("anchors to the slice that carries the block offset and restores it", () => {
    const anchor = anchorAt(sliced, geometry, 150);
    expect(anchor).toEqual({ start: 1, block: 8, delta: 112 - 150 });
    expect(scrollTopForAnchor(sliced, geometry, anchor!, 16)).toBe(16 + 150);
    // A unit without a block offset is the turn's first slice (start 0 here).
    expect(scrollTopForAnchor(sliced, geometry, { start: 0, delta: 0 }, 16)).toBe(16);
    // A block offset no slice carries means the place is gone.
    expect(scrollTopForAnchor(sliced, geometry, { start: 1, block: 4, delta: 0 }, 16)).toBeNull();
  });
});
