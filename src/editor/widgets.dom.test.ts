/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from "vitest";
import {
  CalloutEdgeWidget,
  CalloutTitleWidget,
  EscapeCharWidget,
  HiddenLineWidget,
  HrWidget,
  ImageWidget,
  ListBulletWidget,
  MathInlinePreviewWidget,
  MathPreviewWidget,
  MathWidget,
  TaskCheckboxWidget,
} from "./widgets";

/**
 * The DOM face of every live-preview widget.
 *
 * `eq` (locked in widgets.test.ts) decides whether CM6 reuses the element; this
 * file locks what that element must be, because the CSS and the click handlers
 * in livePreview.ts address them by class, role and dataset:
 *
 *  - `cw-math-*` / `md-callout-*` carry the callout face of a block replace
 *    (the line element is gone from the DOM, so the widget is the only place
 *    the background/bar can live) and the `mathFrom` / `calloutFrom` anchors
 *    the click-to-source handlers read;
 *  - a task marker is the accessible checkbox role the mousedown handler finds;
 *  - an image widget walks its candidate list on error and, once every
 *    candidate failed, shows the reference as a hint instead of an empty box.
 */

function classes(el: Element): string[] {
  return [...el.classList];
}

describe("math widgets carry their rendering and click-to-source metadata", () => {
  it("display math is a block wrapper with its source position; inline math is a span", () => {
    const display = new MathWidget("x=1", true, 7).toDOM() as HTMLElement;
    expect(display.tagName).toBe("DIV");
    expect(classes(display)).toEqual(expect.arrayContaining(["cw-math", "cw-math-block"]));
    expect(display.dataset.mathFrom).toBe("7");
    expect(display.innerHTML).toContain("katex-display");

    const inline = new MathWidget("x=1", false, 3).toDOM() as HTMLElement;
    expect(inline.tagName).toBe("SPAN");
    expect(classes(inline)).toEqual(expect.arrayContaining(["cw-math", "cw-math-inline"]));
    expect(inline.dataset.mathFrom).toBe("3");
    expect(inline.innerHTML).not.toContain("katex-display");
  });

  it("a display widget inside a callout carries the block face, with depth capped at d2", () => {
    const merged = new MathWidget("x", true, 0, 2).toDOM() as HTMLElement;
    expect(classes(merged)).toEqual(expect.arrayContaining(["md-callout-line", "d2"]));
    const deeper = new MathWidget("x", true, 0, 9).toDOM() as HTMLElement;
    expect(deeper.classList.contains("d2")).toBe(true);
    expect(deeper.classList.contains("d9")).toBe(false);
  });

  it("an inline widget and a widget without a position add neither the depth class nor the dataset", () => {
    const inline = new MathWidget("x", false, 0, 1).toDOM() as HTMLElement;
    expect(inline.classList.contains("md-callout-line")).toBe(false);
    const anonymous = new MathWidget("x", true).toDOM() as HTMLElement;
    expect(anonymous.dataset.mathFrom).toBeUndefined();
  });

  it("the block preview keeps the callout face; the inline preview is a span", () => {
    const preview = new MathPreviewWidget("y", true, 1).toDOM() as HTMLElement;
    expect(preview.tagName).toBe("DIV");
    expect(classes(preview)).toEqual(
      expect.arrayContaining(["cw-math", "cw-math-preview", "md-callout-line", "d1"]),
    );

    const inline = new MathInlinePreviewWidget("y").toDOM() as HTMLElement;
    expect(inline.tagName).toBe("SPAN");
    expect(classes(inline)).toEqual(expect.arrayContaining(["cw-math", "cw-math-preview-inline"]));
  });
});

describe("callout boundary widgets keep the block face and the source anchor", () => {
  it("the title widget renders the title and remembers the opening marker line", () => {
    const el = new CalloutTitleWidget("定理", 42, 1).toDOM() as HTMLElement;
    expect(el.textContent).toBe("定理");
    expect(el.dataset.calloutFrom).toBe("42");
    expect(classes(el)).toEqual(expect.arrayContaining(["cw-callout-title", "d1"]));
  });

  it("the edge widget distinguishes the opening cap with the open class", () => {
    const open = new CalloutEdgeWidget(true, 5, 0).toDOM() as HTMLElement;
    const close = new CalloutEdgeWidget(false, 5, 0).toDOM() as HTMLElement;
    expect(open.classList.contains("open")).toBe(true);
    expect(close.classList.contains("open")).toBe(false);
    expect(open.dataset.calloutFrom).toBe("5");
    expect(close.dataset.calloutFrom).toBe("5");
  });
});

describe("the marker widgets", () => {
  it("a hidden fence line is a zero-height div, a bullet a span", () => {
    expect((new HiddenLineWidget().toDOM() as HTMLElement).className).toBe("cw-hidden-line");
    expect((new ListBulletWidget().toDOM() as HTMLElement).className).toBe("md-bullet");
  });

  it("the horizontal rule renders the real <hr> and joins the callout face only inside one", () => {
    const plain = new HrWidget().toDOM() as HTMLElement;
    expect(plain.querySelector("hr")).not.toBeNull();
    expect(plain.classList.contains("md-callout-line")).toBe(false);

    const inside = new HrWidget(3).toDOM() as HTMLElement;
    expect(inside.classList.contains("md-callout-line")).toBe(true);
    expect(inside.classList.contains("d2")).toBe(true);
  });

  it("the task marker is the checkbox the click handler toggles", () => {
    const open = new TaskCheckboxWidget(false).toDOM() as HTMLElement;
    expect(open.className).toBe("md-task");
    expect(open.getAttribute("role")).toBe("checkbox");
    expect(open.getAttribute("aria-checked")).toBe("false");

    const done = new TaskCheckboxWidget(true).toDOM() as HTMLElement;
    expect(done.className).toBe("md-task checked");
    expect(done.getAttribute("aria-checked")).toBe("true");
  });

  it("an escape renders the bare character", () => {
    expect((new EscapeCharWidget("*").toDOM() as HTMLElement).textContent).toBe("*");
  });
});

describe("ImageWidget: the candidate list is the fallback order", () => {
  it("the first candidate is loaded and the alt text is kept", () => {
    const wrap = new ImageWidget(["a.png", "b.png"], "alt text", "note/a.png").toDOM();
    const img = wrap.querySelector("img") as HTMLImageElement;
    expect(img.alt).toBe("alt text");
    expect(img.loading).toBe("lazy");
    expect(img.src.endsWith("/a.png")).toBe(true);
    expect(wrap.classList.contains("cw-image-broken")).toBe(false);
  });

  it("each error advances to the next candidate; after the last one the box reports the reference as a hint", () => {
    const wrap = new ImageWidget(["a.png", "b.png"], "alt", "/vault/assets/note/pic.png").toDOM();
    const img = wrap.querySelector("img") as HTMLImageElement;

    img.dispatchEvent(new Event("error"));
    expect(img.src.endsWith("/b.png")).toBe(true);
    expect(wrap.classList.contains("cw-image-broken")).toBe(false);

    img.dispatchEvent(new Event("error"));
    expect(img.style.display).toBe("none");
    expect(wrap.classList.contains("cw-image-broken")).toBe(true);
    expect(wrap.title).toBe("a.png\nb.png");
    // The hint is the file name, not the whole vault path.
    expect((wrap as HTMLElement).dataset.hint).toBe("pic.png");
  });

  it("a drawing embed carries the canvas path the click handler opens", () => {
    const wrap = new ImageWidget(["a.png"], "", "a.png", "/vault/d.excalidraw").toDOM();
    expect((wrap as HTMLElement).dataset.excalidrawPath).toBe("/vault/d.excalidraw");
  });
});
