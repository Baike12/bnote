import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { Compartment, EditorSelection, EditorState, RangeSetBuilder } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  drawSelection,
  keymap,
  placeholder as placeholderExtension,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { copySelection, cutSelection, pasteClipboard } from "@/editor/ops";
import {
  commandMappingKeymap,
  currentVimMode,
  getCM,
  vimActiveLine,
  vimKeyCaptureExtension,
  vimModeExtension,
  vimVisualHighlight,
  Vim,
} from "@/editor/vim/vim";
import type { VimMapping, VimMode } from "@/editor/vim/vimrc";
import { ensureVimrcLoaded, onVimMappingsChanged, vimMappings } from "@/editor/vim/loader";
import { registerVimSurface } from "@/editor/vim/surfaces";
import { vimCursorFlushExtension } from "@/editor/vim/cursorFlush";
import {
  imeOnComposerFocus,
  imeOnComposerPointerDown,
  imeSwitchExtension,
} from "@/editor/imeSwitch";
import { editorPerfProbe } from "@/perf/editorProbe";
import { useAppStore } from "@/state/appStore";
import { skillChipExtension, type SkillHint } from "@/agent/skillChip";
import type { AgentImage } from "@/study/agentImages";
import {
  IMAGE_TOKEN_SLOTS,
  attachmentShape,
  hasImageToken,
  imageToken,
  imageTokenSlot,
  isImageToken,
  promptTextOf,
} from "@/agent/attachments";

/**
 * The agent prompt box: a real CodeMirror editor, so the notes area's vim
 * engine runs in it unchanged (mode switches, `imap jj <Esc>`, the shared
 * vimrc, the block cursor) instead of a second vim implementation over a
 * `<textarea>`.
 *
 * The text lives here (the editor document), not in React state: the panel
 * mirrors it for rendering (`canSend`, the completion trigger) and writes
 * through the controller it receives — one writer, no controlled-input loop
 * between two copies.
 *
 * **The pending images live in the document too** (see `@/agent/attachments`
 * for the format and the shape rules): one private-use character per image on
 * the document's first line, drawn as a thumbnail by a replace decoration.
 * That is what lets the keyboard delete them — the vim engine's motions,
 * operators and undo all work on a character, and an image kept outside the
 * document could only be reached by a second, parallel key model.
 *
 * Enter, the completion popup and the history walk are the panel's, not the
 * editor's; the panel routes those in the capture phase of the host, before
 * the vim engine (see `@/agent/composerKeys`).
 */

/** What the panel may do with the box; filled on mount, null after unmount. */
export interface ComposerController {
  focus(): void;
  /** The prompt: the text without the attachment row's tokens. */
  text(): string;
  /** The document verbatim, tokens included (a range edit must not drop them). */
  rawText(): string;
  /** Replaces the whole text (a history recall), dropping the images. */
  setText(text: string, caret?: number): void;
  /** Replaces text and images together (restoring a message to rewrite). */
  setContent(text: string, images: AgentImage[]): void;
  selection(): { from: number; to: number };
  /** The pending images, in document order. */
  images(): AgentImage[];
  /** Appends images to the attachment row (the paste path). */
  insertImages(images: AgentImage[]): void;
  /** ⌫ in a prompt with no text: the most recent image leaves. */
  removeLastImage(): void;
  /** The vim mode, or null when vim is off. */
  mode(): VimMode | null;
  /** Enter vim insert mode: a programmatic edit (a shortcut that types for the
   *  user) must leave the box ready to continue typing. No-op with vim off. */
  enterInsert(): void;
  view(): EditorView | null;
}

export interface AgentComposerProps {
  /** Filled with the controller on mount (`controller.current`). */
  controller: RefObject<ComposerController | null>;
  /** Shared with the panel's key routing: an IME composition is in progress. */
  composing: RefObject<boolean>;
  placeholder: string;
  readOnly: boolean;
  /** User-invocable skills: a `/name` prompt opens with one gets a pill and
   *  the argument hint after its trailing space. */
  skills?: readonly SkillHint[];
  /** Mirrors the document and the caret on a document change (a mere caret
   *  move changes neither the mirror nor the completion index). */
  onChange: (text: string, caret: number) => void;
  onBlur: () => void;
  /** The panel's own keys (send, the completion popup, the history walk),
   *  handled before the editor and the vim engine. */
  onKeyDownCapture: (event: KeyboardEvent<HTMLDivElement>) => void;
  /** Image pastes are taken over by the panel; text pastes stay the editor's. */
  onPasteCapture: (event: ClipboardEvent<HTMLDivElement>) => void;
  /** The editor is created and the controller is live (the draft load waits for this). */
  onReady?: () => void;
}

/** One pending image as it is drawn in the document. */
class AttachmentWidget extends WidgetType {
  constructor(
    readonly slot: number,
    readonly image: AgentImage,
    /** The caret rests on this image (vim normal mode on the row). */
    readonly selected: boolean,
    readonly remove: (slot: number) => void,
  ) {
    super();
  }

  eq(other: AttachmentWidget) {
    return (
      other.slot === this.slot && other.selected === this.selected && other.image === this.image
    );
  }

  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = this.selected ? "agent-attach-thumb is-target" : "agent-attach-thumb";
    const img = document.createElement("img");
    img.alt = "";
    img.src = `data:${this.image.mediaType};base64,${this.image.data}`;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "agent-attach-remove";
    button.title = "移除这张图片";
    button.textContent = "×";
    // The press must not move the caret out of the row first, or the delete
    // would land in a different place than the one the user pointed at.
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.remove(this.slot);
    });
    wrap.append(img, button);
    return wrap;
  }

  ignoreEvent() {
    return false;
  }
}

/**
 * The thumbnails: every token on the document's first line becomes one.
 * The row holds at most a handful of characters, so rebuilding from line 1
 * on a document or selection change is as cheap as the change itself.
 */
function attachmentDecorations(
  imageOf: (slot: number) => AgentImage | undefined,
  remove: (slot: number) => void,
) {
  class AttachmentThumbnails {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = build(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet) this.decorations = build(update.view);
    }
  }

  function build(view: EditorView): DecorationSet {
    const builder = new RangeSetBuilder<Decoration>();
    const line = view.state.doc.line(1);
    const caret = view.state.selection.main.head;
    for (let i = 0; i < line.text.length; i++) {
      const slot = imageTokenSlot(line.text[i]);
      if (slot === null) continue;
      const image = imageOf(slot);
      if (!image) continue;
      const at = line.from + i;
      builder.add(
        at,
        at + 1,
        Decoration.replace({
          widget: new AttachmentWidget(slot, image, at === caret, remove),
        }),
      );
    }
    return builder.finish();
  }

  return ViewPlugin.fromClass(AttachmentThumbnails, {
    decorations: (plugin: AttachmentThumbnails) => plugin.decorations,
  });
}

export function AgentComposer({
  controller,
  composing,
  placeholder,
  readOnly,
  skills = [],
  onChange,
  onBlur,
  onKeyDownCapture,
  onPasteCapture,
  onReady,
}: AgentComposerProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const vim = useAppStore((s) => s.settings.vim);
  const [mappings, setMappings] = useState<VimMapping[]>(vimMappings);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  // Latest props for the update listener, which is created once with the view.
  const handlers = useRef({ onChange });
  handlers.current = { onChange };
  // The view is created once; the skill pill's skills are re-read through this
  // ref when the mode's skills change (the compartment effect below).
  const skillsRef = useRef(skills);
  skillsRef.current = skills;

  /**
   * slot → image data. The document says which images are pending (and in
   * what order); this map only turns a token back into its bytes. Entries
   * outlive a deletion so undo can bring an image back; the composer is
   * mounted for the panel's lifetime, so the map is capped and pruned to the
   * oldest entries that are no longer in the document.
   */
  const registry = useRef<{ next: number; used: Map<number, AgentImage> }>({
    next: 0,
    used: new Map(),
  }).current;

  const compartments = useRef({
    vim: new Compartment(),
    commandMap: new Compartment(),
    placeholder: new Compartment(),
    readOnly: new Compartment(),
    contentAttributes: new Compartment(),
    skillChips: new Compartment(),
  }).current;

  // The shared vimrc: the loader notifies after each load, so a note switch or
  // a vimrc edit reaches this box's command keymap as well.
  useEffect(() => onVimMappingsChanged(setMappings), []);

  // A panel can mount before any notes editor exists (a window with no note
  // open): `applySettingsToEditor` returns before loading the vimrc then, so
  // the surface that needs the mappings loads them itself (load once).
  useEffect(() => {
    if (vim) void ensureVimrcLoaded().catch(() => {});
  }, [vim]);

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;
    /** How many registrations the registry may hold beyond the document. */
    const registryCap = 64;
    /** Reserve a slot for each image and return the token string for them. */
    function registerImages(images: AgentImage[]): string {
      let tokens = "";
      for (const image of images) {
        let slot = -1;
        for (let n = 0; n < IMAGE_TOKEN_SLOTS; n++) {
          const candidate = (registry.next + n) % IMAGE_TOKEN_SLOTS;
          if (!registry.used.has(candidate)) {
            slot = candidate;
            registry.next = (candidate + 1) % IMAGE_TOKEN_SLOTS;
            break;
          }
        }
        if (slot < 0) return tokens; // unreachable: the row holds at most four
        registry.used.set(slot, image);
        // One space between images: vim's word classes make each image its own
        // word for w/e/b instead of one run of symbol characters.
        tokens += `${tokens ? " " : ""}${imageToken(slot)}`;
      }
      return tokens;
    }
    /** Drop the oldest entries the document no longer holds (undo keeps recent ones alive). */
    function pruneRegistry(): void {
      if (registry.used.size <= registryCap) return;
      const row = view.state.doc.line(1).text;
      for (const slot of registry.used.keys()) {
        if (registry.used.size <= registryCap) break;
        if (!row.includes(imageToken(slot))) registry.used.delete(slot);
      }
    }
    /** Delete one image token wherever it currently sits. */
    function removeSlot(slot: number): void {
      const view = viewRef.current;
      if (!view) return;
      const token = imageToken(slot);
      const text = view.state.doc.toString();
      const at = text.indexOf(token);
      if (at < 0) return;
      // The row keeps one separator between images; take an adjacent one with
      // the image so deleting from the middle does not leave a gap behind.
      let from = at;
      let to = at + 1;
      if (text[to] === " ") to += 1;
      else if (text[from - 1] === " ") from -= 1;
      view.dispatch({ changes: { from, to }, userEvent: "delete" });
    }
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: "",
        extensions: [
          history(),
          // CM turns the native selection off for its own painter; without
          // this the selection would be invisible (the note editor hides
          // ::selection globally and paints .cm-selectionBackground).
          drawSelection(),
          EditorView.lineWrapping,
          // The panel's keys are routed in the capture phase; this keymap is
          // the editor's own (typing, clipboard chords — wry delivers ⌘C/⌘V as
          // plain keydowns, so they must be bound explicitly, like the notes
          // editor does).
          keymap.of([
            ...defaultKeymap,
            ...historyKeymap,
            { key: "Mod-c", run: copySelection },
            { key: "Mod-x", run: cutSelection },
            { key: "Mod-v", run: pasteClipboard },
          ]),
          // The attachment row's shape (line 1 only, tokens only, separator
          // present) and its thumbnails.
          attachmentShape(),
          attachmentDecorations(
            (slot) => registry.used.get(slot),
            (slot) => removeSlot(slot),
          ),
          compartments.vim.of([]),
          compartments.commandMap.of([]),
          compartments.placeholder.of([]),
          compartments.readOnly.of([]),
          compartments.contentAttributes.of([]),
          compartments.skillChips.of(skillChipExtension(skillsRef.current)),
          imeSwitchExtension(),
          editorPerfProbe(),
          EditorView.updateListener.of((update) => {
            // A selection-only transaction (a vim normal-mode motion) must not
            // copy the document: the mirror and the completion trigger change
            // only on a real edit.
            if (!update.docChanged) return;
            handlers.current.onChange(
              update.state.doc.toString(),
              update.state.selection.main.head,
            );
          }),
        ],
      }),
    });
    viewRef.current = view;
    const unregister = registerVimSurface(view);
    controller.current = {
      focus: () => view.focus(),
      text: () => promptTextOf(view.state.doc),
      rawText: () => view.state.doc.toString(),
      setText: (text, caret = text.length) => {
        const current = view.state.doc.toString();
        const anchor = Math.max(0, Math.min(caret, text.length));
        if (current === text) {
          view.dispatch({ selection: { anchor } });
          return;
        }
        view.dispatch({
          changes: { from: 0, to: current.length, insert: text },
          selection: { anchor },
        });
      },
      setContent: (text, images) => {
        const tokens = registerImages(images);
        const next = tokens ? `${tokens}\n${text}` : text;
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: next },
          selection: EditorSelection.cursor(next.length),
        });
        pruneRegistry();
      },
      selection: () => ({
        from: view.state.selection.main.from,
        to: view.state.selection.main.to,
      }),
      images: () => {
        const out: AgentImage[] = [];
        const line = view.state.doc.line(1).text;
        for (let i = 0; i < line.length; i++) {
          const slot = imageTokenSlot(line[i]);
          if (slot === null) continue;
          const image = registry.used.get(slot);
          if (image) out.push(image);
        }
        return out;
      },
      insertImages: (images) => {
        if (images.length === 0) return;
        const tokens = registerImages(images);
        if (!tokens) return;
        const first = view.state.doc.line(1);
        if (hasImageToken(first.text)) {
          view.dispatch({
            changes: { from: first.to, insert: ` ${tokens}` },
            userEvent: "input.paste",
            scrollIntoView: true,
          });
          pruneRegistry();
          return;
        }
        // A box without images gets the row above its prompt; the caret lands
        // at the prompt's start (below the thumbnails), not inside the row.
        const inserted = `${tokens}\n`;
        view.dispatch({
          changes: { from: 0, insert: inserted },
          selection:
            view.state.doc.length === 0 ? EditorSelection.cursor(inserted.length) : undefined,
          userEvent: "input.paste",
          scrollIntoView: true,
        });
        pruneRegistry();
      },
      removeLastImage: () => {
        const line = view.state.doc.line(1).text;
        for (let i = line.length - 1; i >= 0; i--) {
          if (!isImageToken(line[i])) continue;
          const slot = imageTokenSlot(line[i]);
          if (slot !== null) removeSlot(slot);
          return;
        }
      },
      mode: () => currentVimMode(view),
      enterInsert: () => {
        const cm = getCM(view);
        if (cm && currentVimMode(view) !== "insert") Vim.handleKey(cm, "i", "user");
      },
      view: () => view,
    };
    onReadyRef.current?.();
    return () => {
      controller.current = null;
      unregister();
      viewRef.current = null;
      registry.used.clear();
      view.destroy();
    };
  }, [controller, compartments, registry]);

  // ---- vim: the shared engine, mounted from the global switch ----
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: [
        compartments.vim.reconfigure(
          vim
            ? [
                vimModeExtension(),
                vimKeyCaptureExtension(),
                vimActiveLine(),
                vimVisualHighlight(),
                // Same paint contract as the notes editor: the cursor layers
                // land in the same frame as the text (the composer has no
                // live-preview decorations, so selection moves need no flush).
                vimCursorFlushExtension(),
              ]
            : [],
        ),
        compartments.commandMap.reconfigure(vim ? commandMappingKeymap(mappings) : []),
      ],
    });
  }, [vim, mappings, compartments]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartments.placeholder.reconfigure(
        placeholder ? placeholderExtension(placeholder) : [],
      ),
    });
  }, [placeholder, compartments]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartments.readOnly.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  }, [readOnly, compartments]);

  // The mode's skill list changing (a switch between coding and invest, a
  // settings save) re-draws the pill and the hint; the extension is rebuilt,
  // so the plugin re-reads the document once.
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartments.skillChips.reconfigure(skillChipExtension(skills)),
    });
  }, [skills, compartments]);

  // The text focus attributes: with vim off this is the Chinese writing field
  // it always was — `data-ime-chinese` must sit on the focused element itself
  // (the content DOM) for focusInChineseField to see it; with vim on the mode
  // decides the source, so the marker is dropped.
  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartments.contentAttributes.reconfigure(
        EditorView.contentAttributes.of({
          autocorrect: "off",
          autocapitalize: "off",
          autocomplete: "off",
          spellcheck: "false",
          ...(vim ? {} : { "data-ime-chinese": "true" }),
        }),
      ),
    });
  }, [vim, compartments]);

  return (
    <div
      ref={hostRef}
      className="agent-input"
      onKeyDownCapture={onKeyDownCapture}
      onPasteCapture={onPasteCapture}
      onFocus={() => imeOnComposerFocus(true)}
      // A click must re-assert the mode even when the box already has the
      // focus (the focus event does not fire twice), but only after checking
      // that the source really differs: an ordinary caret click sends no IPC.
      // While the box is unfocused the press only starts the gesture: the
      // focus event that follows owns the single intent, and reading the mode
      // before the focus has moved would read the previous surface.
      onPointerDown={() => {
        if (hostRef.current?.contains(document.activeElement)) imeOnComposerPointerDown();
      }}
      onBlur={onBlur}
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
      }}
    />
  );
}
