import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/**
 * The whole switch chain at the editor's own seam: a vim mode change runs
 * through `imeSwitchExtension.updateListener` -> `imeApply` -> the single
 * `set_input_source` IPC, which carries both halves (the helper's TIS select
 * and the main-thread context hand-off).
 *
 * The intent state machine is locked separately (imeSwitch.test.ts) and so is
 * the one-round-trip discipline (imeSwitchContext.integration.test.ts); what
 * this file adds is the wiring between them: the extension only exists inside
 * the editor tree, reads the mode from the live view, and decides the
 * math/code "keep English" case from the actual document position. A
 * regression here is invisible to the other two suites.
 *
 * The vim engine itself needs a real browser, so only `currentVimMode` is
 * faked; everything else (the extension, the editor, the decision code) is the
 * production implementation.
 */

const tauri = vi.hoisted(() => ({
  setInputSource: vi.fn(),
  getCurrentInputSource: vi.fn(),
  listInputSources: vi.fn(),
  setImeKeyCapture: vi.fn(async () => {}),
}));

vi.mock("@/lib/tauri", () => ({ api: tauri }));

const vimMode = vi.hoisted(() => ({ current: null as "insert" | "normal" | "visual" | null }));
vi.mock("./vim/vim", () => ({ currentVimMode: () => vimMode.current }));

import {
  imeBeginSkillSearch,
  imeEndSkillSearch,
  imeOnContextReady,
  imeOnEditorFocus,
  imeSyncToEditor,
  imeSwitchExtension,
  imeYield,
} from "./imeSwitch";
import { registerEditorView, unregisterEditorView } from "./api";
import { registerVimSurface } from "./vim/surfaces";
import { useAppStore } from "@/state/appStore";

const SOGOU = "com.sogou.inputmethod.sogou.pinyin";
const ABC = "com.apple.keylayout.ABC";

const views: EditorView[] = [];

/** Mounts a real editor with the production extension. */
function mount(doc = "hello"): EditorView {
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [imeSwitchExtension()] }),
    parent: document.body,
  });
  views.push(view);
  registerEditorView(view);
  return view;
}

/** The listener's documented reset path: a dispatch with vim off clears its dedup memory. */
function resetListener(view: EditorView): void {
  const { patchSettings } = useAppStore.getState();
  patchSettings({ vim: false });
  view.dispatch({});
  patchSettings({ vim: true });
}

/** Settles the deferred launch and the in-flight call. */
const tick = async (): Promise<void> => {
  await new Promise((r) => setTimeout(r, 0));
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  vi.clearAllMocks();
  vimMode.current = null;
  tauri.getCurrentInputSource.mockResolvedValue(ABC);
  tauri.listInputSources.mockResolvedValue([]);
  tauri.setInputSource.mockResolvedValue({
    switched: true,
    tisMs: 1,
    contextApplied: true,
    contextMs: 0,
  });
  useAppStore.getState().patchSettings({
    vim: true,
    ime: {
      enabled: true,
      chineseFields: true,
      insertSource: SOGOU,
      normalSource: ABC,
      mathKeepsEnglish: true,
      codeKeepsEnglish: true,
    },
  });
});

afterEach(async () => {
  imeYield();
  await tick();
  await tick();
  for (const view of views.splice(0)) {
    unregisterEditorView(view);
    view.destroy();
  }
  vi.restoreAllMocks();
});

describe("the editor-level switch chain", () => {
  it("normal -> insert performs no input-source switch and only toggles capture", async () => {
    const view = mount();
    resetListener(view);
    view.contentDOM.focus();
    vimMode.current = "normal";
    view.dispatch({});
    await tick();
    expect(tauri.setInputSource).toHaveBeenCalledTimes(1);
    expect(tauri.setInputSource).toHaveBeenCalledWith(SOGOU);
    expect(tauri.setImeKeyCapture).toHaveBeenLastCalledWith(true);

    tauri.setInputSource.mockClear();
    tauri.setImeKeyCapture.mockClear();

    vimMode.current = "insert";
    view.dispatch({});
    await tick();

    expect(tauri.setInputSource).not.toHaveBeenCalled();
    expect(tauri.setImeKeyCapture).toHaveBeenLastCalledWith(false);
  });

  it("insert -> normal keeps the writing source and turns raw key capture on", async () => {
    const view = mount();
    resetListener(view);
    view.contentDOM.focus();
    vimMode.current = "insert";
    view.dispatch({});
    await tick();
    tauri.setInputSource.mockClear();
    tauri.setImeKeyCapture.mockClear();

    vimMode.current = "normal";
    view.dispatch({});
    await tick();

    expect(tauri.setInputSource).not.toHaveBeenCalled();
    expect(tauri.setImeKeyCapture).toHaveBeenLastCalledWith(true);
  });

  it("a repeated transaction in the same mode sends nothing (the listener dedups)", async () => {
    const view = mount();
    resetListener(view);
    view.contentDOM.focus();
    vimMode.current = "insert";
    view.dispatch({});
    await tick();
    tauri.setInputSource.mockClear();
    tauri.setImeKeyCapture.mockClear();

    view.dispatch({});
    view.dispatch({});
    await tick();

    expect(tauri.setInputSource).not.toHaveBeenCalled();
    expect(tauri.setImeKeyCapture).not.toHaveBeenCalled();
  });

  it("editor focus reconciles a context miss even when the target did not change", async () => {
    const view = mount();
    resetListener(view);
    vimMode.current = "insert";
    view.dispatch({});
    await tick();
    tauri.setInputSource.mockClear();

    imeOnEditorFocus();
    await tick();

    expect(tauri.setInputSource).toHaveBeenCalledTimes(1);
    expect(tauri.setInputSource).toHaveBeenCalledWith(SOGOU);
  });

  it("a late native context retries only while the notes editor owns focus", async () => {
    const view = mount();
    resetListener(view);
    vimMode.current = "insert";
    view.dispatch({});
    await tick();
    tauri.setInputSource.mockClear();

    imeOnContextReady();
    await tick();
    expect(tauri.setInputSource).not.toHaveBeenCalled();

    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    view.contentDOM.focus();
    imeOnContextReady();
    await tick();
    expect(tauri.setInputSource).toHaveBeenCalledTimes(1);
    expect(tauri.setInputSource).toHaveBeenCalledWith(SOGOU);
  });

  it("moving the caret inside a formula in insert mode keeps the English source", async () => {
    // "$f(x)$" spans 3..9; 4 and 8 are inside the body, 0 is outside.
    const view = mount("前文 $f(x)$ 后文");
    resetListener(view);
    vimMode.current = "insert";
    view.dispatch({ selection: { anchor: 0 } });
    await tick();
    expect(tauri.setInputSource).toHaveBeenLastCalledWith(SOGOU);

    tauri.setInputSource.mockClear();

    view.dispatch({ selection: { anchor: 4 } });
    await tick();

    expect(tauri.setInputSource).toHaveBeenCalledTimes(1);
    expect(tauri.setInputSource).toHaveBeenCalledWith(ABC);
  });

  it("the skill picker switches no source, captures its keys, and returns to insert with capture off", async () => {
    const view = mount();
    resetListener(view);
    view.contentDOM.focus();
    vimMode.current = "insert";
    view.dispatch({});
    await tick();
    expect(tauri.setInputSource).toHaveBeenLastCalledWith(SOGOU);
    tauri.setInputSource.mockClear();
    tauri.setImeKeyCapture.mockClear();

    imeBeginSkillSearch();
    await tick();
    expect(tauri.setInputSource).not.toHaveBeenCalled();
    expect(tauri.setImeKeyCapture).toHaveBeenLastCalledWith(true);

    // Typing the skill name under the open picker stays captured and sends no
    // source change: one resolver owns both halves.
    tauri.setImeKeyCapture.mockClear();
    view.dispatch({ changes: { from: 5, insert: "c" } });
    await tick();
    expect(tauri.setInputSource).not.toHaveBeenCalled();
    expect(tauri.setImeKeyCapture).not.toHaveBeenCalled();

    imeEndSkillSearch();
    await tick();
    expect(tauri.setInputSource).not.toHaveBeenCalled();
    expect(tauri.setImeKeyCapture).toHaveBeenLastCalledWith(false);

    // Returning to normal mode still turns capture on without moving the
    // writing source (the shared intent has no stale second target cache).
    tauri.setImeKeyCapture.mockClear();
    vimMode.current = "normal";
    view.dispatch({});
    await tick();
    expect(tauri.setInputSource).not.toHaveBeenCalled();
    expect(tauri.setImeKeyCapture).toHaveBeenLastCalledWith(true);
  });

  it("with vim off the listener never touches the system IME", async () => {
    const view = mount();
    useAppStore.getState().patchSettings({ vim: false });
    vimMode.current = "insert";
    view.dispatch({});
    await tick();

    expect(tauri.setInputSource).not.toHaveBeenCalled();
  });

  it("a surface with its own vim switch (the code editor) follows it even when the notes switch is off", async () => {
    const view = mount();
    const unregisterSurface = registerVimSurface(view, { vimEnabled: () => true });
    try {
      useAppStore.getState().patchSettings({ vim: false });
      view.contentDOM.focus();
      // Normal mode keeps the writing source warm and turns raw capture on so
      // vim commands never reach the Chinese IME.
      vimMode.current = "normal";
      view.dispatch({});
      await tick();
      expect(tauri.setInputSource).toHaveBeenLastCalledWith(SOGOU);
      expect(tauri.setImeKeyCapture).toHaveBeenLastCalledWith(true);

      tauri.setInputSource.mockClear();
      tauri.setImeKeyCapture.mockClear();
      vimMode.current = "insert";
      view.dispatch({});
      await tick();
      expect(tauri.setInputSource).not.toHaveBeenCalled();
      expect(tauri.setImeKeyCapture).toHaveBeenLastCalledWith(false);
    } finally {
      unregisterSurface();
    }
  });

  it("a surface whose own vim switch is off touches nothing even when the notes switch is on", async () => {
    const view = mount();
    let on = true;
    const unregisterSurface = registerVimSurface(view, { vimEnabled: () => on });
    try {
      view.contentDOM.focus();
      vimMode.current = "normal";
      view.dispatch({});
      await tick();
      expect(tauri.setImeKeyCapture).toHaveBeenLastCalledWith(true);

      tauri.setInputSource.mockClear();
      tauri.setImeKeyCapture.mockClear();
      on = false;
      vimMode.current = "insert";
      view.dispatch({});
      await tick();
      expect(tauri.setInputSource).not.toHaveBeenCalled();
      expect(tauri.setImeKeyCapture).toHaveBeenLastCalledWith(false);
    } finally {
      unregisterSurface();
    }
  });
});

describe("a non-text element holding the keyboard", () => {
  /** Stands in for the file tree / session list: focusable container, plain
   *  letter keys are navigation. */
  function mountList(): HTMLDivElement {
    const list = document.createElement("div");
    list.tabIndex = -1;
    list.textContent = "row";
    document.body.appendChild(list);
    return list;
  }

  it("focus on a list leaves the writing source for the normal one, with raw capture off", async () => {
    const view = mount();
    resetListener(view);
    vimMode.current = "normal"; // the notes editor keeps vim normal mode
    view.contentDOM.focus();
    view.dispatch({});
    await tick();
    expect(tauri.setInputSource).toHaveBeenLastCalledWith(SOGOU);

    tauri.setInputSource.mockClear();
    tauri.setImeKeyCapture.mockClear();

    const list = mountList();
    try {
      list.focus();
      imeSyncToEditor();
      await tick();
      // The keys now belong to the list: a CJK writing source would consume
      // `j`/`k` as composition before the DOM ever sees them.
      expect(tauri.setInputSource).toHaveBeenCalledWith(ABC);
      expect(tauri.setImeKeyCapture).toHaveBeenLastCalledWith(false);
    } finally {
      list.remove();
    }
  });

  it("the blur gap before the next focus target sends no source change", async () => {
    const view = mount();
    resetListener(view);
    vimMode.current = "normal";
    view.contentDOM.focus();
    view.dispatch({});
    await tick();
    tauri.setInputSource.mockClear();
    tauri.setImeKeyCapture.mockClear();

    // A focusout with no new target yet: activeElement is the body. Reading the
    // notes editor's mode keeps an editor-to-editor move on one source change.
    (document.activeElement as HTMLElement | null)?.blur();
    imeSyncToEditor();
    await tick();
    expect(tauri.setInputSource).not.toHaveBeenCalled();
    expect(tauri.setImeKeyCapture).toHaveBeenLastCalledWith(false);
  });
});
