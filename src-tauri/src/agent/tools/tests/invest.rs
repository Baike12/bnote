//! Invest tool tests: scope isolation, unit contract, missing data, bad
//! parameters, the context card and the `read_skill` root.

use super::*;

use crate::invest::db;
use crate::invest::forecast::{self, Prediction};
use crate::invest::instruments;
use crate::invest::model::{Bar, Financial, FundFlowDay, Instrument, Snapshot};
use crate::invest::{ingest, kline};
use std::sync::{Arc, Mutex};

fn day(index: i64) -> String {
    let (y, m, d) = kline::civil_from_days(20_000 + index);
    format!("{:04}-{:02}-{:02}", y, m, d)
}

fn bar(ts: String, close: f64, volume: f64) -> Bar {
    Bar {
        ts,
        open: close,
        high: close + 2.0,
        low: close - 2.0,
        close,
        volume,
        amount: Some(close * volume),
        source: "test_src".into(),
    }
}

/// A temp `invest.db` with two CN stocks, one US stock, bars, snapshots,
/// financials, fund flow, events and forecasts. No file is written to the
/// user's real `~/.bnote`.
fn temp_db() -> db::Db {
    crate::commands::test_support::test_home();
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    db::migrate(&conn).unwrap();

    let inst = |code: &str, market: &str, name: &str, industry: &str, sector: &str| Instrument {
        code: code.into(),
        market: market.into(),
        name: name.into(),
        industry: industry.into(),
        sector_code: if sector.is_empty() {
            None
        } else {
            Some(sector.into())
        },
        sector_sub: None,
        kind: "stock".into(),
        note: String::new(),
        watch: false,
    };
    for item in [
        inst("600519", "cn", "贵州茅台", "食品饮料", "801120"),
        inst("000858", "cn", "五粮液", "食品饮料", "801120"),
        inst("NVDA", "us", "英伟达", "半导体", ""),
    ] {
        instruments::upsert(&conn, &item).unwrap();
    }

    let snap = |code: &str, market: &str, price: f64, prev: f64, currency: Option<&str>| Snapshot {
        code: code.into(),
        market: market.into(),
        price: Some(price),
        prev_close: Some(prev),
        open: Some(prev),
        high: Some(price + 2.0),
        low: Some(prev - 1.0),
        volume: Some(1_000_000.0),
        amount: Some(price * 1_000_000.0),
        turnover: Some(0.0032),
        pe: Some(28.5),
        pb: Some(9.1),
        market_cap: Some(1_884_000_000_000.0),
        float_cap: None,
        limit_up: None,
        limit_down: None,
        amplitude: Some(0.021),
        volume_ratio: Some(1.2),
        currency: currency.map(str::to_string),
        fetched_at: 1_767_000_000,
    };
    instruments::upsert_snapshot(&conn, &snap("600519", "cn", 1500.0, 1480.0, None)).unwrap();
    instruments::upsert_snapshot(&conn, &snap("000858", "cn", 150.0, 148.5, None)).unwrap();
    instruments::upsert_snapshot(&conn, &snap("NVDA", "us", 145.2, 143.0, Some("USD"))).unwrap();

    let bars: Vec<Bar> = (0..260)
        .map(|i| {
            let volume = if i == 259 { 2000.0 } else { 1000.0 };
            bar(day(i), 100.0 + i as f64, volume)
        })
        .collect();
    kline::upsert_bars(&conn, "cn", "600519", &bars).unwrap();
    kline::upsert_bars(&conn, "cn", "000858", &bars[..30]).unwrap();
    kline::upsert_bars(&conn, "us", "NVDA", &bars[..60]).unwrap();

    instruments::upsert_financial(
        &conn,
        "cn",
        "600519",
        &Financial {
            fiscal_year: 2025,
            fiscal_period: "FY".into(),
            revenue: Some(174_100_000_000.0),
            revenue_yoy: Some(0.156),
            net_profit: Some(86_200_000_000.0),
            net_profit_yoy: Some(0.152),
            deduct_profit: Some(85_100_000_000.0),
            op_cashflow: Some(93_000_000_000.0),
            eps: Some(68.6),
            gross_margin: Some(0.919),
            net_margin: Some(0.495),
            roe: Some(0.342),
            roa: Some(0.248),
            debt_ratio: Some(0.176),
            current_ratio: Some(4.2),
        },
    )
    .unwrap();

    for date in [
        "2026-12-10",
        "2026-12-11",
        "2026-12-12",
        "2026-12-13",
        "2026-12-14",
        "2026-12-15",
    ] {
        instruments::upsert_fund_flow_day(
            &conn,
            "cn",
            "600519",
            &FundFlowDay {
                date: date.into(),
                close: Some(1500.0),
                change_ratio: Some(0.0135),
                turnover: Some(0.0032),
                net_amount: Some(100_000_000.0),
                net_ratio: Some(0.077),
                main_net: Some(50_000_000.0),
                main_ratio: Some(0.06),
            },
        )
        .unwrap();
    }

    ingest::insert_event(
        &conn,
        "stock:600519",
        "2026-12-17",
        "news",
        "贵州茅台提价预期升温",
        "渠道调研显示提价预期升温。",
        "sina",
        "https://example.com/a",
        None,
    )
    .unwrap();
    ingest::insert_event(
        &conn,
        "stock:000858",
        "2026-12-16",
        "news",
        "五粮液渠道库存",
        "五粮液渠道库存偏高。",
        "sina",
        "https://example.com/b",
        None,
    )
    .unwrap();

    let prediction = Prediction {
        direction: "up",
        expected_move: 0.03,
        confidence: 0.6,
        rationale: "test".into(),
    };
    forecast::record(
        &conn,
        "stock:600519",
        "v1",
        "2026-12-10",
        "2026-12-15",
        &prediction,
        "replay",
    )
    .unwrap();
    conn.execute(
        "UPDATE forecasts SET actual_direction='up', actual_move=0.02, score=0.8
         WHERE scope='stock:600519'",
        [],
    )
    .unwrap();
    forecast::record(
        &conn,
        "stock:000858",
        "v1",
        "2026-12-10",
        "2026-12-20",
        &prediction,
        "replay",
    )
    .unwrap();

    Arc::new(Mutex::new(Some(conn)))
}

fn invest_ctx(scope: Option<&str>, db: Option<db::Db>) -> ToolContext {
    let dir = std::env::temp_dir().join(format!("bnote-invest-tool-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);
    let mut c = ctx(&dir, &dir);
    // The invest tools never touch the notebook vault.
    c.vault = None;
    c.invest_scope = scope.map(str::to_string);
    c.invest_db = db;
    c
}

#[tokio::test]
async fn invest_tools_read_the_session_scope() {
    let c = invest_ctx(Some("stock:600519"), Some(temp_db()));

    let out = run(&c, Mode::Auto, "invest_overview", json!({})).await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("stock:600519"), "{}", out.text);
    assert!(out.text.contains("贵州茅台"), "{}", out.text);
    assert!(out.text.contains("1500.00 CNY"), "{}", out.text);
    assert!(out.text.contains("as_of:"), "{}", out.text);

    let out = run(
        &c,
        Mode::Auto,
        "invest_kline",
        json!({"period": "day", "days": 60}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("period: day"), "{}", out.text);
    assert!(
        out.text.contains("| date | open | high | low | close |"),
        "{}",
        out.text
    );

    let out = run(&c, Mode::Auto, "invest_indicators", json!({})).await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("SMA5: 357.00 CNY"), "{}", out.text);
    assert!(out.text.contains("RSI(14)"), "{}", out.text);
    assert!(out.text.contains("年化波动率"), "{}", out.text);

    let out = run(&c, Mode::Auto, "invest_financials", json!({"limit": 4})).await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("34.20%"), "{}", out.text);
    assert!(out.text.contains("1741.00 亿 CNY"), "{}", out.text);

    let out = run(&c, Mode::Auto, "invest_fund_flow", json!({"days": 5})).await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("1.35%"), "{}", out.text);
    assert!(
        out.text.contains("近 3 日: net_amount 合计 3.00 亿 CNY"),
        "{}",
        out.text
    );

    let out = run(&c, Mode::Auto, "invest_events", json!({})).await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("贵州茅台提价预期升温"), "{}", out.text);
    assert!(!out.text.contains("五粮液渠道库存"), "{}", out.text);

    let out = run(&c, Mode::Auto, "invest_peers", json!({})).await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("| 000858 | 五粮液 |"), "{}", out.text);
    assert!(!out.text.contains("| 600519 |"), "{}", out.text);

    let out = run(&c, Mode::Auto, "invest_forecasts", json!({})).await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("已结算: 1 条"), "{}", out.text);
    assert!(out.text.contains("0.800"), "{}", out.text);
    assert!(!out.text.contains("2026-12-20"), "{}", out.text);

    // A different scope sees only its own rows, docs and forecasts.
    let other = invest_ctx(Some("stock:000858"), Some(temp_db()));
    let out = run(&other, Mode::Auto, "invest_events", json!({})).await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("五粮液渠道库存"), "{}", out.text);
    assert!(!out.text.contains("贵州茅台提价预期升温"), "{}", out.text);
    let out = run(&other, Mode::Auto, "invest_forecasts", json!({})).await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("2026-12-20"), "{}", out.text);
    assert!(!out.text.contains("2026-12-15"), "{}", out.text);

    // A US scope with no financials states the missing built-in source.
    let us = invest_ctx(Some("stock:NVDA"), Some(temp_db()));
    let out = run(&us, Mode::Auto, "invest_financials", json!({})).await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("暂无内置财务数据源"), "{}", out.text);
    let out = run(&us, Mode::Auto, "invest_overview", json!({})).await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("145.20 USD"), "{}", out.text);
}

#[tokio::test]
async fn invest_tools_explain_missing_scope_db_and_bad_params() {
    crate::commands::test_support::test_home();

    let no_scope = invest_ctx(None, Some(temp_db()));
    let out = run(&no_scope, Mode::Auto, "invest_overview", json!({})).await;
    assert!(!out.ok, "{}", out.text);
    assert!(out.text.contains("NO_INVEST_SCOPE"), "{}", out.text);

    // No shared handle and no on-disk library under the temp home → NO_DB.
    let no_db = invest_ctx(Some("stock:600519"), None);
    let out = run(&no_db, Mode::Auto, "invest_overview", json!({})).await;
    assert!(!out.ok, "{}", out.text);
    assert!(out.text.contains("NO_DB"), "{}", out.text);

    let c = invest_ctx(Some("stock:600519"), Some(temp_db()));
    for (tool, input) in [
        ("invest_kline", json!({"days": -1})),
        ("invest_kline", json!({"days": "10"})),
        ("invest_kline", json!({"period": "hour"})),
        ("invest_financials", json!({"limit": 1.5})),
        ("invest_fund_flow", json!({"days": "x"})),
        ("invest_events", json!({"query": 5})),
        ("invest_peers", json!({"limit": true})),
    ] {
        let out = run(&c, Mode::Auto, tool, input).await;
        assert!(!out.ok, "{tool} must reject the bad input: {}", out.text);
        assert!(out.text.contains("INVALID_PARAM"), "{tool}: {}", out.text);
    }

    // Out-of-range numbers clamp to the schema bounds.
    let out = run(&c, Mode::Auto, "invest_financials", json!({"limit": 999})).await;
    assert!(out.ok && out.text.contains("limit: 16"), "{}", out.text);
    let out = run(&c, Mode::Auto, "invest_fund_flow", json!({"days": 999})).await;
    assert!(out.ok && out.text.contains("limit: 60"), "{}", out.text);
    let out = run(&c, Mode::Auto, "invest_kline", json!({"days": 9999})).await;
    assert!(out.ok && out.text.contains("条数: 250"), "{}", out.text);
    let out = run(&c, Mode::Auto, "invest_events", json!({"limit": 999})).await;
    assert!(out.ok, "{}", out.text);
    let out = run(&c, Mode::Auto, "invest_peers", json!({"limit": 999})).await;
    assert!(out.ok && out.text.contains("limit: 30"), "{}", out.text);
    let out = run(&c, Mode::Auto, "invest_forecasts", json!({"limit": 999})).await;
    assert!(out.ok && out.text.contains("limit: 50"), "{}", out.text);

    let err = match crate::agent::tools::invest::run(&c, "invest_nope", &json!({})).await {
        Ok(out) => panic!("unknown tool must fail: {}", out.text),
        Err(err) => err,
    };
    assert!(err.contains("UNKNOWN_TOOL"), "{err}");
}

#[tokio::test]
async fn context_card_names_scope_and_coverage() {
    let c = invest_ctx(Some("stock:NVDA"), Some(temp_db()));
    let card = crate::agent::tools::invest::context_card(&c).expect("card for a scoped session");
    assert!(card.contains("# 投资标的上下文"), "{card}");
    assert!(card.contains("当前作用域: stock:NVDA"), "{card}");
    assert!(card.contains("145.20 USD"), "{card}");
    assert!(card.contains("as_of:"), "{card}");
    assert!(card.contains("不要编造缺失数据"), "{card}");

    assert!(
        crate::agent::tools::invest::context_card(&invest_ctx(None, Some(temp_db()))).is_none(),
        "no scope → no invest card"
    );

    crate::commands::test_support::test_home();
    let closed = invest_ctx(Some("stock:600519"), None);
    let card = crate::agent::tools::invest::context_card(&closed).expect("closed-db card");
    assert!(card.contains("当前作用域: stock:600519"), "{card}");
    assert!(card.contains("数据库不可用"), "{card}");
    assert!(card.contains("不要编造缺失数据"), "{card}");
}

#[tokio::test]
async fn read_skill_reads_from_the_invest_root_not_the_vault() {
    crate::commands::test_support::test_home();
    let root = crate::invest::root_dir();
    let scope = "stock:TESTRESKILL";
    let dir = crate::invest::skill::skill_dir(&root, scope).unwrap();
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("SKILL.md"),
        "---\nname: test\nscope: stock:TESTRESKILL\nversion: 3\n---\n# 投资根目录技能\n",
    )
    .unwrap();
    std::fs::write(dir.join("MEMORY.md"), "# 标的记忆\n- 已验证事实\n").unwrap();

    let mut c = invest_ctx(Some(scope), None);
    // A vault path that is NOT the invest root: the old bug read from here.
    c.vault = Some(std::env::temp_dir().join("bnote-vault-without-invest"));
    let out = run(&c, Mode::Auto, "read_skill", json!({})).await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("# 投资根目录技能"), "{}", out.text);
    assert!(out.text.contains("version: 3"), "{}", out.text);
    assert!(out.text.contains("# 标的记忆"), "{}", out.text);

    // The vault is not even needed for the tool to work.
    c.vault = None;
    let out = run(&c, Mode::Auto, "read_skill", json!({"part": "skill"})).await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("# 投资根目录技能"), "{}", out.text);

    let _ = std::fs::remove_dir_all(&dir);
}
