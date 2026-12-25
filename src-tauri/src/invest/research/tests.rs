use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use serde_json::json;

use super::forecast::{record_forecast, ForecastInput};
use super::market::IndicatorRequest;
use super::*;
use crate::invest::db;
use crate::invest::evidence::{EvidenceDraft, EvidenceStore};
use crate::invest::indicators::IndicatorName;
use crate::invest::model::{Bar, Financial, FundFlowDay, Instrument, Snapshot};
use crate::invest::risk::add_days;

fn bar(ts: &str, close: f64, source: &str) -> Bar {
    Bar {
        ts: ts.into(),
        open: close - 0.2,
        high: close + 1.5,
        low: close - 1.5,
        close,
        volume: 10_000.0,
        amount: Some(close * 10_000.0),
        source: source.into(),
    }
}

fn series(start: &str, days: usize, base: f64, slope: f64, wave: f64, phase: f64) -> Vec<Bar> {
    (0..days)
        .map(|i| {
            let close = base + slope * i as f64 + wave * ((i as f64) * 0.25 + phase).sin();
            let ts = add_days(start, i as i64).expect("date");
            bar(&ts, close, "unit-test")
        })
        .collect()
}

fn docs_root(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("bnote-research-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("docs root");
    dir
}

struct Fixture {
    conn: Connection,
    root: std::path::PathBuf,
    stock_bars: Vec<Bar>,
}

fn fixture(tag: &str) -> Fixture {
    let conn = Connection::open_in_memory().expect("memory db");
    db::migrate(&conn).expect("migrate");
    let inst = Instrument {
        code: "600519".into(),
        market: "cn".into(),
        name: "贵州茅台".into(),
        industry: "食品饮料".into(),
        sector_code: Some("801120".into()),
        sector_sub: None,
        kind: "stock".into(),
        note: String::new(),
        watch: true,
    };
    instruments::upsert(&conn, &inst).expect("instrument");
    let stock_bars = series("2026-01-01", 260, 100.0, 0.1, 4.0, 0.0);
    kline::upsert_bars(&conn, "cn", "600519", &stock_bars).expect("stock bars");
    let sector_bars = series("2026-01-01", 260, 1000.0, 0.5, 6.0, 0.5);
    sectors::upsert_bars(&conn, "801120", &sector_bars).expect("sector bars");
    let last = stock_bars.last().expect("last bar");
    instruments::upsert_snapshot(
        &conn,
        &Snapshot {
            code: "600519".into(),
            market: "cn".into(),
            price: Some(last.close),
            prev_close: Some(stock_bars[stock_bars.len() - 2].close),
            open: Some(last.open),
            high: Some(last.high),
            low: Some(last.low),
            volume: Some(last.volume),
            amount: last.amount,
            turnover: Some(0.01),
            pe: Some(25.0),
            pb: Some(8.0),
            market_cap: Some(1.8e12),
            float_cap: Some(1.8e12),
            limit_up: None,
            limit_down: None,
            amplitude: Some(0.02),
            volume_ratio: Some(1.1),
            currency: Some("CNY".into()),
            fetched_at: 1_766_400_000,
        },
    )
    .expect("snapshot");
    for (year, period) in [(2025, "Q3"), (2025, "Q2")] {
        instruments::upsert_financial(
            &conn,
            "cn",
            "600519",
            &Financial {
                fiscal_year: year,
                fiscal_period: period.into(),
                revenue: Some(1.0e9),
                revenue_yoy: Some(0.12),
                net_profit: Some(2.0e8),
                net_profit_yoy: Some(0.08),
                deduct_profit: Some(1.9e8),
                op_cashflow: Some(2.2e8),
                eps: Some(1.5),
                gross_margin: Some(0.9),
                net_margin: Some(0.2),
                roe: Some(0.15),
                roa: Some(0.1),
                debt_ratio: Some(0.2),
                current_ratio: Some(2.5),
            },
        )
        .expect("financial");
    }
    for (date, main) in [
        ("2026-03-02", 1.0e7),
        ("2026-03-03", -2.0e6),
        ("2026-03-04", 3.0e6),
    ] {
        instruments::upsert_fund_flow_day(
            &conn,
            "cn",
            "600519",
            &FundFlowDay {
                date: date.into(),
                close: Some(120.0),
                change_ratio: Some(0.01),
                turnover: Some(0.02),
                net_amount: Some(main * 1.2),
                net_ratio: Some(0.03),
                main_net: Some(main),
                main_ratio: Some(0.02),
            },
        )
        .expect("fund flow");
    }
    ingest::insert_event(
        &conn,
        "stock:600519",
        "2026-03-01",
        "news",
        "公司发布年度公告",
        "公司公告称渠道库存保持稳定，分红方案待股东大会审议。",
        "unit",
        "https://example.com/a",
        Some("positive"),
    )
    .expect("event");
    let root = docs_root(tag);
    let doc_dir = root.join("stocks").join("600519");
    std::fs::create_dir_all(&doc_dir).expect("doc dir");
    let body = "# 贵州茅台\n\n主营高端白酒，渠道库存是核心观察指标。\n";
    std::fs::write(doc_dir.join("README.md"), body).expect("doc file");
    docs::index_doc(
        &conn,
        "stocks/600519/README.md",
        "stock:600519",
        "summary",
        "README",
        body,
        1,
        "hash-1",
    )
    .expect("index doc");
    Fixture {
        conn,
        root,
        stock_bars,
    }
}

#[test]
fn scope_resolution_and_session_context_report_local_coverage() {
    let fx = fixture("context");
    let target = resolve(&fx.conn, "stock:600519").expect("resolve");
    assert_eq!(target.label(), "贵州茅台(600519)");
    assert_eq!(target.market, "cn");
    assert_eq!(target.sector_name.as_deref(), Some("食品饮料"));
    let sector = resolve(&fx.conn, "sector:801120").expect("sector");
    assert_eq!(sector.label(), "食品饮料(801120)");
    let market = resolve(&fx.conn, "market").expect("market");
    assert_eq!(market.label(), "whole market");
    assert!(market.require_series().is_err());
    assert!(resolve(&fx.conn, "nope").is_err());
    assert!(resolve(&fx.conn, "stock:../x").is_err());

    let db = Arc::new(Mutex::new(Some(fx.conn)));
    let context = session_context(Some(&db), Some("stock:600519")).expect("context");
    assert!(
        context.contains("- Current scope: stock:600519"),
        "{context}"
    );
    assert!(context.contains("260 daily bars"), "{context}");
    assert!(context.contains("Financials: 2 periods"), "{context}");
    assert!(context.contains("fund flow: 3 trading days"), "{context}");
    assert!(
        context.contains("Events: 1, local documents: 1"),
        "{context}"
    );
    assert!(context.contains("Scope skill:"), "{context}");
}

#[test]
fn quote_history_technicals_indicators_and_calc() {
    let fx = fixture("market");
    let target = resolve(&fx.conn, "stock:600519").expect("resolve");
    let last = fx.stock_bars.last().expect("last");

    let quote = market::quote(&fx.conn, &target).expect("quote");
    assert_eq!(quote.label, "贵州茅台(600519)");
    assert_eq!(quote.as_of.as_deref(), Some(last.ts.as_str()));
    assert_eq!(quote.data["close"], json!(last.close));
    assert_eq!(quote.data["snapshot"]["pe"], json!(25.0));
    assert!(quote.data["change_pct"].is_number());
    assert_eq!(quote.data["bars"]["count"], json!(260));
    assert_eq!(quote.data["bars"]["sources"], json!(["unit-test"]));

    let history = market::price_history(&fx.conn, &target, 60, Period::Week).expect("history");
    let count = history.data["sessions"].as_u64().expect("sessions");
    assert!(
        count > 0 && count < 60,
        "weekly bars are fewer than daily: {count}"
    );
    let dates = history.data["dates"].as_array().expect("dates");
    assert_ne!(dates[0], dates[1], "weekly bars span a week, not a day");
    assert_eq!(history.data["period"], json!("week"));
    assert_eq!(
        history.data["dates"].as_array().map(Vec::len),
        Some(count as usize)
    );
    assert_eq!(
        history.data["closes"].as_array().map(Vec::len),
        Some(count as usize)
    );

    let technicals = market::technicals(&fx.conn, &target).expect("technicals");
    assert!(technicals.data["rsi_14"].is_number());
    assert!(
        technicals.data["sma_200"].is_number(),
        "260 bars warm up SMA 200"
    );
    assert!(technicals.data["adx_14"]["adx"].is_number());
    assert_eq!(technicals.data["price_vs_sma50"].is_string(), true);

    let requests = vec![
        IndicatorRequest {
            name: IndicatorName::Rsi,
            periods: Some(vec![14]),
        },
        IndicatorRequest {
            name: IndicatorName::Sma,
            periods: Some(vec![5, 10]),
        },
        IndicatorRequest {
            name: IndicatorName::Macd,
            periods: Some(vec![26, 12, 9]),
        },
    ];
    let indicators =
        market::indicators(&fx.conn, &target, &requests, None, 500).expect("indicators");
    let results = indicators.data["results"].as_array().expect("results");
    assert_eq!(results.len(), 3);
    assert_eq!(results[0]["lines"][0]["column"], json!("rsi_14"));
    assert!(results[1]["lines"][0]["facts"]["slope"].is_number());
    assert!(results[2]["error"]
        .as_str()
        .is_some_and(|e| e.contains("fast length")));

    let calc = compute::calc(
        &fx.conn,
        &target,
        "(closes[-1] / closes[-20] - 1) * 100",
        500,
    )
    .expect("calc");
    assert!(calc.data["value"].is_number());
    let list = compute::calc(
        &fx.conn,
        &target,
        "[mean(closes[-20:]), max(highs[-60:])]",
        500,
    )
    .expect("calc list");
    assert_eq!(list.data["value"].as_array().map(Vec::len), Some(2));
    let huge = compute::calc(&fx.conn, &target, "closes", 500).expect_err("capped");
    assert!(huge.contains("CALC_ERROR"));
    let broken = compute::calc(&fx.conn, &target, "mean(", 500).expect_err("bad expression");
    assert!(broken.contains("CALC_ERROR"));

    let market_target = resolve(&fx.conn, "market").expect("market");
    let err = market::quote(&fx.conn, &market_target).expect_err("market has no series");
    assert!(err.starts_with("NO_SERIES"));
}

#[test]
fn returns_risk_uses_the_sector_index_as_auto_benchmark() {
    let fx = fixture("risk");
    let target = resolve(&fx.conn, "stock:600519").expect("resolve");
    let answer = compute::returns_risk(&fx.conn, &target, None, 0.0, 500).expect("risk");
    assert_eq!(answer.data["risk"]["label"], json!("贵州茅台(600519)"));
    assert!(answer.data["risk"]["max_drawdown"].is_object());
    assert!(answer.data["risk"]["windows"]
        .as_array()
        .is_some_and(|w| !w.is_empty()));
    assert_eq!(answer.data["benchmark"]["scope"], json!("sector:801120"));
    assert_eq!(answer.data["benchmark"]["auto"], json!(true));
    assert!(answer.data["relative"]["beta"].is_number());
    assert!(answer.data["relative"]["notes"]
        .as_array()
        .is_some_and(|n| n.iter().any(|v| v
            .as_str()
            .is_some_and(|s| s.contains("risk-free rate of 0")))));

    let sector = resolve(&fx.conn, "sector:801120").expect("sector");
    let sector_answer =
        compute::returns_risk(&fx.conn, &sector, None, 2.0, 500).expect("sector risk");
    assert!(sector_answer.data["relative"].is_null());
    let notes = sector_answer.data["notes"].as_array().expect("notes");
    assert!(notes.iter().any(|n| n
        .as_str()
        .is_some_and(|s| s.contains("no automatic benchmark"))));
}

#[test]
fn fundamentals_flow_events_instruments_and_docs() {
    let fx = fixture("fundamentals");
    let target = resolve(&fx.conn, "stock:600519").expect("resolve");

    let reports = fundamentals::financials(&fx.conn, &target, 8).expect("financials");
    assert_eq!(reports.data["count"], json!(2));
    assert_eq!(reports.data["reports"][0]["fiscal_period"], json!("Q3"));
    assert_eq!(reports.as_of.as_deref(), Some("2025 Q3"));

    let flow = fundamentals::fund_flow(&fx.conn, &target, 20).expect("flow");
    assert_eq!(flow.data["count"], json!(3));
    assert_eq!(flow.data["summary"]["main_net_sum"], json!(1.1e7));

    let events = fundamentals::events(&fx.conn, &target, 10).expect("events");
    assert_eq!(events.data["count"], json!(1));
    assert_eq!(events.data["events"][0]["title"], json!("公司发布年度公告"));

    let found = fundamentals::instruments(&fx.conn, "茅台", None, false, 20).expect("search");
    assert_eq!(found.data["count"], json!(1));
    let members =
        fundamentals::instruments(&fx.conn, "", Some("801120"), true, 20).expect("members");
    assert_eq!(members.data["count"], json!(1));
    assert_eq!(members.data["sectors"][0]["name"], json!("食品饮料"));

    let listed = fundamentals::docs(&fx.conn, &fx.root, None, None, Some("stock:600519"), 5)
        .expect("list docs");
    assert_eq!(listed.data["count"], json!(1));
    let read = fundamentals::docs(
        &fx.conn,
        &fx.root,
        Some("stocks/600519/README.md"),
        None,
        None,
        5,
    )
    .expect("read doc");
    assert!(read.data["content"]
        .as_str()
        .is_some_and(|s| s.contains("高端白酒")));
    let searched = fundamentals::docs(&fx.conn, &fx.root, None, Some("渠道库存"), None, 5)
        .expect("search docs");
    assert_eq!(searched.data["count"], json!(1));
    let snippet = searched.data["hits"][0]["snippet"]
        .as_str()
        .expect("snippet");
    assert!(snippet.contains("渠道库存"), "{snippet}");
    assert!(fundamentals::docs(&fx.conn, &fx.root, None, None, None, 5).is_err());
    let sector = resolve(&fx.conn, "sector:801120").expect("sector");
    assert!(fundamentals::financials(&fx.conn, &sector, 8).is_err());

    // The evidence store formats exactly these labels as citation headers.
    let mut store = EvidenceStore::new();
    let record = store.record(EvidenceDraft {
        tool: "invest_quote".into(),
        label: target.label(),
        source: SOURCE_LOCAL_DB.into(),
        as_of: Some("2026-09-17".into()),
        preview: String::new(),
    });
    assert_eq!(record.id, "e1");
    assert!(record.header().contains("贵州茅台(600519)"));
}

#[test]
fn forecast_tool_validates_records_and_settles() {
    let fx = fixture("forecast");
    let target = resolve(&fx.conn, "stock:600519").expect("resolve");
    let root = fx.root.join("invest-home");
    let as_of = fx.stock_bars[100].ts.clone();
    let expected_target = fx.stock_bars[105].ts.clone();
    let answer = record_forecast(
        &fx.conn,
        &root,
        &target,
        &ForecastInput {
            direction: "up".into(),
            expected_move: 0.03,
            confidence: 0.6,
            rationale: "momentum [e1]".into(),
            horizon: 5,
            as_of: Some(as_of.clone()),
        },
    )
    .expect("record forecast");
    assert_eq!(answer.data["recorded"], json!(true));
    assert_eq!(answer.data["settled"], json!(true));
    assert_eq!(answer.data["forecast"]["mode"], json!("agent"));
    assert_eq!(answer.data["forecast"]["skill_version"], json!("v1"));
    assert_eq!(
        answer.data["forecast"]["target_date"],
        json!(expected_target)
    );
    assert!(answer.data["forecast"]["score"].is_number());
    let stored = crate::invest::forecast::list(&fx.conn, "stock:600519", 10).expect("list");
    assert_eq!(stored.len(), 1);

    let live_as_of = fx.stock_bars.last().expect("last").ts.clone();
    let live = record_forecast(
        &fx.conn,
        &root,
        &target,
        &ForecastInput {
            direction: "flat".into(),
            expected_move: 0.0,
            confidence: 0.4,
            rationale: "range [e2]".into(),
            horizon: 5,
            as_of: Some(live_as_of.clone()),
        },
    )
    .expect("live forecast");
    assert_eq!(live.data["settled"], json!(false));
    let estimated = live.data["forecast"]["target_date"]
        .as_str()
        .expect("target");
    assert!(
        estimated > live_as_of.as_str(),
        "{estimated} should be after {live_as_of}"
    );

    let bad_direction = record_forecast(
        &fx.conn,
        &root,
        &target,
        &ForecastInput {
            direction: "sideways".into(),
            expected_move: 0.0,
            confidence: 0.5,
            rationale: "x".into(),
            horizon: 5,
            as_of: None,
        },
    )
    .expect_err("bad direction");
    assert!(bad_direction.contains("direction"));
    let bad_move = record_forecast(
        &fx.conn,
        &root,
        &target,
        &ForecastInput {
            direction: "up".into(),
            expected_move: -0.02,
            confidence: 0.5,
            rationale: "x".into(),
            horizon: 5,
            as_of: None,
        },
    )
    .expect_err("sign mismatch");
    assert!(bad_move.contains("expected_move"));
    let bad_as_of = record_forecast(
        &fx.conn,
        &root,
        &target,
        &ForecastInput {
            direction: "up".into(),
            expected_move: 0.02,
            confidence: 0.5,
            rationale: "x".into(),
            horizon: 5,
            as_of: Some("2030-01-01".into()),
        },
    )
    .expect_err("unknown day");
    assert!(bad_as_of.starts_with("NO_DATA"));
}
