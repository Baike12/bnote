//! Market-data tool answers: quote, price history, the standard technical
//! panel and indicator computations over time.

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::invest::indicators::{self, IndicatorName, IndicatorResult, Weight};
use crate::invest::instruments;
use crate::invest::kline::Period;
use crate::invest::research::{
    coverage, load_bars, mixed_sources_note, price_unit, sources_of, Answer, Target, TargetKind,
    SOURCE_LOCAL_DB,
};
use crate::invest::risk::{iso_from_unix, round_to};

pub const PERIOD_DAY: &str = "day";
pub const PERIOD_WEEK: &str = "week";
pub const PERIOD_MONTH: &str = "month";

fn period_text(period: Period) -> &'static str {
    match period {
        Period::Day => PERIOD_DAY,
        Period::Week => PERIOD_WEEK,
        Period::Month => PERIOD_MONTH,
    }
}

fn bar_json(bar: &crate::invest::model::Bar) -> Value {
    json!({
        "date": bar.ts,
        "open": bar.open,
        "high": bar.high,
        "low": bar.low,
        "close": bar.close,
        "volume": bar.volume,
        "amount": bar.amount,
    })
}

/// The latest quote: the newest snapshot plus the latest daily bar, with the
/// change against the previous close. A sector answers from its index bars.
pub fn quote(conn: &Connection, target: &Target) -> Result<Answer, String> {
    target.require_series()?;
    let label = target.label();
    let mut notes: Vec<String> = Vec::new();
    let close: Option<f64>;
    let prev_close_value: Option<f64>;
    let as_of: Option<String>;
    let snapshot: Option<Value>;
    let latest_bar: Option<Value>;
    let (bar_count, bar_from, bar_through, sources) = coverage(conn, target)?;
    match target.kind {
        TargetKind::Stock => {
            let snap = instruments::get_snapshot(conn, &target.market, &target.code)?;
            let recent =
                crate::invest::kline::query_bars(conn, &target.market, &target.code, "", "", 2)?;
            let last = recent.last();
            let prev = recent.first().filter(|_| recent.len() == 2);
            let snap_close = snap.as_ref().and_then(|s| s.price);
            close = last.map(|b| b.close).or(snap_close);
            prev_close_value = snap
                .as_ref()
                .and_then(|s| s.prev_close)
                .or_else(|| prev.map(|b| b.close));
            as_of = last
                .map(|b| b.ts.clone())
                .or_else(|| snap.as_ref().map(|s| iso_from_unix(s.fetched_at)));
            if snap.is_none() {
                notes.push(
                    "no snapshot row for this instrument locally; price is the latest daily close"
                        .to_string(),
                );
            }
            if last.is_none() && snap_close.is_some() {
                notes.push("no daily bars locally; price is the snapshot price".to_string());
            }
            snapshot = match &snap {
                Some(snap) => Some(
                    serde_json::to_value(snap)
                        .map_err(|e| format!("JSON_FAILED: snapshot: {e}"))?,
                ),
                None => None,
            };
            latest_bar = last.map(bar_json);
        }
        TargetKind::Sector => {
            let recent =
                crate::invest::sectors::query_bars(conn, &target.code, "", "", 2, Period::Day)?;
            let last = recent.last();
            let prev = recent.first().filter(|_| recent.len() == 2);
            close = last.map(|b| b.close);
            prev_close_value = prev.map(|b| b.close);
            as_of = last.map(|b| b.ts.clone());
            snapshot = None;
            latest_bar = last.map(bar_json);
            notes.push(
                "sector scope: values come from the sector index daily bars (source=sector_index); no stock snapshot".into(),
            );
        }
        _ => return Err("NO_SERIES: this scope has no quote".into()),
    }
    let Some(close) = close else {
        return Err(format!(
            "NO_DATA: the local database has no daily bars or snapshot for {label}; import market data first"
        ));
    };
    let change_pct = match prev_close_value {
        Some(prev) if prev > 0.0 => Some(round_to((close / prev - 1.0) * 100.0, 2)),
        _ => None,
    };
    if let Some(note) = mixed_sources_note(&sources) {
        notes.push(note);
    }
    let sector = target
        .sector_code
        .as_ref()
        .map(|code| json!({ "code": code, "name": target.sector_name }));
    let data = json!({
        "scope": target.scope,
        "kind": target.kind_text(),
        "name": target.name,
        "code": target.code,
        "market": target.market,
        "industry": target.industry,
        "sector": sector,
        "as_of": as_of,
        "close": close,
        "change_pct": change_pct,
        "latest_bar": latest_bar,
        "bars": { "count": bar_count, "from": bar_from, "through": bar_through, "sources": sources },
        "snapshot": snapshot,
        "units": format!(
            "prices are in {}; change_pct and ratios are percent numbers (1.23 means 1.23%); volume is in shares",
            price_unit(conn, target)
        ),
        "notes": notes,
    });
    Ok(Answer {
        label,
        as_of,
        source: SOURCE_LOCAL_DB,
        data,
    })
}

/// Daily (or resampled weekly/monthly) bars, oldest first, as aligned arrays
/// the model can read or pass to calc.
pub fn price_history(
    conn: &Connection,
    target: &Target,
    sessions: usize,
    period: Period,
) -> Result<Answer, String> {
    let bars = load_bars(conn, target, sessions, period)?;
    if bars.is_empty() {
        return Err(format!(
            "NO_DATA: the local database has no daily bars for {}; import market data first",
            target.label()
        ));
    }
    let sources = sources_of(&bars);
    let mut notes: Vec<String> =
        vec!["arrays align one-to-one in ascending date order; volume is in shares (not lots), amount is in yuan".to_string()];
    if let Some(note) = mixed_sources_note(&sources) {
        notes.push(note);
    }
    let last = bars.last();
    let first = bars.first();
    let change_pct = match (first, last) {
        (Some(first), Some(last)) if first.close > 0.0 => {
            Some(round_to((last.close / first.close - 1.0) * 100.0, 2))
        }
        _ => None,
    };
    let as_of = last.map(|b| b.ts.clone());
    let data = json!({
        "scope": target.scope,
        "kind": target.kind_text(),
        "name": target.name,
        "code": target.code,
        "period": period_text(period),
        "from": first.map(|b| b.ts.clone()),
        "through": as_of,
        "sessions": bars.len(),
        "last_close": last.map(|b| b.close),
        "change_pct": change_pct,
        "sources": sources,
        "dates": bars.iter().map(|b| b.ts.clone()).collect::<Vec<_>>(),
        "opens": bars.iter().map(|b| b.open).collect::<Vec<_>>(),
        "highs": bars.iter().map(|b| b.high).collect::<Vec<_>>(),
        "lows": bars.iter().map(|b| b.low).collect::<Vec<_>>(),
        "closes": bars.iter().map(|b| b.close).collect::<Vec<_>>(),
        "volumes": bars.iter().map(|b| b.volume).collect::<Vec<_>>(),
        "amounts": bars.iter().map(|b| b.amount).collect::<Vec<_>>(),
        "notes": notes,
    });
    let label = format!(
        "{} {} bars {}",
        target.label(),
        match period {
            Period::Day => "daily",
            Period::Week => "weekly",
            Period::Month => "monthly",
        },
        bars.len()
    );
    Ok(Answer {
        label,
        as_of,
        source: SOURCE_LOCAL_DB,
        data,
    })
}

fn latest_in(
    result: &Result<IndicatorResult, String>,
    column: &str,
    notes: &mut Vec<String>,
) -> Option<f64> {
    match result {
        Ok(result) => result
            .lines
            .iter()
            .find(|line| line.column == column)
            .and_then(|line| line.latest.as_ref())
            .map(|dated| dated.value),
        Err(error) => {
            if !notes.contains(error) {
                notes.push(error.clone());
            }
            None
        }
    }
}

fn relation(a: Option<f64>, b: Option<f64>) -> Option<&'static str> {
    let (a, b) = (a?, b?);
    Some(if a > b {
        "above"
    } else if a < b {
        "below"
    } else {
        "equal"
    })
}

/// The standard technical panel at the latest session: RSI, MACD, moving
/// averages, Bollinger bands, ATR, slow stochastic, ADX and rate of change.
/// Anything the history is too short for is left null with the reason in
/// `notes`.
pub fn technicals(conn: &Connection, target: &Target) -> Result<Answer, String> {
    let bars = crate::invest::research::daily_bars(conn, target)?;
    if bars.is_empty() {
        return Err(format!(
            "NO_DATA: the local database has no daily bars for {}; import market data first",
            target.label()
        ));
    }
    let dates = indicators::dates_of(&bars);
    let through = dates.last().cloned();
    let close = bars.last().map(|b| b.close).unwrap_or_default();
    let sources = sources_of(&bars);
    let mut notes: Vec<String> = Vec::new();
    let rsi = latest_in(
        &indicators::compute(&bars, IndicatorName::Rsi, &[14], 0),
        "rsi_14",
        &mut notes,
    );
    let macd = indicators::compute(&bars, IndicatorName::Macd, &[12, 26, 9], 0);
    let macd_line = latest_in(&macd, "macd_12_26_9", &mut notes);
    let macd_signal = latest_in(&macd, "macd_signal_12_26_9", &mut notes);
    let macd_hist = latest_in(&macd, "macd_histogram_12_26_9", &mut notes);
    let sma50 = latest_in(
        &indicators::compute(&bars, IndicatorName::Sma, &[50], 0),
        "sma_50",
        &mut notes,
    );
    let sma200 = latest_in(
        &indicators::compute(&bars, IndicatorName::Sma, &[200], 0),
        "sma_200",
        &mut notes,
    );
    let ema20 = latest_in(
        &indicators::compute(&bars, IndicatorName::Ema, &[20], 0),
        "ema_20",
        &mut notes,
    );
    let bb = indicators::compute(&bars, IndicatorName::Bollinger, &[20], 0);
    let bb_upper = latest_in(&bb, "bb_upper_20", &mut notes);
    let bb_middle = latest_in(&bb, "bb_middle_20", &mut notes);
    let bb_lower = latest_in(&bb, "bb_lower_20", &mut notes);
    let bb_percent_b = latest_in(&bb, "bb_percent_b_20", &mut notes);
    let bb_bandwidth = latest_in(&bb, "bb_bandwidth_20", &mut notes);
    let atr14 = latest_in(
        &indicators::compute(&bars, IndicatorName::Atr, &[14], 0),
        "atr_14",
        &mut notes,
    );
    let atr5 = latest_in(
        &indicators::compute(&bars, IndicatorName::Atr, &[5], 0),
        "atr_5",
        &mut notes,
    );
    let stoch = indicators::compute(&bars, IndicatorName::Stochastic, &[14, 3], 0);
    let stoch_k = latest_in(&stoch, "stoch_k_14_3", &mut notes);
    let stoch_d = latest_in(&stoch, "stoch_d_14_3", &mut notes);
    let adx_result = indicators::compute(&bars, IndicatorName::Adx, &[14], 0);
    let adx = latest_in(&adx_result, "adx_14", &mut notes);
    let plus_di = latest_in(&adx_result, "plus_di_14", &mut notes);
    let minus_di = latest_in(&adx_result, "minus_di_14", &mut notes);
    let roc1 = latest_in(
        &indicators::compute(&bars, IndicatorName::Roc, &[1], 0),
        "roc_1",
        &mut notes,
    );
    let roc20 = latest_in(
        &indicators::compute(&bars, IndicatorName::Roc, &[20], 0),
        "roc_20",
        &mut notes,
    );
    if let Some(note) = mixed_sources_note(&sources) {
        notes.push(note);
    }
    let data = json!({
        "scope": target.scope,
        "kind": target.kind_text(),
        "name": target.name,
        "code": target.code,
        "as_of": through,
        "close": close,
        "bars": bars.len(),
        "sources": sources,
        "rsi_14": rsi,
        "macd": { "line": macd_line, "signal": macd_signal, "histogram": macd_hist },
        "sma_50": sma50,
        "sma_200": sma200,
        "price_vs_sma50": relation(Some(close), sma50),
        "price_vs_sma200": relation(Some(close), sma200),
        "sma50_vs_sma200": relation(sma50, sma200),
        "ema_20": ema20,
        "bollinger_20": {
            "upper": bb_upper,
            "middle": bb_middle,
            "lower": bb_lower,
            "percent_b": bb_percent_b,
            "bandwidth_pct": bb_bandwidth,
        },
        "atr_14": atr14,
        "atr_5": atr5,
        "atr_14_pct": atr14.map(|v| if close > 0.0 { round_to(v / close * 100.0, 2) } else { 0.0 }),
        "stochastic_14_3": { "k": stoch_k, "d": stoch_d },
        "adx_14": { "adx": adx, "plus_di": plus_di, "minus_di": minus_di },
        "roc_1": roc1,
        "roc_20": roc20,
        "notes": notes,
    });
    Ok(Answer {
        label: target.label(),
        as_of: through,
        source: SOURCE_LOCAL_DB,
        data,
    })
}

/// One indicator asked for: its name and optional periods (defaults when
/// omitted).
#[derive(Debug, Clone)]
pub struct IndicatorRequest {
    pub name: IndicatorName,
    pub periods: Option<Vec<usize>>,
}

fn indicator_label(name: IndicatorName, periods: &[usize]) -> String {
    format!(
        "{}({})",
        name.text().to_uppercase(),
        periods
            .iter()
            .map(usize::to_string)
            .collect::<Vec<_>>()
            .join(", ")
    )
}

fn weight_text(weight: Weight) -> &'static str {
    match weight {
        Weight::Lead => "lead",
        Weight::Facts => "facts",
        Weight::Latest => "latest",
    }
}

fn dated_json(dated: &indicators::Dated) -> Value {
    json!({ "date": dated.date, "value": dated.value })
}

fn facts_json(facts: &indicators::Facts) -> Value {
    json!({
        "values": facts.values,
        "start": dated_json(&facts.start),
        "end": dated_json(&facts.end),
        "change": facts.change,
        "min": dated_json(&facts.min),
        "max": dated_json(&facts.max),
        "slope": facts.slope,
    })
}

fn result_json(result: &IndicatorResult, dates: &[String]) -> Value {
    let lines: Vec<Value> = result
        .lines
        .iter()
        .map(|line| {
            let mut recent: Vec<Value> = dates
                .iter()
                .zip(line.values.iter())
                .filter_map(|(date, value)| {
                    value.map(|value| json!({ "date": date, "value": value }))
                })
                .collect();
            if recent.len() > 8 {
                recent = recent.split_off(recent.len() - 8);
            }
            json!({
                "column": line.column,
                "label": line.label,
                "weight": weight_text(line.weight),
                "latest": line.latest.as_ref().map(dated_json),
                "facts": line.facts.as_ref().map(facts_json),
                "recent": recent,
            })
        })
        .collect();
    let crossings: Vec<Value> = result
        .crossings
        .iter()
        .map(|crossing| {
            let events: Vec<Value> = crossing
                .events
                .iter()
                .map(|(date, event)| json!({ "date": date, "event": event }))
                .collect();
            json!({
                "kind": crossing.kind,
                "since": crossing.since,
                "side": crossing.side.map(|side| side.word()),
                "total": crossing.total,
                "events": events,
            })
        })
        .collect();
    json!({
        "name": result.name.text(),
        "periods": result.periods,
        "label": result.label,
        "definition": result.definition,
        "needs": result.needs,
        "lines": lines,
        "crossings": crossings,
    })
}

/// Indicators over time, each with its definition, latest value, the facts of
/// its window, the recent values and dated crossings.
pub fn indicators(
    conn: &Connection,
    target: &Target,
    requests: &[IndicatorRequest],
    from: Option<&str>,
    sessions: usize,
) -> Result<Answer, String> {
    if requests.is_empty() || requests.len() > 6 {
        return Err("INVALID_INPUT: indicators needs 1 to 6 indicators".to_string());
    }
    let bars = crate::invest::research::daily_bars(conn, target)?;
    if bars.is_empty() {
        return Err(format!(
            "NO_DATA: the local database has no daily bars for {}; import market data first",
            target.label()
        ));
    }
    let dates = indicators::dates_of(&bars);
    let from_idx = match from.map(str::trim).filter(|s| !s.is_empty()) {
        Some(day) => {
            if !crate::invest::research::is_day(day) {
                return Err(format!(
                    "INVALID_INPUT: from must be a YYYY-MM-DD date, got {day}"
                ));
            }
            match dates.iter().position(|ts| ts.as_str() >= day) {
                Some(index) => index,
                None => {
                    return Err(format!(
                        "NO_DATA: from {day} is later than the last trading day {}",
                        dates.last().cloned().unwrap_or_default()
                    ))
                }
            }
        }
        None => 0,
    };
    let window = &bars[bars.len().saturating_sub(sessions.clamp(2, 5000))..];
    let window_dates = &dates[dates.len().saturating_sub(window.len())..];
    let window_from_idx = from_idx.saturating_sub(dates.len() - window.len());
    let sources = sources_of(window);
    let mut notes: Vec<String> = Vec::new();
    if let Some(note) = mixed_sources_note(&sources) {
        notes.push(note);
    }
    let mut results = Vec::new();
    for request in requests {
        let periods = request
            .periods
            .clone()
            .unwrap_or_else(|| request.name.defaults().to_vec());
        let label = indicator_label(request.name, &periods);
        match indicators::compute(window, request.name, &periods, window_from_idx) {
            Ok(result) => results.push(result_json(&result, window_dates)),
            Err(error) => results.push(json!({ "label": label, "error": error })),
        }
    }
    let as_of = window_dates.last().cloned();
    let facts_from = window_dates.get(window_from_idx).cloned();
    let summary_names = requests
        .iter()
        .map(|request| {
            indicator_label(
                request.name,
                request
                    .periods
                    .as_deref()
                    .unwrap_or_else(|| request.name.defaults()),
            )
        })
        .collect::<Vec<_>>()
        .join(", ");
    let data = json!({
        "scope": target.scope,
        "kind": target.kind_text(),
        "name": target.name,
        "code": target.code,
        "through": as_of,
        "facts_from": facts_from,
        "bars": window.len(),
        "sources": sources,
        "results": results,
        "notes": notes,
    });
    Ok(Answer {
        label: format!("{} {}", target.label(), summary_names),
        as_of,
        source: SOURCE_LOCAL_DB,
        data,
    })
}
