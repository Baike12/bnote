import { describe, expect, it } from "vitest";
import {
  UNIT_ESTIMATE,
  UNIT_GAP,
  UNIT_OVERSCAN,
  anchorAt,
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
