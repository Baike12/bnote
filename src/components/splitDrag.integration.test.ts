import type { PointerEvent as ReactPointerEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startSplitDrag } from "./splitDrag";

/**
 * Divider drags write CSS variables only: the panes hold CodeMirror
 * instances, so a 60 Hz React render is not an option. The preference is
 * committed once on pointerup. A pointermove is not a frame boundary — the
 * write and the consumer report run at most once per frame — so the frame
 * scheduler is the fixture here.
 */

let frames: Map<number, FrameRequestCallback>;
let nextFrame: number;

function flushFrames(): void {
  const callbacks = [...frames.values()];
  frames.clear();
  for (const callback of callbacks) callback(performance.now());
}

interface Setup {
  host: HTMLDivElement;
  handle: HTMLDivElement;
  event: ReactPointerEvent<HTMLElement>;
}

function setup(clientX = 100, clientY = 100): Setup {
  const host = document.createElement("div");
  Object.defineProperty(host, "getBoundingClientRect", {
    configurable: true,
    value: () => ({ top: 0, left: 0, right: 300, bottom: 400, width: 300, height: 400 }),
  });
  const handle = document.createElement("div");
  document.body.append(host, handle);
  const preventDefault = vi.fn();
  const event = {
    preventDefault,
    currentTarget: handle,
    pointerId: 1,
    clientX,
    clientY,
  } as unknown as ReactPointerEvent<HTMLElement>;
  return { host, handle, event };
}

function move(clientX: number, clientY = 0, buttons = 1): void {
  const event = new Event("pointermove");
  Object.defineProperty(event, "clientX", { value: clientX });
  Object.defineProperty(event, "clientY", { value: clientY });
  Object.defineProperty(event, "buttons", { value: buttons });
  window.dispatchEvent(event);
}

function up(): void {
  window.dispatchEvent(new Event("pointerup"));
}

beforeEach(() => {
  frames = new Map();
  nextFrame = 1;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = nextFrame++;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames.delete(id);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("startSplitDrag", () => {
  it("batches several pointer moves into one write and one report per frame", () => {
    const { host, handle, event } = setup();
    const onMove = vi.fn();
    const commit = vi.fn();
    const compute = vi.fn((delta: number) => ({ "--a": 200 + delta, "--b": 100 - delta }));

    startSplitDrag({
      event,
      host,
      variables: ["--a", "--b"],
      stored: { "--a": 200, "--b": 100 },
      compute,
      commit,
      onMove,
    });

    expect(handle.classList.contains("dragging")).toBe(true);
    // The whole window shows the axis cursor while the gesture owns the
    // pointer, not only the hovered element (see lib/gestureCursor).
    expect(document.documentElement.getAttribute("data-gesture-cursor")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--gesture-cursor")).toBe("col-resize");
    move(150);
    move(160);
    move(170);
    // Nothing is written before the frame: the handler only records O(1) state.
    expect(host.style.getPropertyValue("--a")).toBe("");
    expect(onMove).not.toHaveBeenCalled();

    flushFrames();
    expect(host.style.getPropertyValue("--a")).toBe("270px");
    expect(host.style.getPropertyValue("--b")).toBe("30px");
    expect(compute).toHaveBeenLastCalledWith(70);
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();

    up();
    expect(document.documentElement.hasAttribute("data-gesture-cursor")).toBe(false);
  });

  it("does not preventDefault on pointerdown — the click/dblclick chain must survive", () => {
    const { host, event } = setup();
    startSplitDrag({
      event,
      host,
      variables: ["--a"],
      stored: { "--a": 200 },
      compute: (delta) => ({ "--a": 200 + delta }),
      commit: vi.fn(),
    });
    // preventDefault on pointerdown suppresses the compatibility mouse
    // events, so the browser never synthesizes click/dblclick and the invest
    // divider's double-click reset silently died (found by the E2E gesture
    // spec; text selection is prevented by CSS on the resizer classes).
    expect(event.preventDefault).not.toHaveBeenCalled();
    up();
  });

  it("commits the pointer's final position when it arrived after the last frame", () => {
    const { host, event } = setup();
    const onMove = vi.fn();
    const commit = vi.fn();

    startSplitDrag({
      event,
      host,
      variables: ["--a"],
      stored: { "--a": 200 },
      compute: (delta) => ({ "--a": 200 + delta }),
      commit,
      onMove,
    });

    move(120);
    flushFrames();
    move(140); // never painted: the drag ends between two frames
    up();

    expect(host.style.getPropertyValue("--a")).toBe("240px");
    expect(commit).toHaveBeenCalledWith({ "--a": 240 });
    expect(onMove).toHaveBeenCalledTimes(2);
  });

  it("restores the stored values when a click changed nothing", () => {
    const { host, handle, event } = setup();
    const commit = vi.fn();
    const onMove = vi.fn();

    startSplitDrag({
      event,
      host,
      variables: ["--a"],
      stored: { "--a": 200 },
      compute: (delta) => ({ "--a": 200 + delta }),
      commit,
      onMove,
    });

    move(100); // zero offset
    up();

    expect(host.style.getPropertyValue("--a")).toBe("200px");
    expect(commit).not.toHaveBeenCalled();
    expect(handle.classList.contains("dragging")).toBe(false);

    // A click with no move at all paints nothing.
    const plain = setup();
    startSplitDrag({
      event: plain.event,
      host: plain.host,
      variables: ["--a"],
      stored: { "--a": 200 },
      compute: () => ({ "--a": 300 }),
      commit,
      onMove,
    });
    up();
    expect(plain.host.style.getPropertyValue("--a")).toBe("");
    expect(commit).not.toHaveBeenCalled();
  });

  it("ends the drag on a move that reports the button already released", () => {
    // The release can be missed (let go outside the window, the app
    // deactivated mid-drag). The move after it carries buttons = 0: the drag
    // has to end there, or the handle stays `dragging` — and with it the
    // layout's cursor and selection lock — until the next drag starts.
    const { host, handle, event } = setup();
    const commit = vi.fn();

    startSplitDrag({
      event,
      host,
      variables: ["--a"],
      stored: { "--a": 200 },
      compute: (delta) => ({ "--a": 200 + delta }),
      commit,
    });

    move(150);
    flushFrames();
    expect(handle.classList.contains("dragging")).toBe(true);

    move(160, 0, 0);

    expect(handle.classList.contains("dragging")).toBe(false);
    // The missed release must also release the whole-window gesture cursor.
    expect(document.documentElement.hasAttribute("data-gesture-cursor")).toBe(false);
    // The release position is the last move with the button down: the move
    // that revealed the release belongs to no drag.
    expect(host.style.getPropertyValue("--a")).toBe("250px");
    expect(commit).toHaveBeenCalledWith({ "--a": 250 });

    // Later moves belong to no drag.
    move(200);
    flushFrames();
    expect(host.style.getPropertyValue("--a")).toBe("250px");
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("measures the y axis for row heights", () => {
    const { host, event } = setup(100, 100);
    const compute = vi.fn((delta: number) => ({ "--h": 300 - delta }));

    startSplitDrag({
      event,
      host,
      variables: ["--h"],
      stored: { "--h": 300 },
      compute,
      commit: vi.fn(),
      axis: "y",
    });

    expect(document.documentElement.style.getPropertyValue("--gesture-cursor")).toBe("row-resize");
    move(100, 160);
    flushFrames();
    expect(compute).toHaveBeenLastCalledWith(60);
    up();
  });

  it("resets on a double-click made of two taps, never after a drag", () => {
    // Regression (observed 2026-12-14): adjusting a divider snapped back to
    // its default. The browser synthesizes `click` after every drag, and the
    // OS counts a second press near the first as a double-click even when both
    // gestures dragged, so the native `dblclick` fired at the end of the
    // second drag and the old `onDoubleClick` reset the width.
    const { host, handle, event } = setup(100, 100);
    const onReset = vi.fn();
    const drag = () => {
      startSplitDrag({
        event,
        host,
        variables: ["--a"],
        stored: { "--a": 200 },
        compute: (delta) => ({ "--a": 200 + delta }),
        commit: vi.fn(),
        onReset,
      });
    };

    // Two quick drags: the OS reports click 2 on the second press and the
    // browser fires dblclick at the second release — still no reset.
    drag();
    move(120, 100);
    flushFrames();
    up();
    handle.dispatchEvent(new Event("dblclick"));
    expect(onReset).not.toHaveBeenCalled();

    drag();
    move(125, 100);
    flushFrames();
    up();
    handle.dispatchEvent(new Event("dblclick"));
    expect(onReset).not.toHaveBeenCalled();

    // A drag breaks the chain: a following tap paired with it is no reset.
    drag();
    up();
    handle.dispatchEvent(new Event("dblclick"));
    expect(onReset).not.toHaveBeenCalled();

    // Two taps in a row (no travel beyond the slop) are the gesture.
    drag();
    up();
    handle.dispatchEvent(new Event("dblclick"));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it("ignores a collapsed host and a missing host", () => {
    const collapsed = setup();
    Object.defineProperty(collapsed.host, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    });
    const event = collapsed.event;
    startSplitDrag({
      event,
      host: collapsed.host,
      variables: ["--a"],
      stored: {},
      compute: () => ({}),
      commit: vi.fn(),
    });
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(collapsed.handle.classList.contains("dragging")).toBe(false);

    startSplitDrag({
      event,
      host: null,
      variables: ["--a"],
      stored: {},
      compute: () => ({}),
      commit: vi.fn(),
    });
    expect(event.preventDefault).not.toHaveBeenCalled();
  });
});
