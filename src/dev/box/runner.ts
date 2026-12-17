import { ScenarioContext, type BoxFailure } from "./context";

/**
 * The box scenario runner: drives each scenario inside the real browser
 * renderer, isolates failures/cleanup per scenario and returns a structured
 * report. No assertion stops the run — one broken scenario must not hide the
 * rest of the surface.
 */

export interface BoxScenario {
  id: string;
  title: string;
  run(ctx: ScenarioContext): Promise<void>;
}

export interface ScenarioResult {
  id: string;
  title: string;
  checks: number;
  passed: boolean;
  durationMs: number;
  failures: BoxFailure[];
  error?: string;
}

export interface BoxReport {
  viewport: { width: number; height: number };
  passed: boolean;
  checks: number;
  results: ScenarioResult[];
}

function clearFixtures(): void {
  // Unmount hooks own their hosts; anything left over is a leaked fixture and
  // must not overlap the next scenario's viewport.
  for (const el of [...document.body.children]) {
    if (el instanceof HTMLElement && el.id !== "editor-host" && el.tagName !== "SCRIPT")
      el.remove();
  }
}

export async function runBoxScenarios(
  scenarios: readonly BoxScenario[],
  filter?: string,
): Promise<BoxReport> {
  const selected = filter
    ? scenarios.filter(
        (scenario) => scenario.id.includes(filter) || scenario.title.includes(filter),
      )
    : scenarios;
  const results: ScenarioResult[] = [];
  for (const scenario of selected) {
    const ctx = new ScenarioContext();
    const started = performance.now();
    let error: string | undefined;
    try {
      await scenario.run(ctx);
    } catch (caught) {
      error = caught instanceof Error ? `${caught.message}\n${caught.stack ?? ""}` : String(caught);
    }
    await ctx.dispose();
    clearFixtures();
    results.push({
      id: scenario.id,
      title: scenario.title,
      checks: ctx.checks,
      passed: error === undefined && ctx.failures.length === 0,
      durationMs: Math.round(performance.now() - started),
      failures: ctx.failures,
      error,
    });
  }
  const checks = results.reduce((sum, result) => sum + result.checks, 0);
  return {
    viewport: { width: window.innerWidth, height: window.innerHeight },
    passed: results.every((result) => result.passed),
    checks,
    results,
  };
}
