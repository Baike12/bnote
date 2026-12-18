import type { BoxScenario } from "./runner";
import type { Box } from "./geometry";
import { waitMounted } from "./scenariosHelpers";

/** Right gap (px) between the newest painted candle and its canvas edge; null
 * until the chart has drawn at least one candle. */
function candleRightGapPx(): number | null {
  const host = document.querySelector(".invest-kline-host");
  const canvas = host?.querySelector("canvas");
  if (!(canvas instanceof HTMLCanvasElement)) return null;
  const ctx2d = canvas.getContext("2d");
  if (!ctx2d) return null;
  const { width, height } = canvas;
  const data = ctx2d.getImageData(0, 0, width, height).data;
  let maxX = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const up = Math.abs(r - 239) < 16 && Math.abs(g - 83) < 16 && Math.abs(b - 80) < 16;
      const down = Math.abs(r - 38) < 16 && Math.abs(g - 166) < 16 && Math.abs(b - 154) < 16;
      if ((up || down) && x > maxX) maxX = x;
    }
  }
  return maxX < 0 ? null : width - 1 - maxX;
}

export function investLayout(): BoxScenario {
  return {
    id: "invest-layout",
    title: "invest middle column golden-ratio split and list refresh geometry",
    async run(ctx) {
      const unmount = window.__mountInvestLayout();
      ctx.cleanup(unmount);
      await waitMounted(ctx, [
        ".invest-layout",
        ".invest-market",
        ".invest-kline",
        ".invest-detail",
        '[data-testid="invest-list-refresh"]',
      ]);
      await ctx.waitFor("kline canvas", () => ctx.element(".invest-kline-host canvas"));
      await ctx.waitFor("candles painted", () => {
        const gap = candleRightGapPx();
        return gap !== null && gap <= 8;
      });
      const candleGap = candleRightGapPx();
      ctx.check(
        "newest candle hugs the chart's right edge",
        candleGap !== null && candleGap <= 8,
        `right gap ${candleGap}px`,
      );

      const market = ctx.measure(".invest-market");
      const kline = ctx.measure(".invest-kline");
      const detail = ctx.measure(".invest-detail");
      const splitter = ctx.measure('[data-testid="invest-detail-resizer"]');
      const host = ctx.measure(".invest-kline-host");
      const refresh = ctx.measure('[data-testid="invest-list-refresh"]');
      const search = ctx.measure(".invest-list-search");
      const left = ctx.measure(".invest-left");

      ctx.inside("chart pane inside the market column", kline, market, 1);
      ctx.inside("detail pane inside the market column", detail, market, 1);
      // Default golden ratio: the detail panel owns 61.8% of the middle column
      // below the 38.2% chart (minus the 1px splitter).
      ctx.heightBetween(
        "chart pane holds 38.2% of the middle column",
        kline,
        market.height * 0.382 - 2,
        market.height * 0.382 + 2,
      );
      ctx.heightBetween(
        "detail pane takes the larger 61.8%",
        detail,
        market.height * 0.618 - 2,
        market.height * 0.618 + 2,
      );
      ctx.above("chart pane sits above the detail pane", kline, detail, 1);
      ctx.aligned("chart starts at the column top", kline, market, "top", 1);
      ctx.aligned("chart spans the column left edge", kline, market, "left", 1);
      ctx.aligned("chart spans the column right edge", kline, market, "right", 1);
      ctx.aligned("detail spans the column left edge", detail, market, "left", 1);
      ctx.aligned("detail spans the column right edge", detail, market, "right", 1);
      ctx.aligned("detail sits on the column bottom", detail, market, "bottom", 1);
      // The adjustable split: the divider owns the chart|detail edge and is a
      // reachable hit target between the two panes.
      ctx.visible("detail splitter is a real hit target", splitter, 1, 1);
      ctx.inside("splitter inside the market column", splitter, market, 1);
      ctx.above("chart sits above the splitter", kline, splitter, 0.5);
      ctx.above("splitter sits above the detail panel", splitter, detail, 0.5);
      ctx.hitTest("detail splitter is reachable", '[data-testid="invest-detail-resizer"]');
      // Dragging the splitter up 60px grows the detail panel and shrinks the
      // chart by the same amount, and the committed preference survives.
      const splitterEl = ctx.element('[data-testid="invest-detail-resizer"]') as HTMLElement;
      const grabX = splitter.left + splitter.width / 2;
      const grabY = splitter.top + splitter.height / 2;
      splitterEl.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 7,
          buttons: 1,
          clientX: grabX,
          clientY: grabY,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 7,
          buttons: 1,
          clientX: grabX,
          clientY: grabY - 60,
        }),
      );
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 7,
          clientX: grabX,
          clientY: grabY - 60,
        }),
      );
      const detailAfter = await ctx.waitFor("detail panel grew after the drag", () => {
        const box = ctx.measure(".invest-detail");
        return Math.abs(box.height - (detail.height + 60)) <= 3 ? box : null;
      });
      const klineAfter = ctx.measure(".invest-kline");
      ctx.heightBetween(
        "detail panel grows with the drag",
        detailAfter,
        detail.height + 57,
        detail.height + 63,
      );
      ctx.heightBetween(
        "chart gives up the dragged height",
        klineAfter,
        kline.height - 63,
        kline.height - 57,
      );
      ctx.above("chart stays above the detail after the drag", klineAfter, detailAfter, 1);
      // The chart host fills the chart pane; klinecharts lays the price axis
      // (its own canvas) flush against the pane's right border.
      ctx.inside("chart host inside the chart pane", host, kline, 1);
      ctx.aligned("chart host spans the pane's left edge", host, kline, "left", 1);
      ctx.aligned("chart host reaches the pane's right edge", host, kline, "right", 1);
      const canvases: Box[] = ctx.measureAll(".invest-kline-host canvas");
      ctx.check("chart canvases exist", canvases.length >= 2, `measured ${canvases.length}`);
      const rightmost = canvases.reduce((right, box) => Math.max(right, box.right), 0);
      ctx.check(
        "chart paints to the pane's right border",
        Math.abs(rightmost - kline.right) <= 1,
        `rightmost canvas ends at ${Math.round(rightmost * 100) / 100}px, pane ends at ${Math.round(kline.right * 100) / 100}px`,
      );
      // The list's refresh button lives in the search row and is reachable.
      ctx.visible("list refresh button is a real hit target", refresh, 28, 18);
      ctx.inside("refresh button inside the search row", refresh, search, 1);
      ctx.inside("refresh button inside the left column", refresh, left, 1);
      ctx.hitTest("refresh button is reachable", '[data-testid="invest-list-refresh"]');
    },
  };
}
