//! Ingest unit tests.

use super::feeds::*;
use super::run::*;

use super::*;
use crate::invest::db;
use std::path::PathBuf;

fn temp_vault(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "bnote-invest-ingest-test-{tag}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

const SAMPLE_YAML: &str = r#"version: 1
# comment line
sources:
  - id: cls-telegraph
    kind: rss
    url: https://example.com/rss
    scope: market
    keywords: ["AI", "半导体"]
    handler: extract-and-tag
  - id: eastmoney
    kind: html
    url: https://example.com/sectors
    scope: sector:801710
    selector: .news-title
"#;

#[test]
fn yaml_subset_round_trip() {
    let cfg = parse_sources(SAMPLE_YAML).unwrap();
    assert_eq!(cfg.version, 1);
    assert_eq!(cfg.sources.len(), 2);
    let first = &cfg.sources[0];
    assert_eq!(first.id, "cls-telegraph");
    assert_eq!(first.keywords, vec!["AI", "半导体"]);
    assert_eq!(first.handler, "extract-and-tag");
    let second = &cfg.sources[1];
    assert_eq!(second.scope, "sector:801710");
    assert_eq!(second.selector, ".news-title");
    assert_eq!(second.kind, "html");

    let text = sources_to_yaml(&cfg);
    let again = parse_sources(&text).unwrap();
    assert_eq!(again.sources.len(), 2);
    assert_eq!(again.sources[0].id, "cls-telegraph");
    assert_eq!(again.sources[0].keywords.len(), 2);
}

#[test]
fn yaml_rejects_bad_configs() {
    assert!(
        parse_sources("version: 1\nsources:\n  - id: x\n    kind: rss\n").is_err(),
        "url missing"
    );
    assert!(
        parse_sources("version: 1\nsources:\n  - id: x\n    url: https://a.b\n    scope: nope\n")
            .is_err(),
        "bad scope"
    );
    assert!(parse_sources("version: x").is_err(), "non-integer version");
}

#[test]
fn default_sources_yaml_is_valid() {
    let cfg = parse_sources(&default_sources_yaml()).unwrap();
    assert_eq!(cfg.sources.len(), 1);
}

#[test]
fn rss_json_html_parsers_agree_on_shape() {
    let rss = r#"<?xml version="1.0"?><rss><channel>
          <item><title>AI 芯片需求超预期</title><link>https://a.b/1</link>
            <description>&lt;p&gt;台积电称 AI 需求强劲，相关板块受益&lt;/p&gt;</description>
            <pubDate>2026-11-16T10:00:00Z</pubDate></item>
          <item><title>央行开展逆回购操作</title><link>https://a.b/2</link>
            <description>央行今日开展 5000 亿元逆回购，维护流动性</description>
            <pubDate>Mon, 16 Nov 2026 09:00:00 GMT</pubDate></item>
        </channel></rss>"#;
    let items = parse_rss(rss, 10);
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].title, "AI 芯片需求超预期");
    assert_eq!(items[0].url, "https://a.b/1");
    assert!(
        items[0].body.contains("台积电"),
        "HTML entities are extracted to text"
    );
    assert!(items[0].date.starts_with("2026-11-16"));

    let json = r#"{"data":[{"title":"新能源车销量增长","content":"11 月销量同比增长 30%","url":"https://a.b/3","time":"2026-11-15 18:00"}]}"#;
    let items = parse_json_feed(json, 10);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].date, "2026-11-15");

    let html = r#"<html><body><ul>
          <li><a href="/news/1" class="news-title">某公司发布三季度业绩预告</a></li>
          <li><a href="/news/2" class="news-title">另一家公司拟回购不超过十亿元股份</a></li>
        </ul></body></html>"#;
    let items = parse_html(html, ".news-title", 10);
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].url, "/news/1");
}

#[test]
fn tagging_extract_and_date_pick() {
    let (kind, sentiment) = tag_text("某公司公告净利润增长超预期", "");
    assert_eq!(kind, "announcement");
    assert_eq!(sentiment, "bull");
    let (kind2, sentiment2) = tag_text("某公司股价下跌", "公司面临调查风险");
    assert_eq!(sentiment2, "bear");
    assert_eq!(extract_text("<p>正文 <b>加粗</b></p>"), "正文 加粗");
    assert_eq!(extract_text("纯文本"), "纯文本");
    assert_eq!(
        pick_date("2026-11-16 新闻标题", "", "2026-01-01"),
        "2026-11-16"
    );
    assert_eq!(pick_date("无日期", "", "2026-01-01"), "2026-01-01");
}

#[test]
fn an_iso_day_is_exact_ascii_shape_only() {
    assert!(is_iso_day("2026-11-16"));
    // The event list sorts on this text, so a date-shaped impostor must never
    // pass: the old length+dash-count check let "2025-0a-19" reach SQLite.
    for bad in [
        "2025-0a-19",
        "abcdef-gh-i",
        "2025-1-2",
        "2025/01/02",
        "20250102",
    ] {
        assert!(!is_iso_day(bad), "{bad}");
    }
    assert!(!is_iso_day("2026-11-16 "), "trailing space");
    let (kind, _) = tag_text("公告", "");
    assert_eq!(kind, "announcement");
    // Multi-byte text at the 10-byte mark must not panic or yield a date.
    assert_eq!(
        pick_date("中文中文中文中文", "", "2026-01-01"),
        "2026-01-01"
    );
    assert_eq!(
        pick_date("新闻2026-11-16附注", "", "2026-01-01"),
        "2026-01-01"
    );
}

#[test]
fn events_dedup_and_list() {
    let conn = Connection::open_in_memory().unwrap();
    db::migrate(&conn).unwrap();
    let first = insert_event(
        &conn,
        "stock:600519",
        "2026-11-16",
        "news",
        "茅台提价",
        "正文",
        "cls",
        "https://a",
        Some("bull"),
    )
    .unwrap();
    assert!(first);
    let dup = insert_event(
        &conn,
        "stock:600519",
        "2026-11-16",
        "news",
        "茅台提价",
        "正文",
        "cls",
        "https://a",
        Some("bull"),
    )
    .unwrap();
    assert!(!dup, "same title+url dedups");
    let list = list_events(&conn, "stock:600519", 10).unwrap();
    assert_eq!(list.len(), 1);
    insert_event(
        &conn,
        "market",
        "2026-11-17",
        "macro",
        "央行操作",
        "",
        "sina",
        "",
        None,
    )
    .unwrap();
    assert_eq!(recent_events(&conn, 10).unwrap().len(), 2);
    assert_eq!(list_events(&conn, "sector:801050", 10).unwrap().len(), 0);
}

#[test]
fn read_sources_creates_the_default_file() {
    let vault = temp_vault("defaults");
    let cfg = read_sources(&vault).unwrap();
    assert_eq!(cfg.sources.len(), 1);
    assert!(crate::invest::root_dir(&vault)
        .join("sources.yaml")
        .exists());
    // A second read parses the written file (no re-creation).
    let cfg2 = read_sources(&vault).unwrap();
    assert_eq!(cfg2.sources[0].id, cfg.sources[0].id);
    let _ = std::fs::remove_dir_all(&vault);
}

/// The day boundary is the feed directory's identity: it must roll over
/// exactly once per local day and never go backwards. The shipped
/// `days + 1` violated both for half of every day.
#[test]
fn a_day_boundary_rolls_over_exactly_once() {
    // Epoch anchor: the calendar is the UTC one (civil_from_days(0)).
    assert_eq!(feed_day_for(0, 0), "1970-01-01");
    // A day starts at local midnight and changes exactly there: stepping
    // second-by-second across the boundary flips the date once, and the
    // last second of the day still reads "today".
    const DAY: i64 = 86_400;
    for offset_minutes in [0, 480, -300] {
        // 1970-03-01 00:00:00 UTC = day 59 (Jan 31 + Feb 28 in 1970).
        let midnight = 59 * DAY - i64::from(offset_minutes) * 60;
        let before = feed_day_for(midnight - 1, offset_minutes);
        let at = feed_day_for(midnight, offset_minutes);
        let after = feed_day_for(midnight + 1, offset_minutes);
        assert_eq!(at, "1970-03-01");
        assert_eq!(after, "1970-03-01");
        assert_ne!(before, at, "one flip, not two (offset {offset_minutes})");
    }
    // Monotonicity across 4 years including one leap year (2024–2027),
    // sampled densely at every UTC midnight boundary.
    let start = 1_704_067_200; // 2024-01-01 00:00:00 UTC
    let end = start + 1_460 * DAY; // 2027-12-31
    let mut prev = feed_day_for(start, 0);
    for secs in (start + 1)..=end {
        if secs % DAY == 0 || secs % DAY == 1 {
            // dense at the boundaries, one-second step there
            let today = feed_day_for(secs, 0);
            assert!(
                today >= prev,
                "the feed day went backwards at {secs} ({prev} → {today})"
            );
            prev = today;
        }
    }
    assert_eq!(feed_day_for(end, 0), "2027-12-31");
    // A zone shift moves the boundary, not the calendar: +8h at 16:00 UTC
    // already reads as the next day in Beijing.
    assert_eq!(feed_day_for(start + 16 * 3600, 480), "2024-01-02");
}
