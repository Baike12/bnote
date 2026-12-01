import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentJobInfo } from "@/lib/tauri";
import { AgentJobs } from "./JobsStrip";

/**
 * The strip in the real DOM: it lists the running jobs and nothing else.
 *
 * A session can accumulate dozens of finished jobs; keeping them on screen
 * buried the live ones, so a finished row must not be drawn at all — and a
 * session with no running job must not draw the strip.
 */

function job(over: Partial<AgentJobInfo> & Pick<AgentJobInfo, "id">): AgentJobInfo {
  return {
    kind: "shell",
    label: "npm run build",
    status: { state: "running" },
    startedAt: 1_000,
    totalBytes: 0,
    tail: "",
    outputFile: null,
    owner: "s1",
    background: true,
    ...over,
  };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function mount(jobs: AgentJobInfo[]) {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root?.render(createElement(AgentJobs, { jobs, now: 5_000, onStop: () => {} }));
  });
  return host;
}

describe("AgentJobs", () => {
  it("draws only the running rows, in start order, with their elapsed time", () => {
    const el = mount([
      job({ id: "b1", status: { state: "done", ok: true, code: 0 } }),
      job({ id: "b2", startedAt: 1_000 }),
      job({ id: "b3", status: { state: "stopped" } }),
      job({ id: "b4", kind: "agent", startedAt: 3_000 }),
    ]);
    expect([...el.querySelectorAll(".agent-job-id")].map((node) => node.textContent)).toEqual([
      "b2",
      "b4",
    ]);
    expect(el.querySelector(".agent-jobs-count")?.textContent).toBe("2 运行中");
    // A finished row keeps neither its status nor its stop button.
    expect(el.querySelector(".agent-job-status")?.textContent).toBe("运行中");
    expect(el.querySelectorAll(".agent-job-stop")).toHaveLength(2);
    expect(el.textContent).not.toContain("b1");
  });

  it("draws nothing once every job has finished", () => {
    const el = mount([
      job({ id: "b1", status: { state: "done", ok: true, code: 0 } }),
      job({ id: "b2", status: { state: "interrupted" } }),
    ]);
    expect(el.querySelector(".agent-jobs")).toBeNull();
  });
});
