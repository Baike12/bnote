---
name: company-snapshot
description: Company profile — use the local snapshot, multi-period financials, fund flow, events and documents to quickly characterize the instrument's business, earnings, valuation and recent developments, and name the data gaps.
---

# Company snapshot

1. `invest_quote`: current price, change percent, valuation (PE/PB), market cap, currency and snapshot time; when there is no snapshot, state explicitly that only the daily close is used.
2. `invest_fundamentals`: around 8 periods; compare revenue and net profit YoY, deducted profit vs net profit, operating cash flow vs net profit, gross/net margin, ROE, debt ratio and current ratio. Use `invest_calc` for the changes and ratios; never do mental math.
3. `invest_fund_flow`: main net inflow and total net inflow over the last 20 trading days; judge whether the flow direction agrees with price.
4. `invest_events` and `invest_docs` (`query` to search topics, or `path` to read `README.md` / `analysis.md`): fill in the business and recent changes.
5. `invest_returns_risk`: give volatility, maximum drawdown and performance versus the sector as the risk backdrop.

## Output

- **Company/instrument overview**: name, code, market, industry, sector.
- **Earnings and quality**: figures with `[eN]` and the direction of change.
- **Valuation and price**: current price, valuation multiples (when the snapshot has them), recent moves.
- **Fund flow and events**: flow direction, notable events.
- **Data gaps**: missing report periods, snapshot or documents.
