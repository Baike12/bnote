import { afterEach, describe, expect, it, vi } from "vitest";
import {
  atEndAfterScroll,
  followTranscript,
  holdViewOverBlock,
  lastProgrammaticTop,
  measureTurnCap,
} from "./panelScroll";

/**
 * The transcript scroller's two rules:
 *
 *   - the cap puts the start of the streaming reply on the read-shade line;
 *   - one stream event scrolls down to that cap and never up, so a manual
 *     scroll sticks.
 *
 * jsdom has no layout, so the rectangles are the test fixture.
 */

interface Rect {
  top: number;
  bottom: number;
}

function setRect(el: Element, { top, bottom }: Rect): void {
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      top,
      bottom,
      left: 0,
      right: 0,
      width: 0,
      height: bottom - top,
      x: 0,
      y: top,
      toJSON: () => ({}),
    }),
  });
}

function fixture(shadeBottom: number | null): {
  scroller: HTMLDivElement;
  userRow: HTMLDivElement;
} {
  const parent = document.createElement("div");
  if (shadeBottom !== null) {
    const shade = document.createElement("div");
    shade.className = "agent-read-shade";
    setRect(shade, { top: shadeBottom - 100, bottom: shadeBottom });
    parent.append(shade);
  }
  const scroller = document.createElement("div");
  setRect(scroller, { top: 100, bottom: 500 });
  parent.append(scroller);
  document.body.append(parent);

  const userRow = document.createElement("div");
  userRow.className = "agent-msg-row is-user";
  return { scroller, userRow: userRow };
}

describe("measureTurnCap", () => {
  it("returns null when the read shade is absent", () => {
    const { scroller } = fixture(null);
    expect(measureTurnCap(scroller)).toBeNull();
  });

  it("returns 0 before the first user message exists", () => {
    const { scroller } = fixture(300);
    expect(measureTurnCap(scroller)).toBe(0);
  });

  it("puts the reply start (user row + gap) on the shade line", () => {
    const { scroller, userRow } = fixture(300);
    // lineY = 300 - 100 = 200.
    setRect(userRow, { top: 320, bottom: 390 });
    scroller.append(userRow);
    scroller.scrollTop = 50;

    // replyStart = 390 - 100 + 50 + 12 = 352; cap = 352 - 200 = 152.
    expect(measureTurnCap(scroller)).toBe(152);
  });

  it("clamps a reply that starts above the shade line to 0", () => {
    const { scroller, userRow } = fixture(500);
    setRect(userRow, { top: 120, bottom: 150 });
    scroller.append(userRow);
    // replyStart = 50 + 0 + 12 = 62; lineY = 400; negative -> 0.
    expect(measureTurnCap(scroller)).toBe(0);
  });

  it("uses the last user row, not the first", () => {
    const { scroller, userRow } = fixture(300);
    const first = document.createElement("div");
    first.className = "agent-msg-row is-user";
    setRect(first, { top: 110, bottom: 120 });
    setRect(userRow, { top: 320, bottom: 390 });
    scroller.append(first, userRow);
    expect(measureTurnCap(scroller)).toBe(102);
  });
});

describe("followTranscript", () => {
  function scrollable(scrollTop: number, scrollHeight = 1000, clientHeight = 400) {
    const el = document.createElement("div");
    Object.defineProperty(el, "scrollHeight", { configurable: true, value: scrollHeight });
    Object.defineProperty(el, "clientHeight", { configurable: true, value: clientHeight });
    el.scrollTop = scrollTop;
    return el;
  }

  it("scrolls to the bottom while the cap is beyond the content", () => {
    const el = scrollable(100);
    expect(followTranscript(el, null)).toBe(600);
    expect(el.scrollTop).toBe(600);
    expect(lastProgrammaticTop(el)).toBe(600);
  });

  it("stops at the cap when the cap is above the bottom", () => {
    const el = scrollable(100);
    expect(followTranscript(el, 300)).toBe(300);
    expect(el.scrollTop).toBe(300);
    expect(lastProgrammaticTop(el)).toBe(300);
  });

  it("does not scroll once the cap is reached", () => {
    const el = scrollable(600);
    expect(followTranscript(el, 300)).toBeNull();
    expect(el.scrollTop).toBe(600);
    expect(lastProgrammaticTop(el)).toBeNull();
  });

  it("never scrolls up, even if the view is below the target", () => {
    const el = scrollable(800);
    expect(followTranscript(el, null)).toBeNull();
    expect(el.scrollTop).toBe(800);
  });
});

describe("atEndAfterScroll", () => {
  it("follows the tail when the reader is at the bottom", () => {
    expect(atEndAfterScroll(600, 1000, 400, null)).toBe(true);
    expect(atEndAfterScroll(598.5, 1000, 400, null)).toBe(true);
  });

  it("keeps the flag when the app's own write landed and the content grew under it", () => {
    // The pin wrote 600, then the newest row was measured and the bottom moved
    // to 900. The reader did not move; following must continue.
    expect(atEndAfterScroll(600, 1300, 400, 600)).toBeNull();
  });

  it("clears the flag when the reader leaves the tail", () => {
    expect(atEndAfterScroll(540, 1300, 400, 600)).toBe(false);
    expect(atEndAfterScroll(600, 1300, 400, null)).toBe(false);
  });
});

/**
 * The transcript is its own scroll anchoring (WebKit has no `overflow-anchor`):
 * a height change is paid in scrollTop only when it happened above the reader's
 * anchor, the content at the scroller's top edge. A change that reaches below
 * that edge (a frame reporting its height while it fills the viewport) moved
 * nothing the anchor sits on and must leave the scroll alone.
 */
describe("holdViewOverBlock", () => {
  class FakeObserver {
    static all: FakeObserver[] = [];
    observed: Element | null = null;
    constructor(readonly callback: ResizeObserverCallback) {
      FakeObserver.all.push(this);
    }
    observe(el: Element): void {
      this.observed = el;
    }
    disconnect(): void {
      this.observed = null;
    }
    trigger(): void {
      this.callback([], this as unknown as ResizeObserver);
    }
  }

  function box(top: number, height: number) {
    let rect = { top, height };
    const el = document.createElement("div");
    // jsdom has no layout: the viewport height the compensation reads must be
    // the fixture's own height, not jsdom's 0.
    Object.defineProperty(el, "clientHeight", {
      configurable: true,
      get: () => rect.height,
    });
    Object.defineProperty(el, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        top: rect.top,
        bottom: rect.top + rect.height,
        height: rect.height,
        left: 0,
        right: 0,
        width: 0,
        x: 0,
        y: rect.top,
        toJSON: () => ({}),
      }),
    });
    document.body.append(el);
    return {
      el,
      grow: (by: number) => {
        rect = { ...rect, height: rect.height + by };
      },
    };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    FakeObserver.all = [];
    document.body.innerHTML = "";
  });

  it("moves the scroll by the growth of a block above the viewport", () => {
    vi.stubGlobal("ResizeObserver", FakeObserver);
    const scroller = box(0, 800);
    scroller.el.scrollTop = 1000;
    const block = box(-300, 34);

    holdViewOverBlock(scroller.el, block.el);
    block.grow(200);
    FakeObserver.all[0].trigger();

    expect(scroller.el.scrollTop).toBe(1200);
  });

  it("leaves a growth whose old bottom was below the reader's anchor alone", () => {
    // The block starts below the viewport top: its old bottom is inside the
    // viewport, so the reader's anchor sits above the block and did not move.
    // Paying would drag the view by the block's own growth — for an html
    // preview that fills the viewport, by its whole height (2026-12-10: every
    // wheel gesture snapped back).
    vi.stubGlobal("ResizeObserver", FakeObserver);
    const scroller = box(0, 800);
    scroller.el.scrollTop = 1000;
    const block = box(300, 34);

    holdViewOverBlock(scroller.el, block.el);
    block.grow(200);
    FakeObserver.all[0].trigger();

    expect(scroller.el.scrollTop).toBe(1000);
  });

  it("leaves a preview taller than the viewport alone when it reports its height", () => {
    // The frame mounts as a placeholder and reports thousands of pixels after
    // paint while it covers the reader's whole viewport: the anchor is inside
    // it, its own content did not move, and the growth pushes only off-screen
    // rows. Measured in the harness: the old rule wrote +5605 here.
    vi.stubGlobal("ResizeObserver", FakeObserver);
    const scroller = box(0, 800);
    scroller.el.scrollTop = 1000;
    const block = box(-100, 183);

    holdViewOverBlock(scroller.el, block.el);
    block.grow(5605);
    FakeObserver.all[0].trigger();

    expect(scroller.el.scrollTop).toBe(1000);
  });

  it("pays a collapse above the viewport so the text below it stays put", () => {
    // Reproduced 2026-12-09: the live turn's work section collapses when a
    // tool call turns the trailing text into narration and when the answer
    // resumes. It sits in the unit that straddles the viewport top, which the
    // transcript's unit observer deliberately leaves to block observers; with
    // none registered, every collapse dragged the visible reply up by the
    // section's height — the "wheel down and the page springs back" report.
    vi.stubGlobal("ResizeObserver", FakeObserver);
    const scroller = box(0, 800);
    scroller.el.scrollTop = 1000;
    const block = box(-300, 234);

    holdViewOverBlock(scroller.el, block.el);
    block.grow(-200);
    FakeObserver.all[0].trigger();

    expect(scroller.el.scrollTop).toBe(800);
  });

  it("pays a nested block's change once, through the section that contains it", () => {
    // A diagram or an html preview inside the live turn's work section moves
    // the section and the block; paying both would scroll by the delta twice.
    // The section's old bottom is above the anchor here, so it owns the change.
    vi.stubGlobal("ResizeObserver", FakeObserver);
    const scroller = box(0, 800);
    scroller.el.scrollTop = 1000;
    const section = box(-300, 100);
    const inner = box(-260, 40);
    section.el.append(inner.el);
    document.body.append(section.el);

    // A child component's effect runs first.
    holdViewOverBlock(scroller.el, inner.el);
    holdViewOverBlock(scroller.el, section.el);
    inner.grow(200);
    section.grow(200);

    FakeObserver.all.find((observer) => observer.observed === inner.el)!.trigger();
    expect(scroller.el.scrollTop).toBe(1000);
    FakeObserver.all.find((observer) => observer.observed === section.el)!.trigger();
    expect(scroller.el.scrollTop).toBe(1200);
  });

  it("leaves the scroll alone when the block grows entirely below the viewport", () => {
    vi.stubGlobal("ResizeObserver", FakeObserver);
    const scroller = box(0, 800);
    scroller.el.scrollTop = 1000;
    const block = box(900, 34);

    holdViewOverBlock(scroller.el, block.el);
    block.grow(200);
    FakeObserver.all[0].trigger();

    expect(scroller.el.scrollTop).toBe(1000);
  });

  it("does nothing without a ResizeObserver (jsdom, an old webview)", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const scroller = box(0, 800);
    const block = box(-300, 34);
    const stop = holdViewOverBlock(scroller.el, block.el);
    expect(() => stop()).not.toThrow();
  });

  it("leaves a growth the transcript's unit observer already pays", () => {
    // A unit entirely above the viewport is corrected by the virtualizer;
    // paying the figure's growth here too would scroll twice and jump down.
    vi.stubGlobal("ResizeObserver", FakeObserver);
    const scroller = box(0, 800);
    scroller.el.scrollTop = 1000;
    const unit = document.createElement("div");
    unit.className = "agent-unit";
    setRect(unit, { top: -400, bottom: -100 });
    const block = box(-300, 34);
    unit.append(block.el);
    document.body.append(unit);

    holdViewOverBlock(scroller.el, block.el);
    block.grow(200);
    FakeObserver.all[0].trigger();

    expect(scroller.el.scrollTop).toBe(1000);
  });

  it("skips a unit that sat entirely above before it grew, even if it now straddles", () => {
    // The growth pushed the unit's bottom below the top edge; the unit
    // observer judges by the OLD bottom (current bottom minus the growth) and
    // pays there, so this observer must not pay again.
    vi.stubGlobal("ResizeObserver", FakeObserver);
    const scroller = box(0, 800);
    scroller.el.scrollTop = 1000;
    const unit = document.createElement("div");
    unit.className = "agent-unit";
    setRect(unit, { top: -300, bottom: 100 });
    const block = box(-280, 34);
    unit.append(block.el);
    document.body.append(unit);

    holdViewOverBlock(scroller.el, block.el);
    block.grow(200);
    FakeObserver.all[0].trigger();

    expect(scroller.el.scrollTop).toBe(1000);
  });

  it("still pays a growth inside a unit the reader can see", () => {
    // The unit observer only holds units entirely above the viewport; a unit
    // that straddles the top edge is this observer's job.
    vi.stubGlobal("ResizeObserver", FakeObserver);
    const scroller = box(0, 800);
    scroller.el.scrollTop = 1000;
    const unit = document.createElement("div");
    unit.className = "agent-unit";
    setRect(unit, { top: -400, bottom: 300 });
    const block = box(-300, 34);
    unit.append(block.el);
    document.body.append(unit);

    holdViewOverBlock(scroller.el, block.el);
    block.grow(200);
    FakeObserver.all[0].trigger();

    expect(scroller.el.scrollTop).toBe(1200);
  });
});
