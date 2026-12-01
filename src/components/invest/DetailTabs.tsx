import { useInvestStore } from "@/invest/store";
import { TAB_LABELS, type DetailTab } from "./DetailShared";
import { SnapshotTab, FlowTab, FinancialsTab, MembersTab } from "./DetailMarketTabs";
import { EventsTab, KnowledgeTab } from "./DetailEventTabs";
import { ForecastTab, BacktestTab } from "./DetailForecastTabs";

/**
 * The lower half of the middle column: the instrument detail tabs. The tab
 * set mirrors hoshi's (`行情 / 资金流 / 简况 / 财务`) plus the invest-mode
 * additions (`事件 / 知识 / 预测 / 回测`), all rendered from the store's
 * per-scope detail data. Sector scopes only show the tabs that have data.
 *
 * **Unit contract**: the DB stores amounts in yuan and ratios
 * as 0–1 fractions — `yi()`/`pct()` are the only two converters; nothing
 * formats a raw number with a `%`/`亿` suffix inline (blind test: the fund
 * flow's `change_ratio` was rendered raw and showed -0.0327% for -3.27%).
 */

export const STOCK_TABS: DetailTab[] = [
  "snapshot",
  "flow",
  "financials",
  "events",
  "knowledge",
  "forecast",
  "backtest",
];
export const SECTOR_TABS: DetailTab[] = ["members", "events", "knowledge", "forecast"];

export function DetailTabs() {
  // B12: the active detail tab is remembered per scope — switching scopes and
  // back restores it instead of snapping to the first tab. A remembered tab
  // that the current scope kind does not carry (e.g. 财务 on a sector) falls
  // back to that kind's default.
  const scope = useInvestStore((s) => s.selectedScope);
  const setDetailTab = useInvestStore((s) => s.setDetailTab);
  const isStock = scope?.startsWith("stock:") ?? false;
  const tabs = isStock ? STOCK_TABS : SECTOR_TABS;
  const tab = useInvestStore((s) => {
    const stored = scope ? (s.detailTabByScope[scope] as DetailTab | undefined) : undefined;
    if (stored && tabs.includes(stored)) return stored;
    return isStock ? "snapshot" : "members";
  });

  return (
    <div className="invest-detail">
      <div className="invest-detail-tabs" data-key-region="invest">
        {tabs.map((t) => (
          <button
            key={t}
            className={`invest-detail-tab${tab === t ? " active" : ""}`}
            onClick={() => scope && setDetailTab(scope, t)}
          >
            {TAB_LABELS[t]}
          </button>
        ))}
      </div>
      <div className="invest-detail-body">
        {tab === "snapshot" && <SnapshotTab />}
        {tab === "flow" && <FlowTab />}
        {tab === "financials" && <FinancialsTab />}
        {tab === "members" && <MembersTab />}
        {tab === "events" && <EventsTab />}
        {tab === "knowledge" && <KnowledgeTab />}
        {tab === "forecast" && <ForecastTab />}
        {tab === "backtest" && <BacktestTab />}
      </div>
    </div>
  );
}
