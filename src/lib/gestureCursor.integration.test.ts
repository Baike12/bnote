import { afterEach, describe, expect, it, vi } from "vitest";
import { lockGestureCursor } from "@/lib/gestureCursor";

/**
 * The gesture lock is one root attribute plus one CSS rule. What the tests pin
 * is the ownership: the last lock wins, releasing a non-top lock changes
 * nothing, and the pointer owner is asked to resolve again only when the last
 * gesture ends (the pointer did not move to restore the element's own shape).
 */

const resolve = vi.hoisted(() => vi.fn());
vi.mock("@/lib/pointerOwner", () => ({ requestPointerResolve: resolve }));

const root = document.documentElement;
const locked = (): boolean => root.hasAttribute("data-gesture-cursor");
const cursor = (): string => root.style.getPropertyValue("--gesture-cursor");

afterEach(() => {
  resolve.mockClear();
});

describe("lockGestureCursor", () => {
  it("marks the root and publishes the cursor, then clears both on release", () => {
    const release = lockGestureCursor("col-resize");

    expect(locked()).toBe(true);
    expect(cursor()).toBe("col-resize");
    expect(resolve).not.toHaveBeenCalled();

    release();
    expect(locked()).toBe(false);
    expect(cursor()).toBe("");
    // The pointer may rest after the drag: one resolve restores its own shape.
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("restores the previous lock when the newest one ends", () => {
    const releaseOuter = lockGestureCursor("row-resize");
    const releaseInner = lockGestureCursor("grabbing");
    expect(cursor()).toBe("grabbing");

    releaseInner();
    expect(cursor()).toBe("row-resize");

    releaseOuter();
    expect(locked()).toBe(false);
  });

  it("releasing a non-top lock leaves the current gesture's cursor alone", () => {
    const releaseOuter = lockGestureCursor("row-resize");
    const releaseInner = lockGestureCursor("grabbing");

    releaseOuter();
    expect(cursor()).toBe("grabbing");
    // The outer lock is gone, so releasing the inner one has nothing to
    // restore: the window is back to the element under the pointer.
    releaseInner();
    expect(locked()).toBe(false);
  });

  it("ignores a repeated release", () => {
    const release = lockGestureCursor("crosshair");
    release();
    expect(resolve).toHaveBeenCalledTimes(1);

    release();
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});
