import { describe, expect, it } from "vitest";
import { createHoverTracker } from "./hoverSelect";

describe("hover selection follows only a real pointer move", () => {
  it("refuses a first report and then accepts only positions that differ", () => {
    const tracker = createHoverTracker();
    expect(tracker.moved()).toBe(false);
    // The first report has no earlier position to prove movement.
    tracker.observe(10, 20);
    expect(tracker.moved()).toBe(false);
    // The engine re-reporting the resting pointer when content appeared or
    // scrolled under it is not a move.
    tracker.observe(10, 20);
    expect(tracker.moved()).toBe(false);
    tracker.observe(11, 20);
    expect(tracker.moved()).toBe(true);
    tracker.observe(11, 21);
    expect(tracker.moved()).toBe(true);
  });

  it("a repeated report right after a real move is refused again", () => {
    const tracker = createHoverTracker();
    tracker.observe(5, 5);
    tracker.observe(9, 9);
    expect(tracker.moved()).toBe(true);
    tracker.observe(9, 9);
    expect(tracker.moved()).toBe(false);
  });
});
