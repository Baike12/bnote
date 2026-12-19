import type { ScenarioContext } from "./context";
import type { BoxScenario } from "./runner";

/** Composer footnote: the provider quota badge leads the context ring. */
export function agentMetaFooter(): BoxScenario {
  return {
    id: "agent-meta-footer",
    title: "composer footnote: provider quota before the context ring without overflow",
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
      const quota = ctx.measure(".agent-meta-quota");
      const ctxTrigger = ctx.measure(".agent-ctx-trigger");
      const model = ctx.measure(".agent-meta-model");
      const send = ctx.measure(".agent-send");

      ctx.inside("footnote row inside the composer foot", meta, foot, 1);
      ctx.visible("quota badge visible", quota, 30, 12);
      ctx.heightBetween("quota badge stays on the footnote row height", quota, 12, 22);
      ctx.leftOf("speed leads the footnote", speed, quota, 1);
      ctx.leftOf("quota sits before the context ring", quota, ctxTrigger, 1);
      ctx.disjoint("quota and context ring do not overlap", quota, ctxTrigger);
      ctx.aligned(
        "quota centers vertically with the context ring",
        quota,
        ctxTrigger,
        "centerY",
        1.5,
      );
      ctx.leftOf("context ring stays before the model name", ctxTrigger, model, 1);
      ctx.leftOf("model stays before the send button", model, send, 1);
      ctx.inside("quota inside the footnote bounds", quota, meta, 1);
      ctx.inside("send button inside the footnote bounds", send, meta, 1);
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
