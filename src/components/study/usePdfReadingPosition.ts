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
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  flushReadPositions,
  loadReadPositions,
  pdfPositionAt,
  scrollTopForPdfPosition,
} from "@/study/readPositions";
import type { PageMetric } from "@/study/readPositions";
import type { PdfCrop } from "@/study/crop";
import { pageMetrics } from "@/components/study/pdf/geometry";

interface Anchor {
  page: number;
  offset: number;
}

export interface PdfReadingPositionState {
  /** The landing spot when the document is opened (page number plus the offset inside the page); it is cleared as soon as the user does something. */
  positionAnchor: RefObject<Anchor | null>;
  /** Saving is not allowed before the position file was read, otherwise the initial scrollTop=0 would overwrite the anchor of the last session. */
  positionLoaded: RefObject<boolean>;
  /** Saving is only allowed after the position was applied at least once (or when there was no anchor anyway). */
  positionApplied: RefObject<boolean>;
  /** The user has scrolled, turned a page or jumped by themselves, so later layout changes no longer pull the position back. */
  userScrolled: RefObject<boolean>;
  /**
   * The viewport anchor before a reflow (dragging the column width, a wider
   * window, a zoom, the auto fit). The difference to `positionAnchor`: that
   * one is "where the user left off last time" and should not matter anymore
   * after a single scroll, this one is "what is at the top of the screen
   * right now" and has to stay the same after a reflow, otherwise the same
   * scrollTop lands several pages further down once the page gets smaller.
   */
  reflowAnchor: RefObject<Anchor | null>;
  positionEpoch: number;
  setPositionEpoch: Dispatch<SetStateAction<number>>;
}

export function usePdfReadingPositionState(): PdfReadingPositionState {
  const positionAnchor = useRef<Anchor | null>(null);
  const positionLoaded = useRef(false);
  const positionApplied = useRef(false);
  const userScrolled = useRef(false);
  const reflowAnchor = useRef<Anchor | null>(null);
  const [positionEpoch, setPositionEpoch] = useState(0);

  return {
    positionAnchor,
    positionLoaded,
    positionApplied,
    userScrolled,
    reflowAnchor,
    positionEpoch,
    setPositionEpoch,
  };
}

/**
 * Restoring "where the user left off" and keeping the line under the viewport
 * top stable across reflows.
 *
 * A **reflow** like a column width or zoom change prefers the reflow anchor
 * (it is the line the user is looking at right now), and it has to land
 * inside the commit: the browser only paints that frame after the layout
 * effect wrote the scrollTop, and one frame late is a jump the user can see.
 */
export function usePdfReadingPosition(args: {
  scrollRef: RefObject<HTMLDivElement | null>;
  pageEls: RefObject<Map<number, HTMLDivElement>>;
  docKey: string;
  vaultPath: string | null;
  doc: PDFDocumentProxy | null;
  targetWidth: number;
  cropShown: PdfCrop | null;
  positionAnchor: RefObject<Anchor | null>;
  positionLoaded: RefObject<boolean>;
  positionApplied: RefObject<boolean>;
  userScrolled: RefObject<boolean>;
  reflowAnchor: RefObject<Anchor | null>;
  positionEpoch: number;
  setPositionEpoch: Dispatch<SetStateAction<number>>;
}): {
  applyReadPosition: () => void;
  captureReflowAnchor: () => void;
} {
  const {
    scrollRef,
    pageEls,
    docKey,
    vaultPath,
    doc,
    targetWidth,
    cropShown,
    positionAnchor,
    positionLoaded,
    positionApplied,
    userScrolled,
    reflowAnchor,
    positionEpoch,
    setPositionEpoch,
  } = args;

  // Changing the document voids the old anchor first, then reads where this
  // PDF was left off last time. When the async read comes back the docKey
  // (the key in the closure) is compared and a stale result is dropped.
  useEffect(() => {
    positionAnchor.current = null;
    positionLoaded.current = false;
    positionApplied.current = false;
    userScrolled.current = false;
    const key = docKey;
    if (!vaultPath) {
      positionLoaded.current = true;
      positionApplied.current = true;
      return;
    }
    let cancelled = false;
    // When the page number does not match (the file was replaced, the pages
    // were cropped) saving must not stay locked forever: after 2 seconds
    // recording a new position is allowed whether the landing worked or
    // not.
    const fallback = setTimeout(() => {
      positionApplied.current = true;
    }, 2000);
    void loadReadPositions(vaultPath)
      .then((data) => {
        if (cancelled) return;
        const saved = data.pdfs[key];
        // The user already started scrolling while the file was read: the position belongs to the user and is not restored.
        positionAnchor.current =
          saved && !userScrolled.current ? { page: saved.page, offset: saved.offset } : null;
        positionLoaded.current = true;
        if (!positionAnchor.current) positionApplied.current = true;
        // The read may come back after the document and the pages are ready: the epoch change lets the restore effect run once more.
        setPositionEpoch((n) => n + 1);
      })
      .catch(() => {
        if (cancelled) return;
        positionLoaded.current = true;
        positionApplied.current = true;
      });
    return () => {
      cancelled = true;
      clearTimeout(fallback);
    };
  }, [
    vaultPath,
    docKey,
    positionAnchor,
    positionLoaded,
    positionApplied,
    userScrolled,
    setPositionEpoch,
  ]);

  /** Lands the anchor on the current layout; it can be called again while the pages are not mounted yet or after a width change. */
  const applyAnchor = useCallback(
    (anchor: Anchor | null) => {
      if (!anchor || !scrollRef.current) return;
      const el = pageEls.current.get(anchor.page);
      if (!el) return;
      const scroll = scrollRef.current;
      const scrollRect = scroll.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      const metrics: PageMetric[] = [
        {
          page: anchor.page,
          top: rect.top - scrollRect.top + scroll.scrollTop,
          height: rect.height,
        },
      ];
      const top = scrollTopForPdfPosition(metrics, anchor);
      if (top === null) return;
      if (Math.abs(scroll.scrollTop - top) > 1) scroll.scrollTop = top;
      positionApplied.current = true;
    },
    [scrollRef, pageEls, positionApplied],
  );

  /** The landing spot when the document is opened: it only applies while the user has not acted yet (the anchor is "where the user left off last time"). */
  const applyReadPosition = useCallback(() => {
    if (userScrolled.current) return;
    applyAnchor(positionAnchor.current);
  }, [applyAnchor, userScrolled, positionAnchor]);

  /**
   * Records "which page and which percent of it is at the top of the viewport
   * before the reflow". The page width follows the middle column, the window
   * width and the zoom, and the page height follows it, so the same
   * `scrollTop` in pixels points at completely different content (measured:
   * at 981 px wide, scrollTop=2900 rests at 53% of page 3; narrowed to
   * 390 px, the same scrollTop lands at 632% of page 6). So before every
   * state update that changes the page size the content anchor is captured,
   * and after the commit applyReflowAnchor lands it again.
   */
  const captureReflowAnchor = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const position = pdfPositionAt(pageMetrics(scroll, pageEls.current), scroll.scrollTop);
    if (position) reflowAnchor.current = { page: position.page, offset: position.offset };
  }, [scrollRef, pageEls, reflowAnchor]);

  /** Lands on the same spot after a reflow: only once, and it is cleared afterwards so it does not fight the user's later scrolling. */
  const applyReflowAnchor = useCallback(() => {
    const anchor = reflowAnchor.current;
    if (!anchor) return false;
    reflowAnchor.current = null;
    applyAnchor(anchor);
    return true;
  }, [applyAnchor, reflowAnchor]);

  // The landing happens again after the document or the pages are mounted,
  // after the auto fit changed the width and after a crop reflow: the anchor
  // is "which page and which percent of it", so no matter how the layout
  // changes it lands in the same place. As soon as the user acts, the
  // listener below clears the anchor and never drags the user back to the
  // old position.
  //
  // A **reflow** like a column width or zoom change prefers the reflow
  // anchor (it is the line the user is looking at right now), and it has to
  // land inside the commit: the browser only paints that frame after the
  // layout effect wrote the scrollTop, and one frame late is a jump the user
  // can see.
  useLayoutEffect(() => {
    if (applyReflowAnchor()) return;
    if (!positionAnchor.current || userScrolled.current) return;
    const raf = requestAnimationFrame(() => applyReadPosition());
    return () => cancelAnimationFrame(raf);
  }, [
    positionEpoch,
    doc,
    targetWidth,
    cropShown,
    applyReadPosition,
    applyReflowAnchor,
    positionAnchor,
    userScrolled,
  ]);

  // After the user scrolled, turned a page or jumped by themselves, the position belongs to the user: from then on it is only stored, never restored.
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const release = () => {
      userScrolled.current = true;
      positionAnchor.current = null;
      reflowAnchor.current = null;
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (/^(PageUp|PageDown|ArrowUp|ArrowDown|Home|End| )$/.test(event.key)) release();
    };
    scroll.addEventListener("wheel", release, { passive: true });
    scroll.addEventListener("touchstart", release, { passive: true });
    scroll.addEventListener("pointerdown", release, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      scroll.removeEventListener("wheel", release);
      scroll.removeEventListener("touchstart", release);
      scroll.removeEventListener("pointerdown", release, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [doc, scrollRef, userScrolled, positionAnchor, reflowAnchor]);

  // The pending write is flushed when the reader is left or study mode is exited.
  useEffect(() => () => flushReadPositions(), []);

  return { applyReadPosition, captureReflowAnchor };
}
