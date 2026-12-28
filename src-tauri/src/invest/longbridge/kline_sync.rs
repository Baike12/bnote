//! Incremental daily K-line sync from Longbridge.
//!
//! The stored series is immutable raw OHLCV plus a forward-adjustment factor
//! per bar. The first sync pulls a five-year raw + forward history; later
//! syncs pull only the window from five days before the newest stored bar to
//! today so the overlap can repair revised bars and detect corporate actions.
//! When the overlap factor disagrees with the stored factor, a dividend or
//! split changed the forward basis and every stored factor is recomputed;
//! otherwise only new bars are appended. Unsettled sessions (today's partial
//! bar during trading hours, judged in the market's timezone) never enter
//! `kline_daily`.

use std::collections::{BTreeMap, HashMap};

use serde::Serialize;
use serde_json::json;

use super::{parse, symbol, LongbridgeService};
use crate::invest::db::{self, Db};
use crate::invest::model::Bar;
use crate::invest::{instruments, kline};

/// How far back the first sync pulls (about five years of daily bars).
const INITIAL_DAYS: i64 = 5 * 365;
/// Days before the newest stored bar re-fetched for overlap repair/check.
const OVERLAP_DAYS: i64 = 5;
/// Longbridge caps one candlestick response at 1000 bars.
const PAGE_LIMIT: usize = 1000;
/// A factor difference beyond this relative tolerance means a corporate
/// action changed the forward-adjusted basis.
const FACTOR_EPSILON: f64 = 1e-6;

#[derive(Debug, Clone, Serialize)]
pub struct KlineSyncSummary {
    pub market: String,
    pub code: String,
    pub symbol: String,
    /// `full` (first sync / rebuild) or `incremental`.
    pub mode: String,
    pub added: usize,
    pub updated: usize,
    pub total: usize,
    pub factor_rebuilt: bool,
    pub latest_ts: Option<String>,
    pub fetched_at: i64,
    pub fetched_at_text: String,
}

/// Whether a daily bar dated `ts` has settled in `market` at `now` (Unix
/// seconds). Before the market close of its own trading day a bar is still
/// partial; a session is considered settled 10 minutes after the close.
pub fn is_bar_settled(ts: &str, market: &str, now: i64) -> bool {
    let offset = market_utc_offset_secs(market, now);
    let local = now + offset;
    let days = local.div_euclid(86_400);
    let minutes = local.rem_euclid(86_400) / 60;
    let (y, m, d) = crate::invest::kline::civil_from_days(days);
    let local_date = format!("{y:04}-{m:02}-{d:02}");
    let close_minutes = match market {
        "cn" => 15 * 60,
        "hk" | "us" => 16 * 60,
        "sg" => 17 * 60,
        _ => 15 * 60,
    };
    match ts.cmp(local_date.as_str()) {
        std::cmp::Ordering::Less => true,
        std::cmp::Ordering::Greater => false,
        std::cmp::Ordering::Equal => minutes >= close_minutes + 10,
    }
}

fn market_utc_offset_secs(market: &str, utc_secs: i64) -> i64 {
    match market {
        "cn" | "hk" | "sg" => 8 * 3600,
        "us" => {
            if us_dst(utc_secs) {
                -4 * 3600
            } else {
                -5 * 3600
            }
        }
        _ => 0,
    }
}

/// US daylight saving: from the second Sunday of March 07:00 UTC to the first
/// Sunday of November 06:00 UTC.
fn us_dst(utc_secs: i64) -> bool {
    let days = utc_secs.div_euclid(86_400);
    let (year, month, _) = crate::invest::kline::civil_from_days(days);
    match month {
        4..=10 => true,
        1..=2 | 12 => false,
        3 => {
            let start = nth_sunday(year, 3, 2);
            let start_secs =
                crate::invest::kline::days_from_civil_ymd(year, 3, start) * 86_400 + 7 * 3600;
            utc_secs >= start_secs
        }
        11 => {
            let end = nth_sunday(year, 11, 1);
            let end_secs =
                crate::invest::kline::days_from_civil_ymd(year, 11, end) * 86_400 + 6 * 3600;
            utc_secs < end_secs
        }
        _ => false,
    }
}

/// Day-of-month of the `nth` Sunday (1-based) in a given month.
fn nth_sunday(year: i64, month: i64, nth: i64) -> i64 {
    // 1970-01-01 was a Thursday; Monday=0 gives Thursday=3.
    let first_day = crate::invest::kline::days_from_civil_ymd(year, month, 1);
    let weekday = (first_day + 3).rem_euclid(7); // Monday=0
    let first_sunday_offset = (6 - weekday).rem_euclid(7);
    1 + first_sunday_offset + (nth - 1) * 7
}

/// Fetches daily bars for `[start, end]` page by page (each response is
/// capped at 1000 bars), oldest first.
async fn fetch_range(
    client: &super::client::LongbridgeClient,
    longbridge_symbol: &str,
    start: &str,
    end: &str,
    adjust: &str,
) -> Result<Vec<Bar>, String> {
    let mut by_ts: BTreeMap<String, Bar> = BTreeMap::new();
    let mut cursor_end = end.to_string();
    for _ in 0..40 {
        let payload = client
            .request(
                "quote.history_candlesticks_by_date",
                json!({
                    "symbol": longbridge_symbol,
                    "period": "day",
                    "start": start,
                    "end": cursor_end,
                    "adjust": adjust,
                }),
            )
            .await?;
        let page = parse::parse_bars(&payload, super::SOURCE);
        if page.is_empty() {
            break;
        }
        let first = page
            .first()
            .map(|bar| bar.ts.clone())
            .ok_or_else(|| "NO_DATA: empty candlestick page".to_string())?;
        let full_page = page.len() >= PAGE_LIMIT;
        for bar in page {
            by_ts.insert(bar.ts.clone(), bar);
        }
        if !full_page || first.as_str() <= start {
            break;
        }
        let Some(previous_day) = crate::invest::risk::add_days(&first, -1) else {
            break;
        };
        if previous_day.as_str() < start {
            break;
        }
        cursor_end = previous_day;
    }
    Ok(by_ts.into_values().collect())
}

fn factor_of(raw_close: f64, forward_close: Option<f64>) -> f64 {
    match forward_close {
        Some(forward) if raw_close > 0.0 && forward > 0.0 && forward.is_finite() => {
            forward / raw_close
        }
        _ => 1.0,
    }
}

fn factors_changed(stored: &HashMap<String, f64>, fresh: &HashMap<String, f64>) -> bool {
    for (ts, old) in stored {
        let Some(new) = fresh.get(ts) else {
            continue;
        };
        let scale = old.abs().max(1.0);
        if (new - old).abs() > FACTOR_EPSILON * scale {
            return true;
        }
    }
    false
}

/// Syncs one symbol's daily bars: full five-year history on the first call or
/// when no sync state exists, incremental otherwise.
pub async fn sync_kline(
    service: &LongbridgeService,
    db: &Db,
    market: &str,
    code: &str,
) -> Result<KlineSyncSummary, String> {
    let market = symbol::normalize_market(market)?.to_string();
    let code = code.trim().to_string();
    let longbridge_symbol = symbol::to_longbridge(&market, &code)?;
    let client = service.client().await?;
    let now = super::now_secs();
    let today = crate::invest::risk::iso_from_unix(now);

    let (state, has_rows) = db::with_conn(db, |conn| {
        Ok((
            kline::get_sync_state(conn, &market, &code, super::SOURCE)?,
            kline::latest_ts_for_source(conn, &market, &code, super::SOURCE)?.is_some(),
        ))
    })?;

    match state {
        Some(prev) if has_rows && !prev.full_from.is_empty() && !prev.factor_as_of.is_empty() => {
            incremental(
                &client,
                db,
                &market,
                &code,
                &longbridge_symbol,
                &prev,
                &today,
                now,
            )
            .await
        }
        _ => {
            let start = crate::invest::risk::iso_from_unix(now - INITIAL_DAYS * 86_400);
            full_build(
                &client,
                db,
                &market,
                &code,
                &longbridge_symbol,
                &start,
                &today,
                now,
            )
            .await
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn full_build(
    client: &super::client::LongbridgeClient,
    db: &Db,
    market: &str,
    code: &str,
    longbridge_symbol: &str,
    start: &str,
    today: &str,
    now: i64,
) -> Result<KlineSyncSummary, String> {
    let raw = fetch_range(client, longbridge_symbol, start, today, "none").await?;
    let forward = fetch_range(client, longbridge_symbol, start, today, "forward").await?;
    if raw.is_empty() {
        return Err(format!(
            "NO_DATA: Longbridge returned no daily bars for {longbridge_symbol} since {start}"
        ));
    }
    let forward_close: HashMap<String, f64> =
        forward.into_iter().map(|bar| (bar.ts, bar.close)).collect();
    let mut pairs: Vec<(Bar, f64)> = Vec::new();
    for bar in raw {
        if !is_bar_settled(&bar.ts, market, now) {
            continue;
        }
        let factor = factor_of(bar.close, forward_close.get(&bar.ts).copied());
        pairs.push((bar, factor));
    }
    let latest = pairs
        .last()
        .map(|(bar, _)| bar.ts.clone())
        .ok_or_else(|| "NO_DATA: every Longbridge daily bar is still unsettled".to_string())?;
    let total = pairs.len();
    let tx_state = kline::SyncState {
        full_from: start.to_string(),
        factor_as_of: today.to_string(),
        latest_ts: latest.clone(),
        synced_at: now,
    };
    db::with_conn(db, |conn| {
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| format!("DB_WRITE_FAILED: kline transaction: {e}"))?;
        instruments::ensure(&tx, market, code, code)?;
        kline::delete_source_bars(&tx, market, code, super::SOURCE)?;
        kline::upsert_bars_factored(&tx, market, code, &pairs)?;
        kline::put_sync_state(&tx, market, code, super::SOURCE, &tx_state)?;
        tx.commit()
            .map_err(|e| format!("DB_WRITE_FAILED: kline commit: {e}"))?;
        Ok(())
    })?;
    Ok(KlineSyncSummary {
        market: market.to_string(),
        code: code.to_string(),
        symbol: longbridge_symbol.to_string(),
        mode: "full".to_string(),
        added: total,
        updated: 0,
        total,
        factor_rebuilt: true,
        latest_ts: Some(latest),
        fetched_at: now,
        fetched_at_text: super::unix_text(now),
    })
}

#[allow(clippy::too_many_arguments)]
async fn incremental(
    client: &super::client::LongbridgeClient,
    db: &Db,
    market: &str,
    code: &str,
    longbridge_symbol: &str,
    prev: &kline::SyncState,
    today: &str,
    now: i64,
) -> Result<KlineSyncSummary, String> {
    let overlap_start = crate::invest::risk::add_days(&prev.latest_ts, -OVERLAP_DAYS)
        .unwrap_or_else(|| prev.full_from.clone());
    let from = if overlap_start < prev.full_from {
        prev.full_from.clone()
    } else {
        overlap_start
    };
    let raw_new = fetch_range(client, longbridge_symbol, &from, today, "none").await?;
    let forward_new = fetch_range(client, longbridge_symbol, &from, today, "forward").await?;
    let forward_close: HashMap<String, f64> = forward_new
        .into_iter()
        .map(|bar| (bar.ts, bar.close))
        .collect();
    let stored = db::with_conn(db, |conn| {
        kline::stored_factors(conn, market, code, super::SOURCE, &from, today)
    })?;
    let fresh_factors: HashMap<String, f64> = raw_new
        .iter()
        .filter(|bar| is_bar_settled(&bar.ts, market, now))
        .filter_map(|bar| {
            forward_close
                .get(&bar.ts)
                .map(|close| (bar.ts.clone(), factor_of(bar.close, Some(*close))))
        })
        .collect();

    let mut factor_rebuilt = false;
    let mut added = 0usize;
    let mut updated = 0usize;
    let mut latest = prev.latest_ts.clone();

    if factors_changed(&stored, &fresh_factors) {
        factor_rebuilt = true;
        // Recompute every stored bar's factor from one fresh forward history.
        let forward_all =
            fetch_range(client, longbridge_symbol, &prev.full_from, today, "forward").await?;
        let forward_all_close: HashMap<String, f64> = forward_all
            .into_iter()
            .map(|bar| (bar.ts, bar.close))
            .collect();
        let mut new_pairs: Vec<(Bar, f64)> = Vec::new();
        for bar in raw_new {
            if !is_bar_settled(&bar.ts, market, now) {
                continue;
            }
            if bar.ts > prev.latest_ts {
                added += 1;
                latest = bar.ts.clone();
            } else {
                updated += 1;
            }
            let factor = factor_of(bar.close, forward_all_close.get(&bar.ts).copied());
            new_pairs.push((bar, factor));
        }
        let state_next = kline::SyncState {
            full_from: prev.full_from.clone(),
            factor_as_of: today.to_string(),
            latest_ts: latest.clone(),
            synced_at: now,
        };
        db::with_conn(db, |conn| {
            let tx = conn
                .unchecked_transaction()
                .map_err(|e| format!("DB_WRITE_FAILED: kline transaction: {e}"))?;
            instruments::ensure(&tx, market, code, code)?;
            let closes =
                kline::source_closes(&tx, market, code, super::SOURCE, &prev.full_from, today)?;
            let mut updates: Vec<(String, f64)> = Vec::new();
            for (ts, raw_close) in &closes {
                if let Some(forward_close) = forward_all_close.get(ts) {
                    updates.push((ts.clone(), factor_of(*raw_close, Some(*forward_close))));
                }
            }
            kline::update_source_factors(&tx, market, code, super::SOURCE, &updates)?;
            kline::upsert_bars_factored(&tx, market, code, &new_pairs)?;
            kline::put_sync_state(&tx, market, code, super::SOURCE, &state_next)?;
            tx.commit()
                .map_err(|e| format!("DB_WRITE_FAILED: kline commit: {e}"))?;
            Ok(())
        })?;
    } else {
        let mut pairs: Vec<(Bar, f64)> = Vec::new();
        for bar in raw_new {
            if !is_bar_settled(&bar.ts, market, now) {
                continue;
            }
            let factor = forward_close
                .get(&bar.ts)
                .map(|close| factor_of(bar.close, Some(*close)))
                .or_else(|| stored.get(&bar.ts).copied())
                .unwrap_or(1.0);
            if bar.ts > prev.latest_ts {
                added += 1;
                latest = bar.ts.clone();
            } else {
                updated += 1;
            }
            pairs.push((bar, factor));
        }
        let state_next = kline::SyncState {
            full_from: prev.full_from.clone(),
            factor_as_of: today.to_string(),
            latest_ts: latest.clone(),
            synced_at: now,
        };
        db::with_conn(db, |conn| {
            let tx = conn
                .unchecked_transaction()
                .map_err(|e| format!("DB_WRITE_FAILED: kline transaction: {e}"))?;
            instruments::ensure(&tx, market, code, code)?;
            kline::upsert_bars_factored(&tx, market, code, &pairs)?;
            kline::put_sync_state(&tx, market, code, super::SOURCE, &state_next)?;
            tx.commit()
                .map_err(|e| format!("DB_WRITE_FAILED: kline commit: {e}"))?;
            Ok(())
        })?;
    }
    let total = db::with_conn(db, |conn| {
        kline::count_source_bars(conn, market, code, super::SOURCE)
    })?;
    Ok(KlineSyncSummary {
        market: market.to_string(),
        code: code.to_string(),
        symbol: longbridge_symbol.to_string(),
        mode: "incremental".to_string(),
        added,
        updated,
        total,
        factor_rebuilt,
        latest_ts: Some(latest),
        fetched_at: now,
        fetched_at_text: super::unix_text(now),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settlement_follows_each_markets_close_and_timezone() {
        // 2026-12-24 14:00 UTC = 22:00 Shanghai (after CN close).
        let cn_evening = 1_798_120_800; // 2026-12-24 14:00:00 UTC
        assert!(is_bar_settled("2026-12-24", "cn", cn_evening));
        // 2026-12-24 06:00 UTC = 14:00 Shanghai (before the 15:00 close).
        let cn_afternoon = cn_evening - 8 * 3600;
        assert!(!is_bar_settled("2026-12-24", "cn", cn_afternoon));
        // 2026-12-24 21:10 UTC = 16:10 New York (EST, past the close buffer).
        let us_after_close = 1_798_146_600; // 2026-12-24 21:10:00 UTC
        assert!(is_bar_settled("2026-12-24", "us", us_after_close));
        // 15:00 New York is still open.
        assert!(!is_bar_settled("2026-12-24", "us", us_after_close - 3600));
        // A past date is always settled; a future date never is.
        assert!(is_bar_settled("2026-12-23", "us", us_after_close));
        assert!(!is_bar_settled("2026-12-25", "us", us_after_close));
    }

    #[test]
    fn us_dst_windows_follow_the_second_sunday_of_march_and_first_of_november() {
        // 2026: DST starts March 8 (second Sunday) and ends November 1.
        let march_7 = crate::invest::kline::days_from_civil_ymd(2026, 3, 7) * 86_400 + 12 * 3600;
        let march_8_before =
            crate::invest::kline::days_from_civil_ymd(2026, 3, 8) * 86_400 + 6 * 3600;
        let march_8_after =
            crate::invest::kline::days_from_civil_ymd(2026, 3, 8) * 86_400 + 7 * 3600;
        assert!(!us_dst(march_7));
        assert!(!us_dst(march_8_before));
        assert!(us_dst(march_8_after));
        let nov_1_before =
            crate::invest::kline::days_from_civil_ymd(2026, 11, 1) * 86_400 + 5 * 3600;
        let nov_1_after =
            crate::invest::kline::days_from_civil_ymd(2026, 11, 1) * 86_400 + 6 * 3600;
        assert!(us_dst(nov_1_before));
        assert!(!us_dst(nov_1_after));
    }

    #[test]
    fn factor_changes_are_detected_beyond_tolerance() {
        let mut stored = HashMap::new();
        stored.insert("2026-12-23".to_string(), 0.95);
        let mut fresh = HashMap::new();
        fresh.insert("2026-12-23".to_string(), 0.95 + 1e-9);
        assert!(!factors_changed(&stored, &fresh));
        fresh.insert("2026-12-23".to_string(), 0.94);
        assert!(factors_changed(&stored, &fresh));
    }

    #[test]
    fn factor_of_guards_zero_and_missing_inputs() {
        assert_eq!(factor_of(100.0, Some(95.0)), 0.95);
        assert_eq!(factor_of(0.0, Some(95.0)), 1.0);
        assert_eq!(factor_of(100.0, None), 1.0);
        assert_eq!(factor_of(100.0, Some(0.0)), 1.0);
    }
}
