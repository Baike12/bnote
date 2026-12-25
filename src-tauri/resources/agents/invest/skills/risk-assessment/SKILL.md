---
name: risk-assessment
description: Risk assessment — check downside risk across volatility, drawdown, tail risk, benchmark-relative figures and fund flow/events, and give stress scenarios and falsification conditions.
---

# Risk assessment

1. `invest_returns_risk` (set `sessions` to 1000 or more when a longer sample is needed):
   - Volatility: `volatility_pct`, `volatility_20d_pct`.
   - Drawdown: the depth, peak, trough and recovery dates of `max_drawdown`.
   - Tail: `var_95_1d_pct`, `shortfall_95_1d_pct`; with fewer than 100 returns the fields are empty — state it.
   - Risk-adjusted returns: `sharpe`, `sortino`, `calmar`; annualized figures are empty with fewer than 90 days.
   - Versus benchmark: beta, beta_se, correlation, r_squared, alpha_pct, tracking_error_pct, information_ratio of `relative`; the automatic benchmark is the instrument's sector index, `relative` is empty when the sector has no daily bars, and `benchmark` accepts `stock:` or `sector:`.
2. Use `invest_fund_flow` to see whether main money is persistently flowing out, and `invest_events` for negative events and uncertainty.
3. Check the tool notes: split-like crashes, mixed data sources, samples shorter than the VaR/ES threshold (100) or the ES-reserve threshold (250) must all be relayed to the reader.
4. Build stress scenarios: trigger conditions, rough magnitude (estimate from ATR or historical drawdown with `invest_calc`) and watch indicators.

## Output

- **Main risks** (ordered by impact, with `[eN]` figures).
- **Risk source breakdown**: market/trend, liquidity/flow, events, financials, data quality.
- **Stress scenarios**: trigger conditions and magnitude ranges.
- **Falsification conditions**: which data would show the risk judgment is wrong.
- **Review conclusion**: current risk level (low/medium/high) and the position or decision implication (not investment advice).
