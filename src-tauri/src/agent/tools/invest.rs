//! Invest research tools: local market data, computation, documents and the
//! forecast ledger.
//!
//! Every tool is scoped (the session's invest scope by default, or an explicit
//! `scope` argument), reads the local SQLite database or local documents only,
//! and records its answer in the session's evidence store so the model can cite
//! it as `[eN]`. The rules live in `invest::research`; this file only parses
//! arguments, resolves the scope inside the DB lock and wraps errors.

use super::*;
use crate::invest::db::{self, Db};
use crate::invest::evidence::{with_header, EvidenceDraft};
use crate::invest::indicators::IndicatorName;
use crate::invest::kline::Period;
use crate::invest::research::forecast::ForecastInput;
use crate::invest::research::{self, market::IndicatorRequest, Answer};
use serde_json::{json, Value};

/// Every invest tool name, in schema order.
pub const INVEST_TOOL_NAMES: &[&str] = &[
    "invest_instruments",
    "invest_quote",
    "invest_price_history",
    "invest_technicals",
    "invest_indicators",
    "invest_calc",
    "invest_returns_risk",
    "invest_fundamentals",
    "invest_fund_flow",
    "invest_events",
    "invest_docs",
    "invest_record_forecast",
    "invest_live_quote",
    "invest_longbridge_sync",
    "invest_longbridge_account",
];

pub fn is_invest_tool(name: &str) -> bool {
    INVEST_TOOL_NAMES.contains(&name)
}

const SCOPE_DESC: &str =
    "Scope override: stock:<code>, sector:<code>, or market. Omitted = the session's invest scope.";

pub fn schemas() -> Vec<(&'static str, &'static str, Value)> {
    vec![
        (
            "invest_instruments",
            "Find instruments and sectors in the local A-share database by code prefix or name substring; pass `sector` to list a sector's member stocks, or `watch` to show the watchlist. Read-only local data (no network).",
            json!({
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "Code prefix or name substring (for example 600519 or 茅台)"},
                    "sector": {"type": "string", "description": "Sector code (for example 801120) whose members to list"},
                    "watch": {"type": "boolean", "description": "Only instruments on the watchlist"},
                    "limit": {"type": "integer", "description": "Maximum rows (default 20, max 100)"}
                }
            }),
        ),
        (
            "invest_quote",
            "Latest quote of the scope's instrument or sector index from the local database: close, change percent, latest daily bar, and the snapshot (price, valuation, market cap, limits, currency) when present. Records evidence for citation as [eN].",
            json!({
                "type": "object",
                "properties": { "scope": {"type": "string", "description": SCOPE_DESC} }
            }),
        ),
        (
            "invest_price_history",
            "Daily (or weekly/monthly resampled) open, high, low, close, volume and amount bars of the scope, oldest first, as aligned arrays. Values come from the local database only. Use invest_technicals / invest_indicators for indicators and invest_calc for derived figures.",
            json!({
                "type": "object",
                "properties": {
                    "scope": {"type": "string", "description": SCOPE_DESC},
                    "period": {"type": "string", "enum": ["day", "week", "month"], "description": "Bar period (default day)"},
                    "sessions": {"type": "integer", "description": "How many bars, newest first (default 60, max 5000)"}
                }
            }),
        ),
        (
            "invest_technicals",
            "Standard technical panel at the latest session from the local daily bars: RSI(14), MACD(12,26,9), SMA 50/200, EMA 20, Bollinger(20), ATR(14)/(5), slow stochastic(14,3), ADX(14) with +DI/-DI, and ROC(1)/(20), each with price relations (above/below). Indicators whose warm-up exceeds the history are null and explained in notes.",
            json!({
                "type": "object",
                "properties": { "scope": {"type": "string", "description": SCOPE_DESC} }
            }),
        ),
        (
            "invest_indicators",
            "Technical indicators over time from the local daily bars: 1 to 6 of sma, ema, rsi, macd, bollinger, atr, adx, stochastic, roc. Each result gives its definition, warm-up length, latest value, window facts (start, end, change, min, max, least-squares slope), recent values, and dated crossings (close vs moving averages, golden/death crosses for 50/200, MACD vs signal and zero, RSI 70/30, close outside Bollinger bands, ADX 25). Periods default per indicator; `from` starts the facts/crossing window.",
            json!({
                "type": "object",
                "properties": {
                    "scope": {"type": "string", "description": SCOPE_DESC},
                    "indicators": {
                        "type": "array",
                        "description": "Indicators to compute, 1 to 6; periods in sessions, defaults sma 50/200, ema 20, rsi 14, macd 12/26/9, bollinger 20, atr 14, adx 14, stochastic 14/3, roc 20",
                        "items": {
                            "type": "object",
                            "properties": {
                                "name": {"type": "string", "enum": ["sma", "ema", "rsi", "macd", "bollinger", "atr", "adx", "stochastic", "roc"]},
                                "periods": {"type": "array", "items": {"type": "integer"}}
                            },
                            "required": ["name"]
                        }
                    },
                    "from": {"type": "string", "description": "First date (YYYY-MM-DD) the facts and crossings cover; values use the whole history"},
                    "sessions": {"type": "integer", "description": "How many newest daily bars to load for computation (default 500, max 5000)"}
                },
                "required": ["indicators"]
            }),
        ),
        (
            "invest_calc",
            "Evaluate an arithmetic expression over the scope's local daily series instead of computing in your head. Variables: opens, highs, lows, closes, volumes (shares) and amounts (yuan, when every bar has one). Supports numbers, + - * / ^, parentheses, list literals [a, b], indexing closes[-1], Python-style slices closes[-20:], percent changes in percentage points, and abs sqrt ln log exp round pct_change min max sum mean stdev var median percentile skew kurt count first last. Returns a number or up to 240 values.",
            json!({
                "type": "object",
                "properties": {
                    "expression": {"type": "string", "description": "For example (closes[-1] / closes[-20] - 1) * 100 or percentile(closes[-250:], 90)"},
                    "scope": {"type": "string", "description": SCOPE_DESC},
                    "sessions": {"type": "integer", "description": "How many newest daily bars the variables hold (default 500, max 5000)"}
                },
                "required": ["expression"]
            }),
        ),
        (
            "invest_returns_risk",
            "Return and risk figures of the scope from its local daily closes: period returns (1 week, 1 month, 3 months, 6 months, year to date, 1 year), total and annualized return, volatility and 20-day volatility, maximum drawdown with peak/trough/recovery, historical 1-day 95% VaR and expected shortfall, best/worst day, Sharpe, Sortino and Calmar. Also relative figures against a benchmark (beta, beta standard error, correlation, R-squared, Jensen alpha, tracking error, information ratio, excess returns per window): the explicit `benchmark` scope when given, otherwise the stock's sector index when its bars exist.",
            json!({
                "type": "object",
                "properties": {
                    "scope": {"type": "string", "description": SCOPE_DESC},
                    "benchmark": {"type": "string", "description": "Optional benchmark scope: stock:<code> or sector:<code>"},
                    "risk_free": {"type": "number", "description": "Annual risk-free rate in percent (default 0; 2 = 2%)"},
                    "sessions": {"type": "integer", "description": "How many newest daily bars (default 500, max 5000)"}
                }
            }),
        ),
        (
            "invest_fundamentals",
            "Financial report periods of the scope's stock from the local database, newest first: revenue, net profit, YoY growth, operating cash flow, EPS, margins, ROE/ROA, debt and current ratios. Amounts in yuan; ratios are 0-1 fractions.",
            json!({
                "type": "object",
                "properties": {
                    "scope": {"type": "string", "description": SCOPE_DESC},
                    "limit": {"type": "integer", "description": "Report periods (default 8, max 16)"}
                }
            }),
        ),
        (
            "invest_fund_flow",
            "Recent fund-flow days of the scope's stock from the local database, oldest first: close, change ratio, turnover, net amount, main (large-order) net inflow and their ratios, plus the window's sums in yuan.",
            json!({
                "type": "object",
                "properties": {
                    "scope": {"type": "string", "description": SCOPE_DESC},
                    "limit": {"type": "integer", "description": "Trading days (default 20, max 120)"}
                }
            }),
        ),
        (
            "invest_events",
            "The local event stream of the scope, newest first: dated items with kind, title, body excerpt, source, link and sentiment when present. Use invest_docs for longer local notes and reports.",
            json!({
                "type": "object",
                "properties": {
                    "scope": {"type": "string", "description": SCOPE_DESC},
                    "limit": {"type": "integer", "description": "Events (default 10, max 50)"}
                }
            }),
        ),
        (
            "invest_docs",
            "Read the local invest document corpus: `path` reads one document by its index path; `query` full-text searches local documents (optionally limited to a scope) with snippets; `scope` alone lists that scope's documents. Pass exactly one of the three modes.",
            json!({
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Index-relative document path, for example stocks/600519/README.md"},
                    "query": {"type": "string", "description": "Full-text search query"},
                    "scope": {"type": "string", "description": "Scope to list or filter hits by, for example stock:600519; default session scope when listing"},
                    "limit": {"type": "integer", "description": "Hits (default 5, max 20)"}
                }
            }),
        ),
        (
            "invest_record_forecast",
            "Record a forecast into the shared forecast ledger (mode agent) tied to the scope's current skill version, then settle it against actual bars when they exist. expected_move is a fraction (0.03 = +3%): up needs > 0, down needs < 0, flat needs |expected_move| <= 0.01; confidence is 0-1; rationale must cite the evidence ids [eN]. horizon is trading sessions ahead (default 5).",
            json!({
                "type": "object",
                "properties": {
                    "direction": {"type": "string", "enum": ["up", "down", "flat"]},
                    "expected_move": {"type": "number", "description": "Expected move as a fraction, for example 0.03 for +3%"},
                    "confidence": {"type": "number", "description": "Confidence from 0 to 1"},
                    "rationale": {"type": "string", "description": "Why: cite the evidence ids [eN] and concrete figures"},
                    "horizon": {"type": "integer", "description": "Trading sessions ahead, 1-60 (default 5)"},
                    "as_of": {"type": "string", "description": "Trading day the forecast reads up to (YYYY-MM-DD; default the latest bar)"},
                    "scope": {"type": "string", "description": SCOPE_DESC}
                },
                "required": ["direction", "expected_move", "confidence", "rationale"]
            }),
        ),
        (
            "invest_live_quote",
            "Real-time quote of the scope's stock from Longbridge (longbridge serve): price, previous close, open/high/low, change percent, volume, turnover, trade status, quote timestamp, and US pre/post/overnight session quotes when present, with the fetch time and currency. Cached for 15 seconds; never written into historical daily bars. Requires the longbridge CLI installed and logged in. Records evidence for citation as [eN].",
            json!({
                "type": "object",
                "properties": {
                    "scope": {"type": "string", "description": SCOPE_DESC},
                    "market": {"type": "string", "enum": ["cn", "hk", "us", "sg"], "description": "Explicit market for a symbol not yet in the local database (pair with code)"},
                    "code": {"type": "string", "description": "Explicit code for a symbol not yet in the local database (pair with market)"}
                }
            }),
        ),
        (
            "invest_longbridge_sync",
            "Explicitly sync the scope's stock from Longbridge into the local database: live snapshot, five years of daily bars (incremental after the first sync), today's fund-flow distribution, annual financial statements (IS/BS/CF) and recent news. Writes raw bars with source longbridge and adds the instrument when missing; after it returns, the local research tools read the refreshed data. Each part is best-effort and failures are listed in errors. Read-only Longbridge methods only — it never trades.",
            json!({
                "type": "object",
                "properties": {
                    "scope": {"type": "string", "description": SCOPE_DESC},
                    "market": {"type": "string", "enum": ["cn", "hk", "us", "sg"], "description": "Explicit market for a symbol not yet in the local database (pair with code)"},
                    "code": {"type": "string", "description": "Explicit code for a symbol not yet in the local database (pair with market)"}
                }
            }),
        ),
        (
            "invest_longbridge_account",
            "Read the user's Longbridge account (read-only): assets (net assets, cash, buying power, margin, risk level, per-currency cash), stock positions with live price, market value, unrealized P/L and today's P/L, and the watchlist groups. Account data is fetched live and never written into the local database. Requires the longbridge CLI installed and logged in. Records evidence for citation as [eN].",
            json!({
                "type": "object",
                "properties": {
                    "refresh": {"type": "boolean", "description": "Bypass the 15-second in-process account cache"}
                }
            }),
        ),
    ]
}

/// Runs one invest tool and returns the rendered result (with its evidence
/// header) or a plain error message.
pub async fn execute(ctx: &ToolContext, name: &str, input: &Value) -> ToolOutput {
    match run(ctx, name, input).await {
        Ok(text) => ToolOutput::text(true, text),
        Err(err) => ToolOutput::text(false, err),
    }
}

async fn run(ctx: &ToolContext, name: &str, input: &Value) -> Result<String, String> {
    let Some(db) = ctx.invest_db.as_ref() else {
        return Err("NO_DB: the invest database is not open".to_string());
    };
    let default_scope = ctx.invest_scope.as_deref();
    if super::invest_live::is_live_tool(name) {
        return super::invest_live::run(ctx, db, default_scope, name, input).await;
    }
    match name {
        "invest_instruments" => {
            let query = string_arg(input, "query")?.unwrap_or_default();
            let sector = string_arg(input, "sector")?;
            let watch = bool_arg(input, "watch")?;
            let limit = usize_arg(input, "limit", 20)?;
            let answer = db::with_conn(db, |conn| {
                research::fundamentals::instruments(conn, &query, sector.as_deref(), watch, limit)
            })?;
            render(ctx, name, answer)
        }
        "invest_quote" => {
            let scope = string_arg(input, "scope")?;
            let answer = with_target(db, default_scope, scope.as_deref(), |conn, target| {
                research::market::quote(conn, target)
            })?;
            render(ctx, name, answer)
        }
        "invest_price_history" => {
            let scope = string_arg(input, "scope")?;
            let period = parse_period(input)?;
            let sessions = usize_arg(input, "sessions", 60)?;
            let answer = with_target(db, default_scope, scope.as_deref(), |conn, target| {
                research::market::price_history(conn, target, sessions, period)
            })?;
            render(ctx, name, answer)
        }
        "invest_technicals" => {
            let scope = string_arg(input, "scope")?;
            let answer = with_target(db, default_scope, scope.as_deref(), |conn, target| {
                research::market::technicals(conn, target)
            })?;
            render(ctx, name, answer)
        }
        "invest_indicators" => {
            let scope = string_arg(input, "scope")?;
            let requests = parse_indicator_requests(input)?;
            let from = string_arg(input, "from")?;
            let sessions = usize_arg(input, "sessions", 500)?;
            let answer = with_target(db, default_scope, scope.as_deref(), |conn, target| {
                research::market::indicators(conn, target, &requests, from.as_deref(), sessions)
            })?;
            render(ctx, name, answer)
        }
        "invest_calc" => {
            let scope = string_arg(input, "scope")?;
            let expression = required_string(input, "expression")?;
            let sessions = usize_arg(input, "sessions", 500)?;
            let answer = with_target(db, default_scope, scope.as_deref(), |conn, target| {
                research::compute::calc(conn, target, &expression, sessions)
            })?;
            render(ctx, name, answer)
        }
        "invest_returns_risk" => {
            let scope = string_arg(input, "scope")?;
            let benchmark = string_arg(input, "benchmark")?;
            let risk_free = number_arg(input, "risk_free", 0.0)?;
            let sessions = usize_arg(input, "sessions", 500)?;
            let answer = with_target(db, default_scope, scope.as_deref(), |conn, target| {
                let bench = match benchmark
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(text) => Some(research::resolve(conn, text)?),
                    None => None,
                };
                research::compute::returns_risk(conn, target, bench.as_ref(), risk_free, sessions)
            })?;
            render(ctx, name, answer)
        }
        "invest_fundamentals" => {
            let scope = string_arg(input, "scope")?;
            let limit = usize_arg(input, "limit", 8)?;
            let answer = with_target(db, default_scope, scope.as_deref(), |conn, target| {
                research::fundamentals::financials(conn, target, limit)
            })?;
            render(ctx, name, answer)
        }
        "invest_fund_flow" => {
            let scope = string_arg(input, "scope")?;
            let limit = usize_arg(input, "limit", 20)?;
            let answer = with_target(db, default_scope, scope.as_deref(), |conn, target| {
                research::fundamentals::fund_flow(conn, target, limit)
            })?;
            render(ctx, name, answer)
        }
        "invest_events" => {
            let scope = string_arg(input, "scope")?;
            let limit = usize_arg(input, "limit", 10)?;
            let answer = with_target(db, default_scope, scope.as_deref(), |conn, target| {
                research::fundamentals::events(conn, target, limit)
            })?;
            render(ctx, name, answer)
        }
        "invest_docs" => {
            let path = string_arg(input, "path")?;
            let query = string_arg(input, "query")?;
            let scope = string_arg(input, "scope")?;
            let limit = usize_arg(input, "limit", 5)?;
            let root = crate::invest::root_dir();
            let answer = db::with_conn(db, |conn| {
                research::fundamentals::docs(
                    conn,
                    &root,
                    path.as_deref(),
                    query.as_deref(),
                    scope.as_deref(),
                    limit,
                )
            })?;
            render(ctx, name, answer)
        }
        "invest_record_forecast" => {
            let scope = string_arg(input, "scope")?;
            let direction = required_string(input, "direction")?;
            let expected_move = required_number(input, "expected_move")?;
            let confidence = required_number(input, "confidence")?;
            let rationale = required_string(input, "rationale")?;
            let horizon = usize_arg(input, "horizon", 5)?;
            let as_of = string_arg(input, "as_of")?;
            let root = crate::invest::root_dir();
            let forecast = ForecastInput {
                direction,
                expected_move,
                confidence,
                rationale,
                horizon,
                as_of,
            };
            let answer = with_target(db, default_scope, scope.as_deref(), |conn, target| {
                research::forecast::record_forecast(conn, &root, target, &forecast)
            })?;
            render(ctx, name, answer)
        }
        other => Err(format!("unknown tool: {other}")),
    }
}

fn with_target<T>(
    db: &Db,
    default_scope: Option<&str>,
    requested: Option<&str>,
    f: impl FnOnce(&rusqlite::Connection, &research::Target) -> Result<T, String>,
) -> Result<T, String> {
    db::with_conn(db, |conn| {
        let target = research::target_for(conn, default_scope, requested)?;
        f(conn, &target)
    })
}

/// Records the answer in the session's evidence store and prints its header
/// above the JSON body; without a store (headless tests) the body stands
/// alone.
pub(super) fn render(ctx: &ToolContext, tool: &str, answer: Answer) -> Result<String, String> {
    let body =
        serde_json::to_string_pretty(&answer.data).map_err(|e| format!("JSON_FAILED: {e}"))?;
    let Some(shared) = ctx.invest_evidence.as_ref() else {
        return Ok(body);
    };
    let preview: String = body.chars().take(160).collect();
    let mut store = shared
        .lock()
        .map_err(|_| "LOCK_FAILED: evidence store poisoned".to_string())?;
    let record = store.record(EvidenceDraft {
        tool: tool.to_string(),
        label: answer.label,
        source: answer.source.to_string(),
        as_of: answer.as_of,
        preview,
    });
    Ok(with_header(&record, &body))
}

pub(super) fn string_arg(input: &Value, key: &str) -> Result<Option<String>, String> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            Ok((!trimmed.is_empty()).then(|| trimmed.to_string()))
        }
        Some(other) => Err(format!(
            "INVALID_INPUT: {key} must be a string, got {other}"
        )),
    }
}

fn required_string(input: &Value, key: &str) -> Result<String, String> {
    string_arg(input, key)?.ok_or_else(|| format!("INVALID_INPUT: missing {key}"))
}

fn usize_arg(input: &Value, key: &str, default: usize) -> Result<usize, String> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(value) => value
            .as_u64()
            .map(|n| n as usize)
            .ok_or_else(|| format!("INVALID_INPUT: {key} must be a non-negative integer")),
    }
}

fn number_arg(input: &Value, key: &str, default: f64) -> Result<f64, String> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(value) => value
            .as_f64()
            .ok_or_else(|| format!("INVALID_INPUT: {key} must be a number")),
    }
}

fn required_number(input: &Value, key: &str) -> Result<f64, String> {
    match input.get(key) {
        Some(value) => value
            .as_f64()
            .ok_or_else(|| format!("INVALID_INPUT: {key} must be a number")),
        None => Err(format!("INVALID_INPUT: missing {key}")),
    }
}

fn bool_arg(input: &Value, key: &str) -> Result<bool, String> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(flag)) => Ok(*flag),
        Some(other) => Err(format!(
            "INVALID_INPUT: {key} must be a boolean, got {other}"
        )),
    }
}

fn parse_period(input: &Value) -> Result<Period, String> {
    match string_arg(input, "period")?.as_deref() {
        None => Ok(Period::Day),
        Some(text) => match text.to_ascii_lowercase().as_str() {
            "day" | "daily" | "d" => Ok(Period::Day),
            "week" | "weekly" | "w" => Ok(Period::Week),
            "month" | "monthly" | "m" => Ok(Period::Month),
            other => Err(format!(
                "INVALID_INPUT: period must be day, week or month, got {other}"
            )),
        },
    }
}

fn parse_indicator_requests(input: &Value) -> Result<Vec<IndicatorRequest>, String> {
    let Some(list) = input.get("indicators").and_then(Value::as_array) else {
        return Err(
            "INVALID_INPUT: indicators must be an array, such as [{\"name\":\"rsi\",\"periods\":[14]}]".into(),
        );
    };
    if list.is_empty() || list.len() > 6 {
        return Err("INVALID_INPUT: indicators needs 1 to 6 indicators".to_string());
    }
    let mut out = Vec::new();
    for (index, item) in list.iter().enumerate() {
        let Some(name_text) = item.get("name").and_then(Value::as_str) else {
            return Err(format!(
                "INVALID_INPUT: indicators[{index}].name is missing"
            ));
        };
        let name = IndicatorName::parse(name_text).ok_or_else(|| {
            format!(
                "INVALID_INPUT: unknown indicator {name_text} (available: sma ema rsi macd bollinger atr adx stochastic roc)"
            )
        })?;
        let periods = match item.get("periods") {
            None | Some(Value::Null) => None,
            Some(Value::Array(values)) => {
                if values.is_empty() || values.len() > 3 {
                    return Err(format!(
                        "INVALID_INPUT: indicators[{index}].periods needs 1 to 3 positive integers"
                    ));
                }
                let mut parsed = Vec::new();
                for value in values {
                    let Some(n) = value.as_u64() else {
                        return Err(format!(
                            "INVALID_INPUT: indicators[{index}].periods must be positive integers"
                        ));
                    };
                    if n == 0 || n > 1000 {
                        return Err(format!(
                            "INVALID_INPUT: indicators[{index}].periods out of range 1..1000"
                        ));
                    }
                    parsed.push(n as usize);
                }
                Some(parsed)
            }
            _ => {
                return Err(format!(
                    "INVALID_INPUT: indicators[{index}].periods must be an array of integers"
                ))
            }
        };
        out.push(IndicatorRequest { name, periods });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::cancel::Abort;
    use crate::agent::file_state::FileStateCache;
    use crate::agent::jobs::JobRegistry;
    use crate::agent::shell::ShellCwd;
    use crate::invest::db;
    use crate::invest::evidence::{EvidenceStore, SharedEvidence};
    use crate::invest::model::Bar;
    use std::sync::atomic::{AtomicBool, AtomicU64};
    use std::sync::{Arc, Mutex, RwLock};

    fn invest_ctx(db_handle: Db, evidence: SharedEvidence, scope: &str) -> ToolContext {
        ToolContext {
            vault: None,
            data_dir: std::env::temp_dir(),
            study_content: Arc::new(RwLock::new(None)),
            abort: Abort::new(),
            app: None,
            preview_seq: AtomicU64::new(0),
            workdir: None,
            shell: Arc::new(ShellCwd::new()),
            jobs: JobRegistry::memory(),
            terminals: None,
            read_paths: Mutex::new(Vec::new()),
            files: Arc::new(FileStateCache::new()),
            vision: AtomicBool::new(false),
            extra_roots: Vec::new(),
            invest_scope: Some(scope.to_string()),
            invest_db: Some(db_handle),
            invest_evidence: Some(evidence),
            longbridge: None,
            computer_use: None,
        }
    }

    #[tokio::test]
    async fn tools_record_evidence_headers_and_respect_scope() {
        let conn = rusqlite::Connection::open_in_memory().expect("memory db");
        db::migrate(&conn).expect("migrate");
        let bar = Bar {
            ts: "2026-01-05".into(),
            open: 100.0,
            high: 101.0,
            low: 99.0,
            close: 100.0,
            volume: 1000.0,
            amount: None,
            source: "unit-test".into(),
        };
        crate::invest::kline::upsert_bars(&conn, "cn", "600519", &[bar]).expect("bars");
        let db_handle: Db = Arc::new(Mutex::new(Some(conn)));
        let evidence: SharedEvidence = Arc::new(Mutex::new(EvidenceStore::new()));
        let ctx = invest_ctx(db_handle, evidence.clone(), "stock:600519");

        let out = execute(&ctx, "invest_quote", &json!({})).await;
        assert!(out.ok, "{}", out.text);
        assert!(
            out.text
                .starts_with("[e1] invest_quote · 600519 · local database · as of 2026-01-05"),
            "{}",
            out.text
        );
        assert!(out.text.contains("\"close\": 100.0"), "{}", out.text);

        let out = execute(
            &ctx,
            "invest_calc",
            &json!({"expression": "closes[-1] * 2"}),
        )
        .await;
        assert!(out.ok, "{}", out.text);
        assert!(out.text.starts_with("[e2] invest_calc"), "{}", out.text);
        assert!(out.text.contains("200.0"), "{}", out.text);

        let out = execute(&ctx, "invest_calc", &json!({"expression": "closes[-5]"})).await;
        assert!(!out.ok);
        assert!(out.text.contains("CALC_ERROR"), "{}", out.text);

        // A second scope without data fails with NO_DATA, not another scope's data.
        let out = execute(&ctx, "invest_quote", &json!({"scope": "stock:000001"})).await;
        assert!(!out.ok);
        assert!(out.text.starts_with("NO_DATA"), "{}", out.text);

        let store = evidence.lock().expect("evidence");
        assert_eq!(
            store.get("e1").map(|r| r.tool.as_str()),
            Some("invest_quote")
        );
        assert_eq!(
            store.get("e2").map(|r| r.tool.as_str()),
            Some("invest_calc")
        );
        assert_eq!(store.get("e3"), None, "a failed call records no evidence");
    }

    #[test]
    fn schemas_cover_every_tool_name() {
        let names: Vec<&str> = schemas().iter().map(|(name, _, _)| *name).collect();
        for expected in INVEST_TOOL_NAMES {
            assert!(names.contains(expected), "{expected} has no schema");
            assert!(is_invest_tool(expected));
        }
        assert_eq!(names.len(), INVEST_TOOL_NAMES.len());
    }
}
