import { describe, expect, it } from "vitest";
import {
  findWatchlistGroup,
  pickWatchlistGroup,
  visibleStockInstruments,
  watchlistChanged,
  watchlistGroupInstruments,
} from "./account";
import type { InvestInstrument, InvestWatchlistView } from "./types";

function inst(code: string, market = "us", watch = false): InvestInstrument {
  return {
    code,
    market,
    name: `股票${code}`,
    industry: "",
    sector_code: null,
    sector_sub: null,
    kind: "stock",
    note: "",
    watch,
  };
}

function view(groups: Array<[string, string, string[]]>): InvestWatchlistView {
  return {
    groups: groups.map(([id, name, codes]) => ({
      id,
      name,
      items: codes.map((code) => ({
        market: "us",
        code,
        symbol: `${code}.US`,
        name: `${code} Corp`,
        watched_price: null,
        watched_at: null,
        pinned: false,
      })),
    })),
    synced_at: 1,
    synced_at_text: "t",
  };
}

describe("watchlist helpers", () => {
  it("defaults to the Longbridge 'all' group and keeps a valid remembered one", () => {
    const v = view([
      ["1", "科技", ["NVDA"]],
      ["2", "all", ["NVDA", "AAPL"]],
    ]);
    expect(pickWatchlistGroup(v, "")).toBe("2");
    expect(pickWatchlistGroup(v, "1")).toBe("1");
    expect(pickWatchlistGroup(v, "missing")).toBe("2");
    expect(pickWatchlistGroup(null, "1")).toBe("");
    expect(pickWatchlistGroup(view([]), "1")).toBe("");
  });

  it("maps group items onto existing instruments and synthesizes missing ones", () => {
    const v = view([["2", "all", ["NVDA", "AAPL"]]]);
    const group = findWatchlistGroup(v, "2");
    const rows = watchlistGroupInstruments(group, [inst("NVDA")]);
    expect(rows.map((r) => r.code)).toEqual(["NVDA", "AAPL"]);
    expect(rows[0].name).toBe("股票NVDA");
    expect(rows[1].name).toBe("AAPL Corp");
    expect(rows[1].watch).toBe(true);
  });

  it("orders the watchlist group first and the remaining library after it", () => {
    const v = view([["2", "all", ["NVDA"]]]);
    const list = [inst("AAPL"), inst("NVDA")];
    const { watched, rest } = visibleStockInstruments(list, v, "2", "");
    expect(watched.map((i) => i.code)).toEqual(["NVDA"]);
    expect(rest.map((i) => i.code)).toEqual(["AAPL"]);
    const filtered = visibleStockInstruments(list, v, "2", "nv");
    expect(filtered.watched.map((i) => i.code)).toEqual(["NVDA"]);
    expect(filtered.rest).toEqual([]);
  });

  it("falls back to the local watch flag when no mirror exists", () => {
    const list = [inst("AAPL"), inst("NVDA", "us", true)];
    const { watched, rest } = visibleStockInstruments(list, null, "", "");
    expect(watched.map((i) => i.code)).toEqual(["NVDA"]);
    expect(rest.map((i) => i.code)).toEqual(["AAPL"]);
  });

  it("detects a changed mirror but ignores the refresh timestamp", () => {
    const a = view([["2", "all", ["NVDA"]]]);
    const same = { ...a, synced_at: 99, synced_at_text: "later" };
    expect(watchlistChanged(a, same)).toBe(false);
    expect(watchlistChanged(null, a)).toBe(true);
    const changed = view([["2", "all", ["NVDA", "AAPL"]]]);
    expect(watchlistChanged(a, changed)).toBe(true);
  });
});
