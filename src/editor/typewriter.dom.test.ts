/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { typewriterExtension } from "./typewriter";
import { typewriterReserve } from "./typewriterPosition";

/**
 * Typewriter mode keeps the caret line at a fixed share of the viewport.
 *
 * The extension is reached only through CodeEditor.tsx, so its lifecycle is
 * locked here against a real EditorView:
 *  - mounting writes the scroll container's top/bottom reserve (the CSS
 *    padding that lets the first and last line reach the target height);
 *  - a selection or document change re-centres the caret through
 *    requestMeasure (a synchronous scrollTop write is clobbered by CM's own
 *    scroll maintenance in the same update);
 *  - a position change rebuilds the extension, so the reserve follows;
 *  - destroying the view removes the reserve properties (a stale var would
 *    leave a later plain editor with phantom padding).
 *
 * jsdom has no layout: geometry is stubbed, the contract is the arithmetic of
 * typewriterPosition (already unit-tested) plus the wiring.
 */

class ResizeObserverStub {
  static instances: ResizeObserverStub[] = [];
  readonly callback: () => void;
  constructor(callback: () => void) {
    this.callback = callback;
    ResizeObserverStub.instances.push(this);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const hosts: HTMLElement[] = [];

function mount(doc = "a\nb\nc\n", position = 0.5, options: { reserveTop?: boolean } = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  return new EditorView({
    state: EditorState.create({ doc, extensions: [typewriterExtension(position, options)] }),
    parent: host,
  });
}

function px(view: EditorView, name: string): string {
  return view.scrollDOM.style.getPropertyValue(name);
}

beforeEach(() => {
  ResizeObserverStub.instances = [];
  Object.defineProperty(globalThis, "ResizeObserver", {
    value: ResizeObserverStub,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  while (hosts.length > 0) hosts.pop()?.remove();
  vi.restoreAllMocks();
});

describe("the typewriter reserve follows the position setting", () => {
  it("mounting writes the top/bottom padding derived from the viewport and the line height", () => {
    const view = mount("a\nb\nc\n", 0.5);
    const expected = typewriterReserve(
      view.scrollDOM.clientHeight,
      view.defaultLineHeight,
      0.5,
      true,
    );
    expect(px(view, "--typewriter-top")).toBe(`${expected.top}px`);
    expect(px(view, "--typewriter-bottom")).toBe(`${expected.bottom}px`);
  });

  it("an out-of-range position is clamped by the same model (80% max), never taken raw", () => {
    const view = mount("a\n", 5);
    const expected = typewriterReserve(
      view.scrollDOM.clientHeight,
      view.defaultLineHeight,
      0.8,
      true,
    );
    expect(px(view, "--typewriter-top")).toBe(`${expected.top}px`);
  });

  it("reserveTop: false pins the first line to the top while keeping the bottom reserve", () => {
    // clientHeight is read during the plugin's constructor, so give jsdom a
    // viewport-sized scroller for this mount only.
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => 400,
    });
    try {
      const view = mount("a\n", 0.5, { reserveTop: false });
      const expected = typewriterReserve(400, view.defaultLineHeight, 0.5, false);
      expect(px(view, "--typewriter-top")).toBe("0px");
      expect(px(view, "--typewriter-bottom")).toBe(`${expected.bottom}px`);
      expect(expected.bottom).toBeGreaterThan(0);
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, "clientHeight", original);
      else Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
    }
  });

  it("the resize observer re-applies the reserve when the scroller changes size", () => {
    const view = mount("a\n", 0.5);
    Object.defineProperty(view.scrollDOM, "clientHeight", { configurable: true, value: 600 });
    ResizeObserverStub.instances[0].callback();
    const expected = typewriterReserve(600, view.defaultLineHeight, 0.5, true);
    expect(px(view, "--typewriter-top")).toBe(`${expected.top}px`);
  });
});

describe("centering goes through requestMeasure", () => {
  /** The caret line's centre, as coordsAtPos reports it: it moves with the
   *  scroller, so after the scroll lands the next measure sees delta 0. */
  function stubCaretCentre(view: EditorView, centreWhenUnscrolled: number) {
    vi.spyOn(view, "coordsAtPos").mockImplementation(
      () =>
        ({
          top: centreWhenUnscrolled - view.scrollDOM.scrollTop,
          bottom: centreWhenUnscrolled - view.scrollDOM.scrollTop,
          left: 0,
          right: 0,
        }) as unknown as ReturnType<EditorView["coordsAtPos"]>,
    );
  }

  /** Let CodeMirror run its measure cycle (it schedules it on the next
   *  animation frame and the plugin's requestMeasure runs after that). */
  async function settle(): Promise<void> {
    for (let i = 0; i < 6; i++) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  }

  it("a selection change shifts scrollTop by the caret-centre delta on the next measure, not synchronously", async () => {
    const view = mount("a\nb\nc\n", 0.5);
    Object.defineProperty(view.scrollDOM, "clientHeight", { configurable: true, value: 400 });
    // A caret line whose centre sits 400px below the scroller top: at 50% the
    // target centre is 200px, so the delta is +200.
    stubCaretCentre(view, 400);
    // The mount's own measure lands first (a user's caret move always follows
    // the first frame); staring the test from scrollTop 0 isolates the move.
    await settle();
    expect(view.scrollDOM.scrollTop).toBe(200);
    view.scrollDOM.scrollTop = 0;

    view.dispatch({ selection: EditorSelection.cursor(2) });

    // The synchronous phase must not write scrollTop (CM's own scroll
    // maintenance runs in the same update and would overwrite it).
    expect(view.scrollDOM.scrollTop).toBe(0);
    await settle();
    expect(view.scrollDOM.scrollTop).toBe(200);
  });

  it("a document change re-centres as well", async () => {
    const view = mount("a\nb\n", 0.5);
    Object.defineProperty(view.scrollDOM, "clientHeight", { configurable: true, value: 400 });
    stubCaretCentre(view, 400);
    await settle();
    view.scrollDOM.scrollTop = 0;

    view.dispatch({ changes: { from: 0, insert: "x" } });
    await settle();
    expect(view.scrollDOM.scrollTop).toBe(200);
  });

  it("a caret already at the target height is not nudged (the 1px dead zone)", async () => {
    const view = mount("a\nb\n", 0.5);
    Object.defineProperty(view.scrollDOM, "clientHeight", { configurable: true, value: 400 });
    // centre 200 = target 200 → delta 0.
    stubCaretCentre(view, 200);
    await settle();

    view.dispatch({ selection: EditorSelection.cursor(1) });
    await settle();
    expect(view.scrollDOM.scrollTop).toBe(0);
  });
});

describe("destroy releases the reserve", () => {
  it("no --typewriter-* property is left on the scroll container", () => {
    const view = mount("a\n");
    expect(px(view, "--typewriter-top")).not.toBe("");
    view.destroy();
    expect(px(view, "--typewriter-top")).toBe("");
    expect(px(view, "--typewriter-bottom")).toBe("");
  });
});
