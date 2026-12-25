//! Maps Longbridge OpenAPI payloads to the invest models.
//!
//! Longbridge returns numbers as strings ("141.830"), timestamps as RFC3339
//! or `YYYY-MM-DD HH:MM:SS.0 +00:00:00`, and ratios as percentages; the local
//! models expect f64 and 0–1 fractions. This module is the one place those
//! conversions happen, and it is pure so every rule is unit-tested.

use serde_json::Value;

use crate::invest::model::{Bar, Financial, FundFlowDay, Snapshot};

/// The currency label for a market (Longbridge also serves SG).
pub fn currency_for(market: &str) -> &'static str {
    match market {
        "sg" => "SGD",
        other => crate::invest::quotes::currency_for_market(other),
    }
}

/// A JSON number or numeric string as f64 (rejects NaN/inf).
pub fn as_num(value: &Value) -> Option<f64> {
    let number = match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    number.is_finite().then_some(number)
}

pub fn num_of(value: Option<&Value>, key: &str) -> Option<f64> {
    value.and_then(|obj| obj.get(key)).and_then(as_num)
}

/// The first element of a `[T]` payload, or the object itself.
fn first_item(value: &Value) -> Option<&Value> {
    match value {
        Value::Array(items) => items.first(),
        Value::Null => None,
        other => Some(other),
    }
}

fn is_iso_date(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
}

/// The trading day a daily candlestick belongs to.
///
/// Longbridge stamps a daily bar with the session's local midnight in UTC:
/// US bars are `05:00Z` (same UTC date), CN/HK/SG bars are `16:00Z` of the
/// previous UTC day (local midnight of the next day). An afternoon/evening UTC
/// hour therefore rolls the date forward one day.
pub fn trading_date(timestamp: &str) -> Option<String> {
    let date = timestamp.get(0..10)?;
    if !is_iso_date(date) {
        return None;
    }
    let hour: u32 = timestamp.get(11..13)?.parse().ok()?;
    if hour >= 12 {
        crate::invest::risk::add_days(date, 1)
    } else {
        Some(date.to_string())
    }
}

/// Builds a snapshot from `quote.quote` + `quote.static_info` + `quote.calc_indexes`.
pub fn parse_snapshot(
    quote: &Value,
    static_info: Option<&Value>,
    calc: Option<&Value>,
    market: &str,
    code: &str,
    now: i64,
) -> Option<Snapshot> {
    let price = num_of(Some(quote), "last_done")?;
    let total_shares = num_of(static_info, "total_shares");
    let circulating_shares = num_of(static_info, "circulating_shares");
    let currency = static_info
        .and_then(|info| info.get("currency"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| currency_for(market).to_string());
    Some(Snapshot {
        code: code.to_string(),
        market: market.to_string(),
        price: Some(price),
        prev_close: num_of(Some(quote), "prev_close"),
        open: num_of(Some(quote), "open"),
        high: num_of(Some(quote), "high"),
        low: num_of(Some(quote), "low"),
        volume: num_of(Some(quote), "volume"),
        amount: num_of(Some(quote), "turnover"),
        // calc_indexes reports percentages; the Snapshot stores 0–1 fractions.
        turnover: num_of(calc, "turnover_rate").map(|v| v / 100.0),
        pe: num_of(calc, "pe_ttm_ratio"),
        pb: num_of(calc, "pb_ratio"),
        market_cap: num_of(calc, "total_market_value")
            .or_else(|| total_shares.map(|shares| price * shares)),
        float_cap: circulating_shares.map(|shares| price * shares),
        limit_up: None,
        limit_down: None,
        amplitude: num_of(calc, "amplitude").map(|v| v / 100.0),
        volume_ratio: num_of(calc, "volume_ratio"),
        currency: Some(currency),
        fetched_at: now,
    })
}

/// Daily bars from the `quote.candlesticks` array, oldest first.
pub fn parse_bars(payload: &Value, source: &str) -> Vec<Bar> {
    let Some(items) = payload.as_array() else {
        return Vec::new();
    };
    let mut out: Vec<Bar> = Vec::new();
    for item in items {
        let (Some(open), Some(high), Some(low), Some(close)) = (
            num_of(Some(item), "open"),
            num_of(Some(item), "high"),
            num_of(Some(item), "low"),
            num_of(Some(item), "close"),
        ) else {
            continue;
        };
        let Some(ts) = item
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(trading_date)
        else {
            continue;
        };
        let bar = Bar {
            ts: ts.clone(),
            open,
            high,
            low,
            close,
            volume: num_of(Some(item), "volume").unwrap_or(0.0),
            amount: num_of(Some(item), "turnover"),
            source: source.to_string(),
        };
        // Candlesticks can repeat a day (intraday rows); the last one wins.
        if let Some(existing) = out.iter_mut().find(|b| b.ts == ts) {
            *existing = bar;
        } else {
            out.push(bar);
        }
    }
    out.sort_by(|a, b| a.ts.cmp(&b.ts));
    out
}

/// Today's fund flow row derived from `quote.capital_distribution`.
///
/// The endpoint is a snapshot of large/medium/small buys and sells, not a
/// daily history: `main_net` is large in − out, `net_amount` is every size
/// in − out, and the ratios divide by gross (in + out) turnover. `close`,
/// `change_ratio` and `turnover` have no source here and stay empty.
pub fn parse_fund_flow(payload: &Value, fallback_date: &str) -> Option<FundFlowDay> {
    let inflow = payload.get("capital_in")?;
    let outflow = payload.get("capital_out")?;
    let large_in = num_of(Some(inflow), "large")?;
    let medium_in = num_of(Some(inflow), "medium")?;
    let small_in = num_of(Some(inflow), "small")?;
    let large_out = num_of(Some(outflow), "large")?;
    let medium_out = num_of(Some(outflow), "medium")?;
    let small_out = num_of(Some(outflow), "small")?;
    let total_in = large_in + medium_in + small_in;
    let total_out = large_out + medium_out + small_out;
    let gross = total_in + total_out;
    let main_net = large_in - large_out;
    let net_amount = total_in - total_out;
    let date = payload
        .get("timestamp")
        .and_then(Value::as_str)
        .and_then(|s| s.get(0..10))
        .filter(|s| is_iso_date(s))
        .map(str::to_string)
        .unwrap_or_else(|| fallback_date.to_string());
    Some(FundFlowDay {
        date,
        close: None,
        change_ratio: None,
        turnover: None,
        net_amount: Some(net_amount),
        net_ratio: (gross > 0.0).then(|| net_amount / gross),
        main_net: Some(main_net),
        main_ratio: (gross > 0.0).then(|| main_net / gross),
    })
}

/// "FY 2026" → "FY"; "Q1 2026" → "Q1"; a bare year → "FY".
fn fiscal_period_label(period: &str) -> String {
    let token = period.split_whitespace().next().unwrap_or("");
    if token.is_empty() || token.chars().all(|c| c.is_ascii_digit()) {
        "FY".to_string()
    } else {
        token.to_string()
    }
}

#[derive(Default)]
struct PeriodAcc {
    year: i64,
    period: String,
    revenue: Option<f64>,
    revenue_yoy: Option<f64>,
    net_profit: Option<f64>,
    net_profit_yoy: Option<f64>,
    op_cashflow: Option<f64>,
    eps: Option<f64>,
    gross_margin: Option<f64>,
    net_margin: Option<f64>,
    roe: Option<f64>,
    total_assets: Option<f64>,
    total_liability: Option<f64>,
}

/// Multi-period financial rows from the `/v1/quote/financial-reports` sheets
/// (IS + BS + CF merged per fiscal period).
pub fn parse_financials(sheets: &[(String, Value)]) -> Vec<Financial> {
    let mut by_period: std::collections::BTreeMap<(i64, String), PeriodAcc> =
        std::collections::BTreeMap::new();
    for (_requested, payload) in sheets {
        let Some(list) = payload.get("list").and_then(Value::as_object) else {
            continue;
        };
        for sheet in list.values() {
            let Some(indicators) = sheet.get("indicators").and_then(Value::as_array) else {
                continue;
            };
            for indicator in indicators {
                let Some(accounts) = indicator.get("accounts").and_then(Value::as_array) else {
                    continue;
                };
                for account in accounts {
                    let Some(field) = account.get("field").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some(values) = account.get("values").and_then(Value::as_array) else {
                        continue;
                    };
                    for value in values {
                        let Some(year) = value.get("year").and_then(Value::as_i64) else {
                            continue;
                        };
                        let period = fiscal_period_label(
                            value.get("period").and_then(Value::as_str).unwrap_or(""),
                        );
                        let acc =
                            by_period
                                .entry((year, period.clone()))
                                .or_insert_with(|| PeriodAcc {
                                    year,
                                    period,
                                    ..Default::default()
                                });
                        let number = num_of(Some(value), "value");
                        let yoy = num_of(Some(value), "yoy").map(|v| v / 100.0);
                        match field {
                            "OperatingRevenue" => {
                                acc.revenue = number;
                                acc.revenue_yoy = yoy;
                            }
                            "NetProfit" => {
                                acc.net_profit = number;
                                acc.net_profit_yoy = yoy;
                            }
                            "NetOperateCashFlow" => acc.op_cashflow = number,
                            "EPS" => acc.eps = number,
                            "GrossMgn" => acc.gross_margin = number.map(|v| v / 100.0),
                            "NetProfitMarginDf" => acc.net_margin = number.map(|v| v / 100.0),
                            "ROEDf" => acc.roe = number.map(|v| v / 100.0),
                            "TotalAssets" => acc.total_assets = number,
                            "TotalLiability" => acc.total_liability = number,
                            _ => {}
                        }
                    }
                }
            }
        }
    }
    let mut out: Vec<Financial> = by_period
        .into_values()
        .filter_map(|acc| {
            let roa = acc
                .net_profit
                .zip(acc.total_assets)
                .filter(|(_, assets)| *assets > 0.0)
                .map(|(profit, assets)| profit / assets);
            let debt_ratio = acc
                .total_liability
                .zip(acc.total_assets)
                .filter(|(_, assets)| *assets > 0.0)
                .map(|(liability, assets)| liability / assets);
            let has_data = acc.revenue.is_some()
                || acc.net_profit.is_some()
                || acc.eps.is_some()
                || acc.op_cashflow.is_some();
            has_data.then(|| Financial {
                fiscal_year: acc.year,
                fiscal_period: acc.period,
                revenue: acc.revenue,
                revenue_yoy: acc.revenue_yoy,
                net_profit: acc.net_profit,
                net_profit_yoy: acc.net_profit_yoy,
                deduct_profit: None,
                op_cashflow: acc.op_cashflow,
                eps: acc.eps,
                gross_margin: acc.gross_margin,
                net_margin: acc.net_margin,
                roe: acc.roe,
                roa,
                debt_ratio,
                current_ratio: None,
            })
        })
        .collect();
    out.sort_by(|a, b| {
        b.fiscal_year
            .cmp(&a.fiscal_year)
            .then_with(|| b.fiscal_period.cmp(&a.fiscal_period))
    });
    out
}

pub struct NewsRow {
    pub date: String,
    pub title: String,
    pub body: String,
    pub url: String,
}

fn published_date(value: Option<&Value>, fallback: &str) -> String {
    let secs = match value {
        Some(Value::Number(number)) => number.as_i64(),
        Some(Value::String(text)) => text.trim().parse::<i64>().ok(),
        _ => None,
    };
    match secs.filter(|secs| *secs > 0) {
        Some(secs) => crate::invest::risk::iso_from_unix(secs),
        None => fallback.to_string(),
    }
}

/// News rows from `GET /v1/content/{symbol}/news`.
pub fn parse_news(payload: &Value, fallback_date: &str) -> Vec<NewsRow> {
    let Some(items) = payload.get("items").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let Some(title) = item
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|title| !title.is_empty())
        else {
            continue;
        };
        let url = item
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let body: String = item
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(500)
            .collect();
        let date = published_date(item.get("published_at"), fallback_date);
        out.push(NewsRow {
            date,
            title: title.to_string(),
            body,
            url,
        });
    }
    out
}

/// Everything one sync could map from the raw payloads.
pub struct ParsedSync {
    pub name: Option<String>,
    pub snapshot: Option<Snapshot>,
    pub bars: Vec<Bar>,
    pub fund_flow: Option<FundFlowDay>,
    pub financials: Vec<Financial>,
    pub news: Vec<NewsRow>,
}

#[allow(clippy::too_many_arguments)]
pub fn parse_sync(
    market: &str,
    code: &str,
    now: i64,
    quote: Option<&Value>,
    static_info: Option<&Value>,
    calc: Option<&Value>,
    candlesticks: Option<&Value>,
    capital: Option<&Value>,
    sheets: &[(String, Value)],
    news: Option<&Value>,
) -> ParsedSync {
    let today = crate::invest::risk::iso_from_unix(now);
    let quote_item = quote.and_then(first_item);
    let static_item = static_info.and_then(first_item);
    let calc_item = calc.and_then(first_item);
    let name = static_item
        .and_then(|info| {
            info.get("name_cn")
                .or_else(|| info.get("name_en"))
                .or_else(|| info.get("name_hk"))
        })
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string);
    ParsedSync {
        name,
        snapshot: quote_item
            .and_then(|item| parse_snapshot(item, static_item, calc_item, market, code, now)),
        bars: candlesticks
            .map(|payload| parse_bars(payload, super::SOURCE))
            .unwrap_or_default(),
        fund_flow: capital.and_then(|payload| parse_fund_flow(payload, &today)),
        financials: parse_financials(sheets),
        news: news
            .map(|payload| parse_news(payload, &today))
            .unwrap_or_default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn trading_date_rolls_east_asian_midnight_forward_only() {
        // US daily bars are stamped at the ET midnight in UTC (05:00Z).
        assert_eq!(trading_date("2026-12-24T05:00:00Z").unwrap(), "2026-12-24");
        // HK/CN/SG bars are stamped at 16:00Z of the previous UTC day.
        assert_eq!(trading_date("2026-12-22T16:00:00Z").unwrap(), "2026-12-23");
        assert_eq!(trading_date("2026-12-23T16:00:00Z").unwrap(), "2026-12-24");
        assert!(trading_date("not-a-date").is_none());
    }

    #[test]
    fn snapshot_maps_strings_percentages_and_derived_caps() {
        let quote = json!({
            "symbol": "NVDA.US",
            "last_done": "141.830",
            "prev_close": "140.810",
            "open": "140.020",
            "high": "143.568",
            "low": "139.880",
            "volume": 116821516,
            "turnover": "16602243033.000"
        });
        let info = json!({
            "currency": "USD",
            "total_shares": 24100000000u64,
            "circulating_shares": 23330891375u64
        });
        let calc = json!({
            "turnover_rate": "0.50",
            "total_market_value": "3418103000000.00",
            "amplitude": "2.62",
            "volume_ratio": "0.76",
            "pe_ttm_ratio": "15.11",
            "pb_ratio": "12.82"
        });
        let snap =
            parse_snapshot(&quote, Some(&info), Some(&calc), "us", "NVDA", 100).expect("snapshot");
        assert_eq!(snap.market, "us");
        assert_eq!(snap.code, "NVDA");
        assert_eq!(snap.price, Some(141.83));
        assert_eq!(snap.prev_close, Some(140.81));
        assert_eq!(snap.amount, Some(16602243033.0));
        assert_eq!(snap.turnover, Some(0.005));
        assert_eq!(snap.amplitude, Some(0.0262));
        assert_eq!(snap.pe, Some(15.11));
        assert_eq!(snap.pb, Some(12.82));
        assert_eq!(snap.market_cap, Some(3418103000000.0));
        assert_eq!(snap.float_cap, Some(141.83 * 23330891375.0));
        assert_eq!(snap.currency.as_deref(), Some("USD"));
        assert_eq!(snap.fetched_at, 100);
        // A quote without a price cannot become a snapshot.
        assert!(parse_snapshot(&json!({"last_done": "-"}), None, None, "us", "NVDA", 1).is_none());
    }

    #[test]
    fn bars_convert_timestamps_and_keep_time_order() {
        let payload = json!([
            {"close": "141.830", "open": "140.020", "low": "139.880", "high": "143.568",
             "volume": 116821516, "turnover": "16602243033.000", "timestamp": "2026-12-24T05:00:00Z"},
            {"close": "140.810", "open": "139.000", "low": "138.000", "high": "141.000",
             "volume": 900, "turnover": "1000", "timestamp": "2026-12-23T05:00:00Z"}
        ]);
        let bars = parse_bars(&payload, "longbridge");
        assert_eq!(bars.len(), 2);
        assert_eq!(bars[0].ts, "2026-12-23");
        assert_eq!(bars[1].ts, "2026-12-24");
        assert_eq!(bars[1].close, 141.83);
        assert_eq!(bars[1].volume, 116821516.0);
        assert_eq!(bars[1].amount, Some(16602243033.0));
        assert_eq!(bars[0].source, "longbridge");
    }

    #[test]
    fn fund_flow_derives_main_and_total_net_from_the_distribution() {
        let payload = json!({
            "timestamp": "2026-12-24 21:00:00.0 +00:00:00",
            "capital_in": {"large": "100", "medium": "50", "small": "50"},
            "capital_out": {"large": "60", "medium": "60", "small": "30"}
        });
        let day = parse_fund_flow(&payload, "2026-12-25").expect("fund flow");
        assert_eq!(day.date, "2026-12-24");
        assert_eq!(day.main_net, Some(40.0));
        assert_eq!(day.net_amount, Some(50.0));
        assert_eq!(day.main_ratio, Some(40.0 / 350.0));
        assert_eq!(day.net_ratio, Some(50.0 / 350.0));
        assert_eq!(day.close, None);
        // Missing legs leave no derived row.
        assert!(parse_fund_flow(&json!({"capital_in": {"large": "1"}}), "2026-12-25").is_none());
    }

    #[test]
    fn financials_merge_is_bs_cf_per_period() {
        let is_sheet = |kind: &str, value: &str, yoy: &str| -> Value {
            json!({
                "report": "af",
                "list": { kind: {
                    "indicators": [
                        {"title": "Revenue", "accounts": [
                            {"field": "OperatingRevenue", "values": [
                                {"year": 2026, "period": "FY 2026", "value": value, "yoy": yoy}
                            ]},
                            {"field": "NetProfit", "values": [
                                {"year": 2026, "period": "FY 2026", "value": "100", "yoy": "10"}
                            ]},
                            {"field": "EPS", "values": [
                                {"year": 2026, "period": "FY 2026", "value": "4.9", "yoy": ""}
                            ]},
                            {"field": "ROEDf", "values": [
                                {"year": 2026, "period": "FY 2026", "value": "101.485", "yoy": ""}
                            ]},
                            {"field": "GrossMgn", "values": [
                                {"year": 2026, "period": "FY 2026", "value": "71.068", "yoy": ""}
                            ]},
                            {"field": "NetProfitMarginDf", "values": [
                                {"year": 2026, "period": "FY 2026", "value": "55.6025", "yoy": ""}
                            ]}
                        ]}
                    ]
                }}
            })
        };
        let bs = json!({
            "list": {"BS": {"indicators": [
                {"accounts": [
                    {"field": "TotalAssets", "values": [
                        {"year": 2026, "period": "FY 2026", "value": "200", "yoy": ""}
                    ]},
                    {"field": "TotalLiability", "values": [
                        {"year": 2026, "period": "FY 2026", "value": "50", "yoy": ""}
                    ]}
                ]}
            ]}}
        });
        let cf = json!({
            "list": {"CF": {"indicators": [
                {"accounts": [
                    {"field": "NetOperateCashFlow", "values": [
                        {"year": 2026, "period": "FY 2026", "value": "120", "yoy": "60.27"}
                    ]}
                ]}
            ]}}
        });
        let sheets = vec![
            ("IS".to_string(), is_sheet("IS", "215.938", "65.47")),
            ("BS".to_string(), bs),
            ("CF".to_string(), cf),
        ];
        let rows = parse_financials(&sheets);
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(row.fiscal_year, 2026);
        assert_eq!(row.fiscal_period, "FY");
        assert_eq!(row.revenue, Some(215.938));
        assert_eq!(row.revenue_yoy, Some(0.6547));
        assert_eq!(row.net_profit, Some(100.0));
        assert_eq!(row.net_profit_yoy, Some(0.1));
        assert_eq!(row.op_cashflow, Some(120.0));
        assert_eq!(row.eps, Some(4.9));
        assert_eq!(row.gross_margin, Some(0.71068));
        assert_eq!(row.net_margin, Some(0.556025));
        assert_eq!(row.roe, Some(1.01485));
        assert_eq!(row.roa, Some(0.5));
        assert_eq!(row.debt_ratio, Some(0.25));
        assert_eq!(row.deduct_profit, None);
        assert_eq!(row.current_ratio, None);
    }

    #[test]
    fn news_rows_use_unix_published_dates() {
        let payload = json!({
            "items": [
                {"title": "NVIDIA ships", "description": "detail", "url": "https://e/1",
                 "published_at": "1766500000"},
                {"title": " ", "description": "skip", "url": "https://e/2", "published_at": "1766500000"}
            ]
        });
        let rows = parse_news(&payload, "2026-12-25");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title, "NVIDIA ships");
        assert_eq!(rows[0].body, "detail");
        assert_eq!(rows[0].url, "https://e/1");
        assert_eq!(rows[0].date, crate::invest::risk::iso_from_unix(1766500000));
    }
}
