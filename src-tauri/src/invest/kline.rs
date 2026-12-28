//! Daily bars: import, window query, weekly/monthly synthesis.
//!
//! The storage unit is the **share** (hoshi's convention); the UI converts CN
//! lots (÷100). Stored OHLC is raw and immutable; reads pick one series
//! source (the source of the newest bar) and derive forward-adjusted prices
//! from the stored factor, so dividends and splits never rewrite history and
//! mixed sources can never be merged into one series. All queries are
//! read-only against `kline_daily` — the read path never fetches from the
//! network.

use std::collections::HashMap;

use crate::invest::model::Bar;

/// Upserts bars for one instrument with factor 1.0 (the import path: imported
/// series are treated as already adjusted or factor-free). `source` is stored
/// verbatim so a mixed provenance is visible in the UI badge.
pub fn upsert_bars(
    conn: &rusqlite::Connection,
    market: &str,
    code: &str,
    bars: &[Bar],
) -> Result<usize, String> {
    let factored: Vec<(Bar, f64)> = bars.iter().map(|bar| (bar.clone(), 1.0)).collect();
    upsert_bars_factored(conn, market, code, &factored)
}

/// Upserts raw bars paired with their forward-adjustment factor.
pub fn upsert_bars_factored(
    conn: &rusqlite::Connection,
    market: &str,
    code: &str,
    bars: &[(Bar, f64)],
) -> Result<usize, String> {
    let mut stmt = conn
        .prepare(
            "INSERT INTO kline_daily(market, code, ts, open, high, low, close, volume, amount, source, adjust_factor)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(market, code, ts) DO UPDATE SET
               open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close,
               volume=excluded.volume, amount=excluded.amount, source=excluded.source,
               adjust_factor=excluded.adjust_factor",
        )
        .map_err(|e| format!("DB_PREPARE_FAILED: {}", e))?;
    let mut n = 0;
    for (bar, factor) in bars {
        let changed = stmt
            .execute(rusqlite::params![
                market, code, bar.ts, bar.open, bar.high, bar.low, bar.close, bar.volume,
                bar.amount, bar.source, factor,
            ])
            .map_err(|e| format!("DB_WRITE_FAILED: kline {} {}: {}", code, bar.ts, e))?;
        n += changed;
    }
    Ok(n)
}

/// The source of the instrument's series (the source of its newest bar).
pub fn series_source(
    conn: &rusqlite::Connection,
    market: &str,
    code: &str,
) -> Result<Option<String>, String> {
    match conn.query_row(
        "SELECT source FROM kline_daily WHERE market=?1 AND code=?2 ORDER BY ts DESC LIMIT 1",
        rusqlite::params![market, code],
        |r| r.get(0),
    ) {
        Ok(source) => Ok(Some(source)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(format!("DB_QUERY_FAILED: {}", e)),
    }
}

/// Deletes every stored bar of one source for an instrument (a full rebuild).
pub fn delete_source_bars(
    conn: &rusqlite::Connection,
    market: &str,
    code: &str,
    source: &str,
) -> Result<usize, String> {
    conn.execute(
        "DELETE FROM kline_daily WHERE market=?1 AND code=?2 AND source=?3",
        rusqlite::params![market, code, source],
    )
    .map_err(|e| format!("DB_WRITE_FAILED: delete kline {}: {}", code, e))
}

/// The stored factors for a source in a date window (for adjustment change
/// detection on overlap).
pub fn stored_factors(
    conn: &rusqlite::Connection,
    market: &str,
    code: &str,
    source: &str,
    from: &str,
    to: &str,
) -> Result<HashMap<String, f64>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT ts, adjust_factor FROM kline_daily
              WHERE market=?1 AND code=?2 AND source=?3 AND ts>=?4 AND ts<=?5",
        )
        .map_err(|e| format!("DB_PREPARE_FAILED: {}", e))?;
    let rows = stmt
        .query_map(rusqlite::params![market, code, source, from, to], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?))
        })
        .map_err(|e| format!("DB_QUERY_FAILED: {}", e))?;
    let mut out = HashMap::new();
    for row in rows {
        let (ts, factor) = row.map_err(|e| format!("DB_READ_FAILED: {}", e))?;
        out.insert(ts, factor);
    }
    Ok(out)
}

/// The daily sync state of one source series.
#[derive(Debug, Clone)]
pub struct SyncState {
    pub full_from: String,
    pub factor_as_of: String,
    pub latest_ts: String,
    pub synced_at: i64,
}

pub fn get_sync_state(
    conn: &rusqlite::Connection,
    market: &str,
    code: &str,
    source: &str,
) -> Result<Option<SyncState>, String> {
    match conn.query_row(
        "SELECT full_from, factor_as_of, latest_ts, synced_at FROM kline_sync_state
          WHERE market=?1 AND code=?2 AND source=?3",
        rusqlite::params![market, code, source],
        |r| {
            Ok(SyncState {
                full_from: r.get(0)?,
                factor_as_of: r.get(1)?,
                latest_ts: r.get(2)?,
                synced_at: r.get(3)?,
            })
        },
    ) {
        Ok(state) => Ok(Some(state)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(format!("DB_QUERY_FAILED: {}", e)),
    }
}

pub fn put_sync_state(
    conn: &rusqlite::Connection,
    market: &str,
    code: &str,
    source: &str,
    state: &SyncState,
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO kline_sync_state(market, code, source, full_from, factor_as_of, latest_ts, synced_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(market, code, source) DO UPDATE SET
           full_from=excluded.full_from, factor_as_of=excluded.factor_as_of,
           latest_ts=excluded.latest_ts, synced_at=excluded.synced_at",
        rusqlite::params![
            market,
            code,
            source,
            state.full_from,
            state.factor_as_of,
            state.latest_ts,
            state.synced_at,
        ],
    )
    .map_err(|e| format!("DB_WRITE_FAILED: kline sync state {}: {}", code, e))?;
    Ok(())
}

/// The stored raw closes of one source in a window (for factor calculation
/// during a full factor rebuild).
pub fn source_closes(
    conn: &rusqlite::Connection,
    market: &str,
    code: &str,
    source: &str,
    from: &str,
    to: &str,
) -> Result<HashMap<String, f64>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT ts, close FROM kline_daily
              WHERE market=?1 AND code=?2 AND source=?3 AND ts>=?4 AND ts<=?5",
        )
        .map_err(|e| format!("DB_PREPARE_FAILED: {}", e))?;
    let rows = stmt
        .query_map(rusqlite::params![market, code, source, from, to], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?))
        })
        .map_err(|e| format!("DB_QUERY_FAILED: {}", e))?;
    let mut out = HashMap::new();
    for row in rows {
        let (ts, close) = row.map_err(|e| format!("DB_READ_FAILED: {}", e))?;
        out.insert(ts, close);
    }
    Ok(out)
}

/// Updates factors in place for existing raw bars (raw rows stay immutable).
pub fn update_source_factors(
    conn: &rusqlite::Connection,
    market: &str,
    code: &str,
    source: &str,
    factors: &[(String, f64)],
) -> Result<usize, String> {
    let mut stmt = conn
        .prepare(
            "UPDATE kline_daily SET adjust_factor=?4
              WHERE market=?1 AND code=?2 AND source=?3 AND ts=?5",
        )
        .map_err(|e| format!("DB_PREPARE_FAILED: {}", e))?;
    let mut n = 0;
    for (ts, factor) in factors {
        n += stmt
            .execute(rusqlite::params![market, code, source, factor, ts])
            .map_err(|e| format!("DB_WRITE_FAILED: factor {} {}: {}", code, ts, e))?;
    }
    Ok(n)
}

/// Number of stored bars of one source.
pub fn count_source_bars(
    conn: &rusqlite::Connection,
    market: &str,
    code: &str,
    source: &str,
) -> Result<usize, String> {
    conn.query_row(
        "SELECT count(*) FROM kline_daily WHERE market=?1 AND code=?2 AND source=?3",
        rusqlite::params![market, code, source],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n as usize)
    .map_err(|e| format!("DB_QUERY_FAILED: {}", e))
}

/// The newest stored date of one source (None = no rows).
pub fn latest_ts_for_source(
    conn: &rusqlite::Connection,
    market: &str,
    code: &str,
    source: &str,
) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT max(ts) FROM kline_daily WHERE market=?1 AND code=?2 AND source=?3",
        rusqlite::params![market, code, source],
        |r| r.get(0),
    )
    .map_err(|e| format!("DB_QUERY_FAILED: {}", e))
}

/// The window query: bars in `[from, to]` ascending, capped at `limit`
/// (newest N when the range holds more). `from`/`to` may be empty = unbounded.
/// Only the series source (the newest bar's source) is read, and OHLC is
/// derived as raw * factor / latest_factor (forward-adjusted to the newest
/// session) so the stored raw history stays immutable.
pub fn query_bars(
    conn: &rusqlite::Connection,
    market: &str,
    code: &str,
    from: &str,
    to: &str,
    limit: usize,
) -> Result<Vec<Bar>, String> {
    let Some(source) = series_source(conn, market, code)? else {
        return Ok(Vec::new());
    };
    let latest_factor: f64 = conn
        .query_row(
            "SELECT adjust_factor FROM kline_daily
              WHERE market=?1 AND code=?2 AND source=?3 ORDER BY ts DESC LIMIT 1",
            rusqlite::params![market, code, &source],
            |r| r.get(0),
        )
        .unwrap_or(1.0);
    let latest_factor = if latest_factor > 0.0 && latest_factor.is_finite() {
        latest_factor
    } else {
        1.0
    };
    // The inner DESC + outer ASC keeps "the newest N bars, in time order"
    // without materializing the whole history (hoshi's kline SQL shape).
    // Parameters are renumbered per branch (?1..?n) so each branch binds
    // exactly the values its SQL names.
    let columns = "ts, open, high, low, close, volume, amount, source, adjust_factor";
    let sql = match (from.is_empty(), to.is_empty()) {
        (false, false) => format!(
            "SELECT {columns} FROM (SELECT {columns}
              FROM kline_daily WHERE market=?1 AND code=?2 AND source=?3 AND ts>=?4 AND ts<=?5
              ORDER BY ts DESC LIMIT ?6) ORDER BY ts ASC"
        ),
        (true, false) => format!(
            "SELECT {columns} FROM (SELECT {columns}
              FROM kline_daily WHERE market=?1 AND code=?2 AND source=?3 AND ts<=?4
              ORDER BY ts DESC LIMIT ?5) ORDER BY ts ASC"
        ),
        (false, true) => format!(
            "SELECT {columns} FROM (SELECT {columns}
              FROM kline_daily WHERE market=?1 AND code=?2 AND source=?3 AND ts>=?4
              ORDER BY ts DESC LIMIT ?5) ORDER BY ts ASC"
        ),
        (true, true) => format!(
            "SELECT {columns} FROM (SELECT {columns}
              FROM kline_daily WHERE market=?1 AND code=?2 AND source=?3
              ORDER BY ts DESC LIMIT ?4) ORDER BY ts ASC"
        ),
    };
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("DB_PREPARE_FAILED: {}", e))?;
    let limit = clamp_limit(limit);
    let map = |r: &rusqlite::Row| -> rusqlite::Result<Bar> {
        let factor: f64 = r.get(8)?;
        let scale = if factor > 0.0 && factor.is_finite() {
            factor / latest_factor
        } else {
            1.0
        };
        Ok(Bar {
            ts: r.get(0)?,
            open: r.get::<_, f64>(1)? * scale,
            high: r.get::<_, f64>(2)? * scale,
            low: r.get::<_, f64>(3)? * scale,
            close: r.get::<_, f64>(4)? * scale,
            volume: r.get(5)?,
            amount: r.get(6)?,
            source: r.get(7)?,
        })
    };
    let rows = match (from.is_empty(), to.is_empty()) {
        (false, false) => stmt.query_map(
            rusqlite::params![market, code, &source, from, to, limit],
            map,
        ),
        (true, false) => stmt.query_map(rusqlite::params![market, code, &source, to, limit], map),
        (false, true) => stmt.query_map(rusqlite::params![market, code, &source, from, limit], map),
        (true, true) => stmt.query_map(rusqlite::params![market, code, &source, limit], map),
    }
    .map_err(|e| format!("DB_QUERY_FAILED: {}", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("DB_READ_FAILED: {}", e))?);
    }
    Ok(out)
}

fn clamp_limit(limit: usize) -> usize {
    if limit == 0 {
        500
    } else {
        limit.min(5000)
    }
}

/// The latest date present for one instrument (None = no data).
pub fn latest_ts(
    conn: &rusqlite::Connection,
    market: &str,
    code: &str,
) -> Result<Option<String>, String> {
    let Some(source) = series_source(conn, market, code)? else {
        return Ok(None);
    };
    latest_ts_for_source(conn, market, code, &source)
}

/// Synthesizes weekly or monthly bars from a daily series. The bucket key is
/// the ISO week (`YYYY-Wnn`) or month (`YYYY-MM`) of the bar's date; OHLC
/// aggregates (first open / max high / min low / last close) and volume sums.
pub fn resample(bars: &[Bar], period: Period) -> Vec<Bar> {
    let mut out: Vec<Bar> = Vec::new();
    for bar in bars {
        let key = bucket_key(&bar.ts, period);
        let last = match out.last_mut() {
            Some(last) if bucket_key(&last.ts, period) == key => last,
            _ => {
                out.push(Bar {
                    ts: bar.ts.clone(),
                    open: bar.open,
                    high: bar.high,
                    low: bar.low,
                    close: bar.close,
                    volume: bar.volume,
                    amount: bar.amount,
                    source: bar.source.clone(),
                });
                continue;
            }
        };
        last.high = last.high.max(bar.high);
        last.low = last.low.min(bar.low);
        last.close = bar.close;
        last.volume += bar.volume;
        last.amount = match (last.amount, bar.amount) {
            (Some(a), Some(b)) => Some(a + b),
            (None, b) => b,
            (a, None) => a,
        };
        // The bucket label follows the LAST day of the bucket (the bar the
        // bucket "closes" on), which is what a chart axis wants.
        last.ts = bar.ts.clone();
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Period {
    Day,
    Week,
    Month,
}

fn bucket_key(ts: &str, period: Period) -> String {
    match period {
        Period::Day => ts.to_string(),
        // Weekly/monthly keys never need the day part; a wrong-length ts
        // simply yields a degenerate bucket per bar rather than a panic.
        Period::Week => week_key(ts),
        Period::Month => ts.chars().take(7).collect(),
    }
}

/// ISO-8601 week key (`2026-W07`); falls back to the raw date for malformed
/// input so resample stays total.
fn week_key(ts: &str) -> String {
    if ts.len() < 10 {
        return ts.to_string();
    }
    // days since 1970-01-01 (a Thursday: the epoch week starts on Thu).
    let days = match days_from_civil(ts) {
        Some(d) => d,
        None => return ts.to_string(),
    };
    // 1970-01-01 is week 1970-W01 (Thu-started, ISO-weeks align on it).
    let week = (days + 3) / 7; // floor
    let weeks_from_civil_1970w01 = week;
    let year = 1970 + weeks_from_civil_1970w01.div_euclid(52).saturating_sub(1);
    // Compute the true ISO week from the date itself instead of guessing.
    let (iso_year, iso_week) = iso_week_from_days(days);
    let _ = year;
    format!("{:04}-W{:02}", iso_year, iso_week)
}

/// (days_from_civil, ISO year, ISO week) from a `YYYY-MM-DD` string.
fn days_from_civil(ts: &str) -> Option<i64> {
    let mut parts = ts.split('-');
    let y: i64 = parts.next()?.parse().ok()?;
    let m: i64 = parts.next()?.parse().ok()?;
    let d: i64 = parts.next()?.parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some(days_from_civil_ymd(y, m, d))
}

/// Howard Hinnant's days_from_civil algorithm (proleptic Gregorian); the
/// -719468 offset converts to "days since 1970-01-01".
pub(crate) fn days_from_civil_ymd(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// ISO week number + ISO year for a date given as days since the epoch.
fn iso_week_from_days(days: i64) -> (i64, i64) {
    // 1970-01-01 was a Thursday (weekday index 3 with Monday=0).
    let weekday = (days + 3).rem_euclid(7); // Monday = 0
                                            // The Thursday of this week pins the ISO year.
    let thursday = days - weekday + 3;
    let iso_year = civil_from_days(thursday).0;
    // Jan 4 is always in ISO week 1.
    let jan4 = days_from_civil_ymd(iso_year, 1, 4);
    let jan4_weekday = (jan4 + 3).rem_euclid(7);
    let week1_monday = jan4 - jan4_weekday;
    let week = (days - week1_monday) / 7 + 1;
    (iso_year, week)
}

/// (year, month, day) from days since the epoch (Hinnant's civil_from_days).
pub(crate) fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bar(ts: &str, close: f64, high: f64, low: f64, volume: f64) -> Bar {
        Bar {
            ts: ts.to_string(),
            open: close,
            high,
            low,
            close,
            volume,
            amount: None,
            source: "test".into(),
        }
    }

    #[test]
    fn query_window_returns_newest_n_in_order() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        super::super::db::migrate(&conn).unwrap();
        let bars: Vec<Bar> = (0..300)
            .map(|i| {
                let d = format!("2025-{:02}-{:02}", 1 + i / 30, 1 + i % 30);
                bar(&d, i as f64, i as f64 + 1.0, i as f64 - 1.0, 100.0)
            })
            .collect();
        upsert_bars(&conn, "cn", "600519", &bars).unwrap();
        let got = query_bars(&conn, "cn", "600519", "", "", 120).unwrap();
        assert_eq!(got.len(), 120);
        assert_eq!(
            got[0].ts, bars[180].ts,
            "the window starts at the 181st bar"
        );
        assert_eq!(got.last().unwrap().ts, bars[299].ts);
        assert!(got.windows(2).all(|w| w[0].ts < w[1].ts), "ascending order");
    }

    #[test]
    fn query_bars_adjusts_prices_with_the_stored_factor_and_keeps_latest_basis() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        super::super::db::migrate(&conn).unwrap();
        let bars = vec![
            (bar("2026-01-02", 100.0, 100.0, 100.0, 10.0), 0.9),
            (bar("2026-01-05", 100.0, 100.0, 100.0, 10.0), 1.0),
        ];
        upsert_bars_factored(&conn, "us", "NVDA", &bars).unwrap();
        let got = query_bars(&conn, "us", "NVDA", "", "", 10).unwrap();
        assert_eq!(got.len(), 2);
        // The earlier raw 100 is derived at 100 * 0.9 / 1.0; the newest bar is
        // the basis (factor / itself = 1).
        assert!((got[0].close - 90.0).abs() < 1e-9);
        assert!((got[1].close - 100.0).abs() < 1e-9);
        // Stored raw prices stay untouched.
        let raw: f64 = conn
            .query_row(
                "SELECT close FROM kline_daily WHERE market='us' AND code='NVDA' AND ts='2026-01-02'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(raw, 100.0);
    }

    #[test]
    fn query_bars_reads_one_series_source_and_ignores_mixed_rows() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        super::super::db::migrate(&conn).unwrap();
        let mut old = bar("2024-01-02", 10.0, 10.0, 10.0, 1.0);
        old.source = "yahoo".into();
        upsert_bars(&conn, "us", "NVDA", &[old]).unwrap();
        let mut recent = bar("2026-01-05", 100.0, 100.0, 100.0, 1.0);
        recent.source = "longbridge".into();
        upsert_bars(&conn, "us", "NVDA", &[recent]).unwrap();
        let got = query_bars(&conn, "us", "NVDA", "", "", 10).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].source, "longbridge");
        assert_eq!(
            latest_ts(&conn, "us", "NVDA").unwrap().as_deref(),
            Some("2026-01-05")
        );
        assert_eq!(
            series_source(&conn, "us", "NVDA").unwrap().as_deref(),
            Some("longbridge")
        );
    }

    #[test]
    fn factor_update_rewrites_only_factors_and_sync_state_round_trips() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        super::super::db::migrate(&conn).unwrap();
        let mut first = bar("2026-01-02", 100.0, 100.0, 100.0, 10.0);
        first.source = "longbridge".into();
        let mut second = bar("2026-01-05", 100.0, 100.0, 100.0, 10.0);
        second.source = "longbridge".into();
        upsert_bars_factored(&conn, "us", "NVDA", &[(first, 1.0), (second, 1.0)]).unwrap();
        let n = update_source_factors(
            &conn,
            "us",
            "NVDA",
            "longbridge",
            &[("2026-01-02".to_string(), 0.8)],
        )
        .unwrap();
        assert_eq!(n, 1);
        let got = query_bars(&conn, "us", "NVDA", "", "", 10).unwrap();
        assert!((got[0].close - 80.0).abs() < 1e-9);
        assert!((got[1].close - 100.0).abs() < 1e-9);

        let state = SyncState {
            full_from: "2021-12-24".into(),
            factor_as_of: "2026-12-24".into(),
            latest_ts: "2026-01-05".into(),
            synced_at: 42,
        };
        put_sync_state(&conn, "us", "NVDA", "longbridge", &state).unwrap();
        let loaded = get_sync_state(&conn, "us", "NVDA", "longbridge")
            .unwrap()
            .expect("state");
        assert_eq!(loaded.full_from, "2021-12-24");
        assert_eq!(loaded.latest_ts, "2026-01-05");
        assert_eq!(loaded.synced_at, 42);
        assert_eq!(
            count_source_bars(&conn, "us", "NVDA", "longbridge").unwrap(),
            2
        );
    }

    #[test]
    fn resample_weekly_and_monthly_aggregate() {
        let bars = vec![
            bar("2026-01-02", 10.0, 11.0, 9.5, 100.0),
            bar("2026-01-05", 11.0, 12.0, 10.5, 150.0),
            bar("2026-01-07", 12.0, 13.0, 11.0, 120.0),
            bar("2026-02-02", 13.0, 14.0, 12.5, 90.0),
        ];
        let weeks = resample(&bars, Period::Week);
        // 01-02 is its own ISO week; 01-05/01-07 share one; 02-02 another.
        assert_eq!(weeks.len(), 3);
        assert_eq!(weeks[1].ts, "2026-01-07");
        assert_eq!(weeks[1].open, 11.0);
        assert_eq!(weeks[1].close, 12.0);
        assert_eq!(weeks[1].high, 13.0);
        assert_eq!(weeks[1].low, 10.5);
        assert_eq!(weeks[1].volume, 270.0);

        let months = resample(&bars, Period::Month);
        assert_eq!(months.len(), 2);
        assert_eq!(months[0].ts, "2026-01-07");
        assert_eq!(months[0].volume, 370.0);
        assert_eq!(months[1].ts, "2026-02-02");
    }

    #[test]
    fn iso_week_matches_known_dates() {
        // 2026-01-01 is a Thursday and belongs to 2026-W01.
        let days = days_from_civil("2026-01-01").unwrap();
        assert_eq!(iso_week_from_days(days), (2026, 1));
        // 2026-01-05 is the Monday of W02.
        let days = days_from_civil("2026-01-05").unwrap();
        assert_eq!(iso_week_from_days(days), (2026, 2));
        // A year boundary: 2026-01-02 is still W01, 2025-12-29 (Mon) is
        // 2026-W01 by ISO (the week containing Jan 1).
        let days = days_from_civil("2025-12-29").unwrap();
        assert_eq!(iso_week_from_days(days), (2026, 1));
        assert_eq!(week_key("2026-01-05"), "2026-W02");
    }

    #[test]
    fn resample_handles_bad_dates_without_panic() {
        let bars = vec![
            bar("bad", 1.0, 1.0, 1.0, 1.0),
            bar("2026-01-02", 2.0, 2.0, 2.0, 2.0),
        ];
        let weeks = resample(&bars, Period::Week);
        assert_eq!(
            weeks.len(),
            2,
            "a malformed date degrades to its own bucket"
        );
    }
}
