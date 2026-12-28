//! The local mirror of the Longbridge watchlist.
//!
//! The account's watchlist is the single source of truth for "自选"; this
//! module caches it in `longbridge_watchlist` + `instruments` so the list rail
//! renders offline. Every refresh replaces the mirror as a whole inside one
//! transaction, and the instrument rows it touches are created (preserving
//! existing metadata) while `instruments.watch` mirrors membership for the
//! list's watched-first ordering.

use rusqlite::Connection;

use crate::invest::instruments;
use crate::invest::longbridge::account::{WatchlistGroup, WatchlistView};
use crate::invest::longbridge::unix_text;

const SYNCED_AT_KEY: &str = "watchlist_synced_at";

pub fn meta_get(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    match conn.query_row(
        "SELECT value FROM longbridge_meta WHERE key=?1",
        rusqlite::params![key],
        |r| r.get(0),
    ) {
        Ok(value) => Ok(Some(value)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(format!("DB_QUERY_FAILED: {}", e)),
    }
}

pub fn meta_set(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO longbridge_meta(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        rusqlite::params![key, value],
    )
    .map_err(|e| format!("DB_WRITE_FAILED: meta {key}: {e}"))?;
    Ok(())
}

/// Replaces the mirrored watchlist and mirrors membership onto
/// `instruments.watch`. Returns the number of mirrored items.
pub fn replace_mirror(
    conn: &Connection,
    groups: &[WatchlistGroup],
    now: i64,
) -> Result<usize, String> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("DB_WRITE_FAILED: watchlist transaction: {e}"))?;
    tx.execute("DELETE FROM longbridge_watchlist", [])
        .map_err(|e| format!("DB_WRITE_FAILED: watchlist clear: {e}"))?;
    let mut count = 0usize;
    for (group_pos, group) in groups.iter().enumerate() {
        for (item_pos, item) in group.items.iter().enumerate() {
            tx.execute(
                "INSERT INTO longbridge_watchlist(
                   group_id, group_name, group_pos, item_pos, market, code, symbol, name,
                   watched_price, watched_at, pinned)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                 ON CONFLICT(group_id, market, code) DO UPDATE SET
                   group_name=excluded.group_name, group_pos=excluded.group_pos,
                   item_pos=excluded.item_pos, symbol=excluded.symbol, name=excluded.name,
                   watched_price=excluded.watched_price, watched_at=excluded.watched_at,
                   pinned=excluded.pinned",
                rusqlite::params![
                    group.id,
                    group.name,
                    group_pos as i64,
                    item_pos as i64,
                    item.market,
                    item.code,
                    item.symbol,
                    item.name,
                    item.watched_price,
                    item.watched_at,
                    if item.pinned { 1 } else { 0 },
                ],
            )
            .map_err(|e| format!("DB_WRITE_FAILED: watchlist {}: {e}", item.code))?;
            instruments::ensure(&tx, &item.market, &item.code, &item.name)?;
            count += 1;
        }
    }
    // Single writer: membership is the union of every group.
    tx.execute("UPDATE instruments SET watch=0", [])
        .map_err(|e| format!("DB_WRITE_FAILED: watch reset: {e}"))?;
    tx.execute(
        "UPDATE instruments SET watch=1 WHERE EXISTS (
           SELECT 1 FROM longbridge_watchlist w
            WHERE w.market=instruments.market AND w.code=instruments.code)",
        [],
    )
    .map_err(|e| format!("DB_WRITE_FAILED: watch mirror: {e}"))?;
    meta_set(&tx, SYNCED_AT_KEY, &now.to_string())?;
    tx.commit()
        .map_err(|e| format!("DB_WRITE_FAILED: watchlist commit: {e}"))?;
    Ok(count)
}

/// Reads the mirrored watchlist (offline, no network).
pub fn read_mirror(conn: &Connection) -> Result<WatchlistView, String> {
    let mut stmt = conn
        .prepare(
            "SELECT group_id, group_name, market, code, symbol, name, watched_price, watched_at, pinned
               FROM longbridge_watchlist
              ORDER BY group_pos ASC, item_pos ASC",
        )
        .map_err(|e| format!("DB_PREPARE_FAILED: {}", e))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, Option<f64>>(6)?,
                r.get::<_, Option<String>>(7)?,
                r.get::<_, i64>(8)?,
            ))
        })
        .map_err(|e| format!("DB_QUERY_FAILED: {}", e))?;
    let mut groups: Vec<WatchlistGroup> = Vec::new();
    for row in rows {
        let (group_id, group_name, market, code, symbol, name, watched_price, watched_at, pinned) =
            row.map_err(|e| format!("DB_READ_FAILED: {}", e))?;
        let group = match groups.last_mut() {
            Some(last) if last.id == group_id => last,
            _ => {
                groups.push(WatchlistGroup {
                    id: group_id,
                    name: group_name,
                    items: Vec::new(),
                });
                groups.last_mut().expect("just pushed")
            }
        };
        group
            .items
            .push(crate::invest::longbridge::account::WatchlistItem {
                market,
                code,
                symbol,
                name,
                watched_price,
                watched_at,
                pinned: pinned != 0,
            });
    }
    let synced_at: Option<i64> =
        meta_get(conn, SYNCED_AT_KEY)?.and_then(|text| text.parse::<i64>().ok());
    Ok(WatchlistView {
        groups,
        synced_at,
        synced_at_text: synced_at.map(unix_text),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::invest::longbridge::account::WatchlistItem;

    fn group(id: &str, name: &str, items: &[(&str, &str, &str, &str)]) -> WatchlistGroup {
        WatchlistGroup {
            id: id.to_string(),
            name: name.to_string(),
            items: items
                .iter()
                .map(|(market, code, symbol, item_name)| WatchlistItem {
                    market: (*market).to_string(),
                    code: (*code).to_string(),
                    symbol: (*symbol).to_string(),
                    name: (*item_name).to_string(),
                    watched_price: None,
                    watched_at: None,
                    pinned: false,
                })
                .collect(),
        }
    }

    #[test]
    fn mirror_round_trips_groups_and_mirrors_watch_flags() {
        let conn = Connection::open_in_memory().unwrap();
        crate::invest::db::migrate(&conn).unwrap();
        instruments::ensure(&conn, "us", "AAPL", "Apple").unwrap();
        crate::invest::instruments::set_watch(&conn, "us", "AAPL", true).unwrap();

        let groups = vec![
            group(
                "all",
                "all",
                &[
                    ("us", "NVDA", "NVDA.US", "NVIDIA"),
                    ("hk", "700", "700.HK", "腾讯控股"),
                ],
            ),
            group("tech", "科技", &[("us", "NVDA", "NVDA.US", "NVIDIA")]),
        ];
        let count = replace_mirror(&conn, &groups, 100).unwrap();
        assert_eq!(count, 3);

        let view = read_mirror(&conn).unwrap();
        assert_eq!(view.groups.len(), 2);
        assert_eq!(view.groups[0].items.len(), 2);
        assert_eq!(view.groups[0].items[1].code, "700");
        assert_eq!(view.synced_at, Some(100));
        assert!(view.synced_at_text.is_some());

        // Watched membership is the union; the local star for AAPL is cleared.
        let nvda = crate::invest::instruments::get(&conn, "us", "NVDA")
            .unwrap()
            .expect("instrument created");
        assert_eq!(nvda.name, "NVIDIA");
        assert!(nvda.watch);
        let aapl = crate::invest::instruments::get(&conn, "us", "AAPL")
            .unwrap()
            .expect("existing row");
        assert!(!aapl.watch);

        // A subsequent refresh replaces the mirror as a whole.
        let next = vec![group("only", "唯一", &[("us", "AAPL", "AAPL.US", "Apple")])];
        replace_mirror(&conn, &next, 200).unwrap();
        let view = read_mirror(&conn).unwrap();
        assert_eq!(view.groups.len(), 1);
        assert_eq!(view.groups[0].items[0].code, "AAPL");
        assert!(
            crate::invest::instruments::get(&conn, "us", "AAPL")
                .unwrap()
                .unwrap()
                .watch
        );
        assert!(
            !crate::invest::instruments::get(&conn, "us", "NVDA")
                .unwrap()
                .unwrap()
                .watch
        );
    }

    #[test]
    fn replace_mirror_preserves_existing_instrument_metadata() {
        let conn = Connection::open_in_memory().unwrap();
        crate::invest::db::migrate(&conn).unwrap();
        instruments::ensure(&conn, "us", "NVDA", "英伟达").unwrap();
        let groups = vec![group("all", "all", &[("us", "NVDA", "NVDA.US", "NVIDIA")])];
        replace_mirror(&conn, &groups, 1).unwrap();
        let row = crate::invest::instruments::get(&conn, "us", "NVDA")
            .unwrap()
            .unwrap();
        assert_eq!(row.name, "英伟达", "an existing row keeps its name");
    }
}
