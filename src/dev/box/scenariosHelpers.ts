import type { ScenarioContext } from "./context";

/** The scenario context's element lookup, narrowed for the harness host divs. */
export function quiet(ctx: ScenarioContext, selector: string): HTMLDivElement | null {
  return ctx.element(selector) as HTMLDivElement | null;
}

/** Wait until every selector in the list is mounted. */
export async function waitMounted(ctx: ScenarioContext, selectors: string[]): Promise<void> {
  for (const selector of selectors) {
    await ctx.waitFor(`mount ${selector}`, () => ctx.element(selector));
  }
}
