import { describe, expect, it } from "vitest";
import {
  DEFAULT_AGENT_WIDTH,
  type MainColumn,
  DEFAULT_CONTENT_WIDTH,
  RESIZER_WIDTH,
  basePageWidth,
  contentWidthForRenderedPage,
  dragLeftEdge,
  dragMiddleEdge,
  focusedClass,
  investFocusedClass,
  leftDividerWidths,
  middleDividerWidth,
  twoColumnLeftWidth,
  minColumnWidth,
  normalizeAgentWidth,
  normalizeContentWidth,
  notesColumnEditable,
  notesKeyRegion,
  studySplitToContentWidth,
} from "./layoutModel";

describe("normalizeContentWidth", () => {
  it("an old config ratio is converted to pixels by the window width", () => {
    expect(normalizeContentWidth(0.44, 1400)).toBe(616);
  });

  it("a pixel width is kept as is, only the lower bound is clamped (10% of the layout width)", () => {
    expect(normalizeContentWidth(900, 1400)).toBe(900);
    expect(normalizeContentWidth(20, 1400)).toBe(minColumnWidth(1400));
  });

  it("bad data falls back to the default value", () => {
    expect(normalizeContentWidth(null, 1400)).toBe(DEFAULT_CONTENT_WIDTH);
    expect(normalizeContentWidth(NaN, 1400)).toBe(DEFAULT_CONTENT_WIDTH);
    expect(normalizeContentWidth(0, 1400)).toBe(DEFAULT_CONTENT_WIDTH);
  });
});

describe("studySplitToContentWidth", () => {
  it("an old three-column array takes the middle column width (the 2nd element)", () => {
    expect(studySplitToContentWidth([320, 620])).toBe(620);
    expect(studySplitToContentWidth([0.24, 0.44])).toBeCloseTo(0.44, 10);
  });

  it("a single value (already the new config) is returned unchanged", () => {
    expect(studySplitToContentWidth(620)).toBe(620);
  });

  it("returns null when there is no migratable value", () => {
    expect(studySplitToContentWidth(undefined)).toBeNull();
    expect(studySplitToContentWidth([320])).toBeNull();
    expect(studySplitToContentWidth([320, "x"] as unknown)).toBeNull();
  });
});

describe("normalizeAgentWidth", () => {
  it("a pixel width is kept as is, only the lower bound is clamped (10% of the layout width)", () => {
    expect(normalizeAgentWidth(360, 1400)).toBe(360);
    expect(normalizeAgentWidth(20, 1400)).toBe(minColumnWidth(1400));
  });

  it("bad data falls back to the default value", () => {
    expect(normalizeAgentWidth(undefined, 1400)).toBe(DEFAULT_AGENT_WIDTH);
    expect(normalizeAgentWidth(NaN, 1400)).toBe(DEFAULT_AGENT_WIDTH);
    expect(normalizeAgentWidth(0, 1400)).toBe(DEFAULT_AGENT_WIDTH);
  });
});

describe("minColumnWidth", () => {
  it("the minimum width of each column is 10% of the layout width", () => {
    expect(minColumnWidth(1400)).toBe(140);
    expect(minColumnWidth(900)).toBe(90);
  });

  it("returns 0 when the width is invalid", () => {
    expect(minColumnWidth(0)).toBe(0);
    expect(minColumnWidth(NaN)).toBe(0);
  });
});

describe("focusedClass (the arrangement of the three columns)", () => {
  it("the content column in the middle is the default and needs no class", () => {
    expect(focusedClass("content")).toBeNull();
  });

  it("the assistant and the notes column each move to the middle under their own class", () => {
    expect(focusedClass("agent")).toBe("agent-focused");
    expect(focusedClass("notes")).toBe("notes-focused");
  });

  it("the three middle occupants map one-to-one onto the three arrangements", () => {
    // The arrangement is derived from the middle occupant alone, so the
    // forbidden placements (assistant right, notes left) are unrepresentable.
    const states: MainColumn[] = ["agent", "content", "notes"];
    const classes = states.map((state) => focusedClass(state) ?? "content-middle");
    expect(new Set(classes).size).toBe(3);
  });
});

describe("investFocusedClass (the invest workspace arrangement)", () => {
  it("the assistant takes the middle under agent-focused", () => {
    expect(investFocusedClass("agent")).toBe("agent-focused");
  });

  it("the default and a notes focus leave the columns alone", () => {
    // The invest workspace never moves the notes: they are the working pane on
    // the right in every state, so ⌘⌥N only moves the keyboard there.
    expect(investFocusedClass("content")).toBeNull();
    expect(investFocusedClass("notes")).toBeNull();
  });
});

describe("notesColumnEditable (a side notes column is a preview)", () => {
  it("study and code: only the centered notes column takes the keyboard", () => {
    // The 2026-12-06 report: clicking the rightmost notes reordered the whole
    // layout and dropped the caret into a column that was not the middle.
    expect(notesColumnEditable("study", "content")).toBe(false);
    expect(notesColumnEditable("study", "agent")).toBe(false);
    expect(notesColumnEditable("study", "notes")).toBe(true);
    expect(notesColumnEditable("code", "content")).toBe(false);
    expect(notesColumnEditable("code", "notes")).toBe(true);
  });

  it("shapes without a notes arrangement mount the notes as the working pane", () => {
    expect(notesColumnEditable("notes", "content")).toBe(true);
    // Invest swaps the agent and the chart but keeps the notes on the right
    // whatever mainColumn says (see investFocusedClass).
    expect(notesColumnEditable("invest", "agent")).toBe(true);
    expect(notesColumnEditable("invest", "notes")).toBe(true);
    expect(notesColumnEditable("projects", "content")).toBe(true);
  });

  it("locked notes stay editable in their fixed right-hand column", () => {
    expect(notesColumnEditable("study", "content", true)).toBe(true);
    expect(notesColumnEditable("study", "agent", true)).toBe(true);
    expect(notesColumnEditable("code", "content", true)).toBe(true);
  });
});

describe("notesKeyRegion (a preview must not claim the keyboard)", () => {
  it("study and code: the notes are a keyboard region only in the middle", () => {
    // The 2026-12-08 report: scrolling or clicking the side notes preview made
    // the notes region own the keyboard, and the notes-switch chord (bound in
    // the reading / assistant / code regions) then resolved against the notes
    // region's keymap and never ran — ⌘⌥A had to be pressed first.
    expect(notesKeyRegion("study", "content")).toBeNull();
    expect(notesKeyRegion("study", "agent")).toBeNull();
    expect(notesKeyRegion("study", "notes")).toBe("notes");
    expect(notesKeyRegion("code", "content")).toBeNull();
    expect(notesKeyRegion("code", "notes")).toBe("notes");
  });

  it("a shape without an arrangement keeps the notes as a keyboard region", () => {
    expect(notesKeyRegion("notes", "content")).toBe("notes");
    expect(notesKeyRegion("invest", "agent")).toBe("notes");
    expect(notesKeyRegion("projects", "content")).toBe("notes");
  });

  it("locked notes claim the keyboard in place", () => {
    expect(notesKeyRegion("study", "content", true)).toBe("notes");
    expect(notesKeyRegion("code", "agent", true)).toBe("notes");
  });
});

describe("dragLeftEdge (left | middle: only the two adjacent columns move)", () => {
  const host = 1400;
  const sum = 320 + 620; // left + middle
  const min = minColumnWidth(host);

  it("the width moves between the left and middle columns, the notes column stays put", () => {
    const widths = dragLeftEdge(RESIZER_WIDTH + 400, host, sum);
    expect(widths.left).toBe(400);
    expect(widths.middle).toBe(sum - 400);
    // The total width of the two columns is unchanged -> the notes column width is unchanged.
    expect(widths.left + widths.middle).toBe(sum);
    expect(widths.right).toBe(host - RESIZER_WIDTH * 2 - sum);
  });

  it("dragging the line left: the middle column grows and the left column shrinks", () => {
    const widths = dragLeftEdge(RESIZER_WIDTH + 200, host, sum);
    expect(widths.left).toBe(200);
    expect(widths.middle).toBe(sum - 200);
    expect(widths.right).toBe(host - RESIZER_WIDTH * 2 - sum);
  });

  it("the left column stops at 10%", () => {
    const widths = dragLeftEdge(0, host, sum);
    expect(widths.left).toBe(min);
    expect(widths.middle).toBe(sum - min);
  });

  it("the middle column stops at 10%", () => {
    const widths = dragLeftEdge(host, host, sum);
    expect(widths.middle).toBe(min);
    expect(widths.left).toBe(sum - min);
  });

  it("when neither column can reach 10% (the window is too narrow) a compromise is taken", () => {
    const narrow = 400;
    const widths = dragLeftEdge(0, narrow, 300);
    expect(widths.left).toBeGreaterThan(0);
    expect(widths.middle).toBeGreaterThan(0);
    expect(widths.left + widths.middle).toBe(300);
  });
});

describe("dragMiddleEdge (middle | notes: only the two adjacent columns move)", () => {
  const host = 1400;
  const middleLeft = 320 + RESIZER_WIDTH;
  const min = minColumnWidth(host);

  it("the middle column width = the pointer position minus the resizer, the right column takes the rest", () => {
    const widths = dragMiddleEdge(middleLeft + RESIZER_WIDTH + 500, host, middleLeft);
    expect(widths.middle).toBe(500);
    expect(widths.right).toBe(host - middleLeft - RESIZER_WIDTH - 500);
  });

  it("the notes column stops at 10%", () => {
    const widths = dragMiddleEdge(host, host, middleLeft);
    expect(widths.right).toBe(min);
    expect(widths.middle).toBe(host - middleLeft - RESIZER_WIDTH - min);
  });

  it("the middle column stops at 10%", () => {
    const widths = dragMiddleEdge(0, host, middleLeft);
    expect(widths.middle).toBe(min);
  });

  it("the left column is unaffected (only the middle and notes columns are visible)", () => {
    const widths = dragMiddleEdge(middleLeft + RESIZER_WIDTH + 400, host, middleLeft);
    expect(widths.middle + widths.right + middleLeft + RESIZER_WIDTH).toBe(host);
  });
});

describe("the divider seams (component -> model call shape)", () => {
  // docs/TESTING.md "seam drift": the component hands measurements in one
  // object and only the pointer offset separately, so an argument-order change
  // cannot compile silently. These lock the pointer semantics, not internals.
  const host = 1400;
  const min = minColumnWidth(host);

  it("a left|middle pointer delta of +10px adds exactly 10px to the left column", () => {
    const m = { leftWidth: 320, middleWidth: 620, hostWidth: host };
    const before = leftDividerWidths(m, 0);
    expect(before).toEqual({
      left: 320,
      middle: 620,
      right: host - RESIZER_WIDTH * 2 - 940,
    });

    const after = leftDividerWidths(m, 10);
    expect(after.left).toBe(330);
    expect(after.middle).toBe(610);
    // The adjacent pair conserves its sum, so the notes column does not move.
    expect(after.left + after.middle).toBe(before.left + before.middle);
    expect(after.right).toBe(before.right);
  });

  it("the left|middle seam stops at the 10% floor of either column", () => {
    const m = { leftWidth: 320, middleWidth: 620, hostWidth: host };
    expect(leftDividerWidths(m, -10000).left).toBe(min);
    expect(leftDividerWidths(m, 10000).middle).toBe(min);
  });

  it("a middle|notes pointer delta of +10px adds exactly 10px to the middle column", () => {
    const m = { middleLeft: 321, middleWidth: 620, hostWidth: host };
    expect(middleDividerWidth(m, 0)).toBe(620);
    expect(middleDividerWidth(m, 10)).toBe(630);
    // Pushing past the right end stops with the notes column at its floor.
    expect(middleDividerWidth(m, 10000)).toBe(host - min - m.middleLeft - RESIZER_WIDTH);
  });
});

describe("normalizeContentWidth with an unusable viewport", () => {
  it("a ratio value cannot be converted without a layout width, so the default is used", () => {
    expect(normalizeContentWidth(0.44, 0)).toBe(DEFAULT_CONTENT_WIDTH);
    expect(normalizeContentWidth(0.44, NaN)).toBe(DEFAULT_CONTENT_WIDTH);
  });
});

describe("basePageWidth", () => {
  it("without a crop it is the column width", () => {
    expect(basePageWidth(620, 1)).toBe(620);
    expect(basePageWidth(620, 0)).toBe(620);
  });

  it("when half the width is cropped, the full page must double in size for the visible part to reach the edge", () => {
    expect(basePageWidth(620, 0.5)).toBe(1240);
    expect(basePageWidth(620, 0.8)).toBeCloseTo(775, 5);
  });

  it("returns 0 when the column width is invalid", () => {
    expect(basePageWidth(0, 0.5)).toBe(0);
  });
});

describe("contentWidthForRenderedPage", () => {
  const base = {
    contentWidth: 620,
    pageWidth: 610,
    pageHeight: 610 * Math.SQRT2,
    availableHeight: 630,
    pageRatio: Math.SQRT2,
    cropHeight: 1,
    cropWidth: 1,
    minPageWidth: 220,
    maxPageWidth: 1600,
  };

  it("the width is derived from the real page height difference, so one page just fits", () => {
    const width = contentWidthForRenderedPage(base) as number;
    const fittedPage = base.pageWidth + (width - base.contentWidth);
    // The width is rounded, so the height error stays within 1px.
    expect(Math.abs(fittedPage * base.pageRatio - base.availableHeight)).toBeLessThanOrEqual(1);
  });

  it("when half the page is cropped, the same height difference needs twice the width", () => {
    const full = contentWidthForRenderedPage(base) as number;
    const cropped = contentWidthForRenderedPage({ ...base, cropHeight: 0.5 }) as number;
    const fullDelta = full - base.contentWidth;
    const cropDelta = cropped - base.contentWidth;
    expect(Math.abs(cropDelta - fullDelta * 2)).toBeLessThanOrEqual(1);
  });

  it("when the side whitespace is cropped, the middle column only carries the visible width share", () => {
    // The page is scaled by 1/0.8, so a 1px change of the full page width is only 0.8px of the content column.
    const pageWidth = base.pageWidth / 0.8;
    const pageHeight = pageWidth * base.pageRatio;
    const target = contentWidthForRenderedPage({
      ...base,
      pageWidth,
      pageHeight,
      cropWidth: 0.8,
    }) as number;
    const fittedPage = pageWidth + (target - base.contentWidth) / 0.8;
    expect(Math.abs(fittedPage * base.pageRatio - base.availableHeight)).toBeLessThanOrEqual(1);
  });

  it("when the page width hits the upper or lower limit, the middle column stops growing", () => {
    const maxed = contentWidthForRenderedPage({
      ...base,
      pageWidth: 1600,
      pageHeight: 100,
      availableHeight: 900,
    }) as number;
    expect(maxed).toBe(base.contentWidth);
    const mined = contentWidthForRenderedPage({
      ...base,
      pageWidth: 220,
      pageHeight: 3000,
      availableHeight: 600,
    }) as number;
    expect(mined).toBe(base.contentWidth);
  });

  it("returns null when the geometry is not ready", () => {
    expect(contentWidthForRenderedPage({ ...base, pageHeight: 0 })).toBeNull();
    expect(contentWidthForRenderedPage({ ...base, availableHeight: 0 })).toBeNull();
    expect(contentWidthForRenderedPage({ ...base, pageRatio: 0 })).toBeNull();
  });
});

describe("twoColumnLeftWidth (code mode with the notes folded)", () => {
  // The left column moves, the middle takes the remainder: only the left
  // width is a preference, and the middle keeps the same 10% floor.
  const host = 1400;
  const min = minColumnWidth(host);

  it("a pointer delta of +10px adds exactly 10px to the left column", () => {
    expect(twoColumnLeftWidth({ leftWidth: 320, hostWidth: host }, 0)).toBe(320);
    expect(twoColumnLeftWidth({ leftWidth: 320, hostWidth: host }, 10)).toBe(330);
  });

  it("stops at either 10% floor and never reports a negative width", () => {
    expect(twoColumnLeftWidth({ leftWidth: 320, hostWidth: host }, -10000)).toBe(min);
    expect(twoColumnLeftWidth({ leftWidth: 320, hostWidth: host }, 10000)).toBe(
      host - RESIZER_WIDTH - min,
    );
    expect(twoColumnLeftWidth({ leftWidth: 320, hostWidth: 0 }, 50)).toBe(320);
  });
});
