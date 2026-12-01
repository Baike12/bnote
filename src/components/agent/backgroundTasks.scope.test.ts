import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

/**
 * Gate for the background-task boundary in the session's Rust side.
 *
 * The panel and the model's `TaskOutput` listing must see background tasks
 * only — a foreground command is a supervision job (timeout promotion,
 * process-group kill, cwd tracking) and its result belongs to the tool card
 * that ran it. The registry behavior is unit-tested (`agent/jobs/tests.rs`);
 * what this file pins is that every consumer actually goes through the
 * filtering accessor. A new `jobs.infos(` call site would silently put
 * `mkdir`/`cat` back into the panel.
 */
const source = readFileSync("src-tauri/src/agent/session/background.rs", "utf8");

describe("the session exposes background tasks only", () => {
  it("the panel snapshot and the TaskOutput listing use background_infos", () => {
    expect(source).toContain("self.ctx.jobs.background_infos(512)");
    expect(source).toContain("self.ctx.jobs.background_infos(240)");
    // No consumer left on the unfiltered accessor.
    expect(source).not.toMatch(/self\.ctx\.jobs\.infos\(/);
  });

  it("the observer drops signals of foreground commands", () => {
    // Both arms: the whole-table event and the per-job output delta.
    expect(source.match(/if !session\.job_is_background\(&id\)/g)).toHaveLength(2);
  });

  it("an agent terminal is projected as a background task", () => {
    const terminal = source.slice(source.indexOf('id: format!("t{}", term.id)'));
    expect(terminal.slice(0, terminal.indexOf("});"))).toMatch(/background: true/);
  });
});
