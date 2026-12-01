import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `installRemoteEvents` is the app's only mirror of the remote channel: the
 * backend owns the socket and emits `remote-event` frames, the settings page
 * reads the store. Two contracts are locked here:
 *
 *   - a status frame replaces the status *and* the error (a reconnect must not
 *     keep showing the last failure), while an error frame keeps the status
 *     (a dropped socket does not mean "disabled");
 *   - a malformed frame never reaches the store, and a runtime without an
 *     event source (the browser harness) installs a harmless teardown instead
 *     of rejecting the app startup.
 */

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  unlisten: vi.fn(),
  listenError: null as Error | null,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, handler: (e: { payload: unknown }) => void) => {
    if (mocks.listenError) throw mocks.listenError;
    mocks.listeners.set(event, handler);
    return mocks.unlisten;
  },
}));

import { installRemoteEvents } from "./events";
import { useRemoteStore } from "./store";

function emit(payload: unknown): void {
  const handler = mocks.listeners.get("remote-event");
  expect(handler, "no handler for remote-event").toBeDefined();
  handler?.({ payload });
}

beforeEach(() => {
  mocks.listeners.clear();
  mocks.unlisten.mockClear();
  mocks.listenError = null;
  useRemoteStore.setState({ status: "disabled", lastError: null });
});

describe("the store's default", () => {
  it("starts disabled with no error, and a status without an error clears the old one", () => {
    expect(useRemoteStore.getState()).toMatchObject({ status: "disabled", lastError: null });
    useRemoteStore.getState().setStatus("offline", "旧错误");
    expect(useRemoteStore.getState()).toMatchObject({ status: "offline", lastError: "旧错误" });
    useRemoteStore.getState().setStatus("online");
    expect(useRemoteStore.getState()).toMatchObject({ status: "online", lastError: null });
  });
});

describe("installing the subscription", () => {
  it("listens once to remote-event and the returned teardown unsubscribes", async () => {
    const off = await installRemoteEvents();
    expect([...mocks.listeners.keys()]).toEqual(["remote-event"]);
    off();
    expect(mocks.unlisten).toHaveBeenCalledTimes(1);
  });

  it("without an event source it returns a no-op teardown instead of rejecting", async () => {
    mocks.listenError = new Error("no tauri runtime");
    const off = await installRemoteEvents();
    expect(typeof off).toBe("function");
    expect(() => off()).not.toThrow();
    expect(mocks.listeners.size).toBe(0);
  });
});

describe("a status frame", () => {
  it("replaces the status and clears a previously reported error", async () => {
    await installRemoteEvents();
    useRemoteStore.setState({ status: "offline", lastError: "连接被拒绝" });

    emit({ type: "status", status: "online" });

    expect(useRemoteStore.getState()).toMatchObject({ status: "online", lastError: null });
  });

  it("carries the channel error with the status", async () => {
    await installRemoteEvents();

    emit({ type: "status", status: "offline", error: "reconnect failed" });

    expect(useRemoteStore.getState()).toMatchObject({
      status: "offline",
      lastError: "reconnect failed",
    });
  });
});

describe("an error frame", () => {
  it("records the message but never invents a status", async () => {
    await installRemoteEvents();
    useRemoteStore.setState({ status: "online", lastError: null });

    emit({ type: "error", message: "websocket closed" });

    expect(useRemoteStore.getState()).toMatchObject({
      status: "online",
      lastError: "websocket closed",
    });
  });

  it("prefers the error field over the message field", async () => {
    await installRemoteEvents();

    emit({ type: "error", error: "code 1006", message: "ignored" });

    expect(useRemoteStore.getState().lastError).toBe("code 1006");
  });
});

describe("malformed frames", () => {
  it("never reach the store", async () => {
    await installRemoteEvents();
    useRemoteStore.setState({ status: "online", lastError: "kept" });

    for (const payload of [
      null,
      "remote-event",
      42,
      {},
      { type: 7 },
      { type: "status" },
      { type: "status", status: 1, error: "x" },
      { type: "error" },
      { type: "error", error: 42, message: null },
      { type: "unknown", status: "offline", error: "x" },
    ]) {
      emit(payload);
      expect(useRemoteStore.getState(), JSON.stringify(payload)).toMatchObject({
        status: "online",
        lastError: "kept",
      });
    }
  });
});
