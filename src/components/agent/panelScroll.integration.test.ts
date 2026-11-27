import { afterEach, describe, expect, it, vi } from "vitest";
import { followTranscript, holdViewOverBlock, landAtEnd, measureTurnCap } from "./panelScroll";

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
    const scrollTo = vi.fn(({ top }: ScrollToOptions) => {
      el.scrollTop = top ?? 0;
    });
    Object.defineProperty(el, "scrollTo", { configurable: true, value: scrollTo });
    return { el, scrollTo };
  }

  it("scrolls to the bottom while the cap is beyond the content", () => {
    const { el, scrollTo } = scrollable(100);
    expect(followTranscript(el, null)).toBe(600);
    expect(scrollTo).toHaveBeenCalledWith({ top: 600 });
    expect(el.scrollTop).toBe(600);
  });

  it("stops at the cap when the cap is above the bottom", () => {
    const { el, scrollTo } = scrollable(100);
    expect(followTranscript(el, 300)).toBe(300);
    expect(scrollTo).toHaveBeenCalledWith({ top: 300 });
  });

  it("does not scroll once the cap is reached", () => {
    const { el, scrollTo } = scrollable(600);
    expect(followTranscript(el, 300)).toBeNull();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("never scrolls up, even if the view is below the target", () => {
    const { el, scrollTo } = scrollable(800);
    expect(followTranscript(el, null)).toBeNull();
    expect(scrollTo).not.toHaveBeenCalled();
    expect(el.scrollTop).toBe(800);
  });
});

/**
 * The landing rule: entering a mode mounts the panel fresh and restores the
 * newest conversation, so the reader must open at the end — and stay there
 * while the restored rows settle (fonts, math, highlighting, mermaid), which
 * is what a single scroll cannot do.
 */
describe("landAtEnd", () => {
  class FakeResizeObserver {
    static all: FakeResizeObserver[] = [];
    observed = new Set<Element>();
    constructor(readonly callback: ResizeObserverCallback) {
      FakeResizeObserver.all.push(this);
    }
    observe(el: Element): void {
      this.observed.add(el);
    }
    unobserve(el: Element): void {
      this.observed.delete(el);
    }
    disconnect(): void {
      this.observed.clear();
    }
    trigger(): void {
      this.callback([], this as unknown as ResizeObserver);
    }
  }

  function growable(
    scrollHeight: number,
    clientHeight = 400,
  ): {
    el: HTMLDivElement;
    grow: (height: number) => void;
  } {
    const el = document.createElement("div");
    let height = scrollHeight;
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => height });
    Object.defineProperty(el, "clientHeight", { configurable: true, value: clientHeight });
    document.body.append(el);
    return {
      el,
      grow: (next) => {
        height = next;
      },
    };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    FakeResizeObserver.all = [];
    document.body.innerHTML = "";
  });

  it("jumps to the end as soon as it starts, before any observer fires", () => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    const { el } = growable(1000);
    const stop = landAtEnd(el, { quietMs: 100 });
    expect(el.scrollTop).toBe(1000);
    stop();
  });

  it("re-pins on a row resize and on a row added later (the rows settle after the first paint)", async () => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    const { el, grow } = growable(1000);
    const stop = landAtEnd(el, { quietMs: 100 });

    const row = document.createElement("div");
    el.append(row);
    await Promise.resolve();
    const observer = FakeResizeObserver.all[0];
    expect(observer.observed.has(row)).toBe(true);

    grow(1400);
    observer.trigger();
    expect(el.scrollTop).toBe(1400);
    stop();
  });

  it("holds through a quiet spell while a block is still growing, then lets go once it is ready", () => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    vi.useFakeTimers();
    const { el } = growable(1000);
    let ready = false;
    const onStop = vi.fn();
    landAtEnd(el, { quietMs: 100, ready: () => ready, onStop });

    // A diagram that takes seconds: no growth happens, but the content is not
    // final, so the landing must not let go and strand the view.
    vi.advanceTimersByTime(2000);
    expect(onStop).not.toHaveBeenCalled();

    ready = true;
    vi.advanceTimersByTime(100);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("lets go once the content has been quiet for the given window", () => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    vi.useFakeTimers();
    const { el } = growable(1000);
    const onStop = vi.fn();
    landAtEnd(el, { quietMs: 100, onStop });
    vi.advanceTimersByTime(99);
    expect(onStop).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("the reader's own gesture ends it at once, and it never scrolls again", () => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    const { el, grow } = growable(1000);
    const onStop = vi.fn();
    landAtEnd(el, { quietMs: 10_000, onStop });

    el.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    expect(onStop).toHaveBeenCalledTimes(1);
    el.dispatchEvent(new Event("touchstart"));
    expect(onStop).toHaveBeenCalledTimes(1);

    el.scrollTop = 300;
    grow(2000);
    FakeResizeObserver.all[0].trigger();
    expect(el.scrollTop).toBe(300);
  });

  it("stops on a touch pull and on a scrollbar drag as well", () => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    for (const event of [new Event("touchstart"), new Event("pointerdown")]) {
      const { el } = growable(1000);
      const onStop = vi.fn();
      landAtEnd(el, { quietMs: 10_000, onStop });
      el.dispatchEvent(event);
      expect(onStop).toHaveBeenCalledTimes(1);
    }
  });
});

/**
 * A diagram rendered above the view grows everything below it. WebKit has no
 * CSS scroll anchoring, so the transcript pays that growth in scrollTop: the
 * rows the reader is looking at stay where they are.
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

  it("leaves the scroll alone when the block grows below the viewport's top edge", () => {
    vi.stubGlobal("ResizeObserver", FakeObserver);
    const scroller = box(0, 800);
    scroller.el.scrollTop = 1000;
    const block = box(300, 34);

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
});
