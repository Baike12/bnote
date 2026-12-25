//! Explicit sync: pull one symbol's quote, daily bars, fund flow, financial
//! statements and news from Longbridge and write them into the local database.
//!
//! Each part is best-effort: a failed part is recorded in `errors` and the
//! rest still land, so one flaky statement call does not discard the bars.
//! The database lock is taken only for the final write, never across network
//! work (AGENTS.md Rust rule 5).

use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};

use super::client::LongbridgeClient;
use super::{parse, symbol, LongbridgeService};
use crate::invest::db::{self, Db};
use crate::invest::model::Instrument;
use crate::invest::{instruments, kline};

/// The statements REST endpoint enforces a 1-second interval between calls.
const STATEMENT_PACE: Duration = Duration::from_millis(1100);

#[derive(Debug, Clone, Serialize)]
pub struct SyncSummary {
    pub market: String,
    pub code: String,
    pub symbol: String,
    pub name: String,
    pub price: Option<f64>,
    pub snapshot: bool,
    pub bars: usize,
    pub fund_flow: bool,
    pub financials: usize,
    pub news: usize,
    pub errors: Vec<String>,
    pub fetched_at: i64,
    pub fetched_at_text: String,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct WriteCounts {
    pub snapshot: bool,
    pub bars: usize,
    pub fund_flow: bool,
    pub financials: usize,
    pub news: usize,
}

/// Pulls the symbol from Longbridge and writes it into the local database.
pub async fn sync_symbol(
    service: &LongbridgeService,
    db: &Db,
    market: &str,
    code: &str,
) -> Result<SyncSummary, String> {
    let market = symbol::normalize_market(market)?;
    let code = code.trim();
    let symbol = symbol::to_longbridge(market, code)?;
    let client = service.client().await?;
    let now = super::now_secs();
    let mut errors: Vec<String> = Vec::new();

    let quote = fetch(
        &client,
        "quote.quote",
        json!({"symbols": [&symbol]}),
        "quote",
        &mut errors,
    )
    .await;
    let static_info = fetch(
        &client,
        "quote.static_info",
        json!({"symbols": [&symbol]}),
        "static info",
        &mut errors,
    )
    .await;
    let calc = fetch(
        &client,
        "quote.calc_indexes",
        json!({
            "symbols": [&symbol],
            "indexes": ["pe", "pb", "total_market_value", "turnover_rate", "amplitude", "volume_ratio"]
        }),
        "valuation",
        &mut errors,
    )
    .await;
    let candlesticks = fetch(
        &client,
        "quote.candlesticks",
        json!({
            "symbol": &symbol,
            "period": "day",
            "count": super::SYNC_BARS,
            "adjust": "forward"
        }),
        "daily bars",
        &mut errors,
    )
    .await;
    let capital = fetch(
        &client,
        "quote.capital_distribution",
        json!({"symbol": &symbol}),
        "capital distribution",
        &mut errors,
    )
    .await;

    let mut sheets: Vec<(String, Value)> = Vec::new();
    for (index, kind) in ["IS", "BS", "CF"].iter().enumerate() {
        if index > 0 {
            tokio::time::sleep(STATEMENT_PACE).await;
        }
        match client
            .request(
                "api.get",
                json!({
                    "path": "/v1/quote/financial-reports",
                    "query": {"symbol": &symbol, "kind": kind, "report": "af"}
                }),
            )
            .await
        {
            Ok(value) => sheets.push(((*kind).to_string(), value)),
            Err(err) => errors.push(format!("financials {kind}: {err}")),
        }
    }

    let news = fetch(
        &client,
        "api.get",
        json!({"path": format!("/v1/content/{symbol}/news")}),
        "news",
        &mut errors,
    )
    .await;

    let parsed = parse::parse_sync(
        market,
        code,
        now,
        quote.as_ref(),
        static_info.as_ref(),
        calc.as_ref(),
        candlesticks.as_ref(),
        capital.as_ref(),
        &sheets,
        news.as_ref(),
    );
    let price = parsed.snapshot.as_ref().and_then(|snapshot| snapshot.price);
    let name = parsed.name.clone().unwrap_or_else(|| code.to_string());
    let counts = db::with_conn(db, |conn| write(conn, market, code, &parsed))?;

    // Every part failed while the process answered: report it as a failure
    // instead of a misleading empty summary.
    if !counts.snapshot
        && counts.bars == 0
        && counts.financials == 0
        && counts.news == 0
        && !counts.fund_flow
        && !errors.is_empty()
    {
        return Err(format!("LONGBRIDGE_SYNC_FAILED: {}", errors.join(" | ")));
    }

    Ok(SyncSummary {
        market: market.to_string(),
        code: code.to_string(),
        symbol,
        name,
        price,
        snapshot: counts.snapshot,
        bars: counts.bars,
        fund_flow: counts.fund_flow,
        financials: counts.financials,
        news: counts.news,
        errors,
        fetched_at: now,
        fetched_at_text: super::unix_text(now),
    })
}

async fn fetch(
    client: &LongbridgeClient,
    method: &str,
    params: Value,
    part: &str,
    errors: &mut Vec<String>,
) -> Option<Value> {
    match client.request(method, params).await {
        Ok(value) => Some(value),
        Err(err) => {
            errors.push(format!("{part}: {err}"));
            None
        }
    }
}

/// Writes the parsed sync into the shared database (short lock caller's job).
pub fn write(
    conn: &rusqlite::Connection,
    market: &str,
    code: &str,
    parsed: &parse::ParsedSync,
) -> Result<WriteCounts, String> {
    // The instrument master backs scope → market resolution and the list, so a
    // new symbol needs a row; an existing row (with the user's industry/watch
    // fields) is left untouched.
    if instruments::get(conn, market, code)?.is_none() {
        let name = parsed.name.clone().unwrap_or_else(|| code.to_string());
        instruments::upsert(
            conn,
            &Instrument {
                code: code.to_string(),
                market: market.to_string(),
                name,
                industry: String::new(),
                sector_code: None,
                sector_sub: None,
                kind: "stock".to_string(),
                note: String::new(),
                watch: false,
            },
        )?;
    }
    let mut counts = WriteCounts::default();
    if let Some(snapshot) = &parsed.snapshot {
        instruments::upsert_snapshot(conn, snapshot)?;
        counts.snapshot = true;
    }
    if !parsed.bars.is_empty() {
        counts.bars = kline::upsert_bars(conn, market, code, &parsed.bars)?;
    }
    if let Some(day) = &parsed.fund_flow {
        instruments::upsert_fund_flow_day(conn, market, code, day)?;
        counts.fund_flow = true;
    }
    for report in &parsed.financials {
        instruments::upsert_financial(conn, market, code, report)?;
        counts.financials += 1;
    }
    let scope = format!("stock:{code}");
    for row in &parsed.news {
        let (kind, sentiment) = crate::invest::ingest::tag_text(&row.title, &row.body);
        if crate::invest::ingest::insert_event(
            conn,
            &scope,
            &row.date,
            &kind,
            &row.title,
            &row.body,
            super::SOURCE,
            &row.url,
            Some(&sentiment),
        )? {
            counts.news += 1;
        }
    }
    Ok(counts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::invest::ingest;

    fn parsed() -> parse::ParsedSync {
        let quote = json!([{
            "symbol": "NVDA.US", "last_done": "141.830", "prev_close": "140.810",
            "open": "140.020", "high": "143.568", "low": "139.880",
            "volume": 116821516, "turnover": "16602243033.000"
        }]);
        let info = json!([{
            "name_cn": "英伟达", "name_en": "NVIDIA", "currency": "USD",
            "total_shares": 24100000000u64, "circulating_shares": 23330891375u64
        }]);
        let calc = json!([{"pe_ttm_ratio": "15.11", "pb_ratio": "12.82", "turnover_rate": "0.5"}]);
        let bars = json!([
            {"close": "141.830", "open": "140.020", "low": "139.880", "high": "143.568",
             "volume": 116821516, "turnover": "16602243033.000", "timestamp": "2026-12-24T05:00:00Z"}
        ]);
        let capital = json!({
            "timestamp": "2026-12-24 21:00:00.0 +00:00:00",
            "capital_in": {"large": "100", "medium": "50", "small": "50"},
            "capital_out": {"large": "60", "medium": "60", "small": "30"}
        });
        let sheets = vec![(
            "IS".to_string(),
            json!({
                "list": {"IS": {"indicators": [
                    {"accounts": [{"field": "OperatingRevenue", "values": [
                        {"year": 2026, "period": "FY 2026", "value": "215.938", "yoy": "65.47"}
                    ]}]}
                ]}}
            }),
        )];
        let news = json!({
            "items": [{"title": "NVIDIA ships", "description": "detail",
                       "url": "https://e/1", "published_at": "1766500000"}]
        });
        parse::parse_sync(
            "us",
            "NVDA",
            1_766_600_000,
            Some(&quote),
            Some(&info),
            Some(&calc),
            Some(&bars),
            Some(&capital),
            &sheets,
            Some(&news),
        )
    }

    #[test]
    fn write_lands_every_part_and_is_idempotent() {
        let conn = rusqlite::Connection::open_in_memory().expect("open");
        crate::invest::db::migrate(&conn).expect("migrate");
        let parsed = parsed();

        let first = write(&conn, "us", "NVDA", &parsed).expect("first write");
        assert!(first.snapshot);
        assert_eq!(first.bars, 1);
        assert!(first.fund_flow);
        assert_eq!(first.financials, 1);
        assert_eq!(first.news, 1);

        let instrument = instruments::get(&conn, "us", "NVDA")
            .expect("query")
            .expect("instrument");
        assert_eq!(instrument.name, "英伟达");
        assert!(instruments::get_snapshot(&conn, "us", "NVDA")
            .expect("query")
            .is_some());
        assert_eq!(
            instruments::financials(&conn, "us", "NVDA", 10)
                .expect("query")
                .len(),
            1
        );
        assert_eq!(
            instruments::fund_flow(&conn, "us", "NVDA", 10)
                .expect("query")
                .len(),
            1
        );
        let events = ingest::list_events(&conn, "stock:NVDA", 10).expect("events");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].source, "longbridge");

        // Re-syncing does not duplicate the news event and refreshes rows in place.
        let second = write(&conn, "us", "NVDA", &parsed).expect("second write");
        assert_eq!(second.news, 0);
        assert_eq!(second.bars, 1);
        assert_eq!(second.financials, 1);
        assert_eq!(
            ingest::list_events(&conn, "stock:NVDA", 10)
                .expect("events")
                .len(),
            1
        );
        assert_eq!(
            instruments::financials(&conn, "us", "NVDA", 10)
                .expect("query")
                .len(),
            1
        );
    }

    #[test]
    fn write_keeps_an_existing_instrument_row_untouched() {
        let conn = rusqlite::Connection::open_in_memory().expect("open");
        crate::invest::db::migrate(&conn).expect("migrate");
        instruments::upsert(
            &conn,
            &Instrument {
                code: "NVDA".into(),
                market: "us".into(),
                name: "自定义名称".into(),
                industry: "半导体".into(),
                sector_code: None,
                sector_sub: None,
                kind: "stock".into(),
                note: "我的笔记".into(),
                watch: true,
            },
        )
        .expect("seed");
        write(&conn, "us", "NVDA", &parsed()).expect("write");
        let instrument = instruments::get(&conn, "us", "NVDA")
            .expect("query")
            .expect("row");
        assert_eq!(instrument.name, "自定义名称");
        assert_eq!(instrument.industry, "半导体");
        assert!(instrument.watch);
    }
}
