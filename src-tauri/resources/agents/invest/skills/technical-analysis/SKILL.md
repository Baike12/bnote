---
name: technical-analysis
description: Technical analysis — use the standard indicator panel and windowed indicators over local daily bars to judge trend, momentum, volatility and key levels; state plainly when an indicator is not warmed up or the data is too short.
---

# Technical analysis

1. `invest_price_history`: first confirm the data range, bar count and sources; when the data mixes several sources, note it in the conclusion.
2. `invest_technicals`: read RSI(14), MACD(12,26,9), SMA 50/200, EMA 20, Bollinger(20), ATR(14)/(5), slow stochastic(14,3), ADX(14) and ROC(1)/(20), plus the position of close against the moving averages and SMA50 against SMA200.
3. Use `invest_indicators` when historical facts and crossings are needed:
   - Trend: `sma` 20/50/200, `ema` 20; watch price-vs-moving-average crossings and the 50/200 golden/death cross.
   - Momentum: `rsi` 14 (70/30 crossings), `macd` 12/26/9 (crossings with signal and the zero line), `roc` 20.
   - Volatility: `bollinger` 20 (%B, bandwidth, close outside the bands), `atr` 14 (convert to ATR/close percentage with `invest_calc`).
   - Strength: `adx` 14 (25 threshold).
4. Never guess values for indicators listed as insufficient history in notes; the 200-day moving average needs at least 200 daily bars — say so when there are fewer.
5. Phrase things as key levels and scenarios, for example "above SMA200 at X / below the lower Bollinger band at Y", with `[eN]` on every figure.

## Output

- **Trend**: moving-average alignment and direction (with slope facts).
- **Momentum and strength**: RSI/MACD/ADX/stochastic readings and recent crossings.
- **Volatility and key levels**: ATR, Bollinger upper/lower bands, recent highs and lows.
- **Conclusion and invalidation conditions**: technically bullish/bearish/range-bound and the price condition that breaks it.
