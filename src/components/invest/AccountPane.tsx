import { useInvestAccountStore } from "@/invest/accountStore";
import { useInvestStore } from "@/invest/store";
import { num, signedPct } from "@/invest/format";

function money(value: number | null, currency: string | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const body = num(value, 2);
  return currency ? `${currency} ${body}` : body;
}

function signedMoney(value: number | null, currency: string | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  const sign = value > 0 ? "+" : "";
  const body = num(value, 2);
  return currency ? `${sign}${currency} ${body}` : `${sign}${body}`;
}

function tone(value: number | null): string {
  if (value == null || !Number.isFinite(value) || value === 0) return "";
  return value > 0 ? " up" : " down";
}

function marketLabel(market: string): string {
  if (market === "hk") return "港";
  if (market === "us") return "美";
  if (market === "sg") return "新";
  return "A";
}

/**
 * The Longbridge account view in the middle column: assets summary, per-currency
 * cash and the positions table with live marks. Clicking a position opens that
 * stock's chart (the store switches the view back to stocks). Values stay in
 * each position's own currency — nothing converts across currencies.
 */
export function AccountPane() {
  const account = useInvestAccountStore((s) => s.account);
  const busy = useInvestAccountStore((s) => s.accountBusy);
  const error = useInvestAccountStore((s) => s.accountError);
  const loadAccount = useInvestAccountStore((s) => s.loadAccount);
  const selectPosition = useInvestStore((s) => s.selectPosition);

  if (!account && busy) {
    return (
      <div className="invest-account invest-account-state" data-key-region="invest">
        正在读取长桥账户…
      </div>
    );
  }

  return (
    <div className="invest-account" data-key-region="invest">
      {error ? (
        <div className="invest-account-error" role="alert">
          <span>长桥账户读取失败：{error}</span>
          <button
            className="invest-center-refresh"
            data-testid="invest-account-retry"
            onClick={() => void loadAccount(true)}
          >
            重试
          </button>
        </div>
      ) : null}

      {!account ? (
        <div className="invest-account-state">
          {error ? "账户数据暂不可用，确认 longbridge CLI 已登录后重试。" : "暂无账户数据。"}
        </div>
      ) : (
        <>
          <div className="invest-account-asof">长桥账户 · 截至 {account.fetched_at_text}</div>
          {account.assets ? (
            <section className="invest-account-assets" aria-label="资产概览">
              <div className="invest-account-asset">
                <span>净资产</span>
                <strong>{money(account.assets.net_assets, account.assets.currency)}</strong>
              </div>
              <div className="invest-account-asset">
                <span>总现金</span>
                <strong>{money(account.assets.total_cash, account.assets.currency)}</strong>
              </div>
              <div className="invest-account-asset">
                <span>购买力</span>
                <strong>{money(account.assets.buy_power, account.assets.currency)}</strong>
              </div>
              <div className="invest-account-asset">
                <span>维持保证金</span>
                <strong>{money(account.assets.maintenance_margin, account.assets.currency)}</strong>
              </div>
              <div className="invest-account-asset">
                <span>最大融资</span>
                <strong>{money(account.assets.max_finance_amount, account.assets.currency)}</strong>
              </div>
              <div className="invest-account-asset">
                <span>风险等级</span>
                <strong>{account.assets.risk_level ?? "—"}</strong>
              </div>
              {account.assets.cash_infos.length > 0 ? (
                <div className="invest-account-cash">
                  {account.assets.cash_infos.map((cash) => (
                    <span key={cash.currency} className="invest-account-cash-chip">
                      {cash.currency} 可用 {money(cash.available_cash, null)} · 冻结{" "}
                      {money(cash.frozen_cash, null)}
                    </span>
                  ))}
                </div>
              ) : null}
            </section>
          ) : (
            <div className="invest-account-state">账户资产暂不可用。</div>
          )}

          <section className="invest-account-positions" aria-label="持仓">
            <div className="invest-account-section-head">
              <span>持仓</span>
              <em>{account.positions.length} 只</em>
            </div>
            {account.positions.length === 0 ? (
              <div className="invest-account-state">当前没有股票持仓。</div>
            ) : (
              <>
                <div className="invest-position-row invest-position-head">
                  <span>标的</span>
                  <span>数量 / 可用</span>
                  <span>成本价</span>
                  <span>现价</span>
                  <span>市值</span>
                  <span>浮动盈亏</span>
                  <span>今日盈亏</span>
                </div>
                {account.positions.map((position) => (
                  <button
                    key={`${position.market}:${position.code}`}
                    className="invest-position-row"
                    title={`打开 ${position.name} 的 K 线`}
                    onClick={() =>
                      void selectPosition(position.market, position.code, position.name)
                    }
                  >
                    <span className="invest-position-name">
                      <span className={`invest-row-market market-${position.market}`}>
                        {marketLabel(position.market)}
                      </span>
                      <span className="invest-position-title">{position.name}</span>
                      <em>{position.code}</em>
                    </span>
                    <span>
                      {num(position.quantity, 0)}
                      <em> / {num(position.available_quantity, 0)}</em>
                    </span>
                    <span>{num(position.cost_price, 3)}</span>
                    <span>{num(position.price, 3)}</span>
                    <span>{money(position.market_value, position.currency)}</span>
                    <span className={tone(position.pnl)}>
                      {signedMoney(position.pnl, position.currency)}
                      <em> {signedPct(position.pnl_pct)}</em>
                    </span>
                    <span className={tone(position.today_pnl)}>
                      {signedMoney(position.today_pnl, position.currency)}
                    </span>
                  </button>
                ))}
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
}
