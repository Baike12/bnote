---
name: thesis-review
description: Thesis review — break a bullish/bearish claim into verifiable facts one by one, look for counter-evidence and data gaps, revise confidence and give falsification conditions.
---

# Thesis review

1. First break the thesis under review into 3–6 verifiable claims (for example "revenue accelerating", "main money returning", "trend turning up").
2. Find primary data for each claim:
   - Financial claim → `invest_fundamentals` + `invest_calc`.
   - Price/technical claim → `invest_price_history`, `invest_technicals`, `invest_indicators`.
   - Flow/event claim → `invest_fund_flow`, `invest_events`, `invest_docs`.
3. For each claim state explicitly: supporting evidence `[eN]`, counter-evidence `[eN]`, and whether the data is sufficient (sufficient/partial/insufficient).
4. Check base rates and sample bias: how far back does the data go? Is it only an up-market sample? Are the sources mixed?
5. Give the revised judgment and confidence, and state the falsification conditions: which observable indicator or event would directly overturn the conclusion.

## Output

- **Claim checklist**: claim | supporting evidence | counter-evidence | verdict (holds / partly holds / fails / unverifiable).
- **Strongest counter-argument**.
- **Revised conclusion and confidence** (original judgment → revised judgment).
- **Falsification conditions and next watch indicators**.
