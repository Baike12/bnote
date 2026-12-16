import type { Dispatch, RefObject, SetStateAction } from "react";
import type {
  ClipboardEvent as ReactClipboardEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { isImeEnter } from "@/lib/imeEnter";
import { imeSyncToEditor } from "@/editor/imeSwitch";
import { parseSuggestTrigger, type SuggestTrigger } from "@/agent/suggest";
import { composerKeyAction, composerKeyNeedsDoc } from "@/agent/composerKeys";
import { stripImageTokens } from "@/agent/attachments";
import type { AgentImage } from "@/study/agentImages";
import type { SuggestItem } from "./AgentSuggest";
import type { ComposerController } from "./AgentComposer";

/**
 * The composer's DOM handlers: change, the key capture (send / completion /
 * history), the image-only paste and the blur.
 */
export function useComposerHandlers(args: {
  composerRef: RefObject<ComposerController | null>;
  composingRef: RefObject<boolean>;
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  /** The image mirror, written here so it follows the document (its single source). */
  setPendingImages: Dispatch<SetStateAction<AgentImage[]>>;
  setSuggestTrigger: Dispatch<SetStateAction<SuggestTrigger | null>>;
  setSuggestIndex: Dispatch<SetStateAction<number>>;
  vim: boolean;
  suggestOpen: boolean;
  suggestItems: SuggestItem[];
  suggestIndex: number;
  pickSuggestion: (item: SuggestItem) => void;
  historyBack: () => void;
  stepHistory: (direction: 1 | -1) => void;
  historyIndexRef: RefObject<number>;
  send: () => Promise<void>;
  addImages: (files: File[]) => Promise<void>;
}) {
  const {
    composerRef,
    composingRef,
    input,
    setInput,
    setPendingImages,
    setSuggestTrigger,
    setSuggestIndex,
    vim,
    suggestOpen,
    suggestItems,
    suggestIndex,
    pickSuggestion,
    historyBack,
    stepHistory,
    historyIndexRef,
    send,
    addImages,
  } = args;

  function onComposerChange(text: string, caret: number) {
    setInput(text);
    // The document is the single source of the attachments: they enter it as
    // tokens (paste, restore) and leave it by deletion or undo, so the panel's
    // mirror is read back here instead of being written on its own.
    setPendingImages(composerRef.current?.images() ?? []);
    setSuggestTrigger(parseSuggestTrigger(text, caret));
    setSuggestIndex(0);
  }

  /**
   * The composer's own keys, in the capture phase of its host: the vim
   * engine's own capture sits on the editor element inside, so nothing here
   * has to reach into the engine. Everything not routed is the editor's.
   */
  function onComposerKeyDownCapture(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.defaultPrevented) return;
    const composer = composerRef.current;
    const ime = isImeEnter(e.nativeEvent, composingRef.current);
    // In normal/visual mode the arrows are vim's motions, not the history walk.
    const edits = !vim || composerRef.current?.mode() === "insert";
    // The prompt is read only when the routing decision depends on it: every
    // motion and ordinary typing key takes the document out of the hot path.
    let prompt = "";
    let imageCount = 0;
    let caretInPrompt = true;
    if (composerKeyNeedsDoc({ key: e.key, shift: e.shiftKey, ime, suggestOpen, edits })) {
      // The prompt is the document after the attachment row; the row's tokens
      // are images, not text (the mirror keeps them — see onComposerChange).
      const raw = composer?.rawText() ?? input;
      prompt = composer ? composer.text() : stripImageTokens(input);
      // The prompt starts right after the row, one position past its length.
      const promptStart = raw.length - prompt.length;
      const caret = composer?.selection().from ?? promptStart;
      imageCount = composer?.images().length ?? 0;
      caretInPrompt = caret >= promptStart;
    }
    const action = composerKeyAction({
      key: e.key,
      shift: e.shiftKey,
      ime,
      suggestOpen,
      historyActive: historyIndexRef.current >= 0,
      empty: prompt === "",
      promptEmpty: prompt === "",
      imageCount,
      caretInPrompt,
      edits,
    });
    if (action === "pass") return;
    e.preventDefault();
    e.stopPropagation();
    switch (action) {
      case "send":
        void send();
        return;
      case "suggest-next":
        if (suggestItems.length > 0) setSuggestIndex((i) => (i + 1) % suggestItems.length);
        return;
      case "suggest-prev":
        if (suggestItems.length > 0) {
          setSuggestIndex((i) => (i - 1 + suggestItems.length) % suggestItems.length);
        }
        return;
      case "suggest-pick": {
        const item = suggestItems[suggestIndex] ?? suggestItems[0];
        if (item) pickSuggestion(item);
        return;
      }
      case "suggest-close":
        setSuggestTrigger(null);
        return;
      case "history-up":
        historyBack();
        return;
      case "history-down":
        stepHistory(1);
        return;
      case "remove-last-image":
        composerRef.current?.removeLastImage();
        return;
    }
  }

  function onComposerPasteCapture(e: ReactClipboardEvent<HTMLDivElement>) {
    // Only a clipboard that holds images (screenshots) is taken over: when
    // there is text as well the normal paste wins, so copying text from a web
    // page is never hijacked.
    const files = Array.from(e.clipboardData?.items ?? [])
      .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
      .map((it) => it.getAsFile())
      .filter((f): f is File => f !== null);
    const hasText = (e.clipboardData?.getData("text/plain") ?? "") !== "";
    if (files.length === 0 || hasText) return;
    e.preventDefault();
    e.stopPropagation();
    void addImages(files);
  }

  function onComposerBlur() {
    imeSyncToEditor();
    setSuggestTrigger(null);
  }

  return { onComposerChange, onComposerKeyDownCapture, onComposerPasteCapture, onComposerBlur };
}
