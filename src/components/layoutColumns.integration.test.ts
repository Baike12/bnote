import { afterEach, describe, expect, it } from "vitest";
import { columnsInOrder } from "./layoutColumns";

/**
 * jsdom has no layout: every rect is zero, so the geometry each column would
 * expose is stubbed. The point of the module is that the order follows the
 * rects and not the DOM, so the fixture deliberately disagrees with the DOM
 * order.
 */
function column(className: string, left: number): HTMLDivElement {
  const el = document.createElement("div");
  el.className = className;
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => ({ left, top: 0, right: left + 100, bottom: 400, width: 100, height: 400 }),
  });
  return el;
}

afterEach(() => document.body.replaceChildren());

describe("columnsInOrder", () => {
  it("orders the columns by their rendered position, not by their DOM order", () => {
    const host = document.createElement("div");
    // The notes-focused arrangement's DOM order stays agent, content, notes;
    // the visual order is agent | notes | content.
    const agent = column("study-left", 0);
    const content = column("content-pane", 900);
    const notes = column("study-right", 300);
    host.append(agent, content, notes);
    document.body.append(host);

    expect(columnsInOrder(host).map((el) => el.className)).toEqual([
      "study-left",
      "study-right",
      "content-pane",
    ]);
  });

  it("leaves out the columns the shape does not mount (the parked layout)", () => {
    const host = document.createElement("div");
    host.append(column("content-pane", 0));
    document.body.append(host);

    expect(columnsInOrder(host).map((el) => el.className)).toEqual(["content-pane"]);
  });
});
