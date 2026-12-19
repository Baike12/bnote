//! Report-layer tests: unit contract, scope isolation, missing data and
//! output truncation over an in-memory `invest.db`.

use super::*;
use crate::invest::db;
use crate::invest::forecast;
use crate::invest::forecast::Prediction;
use crate::invest::ingest;
use crate::invest::model::{Bar, Financial, FundFlowDay, Instrument};
use rusqlite::Connection;

fn day(index: i64) -> String {
    let (y, m, d) = kline::civil_from_days(20_000 + index);
    format!("{:04}-{:02}-{:02}", y, m, d)
}

fn instrument(code: &str, market: &str, name: &str, industry: &str, sector: &str) -> Instrument {
    Instrument {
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
    }
}

fn snapshot(code: &str, market: &str, price: f64, prev: f64, currency: Option<&str>) -> Snapshot {
    Snapshot {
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
        limit_up: Some(price * 1.1),
        limit_down: Some(price * 0.9),
        amplitude: Some(0.021),
        volume_ratio: Some(1.2),
        currency: currency.map(str::to_string),
        fetched_at: 1_767_000_000,
    }
}

/// A deterministic fixture with two CN stocks, one US stock, a sector,
/// bars, snapshots, financials, fund flow, events, docs and forecasts.
fn setup() -> Connection {
    crate::commands::test_support::test_home();
    let conn = Connection::open_in_memory().unwrap();
    db::migrate(&conn).unwrap();

    for inst in [
        instrument("600519", "cn", "贵州茅台", "食品饮料", "801120"),
        instrument("000858", "cn", "五粮液", "食品饮料", "801120"),
        instrument("000001", "cn", "平安银行", "银行", "801780"),
        instrument("NVDA", "us", "英伟达", "半导体", ""),
    ] {
        instruments::upsert(&conn, &inst).unwrap();
    }
    instruments::upsert_snapshot(&conn, &snapshot("600519", "cn", 1500.0, 1480.0, None)).unwrap();
    instruments::upsert_snapshot(&conn, &snapshot("000858", "cn", 150.0, 148.5, None)).unwrap();
    instruments::upsert_snapshot(&conn, &snapshot("NVDA", "us", 145.2, 143.0, Some("USD")))
        .unwrap();

    // 260 rising daily bars for 600519; 60 for NVDA.
    let bars = |count: usize, base: f64| -> Vec<Bar> {
        (0..count)
            .map(|i| {
                let close = base + i as f64;
                let volume = if i + 1 == count { 2000.0 } else { 1000.0 };
                Bar {
                    ts: day(i as i64),
                    open: close,
                    high: close + 2.0,
                    low: close - 2.0,
                    close,
                    volume,
                    amount: Some(close * volume),
                    source: "test_src".into(),
                }
            })
            .collect()
    };
    kline::upsert_bars(&conn, "cn", "600519", &bars(260, 100.0)).unwrap();
    kline::upsert_bars(&conn, "us", "NVDA", &bars(60, 100.0)).unwrap();

    // Financials: 0–1 fractions by the unit contract.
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
    instruments::upsert_financial(
        &conn,
        "cn",
        "600519",
        &Financial {
            fiscal_year: 2024,
            fiscal_period: "FY".into(),
            revenue: Some(150_000_000_000.0),
            revenue_yoy: Some(0.1),
            net_profit: Some(75_000_000_000.0),
            net_profit_yoy: Some(0.11),
            deduct_profit: None,
            op_cashflow: None,
            eps: Some(60.0),
            gross_margin: Some(0.9),
            net_margin: Some(0.49),
            roe: Some(0.3),
            roa: Some(0.22),
            debt_ratio: Some(0.18),
            current_ratio: Some(4.0),
        },
    )
    .unwrap();

    // Six fund-flow days (ascending in the table).
    for (i, date) in [
        "2026-12-10",
        "2026-12-11",
        "2026-12-12",
        "2026-12-13",
        "2026-12-14",
        "2026-12-15",
    ]
    .iter()
    .enumerate()
    {
        instruments::upsert_fund_flow_day(
            &conn,
            "cn",
            "600519",
            &FundFlowDay {
                date: (*date).into(),
                close: Some(1500.0 + i as f64),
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
        "渠道调研显示提价预期升温，白酒龙头估值修复。",
        "sina",
        "https://example.com/a",
        None,
    )
    .unwrap();
    ingest::insert_event(
        &conn,
        "stock:600519",
        "2026-12-10",
        "announcement",
        "贵州茅台年度报告预约披露",
        "公司公告预约披露时间。",
        "exchange",
        "https://example.com/b",
        None,
    )
    .unwrap();
    ingest::insert_event(
        &conn,
        "stock:000858",
        "2026-12-16",
        "news",
        "五粮液提价预期与渠道库存",
        "五粮液渠道库存偏高。",
        "sina",
        "https://example.com/c",
        None,
    )
    .unwrap();

    // Docs live under the (temp) invest home and are indexed per scope.
    let root = crate::invest::root_dir();
    let dir = docs::scope_dir(&root, "stock:600519").unwrap();
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("analysis.md"),
        "# 贵州茅台分析\n\n提价预期升温带动估值修复，渠道库存健康。\n",
    )
    .unwrap();
    docs::index_doc(
        &conn,
        "stocks/600519/analysis.md",
        "stock:600519",
        "analysis",
        "贵州茅台分析",
        "# 贵州茅台分析\n\n提价预期升温带动估值修复，渠道库存健康。\n",
        1_767_000_000,
        "h1",
    )
    .unwrap();
    let other = docs::scope_dir(&root, "stock:000858").unwrap();
    std::fs::create_dir_all(&other).unwrap();
    std::fs::write(
        other.join("analysis.md"),
        "# 五粮液分析\n\n提价预期与渠道库存压力。\n",
    )
    .unwrap();
    docs::index_doc(
        &conn,
        "stocks/000858/analysis.md",
        "stock:000858",
        "analysis",
        "五粮液分析",
        "# 五粮液分析\n\n提价预期与渠道库存压力。\n",
        1_767_100_000,
        "h2",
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

    // Sector index bars for the sector scope.
    sectors::upsert_bars(
        &conn,
        "801120",
        &[
            Bar {
                ts: "2026-12-14".into(),
                open: 100.0,
                high: 102.0,
                low: 99.0,
                close: 101.0,
                volume: 1000.0,
                amount: Some(101_000.0),
                source: String::new(),
            },
            Bar {
                ts: "2026-12-15".into(),
                open: 101.0,
                high: 103.0,
                low: 100.0,
                close: 102.0,
                volume: 1100.0,
                amount: Some(112_200.0),
                source: String::new(),
            },
        ],
    )
    .unwrap();
    conn
}

#[test]
fn overview_states_quote_coverage_and_missing_tables() {
    let conn = setup();
    let text = overview(&conn, "stock:NVDA").unwrap();
    assert!(text.contains("stock:NVDA"), "{text}");
    assert!(text.contains("英伟达"));
    assert!(text.contains("145.20 USD"), "{text}");
    assert!(text.contains("+1.54%"), "change from 143 → 145.20: {text}");
    assert!(text.contains("as_of:"));
    assert!(text.contains("财务: 本地库无该数据"), "{text}");
    assert!(text.contains("暂无内置数据源"), "{text}");
    assert!(
        text.chars().count() < 2000,
        "overview is capped: {}",
        text.chars().count()
    );

    let cn = overview(&conn, "stock:600519").unwrap();
    assert!(cn.contains("资金流: 6 条 | 最新 2026-12-15"), "{cn}");
    assert!(cn.contains("财务: 2 条 | 最新 2025FY"), "{cn}");
    assert!(cn.contains("事件: 2 条 | 最新 2026-12-17"), "{cn}");
    assert!(cn.contains("文档: 1 篇"), "{cn}");
    assert!(cn.contains("K 线（日线）: 260 根"), "{cn}");
    assert!(
        cn.contains("不一致"),
        "snapshot vs kline date mismatch: {cn}"
    );
    assert!(cn.contains("scope: stock:600519"));
    assert!(cn.contains("币种: CNY"), "{cn}");

    let sector = overview(&conn, "sector:801120").unwrap();
    assert!(sector.contains("食品饮料"), "{sector}");
    assert!(
        sector.contains("资金流: 本地库无该数据（fund_flow 按个股存储"),
        "{sector}"
    );
}

#[test]
fn kline_text_summarizes_and_renders_rows() {
    let conn = setup();
    let text = kline_text(&conn, "stock:600519", "day", 60).unwrap();
    assert!(text.contains("period: day | 条数: 60"), "{text}");
    // Window of 60 bars: closes 300 → 359 = +19.67%.
    assert!(text.contains("+19.67%"), "{text}");
    assert!(text.contains("最高:"), "{text}");
    assert!(text.contains("均量:"), "{text}");
    assert!(text.contains("年化波动率"), "{text}");
    assert!(text.contains("最大回撤"), "{text}");
    assert!(
        text.contains("| date | open | high | low | close | volume(股) | amount |"),
        "{text}"
    );
    assert!(text.contains("1 手 = 100 股"), "{text}");
    assert!(text.contains("test_src"), "{text}");
    // 60-day window renders the newest 12 rows only.
    let rows = text.matches("\n| 2").count();
    assert_eq!(rows, 12, "12 OHLCV rows: {text}");

    let weekly = kline_text(&conn, "stock:600519", "week", 30).unwrap();
    assert!(weekly.contains("period: week"), "{weekly}");
    assert!(weekly.contains("条数:"), "{weekly}");
    assert!(
        weekly.contains("周收益样本标准差 × √52"),
        "weekly volatility must use √52, not √252: {weekly}"
    );
    assert!(!weekly.contains("√252"), "{weekly}");
    let monthly = kline_text(&conn, "stock:600519", "month", 10).unwrap();
    assert!(monthly.contains("period: month"), "{monthly}");

    let sector = kline_text(&conn, "sector:801120", "day", 10).unwrap();
    assert!(sector.contains("2026-12-15"), "{sector}");
    assert!(sector.contains("sector_index"), "{sector}");

    let err = kline_text(&conn, "stock:600519", "hour", 60).unwrap_err();
    assert!(err.contains("INVALID_PERIOD"), "{err}");
}

#[test]
fn indicators_text_prints_definitions_and_values() {
    let conn = setup();
    let text = indicators_text(&conn, "stock:600519").unwrap();
    assert!(text.contains("as_of: "), "{text}");
    assert!(text.contains("bars: 260"), "{text}");
    // Latest five closes are 355..359 → SMA5 = 357.00.
    assert!(text.contains("SMA5: 357.00 CNY"), "{text}");
    assert!(text.contains("SMA200:"), "{text}");
    assert!(text.contains("MACD(12,26,9)"), "{text}");
    assert!(text.contains("DIF:"), "{text}");
    assert!(text.contains("RSI(14)"), "{text}");
    assert!(text.contains("70") && text.contains("30"), "{text}");
    assert!(text.contains("RSI14: 100.00（超买）"), "{text}");
    assert!(text.contains("BOLL(20,2)"), "{text}");
    assert!(text.contains("上轨:"), "{text}");
    assert!(text.contains("ATR(14)"), "{text}");
    assert!(text.contains("量比"), "{text}");
    assert!(text.contains("52 周高低"), "{text}");
    assert!(text.contains("最大回撤"), "{text}");
    assert!(text.contains("年化波动率"), "{text}");
    assert!(text.contains("5 日: +"), "{text}");
}

#[test]
fn financials_and_fund_flow_follow_the_unit_contract() {
    let conn = setup();
    let fin = financials_text(&conn, "stock:600519", 8).unwrap();
    assert!(fin.contains("2025FY"), "{fin}");
    assert!(fin.contains("1741.00 亿 CNY"), "{fin}");
    assert!(fin.contains("15.60%"), "{fin}");
    assert!(fin.contains("34.20%"), "{fin}");
    assert!(fin.contains("EPS"), "{fin}");
    // Newest first: 2025FY precedes 2024FY.
    let p25 = fin.find("2025FY").unwrap();
    let p24 = fin.find("2024FY").unwrap();
    assert!(p25 < p24, "newest fiscal period first: {fin}");
    // limit clamps to 1..16.
    let one = financials_text(&conn, "stock:600519", 0).unwrap();
    assert!(one.contains("条数: 1"), "{one}");
    assert!(!one.contains("2024FY"), "{one}");

    let us = financials_text(&conn, "stock:NVDA", 8).unwrap();
    assert!(us.contains("本地库无该数据"), "{us}");
    assert!(us.contains("暂无内置财务数据源"), "{us}");
    assert!(us.contains("us"), "{us}");

    let flow = fund_flow_text(&conn, "stock:600519", 5).unwrap();
    assert!(flow.contains("as_of: 2026-12-15"), "{flow}");
    assert!(flow.contains("1.35%"), "{flow}");
    assert!(flow.contains("0.32%"), "{flow}");
    assert!(flow.contains("1.00 亿 CNY"), "{flow}");
    // Newest first: 12-15 before 12-11.
    let p15 = flow.find("| 2026-12-15 |").unwrap();
    let p11 = flow.find("| 2026-12-11 |").unwrap();
    assert!(p15 < p11, "fund flow newest first: {flow}");
    // 3-day cumulative = 3e8, 5-day cumulative = 5e8.
    assert!(
        flow.contains("近 3 日: net_amount 合计 3.00 亿 CNY"),
        "{flow}"
    );
    assert!(
        flow.contains("近 5 日: net_amount 合计 5.00 亿 CNY"),
        "{flow}"
    );
    assert!(flow.contains("main_net 合计 1.50 亿 CNY"), "{flow}");

    let us_flow = fund_flow_text(&conn, "stock:NVDA", 5).unwrap();
    assert!(us_flow.contains("本地库无该数据"), "{us_flow}");
    assert!(us_flow.contains("暂无内置资金流数据源"), "{us_flow}");
}

#[test]
fn events_filter_by_scope_and_query_and_include_scoped_docs() {
    let conn = setup();
    let all = events_text(&conn, "stock:600519", None, 20).unwrap();
    assert!(all.contains("贵州茅台提价预期升温"), "{all}");
    assert!(
        !all.contains("五粮液提价预期与渠道库存"),
        "scope isolation: {all}"
    );
    assert!(all.contains("stocks/600519/analysis.md"), "{all}");
    assert!(
        !all.contains("stocks/000858/analysis.md"),
        "docs stay scoped: {all}"
    );
    assert!(all.contains("source: sina"), "{all}");
    assert!(all.contains("url: https://example.com/a"), "{all}");

    let filtered = events_text(&conn, "stock:600519", Some("提价"), 20).unwrap();
    assert!(filtered.contains("贵州茅台提价预期升温"), "{filtered}");
    assert!(!filtered.contains("年度报告预约披露"), "{filtered}");
    assert!(filtered.contains("提价预期升温带动估值修复"), "{filtered}");
    assert!(filtered.contains("stocks/600519/analysis.md"), "{filtered}");
    assert!(
        !filtered.contains("stocks/000858/analysis.md"),
        "FTS hits in another scope are filtered out: {filtered}"
    );

    // Case-insensitive query on ASCII source text.
    let by_source = events_text(&conn, "stock:600519", Some("EXCHANGE"), 20).unwrap();
    assert!(by_source.contains("年度报告预约披露"), "{by_source}");
    assert!(!by_source.contains("提价预期升温"), "{by_source}");

    let miss = events_text(&conn, "stock:600519", Some("不存在的关键词"), 20).unwrap();
    assert!(miss.contains("没有命中"), "{miss}");
    assert!(miss.contains("没有匹配"), "{miss}");
}

#[test]
fn peers_and_forecasts_render_and_isolate_scope() {
    let conn = setup();
    let peers = peers_text(&conn, "stock:600519", 10).unwrap();
    assert!(
        peers.contains("| 000858 | 五粮液 | cn | 150.00 CNY | +1.01% | 28.50 | 1.88 万亿 CNY |"),
        "{peers}"
    );
    assert!(!peers.contains("| 600519 |"), "self is excluded: {peers}");
    assert!(peers.contains("sector_code=801120"), "{peers}");

    let sector = peers_text(&conn, "sector:801120", 10).unwrap();
    assert!(
        sector.contains("600519") && sector.contains("000858"),
        "{sector}"
    );

    // No peers at all is stated plainly.
    let us = peers_text(&conn, "stock:NVDA", 10).unwrap();
    assert!(us.contains("本地库无同行数据"), "{us}");

    let forecasts = forecasts_text(&conn, "stock:600519", 20).unwrap();
    assert!(
        forecasts.contains("as_of: 2026-12-10 |"),
        "the header as_of is the forecast's as_of, not target_date: {forecasts}"
    );
    assert!(forecasts.contains("2026-12-10"), "{forecasts}");
    assert!(forecasts.contains("+3.00%"), "{forecasts}");
    assert!(forecasts.contains("60.00%"), "{forecasts}");
    assert!(forecasts.contains("+2.00%"), "{forecasts}");
    assert!(forecasts.contains("0.800"), "{forecasts}");
    assert!(forecasts.contains("已结算: 1 条"), "{forecasts}");
    assert!(
        forecasts.contains("100.00%"),
        "hit rate 1/1 as %: {forecasts}"
    );
    assert!(
        !forecasts.contains("2026-12-20"),
        "another scope's forecast must not appear: {forecasts}"
    );

    let empty = forecasts_text(&conn, "stock:NVDA", 20).unwrap();
    assert!(empty.contains("本地库无该数据"), "{empty}");
}

#[test]
fn missing_data_is_explicit_and_output_is_capped() {
    crate::commands::test_support::test_home();
    let conn = Connection::open_in_memory().unwrap();
    db::migrate(&conn).unwrap();

    let top = overview(&conn, "stock:999999").unwrap();
    assert!(top.contains("本地库无该数据"), "{top}");
    let kline = kline_text(&conn, "stock:999999", "day", 60).unwrap();
    assert!(kline.contains("本地库无该数据"), "{kline}");
    let ind = indicators_text(&conn, "stock:999999").unwrap();
    assert!(ind.contains("本地库无该数据"), "{ind}");
    let events = events_text(&conn, "stock:999999", None, 20).unwrap();
    assert!(events.contains("本地库无该数据"), "{events}");
    let peers = peers_text(&conn, "stock:999999", 10).unwrap();
    assert!(peers.contains("本地库无同行数据"), "{peers}");

    assert!(overview(&conn, "market").is_err());
    assert!(overview(&conn, "stock:../x").is_err());
    assert!(matches!(
        resolve_scope(&conn, "noscope"),
        Err(e) if e.contains("INVALID_SCOPE")
    ));

    // Truncation keeps a character boundary and names the cap.
    let long = "中".repeat(13_000);
    let capped = truncate_output(&long);
    assert_eq!(capped.chars().count(), MAX_OUTPUT_CHARS);
    assert!(capped.ends_with("仅保留前部）"));
    assert_eq!(truncate_output("abc"), "abc");

    // Emoji (4-byte) stay valid too.
    let emoji = "😀".repeat(13_000);
    let capped = truncate_output(&emoji);
    assert_eq!(capped.chars().count(), MAX_OUTPUT_CHARS);
}

#[test]
fn scope_market_names_the_scope_market_and_currency() {
    let conn = setup();
    let line = scope_market(&conn, "stock:NVDA").unwrap();
    assert!(line.contains("stock:NVDA"), "{line}");
    assert!(line.contains("market: us"), "{line}");
    assert!(line.contains("币种: USD"), "{line}");
    let line = scope_market(&conn, "stock:600519").unwrap();
    assert!(line.contains("market: cn"), "{line}");
    assert!(line.contains("币种: CNY"), "{line}");
    assert!(line.contains("贵州茅台"), "{line}");
    let sector = scope_market(&conn, "sector:801120").unwrap();
    assert!(sector.contains("板块指数"), "{sector}");
    assert!(sector.contains("食品饮料"), "{sector}");
}
