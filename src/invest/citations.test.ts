import { describe, expect, it } from "vitest";
import {
  citedIds,
  citedIn,
  citeSources,
  evidenceRecords,
  numberCitations,
  turnCitations,
} from "./citations";

const quoteOutput = [
  "[e1] invest_quote · 贵州茅台(600519) · 本地行情库 · 截至 2026-12-22",
  '{"close": 1500}',
].join("\n");
const technicalsOutput = [
  "[e2] invest_technicals · 贵州茅台(600519) · 本地行情库 · 截至 2026-12-22",
  '{"rsi_14": 55}',
].join("\n");
const failedOutput = "NO_DATA: 本地行情库没有该标的的行情";

describe("evidenceRecords", () => {
  it("reads the header on each output's first line", () => {
    const records = evidenceRecords([quoteOutput, technicalsOutput, failedOutput]);
    expect([...records]).toEqual([
      ["e1", "invest_quote · 贵州茅台(600519) · 本地行情库 · 截至 2026-12-22"],
      ["e2", "invest_technicals · 贵州茅台(600519) · 本地行情库 · 截至 2026-12-22"],
    ]);
  });

  it("ignores headers that are not the first line and keeps the first record of an id", () => {
    const records = evidenceRecords([
      undefined,
      '{"body": "line"}\n[e3] invest_calc · x · 本地计算',
      "[e4] 专家报告 · 基本面研究 · 模型分析\n正文\n\n引用来源\n[e5] invest_quote · y · 本地行情库",
      "[e4] other header",
    ]);
    expect([...records.keys()]).toEqual(["e4"]);
    expect(records.get("e4")).toBe("专家报告 · 基本面研究 · 模型分析");
    expect(records.has("e3")).toBe(false);
    expect(records.has("e5")).toBe(false);
  });
});

describe("citedIds", () => {
  const exists = (id: string) => id === "e1" || id === "e2" || id === "e4";

  it("reads single ids, groups, ranges and full-width punctuation in first-appearance order", () => {
    expect(citedIds("a [e1] b [e2, e1]", exists)).toEqual(["e1", "e2"]);
    expect(citedIds("see [e1-e4]", exists)).toEqual(["e1", "e2", "e4"]);
    expect(citedIds("[e3–e1; e2]", exists)).toEqual(["e3", "e2", "e1"]);
    expect(citedIds("a [e1，e2]", exists)).toEqual(["e1", "e2"]);
    expect(citedIds("a [ e1 ; e2 ]", exists)).toEqual(["e1", "e2"]);
  });

  it("leaves non-citations alone", () => {
    expect(citedIds("[1] and [note] and [a](b) and [e0] and [e01]", exists)).toEqual([]);
  });
});

describe("citeSources and turnCitations", () => {
  it("numbers sources by first appearance across the turn's text", () => {
    const sources = turnCitations("先看 [e2]，再看 [e1] 与 [e2, e9]。", [
      quoteOutput,
      technicalsOutput,
    ]);
    expect(sources).toEqual([
      {
        id: "e2",
        n: 1,
        descriptor: "invest_technicals · 贵州茅台(600519) · 本地行情库 · 截至 2026-12-22",
      },
      {
        id: "e1",
        n: 2,
        descriptor: "invest_quote · 贵州茅台(600519) · 本地行情库 · 截至 2026-12-22",
      },
    ]);
  });

  it("returns one shared empty list when there is no evidence to cite", () => {
    expect(turnCitations("plain [e1]", [])).toBe(turnCitations("other [e2]", [undefined]));
  });

  it("drops ids with no recorded evidence and does not number them", () => {
    const records = evidenceRecords([quoteOutput]);
    expect(citeSources("a [e9] b [e1] c [e2]", records)).toEqual([
      {
        id: "e1",
        n: 1,
        descriptor: "invest_quote · 贵州茅台(600519) · 本地行情库 · 截至 2026-12-22",
      },
    ]);
  });
});

describe("numberCitations", () => {
  const sources = [
    { id: "e2", n: 1 },
    { id: "e1", n: 2 },
  ];

  it("writes cited ids as source numbers in written order", () => {
    expect(numberCitations("看 [e1]，也看 [e2, e1] 与 [e1-e2]。", sources)).toBe(
      "看 [2]，也看 [1, 2] 与 [2, 1]。",
    );
  });

  it("drops unknown ids and removes a bracket left empty with its leading space", () => {
    expect(numberCitations("x [e9] y", sources)).toBe("x y");
    expect(numberCitations("x[e9] y", sources)).toBe("x y");
    expect(numberCitations("x [e9, e1] y", sources)).toBe("x [2] y");
    expect(numberCitations("x [e9]", sources)).toBe("x");
  });

  it("leaves partial brackets, plain numbers and other text untouched", () => {
    expect(numberCitations("正在引用 [e", sources)).toBe("正在引用 [e");
    expect(numberCitations("见 [1] 与 [note] 和 [e1", sources)).toBe("见 [1] 与 [note] 和 [e1");
  });
});

describe("citedIn", () => {
  it("lists only the turn's sources the answer itself cites", () => {
    const sources = turnCitations("过程 [e1] 然后结论 [e2]。", [quoteOutput, technicalsOutput]);
    expect(citedIn("结论 [e2]。", sources).map((s) => s.id)).toEqual(["e2"]);
    expect(citedIn("没有引用。", sources)).toEqual([]);
  });
});
