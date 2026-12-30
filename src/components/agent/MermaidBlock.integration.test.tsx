import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MermaidBlock } from "./MermaidBlock";
import { clearMermaidCache } from "./mermaidCache";

/**
 * The transcript's virtualizer unmounts a turn that leaves the window and
 * rebuilds it when the reader scrolls back. Rendering a diagram again on every
 * remount is the scroll jank this cache removes; these tests keep that
 * contract at the component level (the virtualizer's DOM is the real one, the
 * diagram renderer is the only fake).
 */
const renderMock = vi.hoisted(() =>
  vi.fn(async (id: string, code: string) => ({ svg: `<svg id="${id}">${code}</svg>` })),
);

vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    render: renderMock,
  },
}));

class ImmediateIntersectionObserver {
  constructor(private readonly callback: IntersectionObserverCallback) {}
  observe(target: Element): void {
    this.callback(
      [{ isIntersecting: true, target } as unknown as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    );
  }
  disconnect(): void {}
}

async function mountDiagram(
  code: string,
): Promise<{ host: HTMLDivElement; unmount: () => Promise<void> }> {
  const host = document.createElement("div");
  host.className = "agent-scroll";
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(MermaidBlock, { code }));
  });
  return {
    host,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

describe("MermaidBlock across remounts", () => {
  beforeEach(() => {
    clearMermaidCache();
    renderMock.mockClear();
    vi.stubGlobal("IntersectionObserver", ImmediateIntersectionObserver);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("paints a cached diagram on remount without rendering it again", async () => {
    const first = await mountDiagram("graph TD; A-->B");
    // The render waits for a scroll pause (mermaidQueue); no scroll here, so
    // the idle window is the only delay.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(first.host.querySelector(".agent-mermaid-canvas")).not.toBeNull();
    expect(renderMock).toHaveBeenCalledTimes(1);
    const firstSvg = first.host.querySelector(".agent-mermaid-canvas")?.innerHTML ?? "";
    await first.unmount();

    const second = await mountDiagram("graph TD; A-->B");
    // Painted before paint: the virtualizer rebuilt the unit, the reader must
    // not see the block collapse and re-render.
    expect(second.host.querySelector(".agent-mermaid-canvas")).not.toBeNull();
    expect(renderMock).toHaveBeenCalledTimes(1);

    const secondSvg = second.host.querySelector(".agent-mermaid-canvas")?.innerHTML ?? "";
    expect(secondSvg.replace(/bnote-mermaid-\d+/g, "id")).toBe(
      firstSvg.replace(/bnote-mermaid-\d+/g, "id"),
    );
    await second.unmount();
  });

  it("sizes the inline canvas at the diagram's logical viewBox instead of shrinking it", async () => {
    renderMock.mockImplementationOnce(async (id: string) => ({
      svg: `<svg id="${id}" viewBox="0 0 1018 190"></svg>`,
    }));
    const mounted = await mountDiagram("graph LR; A-->B");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    const canvas = mounted.host.querySelector<HTMLElement>(".agent-mermaid-canvas");
    expect(canvas?.style.width).toBe("1018px");
    expect(canvas?.style.height).toBe("190px");
    await mounted.unmount();
  });

  it("renders no <title> that would pop a native tooltip over the diagram", async () => {
    renderMock.mockImplementationOnce(async (id: string) => ({
      svg:
        `<svg id="${id}" viewBox="0 0 100 100" aria-labelledby="chart-title-${id}">` +
        `<title id="chart-title-${id}">一次请求在引擎里走过的七站与解码回环</title>` +
        `<g></g></svg>`,
    }));
    const mounted = await mountDiagram("graph LR; A-->B");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    const canvas = mounted.host.querySelector(".agent-mermaid-canvas");
    expect(canvas?.querySelector("title")).toBeNull();
    expect(canvas?.querySelector("svg")?.getAttribute("aria-label")).toBe(
      "一次请求在引擎里走过的七站与解码回环",
    );
    await mounted.unmount();
  });
});
