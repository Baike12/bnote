import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SLOW_KEY_MS } from "./trace";

/**
 * The long-task observer is the only source of browser-reported main-thread
 * blocks; the tracer's own spans cannot see them. Two rules are locked:
 *
 *   - it subscribes exactly once, to `longtask`, and drops entries below the
 *     slow-key threshold (the same budget the key probe uses), so the log
 *     names only what the user felt;
 *   - a WebKit without `longtask` support (observe throws) must not take the
 *     tracer down: key latency and spans still cover the diagnosis.
 *
 * `installPerfObservers` sets a module-level guard, so each test loads the
 * tracer fresh.
 */

class FakePerformanceObserver {
  static instances: FakePerformanceObserver[] = [];
  static throwOnObserve = false;

  readonly callback: (list: { getEntries: () => unknown[] }) => void;
  observed: { entryTypes: string[] } | null = null;

  constructor(callback: (list: { getEntries: () => unknown[] }) => void) {
    this.callback = callback;
    FakePerformanceObserver.instances.push(this);
  }

  observe(options: { entryTypes: string[] }): void {
    if (FakePerformanceObserver.throwOnObserve) throw new Error("longtask unsupported");
    this.observed = options;
  }
}

type Trace = typeof import("./trace");

async function freshTrace(): Promise<Trace> {
  vi.resetModules();
  return await import("./trace");
}

beforeEach(() => {
  FakePerformanceObserver.instances = [];
  FakePerformanceObserver.throwOnObserve = false;
  vi.stubGlobal("PerformanceObserver", FakePerformanceObserver);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the long-task observer", () => {
  it("subscribes once and records only blocks at the slow-key threshold", async () => {
    const trace = await freshTrace();
    trace.setPerfLevel("slow");
    trace.installPerfObservers();
    trace.installPerfObservers();

    expect(FakePerformanceObserver.instances).toHaveLength(1);
    expect(FakePerformanceObserver.instances[0]?.observed).toEqual({ entryTypes: ["longtask"] });

    FakePerformanceObserver.instances[0]?.callback({
      getEntries: () => [
        { duration: SLOW_KEY_MS - 1, name: "fast-block", entryType: "longtask" },
        { duration: SLOW_KEY_MS + 20, name: "", entryType: "longtask" },
      ],
    });

    const longTasks = trace.perfEvents().filter((record) => record.kind === "longtask");
    expect(longTasks).toHaveLength(1);
    expect(longTasks[0]).toMatchObject({ name: "longtask", ms: SLOW_KEY_MS + 20 });
    expect(longTasks[0]?.data).toEqual({ entryType: "longtask" });
  });

  it("a runtime without longtask support is skipped instead of crashing", async () => {
    FakePerformanceObserver.throwOnObserve = true;
    const trace = await freshTrace();
    expect(() => trace.installPerfObservers()).not.toThrow();
    expect(trace.perfEvents().filter((record) => record.kind === "longtask")).toEqual([]);
  });
});
