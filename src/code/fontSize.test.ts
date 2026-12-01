import { describe, expect, it } from "vitest";
import { CODE_FONT_DEFAULT, CODE_FONT_MAX, CODE_FONT_MIN, normalizeCodeFontSize } from "./fontSize";

/**
 * The code pane's font size is one persisted number shared by the code editor,
 * the JSON editor and the terminal; a hand-edited config must never put a
 * broken value into a CSS variable or an xterm option.
 */
describe("the code pane font size", () => {
  it("falls back to the default for missing or non-numeric data", () => {
    for (const bad of [undefined, null, "15", Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      expect(normalizeCodeFontSize(bad), String(bad)).toBe(CODE_FONT_DEFAULT);
    }
  });

  it("clamps into the supported range", () => {
    expect(normalizeCodeFontSize(1)).toBe(CODE_FONT_MIN);
    expect(normalizeCodeFontSize(99)).toBe(CODE_FONT_MAX);
  });

  it("snaps to a half pixel, so the slider readout and the persisted value agree", () => {
    expect(normalizeCodeFontSize(13.24)).toBe(13);
    expect(normalizeCodeFontSize(13.26)).toBe(13.5);
  });

  it("is idempotent", () => {
    const once = normalizeCodeFontSize(15.5);
    expect(normalizeCodeFontSize(once)).toBe(once);
  });
});
