import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { pdfRenderQueue } from "@/study/pdfRenderQueue";
import { pdfPositionAt, savePdfReadPosition } from "@/study/readPositions";
import { pageMetrics } from "@/components/study/pdf/geometry";
import {
  canvasToFile,
  paintSnapshot,
  planSnapshot,
  registerPdfSnapshotSource,
  snapshotRect,
  type SnapshotPage,
} from "@/study/pdfSnapshot";
import { flushPdfAnnotations, type PdfAnnotation } from "@/study/pdfAnnotations";
import type { PdfTool } from "@/components/study/pdf/types";

/** Width changes settle before re-rendering every visible page. */
const RESIZE_DEBOUNCE_MS = 140;
/** How far outside the viewport a page keeps its canvas (px). */
const RENDER_MARGIN = 1000;

/**
 * The screenshot source of the reading area (⌘⇧E -> study assistant).
 *
 * The visible pages are stitched into one PNG: only "scroll viewport ∩
 * current content area ∩ page column" is taken, the dimmed old content,
 * the outline bar, the annotation gutter and the page frame shadows stay
 * out of the image. While the page canvas is not painted yet it waits for
 * the next frame, at most 12 frames (~200 ms); if it is still incomplete
 * it returns null and the command reports "not rendered yet".
 */
export function usePdfSnapshotSource(args: {
  scrollRef: RefObject<HTMLDivElement | null>;
  pageEls: RefObject<Map<number, HTMLDivElement>>;
  annotationsByPage: Map<number, PdfAnnotation[]>;
  eyeCare: boolean;
}): void {
  const { scrollRef, pageEls, annotationsByPage, eyeCare } = args;

  useEffect(
    () =>
      registerPdfSnapshotSource(async () => {
        for (let attempt = 0; attempt < 12; attempt++) {
          const scroll = scrollRef.current;
          if (!scroll) return null;
          const view = scroll.getBoundingClientRect();
          const viewport = {
            left: view.left + scroll.clientLeft,
            top: view.top + scroll.clientTop,
            width: scroll.clientWidth,
            height: scroll.clientHeight,
          };
          const pages: SnapshotPage[] = [];
          const canvases: HTMLCanvasElement[] = [];
          let styleOwner: HTMLElement | null = null;
          for (const [n, el] of pageEls.current) {
            const full = el.firstElementChild as HTMLElement | null;
            const canvas = full?.querySelector("canvas");
            if (!full || !canvas) continue;
            if (!styleOwner) styleOwner = el;
            pages.push({
              box: snapshotRect(el),
              full: snapshotRect(full),
              pixels: canvas.width,
              annotations: (annotationsByPage.get(n) ?? []).map((a) => ({
                kind: a.kind,
                rects: a.rects,
              })),
            });
            canvases.push(canvas);
          }
          // Reading split: the lower edge of the dimming overlay is the
          // boundary between "the old content just read" and "the current
          // content", and the screenshot only takes the current content area
          // below it. The overlay is a DOM layer, so measuring its lower edge
          // is enough and the step does not have to be converted again.
          const shade = scroll.parentElement?.querySelector<HTMLElement>(".pdf-read-shade");
          const shadeBox = shade ? snapshotRect(shade) : null;
          const currentTop = shadeBox ? shadeBox.top + shadeBox.height : null;
          const plan = planSnapshot(viewport, pages, { currentTop });
          if (plan) {
            const cssVar = (name: string, fallback: string) =>
              (styleOwner ? getComputedStyle(styleOwner).getPropertyValue(name) : "").trim() ||
              fallback;
            return canvasToFile(
              paintSnapshot(plan, canvases, {
                background: getComputedStyle(scroll).backgroundColor,
                paper: cssVar("--pdf-paper", "#ffffff"),
                tint: eyeCare ? cssVar("--pdf-tint", "#cfe4c4") : null,
                highlight: cssVar("--pdf-anno", "rgb(255 224 0 / 42%)"),
                note: cssVar("--pdf-note", "rgb(0 140 255 / 42%)"),
              }),
            );
          }
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
        return null;
      }),
    [annotationsByPage, eyeCare, scrollRef, pageEls],
  );
}

/**
 * The scroll viewport: column width tracking, the render window and the
 * current-page readout, the scroll-sync that saves the reading position, and
 * page registration.
 */
export function usePdfViewport(args: {
  tool: PdfTool | null;
  setTool: Dispatch<SetStateAction<PdfTool | null>>;
  scrollRef: RefObject<HTMLDivElement | null>;
  stageRef: RefObject<HTMLDivElement | null>;
  captureReflowAnchor: () => void;
  setScrollWidth: Dispatch<SetStateAction<number>>;
  doc: PDFDocumentProxy | null;
  numPages: number;
  pageEls: RefObject<Map<number, HTMLDivElement>>;
  visiblePages: RefObject<Set<number>>;
  activeRef: RefObject<Set<number>>;
  setActivePages: Dispatch<SetStateAction<Set<number>>>;
  setCurrentPage: Dispatch<SetStateAction<number>>;
  currentPageRef: RefObject<number>;
  applyReadPosition: () => void;
  stateDir: string | null;
  docKey: string;
  positionLoaded: RefObject<boolean>;
  positionApplied: RefObject<boolean>;
  setAtScrollTop: Dispatch<SetStateAction<boolean>>;
  setAtScrollBottom: Dispatch<SetStateAction<boolean>>;
}): {
  registerPage: (n: number, el: HTMLDivElement | null) => void;
  isOnScreen: (n: number) => boolean;
} {
  const {
    tool,
    setTool,
    scrollRef,
    stageRef,
    captureReflowAnchor,
    setScrollWidth,
    doc,
    numPages,
    pageEls,
    visiblePages,
    activeRef,
    setActivePages,
    setCurrentPage,
    currentPageRef,
    applyReadPosition,
    stateDir,
    docKey,
    positionLoaded,
    positionApplied,
    setAtScrollTop,
    setAtScrollBottom,
  } = args;

  // Esc leaves the annotation mode (it does not collide with the Esc of the crop: entering the crop leaves the annotation mode first).
  useEffect(() => {
    if (!tool) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setTool(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tool, setTool]);

  // The changes in the 300 ms debounce are flushed before leaving the page.
  useEffect(() => {
    const flush = () => flushPdfAnnotations();
    window.addEventListener("beforeunload", flush);
    return () => {
      window.removeEventListener("beforeunload", flush);
      flushPdfAnnotations();
    };
  }, []);

  // --- track column width (divider drag / window resize / focus swap) ---
  const appliedWidthRef = useRef(0);

  /**
   * Lands the current column width on the reader. The top of the viewport is
   * remembered first (the pages still have the old size at this moment), then
   * the pages reflow to the new width.
   */
  const applyWidth = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const width = el.clientWidth;
    // Nothing happens when the width did not change: the ResizeObserver
    // reports the same size again and again, and landing the anchor
    // repeatedly would fight the scrolling.
    if (width === appliedWidthRef.current) return;
    appliedWidthRef.current = width;
    captureReflowAnchor();
    setScrollWidth((prev) => (prev === width ? prev : width));
  }, [captureReflowAnchor, scrollRef, setScrollWidth]);

  // A focus swap (clicking another column) re-renders the reader in the same
  // commit that gives the content column its new width. Measuring here, in
  // the commit and before the frame is painted, is what keeps the pages from
  // being drawn at the old width inside the new column: the round trip
  // through the ResizeObserver's debounce would show that stale layout as a
  // flash. Continuous drags are still coalesced below — they write CSS
  // variables only and do not render the reader, so this effect stays out of
  // their way.
  useLayoutEffect(() => {
    applyWidth();
  });

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const measure = (immediate: boolean) => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (immediate) {
        applyWidth();
        return;
      }
      // A divider drag reflows the column at 60 Hz. Re-rendering the reader
      // (and re-measuring every visible page's canvas) on each of those frames
      // is pure jank; one update after the drag settles is enough.
      timer = setTimeout(() => {
        timer = null;
        applyWidth();
      }, RESIZE_DEBOUNCE_MS);
    };
    measure(true);
    const observer = new ResizeObserver(() => measure(false));
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [applyWidth, scrollRef]);

  // --- page visibility: current-page readout + render window ----------------
  useEffect(() => {
    if (!doc || numPages === 0) return;
    const scroll = scrollRef.current;
    if (!scroll) return;

    const visible = new IntersectionObserver(
      (entries) => {
        const set = visiblePages.current;
        for (const entry of entries) {
          const n = Number((entry.target as HTMLElement).dataset.page);
          if (entry.isIntersecting) set.add(n);
          else set.delete(n);
        }
        if (set.size > 0) {
          const top = Math.min(...set);
          setCurrentPage(top);
          // The scrolling paging no longer goes through goToPage; a reflow
          // such as a crop has to land on "the topmost visible page", so the
          // ref has to follow the visible page.
          currentPageRef.current = top;
        }
      },
      { root: scroll, threshold: 0 },
    );
    const windowed = new IntersectionObserver(
      (entries) => {
        let changed = false;
        for (const entry of entries) {
          const n = Number((entry.target as HTMLElement).dataset.page);
          if (entry.isIntersecting) {
            if (!activeRef.current.has(n)) {
              activeRef.current.add(n);
              changed = true;
            }
          } else if (activeRef.current.delete(n)) {
            changed = true;
          }
        }
        if (changed) setActivePages(new Set(activeRef.current));
      },
      { root: scroll, rootMargin: `${RENDER_MARGIN}px 0px`, threshold: 0 },
    );
    for (const el of pageEls.current.values()) {
      visible.observe(el);
      windowed.observe(el);
    }
    return () => {
      visible.disconnect();
      windowed.disconnect();
    };
  }, [
    doc,
    numPages,
    scrollRef,
    pageEls,
    visiblePages,
    activeRef,
    setActivePages,
    setCurrentPage,
    currentPageRef,
  ]);

  const registerPage = useCallback(
    (n: number, el: HTMLDivElement | null) => {
      if (el) {
        pageEls.current.set(n, el);
        // The landing happens the moment the anchor page is mounted: the
        // placeholder boxes of all pages are already in the same commit, so
        // the scrollHeight is complete and there is no need to wait for the
        // first frame and jump afterwards.
        applyReadPosition();
      } else {
        pageEls.current.delete(n);
      }
    },
    [applyReadPosition, pageEls],
  );

  /**
   * Whether a page is inside the viewport right now. The render queue reads it
   * when it picks the next job: a visible page may start even while the reader
   * is scrolling, every other page waits for the scroll to go quiet.
   */
  const isOnScreen = useCallback((n: number) => visiblePages.current.has(n), [visiblePages]);

  // The top/bottom state only drives the disabled state of the paging
  // buttons: after paging by a step the page number is no longer the border
  // (the last page may still have half a screen left). Every frame of the
  // scrolling only reads the cached scrollTop/Height and the state changes
  // once when a border is crossed; the content height is triggered by the
  // ResizeObserver of the stage.
  // The reading position is stored here as well: 350 ms after the scrolling
  // stopped all pages are measured once (one batched layout read), no
  // geometry is computed per frame.
  useEffect(() => {
    const scroll = scrollRef.current;
    const stage = stageRef.current;
    if (!scroll) return;
    let raf = 0;
    let saveTimer: ReturnType<typeof setTimeout> | null = null;
    const saveNow = () => {
      saveTimer = null;
      if (!stateDir || !positionLoaded.current || !positionApplied.current) return;
      const position = pdfPositionAt(pageMetrics(scroll, pageEls.current), scroll.scrollTop);
      if (position) savePdfReadPosition(stateDir, docKey, position);
    };
    const scheduleSave = () => {
      if (!positionLoaded.current || !positionApplied.current) return;
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(saveNow, 350);
    };
    const sync = () => {
      raf = 0;
      const top = scroll.scrollTop <= 1;
      const bottom = scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 1;
      setAtScrollTop((value) => (value === top ? value : top));
      setAtScrollBottom((value) => (value === bottom ? value : bottom));
      scheduleSave();
    };
    const schedule = () => {
      // The render queue only starts off-screen pages once the scroll is
      // quiet: scrolling must not compete with pdf.js for the frame.
      pdfRenderQueue.noteScroll();
      if (!raf) raf = requestAnimationFrame(sync);
    };
    scroll.addEventListener("scroll", schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(scroll);
    if (stage) observer.observe(stage);
    sync();
    return () => {
      scroll.removeEventListener("scroll", schedule);
      if (raf) cancelAnimationFrame(raf);
      if (saveTimer) clearTimeout(saveTimer);
      observer.disconnect();
    };
  }, [
    doc,
    numPages,
    stateDir,
    docKey,
    scrollRef,
    stageRef,
    pageEls,
    positionLoaded,
    positionApplied,
    setAtScrollTop,
    setAtScrollBottom,
  ]);

  return { registerPage, isOnScreen };
}
