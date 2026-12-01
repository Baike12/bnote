import { Vim, CodeMirror } from "@replit/codemirror-vim";
import { EditorView } from "@codemirror/view";
import { EditorSelection } from "@codemirror/state";
import { readClipboardText, writeClipboardText } from "@/lib/clipboard";
import { moveByLinesVisual } from "./verticalMotion";

let noticePatched = false;

/** The yank message showConfirm builds: `N lines yanked`, with a register
 *  suffix `into "a` (the engine misses the closing quote — do not write it as
 *  a normal quoted pair). Both call sites have this shape. */
const YANK_NOTICE = /^\d+ lines yanked(?: into ".+)?$/;

/** How long a non-blocking message stays; the engine defaults to 15s, shortened
 *  to vim's feel (a keystroke still dismisses it immediately). */
const NOTICE_MS = 4000;

export function patchVimNotice() {
  if (noticePatched) return;
  noticePatched = true;
  try {
    const proto = CodeMirror.prototype as unknown as {
      openNotification: (
        this: { state: { closeVimNotification?: (() => void) | null } },
        template: HTMLElement,
        options?: { duration?: number },
      ) => (() => void) | undefined;
    };
    const open = proto.openNotification;
    proto.openNotification = function (template, options) {
      if (YANK_NOTICE.test(template.textContent?.trim() ?? "")) return undefined;
      // duration 0 = a long message that needs Enter to confirm; keep it as is.
      const duration = Math.min(options?.duration ?? NOTICE_MS, NOTICE_MS);
      const close = open.call(this, template, { ...options, duration });
      if (typeof close === "function") this.state.closeVimNotification = close;
      return close;
    };
  } catch (e) {
    console.warn("[bnote] vim notice patch failed", e);
  }
}

/* ---- vim o/O indent compat: the engine implements `o`/`O` via CM6's
   insertNewlineAndIndent, which expands a tab indent to spaces (tabStop
   columns). Vim copies the leading whitespace verbatim — patch the shim
   command and the open-line action so o/O keep tabs and exact spaces
   (O takes the CURRENT line's indent, not the line above's). ---- */

let newlineIndentPatched = false;

export function patchVimNewlineIndent() {
  if (newlineIndentPatched) return;
  newlineIndentPatched = true;
  try {
    const VimAny = Vim as unknown as Record<string, any>;
    const commands = (
      CodeMirror as unknown as {
        commands: Record<string, ((cm: { cm6: EditorView }) => void) | undefined>;
      }
    ).commands;
    // Safety net for other engine paths that newline-and-indent.
    commands.newlineAndIndent = (cm) => {
      const view = cm.cm6;
      const state = view.state;
      view.dispatch(
        state.update(
          state.changeByRange((range) => {
            const line = state.doc.lineAt(range.head);
            const indent = /^[ \t]*/.exec(line.text)?.[0] ?? "";
            return {
              changes: { from: range.head, insert: state.lineBreak + indent },
              range: EditorSelection.cursor(range.head + state.lineBreak.length + indent.length),
            };
          }),
          { scrollIntoView: true, userEvent: "input" },
        ),
      );
    };
    // Faithful port of the engine's newLineAndEnterInsertMode with verbatim
    // indent (O uses the current line's indent, vim-style).
    VimAny.defineAction(
      "newLineAndEnterInsertMode",
      function (
        this: Record<string, any>,
        cm: { cm6: EditorView },
        actionArgs: { after?: boolean; repeat?: number },
        vimState: Record<string, unknown>,
      ) {
        vimState.insertMode = true;
        const view = cm.cm6;
        const state = view.state;
        const line = state.doc.lineAt(state.selection.main.head);
        const indent = /^[ \t]*/.exec(line.text)?.[0] ?? "";
        const openAfter = actionArgs.after !== false;
        if (!openAfter && line.number === 1) {
          view.dispatch({
            changes: { from: 0, insert: indent + state.lineBreak },
            selection: { anchor: indent.length },
            scrollIntoView: true,
          });
        } else {
          const at = openAfter ? line.to : state.doc.line(line.number - 1).to;
          view.dispatch({
            changes: { from: at, insert: state.lineBreak + indent },
            selection: { anchor: at + state.lineBreak.length + indent.length },
            scrollIntoView: true,
          });
        }
        this.enterInsertMode(cm, { repeat: actionArgs.repeat }, vimState);
      },
    );
  } catch (e) {
    console.warn("[bnote] vim o/O indent patch failed", e);
  }
}

/* ---- Visually anchored vertical motion: swap the engine's moveByLines for
   the pixel-anchored implementation. The design and its evidence are in the
   comment block at the top of ./verticalMotion.ts. ---- */

let verticalMotionPatched = false;

export function patchVimVerticalMotion() {
  if (verticalMotionPatched) return;
  verticalMotionPatched = true;
  const VimAny = Vim as unknown as {
    defineMotion: (name: string, fn: unknown) => void;
  };
  VimAny.defineMotion("moveByLines", moveByLinesVisual);
}

/* ---- Cross-document jump markers: Marker.find() must report "does not
   exist" for an offset that is not in this document instead of throwing. The
   engine's (@replit/codemirror-vim 6.4 / -core 0.1.0) Marker holds a bare
   document offset and find() = posFromIndex(offset); when the offset exceeds
   the current document length Text.lineAt throws RangeError directly. The
   original CM5 TextMarker travels with the document, and once the document is
   gone find() returns undefined, so jumpList.add/move (vim-core
   vim.js:578/603) gracefully skip it as "marker does not exist" — the CM6 port
   dropped that semantics.
   Trigger chain: the jumpList hangs off the engine's module-level singleton
   vimGlobalState and survives across documents and across view.setState; bnote
   switches files through the wholesale setState replacement in
   loadDocument/reloadDocument (setup.ts), not a transaction, so markers are
   never mapPos-ed. So after pressing G/gg/n//… (toJumplist, marker = a large
   offset) in a long document and then switching to a shorter one, gg/G always
   throws at recordJumpPosition → jumpList.add → curMark.find() — the throw
   happens before setSelection, so the caret never lands; the engine's catch
   resets the vim state (the status line still reads NORMAL) and non-jumplist
   keys such as j/k keep working — users see "gg/G does nothing in normal
   mode", and every keystroke hits the same dead marker (add throws before it
   writes the slot, so the pointer does not advance), so it stays broken for
   the whole session, until a restart or opening a longer document flushes the
   poison marker.
   Fix = restore the CM5 semantics: for an out-of-range offset (<0 or
   >doc.length) find() returns null, add() continues in the next slot, and
   move() skips the dead marker as nonexistent. The Marker class is not
   exported, so it can only be reached through an instance's prototype: wrap
   setBookmark (the only place the whole engine constructs a new Marker) and,
   at the moment the first bookmark lands, patch its prototype and tear the
   wrapper down. An out-of-range offset is the only reliable "cross-document
   leftover" signal — document identity is not tracked (after an edit inside
   the same document the Text reference necessarily changes, so identity
   comparison cannot be established); the residue of "the offset is legal but
   semantically wrong" (switching to a document of similar length) matches
   upstream: one odd jump is recorded and then heals. The regression test is
   in ./jumpList.test.ts (real engine + real shim Marker). ---- */

let markerFindPatched = false;
let markerProtoHooked = false;

/** Runs when the first bookmark lands: take Marker.prototype from the
 *  instance and wrap find(). The setBookmark wrapper is torn down right after
 *  (the hook runs once). */
function hookMarkerPrototype(marker: object, restoreSetBookmark: () => void) {
  if (markerProtoHooked) return;
  const proto = Object.getPrototypeOf(marker) as {
    offset: number | null;
    cm: { cm6: EditorView };
    find(): unknown;
  } | null;
  if (!proto || typeof proto.find !== "function") return; // Not the shape we recognize: keep the wrapper and try again on the next bookmark
  markerProtoHooked = true;
  restoreSetBookmark();
  const origFind = proto.find;
  proto.find = function (this: { offset: number | null; cm: { cm6: EditorView } }) {
    const offset = this.offset;
    if (offset != null) {
      const doc = this.cm.cm6.state.doc;
      // An offset the current document cannot hold comes from a marker left by another document; report "does not exist" instead of throwing.
      if (offset < 0 || offset > doc.length) return null;
    }
    return origFind.call(this);
  };
}

/** Restores the CM5 semantics of Marker.find() (see the comment block above);
 *  exported only for the gate (jumpList.test.ts has to install the patch first
 *  in a DOM-less node). */
export function patchVimMarkerFind() {
  if (markerFindPatched) return;
  markerFindPatched = true;
  try {
    const proto = CodeMirror.prototype as unknown as {
      setBookmark: (this: CodeMirror, cursor: never, options?: { insertLeft?: boolean }) => object;
    };
    const origSetBookmark = proto.setBookmark;
    proto.setBookmark = function (cursor, options) {
      const marker = origSetBookmark.call(this, cursor, options);
      hookMarkerPrototype(marker, () => {
        proto.setBookmark = origSetBookmark;
      });
      return marker;
    };
  } catch (e) {
    console.warn("[bnote] vim marker find patch failed", e);
  }
}

/* ---- clipboard=unnamed: sync the vim unnamed register with the system clipboard.
   The underlying vim engine already maps register "+" to navigator.clipboard;
   here we patch the unnamed register '"' to follow it: every yank/delete/change
   writes to the clipboard, and p/P reads it back. ---- */

let clipboardUnnamed = false;
let clipboardPatched = false;

export function setVimClipboardUnnamed(on: boolean) {
  clipboardUnnamed = on;
  if (!on || clipboardPatched) return;
  clipboardPatched = true;
  try {
    const VimAny = Vim as unknown as Record<string, any>;
    const controller = VimAny.getRegisterController();
    // Prototype-level patch survives the engine resetting its global state.
    const proto = Object.getPrototypeOf(controller);
    const origPush = proto.pushText;
    proto.pushText = function (
      registerName: string,
      operator: string,
      text: string,
      linewise: boolean,
      blockwise: boolean,
    ) {
      origPush.call(this, registerName, operator, text, linewise, blockwise);
      if (clipboardUnnamed && registerName !== "_" && registerName !== "+") {
        const out = linewise && !text.endsWith("\n") ? `${text}\n` : text;
        void writeClipboardText(out);
      }
    };
    // Redefine the paste action: when clipboard=unnamed and no explicit
    // register was given, read the system clipboard first. `this` inside a
    // vim action is the engine's actions object (continuePaste lives there).
    // Read through lib/clipboard (navigator.clipboard.readText is unavailable
    // in WKWebView and this path used to fail silently); fall back to the
    // register content on failure.
    VimAny.defineAction(
      "paste",
      function (
        this: Record<string, any>,
        cm: unknown,
        actionArgs: { registerName?: string },
        vimState: unknown,
      ) {
        const controller = VimAny.getRegisterController();
        const name = actionArgs.registerName || "";
        if (clipboardUnnamed && name === "") {
          const register = controller.getRegister("");
          readClipboardText().then((value) => {
            if (value) register.setText(value, value.endsWith("\n"), false);
            this.continuePaste(cm, actionArgs, vimState, register.toString(), register);
          });
          return;
        }
        // Default engine behavior: "+" reads the clipboard, others read the register.
        const register = controller.getRegister(name);
        if (name === "+") {
          void readClipboardText().then((value) => {
            if (value !== null) this.continuePaste(cm, actionArgs, vimState, value, register);
          });
        } else {
          this.continuePaste(cm, actionArgs, vimState, register.toString(), register);
        }
      },
    );
  } catch (e) {
    console.warn("[bnote] clipboard=unnamed patch failed", e);
  }
}
