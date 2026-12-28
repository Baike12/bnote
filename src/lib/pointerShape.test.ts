import { describe, expect, it } from "vitest";
import { cursorFromFacts, cursorKey, type CursorFacts } from "@/lib/pointerShape";

/**
 * The page's cursor vocabulary. These cases lock the mapping the native layer
 * depends on: every CSS keyword bnote uses resolves to the shape the user
 * expects, `auto` follows the engine's own order, and a `url(...)` cursor keeps
 * its picture, hot spot and fallback.
 */

function facts(overrides: Partial<CursorFacts> = {}): CursorFacts {
  return {
    cursor: "auto",
    base: "http://localhost:1430/",
    link: false,
    editable: false,
    text: false,
    scrollbar: false,
    ...overrides,
  };
}

function shape(value: string, overrides: Partial<CursorFacts> = {}): string {
  const cursor = cursorFromFacts(facts({ cursor: value, ...overrides }));
  return cursor.kind === "shape" ? cursor.shape : `image:${cursor.url}`;
}

describe("cursorFromFacts — keywords", () => {
  it("maps the shapes the app styles with", () => {
    expect(shape("pointer")).toBe("pointer");
    expect(shape("text")).toBe("text");
    expect(shape("vertical-text")).toBe("vertical-text");
    expect(shape("default")).toBe("arrow");
    expect(shape("crosshair")).toBe("crosshair");
    expect(shape("grab")).toBe("grab");
    expect(shape("grabbing")).toBe("grabbing");
    expect(shape("zoom-in")).toBe("zoom-in");
    expect(shape("zoom-out")).toBe("zoom-out");
    expect(shape("col-resize")).toBe("col-resize");
    expect(shape("row-resize")).toBe("row-resize");
    expect(shape("none")).toBe("none");
  });

  it("folds the directional aliases onto the resize axes", () => {
    expect(shape("ew-resize")).toBe("col-resize");
    expect(shape("e-resize")).toBe("col-resize");
    expect(shape("w-resize")).toBe("col-resize");
    expect(shape("ns-resize")).toBe("row-resize");
    expect(shape("n-resize")).toBe("row-resize");
    expect(shape("s-resize")).toBe("row-resize");
    expect(shape("nwse-resize")).toBe("nwse-resize");
    expect(shape("se-resize")).toBe("nwse-resize");
    expect(shape("nw-resize")).toBe("nwse-resize");
    expect(shape("nesw-resize")).toBe("nesw-resize");
    expect(shape("ne-resize")).toBe("nesw-resize");
    expect(shape("sw-resize")).toBe("nesw-resize");
  });

  it("maps the remaining standard keywords", () => {
    expect(shape("context-menu")).toBe("context-menu");
    expect(shape("cell")).toBe("cell");
    expect(shape("help")).toBe("help");
    expect(shape("wait")).toBe("wait");
    expect(shape("progress")).toBe("wait");
    expect(shape("not-allowed")).toBe("not-allowed");
    expect(shape("no-drop")).toBe("not-allowed");
    expect(shape("copy")).toBe("copy");
    expect(shape("alias")).toBe("copy");
    expect(shape("move")).toBe("grab");
    expect(shape("all-scroll")).toBe("grab");
  });

  it("paints the arrow for a value it does not know", () => {
    expect(shape("")).toBe("arrow");
    expect(shape("wobble")).toBe("arrow");
    expect(shape("  POINTER  ")).toBe("pointer");
  });
});

describe("cursorFromFacts — auto", () => {
  it("is an arrow over nothing in particular", () => {
    expect(shape("auto")).toBe("arrow");
  });

  it("is a hand over a link", () => {
    expect(shape("auto", { link: true })).toBe("pointer");
  });

  it("is an I-beam over editable fields and selectable text", () => {
    expect(shape("auto", { editable: true })).toBe("text");
    expect(shape("auto", { text: true })).toBe("text");
  });

  it("keeps the I-beam away from a link inside an editable field", () => {
    // The engine only shows the hand over a link the editor does not own.
    expect(shape("auto", { link: true, editable: true })).toBe("text");
  });

  it("is an arrow over a scrollbar, whatever is under it", () => {
    expect(shape("auto", { scrollbar: true, text: true, editable: true })).toBe("arrow");
  });

  it("does not turn an explicit shape into an arrow on a scrollbar", () => {
    expect(shape("col-resize", { scrollbar: true })).toBe("col-resize");
  });
});

describe("cursorFromFacts — image cursors", () => {
  it("keeps the picture, the hot spot and the fallback", () => {
    const cursor = cursorFromFacts(
      facts({ cursor: 'url("/assets/cursors/highlight.png") 4 6, text' }),
    );
    expect(cursor).toEqual({
      kind: "image",
      url: "http://localhost:1430/assets/cursors/highlight.png",
      hotX: 4,
      hotY: 6,
      fallback: "text",
    });
  });

  it("accepts single quotes and an unquoted url", () => {
    const quoted = cursorFromFacts(facts({ cursor: "url('a.png') 2 2, pointer" }));
    const plain = cursorFromFacts(facts({ cursor: "url(b.png), pointer" }));
    expect(quoted.kind === "image" && quoted.url).toBe("http://localhost:1430/a.png");
    expect(plain.kind === "image" && plain.url).toBe("http://localhost:1430/b.png");
  });

  it("uses the first number as both hot spot axes when only one is given", () => {
    const cursor = cursorFromFacts(facts({ cursor: "url(a.png) 8, text" }));
    expect(cursor.kind === "image" && [cursor.hotX, cursor.hotY]).toEqual([8, 8]);
  });

  it("defaults the hot spot to the top-left corner", () => {
    const cursor = cursorFromFacts(facts({ cursor: "url(a.png), text" }));
    expect(cursor.kind === "image" && [cursor.hotX, cursor.hotY]).toEqual([0, 0]);
  });

  it("falls back to the trailing keyword when the declaration is malformed", () => {
    // No closing parenthesis: there is no picture to fetch, only the keyword.
    expect(shape("url(a.png, text")).toBe("text");
    expect(shape("url(a.png 4 4, pointer")).toBe("pointer");
    expect(shape("url(a.png 4 4, nonsense")).toBe("arrow");
  });

  it("keeps the case of the picture's url", () => {
    // A base64 data URL (how the build inlines the PDF highlight cursor) and a
    // hashed asset path are both case-sensitive: lowercasing the declaration
    // would fetch a picture that decodes to nothing and leave only the keyword.
    const data = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    const inline = cursorFromFacts(facts({ cursor: `url("${data}") 12 12, text` }));
    expect(inline).toEqual({
      kind: "image",
      url: data,
      hotX: 12,
      hotY: 12,
      fallback: "text",
    });
    const hashed = cursorFromFacts(
      facts({ cursor: 'url("/assets/pdf-highlight-B_lzOk4a.png") 12 12, text' }),
    );
    expect(hashed.kind === "image" && hashed.url).toBe(
      "http://localhost:1430/assets/pdf-highlight-B_lzOk4a.png",
    );
  });

  it("still reads a keyword written in another case", () => {
    const cursor = cursorFromFacts(facts({ cursor: "URL(a.png) 2 2, TEXT" }));
    expect(cursor).toEqual({
      kind: "image",
      url: "http://localhost:1430/a.png",
      hotX: 2,
      hotY: 2,
      fallback: "text",
    });
  });

  it("resolves a relative url against the document that declared it", () => {
    const cursor = cursorFromFacts(
      facts({
        cursor: "url(img/a.png) 0 0, auto",
        base: "http://localhost:1430/study/notes.html",
      }),
    );
    expect(cursor.kind === "image" && cursor.url).toBe("http://localhost:1430/study/img/a.png");
  });

  it("keeps a url it cannot resolve as written, so the owner's fetch fails cleanly", () => {
    const cursor = cursorFromFacts(facts({ cursor: "url(http://[::1) 0 0, text", base: "" }));
    expect(cursor.kind).toBe("image");
  });
});

describe("cursorKey", () => {
  it("separates shapes from image cursors and image cursors from each other", () => {
    const pointer = cursorKey({ kind: "shape", shape: "pointer" });
    const image = cursorKey({
      kind: "image",
      url: "http://where/a.png",
      hotX: 1,
      hotY: 2,
      fallback: "text",
    });
    const otherHotSpot = cursorKey({
      kind: "image",
      url: "http://where/a.png",
      hotX: 3,
      hotY: 2,
      fallback: "text",
    });
    expect(new Set([pointer, image, otherHotSpot]).size).toBe(3);
    expect(cursorKey({ kind: "shape", shape: "pointer" })).toBe(pointer);
  });
});
