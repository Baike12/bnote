import { afterEach, describe, expect, it, vi } from "vitest";

const osMock = vi.hoisted(() => ({
  loadavg: vi.fn(() => [0.5, 0.4, 0.3]),
  cpus: vi.fn(() => new Array(8).fill({})),
}));

vi.mock("node:os", () => ({ default: osMock }));

import {
  currentLoadVerdict,
  loadVerdict,
  perfRequired,
  PERF_LOAD_CEILING,
  skipNotice,
} from "./loadGate";

describe("perf load gate", () => {
  it("treats an idle machine as fit", () => {
    expect(loadVerdict(0.4, 10).fit).toBe(true);
  });

  it("rejects a machine loaded beyond the ceiling", () => {
    const verdict = loadVerdict(11, 12);
    expect(verdict.fit).toBe(false);
    expect(verdict.limit).toBe(9);
  });

  it("keeps a two-task floor on small machines", () => {
    // 4 cpus × 0.75 = 3, so the floor only binds at 1–2 cpus.
    expect(loadVerdict(1, 2).limit).toBe(2);
    expect(loadVerdict(1, 2).fit).toBe(true);
    expect(loadVerdict(2, 2).fit).toBe(false);
  });

  it("puts the ceiling strictly below one task per core", () => {
    expect(PERF_LOAD_CEILING).toBeLessThan(1);
  });

  it("names the load, the limit and the rerun command when skipping", () => {
    expect(skipNotice(loadVerdict(0.4, 10))).toBeNull();
    const notice = skipNotice(loadVerdict(11, 12));
    expect(notice).toContain("11.00");
    expect(notice).toContain("≥ 9 limit");
    expect(notice).toContain("12 cpus");
    expect(notice).toContain("pnpm test:perf");
  });

  it("the boundary is strict: at the limit the machine is unfit, just below it is fit", () => {
    // 12 cpus → 9; a loaded machine exactly at the limit must not measure.
    expect(loadVerdict(8.99, 12)).toMatchObject({ fit: true, limit: 9 });
    expect(loadVerdict(9, 12)).toMatchObject({ fit: false, limit: 9 });
  });
});

describe("the current machine and the CI requirement", () => {
  afterEach(() => {
    delete process.env.BNOTE_PERF_REQUIRE;
    vi.unstubAllEnvs();
  });

  it("reads the 1-minute load average and the CPU count", () => {
    osMock.loadavg.mockReturnValueOnce([2.5, 1, 1]);
    osMock.cpus.mockReturnValueOnce(new Array(4).fill({}));
    expect(currentLoadVerdict()).toMatchObject({ fit: true, load1: 2.5, cpus: 4, limit: 3 });
  });

  it("the CI flag turns a skipped gate into a failure condition", () => {
    delete process.env.BNOTE_PERF_REQUIRE;
    expect(perfRequired()).toBe(false);
    // The perf job sets it: a silently skipped suite is the failure there.
    vi.stubEnv("BNOTE_PERF_REQUIRE", "1");
    expect(perfRequired()).toBe(true);
    vi.stubEnv("BNOTE_PERF_REQUIRE", "0");
    expect(perfRequired()).toBe(false);
  });
});
