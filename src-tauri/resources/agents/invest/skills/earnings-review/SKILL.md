---
name: earnings-review
description: Financial and earnings review — compare revenue, profit, cash flow and asset quality across several reports, identify earnings quality and anomalies, and list the doubts that need verification.
---

# Financial and earnings review

1. `invest_fundamentals` for up to 16 periods (8 by default), ordered newest first.
2. Check each item and compute ratios/changes with `invest_calc` (never do mental math):
   - Growth: direction and acceleration/deceleration of `revenue_yoy`, `net_profit_yoy`.
   - Profit quality: the gap between `deduct_profit` and `net_profit` (share of non-recurring items).
   - Cash backing: `op_cashflow / net_profit`; persistently well below 1 needs questioning.
   - Profitability: trends of `gross_margin`, `net_margin`, `roe`, `roa`.
   - Solvency: `debt_ratio`, `current_ratio`.
3. Use `invest_events` and `invest_docs` to find earnings pre-announcements, dividends, regulatory or operating events as explanation and corroboration.
4. Combine with the PE/PB from `invest_quote` to discuss whether valuation matches growth; with no valuation data, draw no valuation conclusion.
5. Data covers only the report periods imported into the local database; state the missing periods and the units (ratios are 0–1 fractions).

## Output

- **Earnings trend**: revenue/profit growth and the latest report period (with `[eN]`).
- **Quality checks**: deducted profit gap, cash backing, margins and ROE.
- **Anomalies and doubts**: items needing the next report or announcement to verify.
- **Conclusion**: fundamentals improving/weakening/stable and the basis.
