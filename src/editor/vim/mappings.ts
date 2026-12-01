import { Vim, getCM } from "@replit/codemirror-vim";
import { EditorView, KeyBinding } from "@codemirror/view";
import { keymap, ViewPlugin } from "@codemirror/view";
import { Extension } from "@codemirror/state";
import { VimMapping, VimMode } from "./vimrc";
import { currentVimMode, SPECIAL_KEYS } from "./selection";
import { runCommandRef } from "./vim";

/** `<C-s>` → CM6 key string "Ctrl-s"; `<D-s>` → "Mod-s". */
export function normalizeVimKey(lhs: string): string | null {
  if (!lhs.startsWith("<") || !lhs.endsWith(">")) {
    return lhs.length === 1 ? lhs : null;
  }
  const inner = lhs.slice(1, -1);
  let result = "";
  let mods = "";
  const parts = inner.split("-");
  let keyPart = parts[parts.length - 1];
  for (let i = 0; i < parts.length - 1; i++) {
    const mod = parts[i].toLowerCase();
    if (mod === "c" || mod === "ctrl") mods += "Ctrl-";
    else if (mod === "d" || mod === "cmd" || mod === "meta") mods += "Mod-";
    else if (mod === "m" || mod === "a" || mod === "alt") mods += "Alt-";
    else if (mod === "s" || mod === "shift") mods += "Shift-";
    else return null;
  }
  const lower = keyPart.toLowerCase();
  if (SPECIAL_KEYS[lower]) {
    keyPart = SPECIAL_KEYS[lower];
  } else if (
    keyPart.length !== 1 &&
    !/^(F\d+|Arrow.+|Home|End|PageUp|PageDown|Delete|Insert)$/.test(keyPart)
  ) {
    return null;
  }
  result = keyPart;
  return mods + result;
}

/** Builds the CM6 keymap that runs bnote commands for `:command` mappings. */
export function commandMappingKeymap(mappings: VimMapping[]): Extension {
  // A key can be mapped more than once per mode (`noremap` plus `vnoremap`, or
  // a stray duplicate); vim lets the LAST definition win, while a keymap picks
  // the first binding it finds — so collapse duplicates back-to-front.
  const byKey = new Map<string, KeyBinding>();
  vimCommandBindings.clear(); // Each rebuild replaces everything, so mappings deleted from the vimrc do not linger
  for (const m of mappings) {
    if (!m.commandId) continue;
    const key = normalizeVimKey(m.lhs);
    if (!key) continue;
    const mode = m.mode;
    byKey.set(`${mode}\u0000${key}`, {
      key,
      run: (view) => {
        const current = currentVimMode(view);
        if (!current) return false; // vim not enabled — don't hijack keys
        if (mode === "insert" && current !== "insert") return false;
        if (mode === "normal" && current !== "normal") return false;
        if (mode === "visual" && current !== "visual") return false;
        runCommandRef(m.commandId!);
        return true;
      },
    });
  }
  // Command mappings also enter the capture registry (the lhs verbatim is the
  // engine's key vocabulary, a later definition overrides an earlier one): the
  // capture dispatch must consult it before the engine — `nmap <C-b> :Bnote…`
  // collides with the engine's native <C-b> (page down), and if the engine got
  // it first the sidebar toggle would be eaten by the page down. The keymap
  // itself is kept: insert mode lets the capture pass, and the keymap on the
  // chain still catches it.
  for (const m of mappings) {
    if (!m.commandId) continue;
    if (!normalizeVimKey(m.lhs)) continue; // Same criterion as the keymap: a single key or a key with modifiers
    vimCommandBindings.set(`${m.mode}\u0000${m.lhs}`, m.commandId);
  }
  const bindings = [...byKey.values()];
  return bindings.length > 0 ? keymap.of(bindings) : [];
}

/** The nmap … :Bnote command mappings (mode\0engine key vocabulary → command id); used only by the capture dispatch. */
const vimCommandBindings = new Map<string, string>();

/** Look up a command mapping by the current mode and the engine key vocabulary; returns undefined when unbound. Exported for the gate. */
export function lookupVimCommand(engineKey: string, mode: VimMode): string | undefined {
  return vimCommandBindings.get(`${mode}\u0000${engineKey}`);
}

/* ---- Capture-phase key dispatch: in normal/visual mode the engine sees the
   key before the whole CM keymap chain ----

   CM6 funnels all keyBindings into **one** shared keydown handler (the
   enables of the keymap facet), flattened at the position of the first
   keymap.of declaration — in baseExtensions that is snippetsExtension(), the
   earliest one, so this handler runs before the vim engine (whose compartment
   is declared later). The engine's own keydown chain entry never returns true
   (it acts through side effects and never "claims" the event), so any key
   bound by some keymap never reaches the engine: in normal mode Enter lands on
   defaultKeymap's insertNewlineAndIndent (inserting a line out of nowhere)
   and Backspace on deleteCharBackward (deleting a character); only unbound
   keys such as j/k/gg reach the engine — so the feel is mostly right and only
   the keys that collide with a binding break.
   Fix = hand the key to the engine in the capture phase on view.dom (before
   the whole CM chain at the contentDOM target phase): in normal/visual mode
   the engine takes over, and a claimed key means preventDefault +
   stopPropagation (the capture phase intercepts it on the parent, so the
   event never reaches contentDOM and the keymap chain no longer runs at
   all); in insert mode the way is given — the snippet's Tab/Escape and
   latex's Backspace editing enhancements legitimately run first in insert
   mode, and the engine still receives keys like Esc/jj through the entry at
   the tail of its chain.
   Guards: the target is not contentDOM (the vim panel's input box and the
   like) → do not touch; IME composition or a dead key → do not touch (the
   engine's keydown entry has a useNextTextInput state machine, do not
   intercept it); the event was already claimed upstream → do not touch. */

/** The decision core of the capture dispatch (exported for the gate to lock the
 *  contract): true = the key goes to the engine (normal/visual);
 *  false = the key is released to the CM keymap chain (insert mode, IME
 *  composition, dead key, already handled upstream, target not on the edited
 *  content). */
export function vimCapturesKey(input: {
  insertMode: boolean;
  composing: boolean;
  deadKey: boolean;
  targetIsContentDOM: boolean;
  defaultPrevented: boolean;
}): boolean {
  if (input.defaultPrevented || !input.targetIsContentDOM) return false;
  if (input.composing || input.deadKey) return false;
  return !input.insertMode;
}

export function vimKeyCaptureExtension(): Extension {
  return ViewPlugin.fromClass(
    class {
      private readonly view: EditorView;
      private readonly onKeydown = (e: KeyboardEvent) => {
        const cm = getCM(this.view);
        const vim = cm?.state?.vim as { insertMode?: boolean } | undefined;
        if (!cm || !vim) return;
        if (
          !vimCapturesKey({
            insertMode: !!vim.insertMode,
            composing: e.isComposing || e.keyCode === 229,
            deadKey: e.key === "Process" || e.key === "Dead" || e.key === "Unidentified",
            targetIsContentDOM: e.target === this.view.contentDOM,
            defaultPrevented: e.defaultPrevented,
          })
        ) {
          return;
        }
        const engineKey = Vim.vimKeyFromEvent(e, vim as Parameters<typeof Vim.vimKeyFromEvent>[1]);
        if (!engineKey) return;
        const mode = currentVimMode(this.view);
        const commandId = mode ? lookupVimCommand(engineKey, mode) : undefined;
        if (commandId) {
          e.preventDefault();
          e.stopPropagation();
          runCommandRef(commandId);
          return;
        }
        // When the engine claims the key it calls preventDefault +
        // stopPropagation internally (the original semantics of the wrapper's
        // handleKey), so the event never reaches contentDOM and the keymap
        // chain no longer runs; when it does not claim it (unknown key or
        // modifier chord) the key is released to the keymap chain, the same
        // route as without vim.
        const plugin = (
          cm.state as { vimPlugin?: { handleKey(e: KeyboardEvent, view: EditorView): unknown } }
        ).vimPlugin;
        plugin?.handleKey(e, this.view);
      };

      constructor(view: EditorView) {
        this.view = view;
        view.dom.addEventListener("keydown", this.onKeydown, true);
      }

      destroy() {
        this.view.dom.removeEventListener("keydown", this.onKeydown, true);
      }
    },
  );
}

/** Applies key-sequence mappings through the vim engine itself. */
export function applyNativeMappings(mappings: VimMapping[]) {
  try {
    Vim.mapclear();
  } catch {
    // mapclear without args is fine on a fresh Vim instance
  }
  for (const m of mappings) {
    if (m.commandId) continue; // handled by the CM6 keymap
    const ctx = m.mode === "insert" ? "insert" : m.mode === "visual" ? "visual" : "normal";
    // The rhs must be passed verbatim: when the engine expands a keyToKey
    // mapping it splits on angle-bracket tokens (the vimToCmKeyMap branch of
    // doKeyToKey), and <Esc>/<CR>/<Tab>/<Space> are shapes it knows natively.
    // An early version rewrote <Esc> to a bare "Esc" — the expander then
    // replaceSelection-ed the three single characters E·s·c into the document
    // one by one, and `imap jj <Esc>` could never leave insert mode again;
    // the user reports of "gg/G does nothing in normal mode" actually
    // happened in insert state. The regression test is in
    // ./nativeMappings.test.ts.
    const rhs = m.rhs;
    try {
      if (m.noremap) Vim.noremap(m.lhs, rhs, ctx);
      else Vim.map(m.lhs, rhs, ctx);
    } catch (e) {
      console.warn(`vimrc: cannot map ${m.lhs} → ${m.rhs}`, e);
    }
  }
}
