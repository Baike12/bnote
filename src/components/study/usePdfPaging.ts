import { useCallback, useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import { steppedScrollTop } from "@/study/reading";
import { snapFlipToLine } from "@/components/study/pdf/geometry";
import { setPdfPageTurn } from "@/study/pageTurn";
import type { PdfCrop } from "@/study/crop";

interface Anchor {
  page: number;
  offset: number;
}

export function usePdfPaging(args: {
  numPages: number;
  pageEls: RefObject<Map<number, HTMLDivElement>>;
  scrollRef: RefObject<HTMLDivElement | null>;
  userScrolled: RefObject<boolean>;
  positionAnchor: RefObject<Anchor | null>;
  reflowAnchor: RefObject<Anchor | null>;
  pageStep: number;
  setCurrentPage: Dispatch<SetStateAction<number>>;
  currentPageRef: RefObject<number>;
}): {
  goToPage: (n: number) => void;
  flipPage: (delta: 1 | -1) => void;
} {
  const {
    numPages,
    pageEls,
    scrollRef,
    userScrolled,
    positionAnchor,
    reflowAnchor,
    pageStep,
    setCurrentPage,
    currentPageRef,
  } = args;

  function goToPage(n: number) {
    const el = pageEls.current.get(n);
    const scroll = scrollRef.current;
    if (!el || !scroll) return;
    if (n > numPages || n < 1) return;
    userScrolled.current = true;
    positionAnchor.current = null;
    reflowAnchor.current = null;
    const top =
      el.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop - 10;
    scroll.scrollTo({ top: Math.max(0, top) });
    setCurrentPage(n);
    currentPageRef.current = n;
  }

  /**
   * Paging scrolls by "visible height x step" instead of jumping to the top
   * of the next page. With the default 50% the lower half of the previous
   * screen stays in the upper half of the viewport and the new content
   * enters from the lower half; the eye does not have to travel back to the
   * top of the screen every time. The ends are clamped by steppedScrollTop.
   * When the landing point cuts a text line, the nearest line edge is
   * aligned to the boundary within 2% of the viewport.
   */
  const flipPage = useCallback(
    (delta: 1 | -1) => {
      const scroll = scrollRef.current;
      if (!scroll) return;
      // Paging by hand means the reading position belongs to the user, it is not restored from the anchor of the open anymore.
      userScrolled.current = true;
      positionAnchor.current = null;
      reflowAnchor.current = null;
      const viewport = scroll.clientHeight;
      const content = scroll.scrollHeight;
      const max = Math.max(0, content - viewport);
      const nominal = steppedScrollTop(scroll.scrollTop, viewport, content, delta, pageStep);
      scroll.scrollTop = nominal;
      // No fine adjustment at the ends: PageUp at the top has to stay at the top.
      if (nominal <= 0 || nominal >= max) return;
      const snapped = snapFlipToLine(scroll, nominal, pageStep);
      if (snapped !== nominal) scroll.scrollTop = snapped;
    },
    [pageStep, scrollRef, userScrolled, positionAnchor, reflowAnchor],
  );

  return { goToPage, flipPage };
}

// The crop box changes the height of every page: after the reflow the current page is pushed to the top of the viewport again, so the reading position is not lost.
export function usePdfCropReflow(args: {
  crop: PdfCrop | null;
  cropping: boolean;
  currentPageRef: RefObject<number>;
  goToPage: (n: number) => void;
}): void {
  const { crop, cropping, currentPageRef, goToPage } = args;
  useEffect(() => {
    if (cropping) return;
    const raf = requestAnimationFrame(() => goToPage(currentPageRef.current));
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [crop, cropping]);
}

// The paging shortcuts go through the command system (PageUp/PageDown by
// default, rebindable in the settings): here only "can it flip and which
// page" is registered with the command layer, which scrolls this reader
// while the content column holds the middle (study/pageTurn.ts). Focus
// ownership is the dispatch layer's business: a bare navigation key belongs
// to the editor or the input field it is in, a binding with a modifier
// (such as ⌃J) works everywhere.
export function usePdfPageTurn(args: {
  cropping: boolean;
  flipPage: (delta: 1 | -1) => void;
}): void {
  const { cropping, flipPage } = args;
  useEffect(() => {
    setPdfPageTurn({
      canFlip: () => !cropping,
      prev: () => flipPage(-1),
      next: () => flipPage(1),
    });
    return () => setPdfPageTurn(null);
  }, [cropping, flipPage]);
}
