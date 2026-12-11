import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { readAllCss } from "./cssSource";

const READ_COMPONENT = (path: string): string => fs.readFileSync(path, "utf8");

describe("cursor ownership", () => {
  it("keeps the PDF page on the selectable I-beam in every mode", () => {
    const pdf = READ_COMPONENT("src/components/study/PdfViewer.tsx");
    const css = readAllCss();

    expect(pdf).not.toContain("data-pen");
    expect(pdf).toContain('data-pdf-tool="highlight"');
    expect(css).toMatch(/\.pdf-page\s*\{[^}]*cursor:\s*text;/);
  });

  it("gives the highlight tool a heavier I-beam with a text fallback", () => {
    const pdf = READ_COMPONENT("src/components/study/PdfViewer.tsx");
    const css = readAllCss();
    const asset = "src/assets/cursors/pdf-highlight.png";

    // The mode class comes from the viewer, and the asset exists: the CSS url
    // is not type-checked, so a missing file would only fail at runtime.
    expect(pdf).toContain("tool-${tool}");
    expect(fs.existsSync(asset)).toBe(true);
    // The two highlight rules are contiguous; the crop layer's crosshair sits
    // far below them.
    const at = css.indexOf("\n.pdf-viewer.tool-highlight .pdf-page-area");
    const block = css.slice(at, at + 700);
    expect(block).toContain('url("../assets/cursors/pdf-highlight.png") 12 12,');
    // A failed image must not fall back to anything but the text cursor.
    expect(block).not.toContain("crosshair");
  });

  it("leaves no pen cursor on the annotation tools", () => {
    const content = READ_COMPONENT("src/components/study/ContentPane.tsx");
    const css = readAllCss();

    expect(content).not.toContain("data-pen");
    expect(css).not.toContain("pdf-note.png");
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
