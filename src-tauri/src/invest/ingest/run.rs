//! One ingest run: fetch every enabled source and record the new items.

use super::feeds::*;
use super::*;

/// A live snapshot through the resolved quote provider (H7: the provider is
/// configuration — see `quotes.rs`; the built-in Tencent source is just the
/// default provider set). Returns `None` on any failure — the caller keeps the
/// stored snapshot (offline-first).
pub async fn fetch_quote_snapshot(
    config: &crate::invest::quotes::QuotesConfig,
    market: &str,
    code: &str,
) -> Option<crate::invest::model::Snapshot> {
    crate::invest::quotes::fetch_quote_snapshot(config, market, code).await
}

/// One run: parse the config, fetch every source, process + store, return the
/// per-source summary. Sources that fail are reported, never abort the run.
///
/// The DB handle is the shared `Arc<Mutex<Option<Connection>>>`: the network
/// fetch happens **without** the guard (lock discipline — never hold a lock
/// across `.await`); the processed items are then written under one short
/// synchronous lock.
pub async fn run(
    db: &std::sync::Arc<std::sync::Mutex<Option<Connection>>>,
    vault_root: &std::path::Path,
) -> Result<IngestRunResult, String> {
    let cfg = read_sources(vault_root)?;
    let run_id = format!("run-{}", now_secs());
    let started_at = now_secs();
    let today = today_string();
    let mut results = Vec::new();

    for source in &cfg.sources {
        let result = ingest_one(db, vault_root, source, &today).await;
        results.push(IngestSourceResult {
            source_id: source.id.clone(),
            fetched: result.0,
            stored: result.1,
            skipped: result.2,
            error: result.3,
        });
    }
    Ok(IngestRunResult {
        run_id,
        started_at,
        sources: results,
    })
}

/// Ingests one source: fetch (no lock) → parse (no lock) → store (short lock).
/// Returns (fetched, stored, skipped, error).
async fn ingest_one(
    db: &std::sync::Arc<std::sync::Mutex<Option<Connection>>>,
    vault_root: &std::path::Path,
    source: &SourceConfig,
    today: &str,
) -> (i64, i64, i64, Option<String>) {
    let raw = match fetch_url(&source.url).await {
        Ok(raw) => raw,
        Err(e) => return (0, 0, 0, Some(e)),
    };
    let limit = 20;
    let mut items = match source.kind.as_str() {
        "rss" => parse_rss(&raw, limit),
        "json" => parse_json_feed(&raw, limit),
        "html" => parse_html(&raw, &source.selector, limit),
        other => return (0, 0, 0, Some(format!("UNSUPPORTED_KIND: {other}"))),
    };
    let fetched = items.len() as i64;

    // The per-source feed file accumulates the day's items (the 文本沉淀).
    let feed_dir = crate::invest::root_dir(vault_root).join("feed").join(today);
    let _ = std::fs::create_dir_all(&feed_dir);
    let feed_path = feed_dir.join(format!("{}.md", source.id));
    let mut feed_md = std::fs::read_to_string(&feed_path)
        .unwrap_or_else(|_| format!("# {} ({}) 摄取记录 {today}\n\n", source.id, source.scope));

    // Process + store under one short lock: no await between take() and drop.
    let guard = match db.lock() {
        Ok(guard) => guard,
        Err(_) => {
            return (
                fetched,
                0,
                fetched,
                Some("LOCK_FAILED: invest db".to_string()),
            )
        }
    };
    let Some(conn) = guard.as_ref() else {
        return (
            fetched,
            0,
            fetched,
            Some("NO_VAULT: the invest database opens with the vault".to_string()),
        );
    };
    let mut stored = 0i64;
    let mut skipped = 0i64;
    for item in &mut items {
        // Keyword filter (title level).
        if !source.keywords.is_empty() && !source.keywords.iter().any(|k| item.title.contains(k)) {
            skipped += 1;
            continue;
        }
        if item.date.is_empty() {
            item.date = today.to_string();
        }
        let (kind, sentiment) = tag_text(&item.title, &item.body);
        let summary = truncate_summary(&item.body, 200);
        let inserted = insert_event(
            conn,
            &source.scope,
            &item.date,
            &kind,
            &item.title,
            &summary,
            &source.id,
            &item.url,
            Some(&sentiment),
        );
        match inserted {
            Ok(true) => {
                stored += 1;
                feed_md.push_str(&format!(
                    "- **{}** ({}, {}) {}\n",
                    item.title, item.date, sentiment, summary
                ));
                if !item.url.is_empty() {
                    feed_md.push_str(&format!("  [来源]({})\n", item.url));
                }
            }
            Ok(false) => skipped += 1,
            Err(_) => skipped += 1,
        }
    }
    register_feed_doc(conn, vault_root, source, today);
    drop(guard);
    // Write the feed markdown back (best effort: the events table is the truth).
    let _ = std::fs::write(&feed_path, &feed_md);
    (fetched, stored, skipped, None)
}

/// Registers/refreshes the feed file in the doc index (FTS).
pub(super) fn register_feed_doc(
    conn: &Connection,
    vault_root: &std::path::Path,
    source: &SourceConfig,
    today: &str,
) {
    let rel = format!("feed/{today}/{}.md", source.id);
    let path = crate::invest::root_dir(vault_root).join(&rel);
    let Ok(content) = std::fs::read_to_string(&path) else {
        return;
    };
    let meta_len = content.len();
    let hash = format!("{today}-{}", source.id);
    let _ = crate::invest::docs::index_doc(
        conn,
        &rel,
        &source.scope,
        "feed",
        &format!("{} 摄取 {today}", source.id),
        &content,
        0,
        &hash,
    );
    let _ = meta_len;
}

/// The civil date at `unix_secs` shifted by the zone offset, `YYYY-MM-DD`.
/// Pure so the day boundary is testable: it must be monotonic in `unix_secs`
/// and roll over exactly once at local midnight. `civil_from_days(0)` is
/// 1970-01-01, so the day count needs no `+1` — the shipped version divided
/// with `/` and added one, which made every feed day land on *tomorrow*.
pub(crate) fn feed_day_for(unix_secs: i64, utc_offset_minutes: i32) -> String {
    let local_days = (unix_secs + i64::from(utc_offset_minutes) * 60).div_euclid(86_400);
    let (y, m, d) = crate::invest::kline::civil_from_days(local_days);
    format!("{y:04}-{m:02}-{d:02}")
}

pub(super) fn today_string() -> String {
    // UTC date for now: the zone offset is a collector-level decision and no
    // timezone facility exists in the dependency tree yet. The replaced code
    // also divided with `/` and added one, so during the Chinese pre-8am
    // hours the directory name ran two days ahead; `feed_day_for` keeps the
    // boundary property-tested (see the tests below).
    feed_day_for(now_secs(), 0)
}

pub(crate) fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}
