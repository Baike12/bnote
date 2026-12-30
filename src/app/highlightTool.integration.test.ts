import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Builtin commands pull the code-project commands, which pull xterm in; xterm
// probes a 2D canvas during module evaluation and jsdom has no canvas.
vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = () => null;
});

import "@/commands/builtin";
import {
  installGlobalKeybindings,
  setActiveKeyRegion,
  setHotkeyRecording,
  setKeyModalOpen,
} from "@/commands/globalKeys";
import { applyOverrides } from "@/commands/keys";
import { setConfigSnapshot, useAppStore } from "@/state/appStore";
import { registerHighlightSurface, type HighlightSurfaceSlot } from "./highlightTool";

// One install for the whole file: the dispatcher adds window listeners and has
// no uninstall, so a second install would run every key twice.
installGlobalKeybindings();

function region(name: string, visible = true): HTMLElement {
  const el = document.createElement("div");
  el.setAttribute("data-key-region", name);
  // jsdom has no layout: a mounted region must say it has client rects.
  Object.defineProperty(el, "getClientRects", {
    configurable: true,
    value: () => (visible ? [{ width: 100, height: 100 }] : []),
  });
  document.body.append(el);
  return el;
}

function metaEscape(target: Element): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

function recorder(name: string, calls: string[], enabled = () => true): HighlightSurfaceSlot {
  return { enabled, toggle: () => calls.push(name) };
}

const cleanups: Array<() => void> = [];

beforeEach(() => {
  Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
  setConfigSnapshot({});
  applyOverrides({});
  setHotkeyRecording(false);
  setKeyModalOpen(false);
  setActiveKeyRegion("notes");
  useAppStore.setState({ modal: null, studyContent: null });
});

afterEach(() => {
  for (const off of cleanups.splice(0).reverse()) off();
  document.body.replaceChildren();
});

describe("the global highlight shortcut (Mod-Escape)", () => {
  it("toggles the Agent panel's highlight tool while the Agent region owns the keyboard", () => {
    const panel = region("agent");
    setActiveKeyRegion("agent");
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("agent", recorder("agent", calls)));

    const event = metaEscape(panel);
    expect(event.defaultPrevented).toBe(true);
    expect(calls).toEqual(["agent"]);
  });

  it("routes to the PDF or the web surface from the open study content in the reading region", () => {
    const content = region("reading");
    setActiveKeyRegion("reading");
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("pdf", recorder("pdf", calls)));
    cleanups.push(registerHighlightSurface("web", recorder("web", calls)));

    useAppStore.setState({ studyContent: { kind: "pdf", path: "/v/a.pdf", title: "a" } });
    expect(metaEscape(content).defaultPrevented).toBe(true);

    useAppStore.setState({
      studyContent: { kind: "url", url: "https://example.com", title: "e" },
    });
    expect(metaEscape(content).defaultPrevented).toBe(true);
    expect(calls).toEqual(["pdf", "web"]);
  });

  it("passes the key through in a region that cannot be highlighted", () => {
    const notes = region("notes");
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("agent", recorder("agent", calls)));

    const event = metaEscape(notes);
    expect(event.defaultPrevented).toBe(false);
    expect(calls).toEqual([]);
  });

  it("passes the key through when the focused surface has no tool registered", () => {
    const panel = region("agent");
    setActiveKeyRegion("agent");
    expect(metaEscape(panel).defaultPrevented).toBe(false);
  });

  it("does not run behind an open overlay", () => {
    const panel = region("agent");
    setActiveKeyRegion("agent");
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("agent", recorder("agent", calls)));
    setKeyModalOpen(true);
    useAppStore.setState({ modal: "settings" });

    expect(metaEscape(panel).defaultPrevented).toBe(false);
    expect(calls).toEqual([]);
  });

  it("does not consume a plain Escape: only ⌘Esc toggles the tool", () => {
    const panel = region("agent");
    setActiveKeyRegion("agent");
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("agent", recorder("agent", calls)));

    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    panel.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(calls).toEqual([]);
  });
});
