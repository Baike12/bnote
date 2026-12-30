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
import { DEFAULT_MAIN_COLUMNS, type MainColumn } from "@/study/layoutModel";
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

function recorder(
  name: string,
  calls: string[],
  opts: { enabled?: () => boolean; active?: () => boolean } = {},
): HighlightSurfaceSlot {
  return {
    enabled: opts.enabled ?? (() => true),
    active: opts.active ?? (() => false),
    toggle: () => calls.push(name),
  };
}

const cleanups: Array<() => void> = [];

function baseState() {
  return {
    modal: null,
    studyContent: null,
    mode: "notes" as const,
    mainColumns: { ...DEFAULT_MAIN_COLUMNS },
  };
}

beforeEach(() => {
  Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
  setConfigSnapshot({});
  applyOverrides({});
  setHotkeyRecording(false);
  setKeyModalOpen(false);
  setActiveKeyRegion("notes");
  useAppStore.setState(baseState());
});

afterEach(() => {
  for (const off of cleanups.splice(0).reverse()) off();
  document.body.replaceChildren();
});

function studyUrl(middle: MainColumn = "content"): void {
  useAppStore.setState({
    mode: "study",
    mainColumns: { ...DEFAULT_MAIN_COLUMNS, study: middle },
    studyContent: { kind: "url", url: "https://example.com", title: "e" },
  });
}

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

  it("routes to the PDF or the web surface while the content column is in the middle", () => {
    const content = region("reading");
    setActiveKeyRegion("reading");
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("pdf", recorder("pdf", calls)));
    cleanups.push(registerHighlightSurface("web", recorder("web", calls)));
    cleanups.push(registerHighlightSurface("agent", recorder("agent", calls)));

    useAppStore.setState({
      mode: "study",
      studyContent: { kind: "pdf", path: "/v/a.pdf", title: "a" },
    });
    expect(metaEscape(content).defaultPrevented).toBe(true);

    useAppStore.setState({
      studyContent: { kind: "url", url: "https://example.com", title: "e" },
    });
    expect(metaEscape(content).defaultPrevented).toBe(true);
    expect(calls).toEqual(["pdf", "web"]);
  });

  it("the middle column decides even while the notes column owns the keyboard", () => {
    const notes = region("notes");
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("web", recorder("web", calls)));
    cleanups.push(registerHighlightSurface("agent", recorder("agent", calls)));

    studyUrl("content");
    expect(metaEscape(notes).defaultPrevented).toBe(true);

    studyUrl("agent");
    expect(metaEscape(notes).defaultPrevented).toBe(true);
    expect(calls).toEqual(["web", "agent"]);
  });

  it("the middle column decides even while the reading region owns the keyboard", () => {
    const content = region("reading");
    setActiveKeyRegion("reading");
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("web", recorder("web", calls, { active: () => true })));
    cleanups.push(registerHighlightSurface("agent", recorder("agent", calls)));

    studyUrl("agent");
    const event = metaEscape(content);
    expect(event.defaultPrevented).toBe(true);
    expect(calls).toEqual(["agent"]);
  });

  it("exits an active highlight when the notes column holds the middle", () => {
    const notes = region("notes");
    const calls: string[] = [];
    cleanups.push(
      registerHighlightSurface("agent", recorder("agent", calls, { active: () => true })),
    );
    studyUrl("notes");

    const event = metaEscape(notes);
    expect(event.defaultPrevented).toBe(true);
    expect(calls).toEqual(["agent"]);
  });

  it("passes the key through when the notes column holds the middle and nothing is active", () => {
    const notes = region("notes");
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("web", recorder("web", calls)));
    cleanups.push(registerHighlightSurface("agent", recorder("agent", calls)));
    studyUrl("notes");

    const event = metaEscape(notes);
    expect(event.defaultPrevented).toBe(false);
    expect(calls).toEqual([]);
  });

  it("passes the key through when no highlight surface is on screen (notes mode)", () => {
    const notes = region("notes");
    useAppStore.setState({
      mode: "notes",
      studyContent: { kind: "url", url: "https://example.com", title: "e" },
    });
    const calls: string[] = [];
    cleanups.push(registerHighlightSurface("web", recorder("web", calls)));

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
