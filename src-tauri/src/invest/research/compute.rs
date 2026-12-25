//! Compute tool answers over the local database: arithmetic expressions over a
//! target's series, and return/risk figures with an optional benchmark.

use std::collections::BTreeMap;

use rusqlite::Connection;
use serde_json::{json, Value as Json};

use crate::invest::expression::{self, Value};
use crate::invest::kline::{self, Period};
use crate::invest::research::{
    daily_bars, load_bars, mixed_sources_note, price_unit, sources_of, Answer, Target, TargetKind,
    SOURCE_COMPUTED,
};
use crate::invest::risk::{self, PriceSeries};
use crate::invest::sectors;

/// The most values a calc result may return as a list: an expression over a
/// whole series is an aggregation or a slice, not a dump of thousands of rows.
const CALC_MAX_VALUES: usize = 240;

/// Evaluates an expression over the target's daily series: `closes`, `opens`,
/// `highs`, `lows`, `volumes` and (when every bar carries one) `amounts`.
pub fn calc(
    conn: &Connection,
    target: &Target,
    expression_text: &str,
    sessions: usize,
) -> Result<Answer, String> {
    let text = expression_text.trim();
    if text.is_empty() {
        return Err("INVALID_INPUT: expression cannot be empty".to_string());
    }
    if text.chars().count() > 2000 {
        return Err("INVALID_INPUT: expression is too long (2000 characters at most)".to_string());
    }
    let bars = load_bars(conn, target, sessions, Period::Day)?;
    if bars.is_empty() {
        return Err(format!(
            "NO_DATA: the local database has no daily bars for {}; import market data first",
            target.label()
        ));
    }
    let mut vars: BTreeMap<String, Value> = BTreeMap::new();
    vars.insert(
        "opens".into(),
        Value::Series(bars.iter().map(|b| b.open).collect()),
    );
    vars.insert(
        "highs".into(),
        Value::Series(bars.iter().map(|b| b.high).collect()),
    );
    vars.insert(
        "lows".into(),
        Value::Series(bars.iter().map(|b| b.low).collect()),
    );
    vars.insert(
        "closes".into(),
        Value::Series(bars.iter().map(|b| b.close).collect()),
    );
    vars.insert(
        "volumes".into(),
        Value::Series(bars.iter().map(|b| b.volume).collect()),
    );
    let mut notes: Vec<String> = Vec::new();
    let amounts: Option<Vec<f64>> = bars.iter().map(|b| b.amount).collect();
    match amounts {
        Some(amounts) => {
            vars.insert("amounts".into(), Value::Series(amounts));
        }
        None => notes.push(
            "some trading days are missing amount; the amounts variable is not provided"
                .to_string(),
        ),
    }
    let first = bars.first().map(|b| b.ts.clone()).unwrap_or_default();
    let last = bars.last().map(|b| b.ts.clone()).unwrap_or_default();
    let names: Vec<&str> = vars.keys().map(String::as_str).collect();
    notes.push(format!(
        "available variables: {} ({} daily bars, {} to {}); prices are in {}, volumes are in shares; percent changes are in percentage points (pct_change(10, 11) = 10)",
        names.join(", "),
        bars.len(),
        first,
        last,
        price_unit(conn, target)
    ));
    let value = expression::evaluate(text, &vars).map_err(|e| format!("CALC_ERROR: {e}"))?;
    let value_json = match value {
        Value::Number(number) => json!(number),
        Value::Series(values) | Value::List(values) => {
            if values.len() > CALC_MAX_VALUES {
                return Err(format!(
                    "CALC_ERROR: the result is a series of {} values and the output limit is {CALC_MAX_VALUES}; use an aggregate (sum/mean/stdev, ...) or a slice (such as closes[-20:]) to keep only what you need",
                    values.len()
                ));
            }
            json!(values)
        }
    };
    let label = if text.chars().count() > 80 {
        format!("{}…", text.chars().take(80).collect::<String>())
    } else {
        text.to_string()
    };
    let data = json!({
        "scope": target.scope,
        "name": target.name,
        "code": target.code,
        "expression": text,
        "value": value_json,
        "sessions": bars.len(),
        "from": first,
        "through": last,
        "notes": notes,
    });
    Ok(Answer {
        label,
        as_of: Some(last),
        source: SOURCE_COMPUTED,
        data,
    })
}

/// Return and risk figures of the target, plus its relative figures against a
/// benchmark: an explicit `benchmark` scope, or — for a stock whose sector has
/// index bars — the sector itself.
pub fn returns_risk(
    conn: &Connection,
    target: &Target,
    benchmark: Option<&Target>,
    risk_free_pct: f64,
    sessions: usize,
) -> Result<Answer, String> {
    target.require_series()?;
    if !risk_free_pct.is_finite() || risk_free_pct.abs() > 100.0 {
        return Err(
            "INVALID_INPUT: risk_free must be a percent number (2 means 2%), in the range -100 to 100"
                .to_string(),
        );
    }
    let bars = load_bars(conn, target, sessions, Period::Day)?;
    if bars.len() < 2 {
        return Err(format!(
            "NOT_ENOUGH_DATA: {} has only {} daily bars; risk metrics need at least 2",
            target.label(),
            bars.len()
        ));
    }
    let asset = PriceSeries::from_bars(&target.label(), &bars);
    let risk = risk::risk_of(&asset, risk_free_pct).map_err(|e| format!("RISK_ERROR: {e}"))?;
    let mut notes: Vec<String> = Vec::new();
    let mut relative = Json::Null;
    let mut benchmark_meta = Json::Null;
    let mut bench_target: Option<(Target, bool)> = None;
    if let Some(explicit) = benchmark {
        if !matches!(explicit.kind, TargetKind::Stock | TargetKind::Sector) {
            return Err(format!(
                "INVALID_INPUT: benchmark {} must be a stock:<code> or sector:<code> scope",
                explicit.scope
            ));
        }
        bench_target = Some((explicit.clone(), false));
    } else if target.kind == TargetKind::Stock {
        if let Some(code) = &target.sector_code {
            let name = target.sector_name.clone().unwrap_or_else(|| code.clone());
            bench_target = Some((
                Target {
                    scope: format!("sector:{code}"),
                    kind: TargetKind::Sector,
                    code: code.clone(),
                    market: String::new(),
                    name,
                    industry: None,
                    sector_code: None,
                    sector_name: None,
                },
                true,
            ));
        }
    } else if target.kind == TargetKind::Sector && benchmark.is_none() {
        notes.push(
            "a sector scope has no automatic benchmark; pass the benchmark argument to compare against something (for example stock:600519)".into(),
        );
    }
    if let Some((bench, auto)) = bench_target {
        let bench_bars = match bench.kind {
            TargetKind::Sector => {
                sectors::query_bars(conn, &bench.code, "", "", 5000, Period::Day)?
            }
            TargetKind::Stock => kline::query_bars(conn, &bench.market, &bench.code, "", "", 5000)?,
            _ => Vec::new(),
        };
        if bench_bars.is_empty() {
            if auto {
                notes.push(format!(
                    "no daily bars for sector index {}; relative benchmark metrics were skipped (pass another benchmark via the benchmark argument)",
                    bench.scope
                ));
            } else {
                return Err(format!(
                    "NO_DATA: benchmark {} has no daily bars",
                    bench.label()
                ));
            }
        } else {
            let bench_series = PriceSeries::from_bars(&bench.label(), &bench_bars);
            let bench_sources = sources_of(&bench_bars);
            benchmark_meta = json!({
                "scope": bench.scope,
                "name": bench.name,
                "label": bench.label(),
                "auto": auto,
                "bars": bench_bars.len(),
                "sources": bench_sources,
                "from": bench_bars.first().map(|b| b.ts.clone()),
                "through": bench_bars.last().map(|b| b.ts.clone()),
            });
            match risk::relative_of(&asset, &bench_series, risk_free_pct) {
                Ok(rel) => {
                    relative = serde_json::to_value(&rel)
                        .map_err(|e| format!("JSON_FAILED: relative: {e}"))?;
                }
                Err(e) => notes.push(format!("relative benchmark metrics were not computed: {e}")),
            }
        }
    }
    let sources = sources_of(&bars);
    if let Some(note) = mixed_sources_note(&sources) {
        notes.push(note);
    }
    let risk_json = serde_json::to_value(&risk).map_err(|e| format!("JSON_FAILED: risk: {e}"))?;
    let data = json!({
        "scope": target.scope,
        "kind": target.kind_text(),
        "name": target.name,
        "code": target.code,
        "as_of": risk.to,
        "sessions": bars.len(),
        "sources": sources,
        "risk": risk_json,
        "benchmark": benchmark_meta,
        "relative": relative,
        "notes": notes,
    });
    Ok(Answer {
        label: target.label(),
        as_of: Some(risk.to.clone()),
        source: SOURCE_COMPUTED,
        data,
    })
}

/// All daily bars of a target as a plain close series (helper for tests and
/// callers that only need the closes).
pub fn closes_of_target(conn: &Connection, target: &Target) -> Result<Vec<f64>, String> {
    Ok(daily_bars(conn, target)?
        .into_iter()
        .map(|b| b.close)
        .collect())
}
