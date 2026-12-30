import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPointerOwner,
  installPointerOwner,
  requestPointerResolve,
  type PointerOwner,
} from "@/lib/pointerOwner";
import type { PointerCursorPayload } from "@/lib/tauri";
import { fakeVault } from "@/test/fakeVault";

/**
 * The pointer shape owner: the page resolves the CSS under the pointer and
 * reports the shape to the native layer. These cases lock the reporting rules —
 * one report per change, one resolve per frame, a framed document owns its own
 * pointer — because a missing report is a stuck cursor on screen.
 */

interface Frames {
  flush: () => void;
  pending: () => number;
}

function stubFrames(): Frames {
  let queue: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    queue.push(callback);
    return queue.length;
  });
  return {
    flush: () => {
      const run = queue;
      queue = [];
      for (const callback of run) callback(0);
    },
    pending: () => queue.length,
  };
}

function pointAt(element: Element | null): void {
  Object.defineProperty(document, "elementFromPoint", {
    value: () => element,
    configurable: true,
  });
}

function element(cursor: string): HTMLElement {
  const node = document.createElement("div");
  node.style.cursor = cursor;
  document.body.appendChild(node);
  return node;
}

/**
 * An element whose computed cursor is an image declaration. jsdom does not
 * model `url(...)` cursors, so the test carrier is the computed style itself.
 */
function imageElement(declaration: string): HTMLElement {
  const node = document.createElement("div");
  node.dataset.cursorDeclaration = declaration;
  document.body.appendChild(node);
  return node;
}

function move(x = 10, y = 20): void {
  window.dispatchEvent(new MouseEvent("pointermove", { clientX: x, clientY: y }));
}

/** One owner with a recordable native report; disposed with the test. */
let owners: PointerOwner[] = [];

function owner(): { send: ReturnType<typeof vi.fn>; frames: Frames } {
  const frames = stubFrames();
  const send = vi.fn(async (_payload: PointerCursorPayload) => {});
  const created = createPointerOwner(window, send);
  created.install();
  owners.push(created);
  return { send, frames };
}

beforeEach(() => {
  document.body.replaceChildren();
  document.documentElement.removeAttribute("data-gesture-cursor");
  document.documentElement.style.removeProperty("--gesture-cursor");
});

afterEach(() => {
  for (const created of owners) created.dispose();
  owners = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("createPointerOwner", () => {
  it("reports the shape the CSS under the pointer asks for", () => {
    const { send, frames } = owner();
    pointAt(element("pointer"));
    move();
    // Coalesced to one resolve per frame.
    move(11, 21);
    expect(frames.pending()).toBe(1);
    frames.flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith({ shape: "pointer" });
  });

  it("stays silent while the shape does not change", () => {
    const { send, frames } = owner();
    pointAt(element("pointer"));
    move();
    frames.flush();
    move(12, 22);
    frames.flush();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("follows the pointer onto another element", () => {
    const { send, frames } = owner();
    const row = element("pointer");
    pointAt(row);
    move();
    frames.flush();
    pointAt(element("col-resize"));
    move(40, 50);
    frames.flush();
    expect(send).toHaveBeenLastCalledWith({ shape: "col-resize" });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("resolves again when the gesture lock replaces the CSS under a resting pointer", async () => {
    const { send, frames } = owner();
    pointAt(element("row-resize"));
    move();
    frames.flush();
    expect(send).toHaveBeenLastCalledWith({ shape: "row-resize" });

    // The lock is a root attribute: no pointer event fires, only the DOM change
    // (its `!important` rule is what changes the computed cursor under the
    // pointer; the element here carries the value the lock would paint).
    pointAt(element("col-resize"));
    document.documentElement.setAttribute("data-gesture-cursor", "");
    await Promise.resolve();
    expect(frames.pending()).toBe(1);
    frames.flush();
    expect(send).toHaveBeenLastCalledWith({ shape: "col-resize" });
  });

  it("resolves again after scroll, resize and key events", () => {
    const { frames } = owner();
    pointAt(element("pointer"));
    move();
    frames.flush();
    for (const dispatch of [
      () => window.dispatchEvent(new Event("scroll")),
      () => window.dispatchEvent(new Event("resize")),
      () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
    ]) {
      dispatch();
      expect(frames.pending()).toBe(1);
      frames.flush();
    }
  });

  it("publishes the arrow when nothing is under the pointer", () => {
    const { send, frames } = owner();
    pointAt(null);
    move();
    frames.flush();
    expect(send).toHaveBeenLastCalledWith({ shape: "arrow" });
  });

  it("resolves the resting pointer only once the pointer has been seen", () => {
    const frames = stubFrames();
    const send = vi.fn(async (_payload: PointerCursorPayload) => {});
    const created = createPointerOwner(window, send);
    created.install();
    created.install();
    created.refresh();
    frames.flush();
    expect(send).not.toHaveBeenCalled();
    pointAt(element("pointer"));
    move();
    frames.flush();
    expect(send).toHaveBeenLastCalledWith({ shape: "pointer" });
  });

  it("gives a framed document its own pointer until it reports", () => {
    const { send, frames } = owner();
    pointAt(element("pointer"));
    move();
    frames.flush();

    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    pointAt(frame);
    move(100, 100);
    frames.flush();
    expect(send).toHaveBeenLastCalledWith({ shape: "arrow" });

    window.dispatchEvent(
      new MessageEvent("message", {
        data: { __bnotePreview: "t", cursorFacts: { cursor: "text" } },
      }),
    );
    expect(send).toHaveBeenLastCalledWith({ shape: "text" });

    // Moving back out of the frame resolves the app's own element again.
    pointAt(element("col-resize"));
    move(10, 20);
    frames.flush();
    expect(send).toHaveBeenLastCalledWith({ shape: "col-resize" });
  });

  it("ignores messages that carry no cursor facts", () => {
    const { send } = owner();
    for (const data of [null, "text", {}, { cursorFacts: null }, { cursorFacts: { cursor: 1 } }]) {
      window.dispatchEvent(new MessageEvent("message", { data }));
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("accepts facts whose optional fields are missing", () => {
    const { send } = owner();
    window.dispatchEvent(
      new MessageEvent("message", { data: { cursorFacts: { cursor: "pointer", base: 7 } } }),
    );
    expect(send).toHaveBeenLastCalledWith({ shape: "pointer" });
  });

  it("drops a rejected report instead of letting it escape", async () => {
    const frames = stubFrames();
    const send = vi.fn(async (_payload: PointerCursorPayload) => {
      throw new Error("native report failed");
    });
    const created = createPointerOwner(window, send);
    created.install();
    owners.push(created);
    pointAt(element("pointer"));
    move();
    frames.flush();
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending frame when disposed", () => {
    const frames = stubFrames();
    const cancel = vi.fn();
    vi.stubGlobal("cancelAnimationFrame", cancel);
    const send = vi.fn(async (_payload: PointerCursorPayload) => {});
    const created = createPointerOwner(window, send);
    created.install();
    pointAt(element("pointer"));
    move();
    created.dispose();
    expect(cancel).toHaveBeenCalledTimes(1);
    // A disposed owner no longer resolves: the frame it dropped cannot report.
    frames.flush();
    expect(send).not.toHaveBeenCalled();
  });

  it("hands an image cursor to the native layer with its bytes and fallback", async () => {
    const { send, frames } = owner();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })),
    );
    vi.spyOn(window, "getComputedStyle").mockImplementation((target) => {
      const style = originalComputedStyle(target);
      const declaration =
        target instanceof HTMLElement ? target.dataset.cursorDeclaration : undefined;
      if (declaration) return { ...style, cursor: declaration } as CSSStyleDeclaration;
      return style;
    });
    pointAt(imageElement('url(\"cursor.png\") 4 6, text'));
    move();
    frames.flush();
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    expect(send).toHaveBeenLastCalledWith({
      shape: "text",
      image: { data: "AQID", hotX: 4, hotY: 6 },
    });
  });

  it("decodes an inlined data URL cursor without fetching it", async () => {
    const { send, frames } = owner();
    const fetchSpy = vi.fn(async () => {
      throw new Error("blocked by connect-src");
    });
    vi.stubGlobal("fetch", fetchSpy);
    vi.spyOn(window, "getComputedStyle").mockImplementation((target) => {
      const style = originalComputedStyle(target);
      const declaration =
        target instanceof HTMLElement ? target.dataset.cursorDeclaration : undefined;
      if (declaration) return { ...style, cursor: declaration } as CSSStyleDeclaration;
      return style;
    });
    pointAt(imageElement('url("data:image/png;base64,AQID") 4 6, text'));
    move();
    frames.flush();
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    expect(send).toHaveBeenLastCalledWith({
      shape: "text",
      image: { data: "AQID", hotX: 4, hotY: 6 },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("falls back to the shape for a malformed data URL cursor", async () => {
    const { send, frames } = owner();
    vi.spyOn(window, "getComputedStyle").mockImplementation((target) => {
      const style = originalComputedStyle(target);
      const declaration =
        target instanceof HTMLElement ? target.dataset.cursorDeclaration : undefined;
      if (declaration) return { ...style, cursor: declaration } as CSSStyleDeclaration;
      return style;
    });
    pointAt(imageElement('url("data:image/png;base64,@@@") 1 1, pointer'));
    move();
    frames.flush();
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    expect(send).toHaveBeenLastCalledWith({ shape: "pointer" });
  });

  it("falls back to the shape when the image cannot be fetched", async () => {
    const { send, frames } = owner();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, arrayBuffer: async () => new ArrayBuffer(0) })),
    );
    pointAt(imageElement('url(\"broken.png\") 2 2, pointer'));
    vi.spyOn(window, "getComputedStyle").mockImplementation((target) => {
      const style = originalComputedStyle(target);
      const declaration =
        target instanceof HTMLElement ? target.dataset.cursorDeclaration : undefined;
      if (declaration) return { ...style, cursor: declaration } as CSSStyleDeclaration;
      return style;
    });
    move();
    frames.flush();
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    expect(send).toHaveBeenLastCalledWith({ shape: "pointer" });
  });

  it("drops an image report the pointer already left", async () => {
    const { send, frames } = owner();
    let release: (value: unknown) => void = () => {};
    const loading = new Promise((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await loading;
        return { ok: true, arrayBuffer: async () => new Uint8Array([9]).buffer };
      }),
    );
    vi.spyOn(window, "getComputedStyle").mockImplementation((target) => {
      const style = originalComputedStyle(target);
      const declaration =
        target instanceof HTMLElement ? target.dataset.cursorDeclaration : undefined;
      if (declaration) return { ...style, cursor: declaration } as CSSStyleDeclaration;
      return style;
    });
    pointAt(imageElement('url(\"slow.png\") 0 0, text'));
    move();
    frames.flush();
    pointAt(element("grab"));
    move(30, 30);
    frames.flush();
    expect(send).toHaveBeenLastCalledWith({ shape: "grab" });
    release(undefined);
    await Promise.resolve();
    await Promise.resolve();
    // The image arrived after the pointer moved on: it must not paint.
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("encodes a large picture in chunks", async () => {
    const { send, frames } = owner();
    const big = new Uint8Array(0x8000 + 3);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, arrayBuffer: async () => big.buffer })),
    );
    vi.spyOn(window, "getComputedStyle").mockImplementation((target) => {
      const style = originalComputedStyle(target);
      const declaration =
        target instanceof HTMLElement ? target.dataset.cursorDeclaration : undefined;
      if (declaration) return { ...style, cursor: declaration } as CSSStyleDeclaration;
      return style;
    });
    pointAt(imageElement('url(\"big.png\") 0 0, grab'));
    move();
    frames.flush();
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    const payload = send.mock.calls[0][0] as PointerCursorPayload;
    expect(payload.image?.data).toBe(btoa(String.fromCharCode(...big)));
  });
});

describe("the app owner", () => {
  it("installs once and forwards resolve requests", () => {
    const frames = stubFrames();
    const setPointerCursor = vi.spyOn(fakeVault.api, "setPointerCursor");
    installPointerOwner();
    installPointerOwner();
    pointAt(element("pointer"));
    move();
    frames.flush();
    expect(setPointerCursor).toHaveBeenCalledWith({ shape: "pointer" });
    requestPointerResolve();
    expect(frames.pending()).toBe(1);
  });
});

/** jsdom's own getComputedStyle, captured before any spy replaces it. */
const originalComputedStyle = window.getComputedStyle.bind(window);
