import { marketOf, useInvestStore } from "@/invest/store";

/** H6: the market of the selected scope (rows and labels differ by market). */
export function useCurrentMarket(): string {
  return useInvestStore((s) => (s.selectedScope ? marketOf(s.selectedScope, s.instruments) : "cn"));
}

export const MARKET_LABEL: Record<string, string> = { cn: "A 股", hk: "港股", us: "美股" };
export const MARKET_TAG: Record<string, string> = { hk: "港", us: "美" };

export type DetailTab =
  "snapshot" | "flow" | "financials" | "members" | "events" | "knowledge" | "forecast" | "backtest";

export const TAB_LABELS: Record<DetailTab, string> = {
  snapshot: "行情",
  flow: "资金流",
  financials: "财务",
  members: "成分股",
  events: "事件",
  knowledge: "知识",
  forecast: "预测",
  backtest: "回测",
};

/** C18: the tab sets per scope kind — shared with ⌘⌥1..7 in InvestLayout. */

export function Row({
  label,
  value,
  tone,
  title,
}: {
  label: string;
  value: string;
  tone?: "up" | "down";
  title?: string;
}) {
  return (
    <div className="invest-detail-row" title={title}>
      <span className="invest-detail-label">{label}</span>
      <span className={`invest-detail-value${tone ? ` ${tone}` : ""}`}>{value}</span>
    </div>
  );
}
