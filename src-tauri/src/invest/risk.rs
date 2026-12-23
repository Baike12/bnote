//! Return and risk figures of a dated price series, and of an asset against a
//! benchmark, computed from closes on the dates they share.
//!
//! Conventions (ported from TradingAgents' risk tool so readings line up):
//! simple daily returns between neighbouring closes; period returns are ratios
//! of closes; volatility is the sample standard deviation of daily returns times
//! the square root of the sessions in a year; VaR and expected shortfall are
//! historical, one day, stated as positive losses; Sortino divides the
//! annualized mean excess return by the downside deviation; Calmar divides the
//! annualized return by the depth of the deepest drawdown; a figure needs
//! enough returns to mean something, and is `None` with the reason otherwise.

use serde::Serialize;

use crate::invest::model::Bar;

/// A dated series of closes, oldest first, and the sessions in its year (252,
/// or 365 for crypto).
#[derive(Debug, Clone)]
pub struct PriceSeries {
    pub label: String,
    pub dates: Vec<String>,
    pub values: Vec<f64>,
    pub per_year: f64,
}

impl PriceSeries {
    pub fn from_bars(label: &str, bars: &[Bar]) -> Self {
        PriceSeries {
            label: label.to_string(),
            dates: bars.iter().map(|b| b.ts.clone()).collect(),
            values: bars.iter().map(|b| b.close).collect(),
            per_year: 252.0,
        }
    }
}

/// Returns needed: volatility, Sharpe and Sortino, VaR, expected shortfall
/// without a caveat, beta.
pub const LEAST_VOLATILITY: usize = 20;
pub const LEAST_VAR: usize = 100;
pub const LEAST_SHORTFALL: usize = 250;
pub const LEAST_BETA: usize = 60;
/// Calendar days a window must span for its return to be annualized.
const ANNUALIZED_DAYS: i64 = 90;
/// A daily fall this deep in adjusted closes is more likely an unadjusted split
/// than a move.
const SPLIT_LIKE: f64 = -0.45;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WindowReturn {
    pub window: String,
    pub from: String,
    pub return_pct: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DayMove {
    pub date: String,
    pub return_pct: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MaxDrawdown {
    pub depth_pct: f64,
    pub peak: String,
    pub trough: String,
    /// The first close at or above the peak after the trough; null when it has
    /// not recovered.
    pub recovered: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Risk {
    pub label: String,
    pub from: String,
    pub to: String,
    pub last_close: f64,
    /// Daily returns the figures come from.
    pub returns: usize,
    pub windows: Vec<WindowReturn>,
    /// Over the whole series, and annualized (geometric) when it spans at least
    /// 90 days.
    pub total_return_pct: f64,
    pub annualized_return_pct: Option<f64>,
    pub volatility_pct: Option<f64>,
    pub volatility_20d_pct: Option<f64>,
    pub max_drawdown: Option<MaxDrawdown>,
    pub var_95_1d_pct: Option<f64>,
    pub shortfall_95_1d_pct: Option<f64>,
    pub best_day: Option<DayMove>,
    pub worst_day: Option<DayMove>,
    pub sharpe: Option<f64>,
    pub sortino: Option<f64>,
    pub calmar: Option<f64>,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ExcessWindow {
    pub window: String,
    pub from: String,
    pub asset_pct: f64,
    pub benchmark_pct: f64,
    pub excess_pct: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Relative {
    pub asset: String,
    pub benchmark: String,
    pub from: String,
    pub to: String,
    pub returns: usize,
    pub beta: f64,
    pub beta_se: f64,
    pub correlation: f64,
    pub r_squared: f64,
    /// Annualized: Jensen's alpha against the risk-free rate given (excess
    /// return when it is 0).
    pub alpha_pct: f64,
    pub tracking_error_pct: f64,
    pub information_ratio: Option<f64>,
    /// The asset's return minus the benchmark's over each window, on the shared
    /// dates.
    pub excess: Vec<ExcessWindow>,
    pub notes: Vec<String>,
}

/// `value` to `digits` decimals, as figures are reported.
pub fn round_to(value: f64, digits: usize) -> f64 {
    format!("{value:.*}", digits).parse().unwrap_or(value)
}

/// Windows ending at the last date: the first day each starts on (calendar
/// months, ytd from January 1).
fn window_starts(to: &str) -> Option<Vec<(&'static str, String)>> {
    let (year, _, _) = parse_day(to)?;
    Some(vec![
        ("1 week", add_days(to, -7)?),
        ("1 month", sub_months(to, 1)?),
        ("3 months", sub_months(to, 3)?),
        ("6 months", sub_months(to, 6)?),
        ("year to date", format!("{:04}-12-31", year - 1)),
        ("1 year", sub_months(to, 12)?),
    ])
}

fn parse_day(iso: &str) -> Option<(i64, u32, u32)> {
    let mut parts = iso.split('-');
    let year: i64 = parts.next()?.parse().ok()?;
    let month: u32 = parts.next()?.parse().ok()?;
    let day: u32 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || !(1..=12).contains(&month) || day == 0 || day > 31 {
        return None;
    }
    Some((year, month, day))
}

fn is_leap(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap(year) => 29,
        2 => 28,
        _ => 30,
    }
}

/// Days since 1970-01-01 (Howard Hinnant's algorithm); None for a malformed or
/// impossible date.
fn days_from_civil(iso: &str) -> Option<i64> {
    let (y, m, d) = parse_day(iso)?;
    if d > days_in_month(y, m) {
        return None;
    }
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

fn civil_from_days(z: i64) -> String {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

/// The calendar day of a Unix timestamp (UTC), `YYYY-MM-DD`.
pub fn iso_from_unix(secs: i64) -> String {
    civil_from_days(secs.div_euclid(86_400))
}

pub fn add_days(iso: &str, days: i64) -> Option<String> {
    Some(civil_from_days(days_from_civil(iso)? + days))
}

pub fn sub_months(iso: &str, months: i64) -> Option<String> {
    let (year, month, day) = parse_day(iso)?;
    let total = year * 12 + (month as i64 - 1) - months;
    let ny = total.div_euclid(12);
    let nm = (total.rem_euclid(12) + 1) as u32;
    let nd = day.min(days_in_month(ny, nm));
    Some(format!("{ny:04}-{nm:02}-{nd:02}"))
}

pub fn days_between(from: &str, to: &str) -> Option<i64> {
    Some(days_from_civil(to)? - days_from_civil(from)?)
}

fn mean(values: &[f64]) -> f64 {
    values.iter().sum::<f64>() / values.len() as f64
}

fn deviation(values: &[f64]) -> f64 {
    let m = mean(values);
    (values.iter().map(|v| (v - m).powi(2)).sum::<f64>() / (values.len() - 1) as f64).sqrt()
}

fn simple_returns(values: &[f64]) -> Vec<f64> {
    values
        .windows(2)
        .map(|pair| pair[1] / pair[0] - 1.0)
        .collect()
}

/// The last date on or before `start`; none when the series starts after it.
fn base_index(dates: &[String], start: &str) -> Option<usize> {
    dates.iter().rposition(|date| date.as_str() <= start)
}

/// Returns over the windows the series reaches: from the last close on or
/// before each window's start.
fn window_returns(dates: &[String], closes: &[f64]) -> Vec<WindowReturn> {
    let Some(last) = closes.last().copied() else {
        return Vec::new();
    };
    let Some(to) = dates.last() else {
        return Vec::new();
    };
    let Some(starts) = window_starts(to) else {
        return Vec::new();
    };
    starts
        .into_iter()
        .filter_map(|(window, start)| {
            let at = base_index(dates, &start)?;
            let base = closes.get(at)?;
            if *base == 0.0 {
                return None;
            }
            Some(WindowReturn {
                window: window.to_string(),
                from: dates[at].clone(),
                return_pct: round_to((last / base - 1.0) * 100.0, 2),
            })
        })
        .collect()
}

/// The deepest fall from a running peak (a negative fraction), and the first
/// close back at or above that peak.
fn drawdown(dates: &[String], closes: &[f64]) -> Option<MaxDrawdown> {
    let mut peak = 0usize;
    let mut worst = (0.0_f64, 0usize, 0usize);
    for (i, close) in closes.iter().enumerate() {
        let peak_close = closes[peak];
        if *close > peak_close {
            peak = i;
        }
        let depth = close / closes[peak] - 1.0;
        if depth < worst.0 {
            worst = (depth, peak, i);
        }
    }
    if worst.0 >= 0.0 {
        return None;
    }
    let level = closes[worst.1];
    let back = closes
        .iter()
        .enumerate()
        .position(|(i, close)| i > worst.2 && *close >= level);
    Some(MaxDrawdown {
        depth_pct: round_to(worst.0 * 100.0, 2),
        peak: dates[worst.1].clone(),
        trough: dates[worst.2].clone(),
        recovered: back.and_then(|i| dates.get(i).cloned()),
    })
}

/// Risk figures of one series. `risk_free_pct` is a yearly percent (2 = 2%).
pub fn risk_of(series: &PriceSeries, risk_free_pct: f64) -> Result<Risk, String> {
    let closes = &series.values;
    let dates = &series.dates;
    if dates.len() != closes.len() {
        return Err(format!(
            "{} has {} dates and {} values; give one date per value",
            series.label,
            dates.len(),
            closes.len()
        ));
    }
    if closes.len() < 2 {
        return Err(format!(
            "{} has {} closes; returns need at least 2",
            series.label,
            closes.len()
        ));
    }
    if closes.iter().any(|close| *close <= 0.0) {
        return Err(format!(
            "{} has a close at or below zero, so its returns are not defined",
            series.label
        ));
    }
    let first = closes[0];
    let last = closes[closes.len() - 1];
    let from = dates[0].clone();
    let to = dates[dates.len() - 1].clone();
    let span = days_between(&from, &to).ok_or_else(|| {
        format!(
            "{}: dates {from}..{to} are not calendar dates",
            series.label
        )
    })?;
    let total = last / first - 1.0;
    let daily = simple_returns(closes);
    let n = daily.len();
    let mut notes: Vec<String> = Vec::new();
    let windows = window_returns(dates, closes);
    let volatility = (n >= LEAST_VOLATILITY).then(|| deviation(&daily) * series.per_year.sqrt());
    let recent: Vec<f64> = daily
        .iter()
        .rev()
        .take(LEAST_VOLATILITY)
        .copied()
        .rev()
        .collect();
    let volatility20 =
        (recent.len() >= LEAST_VOLATILITY).then(|| deviation(&recent) * series.per_year.sqrt());
    if volatility.is_none() {
        notes.push(format!(
            "volatility, Sharpe and Sortino need at least {LEAST_VOLATILITY} daily returns; there are {n}"
        ));
    }

    // Historical one-day VaR at 95%: the loss at the k-th worst return,
    // k = ceil(5% of n); expected shortfall is the mean loss over those k worst.
    let mut sorted = daily.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let k = ((0.05 * n as f64).ceil() as usize).clamp(1, n.max(1));
    let var = (n >= LEAST_VAR).then(|| -sorted[k - 1]);
    let shortfall = (n >= LEAST_VAR).then(|| -mean(&sorted[..k]));
    if n < LEAST_VAR {
        notes.push(format!(
            "VaR and expected shortfall need at least {LEAST_VAR} daily returns; there are {n}"
        ));
    } else if n < LEAST_SHORTFALL {
        notes.push(format!("expected shortfall rests on {k} worst days only"));
    }

    let rf_daily = risk_free_pct / 100.0 / series.per_year;
    let mean_daily = mean(&daily);
    let excess_daily = mean_daily - rf_daily;
    let sharpe = match volatility {
        Some(vol) if vol > 0.0 => Some((excess_daily * series.per_year) / vol),
        _ => None,
    };
    let shortfalls: Vec<f64> = daily
        .iter()
        .map(|r| (r - rf_daily).min(0.0).powi(2))
        .collect();
    let downside = (mean(&shortfalls) * series.per_year).sqrt();
    let sortino = match volatility {
        Some(_) if downside > 0.0 => Some((excess_daily * series.per_year) / downside),
        _ => None,
    };
    let annualized = if span >= ANNUALIZED_DAYS {
        Some((1.0 + total).powf(365.0 / span as f64) - 1.0)
    } else {
        None
    };
    let deepest = drawdown(dates, closes);
    let calmar = match (annualized, &deepest) {
        (Some(ann), Some(dd)) if dd.depth_pct < 0.0 => Some(ann / (-dd.depth_pct / 100.0)),
        _ => None,
    };

    let mut best = 0usize;
    let mut worst = 0usize;
    for (i, r) in daily.iter().enumerate() {
        if *r > daily[best] {
            best = i;
        }
        if *r < daily[worst] {
            worst = i;
        }
        if *r <= SPLIT_LIKE {
            notes.push(format!(
                "the {:.1}% move on {} looks like an unadjusted split or a data error; check it before relying on these figures",
                r * 100.0,
                dates[i + 1]
            ));
        }
    }
    let best_day = (daily[best] > 0.0).then(|| DayMove {
        date: dates[best + 1].clone(),
        return_pct: round_to(daily[best] * 100.0, 2),
    });
    let worst_day = (daily[worst] < 0.0).then(|| DayMove {
        date: dates[worst + 1].clone(),
        return_pct: round_to(daily[worst] * 100.0, 2),
    });

    Ok(Risk {
        label: series.label.clone(),
        from,
        to,
        last_close: last,
        returns: n,
        windows,
        total_return_pct: round_to(total * 100.0, 2),
        annualized_return_pct: annualized.map(|v| round_to(v * 100.0, 2)),
        volatility_pct: volatility.map(|v| round_to(v * 100.0, 2)),
        volatility_20d_pct: volatility20.map(|v| round_to(v * 100.0, 2)),
        max_drawdown: deepest,
        var_95_1d_pct: var.map(|v| round_to(v * 100.0, 2)),
        shortfall_95_1d_pct: shortfall.map(|v| round_to(v * 100.0, 2)),
        best_day,
        worst_day,
        sharpe: sharpe.map(|v| round_to(v, 3)),
        sortino: sortino.map(|v| round_to(v, 3)),
        calmar: calmar.map(|v| round_to(v, 3)),
        notes,
    })
}

/// The asset against the benchmark on the dates both have; `per_year` is the
/// shared calendar's.
pub fn relative_of(
    asset: &PriceSeries,
    benchmark: &PriceSeries,
    risk_free_pct: f64,
) -> Result<Relative, String> {
    if asset.dates.len() != asset.values.len() || benchmark.dates.len() != benchmark.values.len() {
        return Err("each series needs one date per value".to_string());
    }
    // Align on the dates both series carry, ascending by date.
    let mut dates: Vec<String> = Vec::new();
    let mut a: Vec<f64> = Vec::new();
    let mut b: Vec<f64> = Vec::new();
    let mut seen = std::collections::BTreeMap::new();
    for (i, date) in asset.dates.iter().enumerate() {
        seen.insert(date.clone(), asset.values[i]);
    }
    for (i, date) in benchmark.dates.iter().enumerate() {
        if let Some(value) = seen.get(date) {
            dates.push(date.clone());
            a.push(*value);
            b.push(benchmark.values[i]);
        }
    }
    if a.iter().chain(b.iter()).any(|close| *close <= 0.0) {
        return Err("a close at or below zero leaves returns undefined".to_string());
    }
    let ra = simple_returns(&a);
    let rb = simple_returns(&b);
    let n = ra.len();
    if n < LEAST_BETA {
        return Err(format!(
            "{} and {} share {n} daily returns; beta needs at least {LEAST_BETA} (a longer period)",
            asset.label, benchmark.label
        ));
    }
    let per_year = asset.per_year.min(benchmark.per_year);
    let mut notes: Vec<String> = Vec::new();
    if asset.per_year != benchmark.per_year {
        notes.push(format!(
            "aligned on the {per_year}-session calendar both trade on; a return across a gap spans several days"
        ));
    }
    let ma = mean(&ra);
    let mb = mean(&rb);
    let mut cov = 0.0;
    let mut vb = 0.0;
    let mut va = 0.0;
    for (x, y) in ra.iter().zip(rb.iter()) {
        cov += (x - ma) * (y - mb);
        vb += (y - mb).powi(2);
        va += (x - ma).powi(2);
    }
    if vb == 0.0 {
        return Err(format!(
            "{} does not move over these dates",
            benchmark.label
        ));
    }
    let beta = cov / vb;
    let residuals: Vec<f64> = ra
        .iter()
        .zip(rb.iter())
        .map(|(x, y)| x - ma - beta * (y - mb))
        .collect();
    let se = (residuals.iter().map(|e| e * e).sum::<f64>() / (n - 2) as f64 / vb).sqrt();
    let correlation = if va == 0.0 {
        0.0
    } else {
        cov / (va * vb).sqrt()
    };
    let rf = risk_free_pct / 100.0 / per_year;
    let alpha = (ma - rf - beta * (mb - rf)) * per_year;
    let active: Vec<f64> = ra.iter().zip(rb.iter()).map(|(x, y)| x - y).collect();
    let tracking_error = deviation(&active) * per_year.sqrt();
    let last_date = dates.last().cloned().unwrap_or_default();
    let excess = window_starts(&last_date)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|(window, start)| {
            let at = base_index(&dates, &start)?;
            let asset_return = a.last()? / a.get(at)? - 1.0;
            let benchmark_return = b.last()? / b.get(at)? - 1.0;
            Some(ExcessWindow {
                window: window.to_string(),
                from: dates.get(at)?.clone(),
                asset_pct: round_to(asset_return * 100.0, 2),
                benchmark_pct: round_to(benchmark_return * 100.0, 2),
                excess_pct: round_to((asset_return - benchmark_return) * 100.0, 2),
            })
        })
        .collect();
    if risk_free_pct == 0.0 {
        notes.push(
            "with a risk-free rate of 0, alpha is the return in excess of what beta explains, not Jensen's alpha against cash".to_string(),
        );
    }
    Ok(Relative {
        asset: asset.label.clone(),
        benchmark: benchmark.label.clone(),
        from: dates[0].clone(),
        to: last_date,
        returns: n,
        beta: round_to(beta, 4),
        beta_se: round_to(se, 4),
        correlation: round_to(correlation, 4),
        r_squared: round_to(correlation * correlation, 4),
        alpha_pct: round_to(alpha * 100.0, 2),
        tracking_error_pct: round_to(tracking_error * 100.0, 2),
        information_ratio: if tracking_error > 0.0 {
            Some(round_to((mean(&active) * per_year) / tracking_error, 3))
        } else {
            None
        },
        excess,
        notes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn series(label: &str, closes: &[f64], start_day: i64) -> PriceSeries {
        let dates = closes
            .iter()
            .enumerate()
            .map(|(i, _)| {
                let day = start_day + i as i64;
                // 2026-01-01 is day 20454 since the epoch.
                civil_from_days(20_454 + day - 1)
            })
            .collect();
        PriceSeries {
            label: label.into(),
            dates,
            values: closes.to_vec(),
            per_year: 252.0,
        }
    }

    #[test]
    fn civil_dates_round_trip_and_clamp_months() {
        assert_eq!(days_between("2026-01-01", "2026-01-08"), Some(7));
        assert_eq!(add_days("2026-01-31", 1), Some("2026-02-01".into()));
        assert_eq!(sub_months("2026-03-31", 1), Some("2026-02-28".into()));
        assert_eq!(sub_months("2024-03-31", 1), Some("2024-02-29".into()));
        assert_eq!(sub_months("2026-01-15", 1), Some("2025-12-15".into()));
        assert_eq!(days_between("2026-02-30", "2026-03-01"), None);
    }

    #[test]
    fn risk_figures_follow_the_definition() {
        // 21 rising closes from 100 to 120 gives 20 daily returns.
        let closes: Vec<f64> = (0..=20).map(|i| 100.0 + i as f64).collect();
        let risk = risk_of(&series("up", &closes, 1), 0.0).expect("risk");
        assert_eq!(risk.returns, 20);
        assert_eq!(risk.last_close, 120.0);
        assert_eq!(risk.total_return_pct, 20.0);
        assert_eq!(risk.max_drawdown, None, "a rising series never falls");
        assert!(risk.volatility_pct.is_some());
        assert!(risk.volatility_20d_pct.is_some());
        assert!(risk.var_95_1d_pct.is_none(), "VaR needs 100 returns");
        assert!(risk.notes.iter().any(|n| n.contains("VaR")));
        assert!(risk.windows.iter().any(|w| w.window == "1 week"));
        assert_eq!(
            risk.best_day.as_ref().map(|d| d.date.as_str()),
            Some("2026-01-02")
        );
        assert!(risk.annualized_return_pct.is_none(), "only 20 days span");
    }

    #[test]
    fn drawdown_finds_the_deepest_fall_and_recovery() {
        let dates: Vec<String> = (1..=6).map(|i| format!("2026-01-0{i}")).collect();
        let closes = [100.0, 120.0, 90.0, 100.0, 125.0, 130.0];
        let dd = drawdown(&dates, &closes).expect("drawdown");
        assert_eq!(dd.peak, "2026-01-02");
        assert_eq!(dd.trough, "2026-01-03");
        assert_eq!(dd.recovered.as_deref(), Some("2026-01-05"));
        assert!((dd.depth_pct + 25.0).abs() < 1e-9);
    }

    #[test]
    fn var_uses_the_worst_five_percent_of_returns() {
        let mut closes = vec![100.0];
        for i in 0..120 {
            let r = if i % 10 == 0 { -0.03 } else { 0.001 };
            closes.push(closes[closes.len() - 1] * (1.0 + r));
        }
        let risk = risk_of(&series("mix", &closes, 1), 0.0).expect("risk");
        assert!(risk.var_95_1d_pct.unwrap() > 0.0);
        assert!(risk.shortfall_95_1d_pct.unwrap() >= risk.var_95_1d_pct.unwrap());
        assert!(risk.notes.iter().any(|n| n.contains("worst days")));
    }

    #[test]
    fn relative_beta_is_one_against_itself_and_zero_alpha() {
        let closes: Vec<f64> = (0..80)
            .map(|i| 100.0 + 5.0 * (i as f64 * 0.3).sin())
            .collect();
        let asset = series("a", &closes, 1);
        let benchmark = series("b", &closes, 1);
        let rel = relative_of(&asset, &benchmark, 0.0).expect("relative");
        assert_eq!(rel.returns, 79);
        assert!((rel.beta - 1.0).abs() < 1e-9);
        assert!((rel.correlation - 1.0).abs() < 1e-9);
        assert_eq!(rel.alpha_pct, 0.0);
        assert_eq!(rel.tracking_error_pct, 0.0);
        assert_eq!(rel.information_ratio, None);
        assert!(rel.notes.iter().any(|n| n.contains("risk-free rate of 0")));
    }

    #[test]
    fn relative_needs_enough_shared_returns() {
        let closes: Vec<f64> = (0..30).map(|i| 100.0 + i as f64).collect();
        let err = relative_of(&series("a", &closes, 1), &series("b", &closes, 1), 0.0)
            .expect_err("needs 60 returns");
        assert!(err.contains("share 29 daily returns"));
        let none_moving = vec![100.0; 70];
        let err = relative_of(
            &series("a", &closes, 1),
            &series("flat", &none_moving, 1),
            0.0,
        );
        assert!(err.is_err());
    }
}
