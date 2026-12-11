import {
  useCallback,
  useLayoutEffect,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { useGestureCursor } from "@/components/useGestureCursor";
import { savePdfCrop, type PdfCrop } from "@/study/crop";
import { clampOutlineWidth, saveOutlineWidth } from "@/study/pdfLayout";
import { PAGE_TOP_PAD, contentWidthForRenderedPage } from "@/study/layoutModel";
import { useAppStore } from "@/state/appStore";

/**
 * Crop, zoom and the bookmarks bar width: all three reflow the page size, so
 * each one captures the viewport anchor before the state update.
 */
export function usePdfCropZoomOutline(args: {
  path: string;
  setCrop: Dispatch<SetStateAction<PdfCrop | null>>;
  setZoom: Dispatch<SetStateAction<number>>;
  captureReflowAnchor: () => void;
  minZoom: number;
  maxZoom: number;
  outlineRef: RefObject<HTMLElement | null>;
  viewerRef: RefObject<HTMLDivElement | null>;
  preferredOutlineWidth: RefObject<number>;
  outlineWidth: number;
  setOutlineWidth: Dispatch<SetStateAction<number>>;
  containerWidth: number;
  outlineOpen: boolean;
  outlineCount: number;
}): {
  applyCrop: (next: PdfCrop | null) => void;
  zoomStep: (step: (z: number) => number) => void;
  startOutlineDrag: (event: ReactPointerEvent<HTMLDivElement>) => void;
} {
  const {
    path,
    setCrop,
    setZoom,
    captureReflowAnchor,
    minZoom,
    maxZoom,
    outlineRef,
    viewerRef,
    preferredOutlineWidth,
    outlineWidth,
    setOutlineWidth,
    containerWidth,
    outlineOpen,
    outlineCount,
  } = args;
  const gesture = useGestureCursor();

  const applyCrop = useCallback(
    (next: PdfCrop | null) => {
      setCrop(next);
      savePdfCrop(path, next);
    },
    [path, setCrop],
  );

  /** Zooming is a reflow of the page size: it takes the same path as dragging the column width, the top of the viewport is remembered before the size changes.
   *  The value uses a functional update: two quick clicks (two clicks in the same tick) have to accumulate two steps and must not both start from the stale value of the render. */
  function zoomStep(step: (z: number) => number) {
    captureReflowAnchor();
    setZoom((z) => {
      const next = Math.min(maxZoom, Math.max(minZoom, Math.round(step(z) * 10) / 10));
      return next === z ? z : next;
    });
  }

  // Width of the bookmarks bar: dragging only changes this column, the PDF area of the middle column takes the remaining width and the two outer columns are unaffected.
  // During the drag the value goes into a CSS variable (no setState): the
  // bookmarks may number in the hundreds and re-rendering the whole tree at
  // 60 Hz is not worth it, and a re-render triggered by the ResizeObserver in
  // the middle of the drag would spring the inline width back to its old
  // value.
  function startOutlineDrag(event: ReactPointerEvent<HTMLDivElement>) {
    const aside = outlineRef.current;
    const body = aside?.parentElement;
    const viewer = viewerRef.current;
    if (!aside || !body || !viewer) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = aside.getBoundingClientRect().width;
    const bodyWidth = body.getBoundingClientRect().width;
    const handle = event.currentTarget;
    let latest = Math.round(startWidth);
    handle.classList.add("dragging");
    gesture.begin("col-resize");
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic event / no active pointer
    }
    const onMove = (move: PointerEvent) => {
      latest = clampOutlineWidth(startWidth + move.clientX - startX, bodyWidth);
      viewer.style.setProperty("--pdf-outline-w", `${latest}px`);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      handle.classList.remove("dragging");
      gesture.end();
      preferredOutlineWidth.current = latest;
      setOutlineWidth(latest);
      saveOutlineWidth(latest);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  // When the window or the middle column narrows, the displayed width is clamped back into the range that "leaves a minimum width for the pages"; only the display is clamped, the preference is not written back, so a column that gets wide again returns to the width the user dragged.
  useLayoutEffect(() => {
    const body = outlineRef.current?.parentElement;
    if (!body) return;
    const clamped = clampOutlineWidth(
      preferredOutlineWidth.current,
      body.getBoundingClientRect().width,
    );
    if (clamped !== outlineWidth) setOutlineWidth(clamped);
    // The bookmarks bar has to be clamped once against the current column width right after it expanded or the outline was loaded.
  }, [
    outlineWidth,
    containerWidth,
    outlineOpen,
    outlineCount,
    outlineRef,
    preferredOutlineWidth,
    setOutlineWidth,
  ]);

  return { applyCrop, zoomStep, startOutlineDrag };
}

/**
 * Auto fit: when a PDF is opened, the middle column is set to the width where
 * "one page fits completely".
 */
export function usePdfAutoFit(args: {
  doc: PDFDocumentProxy | null;
  outlineLoaded: boolean;
  ratio: number;
  crop: PdfCrop | null;
  targetWidth: number;
  scrollRef: RefObject<HTMLDivElement | null>;
  viewerRef: RefObject<HTMLDivElement | null>;
  pageEls: RefObject<Map<number, HTMLDivElement>>;
  autoFitPass: RefObject<number>;
  autoFitFrom: RefObject<number>;
  autoFitTarget: RefObject<number | null>;
  minPageWidth: number;
  maxPageWidth: number;
}): void {
  const {
    doc,
    outlineLoaded,
    ratio,
    crop,
    targetWidth,
    scrollRef,
    viewerRef,
    pageEls,
    autoFitPass,
    autoFitFrom,
    autoFitTarget,
    minPageWidth,
    maxPageWidth,
  } = args;

  // When a PDF is opened, the middle column is set to the width where "one
  // page fits completely". It runs once, after the document and the outline
  // are ready: later window resizes do not change the middle column width
  // (that would also change how much can be seen vertically), and a divider
  // the user dragged by hand wins over the fitted value.
  useLayoutEffect(() => {
    // Three passes are enough to converge: the first pass converts the page
    // height difference, the two later ones correct it with the real page
    // height after the reflow (the scrollbar appearing or disappearing
    // changes the real page width, so one measurement is not accurate).
    const MAX_FIT_PASSES = 3;
    if (!doc || !outlineLoaded || autoFitPass.current >= MAX_FIT_PASSES) return;
    // After the previous pass the next one is only measured when the page
    // width really reflowed, so an unrelated dependency cannot rerun it.
    if (autoFitPass.current > 0 && targetWidth === autoFitFrom.current) return;
    const scroll = scrollRef.current;
    const viewer = viewerRef.current;
    const page = pageEls.current.get(1);
    if (!scroll || !viewer || !page) return;
    // The target is derived backwards from the page that was already
    // rendered: the height difference is converted into a width difference,
    // and how many pixels the scrollbar takes does not matter (the real
    // layout is measured).
    const target = contentWidthForRenderedPage({
      contentWidth: viewer.getBoundingClientRect().width,
      pageWidth: targetWidth,
      pageHeight: page.getBoundingClientRect().height,
      availableHeight: scroll.clientHeight - PAGE_TOP_PAD,
      pageRatio: ratio,
      cropHeight: crop?.h ?? 1,
      cropWidth: crop?.w ?? 1,
      minPageWidth,
      maxPageWidth,
    });
    if (target === null) return;
    const store = useAppStore.getState();
    const currentContent = store.settings.studyContentWidth;
    if (autoFitPass.current > 0 && currentContent !== autoFitTarget.current) {
      // The user dragged the middle column by hand after the previous pass: the manual value wins, the correction is dropped.
      autoFitPass.current = MAX_FIT_PASSES;
      return;
    }
    autoFitPass.current += 1;
    autoFitFrom.current = targetWidth;
    if (Math.abs(currentContent - target) >= 2) {
      autoFitTarget.current = target;
      store.patchSettings({ studyContentWidth: target });
    } else {
      // It converged (the page height differs by less than 1 px), done.
      autoFitPass.current = MAX_FIT_PASSES;
    }
  }, [
    doc,
    outlineLoaded,
    ratio,
    crop,
    targetWidth,
    scrollRef,
    viewerRef,
    pageEls,
    autoFitPass,
    autoFitFrom,
    autoFitTarget,
    minPageWidth,
    maxPageWidth,
  ]);
}
