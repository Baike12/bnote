import { lazy, Suspense, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { type StudyContent } from "@/lib/tauri";
import { getKeymapRevision, subscribeKeymap } from "@/commands/keybindingOverrides";
import { useAppStore } from "@/state/appStore";
import { materialKeyOf, recentMaterials } from "@/study/history";
import { normalizePageStep } from "@/study/reading";
import { formatWebZoom, stepWebZoom } from "@/study/webZoom";
import { isWereadUrl, type WereadRoutePayload } from "@/study/weread";
import { ErrorBoundary } from "../ErrorBoundary";
import { StudyHistoryMenu } from "./StudyHistoryMenu";
import { bindingLabel } from "@/study/previewScript";
import { useStudyLibrary } from "./useStudyLibrary";
import { useStudyPreview } from "./useStudyPreview";
import { useWebAnnotations } from "./useWebAnnotations";

/**
 * Study-mode center column.
 *
 * PDFs are *not* converted: the file is copied into its material folder
 * (`<vault>/.bnote/materials/pdfs/<dir>/`) and shown by the pdf.js reader,
 * so what the user browses is the paper itself. Web
 * pages are still embedded as a native child webview glued to the placeholder
 * — see `agent.rs::show_study_preview` for why it is not an iframe.
 */

/** pdf.js (+worker) is downloaded only when a PDF is really opened, so the app start is not slowed down. */
const PdfViewer = lazy(() => import("./PdfViewer").then((m) => ({ default: m.PdfViewer })));

export function ContentPane() {
  const content = useAppStore((s) => s.studyContent);
  const setStudyContent = useAppStore((s) => s.setStudyContent);
  const studyHistory = useAppStore((s) => s.studyHistory);
  const recordStudyPdf = useAppStore((s) => s.recordStudyPdf);
  const recordStudyUrl = useAppStore((s) => s.recordStudyUrl);
  const renameStudyUrl = useAppStore((s) => s.renameStudyUrl);
  const deleteStudyUrl = useAppStore((s) => s.deleteStudyUrl);
  const recordWereadBook = useAppStore((s) => s.recordWereadBook);
  const vaultPath = useAppStore((s) => s.vaultPath);
  const settings = useAppStore((s) => s.settings);
  const patchSettings = useAppStore((s) => s.patchSettings);
  const showToast = useAppStore((s) => s.showToast);
  const modal = useAppStore((s) => s.modal);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  // When the keybinding override table changes, the new forwarded keys have to be pushed to the in-page runtime.
  const keymapRev = useSyncExternalStore(subscribeKeymap, getKeymapRevision, getKeymapRevision);
  const [historyOpen, setHistoryOpen] = useState(false);
  /**
   * The weread route the webview is actually on. Opening a book from the
   * shelf only changes the SPA route inside the webview, content.url stays
   * the shelf, and the book title in the top bar as well as the history
   * follow this route.
   */
  const [activeWeread, setActiveWeread] = useState<WereadRoutePayload | null>(null);
  const previewUrl = content?.kind === "url" ? content.url : null;
  const materials = useMemo(
    () => recentMaterials(studyHistory, vaultPath),
    [studyHistory, vaultPath],
  );
  // The same identity the list uses: a PDF is its path, a page or book its
  // URL. While a book is open from the shelf, content.url stays the shelf, so
  // the route the page reported is the identity of the book on screen.
  const currentKey =
    content?.kind === "pdf"
      ? materialKeyOf("pdf", content.path)
      : content?.kind === "url"
        ? materialKeyOf(
            "url",
            isWereadUrl(content.url) && activeWeread ? activeWeread.url : content.url,
          )
        : null;
  // The reading region's switch shortcut (study.switch-material) runs outside
  // the React tree. The pane owns `historyOpen`, so the chord only asks for a
  // toggle and every path — chord, title button, row click — meets in this one
  // state.
  useEffect(() => {
    const onSwitch = () => setHistoryOpen((open) => !open);
    window.addEventListener("bnote:study-materials", onSwitch);
    return () => window.removeEventListener("bnote:study-materials", onSwitch);
  }, []);
  /**
   * Study mode is the shape on screen. The pane itself stays mounted while
   * another shape owns the window (parked, see StudyLayout), so the mode — not
   * the mount — is what decides whether the native view may paint.
   */
  const studyOnScreen = useAppStore((s) => s.mode === "study");
  // The assistant taking the middle changes what the paging keys scroll: the
  // in-page runtime has to be told (see the two effects below).
  const mainColumn = useAppStore((s) => s.mainColumn);
  // The canvas is a fullscreen overlay: the native view must not paint above it.
  const canvasOpen = useAppStore((s) => s.drawingSession !== null);

  // When the content changes, "the book the webview is on" is void; until
  // the next route event arrives the top bar falls back to the title of the
  // content itself.
  useEffect(() => {
    setActiveWeread(null);
    useAppStore.getState().setStudyWereadBook(null);
  }, [content]);

  const { previewRef, previewError, webZoom } = useStudyPreview({
    content,
    previewUrl,
    settings,
    sidebarOpen,
    modal,
    canvasOpen,
    historyOpen,
    studyOnScreen,
    mainColumn,
    keymapRev,
  });

  const { webTool, toggleWebTool } = useWebAnnotations({
    content,
    previewUrl,
    translateEnabled: settings.studyTranslate.enabled,
    setActiveWeread,
  });

  const {
    importing,
    dragging,
    urlInput,
    setUrlInput,
    openUrl,
    openPreview,
    pickPdf,
    pickHtml,
    openMaterial,
    deleteHistoryUrl,
    openWereadShelf,
  } = useStudyLibrary({
    setStudyContent,
    recordStudyPdf,
    recordStudyUrl,
    deleteStudyUrl,
    recordWereadBook,
    showToast,
    studyHistory,
    setHistoryOpen,
  });

  return (
    <div
      className={`content-pane${dragging ? " dragging" : ""}`}
      data-key-region="reading"
      tabIndex={-1}
      onDragOver={(e) => e.preventDefault()}
    >
      {/* Study mode has no titlebar, so this row is the window drag region
          (buttons and input fields are unaffected).
          Three columns: left = an empty spacer; middle = the file name (which
          is the materials dropdown); right = the URL input and the PDF.
          The file name only occupies the middle column and the two outer
          columns have the same width, so it is truly centered in the whole
          bar. The left cell stays empty to keep the file name centered; the
          traffic-light clearance is the toolbar's own padding-left while this
          column is leftmost (see .study-layout.agent-focused .content-toolbar). */}
      <div className="content-toolbar" data-tauri-drag-region="deep">
        <div className="content-tool-left" />
        <StudyHistoryMenu
          open={historyOpen}
          onOpenChange={setHistoryOpen}
          title={
            importing
              ? "正在导入 PDF…"
              : content
                ? activeWeread && content.kind === "url" && isWereadUrl(content.url)
                  ? activeWeread.title
                  : content.title
                : "学习模式"
          }
          materials={materials}
          currentKey={currentKey}
          onOpen={openMaterial}
          onRenameUrl={(entry, name) => renameStudyUrl(entry.url, name)}
          onDeleteUrl={(entry) => void deleteHistoryUrl(entry)}
          onOpenShelf={openWereadShelf}
          onImportPdf={() => {
            setHistoryOpen(false);
            void pickPdf();
          }}
        />
        <div className="content-tool-right">
          <input
            className="content-url"
            type="text"
            placeholder="网址或本地 html 路径,回车打开…"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") openUrl();
            }}
          />
          <button
            className="icon-btn pdf-tool-btn"
            title="选择 PDF 文件(存进材料目录)"
            onClick={() => void pickPdf()}
            disabled={importing}
          >
            ＋ PDF
          </button>
          <button
            className="icon-btn pdf-tool-btn"
            title="打开本地 HTML 文件(原地阅读,不导入)"
            onClick={() => void pickHtml()}
          >
            ＋ HTML
          </button>
          {content && (
            <button
              className="icon-btn"
              title="关闭当前内容"
              onClick={() => setStudyContent(null as StudyContent | null)}
            >
              ✕
            </button>
          )}
        </div>
      </div>
      <div className="content-body">
        {!content && !importing && (
          <div className="content-empty">
            <p className="content-empty-title">拖入 PDF 或本地 HTML 直接阅读</p>
            <p className="content-empty-hint">
              PDF 会存进 <code>.bnote/materials/pdfs/</code>,与批注、会话放在一起;HTML
              原地读取,不拷进 vault。
            </p>
            <button className="btn content-pick" onClick={() => void pickPdf()}>
              选择 PDF 文件
            </button>
          </div>
        )}
        {content?.kind === "pdf" && (
          <ErrorBoundary
            resetKey={content.path}
            fallback={(error, reset) => (
              <div className="pdf-fail">
                <p className="content-empty-title">PDF 阅读器加载失败</p>
                <p className="pdf-status-msg">{error.message}</p>
                <button className="btn" onClick={reset}>
                  重试
                </button>
              </div>
            )}
          >
            <Suspense fallback={<div className="pdf-status">正在加载 PDF 阅读器…</div>}>
              <PdfViewer
                path={content.path}
                eyeCare={settings.studyEyeCare}
                onToggleEyeCare={() => patchSettings({ studyEyeCare: !settings.studyEyeCare })}
                pageStep={normalizePageStep(settings.studyPageStep)}
              />
            </Suspense>
          </ErrorBoundary>
        )}
        {content?.kind === "url" && (
          <div className="content-web">
            <div className="content-web-bar">
              <span className="content-web-url" title={content.url}>
                {content.url}
              </span>
              {/* Page zoom: a native child webview has no zoom control of
                  its own, so here is a minimal -/readout/+ set; clicking the
                  readout returns to 100%. */}
              <div className="content-web-zoom" role="group" aria-label="网页缩放">
                <button
                  className="icon-btn content-web-zoom-btn"
                  title={`缩小网页(${bindingLabel("study.web-zoom-out")})`}
                  onClick={() => patchSettings({ studyWebZoom: stepWebZoom(webZoom, -1) })}
                >
                  −
                </button>
                <button
                  className="content-web-zoom-value"
                  title={`当前 ${formatWebZoom(webZoom)},点击回到 100%(${bindingLabel(
                    "study.web-zoom-reset",
                  )})`}
                  onClick={() => patchSettings({ studyWebZoom: 1 })}
                >
                  {formatWebZoom(webZoom)}
                </button>
                <button
                  className="icon-btn content-web-zoom-btn"
                  title={`放大网页(${bindingLabel("study.web-zoom-in")})`}
                  onClick={() => patchSettings({ studyWebZoom: stepWebZoom(webZoom, 1) })}
                >
                  +
                </button>
              </div>
              <button
                className={`icon-btn pdf-tool-btn${webTool === "highlight" ? " active" : ""}`}
                data-pen={webTool === "highlight" ? "highlight" : undefined}
                title={
                  webTool === "highlight"
                    ? "退出批注:网页恢复正常点击/选择"
                    : "高亮批注:在网页里拖选文字,标成亮黄色高亮;点已有高亮可取消"
                }
                onClick={() => toggleWebTool("highlight")}
              >
                ✎ 高亮
              </button>
              <button
                className={`icon-btn pdf-tool-btn${webTool === "note" ? " active" : ""}`}
                data-pen={webTool === "note" ? "note" : undefined}
                title={
                  webTool === "note"
                    ? "退出文字批注:网页恢复正常点击/选择"
                    : "文字批注:在网页里拖选文字,批注卡出现在选区旁;点已有批注卡继续编辑"
                }
                onClick={() => toggleWebTool("note")}
              >
                ✍ 文字
              </button>
              <button
                className="icon-btn"
                title="在独立窗口中打开(中栏里页面显示异常时用)"
                onClick={() => void openPreview(content.url)}
              >
                ↗
              </button>
            </div>
            {/* The native child webview covers this placeholder area, the scrolling and the clicks of the page belong to it. */}
            <div className="content-web-view" ref={previewRef}>
              {previewError && (
                <div className="content-web-fail">
                  <p className="content-empty-title">网页没能显示</p>
                  <p className="content-web-fail-msg">{previewError}</p>
                  <button className="btn" onClick={() => void openPreview(content.url)}>
                    在独立窗口中打开
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export { previewBounds } from "@/study/previewScript";
