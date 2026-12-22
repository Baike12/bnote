//! Technical indicators over daily bars and the facts about their windows.
//!
//! Conventions follow TA-Lib where a published definition leaves a choice:
//! Wilder's RSI/ATR/ADX smoothing and seeding, EMA seeded with the simple
//! mean, Bollinger bands at 2 population standard deviations, Lane's slow
//! stochastic. Every value is `None` until there are enough bars for it
//! (warm-up), and where its formula is undefined (a zero range). Ported from
//! the definitions TradingAgents uses so readings behave the same way.

use crate::invest::model::Bar;

/// A value per session, `None` where there is none.
pub type Values = Vec<Option<f64>>;

/// A value on its date.
#[derive(Debug, Clone, PartialEq)]
pub struct Dated {
    pub date: String,
    pub value: f64,
}

/// What a line did over the window: its value count and the least-squares
/// slope per session.
#[derive(Debug, Clone, PartialEq)]
pub struct Facts {
    pub values: usize,
    pub start: Dated,
    pub end: Dated,
    pub change: f64,
    pub min: Dated,
    pub max: Dated,
    pub slope: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Above,
    Below,
}

impl Side {
    pub fn word(self) -> &'static str {
        match self {
            Side::Above => "above",
            Side::Below => "below",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Crossing {
    pub date: String,
    pub side: Side,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Crossings {
    pub since: Option<String>,
    pub side: Option<Side>,
    pub crossings: Vec<Crossing>,
}

/// The second operand of a crossing: a fixed level or another line.
pub enum CrossB<'a> {
    Level(f64),
    Line(&'a [Option<f64>]),
}

pub fn dates_of(bars: &[Bar]) -> Vec<String> {
    bars.iter().map(|bar| bar.ts.clone()).collect()
}

pub fn closes_of(bars: &[Bar]) -> Vec<f64> {
    bars.iter().map(|bar| bar.close).collect()
}

pub fn highs_of(bars: &[Bar]) -> Vec<f64> {
    bars.iter().map(|bar| bar.high).collect()
}

pub fn lows_of(bars: &[Bar]) -> Vec<f64> {
    bars.iter().map(|bar| bar.low).collect()
}

pub fn volumes_of(bars: &[Bar]) -> Vec<f64> {
    bars.iter().map(|bar| bar.volume).collect()
}

// Moving averages --------------------------------------------------------------------------------

pub fn sma(values: &[f64], n: usize) -> Values {
    let mut out = vec![None; values.len()];
    if n == 0 || values.len() < n {
        return out;
    }
    for i in (n - 1)..values.len() {
        let sum: f64 = values[i + 1 - n..=i].iter().sum();
        out[i] = Some(sum / n as f64);
    }
    out
}

/// Exponential moving average of alpha 2 / (n + 1), seeded with the simple
/// mean of the n values ending at `seed_end` (TA-Lib's seeding).
fn ema_seeded(values: &[f64], n: usize, seed_end: usize) -> Values {
    let mut out = vec![None; values.len()];
    if n == 0 || seed_end >= values.len() || seed_end + 1 < n {
        return out;
    }
    let start = seed_end + 1 - n;
    let mut level: f64 = values[start..=seed_end].iter().sum::<f64>() / n as f64;
    out[seed_end] = Some(level);
    let alpha = 2.0 / (n as f64 + 1.0);
    for (i, value) in values.iter().enumerate().skip(seed_end + 1) {
        level = (value - level) * alpha + level;
        out[i] = Some(level);
    }
    out
}

pub fn ema(values: &[f64], n: usize) -> Values {
    if n == 0 {
        return vec![None; values.len()];
    }
    ema_seeded(values, n, n - 1)
}

// Momentum ---------------------------------------------------------------------------------------

/// Wilder's relative strength index: 100 × average gain / (average gain +
/// average loss) of close changes, seeded with the plain mean of the first n
/// changes and smoothed with alpha 1 / n (TA-Lib).
pub fn rsi(closes: &[f64], n: usize) -> Values {
    let mut out = vec![None; closes.len()];
    if n == 0 || closes.len() <= n {
        return out;
    }
    let strength = |gain: f64, loss: f64| -> Option<f64> {
        if gain + loss == 0.0 {
            None
        } else {
            Some(100.0 * gain / (gain + loss))
        }
    };
    let mut gain = 0.0;
    let mut loss = 0.0;
    for i in 1..=n {
        let change = closes[i] - closes[i - 1];
        if change < 0.0 {
            loss -= change;
        } else {
            gain += change;
        }
    }
    gain /= n as f64;
    loss /= n as f64;
    out[n] = strength(gain, loss);
    for i in (n + 1)..closes.len() {
        let change = closes[i] - closes[i - 1];
        gain *= (n - 1) as f64;
        loss *= (n - 1) as f64;
        if change < 0.0 {
            loss -= change;
        } else {
            gain += change;
        }
        gain /= n as f64;
        loss /= n as f64;
        out[i] = strength(gain, loss);
    }
    out
}

pub struct Macd {
    pub line: Values,
    pub signal: Values,
    pub histogram: Values,
}

/// Appel's MACD: the fast EMA minus the slow one, both starting on the slow
/// one's first session; the signal is the EMA of the line, seeded after the
/// line's first `signal` values.
pub fn macd(closes: &[f64], fast: usize, slow: usize, signal: usize) -> Macd {
    let len = closes.len();
    let empty = || vec![None; len];
    if fast == 0 || slow == 0 || signal == 0 || fast >= slow || slow > len {
        return Macd {
            line: empty(),
            signal: empty(),
            histogram: empty(),
        };
    }
    let first = slow - 1;
    let slow_line = ema(closes, slow);
    let fast_line = ema_seeded(closes, fast, first);
    let mut line = empty();
    for (i, slot) in line.iter_mut().enumerate().skip(first) {
        if let (Some(fast), Some(slow)) = (fast_line[i], slow_line[i]) {
            *slot = Some(fast - slow);
        }
    }
    let tail: Vec<f64> = line[first..].iter().filter_map(|v| *v).collect();
    let tail_signal = ema(&tail, signal);
    let mut signal_line = empty();
    for (offset, value) in tail_signal.into_iter().enumerate() {
        if let Some(value) = value {
            if let Some(slot) = signal_line.get_mut(first + offset) {
                *slot = Some(value);
            }
        }
    }
    let histogram = line
        .iter()
        .zip(signal_line.iter())
        .map(|(line, signal)| match (line, signal) {
            (Some(line), Some(signal)) => Some(line - signal),
            _ => None,
        })
        .collect();
    Macd {
        line,
        signal: signal_line,
        histogram,
    }
}

/// Rate of change: percent change of the close over n sessions,
/// 100 × (close / close n sessions earlier - 1), as TA-Lib's ROC.
pub fn roc(closes: &[f64], n: usize) -> Values {
    let mut out = vec![None; closes.len()];
    if n == 0 {
        return out;
    }
    for i in n..closes.len() {
        let before = closes[i - n];
        if before > 0.0 {
            out[i] = Some((closes[i] / before - 1.0) * 100.0);
        }
    }
    out
}

pub struct Stochastic {
    pub k: Values,
    pub d: Values,
}

fn mean_of_defined(values: &[Option<f64>], n: usize) -> Values {
    let mut out = vec![None; values.len()];
    if n == 0 {
        return out;
    }
    for i in (n - 1)..values.len() {
        let window = &values[i + 1 - n..=i];
        if window.iter().all(Option::is_some) {
            let sum: f64 = window.iter().filter_map(|v| *v).sum();
            out[i] = Some(sum / n as f64);
        }
    }
    out
}

/// Lane's slow stochastic: %K is the close's position in the last n sessions'
/// high-low range, smoothed by a simple mean over `smooth`; %D is the simple
/// mean of %K over `smooth`.
pub fn stochastic(
    highs: &[f64],
    lows: &[f64],
    closes: &[f64],
    n: usize,
    smooth: usize,
) -> Stochastic {
    let mut raw = vec![None; closes.len()];
    if n > 0 {
        for i in (n - 1)..closes.len() {
            let window_high = highs[i + 1 - n..=i]
                .iter()
                .copied()
                .fold(f64::NEG_INFINITY, f64::max);
            let window_low = lows[i + 1 - n..=i]
                .iter()
                .copied()
                .fold(f64::INFINITY, f64::min);
            if window_high != window_low {
                raw[i] = Some((closes[i] - window_low) / (window_high - window_low) * 100.0);
            }
        }
    }
    let k = mean_of_defined(&raw, smooth);
    let d = mean_of_defined(&k, smooth);
    Stochastic { k, d }
}

// Volatility -------------------------------------------------------------------------------------

pub struct Bollinger {
    pub upper: Values,
    pub middle: Values,
    pub lower: Values,
    pub percent_b: Values,
    pub bandwidth: Values,
}

/// Bollinger bands: the simple mean of the last n closes, with bands k
/// population standard deviations above and below; %B places the close
/// between the bands, bandwidth is the bands' distance as a percent of the
/// middle.
pub fn bollinger(closes: &[f64], n: usize, k: f64) -> Bollinger {
    let middle = sma(closes, n);
    let width: Values = middle
        .iter()
        .enumerate()
        .map(|(i, mean)| {
            let mean = (*mean)?;
            if n == 0 || i + 1 < n {
                return None;
            }
            let variance = closes[i + 1 - n..=i]
                .iter()
                .map(|close| (close - mean).powi(2))
                .sum::<f64>()
                / n as f64;
            Some(k * variance.sqrt())
        })
        .collect();
    let upper = middle
        .iter()
        .zip(width.iter())
        .map(|(mean, spread)| Some((*mean)? + (*spread)?))
        .collect();
    let lower = middle
        .iter()
        .zip(width.iter())
        .map(|(mean, spread)| Some((*mean)? - (*spread)?))
        .collect();
    let percent_b = closes
        .iter()
        .enumerate()
        .map(|(i, close)| {
            let spread = width.get(i).copied().flatten()?;
            if spread == 0.0 {
                return None;
            }
            let low = middle.get(i).copied().flatten()? - spread;
            Some((close - low) / (2.0 * spread))
        })
        .collect();
    let bandwidth = middle
        .iter()
        .zip(width.iter())
        .map(|(mean, spread)| {
            let mean = (*mean)?;
            if mean == 0.0 {
                return None;
            }
            Some((2.0 * (*spread)? / mean) * 100.0)
        })
        .collect();
    Bollinger {
        upper,
        middle,
        lower,
        percent_b,
        bandwidth,
    }
}

fn true_range(highs: &[f64], lows: &[f64], closes: &[f64], i: usize) -> Option<f64> {
    let high = *highs.get(i)?;
    let low = *lows.get(i)?;
    let prior = *closes.get(i.checked_sub(1)?)?;
    Some(
        (high - low)
            .max((high - prior).abs())
            .max((low - prior).abs()),
    )
}

/// Wilder's average true range: the true range smoothed with alpha 1 / n,
/// seeded with the mean of the first n true ranges (from the second session).
pub fn atr(highs: &[f64], lows: &[f64], closes: &[f64], n: usize) -> Values {
    let mut out = vec![None; closes.len()];
    if n == 0 || closes.len() <= n {
        return out;
    }
    let mut level = 0.0;
    for i in 1..=n {
        level += true_range(highs, lows, closes, i).unwrap_or(0.0);
    }
    level /= n as f64;
    out[n] = Some(level);
    for i in (n + 1)..closes.len() {
        let tr = true_range(highs, lows, closes, i).unwrap_or(0.0);
        level = (level * (n - 1) as f64 + tr) / n as f64;
        out[i] = Some(level);
    }
    out
}

pub struct Adx {
    pub plus: Values,
    pub minus: Values,
    pub adx: Values,
}

/// Wilder's directional movement: +DI and -DI are the smoothed upward and
/// downward moves as a percent of the smoothed true range; ADX is the
/// smoothed 100 × |+DI - -DI| / (+DI + -DI).
pub fn adx(highs: &[f64], lows: &[f64], closes: &[f64], n: usize) -> Adx {
    let len = closes.len();
    let mut plus = vec![None; len];
    let mut minus = vec![None; len];
    let mut index = vec![None; len];
    if n == 0 || len < 2 * n {
        return Adx {
            plus,
            minus,
            adx: index,
        };
    }
    let mut up = 0.0;
    let mut down = 0.0;
    let mut range = 0.0;
    let mut indexes = 0.0;
    let mut level = 0.0;
    for i in 1..len {
        let rise = highs.get(i).copied().unwrap_or(0.0) - highs.get(i - 1).copied().unwrap_or(0.0);
        let fall = lows.get(i - 1).copied().unwrap_or(0.0) - lows.get(i).copied().unwrap_or(0.0);
        let up_move = if rise > 0.0 && rise > fall { rise } else { 0.0 };
        let down_move = if fall > 0.0 && fall > rise { fall } else { 0.0 };
        let tr = true_range(highs, lows, closes, i).unwrap_or(0.0);
        if i < n {
            up += up_move;
            down += down_move;
            range += tr;
            continue;
        }
        up = up - up / n as f64 + up_move;
        down = down - down / n as f64 + down_move;
        range = range - range / n as f64 + tr;
        let plus_di = if range == 0.0 {
            0.0
        } else {
            100.0 * up / range
        };
        let minus_di = if range == 0.0 {
            0.0
        } else {
            100.0 * down / range
        };
        plus[i] = Some(plus_di);
        minus[i] = Some(minus_di);
        let total = plus_di + minus_di;
        let spread = if total == 0.0 {
            0.0
        } else {
            100.0 * (plus_di - minus_di).abs() / total
        };
        if i < 2 * n - 1 {
            indexes += spread;
        } else if i == 2 * n - 1 {
            level = (indexes + spread) / n as f64;
        } else {
            level = (level * (n - 1) as f64 + spread) / n as f64;
        }
        if i >= 2 * n - 1 {
            index[i] = Some(level);
        }
    }
    Adx {
        plus,
        minus,
        adx: index,
    }
}

// Facts over a window ----------------------------------------------------------------------------

/// The facts of a line's values from session `from` on; `None` when it has
/// no value there.
pub fn facts_of(dates: &[String], values: &[Option<f64>], from: usize) -> Option<Facts> {
    let mut points: Vec<(usize, f64)> = Vec::new();
    for (i, value) in values.iter().enumerate().skip(from) {
        if let Some(value) = value {
            points.push((i, *value));
        }
    }
    let first = *points.first()?;
    let last = *points.last()?;
    let mut min = first;
    let mut max = first;
    for point in &points {
        if point.1 < min.1 {
            min = *point;
        }
        if point.1 > max.1 {
            max = *point;
        }
    }
    let mean_i = points.iter().map(|p| p.0 as f64).sum::<f64>() / points.len() as f64;
    let mean_v = points.iter().map(|p| p.1).sum::<f64>() / points.len() as f64;
    let spread: f64 = points.iter().map(|p| (p.0 as f64 - mean_i).powi(2)).sum();
    let slope = if spread == 0.0 {
        None
    } else {
        Some(
            points
                .iter()
                .map(|p| (p.0 as f64 - mean_i) * (p.1 - mean_v))
                .sum::<f64>()
                / spread,
        )
    };
    let dated = |point: (usize, f64)| Dated {
        date: dates.get(point.0).cloned().unwrap_or_default(),
        value: point.1,
    };
    Some(Facts {
        values: points.len(),
        start: dated(first),
        end: dated(last),
        change: last.1 - first.1,
        min: dated(min),
        max: dated(max),
        slope,
    })
}

/// The last value of a line, with its date.
pub fn latest_of(dates: &[String], values: &[Option<f64>]) -> Option<Dated> {
    for (i, value) in values.iter().enumerate().rev() {
        if let Some(value) = value {
            return Some(Dated {
                date: dates.get(i).cloned().unwrap_or_default(),
                value: *value,
            });
        }
    }
    None
}

/// The sessions from `from` on where line `a` moved to the other side of `b`
/// (a line or a level): the first session on the new side, after one on the
/// other side. Sessions where they are equal, or either is missing, do not
/// count as a side.
pub fn crossings_of(dates: &[String], a: &[Option<f64>], b: CrossB<'_>, from: usize) -> Crossings {
    let mut crossings = Vec::new();
    let mut since: Option<String> = None;
    let mut side = 0i8;
    for (i, x) in a.iter().enumerate() {
        let Some(x) = x else { continue };
        let y = match &b {
            CrossB::Level(level) => Some(*level),
            CrossB::Line(line) => line.get(i).copied().flatten(),
        };
        let Some(y) = y else { continue };
        if i >= from && since.is_none() {
            since = dates.get(i).cloned();
        }
        if *x == y {
            continue;
        }
        let now = if *x > y { 1 } else { -1 };
        if side != 0 && now != side && i >= from {
            crossings.push(Crossing {
                date: dates.get(i).cloned().unwrap_or_default(),
                side: if now > 0 { Side::Above } else { Side::Below },
            });
        }
        side = now;
    }
    Crossings {
        since,
        side: match side {
            1 => Some(Side::Above),
            -1 => Some(Side::Below),
            _ => None,
        },
        crossings,
    }
}

// Indicators as asked ----------------------------------------------------------------------------

pub mod compute;

pub use compute::*;

#[cfg(test)]
mod tests;
