import { describe, expect, it } from "vitest";
import {
  DEFAULT_TAB_LIMIT,
  MAX_TAB_LIMIT,
  MIN_TAB_LIMIT,
  tabLimitOf,
  tabsToEvict,
} from "./tabLimit";

describe("tabLimitOf", () => {
  it("keeps a sane configured value", () => {
    expect(tabLimitOf(5)).toBe(5);
    expect(tabLimitOf(8)).toBe(8);
  });

  it("clamps a corrupted value into the supported range", () => {
    expect(tabLimitOf(0)).toBe(MIN_TAB_LIMIT);
    expect(tabLimitOf(-3)).toBe(MIN_TAB_LIMIT);
    expect(tabLimitOf(1000)).toBe(MAX_TAB_LIMIT);
    expect(tabLimitOf(Number.NaN)).toBe(DEFAULT_TAB_LIMIT);
    expect(tabLimitOf(Number.POSITIVE_INFINITY)).toBe(DEFAULT_TAB_LIMIT);
  });

  it("rounds a fractional value", () => {
    expect(tabLimitOf(4.6)).toBe(5);
  });
});

describe("tabsToEvict", () => {
  it("evicts nothing below the limit", () => {
    expect(tabsToEvict(["a", "b"], "c", 5)).toEqual([]);
    expect(tabsToEvict([], "a", 5)).toEqual([]);
  });

  it("evicts the oldest so the new tab fits exactly", () => {
    // Five open, one more: the front leaves and the strip stays at five.
    expect(tabsToEvict(["a", "b", "c", "d", "e"], "f", 5)).toEqual(["a"]);
    expect(tabsToEvict(["a", "b"], "c", 2)).toEqual(["a"]);
  });

  it("includes the incoming tab in the count (five open and a sixth keeps five)", () => {
    const kept = ["a", "b", "c", "d", "e"];
    const evict = tabsToEvict(kept, "f", 5);
    expect(kept.filter((p) => !evict.includes(p)).concat("f").length).toBe(5);
  });

  it("trims the whole overflow back to a lowered limit", () => {
    // The limit went 10 → 2 with four tabs open; opening one more trims back.
    const tabs = ["a", "b", "c", "d"];
    expect(tabsToEvict(tabs, "e", 2)).toEqual(["a", "b", "c"]);
    expect(tabs.slice(3).concat("e").length).toBe(2);
  });

  it("switching to a tab that is already open evicts nothing", () => {
    expect(tabsToEvict(["a", "b", "c"], "b", 3)).toEqual([]);
    expect(tabsToEvict(["a", "b", "c"], "a", 3)).toEqual([]);
  });

  it("a limit of one leaves exactly the incoming tab", () => {
    expect(tabsToEvict(["a", "b"], "c", 1)).toEqual(["a", "b"]);
  });
});
