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
      const previousSettings = window.__store.getState().settings;
      const previousMainColumns = window.__store.getState().mainColumns;
      ctx.cleanup(() => {
        window.__store.getState().patchSettings({
          investListWidth: previousSettings.investListWidth,
          investAgentWidth: previousSettings.investAgentWidth,
          investContentWidth: previousSettings.investContentWidth,
        });
        window.__store.setState({ mainColumns: previousMainColumns });
      });
      // The scenario asserts the default arrangement; the previous scenario
      // (or the user) may have left the agent in the middle. The write lands
      // in invest's own slot whatever the current mode is.
      window.__store.setState({
        mainColumns: { ...window.__store.getState().mainColumns, invest: "content" },
      });
      const unmount = window.__mountInvestLayout();
      ctx.cleanup(unmount);
      await waitMounted(ctx, [
        ".invest-layout",
        ".invest-list-col",
        ".study-left .agent-header",
        ".invest-center",
        ".study-right",
        ".invest-market",
        ".invest-kline",
        ".invest-detail",
        '[data-testid="invest-list-refresh"]',
        '[data-testid="invest-snapshot-refresh"]',
        '[data-testid="invest-longbridge-sync"]',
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
      const list = ctx.measure(".invest-list-col");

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
      ctx.inside("refresh button inside the left column", refresh, list, 1);
      ctx.hitTest("refresh button is reachable", '[data-testid="invest-list-refresh"]');

      // The center header's two action buttons: the snapshot refresh and the
      // explicit Longbridge sync, side by side and both reachable.
      const snapshotRefresh = ctx.measure('[data-testid="invest-snapshot-refresh"]');
      const longbridgeSync = ctx.measure('[data-testid="invest-longbridge-sync"]');
      const centerHead = ctx.measure(".invest-center-head");
      ctx.visible("snapshot refresh is a real hit target", snapshotRefresh, 28, 18);
      ctx.visible("longbridge sync is a real hit target", longbridgeSync, 28, 18);
      ctx.inside("snapshot refresh inside the center header", snapshotRefresh, centerHead, 1);
      ctx.inside("longbridge sync inside the center header", longbridgeSync, centerHead, 1);
      ctx.leftOf(
        "snapshot refresh sits left of the longbridge sync",
        snapshotRefresh,
        longbridgeSync,
        1,
      );
      ctx.hitTest("snapshot refresh is reachable", '[data-testid="invest-snapshot-refresh"]');
      ctx.hitTest("longbridge sync is reachable", '[data-testid="invest-longbridge-sync"]');

      // Four-column layout: list rail | agent | content | notes, like code
      // mode's projects | agent | content | notes arrangement.
      const layout = ctx.measure(".invest-layout");
      const listResizer = ctx.measure(".resizer-invest-list");
      const agent = ctx.measure(".study-left");
      const agentResizer = ctx.measure(".resizer-agent");
      const content = ctx.measure(".invest-center");
      const contentResizer = ctx.measure(".resizer-content");
      const notes = ctx.measure(".study-right");
      const columns: Array<[string, Box]> = [
        ["list", list],
        ["agent", agent],
        ["content", content],
        ["notes", notes],
      ];
      for (const [name, box] of columns) {
        ctx.visible(`${name} column visible`, box, 100, 200);
        ctx.inside(`${name} column inside layout`, box, layout, 1);
        ctx.inViewport(`${name} column in viewport`, box, 1);
      }
      for (let i = 0; i < columns.length; i += 1) {
        for (let j = i + 1; j < columns.length; j += 1) {
          ctx.disjoint(`${columns[i][0]} vs ${columns[j][0]}`, columns[i][1], columns[j][1]);
        }
      }
      ctx.widthBetween("list rail keeps its default width", list, 238, 242);
      ctx.widthBetween("agent column keeps its default width", agent, 298, 302);
      ctx.widthBetween("content column keeps its default width", content, 558, 562);
      ctx.widthBetween("notes column keeps at least 10%", notes, layout.width * 0.1 - 1);
      ctx.widthBetween("list divider is the zero-width seam", listResizer, 0, 0.5);
      ctx.hitTest("list divider seam is reachable", ".resizer-invest-list");
      ctx.leftOf("list rail is left of the agent", list, agent, 1);
      ctx.leftOf("agent is left of its resizer", agent, agentResizer);
      ctx.leftOf("resizer sits before content", agentResizer, content);
      ctx.leftOf("content is left of its resizer", content, contentResizer);
      ctx.leftOf("notes column follows the resizer", contentResizer, notes);
      ctx.visible("agent resizer visible", agentResizer, 1, 100);
      ctx.visible("content resizer visible", contentResizer, 1, 100);
      ctx.aligned("card columns share the top", agent, content, "top", 1);
      ctx.aligned("card columns share the top with notes", content, notes, "top", 1);
      ctx.aligned("card columns share the bottom", content, notes, "bottom", 1);
      ctx.aligned("list rail sits on the layout left edge", list, layout, "left", 1);
      ctx.aligned("list rail sits on the layout top edge", list, layout, "top", 1);
      const listHead = ctx.measure(".invest-list-head");
      const agentHeader = ctx.measure(".study-left .agent-header");
      const agentHeaderFirst = ctx.measure(".study-left .agent-header > :first-child");
      const viewBtn = ctx.measure(".invest-list-head .invest-view-btn");
      ctx.inside("list header inside the rail", listHead, list, 1);
      ctx.inside("agent header inside the agent column", agentHeader, agent, 1);
      ctx.check(
        "list header controls clear the traffic lights",
        viewBtn.left >= 78,
        `view toggle starts at ${Math.round(viewBtn.left)}px`,
      );
      // The list rail owns the clearance; the agent header must not keep the
      // leftmost-column 78px lead (it sits second).
      const agentLead = agentHeaderFirst.left - agent.left;
      ctx.check(
        "agent header keeps its normal padding",
        agentLead <= 20,
        `first agent header control starts ${Math.round(agentLead)}px from the card edge`,
      );
      ctx.heightBetween("list header height matches the shared head token", listHead, 30, 40);

      // Dragging the list|agent divider grows only the rail; the agent and
      // content columns keep their measured widths.
      const listGrabX = listResizer.left + listResizer.width / 2;
      const listGrabY = listResizer.top + listResizer.height / 2;
      const listResizerEl = ctx.element(".resizer-invest-list") as HTMLElement;
      listResizerEl.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 19,
          buttons: 1,
          clientX: listGrabX,
          clientY: listGrabY,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 19,
          buttons: 1,
          clientX: listGrabX + 40,
          clientY: listGrabY,
        }),
      );
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 19,
          clientX: listGrabX + 40,
          clientY: listGrabY,
        }),
      );
      const listAfter = await ctx.waitFor("list rail grew after the drag", () => {
        const box = ctx.measure(".invest-list-col");
        return Math.abs(box.width - (list.width + 40)) <= 3 ? box : null;
      });
      ctx.widthBetween(
        "list rail grows with the drag",
        listAfter,
        list.width + 37,
        list.width + 43,
      );
      ctx.widthBetween(
        "agent column keeps its width",
        ctx.measure(".study-left"),
        agent.width - 1,
        agent.width + 1,
      );
      ctx.widthBetween(
        "content column keeps its width",
        ctx.measure(".invest-center"),
        content.width - 1,
        content.width + 1,
      );

      // The focused arrangement: working in the assistant moves it into the
      // middle column (list | chart | agent | notes), the same swap study and
      // code do. The list rail and the notes stay put and the panes take the
      // widths of the columns they land in.
      const clickOn = (selector: string) => {
        const el = ctx.element(selector) as HTMLElement;
        el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      };
      clickOn(".agent-panel");
      await ctx.waitFor("agent-focused arrangement", () =>
        document.querySelector(".invest-layout.agent-focused"),
      );
      const listFocused = ctx.measure(".invest-list-col");
      const chartFocused = ctx.measure(".invest-center");
      const agentFocused = ctx.measure(".study-left");
      const notesFocused = ctx.measure(".study-right");
      ctx.leftOf("list rail stays leftmost", listFocused, chartFocused, 1);
      ctx.leftOf("chart moves left of the agent", chartFocused, agentFocused, 1);
      ctx.leftOf("agent stays left of the notes", agentFocused, notesFocused, 1);
      ctx.widthBetween(
        "agent takes the middle column's width",
        agentFocused,
        content.width - 1,
        content.width + 1,
      );
      ctx.widthBetween(
        "chart takes the left column's width",
        chartFocused,
        agent.width - 1,
        agent.width + 1,
      );
      ctx.aligned(
        "chart and agent share the top in agent focus",
        chartFocused,
        agentFocused,
        "top",
        1,
      );
      ctx.hitTest("agent resizer stays reachable in agent focus", ".resizer-agent");
      ctx.hitTest("content resizer stays reachable in agent focus", ".resizer-content");

      // Dragging the chart|agent divider while the agent holds the middle: the
      // widths belong to the columns, so the chart (now the left column) grows
      // with the pointer and the agent gives up the same amount.
      const agentResizerBox = ctx.measure(".resizer-agent");
      const agentResizerEl = ctx.element(".resizer-agent") as HTMLElement;
      const agentGrabX = agentResizerBox.left + agentResizerBox.width / 2;
      const agentGrabY = agentResizerBox.top + agentResizerBox.height / 2;
      agentResizerEl.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 23,
          buttons: 1,
          clientX: agentGrabX,
          clientY: agentGrabY,
        }),
      );
      window.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          pointerId: 23,
          buttons: 1,
          clientX: agentGrabX + 40,
          clientY: agentGrabY,
        }),
      );
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      window.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          pointerId: 23,
          clientX: agentGrabX + 40,
          clientY: agentGrabY,
        }),
      );
      const agentShrunk = await ctx.waitFor("agent gave up the dragged width", () => {
        const box = ctx.measure(".study-left");
        return Math.abs(box.width - (agentFocused.width - 40)) <= 3 ? box : null;
      });
      const chartGrown = ctx.measure(".invest-center");
      ctx.widthBetween(
        "chart (left column) grows by the drag",
        chartGrown,
        chartFocused.width + 37,
        chartFocused.width + 43,
      );
      ctx.widthBetween(
        "agent (middle column) gives up the drag",
        agentShrunk,
        agentFocused.width - 43,
        agentFocused.width - 37,
      );
      ctx.check(
        "agent and chart keep their combined width",
        Math.abs(
          chartGrown.width + agentShrunk.width - (chartFocused.width + agentFocused.width),
        ) <= 2,
        `sum ${chartGrown.width + agentShrunk.width} vs ${chartFocused.width + agentFocused.width}`,
      );

      // Clicking the chart (the content column) puts it back in the middle;
      // the columns keep the widths the drag gave them.
      clickOn(".invest-center-head");
      await ctx.waitFor(
        "default arrangement",
        () => !document.querySelector(".invest-layout.agent-focused"),
      );
      const agentDefault = ctx.measure(".study-left");
      const chartDefault = ctx.measure(".invest-center");
      ctx.leftOf("agent returns to the left of the chart", agentDefault, chartDefault, 1);
      ctx.widthBetween(
        "agent takes the left column's width back",
        agentDefault,
        chartGrown.width - 1,
        chartGrown.width + 1,
      );
      ctx.widthBetween(
        "chart takes the middle column's width back",
        chartDefault,
        agentShrunk.width - 1,
        agentShrunk.width + 1,
      );
    },
  };
}

export function investAccount(): BoxScenario {
  return {
    id: "invest-account",
    title: "invest account view: header controls, asset cards and positions table geometry",
    async run(ctx) {
      const previousSettings = window.__store.getState().settings;
      const previousMainColumns = window.__store.getState().mainColumns;
      ctx.cleanup(() => {
        window.__store.getState().patchSettings({
          investListWidth: previousSettings.investListWidth,
          investAgentWidth: previousSettings.investAgentWidth,
          investContentWidth: previousSettings.investContentWidth,
        });
        window.__store.setState({ mainColumns: previousMainColumns });
      });
      window.__store.setState({
        mainColumns: { ...window.__store.getState().mainColumns, invest: "content" },
      });
      const unmount = window.__mountInvestLayout({
        viewKind: "account",
        account: {
          assets: {
            currency: "USD",
            net_assets: 128450.55,
            total_cash: 2310.2,
            buy_power: 4600,
            max_finance_amount: 0,
            remaining_finance_amount: 0,
            init_margin: 12400,
            maintenance_margin: 8200,
            margin_call: 0,
            risk_level: "1",
            cash_infos: [
              {
                currency: "USD",
                available_cash: 2310.2,
                frozen_cash: 0,
                settling_cash: 0,
                withdraw_cash: 2000,
              },
              {
                currency: "HKD",
                available_cash: 800,
                frozen_cash: 0,
                settling_cash: 0,
                withdraw_cash: 800,
              },
            ],
          },
          positions: [
            {
              market: "us",
              code: "NVDA",
              symbol: "NVDA.US",
              name: "NVIDIA",
              currency: "USD",
              quantity: 120,
              available_quantity: 100,
              cost_price: 101.5,
              price: 141.83,
              prev_close: 140.81,
              market_value: 17019.6,
              pnl: 4839.6,
              pnl_pct: 0.3973,
              today_pnl: 122.4,
            },
            {
              market: "hk",
              code: "700",
              symbol: "700.HK",
              name: "腾讯控股",
              currency: "HKD",
              quantity: 200,
              available_quantity: 200,
              cost_price: 320.4,
              price: 400.2,
              prev_close: 398.1,
              market_value: 80040,
              pnl: 15960,
              pnl_pct: 0.2491,
              today_pnl: 420,
            },
          ],
          fetched_at: 1_798_146_600,
          fetched_at_text: "2026-12-24 21:10:00 UTC",
        },
      });
      ctx.cleanup(unmount);
      await waitMounted(ctx, [
        ".invest-layout",
        ".invest-account",
        ".invest-account-assets",
        ".invest-position-row",
        '[data-testid="invest-account-btn"]',
      ]);

      const listHead = ctx.measure(".invest-list-head");
      const viewBtn = ctx.measure(".invest-list-head .invest-view-btn");
      const accountBtn = ctx.measure('[data-testid="invest-account-btn"]');
      const importBtn = ctx.measure(".invest-list-head .invest-ingest-btn");
      const ingestBtns = ctx.measureAll(".invest-list-head .invest-ingest-btn");
      ctx.visible("account toggle is a real hit target", accountBtn, 20, 16);
      ctx.inside("account toggle inside the list header", accountBtn, listHead, 1);
      ctx.inside("view toggle inside the list header", viewBtn, listHead, 1);
      ctx.inside("import button inside the list header", importBtn, listHead, 1);
      ctx.disjoint("view toggle vs account toggle", viewBtn, accountBtn);
      ctx.disjoint("account toggle vs import", accountBtn, importBtn);
      if (ingestBtns[1]) {
        ctx.disjoint("import vs ingest", ingestBtns[0], ingestBtns[1]);
        ctx.inside("ingest button inside the list header", ingestBtns[1], listHead, 1);
      }
      ctx.hitTest("account toggle is reachable", '[data-testid="invest-account-btn"]');

      const centerContent = ctx.measure(".invest-center-content");
      const pane = ctx.measure(".invest-account");
      const asof = ctx.measure(".invest-account-asof");
      ctx.inside("account pane inside the middle column", pane, centerContent, 1);
      ctx.aligned("account pane fills the middle width", pane, centerContent, "left", 1);
      ctx.inside("as-of line inside the account pane", asof, pane, 1);
      const refresh = ctx.measure('[data-testid="invest-account-refresh"]');
      ctx.visible("account refresh is a real hit target", refresh, 28, 18);
      ctx.inside(
        "account refresh inside the center header",
        refresh,
        ctx.measure(".invest-center-head"),
        1,
      );

      const cards = ctx.measureAll(".invest-account-asset");
      ctx.check("six asset cards render", cards.length === 6, `measured ${cards.length}`);
      const assets = ctx.measure(".invest-account-assets");
      for (const card of cards) ctx.inside("asset card inside the assets grid", card, assets, 1);
      ctx.disjoint("first two asset cards are disjoint", cards[0], cards[1]);
      ctx.disjoint("second and third asset cards are disjoint", cards[1], cards[2]);
      ctx.aligned("first asset row shares the top", cards[0], cards[2], "top", 1);
      ctx.leftOf("asset cards read left to right", cards[0], cards[1], 1);

      const rows = ctx.measureAll("button.invest-position-row");
      ctx.check("two position rows render", rows.length === 2, `measured ${rows.length}`);
      const table = ctx.measure(".invest-account-positions");
      ctx.inside("positions table inside the account pane", table, pane, 1);
      for (const row of rows) ctx.inside("position row inside the table", row, table, 1);
      ctx.check(
        "positions rows stack without overlap",
        rows[1].top >= rows[0].bottom - 0.5,
        `row0 bottom ${Math.round(rows[0].bottom)} vs row1 top ${Math.round(rows[1].top)}`,
      );
      const cellBoxes = ctx.measureAll("button.invest-position-row > span");
      ctx.check(
        "each position row has seven columns",
        cellBoxes.length === 14,
        `measured ${cellBoxes.length} cells for ${rows.length} rows`,
      );
      for (let i = 0; i < 7 && i < cellBoxes.length; i += 1) {
        ctx.inside(`position cell ${i + 1} stays inside its row`, cellBoxes[i], rows[0], 0.5);
      }
      ctx.check(
        "position rows stay inside the pane width",
        rows[0].left >= pane.left - 1 && rows[0].right <= pane.right + 1,
        `row [${Math.round(rows[0].left)}, ${Math.round(rows[0].right)}] vs pane [${Math.round(pane.left)}, ${Math.round(pane.right)}]`,
      );
    },
  };
}
