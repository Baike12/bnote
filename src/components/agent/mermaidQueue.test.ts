import { afterEach, describe, expect, it, vi } from "vitest";
import { enqueueMermaidRender } from "./mermaidQueue";

afterEach(() => vi.useRealTimers());

describe("the mermaid render queue", () => {
  it("runs one render at a time, in order", async () => {
    const events: string[] = [];
    const first = enqueueMermaidRender(async () => {
      events.push("a:start");
      await new Promise((r) => setTimeout(r, 10));
      events.push("a:end");
    });
    const second = enqueueMermaidRender(async () => {
      events.push("b:start");
    });

    await Promise.all([first, second]);

    expect(events).toEqual(["a:start", "a:end", "b:start"]);
  });

  it("does not let a hung render block the next one", async () => {
    vi.useFakeTimers();
    const hung = new Promise<void>(() => {});
    void enqueueMermaidRender(() => hung, 1000);
    const next = vi.fn();
    const second = enqueueMermaidRender(async () => {
      next();
    }, 1000);

    await vi.advanceTimersByTimeAsync(1000);
    await second;

    expect(next).toHaveBeenCalledTimes(1);
  });

  it("does not let a failed render block the next one", async () => {
    const events: string[] = [];
    const failing = enqueueMermaidRender(async () => {
      throw new Error("bad diagram");
    });
    const next = enqueueMermaidRender(async () => {
      events.push("next");
    });

    await expect(failing).rejects.toThrow("bad diagram");
    await next;
    expect(events).toEqual(["next"]);
  });
});
