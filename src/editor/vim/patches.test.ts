/**
 * @vitest-environment jsdom
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { CodeMirror, Vim } from "@replit/codemirror-vim";
import { setClipboardOverrides } from "@/lib/clipboard";
import { moveByLinesVisual } from "./verticalMotion";
import {
  patchVimNewlineIndent,
  patchVimNotice,
  patchVimVerticalMotion,
  setVimClipboardUnnamed,
} from "./patches";

/**
 * The bnote patches over the vendored vim engine.
 *
 * These patches are the only place where the engine's behavior is changed, and
 * each one fixes a measured user-visible defect:
 *  - the 1.5s "N lines yanked" notice (vim's `report` option, which the engine
 *    does not implement) and the 15s unclosable notices (they stay until the
 *    next keystroke now);
 *  - `o`/`O` expanding a tab indent to spaces (vim copies the whitespace
 *    verbatim);
 *  - the pixel-anchored j/k motion;
 *  - `clipboard=unnamed` reading and writing the system clipboard.
 *
 * The engine is the dependency; the assertions lock our patch behavior, not
 * the engine's. The patches are deliberately one-shot (a module flag guards
 * them), so the file drives each one through its first and only installation.
 */

type NotificationFn = (
  this: { state: { closeVimNotification?: (() => void) | null } },
  template: { textContent?: string },
  options?: { duration?: number },
) => (() => void) | undefined;

const proto = CodeMirror.prototype as unknown as {
  openNotification: NotificationFn;
};

const hosts: HTMLElement[] = [];

function mount(doc: string, cursor = doc.length): EditorView {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(cursor),
  });
  return new EditorView({ state, parent: host });
}

afterEach(() => {
  while (hosts.length > 0) hosts.pop()?.remove();
  vi.useRealTimers();
});

// jsdom has no layout: CodeMirror's measure cycle asks a Range for client
// rects, which jsdom does not implement.
if (typeof Range.prototype.getClientRects !== "function") {
  Object.defineProperty(Range.prototype, "getClientRects", { value: () => [] });
}

describe("patchVimNotice: yank silence and the keystroke-dismissable notice", () => {
  it("drops a yank notice but wraps every other message with the shortened duration and the dismiss hook", () => {
    const close = vi.fn();
    const open = vi.fn(() => close);
    const original = proto.openNotification;
    proto.openNotification = open;
    try {
      patchVimNotice();
      patchVimNotice(); // one-shot: the engine must not be wrapped twice

      const state: { closeVimNotification?: (() => void) | null } = {};
      const self = { state };

      expect(
        proto.openNotification.call(self, { textContent: '3 lines yanked into "a' }),
      ).toBeUndefined();
      expect(open).not.toHaveBeenCalled();

      const returned = proto.openNotification.call(self, { textContent: "search hit BOTTOM" });
      expect(returned).toBe(close);
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith({ textContent: "search hit BOTTOM" }, { duration: 4000 });
      // The next keystroke closes it through this handle.
      expect(state.closeVimNotification).toBe(close);
    } finally {
      proto.openNotification = original;
    }
  });

  it("keeps a long (Enter-to-confirm) message at duration 0 and never shortens a shorter one", () => {
    const open = vi.fn(() => () => {});
    const original = proto.openNotification;
    proto.openNotification = open;
    try {
      patchVimNotice();
      const self = { state: {} };
      proto.openNotification.call(self, { textContent: "more" }, { duration: 0 });
      proto.openNotification.call(self, { textContent: "brief" }, { duration: 1200 });
      expect(open.mock.calls).toEqual([
        [{ textContent: "more" }, { duration: 0 }],
        [{ textContent: "brief" }, { duration: 1200 }],
      ]);
    } finally {
      proto.openNotification = original;
    }
  });

  it("a notice with no close handle does not install a dismiss hook", () => {
    const original = proto.openNotification;
    proto.openNotification = vi.fn(() => undefined);
    try {
      patchVimNotice();
      const state: { closeVimNotification?: (() => void) | null } = {};
      proto.openNotification.call({ state }, { textContent: "echo" });
      expect(state.closeVimNotification).toBeUndefined();
    } finally {
      proto.openNotification = original;
    }
  });
});

describe("patchVimNewlineIndent: o/O copy the leading whitespace verbatim", () => {
  it("the o/O action opens the next line with that line's exact tab/space indent and enters insert mode", () => {
    const captured: {
      fn?: (
        this: { enterInsertMode: (cm: unknown, opts: unknown, vimState: unknown) => void },
        cm: { cm6: EditorView },
        args: { after?: boolean; repeat?: number },
        vimState: Record<string, unknown>,
      ) => void;
    } = {};
    const defineAction = vi.spyOn(Vim, "defineAction").mockImplementation(((
      _name: string,
      fn: never,
    ) => {
      captured.fn = fn;
    }) as never);
    try {
      patchVimNewlineIndent();
      expect(captured.fn).toBeDefined();

      const view = mount("  body", 4);
      const thisArg = { enterInsertMode: vi.fn() };
      const vimState: Record<string, unknown> = {};
      captured.fn?.call(thisArg, { cm6: view }, { after: true, repeat: 1 }, vimState);

      expect(view.state.doc.toString()).toBe("  body\n  ");
      expect(view.state.selection.main.head).toBe(view.state.doc.length);
      expect(vimState.insertMode).toBe(true);
      expect(thisArg.enterInsertMode).toHaveBeenCalled();

      // O on the first line opens a line above it, keeping that line's indent.
      const firstLine = mount("\tbody", 2);
      captured.fn?.call(thisArg, { cm6: firstLine }, { after: false }, {});
      expect(firstLine.state.doc.toString()).toBe("\t\n\tbody");
      expect(firstLine.state.selection.main.head).toBe(1);
    } finally {
      defineAction.mockRestore();
    }
  });

  it("the newlineAndIndent shim inserts the line break plus the exact tab/space indent", () => {
    patchVimNewlineIndent();
    const view = mount("\t  alpha");
    const commands = (
      CodeMirror as unknown as {
        commands: Record<string, ((cm: { cm6: EditorView }) => void) | undefined>;
      }
    ).commands;
    commands.newlineAndIndent?.({ cm6: view });

    const text = view.state.doc.toString();
    expect(text).toBe("\t  alpha\n\t  ");
    expect(view.state.selection.main.head).toBe(text.length);
  });
});

describe("patchVimVerticalMotion: j/k use the pixel-anchored implementation", () => {
  it("registers moveByLinesVisual as the engine's moveByLines motion (once)", () => {
    const defineMotion = vi.spyOn(
      Vim as unknown as { defineMotion: (name: string, fn: unknown) => void },
      "defineMotion",
    );
    try {
      patchVimVerticalMotion();
      patchVimVerticalMotion();
      expect(defineMotion).toHaveBeenCalledTimes(1);
      expect(defineMotion).toHaveBeenCalledWith("moveByLines", moveByLinesVisual);
    } finally {
      defineMotion.mockRestore();
    }
  });
});

describe("setVimClipboardUnnamed: the unnamed register follows the system clipboard", () => {
  type PushText = (
    registerName: string,
    operator: string,
    text: string,
    linewise: boolean,
    blockwise: boolean,
  ) => void;
  interface Register {
    setText: ReturnType<
      typeof vi.fn<(text: string, linewise: boolean, blockwise: boolean) => void>
    >;
    toString: () => string;
  }
  type PasteAction = (
    this: { continuePaste: (...args: unknown[]) => void },
    cm: unknown,
    args: { registerName?: string },
    vimState: unknown,
  ) => void;

  const writes: string[] = [];
  let clipboard: string | null = null;
  const registers = new Map<string, Register>();
  let paste: PasteAction | undefined;

  class Controller {
    getRegister(name: string): Register {
      const existing = registers.get(name);
      if (existing) return existing;
      let text = "";
      const reg: Register = {
        setText: vi.fn((next: string) => {
          text = next;
        }),
        toString: () => text,
      };
      registers.set(name, reg);
      return reg;
    }
    pushText(
      _registerName: string,
      _operator: string,
      _text: string,
      _linewise: boolean,
      _blockwise: boolean,
    ): void {}
  }
  const controller = new Controller() as unknown as {
    getRegister(name: string): Register;
    pushText: PushText;
  };

  setClipboardOverrides({
    read: async () => clipboard,
    write: async (text: string) => {
      writes.push(text);
      return true;
    },
  });
  vi.spyOn(
    Vim as unknown as { getRegisterController: () => unknown },
    "getRegisterController",
  ).mockReturnValue(controller);
  vi.spyOn(Vim, "defineAction").mockImplementation(((_name: string, fn: never) => {
    paste = fn;
  }) as never);
  setVimClipboardUnnamed(true);

  afterEach(() => {
    writes.length = 0;
    clipboard = null;
    registers.clear();
  });

  afterAll(() => {
    setClipboardOverrides(null);
    vi.restoreAllMocks();
  });

  it("every yank/delete writes the clipboard, linewise with a trailing newline; the black hole and + registers do not", () => {
    controller.pushText("a", "yank", "hello", false, false);
    controller.pushText("b", "delete", "line", true, false);
    controller.pushText('"', "yank", "unnamed", false, false);
    controller.pushText("_", "delete", "gone", false, false);
    controller.pushText("+", "yank", "explicit", false, false);

    expect(writes).toEqual(["hello", "line\n", "unnamed"]);
  });

  it("after clipboard=unnamed is turned off, the register no longer mirrors to the clipboard; turning it on restores it", () => {
    setVimClipboardUnnamed(false);
    controller.pushText("a", "yank", "hello", false, false);
    expect(writes).toEqual([]);

    setVimClipboardUnnamed(true);
    controller.pushText("a", "yank", "again", false, false);
    expect(writes).toEqual(["again"]);
  });

  it("paste with no explicit register reads the clipboard and continues the paste with it", async () => {
    clipboard = "from system";
    const thisArg = { continuePaste: vi.fn() };

    paste?.call(thisArg, null, {}, {});
    await vi.waitFor(() => expect(thisArg.continuePaste).toHaveBeenCalled());
    const register = controller.getRegister("");
    expect(register.setText).toHaveBeenCalledWith("from system", false, false);
    expect(thisArg.continuePaste).toHaveBeenCalledWith(null, {}, {}, "from system", register);
  });

  it("paste with an explicit register keeps the register content; + reads the clipboard", async () => {
    controller.getRegister("a").setText("reg a", false, false);
    const thisArg = { continuePaste: vi.fn() };

    paste?.call(thisArg, null, { registerName: "a" }, {});
    expect(thisArg.continuePaste).toHaveBeenLastCalledWith(
      null,
      { registerName: "a" },
      {},
      "reg a",
      controller.getRegister("a"),
    );

    clipboard = "clip +";
    const plus = controller.getRegister("+");
    paste?.call(thisArg, null, { registerName: "+" }, {});
    await vi.waitFor(() =>
      expect(thisArg.continuePaste).toHaveBeenLastCalledWith(
        null,
        { registerName: "+" },
        {},
        "clip +",
        plus,
      ),
    );
  });
});
