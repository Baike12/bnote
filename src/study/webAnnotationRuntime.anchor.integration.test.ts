/**
 * @vitest-environment-options {"url": "https://example.com/article#section-2"}
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { webAnnotationRuntime } from "./webAnnotationRuntime";
import { locateQuote, normalizeWebAnnotations, textPointAt } from "./webAnnotations";
import { mergeLineRects } from "./pdfAnnotations";
import { normalizePageStep, snapScrollTopToLine } from "./reading";
import { eventKeyName, parseBinding } from "@/commands/keys";

/**
 * A URL that carries a `#anchor` belongs to the page's own link target: the
 * saved reading ratio must not fight it, otherwise following a citation lands
 * somewhere else. The no-anchor restore itself is locked in the lifecycle test.
 */

function start(): void {
  webAnnotationRuntime({
    locateQuote,
    textPointAt,
    mergeLineRects,
    normalizeWebAnnotations,
    normalizePageStep,
    snapScrollTopToLine,
    parseBinding,
    eventKeyName,

    cursorHighlight: "data:image/png;base64,AA==",

    cursorNote: "data:image/png;base64,AA==",
  });
}

beforeEach(() => {
  delete (window as unknown as { __bnoteAnno?: unknown }).__bnoteAnno;
  delete (window as unknown as { __bnoteReader?: unknown }).__bnoteReader;
  document.body.replaceChildren();
  localStorage.clear();
  Object.defineProperty(document.documentElement, "scrollHeight", {
    configurable: true,
    value: 3000,
  });
  Object.defineProperty(document.documentElement, "clientHeight", {
    configurable: true,
    value: 800,
  });
  document.documentElement.scrollTop = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("an anchored URL", () => {
  it("keeps the link anchor's position instead of restoring the saved ratio", () => {
    expect(location.hash).toBe("#section-2");
    localStorage.setItem(
      "bnote:web-position:v1:" + location.href,
      JSON.stringify({ r: 0.5, at: 1 }),
    );

    start();
    vi.runAllTimers();

    expect(document.documentElement.scrollTop).toBe(0);
  });
});
