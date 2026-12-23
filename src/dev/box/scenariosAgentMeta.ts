import type { ScenarioContext } from "./context";
import type { BoxScenario } from "./runner";
import type { Box } from "./geometry";

/** Composer footnote: the context ring sits between the occupancy and the quota badge. */
export function agentMetaFooter(): BoxScenario {
  return {
    id: "agent-meta-footer",
    title: "composer footnote: context ring before the quota badge without overflow",
    async run(ctx: ScenarioContext) {
      const unmount = window.__mountAgentMeta({
        width: 420,
        quota: {
          providerId: "provider-2",
          providerName: "MiniMax",
          remainingPercent: 62.5,
          windows: [
            { label: "5 小时额度", remainingPercent: 80 },
            { label: "本周额度", remainingPercent: 62.5 },
          ],
        },
      });
      ctx.cleanup(unmount);
      for (const selector of ["#agent-meta-host", ".agent-composer-foot", ".agent-meta-quota"]) {
        await ctx.waitFor(`mount ${selector}`, () => ctx.element(selector));
      }

      const foot = ctx.measure(".agent-composer-foot");
      const meta = ctx.measure(".agent-meta");
      const speed = ctx.measure(".agent-meta-speed");
      const tokens = ctx.measure(".agent-meta-ctx");
      const quota = ctx.measure(".agent-meta-quota");
      const ctxTrigger = ctx.measure(".agent-ctx-trigger");
      const model = ctx.measure(".agent-meta-model");
      const send = ctx.measure(".agent-send");

      ctx.inside("footnote row inside the composer foot", meta, foot, 1);
      ctx.visible("quota badge visible", quota, 30, 12);
      ctx.heightBetween("quota badge stays on the footnote row height", quota, 12, 22);
      ctx.leftOf("speed leads the footnote", speed, tokens, 1);
      ctx.leftOf("context occupancy sits before the ring", tokens, ctxTrigger, 1);
      ctx.leftOf("context ring sits before the quota badge", ctxTrigger, quota, 1);
      ctx.disjoint("context ring and quota badge do not overlap", ctxTrigger, quota);
      ctx.aligned(
        "quota centers vertically with the context ring",
        quota,
        ctxTrigger,
        "centerY",
        1.5,
      );
      ctx.leftOf("quota stays before the model name", quota, model, 1);
      ctx.leftOf("model stays before the send button", model, send, 1);
      ctx.inside("quota inside the footnote bounds", quota, meta, 1);
      ctx.inside("send button inside the footnote bounds", send, meta, 1);
    },
  };
}

/**
 * Narrow footnote: entries that do not fit collapse left to right behind a
 * "…" trigger; the trigger opens them, and widening restores all of them.
 */
export function agentMetaCollapse(): BoxScenario {
  return {
    id: "agent-meta-collapse",
    title: "composer footnote collapses from the left into an overflow panel",
    async run(ctx: ScenarioContext) {
      const unmount = window.__mountAgentMeta({
        width: 250,
        quota: {
          providerId: "provider-2",
          providerName: "MiniMax",
          remainingPercent: 62.5,
          windows: [{ label: "本周额度", remainingPercent: 62.5 }],
        },
      });
      ctx.cleanup(unmount);
      await ctx.waitFor("footnote mounted", () => ctx.element(".agent-meta"));
      await ctx.waitFor(
        "narrow footnote collapses a prefix",
        () => ctx.computed(".agent-meta-more", "visibility") === "visible",
      );

      // The composer footnote sits at the bottom of the panel in the app; the
      // panel opens upward, so the fixture lives in the lower half of the page.
      const host = ctx.element("#agent-meta-host");
      if (!host) throw new Error("meta host missing");
      host.style.top = "600px";

      const order = ["speed", "tokens", "context", "quota", "model"];
      const keysOf = (selector: string) =>
        ctx.elements(selector).map((el) => el.getAttribute("data-meta-key") ?? "");
      const popKeys = keysOf(".agent-meta-more-pop .agent-meta-item");
      const rowKeys = keysOf(".agent-meta > .agent-meta-item");
      const collapsed = popKeys.length;
      ctx.check("a non-empty prefix collapses", collapsed > 0, `collapsed ${collapsed}`);
      ctx.check(
        "collapsed entries are the leftmost prefix",
        popKeys.join(",") === order.slice(0, collapsed).join(","),
        `collapsed ${popKeys.join(",")}, expected ${order.slice(0, collapsed).join(",")}`,
      );
      ctx.check(
        "visible entries are the remaining suffix",
        rowKeys.join(",") === order.slice(collapsed).join(","),
        `visible ${rowKeys.join(",")}, expected ${order.slice(collapsed).join(",")}`,
      );
      ctx.check(
        "the overflow panel starts closed",
        ctx.computed(".agent-meta-more-pop", "visibility") === "hidden",
      );

      const meta = ctx.measure(".agent-meta");
      const rowBoxes: Array<[string, Box]> = rowKeys.map((key) => [
        key,
        ctx.measure(`.agent-meta > [data-meta-key="${key}"]`),
      ]);
      rowBoxes.push(["overflow", ctx.measure(".agent-meta-more-btn")]);
      rowBoxes.push(["send", ctx.measure(".agent-send")]);
      for (const [name, box] of rowBoxes) {
        ctx.visible(`${name} visible in the footnote row`, box, 8, 8);
        ctx.inside(`${name} stays inside the footnote row`, box, meta, 1);
      }
      for (let i = 1; i < rowBoxes.length; i += 1) {
        ctx.leftOf(
          `${rowBoxes[i - 1][0]} left of ${rowBoxes[i][0]}`,
          rowBoxes[i - 1][1],
          rowBoxes[i][1],
          1,
        );
        ctx.disjoint(
          `${rowBoxes[i - 1][0]} and ${rowBoxes[i][0]} disjoint`,
          rowBoxes[i - 1][1],
          rowBoxes[i][1],
        );
      }

      const trigger = ctx.element(".agent-meta-more-btn") as HTMLButtonElement | null;
      if (!trigger) throw new Error("overflow trigger missing");
      trigger.click();
      await ctx.waitFor(
        "overflow panel opens",
        () => ctx.computed(".agent-meta-more-pop", "visibility") === "visible",
      );
      const pop = ctx.measure(".agent-meta-more-pop");
      ctx.visible("overflow panel visible", pop, 40, 16);
      ctx.above("overflow panel opens above the row", pop, meta, 1);
      ctx.inViewport("overflow panel inside viewport", pop, 1);
      for (const key of popKeys) {
        const box = ctx.measure(`.agent-meta-more-pop [data-meta-key="${key}"]`);
        ctx.visible(`collapsed ${key} visible in the panel`, box, 8, 8);
        ctx.inside(`collapsed ${key} inside the panel`, box, pop, 1);
      }

      host.style.width = "760px";
      await ctx.waitFor(
        "widening restores every entry",
        () => ctx.element(".agent-meta-more")?.getAttribute("data-collapsed") === "false",
      );
      ctx.check(
        "overflow panel closes after widening",
        ctx.element(".agent-meta-more-pop") === null,
      );
      ctx.check(
        "overflow trigger hides when everything fits",
        ctx.computed(".agent-meta-more", "visibility") === "hidden",
      );
      const wideMeta = ctx.measure(".agent-meta");
      const wideKeys = keysOf(".agent-meta > .agent-meta-item");
      ctx.check(
        "all entries return to the row in order",
        wideKeys.join(",") === order.join(","),
        `row ${wideKeys.join(",")}`,
      );
      let previous: Box | null = null;
      for (const key of order) {
        const box = ctx.measure(`.agent-meta > [data-meta-key="${key}"]`);
        ctx.inside(`restored ${key} inside the row`, box, wideMeta, 1);
        ctx.visible(`restored ${key} visible`, box, 8, 8);
        if (previous) {
          ctx.leftOf(`${key} follows the previous entry`, previous, box, 1);
          ctx.disjoint(`${key} disjoint from the previous entry`, previous, box);
        }
        previous = box;
      }
    },
  };
}

/** Per-request cache list: the flyout opens to the right of the context card. */
export function agentCacheRequests(): BoxScenario {
  return {
    id: "agent-cache-requests",
    title: "composer context card: per-request cache list opens right of the card",
    async run(ctx: ScenarioContext) {
      const unmount = window.__mountAgentMeta({
        width: 700,
        usageRequests: [
          { at: 10, model: "deepseek-v4.1-flash", input: 1_000, cacheRead: 0 },
          { at: 20, model: "deepseek-v4.1-flash", input: 2_000, cacheRead: 1_500 },
        ],
      });
      ctx.cleanup(unmount);
      await ctx.waitFor("mount context ring", () => ctx.element(".agent-ctx-trigger"));
      ctx.element(".agent-ctx-trigger")!.click();
      await ctx.waitFor("context card", () => ctx.element(".agent-ctx-pop"));
      ctx.element(".agent-ctx-cache-toggle")!.click();
      await ctx.waitFor("per-request cache list", () => ctx.element(".agent-ctx-requests"));

      const card = ctx.measure(".agent-ctx-pop");
      const list = ctx.measure(".agent-ctx-requests");
      const rows = ctx.elements(".agent-ctx-reqs li");
      ctx.visible("per-request list visible", list, 200, 60);
      ctx.leftOf("list opens right of the context card", card, list, 1);
      ctx.gapAtLeast("space between card and list", card, list, "x", 4);
      ctx.disjoint("card and list do not overlap", card, list);
      ctx.aligned("list bottom aligns with the card bottom", list, card, "bottom", 1.5);
      ctx.check("newest request listed first", rows.length === 2);
      for (const row of ctx.elements(".agent-ctx-reqs li")) {
        const box = ctx.measure(".agent-ctx-req-model", row);
        ctx.visible("request row shows its model", box, 20, 6);
      }
    },
  };
}
