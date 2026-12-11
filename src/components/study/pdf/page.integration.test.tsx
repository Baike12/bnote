import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { PdfPage } from "./page";

/**
 * A page's box, its canvas and its annotation marks are one layout: the page
 * width comes from the content column, so a column reorder changes all three.
 * They have to change in a single commit — a frame that paints the new box
 * with the old bitmap at the old scale is the flash the reader used to show.
 */

const host: HTMLDivElement[] = [];
afterEach(() => {
  for (const el of host.splice(0)) el.remove();
});

const RATIO = 1.4142;

function page(width: number) {
  return createElement(PdfPage, {
    doc: {} as PDFDocumentProxy,
    pageNumber: 1,
    width,
    ratio: RATIO,
    crop: null,
    // Inactive: the box is laid out but no pdf.js work is started, so the
    // commit alone is what is under test.
    active: false,
    eyeCare: false,
    tool: null,
    translateEnabled: false,
    annotations: undefined,
    onScreen: () => false,
    onAddHighlight: vi.fn(),
    onRemoveAnnotation: vi.fn(),
    onTranslateSelection: vi.fn(),
    register: vi.fn(),
  });
}

async function mount(width: number) {
  const container = document.createElement("div");
  document.body.append(container);
  host.push(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(page(width));
  });
  return { container, root };
}

function canvasOf(container: HTMLElement): HTMLCanvasElement {
  const canvas = container.querySelector("canvas");
  if (!canvas) throw new Error("no canvas");
  return canvas;
}

describe("the page box and its bitmap size", () => {
  it("change in the same commit as the page width", async () => {
    const { container, root } = await mount(600);
    const canvas = canvasOf(container);
    expect(canvas.style.width).toBe("600px");
    expect(canvas.style.height).toBe(`${Math.round(600 * RATIO)}px`);

    await act(async () => {
      root.render(page(300));
    });
    expect(canvas.style.width).toBe("300px");
    expect(canvas.style.height).toBe(`${Math.round(300 * RATIO)}px`);
  });
});
