import { describe, expect, it } from "vitest";
import {
  DEFAULT_DAILY_WIDTH,
  DEFAULT_SIDE_WIDTH,
  MIN_CENTER_WIDTH,
  RESIZER_WIDTH,
  dragDailyEdge,
  dragSideEdge,
  dailyDividerWidth,
  minColumnWidth,
  normalizeDailyWidth,
  normalizeSideWidth,
  sideDividerWidth,
} from "./layoutModel";

const HOST = 1400;
const centerOf = (side: number, daily: number) => HOST - side - daily - RESIZER_WIDTH * 2;

describe("dragSideEdge", () => {
  it("the pointer position is the right edge of the navigation column (the offset counts from the line's current position)", () => {
    expect(dragSideEdge(320, HOST, DEFAULT_DAILY_WIDTH)).toBe(319);
  });

  it("the navigation column hits the 10% floor and stops getting narrower", () => {
    expect(dragSideEdge(0, HOST, DEFAULT_DAILY_WIDTH)).toBe(minColumnWidth(HOST));
  });

  it("the kanban hits the minimum usable width and stops, the daily note column width stays unchanged", () => {
    const daily = DEFAULT_DAILY_WIDTH;
    const side = dragSideEdge(HOST, HOST, daily);
    expect(centerOf(side, daily)).toBe(MIN_CENTER_WIDTH);
  });

  it("a window too narrow for three columns still returns the navigation lower bound, never a negative width", () => {
    expect(dragSideEdge(9999, 600, 400)).toBe(minColumnWidth(600));
  });
});

describe("dragDailyEdge", () => {
  it("the pointer position is the left edge of the daily note column", () => {
    expect(dragDailyEdge(HOST - DEFAULT_DAILY_WIDTH, HOST, DEFAULT_SIDE_WIDTH)).toBe(
      DEFAULT_DAILY_WIDTH,
    );
  });

  it("the daily note column hits the 10% floor and stops getting narrower", () => {
    expect(dragDailyEdge(HOST, HOST, DEFAULT_SIDE_WIDTH)).toBe(minColumnWidth(HOST));
  });

  it("the kanban hits the minimum usable width and stops, the navigation column width stays unchanged", () => {
    const side = DEFAULT_SIDE_WIDTH;
    const daily = dragDailyEdge(0, HOST, side);
    expect(centerOf(side, daily)).toBe(MIN_CENTER_WIDTH);
  });

  it("dragging does not change the navigation column width", () => {
    const side = 260;
    const before = side;
    dragDailyEdge(700, HOST, side);
    expect(side).toBe(before);
  });
});

describe("round-trip idempotence", () => {
  it("dragging to the limit and back returns the original width", () => {
    const daily = DEFAULT_DAILY_WIDTH;
    const pinned = dragSideEdge(0, HOST, daily);
    const back = dragSideEdge(pinned + RESIZER_WIDTH, HOST, daily);
    expect(back).toBe(pinned);
  });
});

describe("normalizing persisted widths", () => {
  it("bad data falls back to the default width", () => {
    for (const bad of [null, undefined, NaN, 0, -5, "300"]) {
      expect(normalizeSideWidth(bad)).toBe(DEFAULT_SIDE_WIDTH);
      expect(normalizeDailyWidth(bad)).toBe(DEFAULT_DAILY_WIDTH);
    }
  });

  it("valid pixel values are kept as is (rounded to integers)", () => {
    expect(normalizeSideWidth(301.6)).toBe(302);
    expect(normalizeDailyWidth(480)).toBe(480);
  });
});

describe("the component seam (docs/TESTING.md 'seam drift')", () => {
  // Measurements are taken once at pointerdown; `dx` is the pointer offset.
  const side = { sideWidth: DEFAULT_SIDE_WIDTH, dailyWidth: DEFAULT_DAILY_WIDTH, hostWidth: HOST };
  const daily = {
    dailyLeft: HOST - DEFAULT_DAILY_WIDTH,
    hostWidth: HOST,
    sideWidth: DEFAULT_SIDE_WIDTH,
  };

  it("a pointer offset moves the navigation width 1:1", () => {
    expect(sideDividerWidth(side, 0)).toBe(DEFAULT_SIDE_WIDTH);
    expect(sideDividerWidth(side, 10)).toBe(DEFAULT_SIDE_WIDTH + 10);
    expect(sideDividerWidth(side, -10)).toBe(DEFAULT_SIDE_WIDTH - 10);
    // The daily note is not adjacent: its width is unchanged by this divider.
    expect(dailyDividerWidth({ ...daily, dailyLeft: HOST - DEFAULT_DAILY_WIDTH }, 0)).toBe(
      DEFAULT_DAILY_WIDTH,
    );
  });

  it("a pointer offset moves the daily note width 1:1 in the opposite direction", () => {
    expect(dailyDividerWidth(daily, 0)).toBe(DEFAULT_DAILY_WIDTH);
    expect(dailyDividerWidth(daily, 10)).toBe(DEFAULT_DAILY_WIDTH - 10);
    expect(dailyDividerWidth(daily, -10)).toBe(DEFAULT_DAILY_WIDTH + 10);
  });

  it("offsets are clamped exactly like the model, never jumping to a bound", () => {
    expect(sideDividerWidth(side, 10_000)).toBe(HOST - DEFAULT_DAILY_WIDTH - MIN_CENTER_WIDTH - 2);
    // Dragging the daily divider right shrinks the daily note to the 10% floor;
    // dragging it left grows it until the kanban reaches its usable minimum.
    expect(dailyDividerWidth(daily, 10_000)).toBe(minColumnWidth(HOST));
    expect(dailyDividerWidth(daily, -10_000)).toBe(
      HOST - DEFAULT_SIDE_WIDTH - RESIZER_WIDTH * 2 - MIN_CENTER_WIDTH,
    );
  });
});
