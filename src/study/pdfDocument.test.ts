import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * pdf.js makes the loading task the owner of the worker it reads through, so
 * a shared `GlobalWorkerOptions.workerPort` is destroyed by whichever document
 * closes first. These tests lock the replacement contract: every document
 * gets its own worker, and a destroy reaches only that worker.
 */
const state = vi.hoisted(() => {
  const ports: Array<{ terminated: boolean; terminate: () => void }> = [];
  const tasks: Array<{
    options: Record<string, unknown>;
    destroy: ReturnType<typeof vi.fn>;
    promise: Promise<unknown>;
  }> = [];
  const events: string[] = [];
  const getDocument = vi.fn((options: Record<string, unknown>) => {
    const task = {
      options,
      destroy: vi.fn(async () => {
        events.push("transport");
      }),
      promise: Promise.resolve({}),
    };
    tasks.push(task);
    return task;
  });
  return { ports, tasks, events, getDocument };
});

vi.mock("@/study/pdfWorker?worker", () => ({
  default: class {
    terminated = false;
    constructor() {
      state.ports.push(this);
    }
    terminate() {
      this.terminated = true;
      state.events.push("terminate");
    }
  },
}));

vi.mock("pdfjs-dist", () => ({
  PDFWorker: {
    create: vi.fn(({ port }: { port: unknown }) => ({ port })),
  },
  getDocument: state.getDocument,
}));

import { openPdfDocument } from "./pdfDocument";

describe("openPdfDocument", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.ports.length = 0;
    state.tasks.length = 0;
    state.events.length = 0;
  });

  it("gives every document its own worker and port", () => {
    openPdfDocument(new Uint8Array([1]));
    openPdfDocument(new Uint8Array([2]));

    expect(state.ports).toHaveLength(2);
    expect(state.ports[0]).not.toBe(state.ports[1]);
    const workers = state.getDocument.mock.calls.map(
      ([options]) => (options as { worker: { port: unknown } }).worker,
    );
    expect(workers[0]).not.toBe(workers[1]);
    expect(workers[0].port).toBe(state.ports[0]);
    expect(workers[1].port).toBe(state.ports[1]);
  });

  it("destroys the transport before terminating only its own worker", async () => {
    const first = openPdfDocument(new Uint8Array([1]));
    openPdfDocument(new Uint8Array([2]));

    await first.destroy();

    expect(state.events).toEqual(["transport", "terminate"]);
    expect(state.tasks[0].destroy).toHaveBeenCalledTimes(1);
    expect(state.tasks[1].destroy).not.toHaveBeenCalled();
    expect(state.ports[0].terminated).toBe(true);
    expect(state.ports[1].terminated).toBe(false);
  });

  it("still releases the worker when the transport is already gone", async () => {
    const session = openPdfDocument(new Uint8Array([1]));
    state.tasks[0].destroy.mockRejectedValueOnce(new Error("worker was destroyed"));

    await expect(session.destroy()).resolves.toBeUndefined();
    expect(state.ports[0].terminated).toBe(true);
  });
});
