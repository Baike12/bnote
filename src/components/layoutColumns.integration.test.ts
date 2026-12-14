import { describe, expect, it } from "vitest";
import { columnsInOrder } from "./layoutColumns";

/**
 * The divider's neighbors are **measured**, never derived from `mainColumn`:
 * the focused arrangement only changes CSS `order`. A column that is mounted
 * but hidden (code mode's folded notes: the editor must survive the fold) has
 * no geometry, so it must not be measured as a neighbor — otherwise it sorts
 * to the left edge and the agent divider grabs the wrong pane.
 */

function host(markup: string): HTMLElement {
  document.body.innerHTML = `<div id="host">${markup}</div>`;
  return document.getElementById("host") as HTMLElement;
}

const at = (left: number) => () => ({ left, top: 0, right: 0, bottom: 0, width: 0, height: 0 });

describe("columnsInOrder", () => {
  it("orders by measured position, not DOM order (CSS order moves panes)", () => {
    const el = host(
      '<div class="study-left"></div><div class="content-pane"></div><div class="study-right"></div>',
    );
    const [left, content, notes] = Array.from(el.children) as HTMLElement[];
    // notes-focused: agent | notes | content.
    left.getBoundingClientRect = at(0) as unknown as () => DOMRect;
    notes.getBoundingClientRect = at(400) as unknown as () => DOMRect;
    content.getBoundingClientRect = at(800) as unknown as () => DOMRect;
    expect(columnsInOrder(el)).toEqual([left, notes, content]);
  });

  it("leaves out a column hidden with CSS", () => {
    const el = host(
      '<div class="study-left"></div><div class="content-pane"></div><div class="study-right" style="display:none"></div>',
    );
    const [left, content] = Array.from(el.children) as HTMLElement[];
    left.getBoundingClientRect = at(0) as unknown as () => DOMRect;
    content.getBoundingClientRect = at(320) as unknown as () => DOMRect;
    expect(columnsInOrder(el)).toEqual([left, content]);
  });
});
