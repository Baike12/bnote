import { describe, expect, it } from "vitest";
import type { AgentJobInfo } from "@/lib/tauri";
import {
  applyJobOutput,
  bytesLabel,
  elapsedLabel,
  isRunning,
  jobElapsedMs,
  jobKindLabel,
  jobStatusLabel,
  lastLine,
  visibleJobs,
} from "./jobs";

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
    ...over,
  };
}

describe("visibleJobs", () => {
  it("keeps every running job and only the four newest finished rows", () => {
    const jobs = [
      job({ id: "b1", status: { state: "done", ok: true, code: 0 }, startedAt: 1 }),
      job({ id: "b2", status: { state: "done", ok: false, code: 1 }, startedAt: 2 }),
      job({ id: "b3", status: { state: "done", ok: true, code: 0 }, startedAt: 3 }),
      job({ id: "b4", status: { state: "stopped" }, startedAt: 4 }),
      job({ id: "b5", status: { state: "done", ok: true, code: 0 }, startedAt: 5 }),
      job({ id: "b6", startedAt: 6 }),
      job({ id: "t1", kind: "terminal", startedAt: 7 }),
    ];
    // b1 is the oldest of five finished rows: four stay, and both running
    // jobs are always shown.
    expect(visibleJobs(jobs).map((j) => j.id)).toEqual(["b2", "b3", "b4", "b5", "b6", "t1"]);
  });

  it("counts an interrupted job as finished history, not as work", () => {
    const jobs = [job({ id: "b1", status: { state: "interrupted" } })];
    expect(visibleJobs(jobs).map((j) => j.id)).toEqual(["b1"]);
    expect(visibleJobs(jobs).some(isRunning)).toBe(false);
  });
});

describe("applyJobOutput", () => {
  it("replaces the row's tail and byte count, leaving the other rows alone", () => {
    const jobs = [job({ id: "b1" }), job({ id: "b2", tail: "old" })];
    const next = applyJobOutput(jobs, "b2", "line 1\nline 2\n", 14);
    expect(next[1].tail).toBe("line 1\nline 2\n");
    expect(next[1].totalBytes).toBe(14);
    expect(next[0]).toBe(jobs[0]);
  });

  it("returns the same array when the job is unknown (a stale event)", () => {
    const jobs = [job({ id: "b1" })];
    expect(applyJobOutput(jobs, "b9", "x", 1)).toBe(jobs);
  });
});

describe("labels", () => {
  it("says which state a job is in, including the exit code", () => {
    expect(jobStatusLabel({ state: "running" })).toBe("运行中");
    expect(jobStatusLabel({ state: "done", ok: true, code: 0 })).toBe("完成 · exit 0");
    expect(jobStatusLabel({ state: "done", ok: false, code: 2 })).toBe("失败 · exit 2");
    expect(jobStatusLabel({ state: "stopped" })).toBe("已停止");
    expect(jobStatusLabel({ state: "interrupted" })).toBe("已中断");
  });

  it("names the kind like the tool does", () => {
    expect(jobKindLabel("shell")).toBe("命令");
    expect(jobKindLabel("agent")).toBe("子代理");
    expect(jobKindLabel("terminal")).toBe("终端");
  });

  it("formats elapsed time in seconds, minutes and hours", () => {
    expect(elapsedLabel(0)).toBe("0s");
    expect(elapsedLabel(12_400)).toBe("12s");
    expect(elapsedLabel(65_000)).toBe("1m 5s");
    expect(elapsedLabel(3_725_000)).toBe("1h 2m");
  });

  it("formats byte counts at one decimal", () => {
    expect(bytesLabel(512)).toBe("512 B");
    expect(bytesLabel(1536)).toBe("1.5 KB");
    expect(bytesLabel(3 * 1024 * 1024)).toBe("3.0 MB");
  });

  it("takes the last non-empty line as a row preview", () => {
    expect(lastLine("")).toBe("");
    expect(lastLine("a\n\nb\n\n")).toBe("b");
  });
});

describe("jobElapsedMs", () => {
  it("counts from the start timestamp", () => {
    expect(jobElapsedMs(job({ id: "j1", startedAt: 1_000 }), 4_500)).toBe(3_500);
  });

  it("never reports a negative elapsed time when the clock moved back", () => {
    // A remote clock or a restored session can hand a timestamp in the future;
    // the badge must show 0, not "-3s".
    expect(jobElapsedMs(job({ id: "j1", startedAt: 9_000 }), 1_000)).toBe(0);
  });
});
