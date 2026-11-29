/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from "vitest";
import { suggestDocs, suggestThemeSpec, withDetail } from "./completionUi";

/**
 * The completion popup's two halves that are pure DOM + data: the docs pane
 * and the placement of the LSP detail. The widget rules are locked for their
 * one invariant — every color is a `--sug-*` token, so the popup follows the
 * app theme (the same discipline theme.test.ts enforces for the sheet).
 */

describe("withDetail", () => {
  it("moves the detail into the docs header when the item documents itself", () => {
    const completion = withDetail({ label: "torch" }, "<module 'torch'>", "a module");
    expect(completion.detail).toBeUndefined();
    expect(completion.docHeader).toBe("<module 'torch'>");
    expect(completion.docs).toBe("a module");
    // CodeMirror shows the pane only for an `info`; the renderer is the reason it exists.
    expect(completion.info).toBe(suggestDocs);
  });

  it("keeps the detail on the row when there is no documentation to show it in", () => {
    const completion = withDetail({ label: "torch" }, "<module 'torch'>", undefined);
    expect(completion).toMatchObject({ label: "torch", detail: "<module 'torch'>" });
    expect(completion.info).toBeUndefined();
    expect(completion.docHeader).toBeUndefined();
  });

  it("leaves an item without detail and documentation untouched", () => {
    const bare = withDetail({ label: "torch" }, undefined, undefined);
    expect(bare).toEqual({ label: "torch" });
    expect(bare.info).toBeUndefined();
  });
});

describe("suggestDocs", () => {
  it("renders the detail as the header and the documentation as the body", () => {
    const { dom } = suggestDocs(
      withDetail({ label: "torch" }, "<module 'torch'>", "The torch package."),
    );
    expect(dom.className).toBe("cm-suggest-docs detail-and-doc");
    const header = dom.querySelector(".cm-suggest-docs-type");
    expect(header?.textContent).toBe("<module 'torch'>");
    expect(header?.getAttribute("title")).toBe("<module 'torch'>");
    expect(dom.querySelector(".cm-suggest-docs-body")?.textContent).toBe("The torch package.");
  });

  it("drops the header without a detail and keeps the docs readable", () => {
    const { dom } = suggestDocs(withDetail({ label: "x" }, undefined, "line one\n  line two"));
    expect(dom.className).toBe("cm-suggest-docs no-type");
    expect(dom.querySelector(".cm-suggest-docs-type")).toBeNull();
    // pre-wrap on the body keeps the indentation of a signature block.
    expect(dom.querySelector(".cm-suggest-docs-body")?.textContent).toBe("line one\n  line two");
  });

  it("renders language-server markup as text, never as HTML", () => {
    const { dom } = suggestDocs(
      withDetail({ label: "x" }, "<T>", "<b>bold</b><script>alert(1)</script>"),
    );
    expect(dom.querySelector("b")).toBeNull();
    expect(dom.querySelector("script")).toBeNull();
    expect(dom.querySelector(".cm-suggest-docs-body")?.textContent).toBe(
      "<b>bold</b><script>alert(1)</script>",
    );
  });
});

describe("the suggest widget rules", () => {
  const rules = Object.values(suggestThemeSpec).flatMap((rule) => Object.values(rule));

  it("every color goes through a token (no literal that would freeze one theme)", () => {
    const bare = rules.filter((value) => /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(/.test(value));
    expect(bare).toEqual([]);
  });

  it("uses the VSCode widget tokens for the surface, the selection and the matched text", () => {
    const surface = suggestThemeSpec[".cm-tooltip.cm-tooltip-autocomplete"];
    expect(surface).toMatchObject({
      background: "var(--sug-bg)",
      border: "1px solid var(--sug-border)",
      borderRadius: "8px",
    });
    expect(
      suggestThemeSpec[".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]"],
    ).toMatchObject({ background: "var(--sug-sel-bg)", color: "var(--sug-sel-fg)" });
    // VSCode bolds and colors the matched characters instead of underlining them.
    expect(
      suggestThemeSpec[".cm-tooltip.cm-tooltip-autocomplete .cm-completionMatchedText"],
    ).toMatchObject({ textDecoration: "none", fontWeight: "700", color: "var(--sug-match)" });
    // The kind icons carry the symbol colors of the palette.
    expect(
      suggestThemeSpec[
        ".cm-tooltip.cm-tooltip-autocomplete .cm-completionIcon-function, .cm-tooltip.cm-tooltip-autocomplete .cm-completionIcon-method, .cm-tooltip.cm-tooltip-autocomplete .cm-completionIcon-constructor"
      ],
    ).toMatchObject({ color: "var(--sug-icon-func)" });
  });
});
