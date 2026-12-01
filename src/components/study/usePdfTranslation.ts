import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { translateApi } from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import type { TranslateCardState } from "./TranslateCard";
import type { PdfTool } from "@/components/study/pdf/types";

export interface PdfTranslationState {
  translateEnabled: boolean;
  translateCard: TranslateCardState | null;
  setTranslateCard: Dispatch<SetStateAction<TranslateCardState | null>>;
  translateSeq: RefObject<number>;
  /**
   * Between the mouseup and the setTimeout the user may already have hit the
   * annotation tool. The `tool` inside the setTimeout closure is a stale
   * value, so the current value is read through a ref: as soon as an
   * annotation tool is active the translation request is not even created,
   * which avoids the race of "a tool is selected but the translation card
   * still pops up".
   */
  toolRef: RefObject<PdfTool | null>;
}

/**
 * The translation card state for a selection in the body text. `translateSeq`
 * is the only writer token: changing the selection, closing the card,
 * switching the annotation tool and turning the switch off all increment it,
 * and a late IPC result that cannot prove its token is dropped.
 */
export function usePdfTranslationState(tool: PdfTool | null): PdfTranslationState {
  const translateEnabled = useAppStore((s) => s.settings.studyTranslate.enabled);
  const [translateCard, setTranslateCard] = useState<TranslateCardState | null>(null);
  const translateSeq = useRef(0);
  const toolRef = useRef<PdfTool | null>(tool);
  useLayoutEffect(() => {
    toolRef.current = tool;
  }, [tool]);

  return { translateEnabled, translateCard, setTranslateCard, translateSeq, toolRef };
}

/**
 * The request behind the translation card and its invalidation rules.
 */
export function usePdfTranslationRequest(args: {
  path: string;
  tool: PdfTool | null;
  scrollRef: RefObject<HTMLDivElement | null>;
  translateEnabled: boolean;
  translateCard: TranslateCardState | null;
  setTranslateCard: Dispatch<SetStateAction<TranslateCardState | null>>;
  translateSeq: RefObject<number>;
  toolRef: RefObject<PdfTool | null>;
}): {
  translateCard: TranslateCardState | null;
  closeTranslateCard: () => void;
  requestTranslation: (text: string, x: number, y: number) => Promise<void>;
} {
  const {
    path,
    tool,
    scrollRef,
    translateEnabled,
    translateCard,
    setTranslateCard,
    translateSeq,
    toolRef,
  } = args;

  /**
   * One selection translation. Rust decides word vs. sentence: a single word
   * only queries the built-in dictionary (a miss is returned without
   * network access), two or more words go to the model API. A late result is
   * dropped with translateSeq.
   */
  const requestTranslation = useCallback(
    async (text: string, x: number, y: number) => {
      if (!useAppStore.getState().settings.studyTranslate.enabled) return;
      if (toolRef.current) return;
      const id = ++translateSeq.current;
      setTranslateCard({ id, status: "loading", text, x, y });
      try {
        const result = await translateApi.selection(text);
        if (
          !useAppStore.getState().settings.studyTranslate.enabled ||
          translateSeq.current !== id ||
          toolRef.current
        ) {
          return;
        }
        if (result.kind === "none") {
          setTranslateCard(null);
        } else if (result.kind === "word") {
          setTranslateCard({ id, status: "word", text, x, y, entry: result.entry });
        } else if (result.kind === "miss") {
          setTranslateCard({ id, status: "miss", text, x, y, word: result.word });
        } else {
          setTranslateCard({
            id,
            status: "sentence",
            text,
            x,
            y,
            translation: result.translation,
          });
        }
      } catch (e) {
        if (
          !useAppStore.getState().settings.studyTranslate.enabled ||
          translateSeq.current !== id ||
          toolRef.current
        ) {
          return;
        }
        setTranslateCard({
          id,
          status: "error",
          text,
          x,
          y,
          message: String(e).replace(/^[A-Z_]+:\s*/, ""),
        });
      }
    },
    [setTranslateCard, translateSeq, toolRef],
  );

  // Turning the switch off, changing the document or picking an annotation
  // tool invalidates the pending requests immediately and takes the card
  // away. The annotation tool wins as a hard rule: the page does not even
  // attach the translation mouseup while tool is not null.
  useEffect(() => {
    if (!translateEnabled) {
      translateSeq.current++;
      setTranslateCard(null);
    }
  }, [translateEnabled, setTranslateCard, translateSeq]);
  useEffect(() => {
    translateSeq.current++;
    setTranslateCard(null);
  }, [path, setTranslateCard, translateSeq]);
  useEffect(() => {
    if (tool) {
      translateSeq.current++;
      setTranslateCard(null);
    }
  }, [tool, setTranslateCard, translateSeq]);

  // The card is positioned fixed: after a scroll the selection position no
  // longer matches, so it is taken away directly; a click outside the card or
  // Esc does the same. Starting a new selection in the body first closes the
  // old card, the new one opens again after the mouseup.
  useEffect(() => {
    if (!translateCard) return;
    const close = () => {
      translateSeq.current++;
      setTranslateCard(null);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Element && e.target.closest(".translate-card")) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const scroll = scrollRef.current;
    scroll?.addEventListener("scroll", close, { passive: true });
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", close);
    return () => {
      scroll?.removeEventListener("scroll", close);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", close);
    };
  }, [translateCard, scrollRef, setTranslateCard, translateSeq]);

  const closeTranslateCard = () => {
    translateSeq.current++;
    setTranslateCard(null);
  };

  return { translateCard, closeTranslateCard, requestTranslation };
}
