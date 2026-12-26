import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The command table imports the code-project commands, which pull xterm in;
// xterm probes a 2D canvas while its module evaluates, and jsdom has no canvas
// implementation. A null context is enough — no test here renders a terminal.
vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = () => null;
});

import "@/commands/builtin";
import { setAgentPageTurn, setPdfPageTurn } from "@/study/pageTurn";
import { selectMainColumn, useAppStore, setConfigSnapshot } from "@/state/appStore";
import { DEFAULT_MAIN_COLUMNS } from "@/study/layoutModel";
import {
  activeKeyRegion,
  installGlobalKeybindings,
  keyRegionOwner,
  regionFromTarget,
  regionOnScreen,
  setActiveKeyRegion,
  setHotkeyRecording,
  setKeyModalOpen,
} from "./globalKeys";
import { applyOverrides } from "./keys";

/**
 * The window-level listener is the app's single keyboard entry point: it runs
 * in the capture phase so a chord works in the sidebar, a modal or the editor.
 * These tests dispatch real keydowns at real DOM nodes and assert what the
 * listener did — that is the only place the region scoping of a key is
 * actually observable end to end.
 *
 * `installGlobalKeybindings` is idempotent in the sense that matters here: it
 * has no uninstall, so the file installs it once and every test resets the
 * state the listener reads.
 */

const installed = installGlobalKeybindings;

function region(name: string, visible = true): HTMLElement {
  const el = document.createElement("div");
  el.setAttribute("data-key-region", name);
  // jsdom has no layout, so a mounted region reports no client rects. The
  // region model reads "no rects" as "not on screen"; a test region that is
  // meant to be visible has to say so.
  Object.defineProperty(el, "getClientRects", {
    configurable: true,
    value: () => (visible ? [{ width: 100, height: 100 }] : []),
  });
  document.body.append(el);
  return el;
}

function keydown(target: Element, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    metaKey: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
  setConfigSnapshot({});
  applyOverrides({});
  setHotkeyRecording(false);
  setKeyModalOpen(false);
  setActiveKeyRegion("notes");
  useAppStore.setState({
    modal: null,
    toast: null,
    mode: "notes",
    mainColumns: { ...DEFAULT_MAIN_COLUMNS },
    agentPanelCommand: null,
    studyContent: null,
    settings: { ...useAppStore.getState().settings, vim: false, studyWebZoom: 1 },
  });
  installed();
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("region ownership from input events", () => {
  it("the region attribute on the nearest ancestor decides the target's region", () => {
    const notes = region("notes");
    const child = document.createElement("span");
    notes.append(child);

    expect(regionFromTarget(child)).toBe("notes");
    expect(regionFromTarget(notes)).toBe("notes");
    expect(regionFromTarget(document.body)).toBeNull();
    expect(regionFromTarget(null)).toBeNull();
  });

  it("an unknown region name is not a region, so it cannot own the keyboard", () => {
    const el = region("nowhere");
    expect(regionFromTarget(el)).toBeNull();
  });

  it("nested regions resolve to the innermost one: the panel inside a column owns its keys", () => {
    const notes = region("notes");
    const agent = region("agent");
    notes.append(agent);
    const child = document.createElement("b");
    agent.append(child);

    expect(regionFromTarget(child)).toBe("agent");
  });

  it("a region with no layout box or hidden visibility is not on screen and must not take keys", () => {
    expect(regionOnScreen("notes")).toBe(false);

    region("notes");
    expect(regionOnScreen("notes")).toBe(true);

    region("agent", false);
    expect(regionOnScreen("agent")).toBe(false);

    const hidden = region("reading");
    hidden.style.visibility = "hidden";
    expect(regionOnScreen("reading")).toBe(false);
  });

  it("a pointer down inside a region hands it the keyboard", () => {
    const notes = region("notes");
    const agent = region("agent");

    notes.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(keyRegionOwner()).toBe("notes");

    agent.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(keyRegionOwner()).toBe("agent");
  });

  it("a focusin never steals the ownership (a programmatic .focus() fires a *trusted* focusin)", () => {
    // Regression: every document swap re-focuses the editor, and that focusin
    // is trusted like any other — letting it claim the region stole the
    // keyboard from the region the user last clicked (the second ⌘⌥→ after
    // an invest scope switch silently landed in notes and dropped).
    const invest = region("invest");
    const notes = region("notes");

    invest.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(keyRegionOwner()).toBe("invest");

    notes.dispatchEvent(new Event("focusin", { bubbles: true }));
    expect(keyRegionOwner()).toBe("invest");
  });

  it("scrolling a region hands it the keyboard too: reading a PDF requires no click", () => {
    const reading = region("reading");
    reading.dispatchEvent(new Event("wheel", { bubbles: true }));
    expect(keyRegionOwner()).toBe("reading");
  });

  it("typing in a region claims the keyboard; a chord does not", () => {
    const notes = region("notes");
    const field = document.createElement("input");
    notes.append(field);
    region("agent");

    // Scrolled the Agent transcript last; the caret is in the note editor.
    setActiveKeyRegion("agent");
    keydown(field, "x", { metaKey: false });
    expect(keyRegionOwner()).toBe("notes");

    // A chord is not typing: after a click on the PDF the DOM focus still sits
    // in the note editor, and the content region's own chords must keep
    // reaching it.
    setActiveKeyRegion("agent");
    keydown(field, "b");
    expect(keyRegionOwner()).toBe("agent");
  });

  it("the focused region wins when the owner is off screen (focus is the fallback)", () => {
    // focusin no longer claims the region (a programmatic .focus() fires a
    // trusted focusin too), so this exercises the real fallback: the owner
    // is invisible → document.activeElement decides.
    region("notes", false);
    region("agent");
    const input = document.createElement("input");
    region("agent").append(input);
    input.focus();

    expect(activeKeyRegion()).toBe("agent");
  });
});

describe("a keydown resolves in the region it was pressed in", () => {
  it("⌘P runs the palette from the notes region and consumes the event", () => {
    const notes = region("notes");
    setActiveKeyRegion("notes");

    const event = keydown(notes, "p");

    expect(event.defaultPrevented).toBe(true);
    expect(useAppStore.getState().modal).toBe("palette");
  });

  it("⌘B is a notes-region binding and does nothing from the reading region", () => {
    const reading = region("reading");
    setActiveKeyRegion("reading");

    const event = keydown(reading, "b");

    expect(event.defaultPrevented).toBe(false);
    expect(useAppStore.getState().toast).toBeNull();
  });

  it("⌘⌥A is captured in the reading region while the agent panel is mounted, and skipped otherwise", () => {
    const reading = region("reading");
    setActiveKeyRegion("reading");

    // Notes mode has no agent panel: the command's when is false, so the
    // candidates run out and the key is passed through.
    expect(keydown(reading, "a", { altKey: true }).defaultPrevented).toBe(false);

    useAppStore.setState({ mode: "study" });
    const event = keydown(reading, "a", { altKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(useAppStore.getState().agentPanelCommand?.kind).toBe("focus-input");
  });

  it("the Agent jump bound in the code region runs there and hands the keyboard to the Agent", () => {
    // The command is not global: the code editor gets its own binding, and
    // that copy answers only in the code region.
    applyOverrides({ code: { "region.focus-agent": "Mod-w" } });
    const code = region("code");
    setActiveKeyRegion("code");
    useAppStore.setState({ mode: "code", mainColumns: { ...DEFAULT_MAIN_COLUMNS } });

    const event = keydown(code, "w");

    expect(event.defaultPrevented).toBe(true);
    expect(selectMainColumn(useAppStore.getState())).toBe("agent");
    expect(useAppStore.getState().agentPanelCommand?.kind).toBe("focus-input");
    // The jump claims the region it moved the keyboard to.
    expect(keyRegionOwner()).toBe("agent");
  });

  it("a plain letter is never taken, so typing in the editor is untouched", () => {
    const notes = region("notes");
    setActiveKeyRegion("notes");

    const event = keydown(notes, "b", { metaKey: false });
    expect(event.defaultPrevented).toBe(false);
  });

  it("bare PageDown turns the middle column's page from whichever region holds the keyboard", () => {
    const reading = region("reading");
    const notes = region("notes");
    const pager = { canFlip: () => true, prev: vi.fn(), next: vi.fn() };
    setPdfPageTurn(pager);
    useAppStore.setState({ mode: "study", mainColumns: { ...DEFAULT_MAIN_COLUMNS } });

    try {
      setActiveKeyRegion("reading");
      expect(keydown(reading, "PageDown", { metaKey: false }).defaultPrevented).toBe(true);
      expect(pager.next).toHaveBeenCalledTimes(1);

      // The page-turn command is global: the same bare key pressed while the
      // notes region holds the keyboard turns the same page.
      pager.next.mockClear();
      setActiveKeyRegion("notes");
      expect(keydown(notes, "PageDown", { metaKey: false }).defaultPrevented).toBe(true);
      expect(pager.next).toHaveBeenCalledTimes(1);
    } finally {
      setPdfPageTurn(null);
    }
  });

  it("the key follows the middle column, not the focus: the assistant scrolls while it holds the middle", () => {
    const notes = region("notes");
    const pager = { canFlip: () => true, prev: vi.fn(), next: vi.fn() };
    const agent = { canFlip: () => true, prev: vi.fn(), next: vi.fn() };
    setPdfPageTurn(pager);
    setAgentPageTurn(agent);
    // The assistant column took the middle; the keyboard is still in the notes.
    useAppStore.setState({
      mode: "study",
      mainColumns: { ...DEFAULT_MAIN_COLUMNS, study: "agent" },
    });
    setActiveKeyRegion("notes");

    try {
      expect(keydown(notes, "PageDown", { metaKey: false }).defaultPrevented).toBe(true);
      expect(agent.next).toHaveBeenCalledTimes(1);
      expect(pager.next).not.toHaveBeenCalled();
    } finally {
      setPdfPageTurn(null);
      setAgentPageTurn(null);
    }
  });

  it("with the code editor in the middle the key passes through: the editor owns its paging", () => {
    const notes = region("notes");
    const agent = { canFlip: () => true, prev: vi.fn(), next: vi.fn() };
    setAgentPageTurn(agent);
    useAppStore.setState({ mode: "code", mainColumns: { ...DEFAULT_MAIN_COLUMNS } });
    setActiveKeyRegion("notes");

    try {
      expect(keydown(notes, "PageDown", { metaKey: false }).defaultPrevented).toBe(false);
      expect(agent.next).not.toHaveBeenCalled();
    } finally {
      setAgentPageTurn(null);
    }
  });

  it("while a hotkey is being recorded the app takes no key at all", () => {
    const notes = region("notes");
    setActiveKeyRegion("notes");
    setHotkeyRecording(true);

    const event = keydown(notes, "p");
    expect(event.defaultPrevented).toBe(false);
    expect(useAppStore.getState().modal).toBeNull();
  });

  it("while a modal is open only global commands run: ⌘B stays with the overlay's input", () => {
    const notes = region("notes");
    setActiveKeyRegion("notes");
    setKeyModalOpen(true);

    expect(keydown(notes, "b").defaultPrevented).toBe(false);
    expect(keydown(notes, "p").defaultPrevented).toBe(true);
    expect(useAppStore.getState().modal).toBe("palette");
  });

  it("a text input keeps its own editing chords even where the region binds them", () => {
    applyOverrides({ notes: { "edit.toggle-todo": "Mod-a" } });
    const notes = region("notes");
    const input = document.createElement("input");
    notes.append(input);
    setActiveKeyRegion("notes");

    // ⌘A in a form field must select all; the region binding is for the
    // editor, not for inputs.
    input.focus();
    expect(keydown(input, "a").defaultPrevented).toBe(false);

    // Outside the input the same chord is the bound command.
    expect(keydown(notes, "a").defaultPrevented).toBe(true);
  });

  it("bare arrow keys belong to an editable target, modified chords do not", () => {
    region("notes");
    applyOverrides({ notes: { "edit.toggle-todo": "Ctrl-l" } });
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    setActiveKeyRegion("notes");

    textarea.focus();
    expect(keydown(textarea, "ArrowDown", { metaKey: false }).defaultPrevented).toBe(false);
    expect(keydown(textarea, "l", { metaKey: false, ctrlKey: true }).defaultPrevented).toBe(true);
  });
});
