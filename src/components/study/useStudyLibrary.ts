import { useEffect, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { agentApi, type StudyContent } from "@/lib/tauri";
import {
  urlTitle,
  type StudyHistory,
  type StudyMaterial,
  type StudyPdfEntry,
  type StudyUrlEntry,
  type WereadBookEntry,
} from "@/study/history";
import { fileUrlFromPath, normalizeStudyUrl, studyUrlName } from "@/study/webUrl";
import { isWereadUrl, WEREAD_HOME_URL } from "@/study/weread";

/**
 * Opening study material: the drag & drop import, the PDF / HTML pickers, the
 * URL input, the history menu actions, and the delete flow.
 *
 * The hook owns the transient UI state of that flow (importing, dragging, the
 * URL field); the store stays the single writer of the content and the
 * history.
 */
export function useStudyLibrary(args: {
  setStudyContent: (content: StudyContent | null) => void;
  recordStudyPdf: (entry: Omit<StudyPdfEntry, "at">) => void;
  recordStudyUrl: (entry: Omit<StudyUrlEntry, "at">) => void;
  deleteStudyUrl: (url: string) => void;
  recordWereadBook: (entry: Omit<WereadBookEntry, "at">) => void;
  showToast: (message: string) => void;
  studyHistory: StudyHistory;
  setHistoryOpen: (open: boolean) => void;
}) {
  const {
    setStudyContent,
    recordStudyPdf,
    recordStudyUrl,
    deleteStudyUrl,
    recordWereadBook,
    showToast,
    studyHistory,
    setHistoryOpen,
  } = args;
  const [importing, setImporting] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [urlInput, setUrlInput] = useState("");

  // Drag & drop: PDFs are imported into the vault and shown as PDFs; a local
  // HTML file is opened in place.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    try {
      void getCurrentWebview()
        .onDragDropEvent((event) => {
          if (cancelled) return;
          if (event.payload.type === "over") {
            setDragging(true);
          } else if (event.payload.type === "leave") {
            setDragging(false);
          } else if (event.payload.type === "drop") {
            setDragging(false);
            void handleDrop(event.payload.paths);
          }
        })
        .then((off) => {
          unlisten = off;
        });
    } catch {
      // browser harness: no Tauri webview events
    }
    return () => {
      cancelled = true;
      unlisten?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleDrop(paths: string[]) {
    const pdf = paths.find((p) => /\.pdf$/i.test(p));
    if (pdf) {
      await importAndOpen(pdf);
      return;
    }
    // A local page is read where it is: no import, no copy.
    const html = paths.find((p) => /\.html?$/i.test(p));
    if (html) {
      openUrl(fileUrlFromPath(html));
      return;
    }
    showToast("请拖入 PDF 或本地 HTML 文件");
  }

  function openPdf(entry: { path: string; relPath: string; title: string }) {
    setStudyContent({ kind: "pdf", path: entry.path, title: entry.title });
    recordStudyPdf(entry);
  }

  async function importAndOpen(pdfPath: string) {
    setImporting(true);
    try {
      // The original file goes into its own material directory (next to the annotations and the sessions).
      const result = await agentApi.importPdf(pdfPath);
      openPdf({ path: result.pdfPath, relPath: result.relPath, title: result.title });
      showToast(`已收进 vault/${result.relPath}`);
    } catch (e) {
      showToast(`导入 PDF 失败: ${String(e).replace(/^[A-Z_]+:\s*/, "")}`);
    } finally {
      setImporting(false);
    }
  }

  /**
   * Opens (or re-navigates) the standalone preview window through the backend,
   * so a failure is a real error instead of the silent `tauri://error` event
   * the JS `new WebviewWindow(...)` API emits.
   */
  async function openPreview(url: string): Promise<boolean> {
    try {
      await agentApi.openStudyUrl(url);
      return true;
    } catch (e) {
      showToast(`打开网页失败: ${String(e).replace(/^[A-Z_]+:\s*/, "")}`);
      return false;
    }
  }

  function openUrl(raw?: string) {
    const url = normalizeStudyUrl(raw ?? urlInput);
    if (!url) {
      showToast("请输入网址");
      return;
    }
    setUrlInput("");
    // When the content changes, the effect above switches the web preview of
    // the middle column to this address (typing the same URL again reloads
    // it, because the content is a new object).
    // A weread URL does not enter the "web page" history: the reading record
    // comes from the in-page route event, which is where the book title is
    // known; here only the domain would be recorded, which carries no
    // information.
    // The title is the domain (the file name for a local page) unless the user
    // named this page before: a name is theirs to keep, and typing the URL
    // again must not drop it. The record still stores that automatic name as
    // `title` — that field is the fallback, the name is a separate one.
    const derived = studyUrlName(url);
    const known = studyHistory.urls.find((e) => e.url === url);
    const title = isWereadUrl(url) ? "微信读书" : known ? urlTitle(known) : derived;
    setStudyContent({ kind: "url", url, title });
    if (!isWereadUrl(url)) recordStudyUrl({ url, title: derived });
  }

  function openHistoryPdf(entry: StudyPdfEntry) {
    setHistoryOpen(false);
    openPdf(entry);
  }

  function openHistoryUrl(entry: StudyUrlEntry) {
    setHistoryOpen(false);
    setStudyContent({ kind: "url", url: entry.url, title: urlTitle(entry) });
    // A weread URL belongs to the "weread" tab (there may be leftovers in an old configuration): it no longer enters the web page history.
    if (!isWereadUrl(entry.url)) recordStudyUrl({ url: entry.url, title: entry.title });
  }

  function openHistoryBook(entry: WereadBookEntry) {
    setHistoryOpen(false);
    setStudyContent({ kind: "url", url: entry.url, title: entry.title });
    // Reopening an old book has to move it to the top as well; the in-page
    // route event records it once more later, deduplicated by url.
    recordWereadBook({ url: entry.url, title: entry.title });
  }

  /** Open one row of the materials switcher, whatever its kind. */
  function openMaterial(material: StudyMaterial) {
    if (material.kind === "pdf") openHistoryPdf(material);
    else if (material.kind === "url") openHistoryUrl(material);
    else openHistoryBook(material);
  }

  /**
   * Deletes a page from the materials list. The backend owns the material
   * directory (annotations + agent sessions under `.bnote/materials/`), so the
   * files go first and the row is dropped only when that succeeded — a failed
   * delete then leaves a row the user can retry instead of a material nothing
   * points at.
   */
  async function deleteHistoryUrl(entry: StudyUrlEntry) {
    setHistoryOpen(false);
    const title = urlTitle(entry);
    try {
      const removedFiles = await agentApi.materialDelete({
        kind: "url",
        url: entry.url,
        title: entry.title,
      });
      deleteStudyUrl(entry.url);
      // A page that was only opened has no annotations or sessions on disk:
      // saying "in the trash" would point at something that never existed.
      showToast(
        removedFiles
          ? `已删除「${title}」,批注和会话在废纸篓`
          : `已从列表删除「${title}」(没有保存过批注或会话)`,
      );
    } catch (e) {
      showToast(`删除失败: ${String(e).replace(/^[A-Z_]+:\s*/, "")}`);
    }
  }

  /** The shelf, the store and the reading all live behind this one entry, completed by weread's own navigation. */
  function openWereadShelf() {
    setHistoryOpen(false);
    setStudyContent({ kind: "url", url: WEREAD_HOME_URL, title: "微信读书" });
  }

  async function pickPdf() {
    // A real filesystem path: the `<input type="file">` path is a sandbox
    // token in the webview, and the backend needs an actual path.
    try {
      const picked = await openFileDialog({
        multiple: false,
        title: "选择 PDF 文件",
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      const path = typeof picked === "string" ? picked : null;
      if (path) await importAndOpen(path);
    } catch (e) {
      showToast(`选择文件失败: ${String(e)}`);
    }
  }

  /** A local HTML page is opened in place: the reader shows the file itself, nothing is copied into the vault. */
  async function pickHtml() {
    try {
      const picked = await openFileDialog({
        multiple: false,
        title: "选择本地 HTML 文件",
        filters: [{ name: "HTML", extensions: ["html", "htm"] }],
      });
      const path = typeof picked === "string" ? picked : null;
      if (path) openUrl(fileUrlFromPath(path));
    } catch (e) {
      showToast(`选择文件失败: ${String(e)}`);
    }
  }

  return {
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
  };
}
