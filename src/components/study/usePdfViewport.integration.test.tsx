import { act, createElement, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { usePdfViewport } from "./usePdfViewport";

/**
 * The reader's page width is the content column's width. Two writers reach it:
 * a focus swap re-renders the reader in the same commit that resizes the
 * column, and a divider drag only writes CSS variables (the ResizeObserver
 * reports it). The first must land in that commit — a debounce there shows
 * the old page inside the new column, which is the flash; the second must
 * stay coalesced so a drag does not re-render the reader at 60 Hz.
 */

const host: HTMLDivElement[] = [];
afterEach(() => {
  for (const el of host.splice(0)) el.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** jsdom has no layout: the width is what the test declares on the element. */
interface SizedElement extends HTMLDivElement {
  __width: number;
}

function declareWidth(el: HTMLDivElement, width: number): SizedElement {
  const sized = el as SizedElement;
  sized.__width = width;
  Object.defineProperty(sized, "clientWidth", { configurable: true, get: () => sized.__width });
  return sized;
}

const noop = () => {};

class RecordedResizeObserver {
  static callbacks: Array<() => void> = [];
  constructor(callback: () => void) {
    RecordedResizeObserver.callbacks.push(callback);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

interface Reader {
  el: SizedElement;
  rerender: () => void;
}

async function mountReader(width: number): Promise<Reader> {
  const container = document.createElement("div");
  document.body.append(container);
  host.push(container);
  let rerender = noop;
  let scrollEl: HTMLDivElement | null = null;

  function ReaderView() {
    const [, setVersion] = useState(0);
    rerender = () => setVersion((n) => n + 1);
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const stageRef = useRef<HTMLDivElement | null>(null);
    const pageEls = useRef(new Map<number, HTMLDivElement>());
    const visiblePages = useRef(new Set<number>());
    const activeRef = useRef(new Set<number>());
    const currentPageRef = useRef(1);
    const positionLoaded = useRef(true);
    const positionApplied = useRef(true);
    const [scrollWidth, setScrollWidth] = useState(0);
    usePdfViewport({
      tool: null,
      setTool: noop,
      scrollRef,
      stageRef,
      captureReflowAnchor: noop,
      setScrollWidth,
      doc: null,
      numPages: 0,
      pageEls,
      visiblePages,
      activeRef,
      setActivePages: noop,
      setCurrentPage: noop,
      currentPageRef,
      applyReadPosition: noop,
      stateDir: null,
      docKey: "test",
      positionLoaded,
      positionApplied,
      setAtScrollTop: noop,
      setAtScrollBottom: noop,
    });
    return createElement("div", {
      "data-width": scrollWidth,
      ref: (el: HTMLDivElement | null) => {
        scrollRef.current = el;
        if (el) scrollEl = el;
      },
    });
  }

  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(ReaderView));
  });
  if (!scrollEl) throw new Error("the reader did not mount");
  // The mount effect measured a 0-wide element (jsdom has no layout); the
  // layout's first real width arrives on the next render, exactly like a
  // column reorder.
  const el = declareWidth(scrollEl, width);
  await act(async () => {
    rerender();
  });
  return { el, rerender };
}

function appliedWidth(el: SizedElement): number {
  return Number(el.dataset.width ?? NaN);
}

describe("the reader follows the content column", () => {
  it("a column reorder lands the new width in the same commit (no debounce)", async () => {
    vi.useFakeTimers();
    const reader = await mountReader(320);
    expect(appliedWidth(reader.el)).toBe(320);

    // The focus swap resizes the column and re-renders the reader in one
    // commit. The width must be applied without any timer running.
    reader.el.__width = 620;
    await act(async () => {
      reader.rerender();
    });
    expect(appliedWidth(reader.el)).toBe(620);
  });

  it("a resize report is coalesced until the drag settles", async () => {
    vi.stubGlobal("ResizeObserver", RecordedResizeObserver);
    RecordedResizeObserver.callbacks = [];
    vi.useFakeTimers();
    const reader = await mountReader(320);
    expect(appliedWidth(reader.el)).toBe(320);
    // The first observer the hook creates watches the column width (layout
    // effects run before the scroll listener's observer).
    const notify = RecordedResizeObserver.callbacks[0];
    expect(notify).toBeTypeOf("function");

    // A divider drag: the observer fires per frame, the reader waits for the
    // drag to settle.
    reader.el.__width = 400;
    await act(async () => {
      notify();
    });
    expect(appliedWidth(reader.el)).toBe(320);

    await act(async () => {
      vi.advanceTimersByTime(140);
    });
    expect(appliedWidth(reader.el)).toBe(400);
  });
});
