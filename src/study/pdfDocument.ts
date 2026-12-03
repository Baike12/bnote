import { PDFWorker, getDocument, type PDFDocumentLoadingTask } from "pdfjs-dist";
// Our worker entry (not pdf.js's own URL) so the worker global gets the shim.
import PdfWorker from "@/study/pdfWorker?worker";

/**
 * One document, one worker.
 *
 * `getDocument` makes its loading task the owner of the worker it uses
 * (`PDFDocumentLoadingTask.destroy()` destroys it). With a shared
 * `GlobalWorkerOptions.workerPort`, that owner is the app-wide worker: closing
 * one document destroys the port every other document is reading through, and
 * a document opened during that async destroy fails with "PDFWorker.create -
 * the worker is being destroyed". Each document gets its own worker instead,
 * so a destroy only ever ends the document that asked for it.
 */
export interface PdfDocumentSession {
  readonly task: PDFDocumentLoadingTask;
  /** Shut the transport down, then release this document's worker thread. */
  destroy(): Promise<void>;
}

export function openPdfDocument(data: Uint8Array): PdfDocumentSession {
  const port = new PdfWorker();
  const worker = PDFWorker.create({ port });
  const task = getDocument({
    data,
    worker,
    cMapUrl: "/pdfjs-assets/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "/pdfjs-assets/standard_fonts/",
    // pdf.js otherwise asks the canvas for `willReadFrequently: true`, which
    // pins rasterization to the CPU. Every page render is a large fill of
    // pixels, so the accelerated context is the cheaper default.
    enableHWA: true,
  });
  return {
    task,
    destroy: () =>
      task
        .destroy()
        .catch(() => {
          // The transport may already be gone (a failed load); terminating
          // the thread below is the only cleanup left either way.
        })
        .finally(() => port.terminate()),
  };
}
