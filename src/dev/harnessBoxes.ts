import type { BoxReport } from "./box/runner";
import { runBoxScenarios } from "./box/runner";
import { BOX_SCENARIOS } from "./box/scenarios";

declare global {
  interface Window {
    /** Run the box scenarios (optionally filtered by id/title) and return the report. */
    __runBoxChecks: (filter?: string) => Promise<BoxReport>;
    /** The scenario ids registered in this page. */
    __boxScenarios: () => string[];
  }
}

window.__runBoxChecks = (filter) => runBoxScenarios(BOX_SCENARIOS, filter);
window.__boxScenarios = () => BOX_SCENARIOS.map((scenario) => scenario.id);
