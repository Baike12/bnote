import { useEffect, useState } from "react";
import { pct, num } from "@/invest/format";
import { useInvestStore } from "@/invest/store";
import { investApi } from "@/lib/tauri";
import { useAppStore } from "@/state/appStore";
import { useCurrentMarket } from "./DetailShared";

export function ForecastTab() {
  const scope = useInvestStore((s) => s.selectedScope);
  const runForecastReplay = useInvestStore((s) => s.runForecastReplay);
  const [rows, setRows] = useState<import("@/invest/types").InvestForecast[]>([]);
  const [accuracy, setAccuracy] = useState<string>("");
  // Load on mount and after each replay (the store bumps busy; a stale reply
  // of a switched scope is dropped by the generation guard on write).
  const load = async (scopeValue: string) => {
    const list = await investApi.forecasts(scopeValue, 20);
    if (useInvestStore.getState().selectedScope !== scopeValue) return;
    setRows(list);
    const acc = await investApi.forecastAccuracy(scopeValue);
    if (useInvestStore.getState().selectedScope !== scopeValue) return;
    setAccuracy(
      acc
        ? `已结算 ${acc[0]} 条 · 均分 ${acc[1].toFixed(2)} · 方向命中率 ${(acc[2] * 100).toFixed(0)}%（随机基线 50%）`
        : "还没有已结算的预测",
    );
  };
  useEffect(() => {
    if (!scope) return;
    void load(scope).catch(() => setAccuracy("预测记录加载失败"));
  }, [scope]);
  return (
    <div className="invest-forecast">
      <div className="invest-forecast-bar">{accuracy}</div>
      {rows.length === 0 ? (
        <div className="invest-detail-empty">
          用「回放预测」把当前 Skill 应用到历史数据：截至 T 的数据预测 T+h 的走势，与实际对比打分。
          <div style={{ marginTop: 8 }}>
            <button className="invest-detail-refresh" onClick={() => void runForecastReplay()}>
              回放预测
            </button>
          </div>
        </div>
      ) : (
        <table className="invest-detail-table">
          <thead>
            <tr>
              <th>目标日</th>
              <th>方向</th>
              <th>预期</th>
              <th>实际</th>
              <th>得分</th>
              <th>理由</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((f) => (
              <tr key={f.id}>
                <td>{f.target_date}</td>
                <td>{f.direction}</td>
                <td>{pct(f.expected_move)}</td>
                <td>{pct(f.actual_move)}</td>
                <td>{f.score != null ? f.score.toFixed(2) : "—"}</td>
                <td className="invest-forecast-reason">{f.rationale}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** D19: the equity curve as an O(points) SVG polyline (no chart library);
 * the dashed baseline marks the initial cash (equity = 1). */
export function EquityCurve({ points }: { points: { date: string; equity: number }[] }) {
  if (points.length < 2) return null;
  const w = 560;
  const h = 120;
  const pad = 4;
  let min = 1;
  let max = 1;
  for (const p of points) {
    if (p.equity < min) min = p.equity;
    if (p.equity > max) max = p.equity;
  }
  const span = max - min || 1;
  const x = (i: number) => pad + (i / (points.length - 1)) * (w - 2 * pad);
  const y = (v: number) => h - pad - ((v - min) / span) * (h - 2 * pad);
  const path = points
    .map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p.equity).toFixed(1)}`)
    .join(" ");
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="invest-equity-curve" preserveAspectRatio="none">
      <line x1={pad} x2={w - pad} y1={y(1)} y2={y(1)} className="invest-equity-baseline" />
      <path d={path} className="invest-equity-path" />
    </svg>
  );
}

export function TradesTable({ trades }: { trades: import("@/invest/types").InvestTrade[] }) {
  if (trades.length === 0) return null;
  return (
    <table className="invest-detail-table">
      <thead>
        <tr>
          <th>成交日</th>
          <th>方向</th>
          <th>股数</th>
          <th>价格</th>
          <th>费用</th>
          <th>盈亏</th>
        </tr>
      </thead>
      <tbody>
        {trades.map((t, i) => (
          <tr key={`${t.date}-${t.action}-${i}`}>
            <td>{t.date}</td>
            <td>{t.action === "buy" ? "买入" : "卖出"}</td>
            <td>{t.shares}</td>
            <td>{num(t.price)}</td>
            <td>{num(t.fees)}</td>
            <td>{t.pnl == null ? "—" : num(t.pnl)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function BacktestTab() {
  const scope = useInvestStore((s) => s.selectedScope);
  const runBacktest = useInvestStore((s) => s.runBacktest);
  // H6: the store bumps this after every completed run — the list reloads
  // in place instead of waiting for a scope switch.
  const backtestTick = useInvestStore((s) => s.backtestTick);
  const busy = useInvestStore((s) => s.busy);
  const [runs, setRuns] = useState<import("@/invest/types").InvestBacktestRun[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const load = async (scopeValue: string) => {
    const list = await investApi.backtestList(scopeValue, 10);
    if (useInvestStore.getState().selectedScope !== scopeValue) return;
    setRuns(list);
    setSelectedId((current) =>
      current != null && list.some((r) => r.id === current) ? current : null,
    );
  };
  useEffect(() => {
    if (!scope) return;
    void load(scope).catch(() => setRuns([]));
  }, [scope, backtestTick]);

  const removeRun = async (id: number) => {
    try {
      await investApi.backtestDelete(id);
      if (scope) await load(scope);
    } catch (e) {
      useAppStore.getState().showToast(`删除失败: ${String(e)}`);
    }
  };

  const market = useCurrentMarket();
  const feeNote =
    market === "hk"
      ? "成本按佣金万 2.5 + 买卖双边印花税各 0.1%"
      : market === "us"
        ? "成本按佣金万 2.5（无印花税）"
        : "成本按佣金万 2.5 + 卖出印花税 0.05%";
  if (runs.length === 0)
    return (
      <div className="invest-detail-empty">
        还没有回测记录。回测按 T+1 开盘撮合，{feeNote}。
        <div style={{ marginTop: 8 }}>
          <button
            className="invest-detail-refresh"
            onClick={() => void runBacktest()}
            disabled={busy === "backtest"}
          >
            {busy === "backtest" ? "回测中…" : "跑 ma_cross 基准回测"}
          </button>
        </div>
      </div>
    );
  const selected = runs.find((r) => r.id === selectedId) ?? null;
  return (
    <div>
      {/* H6: the run entry used to exist only in the empty state — with any
       * history recorded the user could never run the backtest again. */}
      <div className="invest-backtest-toolbar">
        <button
          className="invest-detail-refresh"
          onClick={() => void runBacktest()}
          disabled={busy === "backtest"}
        >
          {busy === "backtest" ? "回测中…" : "跑 ma_cross 基准回测"}
        </button>
      </div>
      <table className="invest-detail-table">
        <thead>
          <tr>
            <th>运行时间</th>
            <th>策略</th>
            <th>区间</th>
            <th title="期末净值相对期初（复合，未年化）">总收益</th>
            <th title="复合年化 = (期末/期初)^(252/交易日数) − 1">年化</th>
            <th title="Sharpe = (日均超额收益 × √252) / 日收益标准差（无风险利率 2% 按日均扣减）">
              Sharpe
            </th>
            <th title="相对历史净值峰值的最大跌幅">最大回撤</th>
            <th>胜率</th>
            <th>交易数</th>
            <th aria-label="删除" />
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr
              key={r.id}
              className={`invest-backtest-row${selectedId === r.id ? " active" : ""}`}
              onClick={() => setSelectedId(selectedId === r.id ? null : r.id)}
            >
              <td>{r.run_at ? new Date(r.run_at * 1000).toLocaleString("zh-CN") : "—"}</td>
              <td>
                {r.strategy}
                {typeof r.params?.fast === "number" && typeof r.params?.slow === "number"
                  ? ` (${r.params.fast}/${r.params.slow})`
                  : ""}
              </td>
              <td>
                {r.start_date} ~ {r.end_date}
              </td>
              <td>{pct(r.metrics.total_return)}</td>
              <td>{pct(r.metrics.annual_return)}</td>
              <td>{num(r.metrics.sharpe)}</td>
              <td>{pct(r.metrics.max_drawdown)}</td>
              <td>{pct(r.metrics.win_rate, 0)}</td>
              <td>{r.metrics.trade_count}</td>
              <td>
                <button
                  className="invest-backtest-delete"
                  title="删除这条回测记录"
                  onClick={(e) => {
                    e.stopPropagation();
                    void removeRun(r.id);
                  }}
                >
                  ✕
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {runs.some((r) => r.metrics.trade_count < 30) ? (
        <div className="invest-detail-empty">
          样本不足（交易数 &lt; 30），指标无统计意义。
          {selected
            ? ` 本区间 ${selected.start_date} ~ ${selected.end_date}，共 ${selected.equity.length} 个交易日。`
            : ""}
        </div>
      ) : null}
      {selected ? (
        <div className="invest-backtest-detail">
          <div className="invest-backtest-caption">
            净值曲线（期初 = 1，虚线为成本线）· 交易明细 · 口径：年化复合、Sharpe 用
            日均超额×√252（rf=2%）、回撤相对历史峰值；{feeNote}。
          </div>
          <EquityCurve points={selected.equity} />
          <TradesTable trades={selected.trades} />
        </div>
      ) : (
        <div className="invest-detail-empty">点击一行查看净值曲线与交易明细。</div>
      )}
    </div>
  );
}
