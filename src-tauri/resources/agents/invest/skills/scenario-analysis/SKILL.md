---
name: scenario-analysis
description: Scenario analysis — anchored on the current price and volatility, build base, optimistic and pessimistic scenarios with triggers, magnitude ranges and probability weights, and map them to forecast parameters.
---

# Scenario analysis

1. Fetch anchors first: the latest close from `invest_quote`, volatility and maximum drawdown from `invest_returns_risk`, ATR and Bollinger bands from `invest_technicals`.
2. Build at least three scenarios:
   - **Base scenario**: the existing trend continues, with price target and trigger conditions.
   - **Optimistic scenario**: the catalysts it needs (events, flow, breakout level); cap the magnitude by ATR/Bollinger bands/historical gains, and compute the target price and percentage with `invest_calc`.
   - **Pessimistic scenario**: the risk triggers (support break, persistent outflow, negative event); base the magnitude on ATR or the historical maximum drawdown.
3. For each scenario state: trigger conditions, target magnitude (percentage and price), supporting `[eN]`, and subjective probability (summing to 100%).
4. Map the main scenario to forecast parameters (when the user asks for a forecast): direction and `expected_move` from the probability weighting or the main scenario's magnitude, `confidence` reflecting evidence strength and data gaps, and `rationale` stating the main scenario and invalidation conditions.

## Output

- **Anchors** (with `[eN]`).
- **Scenario table**: scenario | trigger | target price/magnitude | probability | basis.
- **Key watch indicators**: which data next would switch scenarios.
- **Suggested forecast parameters** (direction, magnitude, confidence, horizon).
