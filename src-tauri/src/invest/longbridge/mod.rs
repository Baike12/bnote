//! Longbridge data source: a resident `longbridge serve` child process behind
//! the invest mode's explicit sync and live-quote paths.
//!
//! Boundaries:
//! - Only read-only JSON-RPC methods are allowed (the whitelist in `client`);
//!   no trading, order or watchlist-group mutation can be sent.
//! - Sync writes into the local SQLite database with source `longbridge`; the
//!   research tools keep reading the local database only.
//! - Live quotes are timestamped and cached for a short TTL; they never enter
//!   `kline_daily` (historical series stay settled and reproducible).

pub mod account;
pub mod client;
pub mod kline_sync;
pub mod live;
pub mod parse;
pub mod symbol;
pub mod sync;

use std::path::{Path, PathBuf};

pub use account::{fetch_account, fetch_watchlist, AccountView, WatchlistGroup, WatchlistView};
pub use client::LongbridgeClient;
pub use kline_sync::{sync_kline, KlineSyncSummary};
pub use live::{live_quote, LiveQuote};
pub use sync::{sync_symbol, SyncSummary};

/// `source` stored on synced bars and events.
pub const SOURCE: &str = "longbridge";
/// How long a live quote is reused before hitting Longbridge again.
pub const LIVE_TTL_SECS: u64 = 15;

pub fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// `YYYY-MM-DD HH:MM:SS UTC` — the timestamp shown beside live and synced data.
pub fn unix_text(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = crate::invest::kline::civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02} UTC",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// Locates the `longbridge` CLI: env override, PATH, then the usual install
/// dirs. A Finder-launched app gets a bare PATH, so the known locations matter.
pub fn locate_binary() -> Result<PathBuf, String> {
    if let Ok(path) = std::env::var("BNOTE_LONGBRIDGE_BIN") {
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(trimmed);
            if is_executable(&candidate) {
                return Ok(candidate);
            }
            return Err(format!(
                "LONGBRIDGE_UNAVAILABLE: BNOTE_LONGBRIDGE_BIN points to {trimmed}, which is not executable"
            ));
        }
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join("longbridge");
            if is_executable(&candidate) {
                return Ok(candidate);
            }
        }
    }
    let mut known = vec![
        PathBuf::from("/opt/homebrew/bin/longbridge"),
        PathBuf::from("/usr/local/bin/longbridge"),
    ];
    if let Some(home) = std::env::var_os("HOME") {
        known.push(PathBuf::from(&home).join(".local/bin/longbridge"));
        known.push(PathBuf::from(&home).join(".cargo/bin/longbridge"));
    }
    if let Some(found) = known.into_iter().find(|p| is_executable(p)) {
        return Ok(found);
    }
    Err(
        "LONGBRIDGE_UNAVAILABLE: longbridge CLI not found; install longbridge-terminal and log in (longbridge auth login)"
            .to_string(),
    )
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// The service owning the resident child process and the live-quote cache.
/// Process-scoped, shared through `AppState` like the terminal manager.
pub struct LongbridgeService {
    inner: tokio::sync::Mutex<Option<std::sync::Arc<LongbridgeClient>>>,
    cache: std::sync::Mutex<live::LiveCache>,
    account_cache: std::sync::Mutex<Option<(std::time::Instant, account::AccountView)>>,
}

impl Default for LongbridgeService {
    fn default() -> Self {
        Self::new()
    }
}

impl LongbridgeService {
    pub fn new() -> Self {
        Self {
            inner: tokio::sync::Mutex::new(None),
            cache: std::sync::Mutex::new(live::LiveCache::new(std::time::Duration::from_secs(
                LIVE_TTL_SECS,
            ))),
            account_cache: std::sync::Mutex::new(None),
        }
    }

    /// The live client, spawning `longbridge serve` on first use and after the
    /// previous process exited.
    pub async fn client(&self) -> Result<std::sync::Arc<LongbridgeClient>, String> {
        let mut guard = self.inner.lock().await;
        if let Some(client) = guard.as_ref() {
            if client.is_alive() {
                return Ok(client.clone());
            }
        }
        *guard = None;
        let binary = locate_binary()?;
        let client = LongbridgeClient::spawn_serve(&binary).await?;
        *guard = Some(client.clone());
        Ok(client)
    }

    /// Drops the cached client so the next call respawns it.
    pub async fn reset(&self) {
        *self.inner.lock().await = None;
    }

    pub(crate) fn cache_get(&self, key: &str, now: std::time::Instant) -> Option<LiveQuote> {
        let cache = self.cache.lock().ok()?;
        let mut quote = cache.get(key, now)?.clone();
        quote.cached = true;
        Some(quote)
    }

    pub(crate) fn cache_put(&self, key: &str, now: std::time::Instant, quote: &LiveQuote) {
        if let Ok(mut cache) = self.cache.lock() {
            cache.put(key, now, quote.clone());
        }
    }

    pub(crate) fn account_cache_get(
        &self,
        now: std::time::Instant,
    ) -> Option<account::AccountView> {
        let guard = self.account_cache.lock().ok()?;
        let (at, view) = guard.as_ref()?;
        (now.duration_since(*at) < std::time::Duration::from_secs(account::ACCOUNT_TTL_SECS))
            .then(|| view.clone())
    }

    pub(crate) fn account_cache_put(&self, now: std::time::Instant, view: &account::AccountView) {
        if let Ok(mut cache) = self.account_cache.lock() {
            *cache = Some((now, view.clone()));
        }
    }
}
