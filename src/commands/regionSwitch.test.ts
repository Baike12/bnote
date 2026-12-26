import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/commands/builtin";
import { getCommand } from "./registry";
import { keyRegionOwner, setActiveKeyRegion } from "./globalKeys";
import { selectMainColumn, useAppStore } from "@/state/appStore";
import { DEFAULT_MAIN_COLUMNS } from "@/study/layoutModel";
import { useCodeStore } from "@/code/store";
import {
  registerCodeEditor,
  unregisterCodeEditor,
  type CodeEditorHandle,
} from "@/code/editor/registry";

/**
 * ⌘⌥A / ⌘⌥N / ⌘⌥R move the middle column and the keyboard together in both
 * three-column layouts (study and code):
 *
 * - the Agent input is a text box in both layouts, so the command focuses it
 *   in both (the panel turns the signal into "focus the input, IME to
 *   Chinese");
 * - the content column is a PDF / web page in study mode (no input of its
 *   own, so the command claims the reading region and releases the notes /
 *   Agent caret) and a CodeMirror file in code mode (the command focuses the
 *   editor).
 *
 * Both commands used to be gated on `mode === "study"`, which made them
 * no-ops in code mode (observed: "⌘⌥A does nothing while editing code").
 */

/** The caret is placed on the next frame; node has no frame clock. */
function stubFrame() {
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    fn(0);
    return 0;
  });
}

/**
 * A code editor handle whose selection is `from..to` of `text`, with just the
 * parts `quoteCodeSelection` reads. Cast because an EditorView is a whole
 * runtime; building one in node would test CodeMirror, not the quote.
 */
function fakeEditor(text: string, from: number, to: number): CodeEditorHandle {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === "\n") starts.push(i + 1);
  const view = {
    state: {
      doc: {
        lineAt: (pos: number) => {
          let number = 1;
          for (let i = 0; i < starts.length; i += 1) if (starts[i] <= pos) number = i + 1;
          return { number };
        },
      },
      selection: { main: { from, to, empty: from === to } },
      sliceDoc: (a: number, b: number) => text.slice(a, b),
    },
    dom: { isConnected: true },
  };
  return {
    root: "/proj",
    path: "src/a.ts",
    language: "typescript",
    view,
  } as unknown as CodeEditorHandle;
}

const SOURCE = "function a() {\n  return 1;\n}\n";

describe("reaching the agent input", () => {
  beforeEach(stubFrame);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  for (const mode of ["study", "code"] as const) {
    it(`puts the assistant in the middle and asks its panel to focus the input (${mode})`, () => {
      useAppStore.setState({
        mode,
        mainColumns: { ...DEFAULT_MAIN_COLUMNS },
        agentPanelCommand: null,
      });
      getCommand("region.focus-agent")?.run();
      const store = useAppStore.getState();
      expect(selectMainColumn(store)).toBe("agent");
      // Identical in both modes: the signal, not a mode-specific branch.
      expect(store.agentPanelCommand?.kind).toBe("focus-input");
    });
  }

  it("is unavailable where no agent panel is mounted", () => {
    for (const mode of ["notes", "projects"] as const) {
      useAppStore.setState({ mode });
      expect(getCommand("region.focus-agent")?.when?.() ?? true).toBe(false);
    }
  });

  /**
   * The chord doubles as "quote this code": with a selection in the editor the
   * reference travels with the focus signal, so the box opens already holding
   * it. Zed spells this `agent::AddSelectionToThread`; the text form has to
   * carry the path and the line range itself.
   */
  it("carries a selected block of code into the input signal", () => {
    const from = SOURCE.indexOf("  return");
    const handle = fakeEditor(SOURCE, from, from + "  return 1;".length);
    registerCodeEditor(handle);
    try {
      useAppStore.setState({
        mode: "code",
        mainColumns: { ...DEFAULT_MAIN_COLUMNS },
        agentPanelCommand: null,
      });
      getCommand("region.focus-agent")?.run();
      const req = useAppStore.getState().agentPanelCommand;
      expect(req?.kind).toBe("focus-input");
      expect(req?.insert).toBe("src/a.ts:2\n```typescript\n  return 1;\n```\n");
    } finally {
      unregisterCodeEditor(handle);
    }
  });

  it("only moves the keyboard when nothing is selected", () => {
    const handle = fakeEditor(SOURCE, 5, 5);
    registerCodeEditor(handle);
    try {
      useAppStore.setState({
        mode: "code",
        mainColumns: { ...DEFAULT_MAIN_COLUMNS },
        agentPanelCommand: null,
      });
      getCommand("region.focus-agent")?.run();
      const req = useAppStore.getState().agentPanelCommand;
      expect(req?.kind).toBe("focus-input");
      expect(req?.insert).toBeUndefined();
    } finally {
      unregisterCodeEditor(handle);
    }
  });

  /**
   * The input may already hold DOM focus while the keyboard belongs to the
   * reading region (the page never touches the main window's activeElement).
   * Focus-first would then fire no `focusin` and the panel would keep
   * answering the reading region's keys, so the command claims the region
   * itself — the same rule the code column follows.
   */
  it("claims the agent region even when the input already has focus", () => {
    useAppStore.setState({ mode: "study" });
    setActiveKeyRegion("reading");
    getCommand("region.focus-agent")?.run();
    expect(keyRegionOwner()).toBe("agent");
  });
});

describe("reaching the notes editor", () => {
  beforeEach(stubFrame);
  afterEach(() => {
    vi.unstubAllGlobals();
    const store = useAppStore.getState();
    useAppStore.setState({
      settings: { ...store.settings, codePureMode: false, notesPositionLocked: false },
    });
  });

  /**
   * Region ownership follows input events only, and this command's focus()
   * fires no `focusin` when the editor already holds DOM focus — the normal
   * state while reading, because the PDF reader never takes focus and a
   * native web page leaves the main webview's activeElement in the notes
   * editor. Ownership then stayed on the reading region and the keys kept
   * going there although the caret sat in the notes column (observed: "⌘E
   * does nothing while reading a PDF").
   */
  it("claims the notes region even when nothing fires focusin", () => {
    useAppStore.setState({ mode: "study" });
    setActiveKeyRegion("reading");
    getCommand("region.focus-notes")?.run();
    expect(keyRegionOwner()).toBe("notes");
  });

  it("is reachable from every region of both three-column layouts", () => {
    for (const mode of ["study", "code"] as const) {
      useAppStore.setState({ mode });
      for (const region of ["reading", "agent", "code", "notes"] as const) {
        setActiveKeyRegion(region);
        expect(getCommand("region.focus-notes")?.when?.() ?? true).toBe(true);
        getCommand("region.focus-notes")?.run();
        expect(keyRegionOwner()).toBe("notes");
      }
    }
  });

  it("leaves code mode's pure layout before putting the notes in the middle", () => {
    useAppStore.setState({ mode: "code", mainColumns: { ...DEFAULT_MAIN_COLUMNS } });
    useAppStore.getState().setCodePureMode(true);
    getCommand("region.focus-notes")?.run();
    expect(useAppStore.getState().settings.codePureMode).toBe(false);
    expect(selectMainColumn(useAppStore.getState())).toBe("notes");
  });

  it("keeps locked notes in place and only moves the keyboard into them", () => {
    const settings = useAppStore.getState().settings;
    useAppStore.setState({
      mode: "study",
      mainColumns: { ...DEFAULT_MAIN_COLUMNS },
      settings: { ...settings, notesPositionLocked: true },
    });
    getCommand("region.focus-notes")?.run();
    expect(selectMainColumn(useAppStore.getState())).toBe("content");
    expect(keyRegionOwner()).toBe("notes");
  });
});

describe("switching to the content column", () => {
  beforeEach(() => {
    stubFrame();
    // The precondition of this describe: the assistant holds the middle.
    // Every arranged mode's slot says so, whatever mode a test switches to.
    useAppStore.setState({ mainColumns: { study: "agent", code: "agent", invest: "agent" } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("the chord may arrive forwarded from inside the page: the page keeps the first responder", () => {
    // keepsPageFocus tells the forwarder to leave the first responder where it
    // is (see previewFocus). The study-mode keyboard hand-off itself is DOM
    // work and is covered in storeCommands.integration.test.ts.
    expect(getCommand("region.focus-reading")?.keepsPageFocus).toBe(true);
  });

  it("also leaves the change list in code mode: the content column is the file", () => {
    useAppStore.setState({ mode: "code" });
    useCodeStore.setState({ diffOpen: true });
    getCommand("region.focus-reading")?.run();
    expect(selectMainColumn(useAppStore.getState())).toBe("content");
    expect(useCodeStore.getState().diffOpen).toBe(false);
  });

  it("is unavailable where there is no content column to switch to", () => {
    for (const mode of ["notes", "projects"] as const) {
      useAppStore.setState({ mode });
      expect(getCommand("region.focus-reading")?.when?.() ?? true).toBe(false);
    }
  });

  /**
   * Region ownership follows "where the user last acted", and a command is not
   * an input event. In code mode the switch has to claim the region itself:
   * with no editor to focus (empty pane, bitmap, change list) nothing fires
   * `focusin`, so the Agent panel kept the keyboard and ⌘I ran its history
   * binding while the user was looking at the code column (observed).
   */
  it("hands the keyboard to the code region in code mode, even with nothing to focus", () => {
    useAppStore.setState({ mode: "code" });
    setActiveKeyRegion("agent");
    getCommand("region.focus-reading")?.run();
    expect(keyRegionOwner()).toBe("code");
  });
});

/**
 * The panel actions (new / fork / back / history) belong to the panel, and the
 * panel is mounted in both three-column layouts. They were gated on
 * `mode === "study"`, so in code mode the fork binding fell through to the next
 * candidate for ⌘N — the global "new note" — and created a note instead
 * (observed). The gate is the layout, not the mode.
 */
describe("assistant panel actions in the code layout", () => {
  it("fork and back run in code mode, like in study mode", () => {
    for (const mode of ["study", "code"] as const) {
      useAppStore.setState({ mode, agentPanelCommand: null });
      expect(getCommand("agent.fork-session")?.when?.() ?? true).toBe(true);
      getCommand("agent.fork-session")?.run();
      expect(useAppStore.getState().agentPanelCommand?.kind).toBe("fork");
      getCommand("agent.back-from-fork")?.run();
      expect(useAppStore.getState().agentPanelCommand?.kind).toBe("back");
    }
  });

  it("is unavailable where no panel is mounted", () => {
    for (const mode of ["notes", "projects"] as const) {
      useAppStore.setState({ mode });
      expect(getCommand("agent.fork-session")?.when?.() ?? true).toBe(false);
      expect(getCommand("agent.back-from-fork")?.when?.() ?? true).toBe(false);
    }
  });
});
