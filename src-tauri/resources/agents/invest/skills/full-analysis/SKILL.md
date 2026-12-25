---
name: full-analysis
description: Full research flow — read the scope's skill and data coverage first, dispatch the four specialists (fundamentals, technical/quantitative, fund flow and events, risk review) in parallel, and synthesize a research conclusion with [eN] evidence citations; when the user asks for a forecast, write the conclusion into the forecast ledger.
---

# Full research flow

## Steps

1. First call `read_skill` to read the current scope's strategy and memory, and check the forecast records and falsified lessons; the system prompt's "Invest research context" already gives the data coverage — data gaps must be named in the conclusion.
2. Dispatch the four specialists in parallel (several `Agent` calls in one message; they do not depend on each other):
   - `invest-fundamentals`: financials, valuation snapshot, earnings quality, company documents.
   - `invest-technical`: trend, momentum, volatility, key price levels, indicator crossings.
   - `invest-flow`: fund flow, event stream, sentiment and catalysts in local documents.
   - `invest-risk`: review the bullish argument on downside risk, data gaps and falsification conditions.
   In each specialist's prompt state: the scope, the questions to answer, the data that must be cited, and the report length limit.
3. Verify key numbers yourself with `invest_quote`, `invest_returns_risk`, `invest_price_history` or `invest_calc`; never treat data the specialists did not give as fact.
4. Synthesize the report with this structure:
   - **Core judgment** (one sentence, with direction and time horizon)
   - **Main evidence** (each fact followed by its `[eN]` citation)
   - **Bull vs bear** (list the strongest counter-evidence)
   - **Key levels / triggers / falsification conditions**
   - **Data gaps and uncertainty**
5. When the user asks for a forecast, call `invest_record_forecast`: `direction` is up/down/flat, `expected_move` is a decimal fraction (0.03 means +3%), and `rationale` must cite `[eN]` and concrete figures. When confidence is below 0.5, state explicitly in the answer that it is not a basis for action.

## Discipline

- Every number, date and event comes from this session's tool results and carries `[eN]`; an inference without evidence must be labeled as an inference.
- Specialist reports are also recorded as evidence (`specialist report`) and may be cited by their id; when citing raw data inside a specialist report, prefer the original tool's id.
- Do not hand-write a "Sources" list; the system generates it from the citations in the text.
- When data is insufficient, say plainly "the local data does not support this judgment"; never fabricate.
