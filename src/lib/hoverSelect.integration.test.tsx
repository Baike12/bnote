/**
 * @vitest-environment jsdom
 */
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { useHoverSelect } from "./hoverSelect";

/**
 * The hover rule through the real event path: a row hears `pointermove` from
 * the root's delegated listener, and the position of that same event was
 * recorded by the window capture listener.
 */

const hosts: HTMLDivElement[] = [];

// Declares the React act environment so the act() calls below are recognized.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function List(): React.ReactElement {
  const [active, setActive] = useState(0);
  const hover = useHoverSelect(setActive);
  return createElement(
    "ul",
    { "data-active": active },
    [0, 1, 2].map((i) =>
      createElement("li", { key: i, "data-row": i, onPointerMove: () => hover(i) }, `row ${i}`),
    ),
  );
}

async function mount(): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.append(host);
  hosts.push(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(List)));
  return host;
}

function move(host: HTMLDivElement, row: number, x: number, y: number): void {
  const target = host.querySelector(`[data-row="${row}"]`);
  if (!target) throw new Error("row missing");
  act(() => {
    target.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: x, clientY: y }));
  });
}

function active(host: HTMLDivElement): string | null {
  return host.querySelector("ul")?.getAttribute("data-active") ?? null;
}

afterEach(() => {
  for (const host of hosts.splice(0)) host.remove();
});

describe("selecting a row on hover", () => {
  it("ignores the row under a resting pointer and selects once it moves", async () => {
    const host = await mount();
    // The list opened under the pointer: the engine reports row 1 at a
    // position the pointer never moved to.
    move(host, 1, 10, 10);
    expect(active(host)).toBe("0");
    // A real move selects the row it lands on.
    move(host, 1, 40, 10);
    expect(active(host)).toBe("1");
    // Scrolling the list under the resting pointer re-reports the same
    // position on another row: the keyboard's row stays highlighted.
    move(host, 2, 40, 10);
    expect(active(host)).toBe("1");
    // Moving again selects the row under the new position.
    move(host, 2, 40, 44);
    expect(active(host)).toBe("2");
  });
});
