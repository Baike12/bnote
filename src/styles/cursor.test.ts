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
    // The picture is declared once; both mode rules reference the token, so
    // the image, its hot spot and its fallback cannot drift apart.
    const declarations = css.match(/url\("\.\.\/assets\/cursors\/pdf-highlight\.png"\) 12 12,/g);
    expect(declarations).toHaveLength(1);
    expect(css).toMatch(
      /--cursor-highlight:\s*url\("\.\.\/assets\/cursors\/pdf-highlight\.png"\) 12 12,\s*text;/,
    );
    // A failed image must not fall back to anything but the text cursor.
    expect(css).not.toMatch(/--cursor-highlight:[^;]*crosshair/);
    expect(css).toContain("cursor: var(--cursor-highlight)");
  });

  it("gives the agent highlight tool the same heavier I-beam across its reading area", () => {
    const css = readAllCss();
    // The whole transcript scroller, not just the prose blocks: the gaps
    // between rows belong to the tool too (the PDF reader's rule is the same).
    expect(css).toMatch(
      /\.agent-transcript-wrap\.is-highlighting\s+\.agent-scroll\s*\{[^}]*cursor:\s*var\(--cursor-highlight\)/,
    );
    // The active header button keeps the tool's cursor right after the click.
    expect(css).toMatch(
      /\.agent-header\s+\.icon-btn\[data-agent-highlight\]\.is-active\s*\{[^}]*cursor:\s*var\(--cursor-highlight\)/,
    );
  });

  it("leaves no pen cursor on the annotation tools", () => {
    const content = READ_COMPONENT("src/components/study/ContentPane.tsx");
    const css = readAllCss();

    expect(content).not.toContain("data-pen");
    expect(css).not.toContain("pdf-note.png");
  });

  it("leaves no pane-wide cursor of its own", () => {
    const css = readAllCss();
    // A pane must not declare a cursor to defend itself against a drag: the
    // gesture lock owns the whole window while a drag runs, and outside a drag
    // the element under the pointer decides. An ancestor `:has(.dragging)`
    // cursor never worked — the descendants' own declarations win.
    expect(css).not.toMatch(/\.content-pane\s*\{[^}]*cursor:/);
    expect(css).not.toMatch(/\.(study|projects)-layout:has\([^)]*\)\s*\{[^}]*cursor:/);
  });

  it("locks one cursor for the whole window while a gesture runs", () => {
    const css = readAllCss();
    expect(css).toMatch(
      /html\[data-gesture-cursor\][^{]*\{[^}]*cursor:\s*var\(--gesture-cursor[^)]*\)\s*!important/,
    );
    // The id-weight guard makes the lock beat surface modes such as the
    // Mermaid zoom card, which declares !important on every descendant.
    expect(css).toMatch(/html\[data-gesture-cursor\] \*:not\(#/);
    // Selection belongs to the gesture too.
    expect(css).toMatch(/html\[data-gesture-cursor\][^{]*\{[^}]*user-select:\s*none\s*!important/);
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
