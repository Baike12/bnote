//! Pure technical-indicator math over daily bars.
//!
//! Everything here is deterministic and total: a short window returns `None`
//! and non-finite input is rejected, so a report never prints `NaN` and the
//! model never sees a fabricated number. Derived values are computed in code
//! (never by the model), per the workbench contract.

use crate::invest::model::Bar;

/// The result of `MACD(12, 26, 9)`: DIF, DEA and the 2× histogram.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Macd {
    pub dif: f64,
    pub dea: f64,
    pub histogram: f64,
}

/// `BOLL(period, mult)`: the middle band and the ±mult standard-deviation rails.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Boll {
    pub mid: f64,
    pub upper: f64,
    pub lower: f64,
}

/// One extreme (52-week high or low) with the date it was reached.
#[derive(Debug, Clone, PartialEq)]
pub struct Extreme {
    pub value: f64,
    pub date: String,
}

/// Every latest-value indicator the invest tools print, computed from one
/// slice of bars (chronological, ascending).
#[derive(Debug, Clone, PartialEq)]
pub struct IndicatorSet {
    pub bars: usize,
    pub last_date: String,
    pub last_close: f64,
    pub sma5: Option<f64>,
    pub sma10: Option<f64>,
    pub sma20: Option<f64>,
    pub sma60: Option<f64>,
    pub sma120: Option<f64>,
    pub sma200: Option<f64>,
    pub macd: Option<Macd>,
    pub rsi14: Option<f64>,
    pub boll: Option<Boll>,
    pub atr14: Option<f64>,
    pub volume_ratio: Option<f64>,
    pub return_5: Option<f64>,
    pub return_20: Option<f64>,
    pub return_60: Option<f64>,
    pub return_120: Option<f64>,
    pub return_250: Option<f64>,
    pub high_52w: Option<Extreme>,
    pub low_52w: Option<Extreme>,
    pub max_drawdown: Option<f64>,
    pub annual_volatility: Option<f64>,
}

/// Simple moving average of the last `n` values. `n == 0`, too few values or a
/// non-finite entry returns `None`.
pub fn sma(values: &[f64], n: usize) -> Option<f64> {
    if n == 0 || values.len() < n {
        return None;
    }
    let window = &values[values.len() - n..];
    if window.iter().any(|v| !v.is_finite()) {
        return None;
    }
    let mean = window.iter().sum::<f64>() / n as f64;
    mean.is_finite().then_some(mean)
}

/// EMA aligned to `values`: `None` before the first full window, then the
/// SMA-seeded recursive EMA (`k = 2 / (n + 1)`).
fn ema_aligned(values: &[f64], n: usize) -> Vec<Option<f64>> {
    let mut out = vec![None; values.len()];
    if n == 0 || values.len() < n || values.iter().any(|v| !v.is_finite()) {
        return out;
    }
    let k = 2.0 / (n as f64 + 1.0);
    let mut ema = values[..n].iter().sum::<f64>() / n as f64;
    out[n - 1] = Some(ema);
    for (i, value) in values.iter().enumerate().skip(n) {
        ema = value * k + ema * (1.0 - k);
        out[i] = Some(ema);
    }
    out
}

/// `MACD(12, 26, 9)`: DIF = EMA12 − EMA26, DEA = EMA9(DIF), histogram =
/// 2 × (DIF − DEA). Needs at least `26 + 9 - 1 = 34` closes for a seeded DEA.
pub fn macd(closes: &[f64]) -> Option<Macd> {
    const FAST: usize = 12;
    const SLOW: usize = 26;
    const SIGNAL: usize = 9;
    if closes.len() < SLOW + SIGNAL - 1 || closes.iter().any(|v| !v.is_finite()) {
        return None;
    }
    let fast = ema_aligned(closes, FAST);
    let slow = ema_aligned(closes, SLOW);
    let dif: Vec<f64> = fast
        .iter()
        .zip(slow.iter())
        .filter_map(|(f, s)| match (f, s) {
            (Some(f), Some(s)) => Some(f - s),
            _ => None,
        })
        .collect();
    if dif.len() < SIGNAL {
        return None;
    }
    let dea_series = ema_aligned(&dif, SIGNAL);
    let dea = dea_series.last().copied().flatten()?;
    let dif_last = *dif.last()?;
    let out = Macd {
        dif: dif_last,
        dea,
        histogram: 2.0 * (dif_last - dea),
    };
    (out.dif.is_finite() && out.dea.is_finite() && out.histogram.is_finite()).then_some(out)
}

/// RSI with Wilder smoothing (`period` = 14 by default in reports). A flat
/// series is 50, an all-gains series is 100, an all-losses series is 0.
pub fn rsi(closes: &[f64], period: usize) -> Option<f64> {
    if period == 0 || closes.len() < period + 1 || closes.iter().any(|v| !v.is_finite()) {
        return None;
    }
    let changes: Vec<f64> = closes.windows(2).map(|w| w[1] - w[0]).collect();
    let mut gain = 0.0;
    let mut loss = 0.0;
    for change in &changes[..period] {
        if *change > 0.0 {
            gain += change;
        } else {
            loss -= change;
        }
    }
    let mut avg_gain = gain / period as f64;
    let mut avg_loss = loss / period as f64;
    let p = period as f64;
    for change in &changes[period..] {
        let (g, l) = if *change > 0.0 {
            (*change, 0.0)
        } else {
            (0.0, -*change)
        };
        avg_gain = (avg_gain * (p - 1.0) + g) / p;
        avg_loss = (avg_loss * (p - 1.0) + l) / p;
    }
    let value = if avg_loss == 0.0 {
        if avg_gain == 0.0 {
            50.0
        } else {
            100.0
        }
    } else {
        let rs = avg_gain / avg_loss;
        100.0 - 100.0 / (1.0 + rs)
    };
    value.is_finite().then_some(value)
}

/// Bollinger bands: SMA middle, population standard deviation, ±`mult` rails.
pub fn bollinger(closes: &[f64], period: usize, mult: f64) -> Option<Boll> {
    if period == 0 || closes.len() < period || !mult.is_finite() {
        return None;
    }
    let window = &closes[closes.len() - period..];
    if window.iter().any(|v| !v.is_finite()) {
        return None;
    }
    let mid = window.iter().sum::<f64>() / period as f64;
    let variance = window.iter().map(|v| (v - mid).powi(2)).sum::<f64>() / period as f64;
    let sd = variance.sqrt();
    if !mid.is_finite() || !sd.is_finite() {
        return None;
    }
    Some(Boll {
        mid,
        upper: mid + mult * sd,
        lower: mid - mult * sd,
    })
}

/// ATR with Wilder smoothing over true ranges. Needs `period + 1` bars.
pub fn atr(bars: &[Bar], period: usize) -> Option<f64> {
    if period == 0 || bars.len() < period + 1 {
        return None;
    }
    let mut ranges = Vec::with_capacity(bars.len() - 1);
    for pair in bars.windows(2) {
        let (high, low, prev_close) = (pair[1].high, pair[1].low, pair[0].close);
        if !high.is_finite() || !low.is_finite() || !prev_close.is_finite() {
            return None;
        }
        let tr = (high - low)
            .max((high - prev_close).abs())
            .max((low - prev_close).abs());
        ranges.push(tr);
    }
    let p = period as f64;
    let mut value = ranges[..period].iter().sum::<f64>() / p;
    for tr in &ranges[period..] {
        value = (value * (p - 1.0) + tr) / p;
    }
    value.is_finite().then_some(value)
}

/// Volume ratio: latest bar's volume divided by the prior 5-day average.
pub fn volume_ratio(bars: &[Bar]) -> Option<f64> {
    if bars.len() < 6 {
        return None;
    }
    let last = bars.last()?.volume;
    let prior = &bars[bars.len() - 6..bars.len() - 1];
    if prior.iter().any(|b| !b.volume.is_finite()) || !last.is_finite() {
        return None;
    }
    let avg = prior.iter().map(|b| b.volume).sum::<f64>() / 5.0;
    if avg <= 0.0 {
        return None;
    }
    let value = last / avg;
    value.is_finite().then_some(value)
}

/// Fractional return over the last `n` bars (`close[last] / close[last-n] - 1`).
pub fn return_over(closes: &[f64], n: usize) -> Option<f64> {
    if n == 0 || closes.len() <= n {
        return None;
    }
    let last = *closes.last()?;
    let base = closes[closes.len() - 1 - n];
    if !last.is_finite() || !base.is_finite() || base == 0.0 {
        return None;
    }
    let value = last / base - 1.0;
    value.is_finite().then_some(value)
}

/// Highest high and lowest low over the last `window` bars, with their dates.
pub fn high_low(bars: &[Bar], window: usize) -> Option<(Extreme, Extreme)> {
    if window == 0 || bars.is_empty() {
        return None;
    }
    let start = bars.len().saturating_sub(window);
    let slice = &bars[start..];
    if slice
        .iter()
        .any(|b| !b.high.is_finite() || !b.low.is_finite())
    {
        return None;
    }
    let mut high = Extreme {
        value: slice[0].high,
        date: slice[0].ts.clone(),
    };
    let mut low = Extreme {
        value: slice[0].low,
        date: slice[0].ts.clone(),
    };
    for bar in slice.iter().skip(1) {
        if bar.high > high.value {
            high = Extreme {
                value: bar.high,
                date: bar.ts.clone(),
            };
        }
        if bar.low < low.value {
            low = Extreme {
                value: bar.low,
                date: bar.ts.clone(),
            };
        }
    }
    Some((high, low))
}

/// Maximum peak-to-trough drawdown of closes as a 0–1 fraction.
pub fn max_drawdown(closes: &[f64]) -> Option<f64> {
    if closes.len() < 2 || closes.iter().any(|v| !v.is_finite()) {
        return None;
    }
    let mut peak = f64::NEG_INFINITY;
    let mut max_dd = 0.0;
    for &close in closes {
        if close > peak {
            peak = close;
        }
        if peak > 0.0 {
            let dd = (peak - close) / peak;
            if dd > max_dd {
                max_dd = dd;
            }
        }
    }
    (max_dd.is_finite() && peak > 0.0).then_some(max_dd)
}

/// Annualized volatility: sample standard deviation of daily returns × √252.
pub fn annualized_volatility(closes: &[f64]) -> Option<f64> {
    annualized_volatility_with(closes, 252.0)
}

/// Annualized volatility for an arbitrary return frequency: `periods_per_year`
/// is 252 for daily bars, 52 for weekly and 12 for monthly. Using √252 for
/// weekly/monthly closes would overstate volatility by ~2.2×/~4.6×.
pub fn annualized_volatility_with(closes: &[f64], periods_per_year: f64) -> Option<f64> {
    if periods_per_year <= 0.0
        || !periods_per_year.is_finite()
        || closes.len() < 3
        || closes.iter().any(|v| !v.is_finite())
    {
        return None;
    }
    let mut returns = Vec::with_capacity(closes.len() - 1);
    for pair in closes.windows(2) {
        if pair[0] == 0.0 {
            return None;
        }
        returns.push(pair[1] / pair[0] - 1.0);
    }
    let mean = returns.iter().sum::<f64>() / returns.len() as f64;
    let variance =
        returns.iter().map(|r| (r - mean).powi(2)).sum::<f64>() / (returns.len() as f64 - 1.0);
    let value = variance.sqrt() * periods_per_year.sqrt();
    value.is_finite().then_some(value)
}

/// Computes every indicator the tools print from chronological daily bars.
/// `None` only when there are no bars or the latest close is not finite.
pub fn compute(bars: &[Bar]) -> Option<IndicatorSet> {
    let last = bars.last()?;
    if !last.close.is_finite() {
        return None;
    }
    let closes: Vec<f64> = bars.iter().map(|b| b.close).collect();
    let (high_52w, low_52w) = match high_low(bars, 250) {
        Some((high, low)) => (Some(high), Some(low)),
        None => (None, None),
    };
    Some(IndicatorSet {
        bars: bars.len(),
        last_date: last.ts.clone(),
        last_close: last.close,
        sma5: sma(&closes, 5),
        sma10: sma(&closes, 10),
        sma20: sma(&closes, 20),
        sma60: sma(&closes, 60),
        sma120: sma(&closes, 120),
        sma200: sma(&closes, 200),
        macd: macd(&closes),
        rsi14: rsi(&closes, 14),
        boll: bollinger(&closes, 20, 2.0),
        atr14: atr(bars, 14),
        volume_ratio: volume_ratio(bars),
        return_5: return_over(&closes, 5),
        return_20: return_over(&closes, 20),
        return_60: return_over(&closes, 60),
        return_120: return_over(&closes, 120),
        return_250: return_over(&closes, 250),
        high_52w,
        low_52w,
        max_drawdown: max_drawdown(&closes),
        annual_volatility: annualized_volatility(&closes),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bar(ts: &str, close: f64, high: f64, low: f64, volume: f64) -> Bar {
        Bar {
            ts: ts.to_string(),
            open: close,
            high,
            low,
            close,
            volume,
            amount: None,
            source: "test".into(),
        }
    }

    fn flat_bars(count: usize, close: f64, volume: f64) -> Vec<Bar> {
        (0..count)
            .map(|i| {
                bar(
                    &format!("2026-01-{:02}", i + 1),
                    close,
                    close,
                    close,
                    volume,
                )
            })
            .collect()
    }

    fn approx(a: f64, b: f64) {
        assert!((a - b).abs() < 1e-6, "{a} != {b}");
    }

    #[test]
    fn sma_needs_a_full_window_and_rejects_non_finite() {
        let closes = [1.0, 2.0, 3.0, 4.0, 5.0];
        assert_eq!(sma(&closes, 5), Some(3.0));
        assert_eq!(sma(&closes, 3), Some(4.0));
        assert_eq!(sma(&closes, 6), None);
        assert_eq!(sma(&closes, 0), None);
        assert_eq!(sma(&[1.0, f64::NAN, 3.0], 2), None);
    }

    #[test]
    fn macd_matches_the_series_recurrence() {
        // 40 closes rising linearly: EMA12 and EMA26 converge to lagged values
        // below the price, so DIF is positive and the histogram is 2×(DIF−DEA).
        let closes: Vec<f64> = (1..=40).map(|i| i as f64).collect();
        let m = macd(&closes).unwrap();
        assert!(m.dif > 0.0, "rising series has a positive DIF");
        approx(m.histogram, 2.0 * (m.dif - m.dea));
        // A flat series converges to DIF = DEA = 0.
        let flat = vec![10.0; 60];
        let m = macd(&flat).unwrap();
        approx(m.dif, 0.0);
        approx(m.dea, 0.0);
        approx(m.histogram, 0.0);
        // Fewer than 34 closes → not enough for a seeded DEA.
        assert!(macd(&vec![10.0; 33]).is_none());
        assert!(macd(&vec![10.0; 34]).is_some());
    }

    #[test]
    fn rsi_follows_wilder_smoothing_and_edge_cases() {
        // Hand-computed period-3 case: changes +1, -1, +2 seed the averages;
        // the final -1 smooths to avg_gain 2/3, avg_loss 5/9 → RS 1.2.
        let closes = [10.0, 11.0, 10.0, 12.0, 11.0];
        let value = rsi(&closes, 3).unwrap();
        approx(value, 100.0 - 100.0 / (1.0 + 1.2));
        // Degenerate series never produce NaN.
        assert_eq!(rsi(&vec![5.0; 20], 14), Some(50.0));
        assert_eq!(
            rsi(&(1..=20).map(|i| i as f64).collect::<Vec<_>>(), 14),
            Some(100.0)
        );
        assert_eq!(
            rsi(&(1..=20).rev().map(|i| i as f64).collect::<Vec<_>>(), 14),
            Some(0.0)
        );
        assert!(rsi(&vec![5.0; 14], 14).is_none(), "needs period + 1 closes");
    }

    #[test]
    fn bollinger_uses_the_population_standard_deviation() {
        let closes: Vec<f64> = (1..=20).map(|i| i as f64).collect();
        let b = bollinger(&closes, 20, 2.0).unwrap();
        approx(b.mid, 10.5);
        // Population variance of 1..=20 is (20² − 1)/12 = 33.25.
        let sd = 33.25f64.sqrt();
        approx(b.upper, 10.5 + 2.0 * sd);
        approx(b.lower, 10.5 - 2.0 * sd);
        assert!(bollinger(&closes, 21, 2.0).is_none());
        assert!(bollinger(&closes, 20, f64::NAN).is_none());
    }

    #[test]
    fn atr_uses_true_range_and_wilder_smoothing() {
        let bars = vec![
            bar("2026-01-01", 10.0, 11.0, 9.0, 100.0),
            bar("2026-01-02", 10.0, 12.0, 10.0, 100.0),
            bar("2026-01-03", 10.0, 13.0, 11.0, 100.0),
        ];
        // TRs: max(2,1,1)=2 then max(2,3,1)=3 → period 1 is the latest TR.
        approx(atr(&bars, 1).unwrap(), 3.0);
        // Constant range 2 over 3 bars, period 2: seed (2+2)/2=2, smooth 2.
        let steady = vec![
            bar("2026-01-01", 10.0, 11.0, 9.0, 100.0),
            bar("2026-01-02", 10.0, 11.0, 9.0, 100.0),
            bar("2026-01-03", 10.0, 11.0, 9.0, 100.0),
        ];
        approx(atr(&steady, 2).unwrap(), 2.0);
        // Period 2 over the 2 TRs above seeds the mean (2 + 3) / 2 = 2.5.
        approx(atr(&bars, 2).unwrap(), 2.5);
        assert!(atr(&bars, 3).is_none(), "needs period + 1 bars");
    }

    #[test]
    fn volume_ratio_divides_by_the_prior_five_day_average() {
        let mut bars: Vec<Bar> = (0..5)
            .map(|i| bar(&format!("2026-01-0{}", i + 1), 10.0, 10.0, 10.0, 100.0))
            .collect();
        bars.push(bar("2026-01-06", 10.0, 10.0, 10.0, 200.0));
        approx(volume_ratio(&bars).unwrap(), 2.0);
        assert!(volume_ratio(&bars[..5]).is_none());
        let mut zero = bars.clone();
        for b in &mut zero[..5] {
            b.volume = 0.0;
        }
        assert!(volume_ratio(&zero).is_none(), "zero average is undefined");
    }

    #[test]
    fn returns_high_low_drawdown_and_volatility() {
        let closes = [100.0, 120.0, 90.0, 110.0, 80.0];
        approx(return_over(&closes, 4).unwrap(), 80.0 / 100.0 - 1.0);
        assert!(return_over(&closes, 5).is_none());
        assert!(return_over(&closes, 0).is_none());

        let bars: Vec<Bar> = closes
            .iter()
            .enumerate()
            .map(|(i, c)| {
                bar(
                    &format!("2026-01-0{}", i + 1),
                    *c,
                    *c + 1.0,
                    *c - 1.0,
                    100.0,
                )
            })
            .collect();
        let (high, low) = high_low(&bars, 250).unwrap();
        approx(high.value, 121.0);
        assert_eq!(high.date, "2026-01-02");
        approx(low.value, 79.0);
        assert_eq!(low.date, "2026-01-05");
        let (high, low) = high_low(&bars, 2).unwrap();
        approx(high.value, 111.0);
        approx(low.value, 79.0);

        // Peak 120 → trough 80 is a 33.33% drawdown.
        approx(max_drawdown(&closes).unwrap(), 1.0 / 3.0);
        assert!(max_drawdown(&[100.0]).is_none());

        // [100, 110, 99] returns +10% then -10%: mean 0, sample var 0.02.
        approx(
            annualized_volatility(&[100.0, 110.0, 99.0]).unwrap(),
            (0.02f64 * 252.0).sqrt(),
        );
        // A constant daily return has zero volatility.
        approx(annualized_volatility(&[100.0, 101.0, 102.01]).unwrap(), 0.0);
        assert!(annualized_volatility(&[100.0, 101.0]).is_none());
        // Weekly/monthly bars scale by their own periods per year.
        approx(
            annualized_volatility_with(&[100.0, 110.0, 99.0], 52.0).unwrap(),
            (0.02f64 * 52.0).sqrt(),
        );
        assert!(annualized_volatility_with(&[100.0, 110.0, 99.0], 0.0).is_none());
    }

    #[test]
    fn compute_reports_missing_windows_for_short_series() {
        let bars = flat_bars(30, 10.0, 100.0);
        let set = compute(&bars).unwrap();
        assert_eq!(set.bars, 30);
        assert_eq!(set.last_date, "2026-01-30");
        assert_eq!(set.sma20, Some(10.0));
        assert_eq!(set.sma60, None);
        assert!(set.macd.is_none(), "30 < 34 closes");
        assert!(set.rsi14.is_some());
        assert!(set.atr14.is_some());
        assert_eq!(set.boll.unwrap().upper, 10.0);
        assert_eq!(set.return_20, Some(0.0));
        assert!(set.return_60.is_none());
        assert_eq!(set.max_drawdown, Some(0.0));
        assert_eq!(set.annual_volatility, Some(0.0));

        let full = flat_bars(260, 10.0, 100.0);
        let set = compute(&full).unwrap();
        assert_eq!(set.sma200, Some(10.0));
        assert!(set.macd.is_some());
        assert!(set.return_250.is_some());
        assert!(set.high_52w.is_some());

        assert!(compute(&[]).is_none());
        let mut bad = flat_bars(5, 10.0, 100.0);
        bad[4].close = f64::NAN;
        assert!(compute(&bad).is_none());
    }
}
