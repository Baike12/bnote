import { describe, expect, it } from "vitest";
import type { InvestBar } from "./types";
import { toKlineData } from "./klineData";

/**
 * The bars → chart mapping is the invest mode's display axis. The defect class
 * it closes (docs/TESTING.md "unit-contract violation"): a component spelling
 * the CN session close or the shares/lots ratio itself. The anchors are the
 * contract, not an implementation detail: klinecharts takes a display timestamp
 * only, so every bar sits at its CN close (15:00+08:00), and volume is shown in
 * lots (100 shares), the CN display convention.
 */

function bar(ts: string, overrides: Partial<InvestBar> = {}): InvestBar {
  return {
    ts,
    open: 10,
    high: 12,
    low: 9,
    close: 11,
    volume: 3_996_700,
    amount: 4_400_000,
    source: "import",
    ...overrides,
  };
}

describe("toKlineData", () => {
  it("anchors every bar at the CN session close (15:00+08:00 = 07:00Z)", () => {
    const [out] = toKlineData([bar("2025-01-02")]);
    expect(out.timestamp).toBe(Date.UTC(2025, 0, 2, 7, 0, 0));
    // The day never rolls: the display date is the bar's own date.
    expect(new Date(out.timestamp!).toISOString()).toBe("2025-01-02T07:00:00.000Z");
  });

  it("converts shares to lots and keeps the OHLC numbers as they came", () => {
    const [out] = toKlineData([bar("2025-01-02")]);
    expect(out).toMatchObject({
      open: 10,
      high: 12,
      low: 9,
      close: 11,
      volume: 39_967,
    });
  });

  it("preserves the input order and does not mutate the bars", () => {
    const bars = [bar("2025-01-03"), bar("2025-01-02")];
    const snapshot = structuredClone(bars);
    const out = toKlineData(bars);
    expect(out.map((b) => b.timestamp)).toEqual([
      Date.UTC(2025, 0, 3, 7, 0, 0),
      Date.UTC(2025, 0, 2, 7, 0, 0),
    ]);
    expect(bars).toEqual(snapshot);
  });

  it("an empty bar list maps to an empty chart series", () => {
    expect(toKlineData([])).toEqual([]);
  });
});
