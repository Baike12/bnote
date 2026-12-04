import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCROLL_IDLE_MS, whenScrollIdle } from "./mermaidQueue";
import { markProgrammaticScroll } from "./panelScroll";

describe("whenScrollIdle", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("resolves after the scroller has been quiet for the idle window", async () => {
    const scroller = document.createElement("div");
    document.body.append(scroller);
    const done = vi.fn();
    void whenScrollIdle(scroller).then(done);

    vi.advanceTimersByTime(SCROLL_IDLE_MS - 1);
    expect(done).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await Promise.resolve();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("restarts the window on every scroll and shares one wait per scroller", async () => {
    const scroller = document.createElement("div");
    document.body.append(scroller);
    const first = vi.fn();
    const second = vi.fn();
    void whenScrollIdle(scroller).then(first);
    void whenScrollIdle(scroller).then(second);

    vi.advanceTimersByTime(SCROLL_IDLE_MS - 1);
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(SCROLL_IDLE_MS - 1);
    expect(first).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    await Promise.resolve();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("ignores the app's own follow scroll (the tail keeping itself visible)", async () => {
    const scroller = document.createElement("div");
    document.body.append(scroller);
    const done = vi.fn();
    void whenScrollIdle(scroller).then(done);

    vi.advanceTimersByTime(SCROLL_IDLE_MS - 10);
    markProgrammaticScroll(scroller);
    scroller.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(10);
    await Promise.resolve();

    expect(done).toHaveBeenCalledTimes(1);
  });

  it("resolves immediately when there is no scroller", async () => {
    await expect(whenScrollIdle(null)).resolves.toBeUndefined();
  });
});
