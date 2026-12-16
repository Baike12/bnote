import { describe, expect, it } from "vitest";
import { composerKeyAction, composerKeyNeedsDoc, type ComposerKeyState } from "./composerKeys";

/**
 * The composer's key routing: Enter sends, the completion popup owns its keys,
 * ↑/↓ recall history only where they are not vim motions, and an IME key is
 * never taken.
 */

const base: ComposerKeyState = {
  key: "a",
  shift: false,
  ime: false,
  suggestOpen: false,
  historyActive: false,
  empty: false,
  promptEmpty: false,
  imageCount: 0,
  caretInPrompt: true,
  edits: true,
};

const state = (patch: Partial<ComposerKeyState>): ComposerKeyState => ({ ...base, ...patch });

describe("Enter", () => {
  it("sends in insert mode and in vim's normal mode alike", () => {
    // Vim's normal-mode Enter is a motion; the composer has always sent on
    // Enter (Zed's message editor binds Enter → send for every mode too).
    expect(composerKeyAction(state({ key: "Enter" }))).toBe("send");
    expect(composerKeyAction(state({ key: "Enter", edits: false }))).toBe("send");
  });

  it("Shift+Enter is a newline, left to the editor", () => {
    expect(composerKeyAction(state({ key: "Enter", shift: true }))).toBe("pass");
  });

  it("the IME's own Enter is never a send", () => {
    expect(composerKeyAction(state({ key: "Enter", ime: true }))).toBe("pass");
  });
});

describe("the completion popup owns its keys while it is open", () => {
  const open = { suggestOpen: true };

  it("arrows walk the list, Escape closes, Tab/Enter pick", () => {
    expect(composerKeyAction(state({ ...open, key: "ArrowDown" }))).toBe("suggest-next");
    expect(composerKeyAction(state({ ...open, key: "ArrowUp" }))).toBe("suggest-prev");
    expect(composerKeyAction(state({ ...open, key: "Escape" }))).toBe("suggest-close");
    expect(composerKeyAction(state({ ...open, key: "Tab" }))).toBe("suggest-pick");
    expect(composerKeyAction(state({ ...open, key: "Enter" }))).toBe("suggest-pick");
    expect(composerKeyAction(state({ ...open, key: "Enter", shift: true }))).toBe("pass");
  });

  it("every other key stays the editor's", () => {
    expect(composerKeyAction(state({ ...open, key: "j" }))).toBe("pass");
    expect(composerKeyAction(state({ ...open, key: "ArrowLeft" }))).toBe("pass");
  });

  it("the open popup outranks vim: its arrows do not become motions", () => {
    expect(composerKeyAction(state({ ...open, key: "ArrowDown", edits: false }))).toBe(
      "suggest-next",
    );
  });
});

describe("the prompt history", () => {
  it("↑ on an empty box walks back; ↓ walks forward while inside the list", () => {
    expect(composerKeyAction(state({ key: "ArrowUp", empty: true }))).toBe("history-up");
    expect(composerKeyAction(state({ key: "ArrowDown", historyActive: true }))).toBe(
      "history-down",
    );
  });

  it("a non-empty box keeps ↑ for the editor", () => {
    expect(composerKeyAction(state({ key: "ArrowUp", empty: false }))).toBe("pass");
  });

  it("in vim's normal/visual mode the arrows are motions, not the history", () => {
    expect(composerKeyAction(state({ key: "ArrowUp", empty: true, edits: false }))).toBe("pass");
    expect(composerKeyAction(state({ key: "ArrowDown", historyActive: true, edits: false }))).toBe(
      "pass",
    );
  });
});

describe("⌫ in a prompt with no text removes the last image", () => {
  it("takes the key when the prompt is empty, images exist, and the caret is in the prompt", () => {
    expect(composerKeyAction(state({ key: "Backspace", promptEmpty: true, imageCount: 1 }))).toBe(
      "remove-last-image",
    );
    expect(composerKeyAction(state({ key: "Backspace", promptEmpty: true, imageCount: 4 }))).toBe(
      "remove-last-image",
    );
  });

  it("leaves the key to the editor whenever the prompt holds text", () => {
    expect(composerKeyAction(state({ key: "Backspace", promptEmpty: false, imageCount: 2 }))).toBe(
      "pass",
    );
  });

  it("leaves the key to the editor when no image is pending", () => {
    expect(composerKeyAction(state({ key: "Backspace", promptEmpty: true }))).toBe("pass");
  });

  it("on the attachment row itself Backspace stays a character delete", () => {
    // The caret on the row has a character before it: deleting it there is the
    // editor's own delete, not the "most recent attachment" shortcut.
    expect(
      composerKeyAction(
        state({ key: "Backspace", promptEmpty: true, imageCount: 2, caretInPrompt: false }),
      ),
    ).toBe("pass");
  });

  it("vim's normal mode keeps its own Backspace (a motion)", () => {
    expect(
      composerKeyAction(
        state({ key: "Backspace", promptEmpty: true, imageCount: 1, edits: false }),
      ),
    ).toBe("pass");
  });
});

describe("the document is read only for keys whose routing needs it", () => {
  const probe = (patch: {
    key: string;
    shift?: boolean;
    ime?: boolean;
    suggestOpen?: boolean;
    edits?: boolean;
  }) => ({
    key: patch.key,
    shift: patch.shift ?? false,
    ime: patch.ime ?? false,
    suggestOpen: patch.suggestOpen ?? false,
    edits: patch.edits ?? true,
  });

  it("normal-mode motions and ordinary typing never touch the document", () => {
    for (const key of ["j", "k", "h", "l", "i", "x", "w", "Escape", "a"]) {
      expect(composerKeyNeedsDoc(probe({ key, edits: false }))).toBe(false);
      expect(composerKeyNeedsDoc(probe({ key }))).toBe(false);
    }
  });

  it("only Backspace and ArrowUp read the prompt; popup and IME keys do not", () => {
    expect(composerKeyNeedsDoc(probe({ key: "Backspace" }))).toBe(true);
    expect(composerKeyNeedsDoc(probe({ key: "ArrowUp" }))).toBe(true);
    expect(composerKeyNeedsDoc(probe({ key: "ArrowDown" }))).toBe(false);
    expect(composerKeyNeedsDoc(probe({ key: "Backspace", suggestOpen: true }))).toBe(false);
    expect(composerKeyNeedsDoc(probe({ key: "Backspace", ime: true }))).toBe(false);
    expect(composerKeyNeedsDoc(probe({ key: "Backspace", edits: false }))).toBe(false);
    expect(composerKeyNeedsDoc(probe({ key: "ArrowUp", edits: false }))).toBe(false);
    expect(composerKeyNeedsDoc(probe({ key: "Enter" }))).toBe(false);
    expect(composerKeyNeedsDoc(probe({ key: "Enter", shift: true }))).toBe(false);
  });
});
