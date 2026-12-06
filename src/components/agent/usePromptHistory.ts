import { useCallback, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import { homeApi } from "@/lib/tauri";
import type { CodeSessionScope } from "@/code/sessionScope";
import {
  applySuggestion,
  insertSlashCommand,
  parseSuggestTrigger,
  type SuggestTrigger,
} from "@/agent/suggest";
import { imeBeginSkillSearch, imeOnComposerFocus } from "@/editor/imeSwitch";
import type { SuggestItem } from "./AgentSuggest";
import type { ComposerController } from "./AgentComposer";

/**
 * The composer's text plumbing: the prompt history (↑ / ↓ recall), writing a
 * whole prompt into the box and splicing a completion or a quoted block at the
 * caret.
 */
export function usePromptHistory(args: {
  composerRef: RefObject<ComposerController | null>;
  input: string;
  setInput: Dispatch<SetStateAction<string>>;
  setSuggestTrigger: Dispatch<SetStateAction<SuggestTrigger | null>>;
  setSuggestIndex: Dispatch<SetStateAction<number>>;
  suggestTrigger: SuggestTrigger | null;
  codeScopeRef: RefObject<CodeSessionScope | null>;
  vaultPath: string | null;
}) {
  const {
    composerRef,
    input,
    setInput,
    setSuggestTrigger,
    setSuggestIndex,
    suggestTrigger,
    codeScopeRef,
    vaultPath,
  } = args;

  const historyItemsRef = useRef<string[] | null>(null);
  const historyIndexRef = useRef(-1);
  const historyLoadingRef = useRef(false);

  /** Writes the whole prompt (history, completion, cleared after a send). */
  function writeComposer(text: string, caret = text.length) {
    setInput(text);
    composerRef.current?.setText(text, caret);
  }

  /** Moves through the fetched prompt history (index -1 = the empty box). */
  function stepHistory(direction: 1 | -1) {
    const items = historyItemsRef.current;
    if (!items || items.length === 0) return;
    const next = historyIndexRef.current + direction;
    if (next < 0) {
      historyIndexRef.current = -1;
      writeComposer("");
      return;
    }
    if (next >= items.length) {
      historyIndexRef.current = items.length - 1;
      return;
    }
    historyIndexRef.current = next;
    writeComposer(items[next]);
  }

  /** ↑ on an empty box: walk back through the prompts of this project. */
  function historyBack() {
    if (historyItemsRef.current) {
      stepHistory(-1);
      return;
    }
    if (historyLoadingRef.current) return;
    historyLoadingRef.current = true;
    const project = codeScopeRef.current?.workdir ?? vaultPath ?? null;
    void homeApi
      .history(project, 50)
      .then((list) => {
        historyItemsRef.current = list
          .map((entry) => entry.display)
          .filter((text) => text.trim() !== "");
        historyIndexRef.current = -1;
        historyLoadingRef.current = false;
        stepHistory(-1);
      })
      .catch(() => {
        // No backend (harness) or no history yet: the box stays empty.
        historyLoadingRef.current = false;
      });
  }

  /**
   * The shortcut form of typing "/": the slash lands where typing it would, and
   * the completion popup opens right away (a programmatic value write fires no
   * change event, so the trigger is set here instead of waiting for one).
   */
  const openSlashCommands = useCallback(() => {
    const composer = composerRef.current;
    const selection = composer?.selection() ?? { from: 0, to: 0 };
    // Raw: a range edit must carry the attachment row's tokens through.
    const next = insertSlashCommand(composer?.rawText() ?? input, selection.from, selection.to);
    writeComposer(next.text, next.caret);
    setSuggestTrigger(parseSuggestTrigger(next.text, next.caret));
    setSuggestIndex(0);
    // vim: the shortcut writes for the user, so the box must be insert-ready
    // (a programmatic insertion leaves the engine in normal mode).
    composer?.enterInsert();
    composer?.focus();
    // Skill names are typed in Latin letters: the picker wants the English
    // source. This runs after the focus handler, so its intent is the last one
    // that goes out (the focus handler would have asked for Chinese).
    imeOnComposerFocus(true);
    imeBeginSkillSearch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input]);

  /** Pick a completion candidate: the trigger word is replaced and the caret lands after the inserted text. */
  const pickSuggestion = (item: SuggestItem) => {
    if (!suggestTrigger) return;
    // Enter/Tab only fills the trigger ("/name " or "@path "), never submits —
    // the user reviews or adds arguments first, then Enter on the composer
    // sends (the submit path routes the built-ins).
    const next = applySuggestion(input, suggestTrigger, item.insert);
    writeComposer(next.text, next.caret);
    setSuggestTrigger(null);
    requestAnimationFrame(() => composerRef.current?.focus());
  };

  /**
   * Splice a quoted block into the box at the caret (the focus-agent chord,
   * pressed over a code selection).
   *
   * The current text and the caret are read from the editor instead of the
   * `input` state: this runs inside the command effect, whose closure is a
   * render behind.
   */
  const insertIntoInput = useCallback((block: string) => {
    const composer = composerRef.current;
    if (!composer) return;
    // Raw: the rewrite keeps the attachment row (tokens are characters too).
    const text = composer.rawText();
    const { from, to } = composer.selection();
    const before = text.slice(0, from);
    // The quote is its own paragraph: never glued to whatever the user had
    // already typed in front of the caret.
    const inserted = `${before === "" || before.endsWith("\n") ? "" : "\n"}${block}`;
    const caret = before.length + inserted.length;
    writeComposer(before + inserted + text.slice(to), caret);
    setSuggestTrigger(null);
    composer.enterInsert();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    historyItemsRef,
    historyIndexRef,
    historyLoadingRef,
    writeComposer,
    stepHistory,
    historyBack,
    openSlashCommands,
    pickSuggestion,
    insertIntoInput,
  };
}
