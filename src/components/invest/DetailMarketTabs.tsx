import { useEffect, useState } from "react";
import { pct, num, signedPct, yi, sharesToLots } from "@/invest/format";
import { useInvestStore } from "@/invest/store";
import { investApi } from "@/lib/tauri";
import { useCurrentMarket, MARKET_LABEL, Row } from "./DetailShared";

export function SnapshotTab() {
  const snapshot = useInvestStore((s) => s.snapshot);
  const bars = useInvestStore((s) => s.bars);
  const insertSnapshotToNote = useInvestStore((s) => s.insertSnapshotToNote);
  if (!snapshot)
    return (
      <div className="invest-detail-empty">
        还没有快照数据。点右上角「刷新快照」从实时行情拉取当前价（与本地 K 线无关）。
      </div>
    );
  const change =
    snapshot.price != null && snapshot.prev_close
      ? (snapshot.price - snapshot.prev_close) / snapshot.prev_close
      : null;
  const fetchedAt = new Date(snapshot.fetched_at * 1000);
  // Cross-source sanity (blind test Q-P0-4): a snapshot disagreeing with the
  // local K-line tail by >3% means the two are from different as-ofs — show
  // it instead of letting the user mix them silently.
  const lastClose = bars[bars.length - 1]?.close;
  const mismatch =
    snapshot.price != null &&
    lastClose != null &&
    lastClose > 0 &&
    Math.abs(snapshot.price / lastClose - 1) > 0.03;
  // E24: the 52-week band aggregates the last ~250 daily bars. A plain pass
  // (not useMemo): the hook would sit behind the early return, and 500
  // iterations on an opened tab cost nothing.
  let high52: number | null = null;
  let low52: number | null = null;
  for (const bar of bars.slice(-250)) {
    if (high52 == null || bar.high > high52) high52 = bar.high;
    if (low52 == null || bar.low < low52) low52 = bar.low;
  }
  return (
    <div className="invest-detail-grid">
      {mismatch ? (
        <div className="invest-detail-empty" style={{ gridColumn: "1 / -1" }}>
          ⚠ 快照与本地 K 线不一致：快照 {num(snapshot.price)} / K 线末收 {num(lastClose)}
          （两个来源的 as-of 不同，引用前先核对）
        </div>
      ) : null}
      <Row label="现价" value={num(snapshot.price)} />
      <Row
        label="涨跌"
        value={signedPct(change)}
        tone={change == null ? undefined : change >= 0 ? "up" : "down"}
      />
      <Row label="今开" value={num(snapshot.open)} />
      <Row label="昨收" value={num(snapshot.prev_close)} />
      <Row label="最高" value={num(snapshot.high)} />
      <Row label="最低" value={num(snapshot.low)} />
      <Row label="涨停" value={num(snapshot.limit_up)} />
      <Row label="跌停" value={num(snapshot.limit_down)} />
      <Row label="振幅" value={pct(snapshot.amplitude)} />
      <Row label="量比" value={num(snapshot.volume_ratio)} />
      <Row
        label="52 周最高"
        value={num(high52)}
        title="基于本地 K 线末 250 根聚合（随导入数据的区间，非实时）"
      />
      <Row
        label="52 周最低"
        value={num(low52)}
        title="基于本地 K 线末 250 根聚合（随导入数据的区间，非实时）"
      />
      <Row
        label="成交量"
        value={
          snapshot.volume != null
            ? snapshot.market === "cn"
              ? `${sharesToLots(snapshot.volume)} 手`
              : `${snapshot.volume.toLocaleString("zh-CN", { maximumFractionDigits: 0 })} 股`
            : "—"
        }
      />
      <Row label="成交额" value={yi(snapshot.amount, snapshot.currency)} />
      <Row label="换手率" value={pct(snapshot.turnover)} />
      <Row label="PE(TTM)" value={num(snapshot.pe)} />
      <Row label="PB" value={num(snapshot.pb)} />
      <Row label="总市值" value={yi(snapshot.market_cap, snapshot.currency)} />
      <Row label="流通市值" value={yi(snapshot.float_cap, snapshot.currency)} />
      <Row
        label="快照时间"
        value={Number.isNaN(fetchedAt.getTime()) ? "—" : fetchedAt.toLocaleString("zh-CN")}
      />
      {/* H3: amounts are denominated in the listing currency — the label
         makes the scale honest (hk/us quotes are NOT CNY). */}
      {snapshot.currency ? <Row label="计价货币" value={snapshot.currency} /> : null}
      <div style={{ gridColumn: "1 / -1" }}>
        <button className="invest-detail-refresh" onClick={() => insertSnapshotToNote()}>
          插入到笔记
        </button>
      </div>
    </div>
  );
}

export function FlowTab() {
  const fundFlow = useInvestStore((s) => s.fundFlow);
  const market = useCurrentMarket();
  if (fundFlow.length === 0)
    return (
      <div className="invest-detail-empty">
        {market === "cn"
          ? "暂无资金流数据（可用「导入数据」写入）。"
          : `${MARKET_LABEL[market] ?? market}标的没有内置资金流数据源（可在「导入数据」中写入自有数据）。`}
      </div>
    );
  return (
    <table className="invest-detail-table">
      <thead>
        <tr>
          <th>日期</th>
          <th>收盘</th>
          <th>涨跌幅</th>
          <th>换手</th>
          <th>净流入</th>
          <th>主力净流入</th>
        </tr>
      </thead>
      <tbody>
        {fundFlow.map((d) => (
          <tr key={d.date}>
            <td>{d.date}</td>
            <td>{num(d.close)}</td>
            {/* change_ratio/turnover are 0–1 fractions by the unit contract. */}
            <td>{pct(d.change_ratio)}</td>
            <td>{pct(d.turnover)}</td>
            <td>{yi(d.net_amount)}</td>
            <td>{yi(d.main_net)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function FinancialsTab() {
  const financials = useInvestStore((s) => s.financials);
  const market = useCurrentMarket();
  if (financials.length === 0)
    return (
      <div className="invest-detail-empty">
        {market === "cn"
          ? "暂无财务数据（可用「导入数据」写入）。"
          : `${MARKET_LABEL[market] ?? market}标的没有内置财务数据源（可在「导入数据」中写入自有数据）。`}
      </div>
    );
  const periods = financials.map((f) => `${f.fiscal_year}${f.fiscal_period}`).join("、");
  return (
    <div>
      <div className="invest-detail-empty">
        共 {financials.length} 期（{periods}）。金额单位：元（表内换算为亿元）；比率按 0–1
        小数存储。
      </div>
      <table className="invest-detail-table">
        <thead>
          <tr>
            <th>报告期</th>
            <th>营收</th>
            <th>YoY</th>
            <th>净利</th>
            <th>YoY</th>
            <th>扣非</th>
            <th>经营现金流</th>
            <th>EPS</th>
          </tr>
        </thead>
        <tbody>
          {financials.map((f) => (
            <tr key={`${f.fiscal_year}-${f.fiscal_period}`}>
              <td>
                {f.fiscal_year} {f.fiscal_period}
              </td>
              <td>{yi(f.revenue)}</td>
              <td>{pct(f.revenue_yoy)}</td>
              <td>{yi(f.net_profit)}</td>
              <td>{pct(f.net_profit_yoy)}</td>
              <td>{yi(f.deduct_profit)}</td>
              <td>{yi(f.op_cashflow)}</td>
              <td>{num(f.eps)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <table className="invest-detail-table">
        <thead>
          <tr>
            <th>报告期</th>
            <th>毛利率</th>
            <th>净利率</th>
            <th>ROE</th>
            <th>ROA</th>
            <th>负债率</th>
            <th>流动比率</th>
          </tr>
        </thead>
        <tbody>
          {financials.map((f) => (
            <tr key={`${f.fiscal_year}-${f.fiscal_period}`}>
              <td>
                {f.fiscal_year} {f.fiscal_period}
              </td>
              <td>{pct(f.gross_margin)}</td>
              <td>{pct(f.net_margin)}</td>
              <td>{pct(f.roe)}</td>
              <td>{pct(f.roa)}</td>
              <td>{pct(f.debt_ratio)}</td>
              <td>{num(f.current_ratio)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** B11: the sector's member stocks; a click drills down into that stock. */
export function MembersTab() {
  const scope = useInvestStore((s) => s.selectedScope);
  const selectScope = useInvestStore((s) => s.selectScope);
  const [members, setMembers] = useState<import("@/invest/types").InvestInstrument[] | null>(null);
  const code = scope?.startsWith("sector:") ? scope.slice(7) : null;
  useEffect(() => {
    if (!code) return;
    let stale = false;
    void investApi
      .sectorMembers(code)
      .then((list) => {
        if (!stale) setMembers(list);
      })
      .catch(() => {
        if (!stale) setMembers([]);
      });
    return () => {
      stale = true;
    };
  }, [code]);

  if (!code || members === null) return null;
  if (members.length === 0)
    return (
      <div className="invest-detail-empty">
        无成分股数据。导入 instruments（含板块归属）后显示。
      </div>
    );
  return (
    <div className="invest-member-list">
      {members.map((m) => (
        <button
          key={m.code}
          className="invest-member-row"
          title={`切换到 ${m.name} 的行情与文档`}
          onClick={() => void selectScope(`stock:${m.code}`, m.name)}
        >
          <span className="invest-row-name">{m.name}</span>
          <span className="invest-row-code">{m.code}</span>
          {m.industry ? <span className="invest-row-industry">{m.industry}</span> : null}
        </button>
      ))}
    </div>
  );
}
