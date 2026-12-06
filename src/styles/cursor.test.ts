import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { readAllCss } from "./cssSource";

const READ_COMPONENT = (path: string): string => fs.readFileSync(path, "utf8");

describe("cursor ownership", () => {
  it("keeps the active annotation button on the selected pen", () => {
    const pdf = READ_COMPONENT("src/components/study/PdfViewer.tsx");
    const content = READ_COMPONENT("src/components/study/ContentPane.tsx");
    const css = readAllCss();

    expect(pdf).toContain('data-pen={tool === "highlight" ? "highlight" : undefined}');
    expect(content).toContain('data-pen={webTool === "highlight" ? "highlight" : undefined}');
    expect(content).toContain('data-pen={webTool === "note" ? "note" : undefined}');
    expect(css).toMatch(/\[data-pen="highlight"\]\s*\{[^}]*pdf-highlight\.png/);
    expect(css).toMatch(/\[data-pen="note"\]\s*\{[^}]*pdf-note\.png/);
  });

  it("uses the annotation pen across the PDF page area", () => {
    const css = readAllCss();
    expect(css).toMatch(
      /\.pdf-viewer\.tool-highlight \.pdf-page-area \*,[\s\S]*?\.pdf-viewer\.tool-highlight \.pdf-page \.textLayer span\s*\{[^}]*pdf-highlight\.png/,
    );
  });

  it("gives the middle column its own cursor, so a divider drag cannot decide the reader", () => {
    const css = readAllCss();
    // The notes column keeps the I-beam through a divider drag only because
    // CodeMirror declares `cursor: text` on `.cm-content`. Nothing covers the
    // reader's toolbar, the gaps between pages or the gutter of a cropped
    // page, so without this declaration the drag lock on `.study-layout`
    // (`cursor: col-resize` while `.dragging`) decides them: the resize cursor
    // stays in the PDF column while the notes and the agent composer change.
    expect(css).toMatch(/\.content-pane\s*\{[^}]*cursor:\s*default/);
  });

  it("uses the editor's own I-beam outside the annotation surface", () => {
    const css = readAllCss();
    expect(css).toMatch(/\.cm-content\s*\{\s*cursor:\s*text;/);
  });

  it("keeps every Mermaid descendant on the zoom cursor", () => {
    const css = readAllCss();
    expect(css).toMatch(
      /\.agent-mermaid\.is-zoomable,\s*\.agent-mermaid\.is-zoomable \*\s*\{\s*cursor:\s*zoom-in\s*!important;/,
    );
  });
});
