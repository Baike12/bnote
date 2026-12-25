---
name: performance-comparison
description: Relative performance — compare the instrument against the sector index or a chosen benchmark over common trading days (returns, volatility, drawdown, beta and excess return) and state the sample limits.
---

# Relative performance comparison

1. Choose the benchmark:
   - By default use the automatic benchmark of `invest_returns_risk` (the instrument's sector index); first check whether `benchmark` and `relative` are non-empty.
   - To compare another instrument or sector, pass `benchmark: "stock:<code>"` or `"sector:<code>"`.
   - Use the `sector` argument of `invest_instruments` to list sector members, then pick comparable companies.
2. Read `risk` and `relative`:
   - Absolute performance: `total_return_pct`, `annualized_return_pct`, `max_drawdown`.
   - Relative performance: `beta`, `beta_se`, `correlation`, `r_squared`, `alpha_pct`, `tracking_error_pct`, `information_ratio`.
   - Excess return per window: `excess` (1 week, 1 month, 3 months, 6 months, year to date, 1 year).
3. Sample and convention: not computed when `relative.returns` is below 60; the notes state that when the risk-free rate is 0, alpha is the excess return explained by beta.
4. When comparing several instruments, call the tools for each; do not rank data from different windows directly — keep `sessions` and the benchmark the same.

## Output

- **Comparison table**: instrument/benchmark | period return | annualized volatility | maximum drawdown | beta | excess return (with `[eN]`).
- **Relative strength conclusion**: outperform/underperform/in line, and whether driven mainly by beta or alpha.
- **Sample limits**: common trading days, whether the benchmark was chosen automatically, missing data.
