// Must be first: pdf.js 6 reads `Iterator.prototype.join` while its module is
// evaluated, and WebKit on macOS 15 has no Iterator global yet.
import "@/study/pdfjsCompat";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type PDFDocumentProxy } from "pdfjs-dist";
import "pdfjs-dist/web/pdf_viewer.css";
import { openPdfDocument, type PdfDocumentSession } from "@/study/pdfDocument";
import { api } from "@/lib/tauri";
import { requestPointerResolve } from "@/lib/pointerOwner";
import { bindingsForCommand, formatBinding } from "@/commands/keys";
import { useAppStore } from "@/state/appStore";
import { registerHighlightSurface } from "@/app/highlightTool";
import { TranslateCard } from "./TranslateCard";
import { loadPdfCrop } from "@/study/crop";
import { loadPdfAnnotations } from "@/study/pdfAnnotations";
import { resetAnnotationHistory } from "@/study/annotationHistory";
import { ensureMaterial, studyDocKey } from "@/study/materials";
import { basePageWidth } from "@/study/layoutModel";
import { loadOutlineWidth } from "@/study/pdfLayout";
import { filterOutline, type PdfOutlineNode } from "@/study/pdfOutline";
import { CropLayer } from "@/components/study/pdf/CropLayer";
import { PdfPage } from "@/components/study/pdf/page";
import { OutlineNodeView, base64ToBytes, resolveOutline } from "@/components/study/pdf/Outline";
import type { PdfTool } from "@/components/study/pdf/types";
import { usePdfAnnotationActions, usePdfAnnotationState } from "./usePdfAnnotations";
import { usePdfTranslationRequest, usePdfTranslationState } from "./usePdfTranslation";
import { usePdfReadingPosition, usePdfReadingPositionState } from "./usePdfReadingPosition";
import { usePdfSnapshotSource, usePdfViewport } from "./usePdfViewport";
import { usePdfCropReflow, usePdfPaging, usePdfPageTurn } from "./usePdfPaging";
import { usePdfAutoFit, usePdfCropZoomOutline } from "./usePdfLayout";

/**
 * Study-mode PDF reader.
 *
 * pdf.js renders pages into canvases in the middle column — the file is shown
 * as a PDF, nothing is converted. Only pages near the viewport get a canvas:
 * an A4 page at 2× DPR is ~11 MB of pixels, so rendering a whole paper at once
 * would both stall the first paint and exhaust GPU memory.
 *
 * The middle column can be dragged narrow, which is the same kind of resize
 * the app already treats as a hot path: page width is debounced before any
 * canvas is re-rendered, and render tasks are cancelled when a page leaves the
 * window or the width changes mid-render.
 */

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3;
const ZOOM_STEP = 0.1;
/** Page width in CSS px is clamped to this range (column can be very narrow). */
const MIN_PAGE_WIDTH = 220;
/** After a crop the full page is scaled up (see basePageWidth), the upper limit is more generous than the column width. */
const MAX_PAGE_WIDTH = 3200;

interface PdfViewerProps {
  /** Absolute path inside the vault. */
  path: string;
  /** Eye-care tint (pale green paper), persisted in settings. */
  eyeCare: boolean;
  onToggleEyeCare: () => void;
  /** Fraction of the visible height scrolled per page turn (0.1-1, default 0.5). */
  pageStep: number;
}

export function PdfViewer({ path, eyeCare, onToggleEyeCare, pageStep }: PdfViewerProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [ratio, setRatio] = useState(1 / 1.414);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [zoom, setZoom] = useState(1);
  /** Width of the scroll viewport (clientWidth, without the vertical scrollbar). */
  const [scrollWidth, setScrollWidth] = useState(0);
  const [outline, setOutline] = useState<PdfOutlineNode[]>([]);
  /** The middle column width is measured once, after the outline is parsed (even when there is none): the horizontal space taken by the bookmarks bar has to be counted into the target width for "exactly one page fits". */
  const [outlineLoaded, setOutlineLoaded] = useState(false);
  /** The bookmarks bar starts collapsed: opening a PDF shows the body first, the outline is opened with the "Bookmarks" button in the toolbar. */
  const [outlineOpen, setOutlineOpen] = useState(false);
  /** The preferred width (persisted); the actually displayed width is clamped once more against the current column width, see the effect below. */
  const preferredOutlineWidth = useRef(loadOutlineWidth());
  const [outlineWidth, setOutlineWidth] = useState(() => preferredOutlineWidth.current);
  const [outlineQuery, setOutlineQuery] = useState("");
  const [currentPage, setCurrentPage] = useState(1);
  /** Whether the scroll area is already at the top or the bottom: since paging scrolls by a step, the availability of the buttons is decided by the scroll position and no longer by "is the current page the first or the last one" (the last page may still have half a screen left). */
  const [atScrollTop, setAtScrollTop] = useState(true);
  const [atScrollBottom, setAtScrollBottom] = useState(false);
  const [activePages, setActivePages] = useState<Set<number>>(() => new Set());
  /** The block of each page that is shown (normalized ratios); null = the whole page. */
  const [crop, setCrop] = useState(() => loadPdfCrop(path));
  /** While cropping, the page temporarily spreads back to the full page, so the cropped away margin can be framed. */
  const [cropping, setCropping] = useState(false);
  const cropShown = cropping ? null : crop;
  /** The current annotation tool: only the highlight is left; null = plain reading. */
  const [tool, setTool] = useState<PdfTool | null>(null);

  // The tool and the crop change the cursor under a pointer that may not move
  // (Esc leaves the highlight, Esc cancels the crop): the pointer owner resolves
  // the CSS under the resting pointer again (see lib/pointerOwner).
  useEffect(() => {
    requestPointerResolve();
  }, [tool, cropping]);

  const {
    annotations,
    setAnnotations,
    annotationsLoaded,
    setAnnotationsLoaded,
    history,
    annotationsRef,
    annotationsEpoch,
    pdfActiveRef,
  } = usePdfAnnotationState();

  const translation = usePdfTranslationState(tool);
  const translateEnabled = translation.translateEnabled;
  const stageRef = useRef<HTMLDivElement>(null);
  const vaultPath = useAppStore((s) => s.vaultPath);
  const stateDir = useAppStore((s) => s.vaultStatePath);
  const docKey = studyDocKey(path, vaultPath, stateDir);
  const { translateCard, closeTranslateCard, requestTranslation } = usePdfTranslationRequest({
    path,
    tool,
    scrollRef,
    translateEnabled: translation.translateEnabled,
    translateCard: translation.translateCard,
    setTranslateCard: translation.setTranslateCard,
    translateSeq: translation.translateSeq,
    toolRef: translation.toolRef,
  });

  /**
   * The material directory of this PDF (`materials/pdfs/<pinyin dir>`): the
   * annotations and the agent session records are stored there. The
   * annotations are not read before it is resolved, so nothing is read from
   * an old path first and then overwritten by a migration.
   */
  const [materialDir, setMaterialDir] = useState<string | null>(null);
  const [materialReady, setMaterialReady] = useState(false);
  /** The page column is the whole scroll viewport: there is no annotation gutter, the PDF is laid out flush with the left edge of the column. */
  const containerWidth = Math.max(0, scrollWidth);

  const pageEls = useRef(new Map<number, HTMLDivElement>());
  const visiblePages = useRef(new Set<number>());
  const activeRef = useRef(new Set<number>());
  const currentPageRef = useRef(1);
  const outlineRef = useRef<HTMLElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  /** Every PDF is auto-fitted only once, later window or column width changes do not change the middle column width again.
   *  It is measured in several passes: changing the width makes the scrollbar appear or disappear, the real page width changes with it, so a single pass is not accurate; at most three passes, and it stops as soon as it converged. */
  const autoFitPass = useRef(0);
  const autoFitFrom = useRef(0);
  /** The middle column width written to the settings in the last pass; it is compared before the next pass and left alone once it was changed by hand. */
  const autoFitTarget = useRef<number | null>(null);

  const {
    positionAnchor,
    positionLoaded,
    positionApplied,
    userScrolled,
    reflowAnchor,
    positionEpoch,
    setPositionEpoch,
  } = usePdfReadingPositionState();

  // The page width is the usable width of the middle column, flush to the
  // edge (no 14 px horizontal padding anymore).
  // After a crop only the cropped block is left: at 100% the visible part
  // has to be flush with the edge, so the full page is scaled up by the crop
  // width instead of letting the crop window shrink in the middle of the
  // column with two grey bars.
  const fitWidth = Math.max(containerWidth, MIN_PAGE_WIDTH);
  const baseWidth = basePageWidth(fitWidth, cropShown?.w ?? 1);
  const minZoom = Math.max(MIN_ZOOM, MIN_PAGE_WIDTH / baseWidth);
  const maxZoom = Math.max(minZoom, Math.min(MAX_ZOOM, MAX_PAGE_WIDTH / baseWidth));
  // Clamp for *display* too: a window resize can push the stored zoom outside
  // the range where it still changes the page width.
  const zoomValue = Math.min(Math.max(zoom, minZoom), maxZoom);
  const targetWidth = useMemo(
    () => Math.round(Math.min(Math.max(baseWidth * zoomValue, MIN_PAGE_WIDTH), MAX_PAGE_WIDTH)),
    [baseWidth, zoomValue],
  );

  // --- load the document ---------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    let session: PdfDocumentSession | null = null;
    setLoading(true);
    setError(null);
    setDoc(null);
    setNumPages(0);
    setOutline([]);
    setOutlineLoaded(false);
    autoFitPass.current = 0;
    autoFitTarget.current = null;
    setCurrentPage(1);
    currentPageRef.current = 1;
    setCrop(loadPdfCrop(path));
    setCropping(false);
    setTool(null);
    resetAnnotationHistory(history);
    setActivePages(new Set());
    activeRef.current = new Set();
    visiblePages.current = new Set();

    void (async () => {
      try {
        const base64 = await api.readFileBase64(path);
        if (cancelled) return;
        const bytes = base64ToBytes(base64);
        const opened = openPdfDocument(bytes);
        session = opened;
        const doc = await opened.task.promise;
        if (cancelled) return;
        const first = await doc.getPage(1);
        const viewport = first.getViewport({ scale: 1 });
        setRatio(viewport.height / viewport.width);
        setNumPages(doc.numPages);
        setDoc(doc);
        setLoading(false);
        const raw = await doc.getOutline().catch(() => null);
        const nodes = await resolveOutline(doc, raw);
        if (!cancelled) {
          setOutline(nodes);
          setOutlineLoaded(true);
        }
      } catch (e) {
        if (!cancelled) {
          setError(String(e).replace(/^[A-Z_]+:\s*/, ""));
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      // The session owns its worker, so this destroy can never reach a
      // document that is still loading.
      if (session) void session.destroy();
    };
  }, [path, history]);

  // --- annotations ---------------------------------------------------------
  // Changing the document clears the annotations first and then reads the
  // annotations of this one; when the read comes back the epoch is
  // compared, and a result that got stale because the user already started
  // annotating (a local edit advanced the epoch) is dropped.
  useEffect(() => {
    const epoch = ++annotationsEpoch.current;
    annotationsRef.current = [];
    setAnnotations([]);
    setTool(null);
    resetAnnotationHistory(history);
    setAnnotationsLoaded(false);
    if (!stateDir) {
      setAnnotationsLoaded(true);
      return;
    }
    if (!materialReady) return;
    void loadPdfAnnotations(stateDir, materialDir)
      .then((list) => {
        if (annotationsEpoch.current !== epoch) return;
        annotationsRef.current = list;
        setAnnotations(list);
      })
      .catch(() => {
        // Not being able to read the annotation file (no annotations yet, a permission problem) does not affect reading.
      })
      .finally(() => {
        if (annotationsEpoch.current === epoch) setAnnotationsLoaded(true);
      });
  }, [
    stateDir,
    docKey,
    history,
    materialReady,
    materialDir,
    annotationsEpoch,
    annotationsRef,
    setAnnotations,
    setAnnotationsLoaded,
    setTool,
  ]);

  // Material directory: it is resolved again for every new PDF (the backend registers it by the vault relative path, so the same file always lands in the same directory).
  useEffect(() => {
    setMaterialDir(null);
    setMaterialReady(false);
    if (!stateDir) {
      setMaterialReady(true);
      return;
    }
    let cancelled = false;
    const title =
      path
        .split("/")
        .pop()
        ?.replace(/\.pdf$/i, "") ?? "";
    void ensureMaterial(stateDir, { kind: "pdf", path, title }).then((info) => {
      if (cancelled) return;
      setMaterialDir(info?.relDir ?? null);
      setMaterialReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [stateDir, path]);

  const { applyReadPosition, captureReflowAnchor } = usePdfReadingPosition({
    scrollRef,
    pageEls,
    docKey,
    stateDir,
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
  });

  const { addHighlight, removeAnnotation, annotationsByPage } = usePdfAnnotationActions({
    annotations,
    stateDir,
    materialDir,
    history,
    annotationsRef,
    annotationsEpoch,
    setAnnotations,
    viewerRef,
    pdfActiveRef,
  });

  usePdfSnapshotSource({ scrollRef, pageEls, annotationsByPage, eyeCare });

  const { registerPage, isOnScreen } = usePdfViewport({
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
  });

  const { goToPage, flipPage } = usePdfPaging({
    numPages,
    pageEls,
    scrollRef,
    userScrolled,
    positionAnchor,
    reflowAnchor,
    pageStep,
    setCurrentPage,
    currentPageRef,
  });

  const { applyCrop, zoomStep, startOutlineDrag } = usePdfCropZoomOutline({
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
    outlineCount: outline.length,
  });

  usePdfAutoFit({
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
    minPageWidth: MIN_PAGE_WIDTH,
    maxPageWidth: MAX_PAGE_WIDTH,
  });

  usePdfCropReflow({ crop, cropping, currentPageRef, goToPage });
  usePdfPageTurn({ cropping, flipPage });

  const filteredOutline = filterOutline(outline, outlineQuery);
  const hasOutline = outline.length > 0;
  const prevKeys = bindingsForCommand("view.page-prev").map(formatBinding).join(" / ");
  const nextKeys = bindingsForCommand("view.page-next").map(formatBinding).join(" / ");

  /** The crop and the annotation are mutually exclusive: the crop layer covers the page, so who owns the click and the drag selection of the annotation has to be unique. */
  function toggleCropping() {
    const next = !cropping;
    setCropping(next);
    if (next) setTool(null);
  }

  const toggleTool = useCallback((next: PdfTool) => {
    setTool((current) => (current === next ? null : next));
    setCropping(false);
  }, []);

  // The global highlight shortcut (⌘Esc) reaches the PDF through this slot
  // while the reader is the focused surface; annotations not loaded yet refuse
  // the switch, the same as the toolbar button.
  useEffect(
    () =>
      registerHighlightSurface("pdf", {
        enabled: () => annotationsLoaded,
        active: () => tool === "highlight",
        toggle: () => toggleTool("highlight"),
      }),
    [annotationsLoaded, toggleTool, tool],
  );

  return (
    <div
      className={`pdf-viewer${eyeCare ? " eye-care" : ""}${tool ? ` tool-${tool}` : ""}`}
      ref={viewerRef}
      style={
        {
          "--pdf-outline-w": `${outlineWidth}px`,
          // After a page turn the old content takes the top 1-step of the viewport and the new content starts at the step from below.
          "--read-old": `${Math.round((1 - pageStep) * 100)}%`,
        } as React.CSSProperties
      }
    >
      <div className="pdf-toolbar">
        {hasOutline && (
          <button
            className={`icon-btn pdf-tool-btn${outlineOpen ? " active" : ""}`}
            title={outlineOpen ? "收起书签" : "展开书签"}
            onClick={() => setOutlineOpen((v) => !v)}
          >
            ☰ 书签
          </button>
        )}
        <span className="spacer" />
        <button
          className="icon-btn pdf-tool-btn"
          title={prevKeys ? `向上翻页(${prevKeys})` : "向上翻页"}
          disabled={atScrollTop}
          onClick={() => flipPage(-1)}
        >
          ‹
        </button>
        <span className="pdf-page-indicator">
          {currentPage} / {numPages || "—"}
        </span>
        <button
          className="icon-btn pdf-tool-btn"
          title={nextKeys ? `向下翻页(${nextKeys})` : "向下翻页"}
          disabled={numPages === 0 || atScrollBottom}
          onClick={() => flipPage(1)}
        >
          ›
        </button>
        <span className="pdf-tool-sep" aria-hidden />
        <button
          className={`icon-btn pdf-tool-btn${tool === "highlight" ? " active" : ""}`}
          data-pdf-tool="highlight"
          title={
            !annotationsLoaded
              ? "正在读取批注…"
              : tool === "highlight"
                ? "退出高亮批注(⌘Esc)"
                : "高亮批注:单击一行或拖选文字,标成亮黄色;点已有高亮可取消"
          }
          disabled={!annotationsLoaded}
          onClick={() => toggleTool("highlight")}
        >
          ✎ 高亮
        </button>
        <span className="pdf-tool-sep" aria-hidden />
        <button
          className="icon-btn pdf-tool-btn"
          title="缩小"
          onClick={() => zoomStep((z) => z - ZOOM_STEP)}
        >
          −
        </button>
        <button
          className="pdf-zoom-label"
          title="点击恢复适合宽度"
          onClick={() => zoomStep(() => 1)}
        >
          {Math.round(zoomValue * 100)}%
        </button>
        <button
          className="icon-btn pdf-tool-btn"
          title="放大"
          onClick={() => zoomStep((z) => z + ZOOM_STEP)}
        >
          ＋
        </button>
        <button
          className={`icon-btn pdf-tool-btn${eyeCare ? " active" : ""}`}
          title={eyeCare ? "关闭护眼模式" : "护眼模式(浅绿纸面)"}
          onClick={onToggleEyeCare}
        >
          🌿
        </button>
        <button
          className={`icon-btn pdf-tool-btn${cropping ? " active" : ""}`}
          title={
            cropping ? "取消框选(Esc)" : "框选显示范围:在页面上拖出一个矩形,所有页都只显示这一块"
          }
          onClick={toggleCropping}
        >
          框选
        </button>
        {crop && !cropping && (
          <button
            className="icon-btn pdf-tool-btn"
            title="恢复整页显示"
            onClick={() => applyCrop(null)}
          >
            整页
          </button>
        )}
      </div>
      <div className="pdf-body">
        {outlineOpen && hasOutline && (
          <>
            <aside className="pdf-outline" ref={outlineRef}>
              <input
                className="pdf-outline-search"
                type="text"
                placeholder="书签查找"
                value={outlineQuery}
                onChange={(e) => setOutlineQuery(e.target.value)}
              />
              <div className="pdf-outline-list">
                {filteredOutline.length === 0 ? (
                  <p className="pdf-outline-empty">没有匹配的书签</p>
                ) : (
                  filteredOutline.map((node, i) => (
                    <OutlineNodeView
                      key={`${i}-${node.title}`}
                      node={node}
                      depth={0}
                      forceOpen={outlineQuery.trim().length > 0}
                      onPick={goToPage}
                    />
                  ))
                )}
              </div>
            </aside>
            <div
              className="pdf-outline-resizer"
              role="separator"
              aria-orientation="vertical"
              aria-label="调整书签栏宽度"
              title="拖动调整书签栏宽度"
              onPointerDown={startOutlineDrag}
            />
          </>
        )}
        <div className="pdf-scroll-wrap">
          <div className="pdf-scroll" ref={scrollRef}>
            <div className="pdf-stage" ref={stageRef}>
              <div className="pdf-page-area">
                {loading && <div className="pdf-status">正在打开 PDF…</div>}
                {error && (
                  <div className="pdf-status pdf-status-fail">
                    <p>PDF 打开失败</p>
                    <p className="pdf-status-msg">{error}</p>
                  </div>
                )}
                {doc && containerWidth > 0 && (
                  <div className="pdf-pages">
                    {Array.from({ length: numPages }, (_, i) => i + 1).map((n) => (
                      <PdfPage
                        key={n}
                        doc={doc}
                        pageNumber={n}
                        width={targetWidth}
                        ratio={ratio}
                        crop={cropShown}
                        active={activePages.has(n)}
                        eyeCare={eyeCare}
                        tool={tool}
                        translateEnabled={translateEnabled}
                        annotations={annotationsByPage.get(n)}
                        onScreen={isOnScreen}
                        onAddHighlight={addHighlight}
                        onRemoveAnnotation={removeAnnotation}
                        onTranslateSelection={requestTranslation}
                        register={registerPage}
                      />
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
          {/* The reading split after a page turn: the old content above is
              dimmed and fades out towards the boundary (no separator line is
              drawn, both ends close with the rounded tip of the shadow).
              The whole layer does not take mouse events, so selecting,
              annotating and links keep working as usual. */}
          <div className="pdf-read-guide" aria-hidden>
            <div className="pdf-read-shade" />
          </div>
          {cropping && (
            <CropLayer
              pageEls={pageEls}
              scrollRef={scrollRef}
              onApply={(next) => {
                setCropping(false);
                // A box that is too small (a single click, a shaky hand) counts as a cancel and keeps the previous range.
                if (next) applyCrop(next);
              }}
              onCancel={() => setCropping(false)}
            />
          )}
        </div>
      </div>
      {translateCard && <TranslateCard state={translateCard} onClose={closeTranslateCard} />}
    </div>
  );
}
