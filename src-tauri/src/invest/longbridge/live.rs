//! On-demand real-time quote from Longbridge, cached for a short TTL.
//!
//! Live data is timestamped and never written into `kline_daily`, so the
//! settled historical series that indicators, backtests and forecast
//! settlement read stays reproducible.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};

use super::parse;
use super::{symbol, LongbridgeService};

#[derive(Debug, Clone, Serialize)]
pub struct SessionQuote {
    pub last_done: Option<f64>,
    pub timestamp: Option<String>,
    pub volume: Option<f64>,
    pub amount: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LiveQuote {
    pub market: String,
    pub code: String,
    pub symbol: String,
    pub price: f64,
    pub prev_close: Option<f64>,
    pub open: Option<f64>,
    pub high: Option<f64>,
    pub low: Option<f64>,
    pub change_pct: Option<f64>,
    pub volume: Option<f64>,
    pub amount: Option<f64>,
    pub trade_status: Option<String>,
    pub quote_time: Option<String>,
    /// US extended-hours sessions when the quote carries them.
    pub pre_market: Option<SessionQuote>,
    pub post_market: Option<SessionQuote>,
    pub overnight: Option<SessionQuote>,
    pub currency: String,
    pub fetched_at: i64,
    pub fetched_at_text: String,
    /// True when served from the TTL cache instead of a fresh call.
    pub cached: bool,
}

/// A copy of the last live quote per symbol, valid for `ttl`.
pub struct LiveCache {
    ttl: Duration,
    entries: HashMap<String, (Instant, LiveQuote)>,
}

impl LiveCache {
    pub fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            entries: HashMap::new(),
        }
    }

    pub fn get(&self, key: &str, now: Instant) -> Option<&LiveQuote> {
        let (at, value) = self.entries.get(key)?;
        (now.duration_since(*at) < self.ttl).then_some(value)
    }

    pub fn put(&mut self, key: &str, now: Instant, value: LiveQuote) {
        // Drop expired entries so a long session does not grow without bound.
        self.entries
            .retain(|_, (at, _)| now.duration_since(*at) < self.ttl);
        self.entries.insert(key.to_string(), (now, value));
    }
}

fn session(value: Option<&Value>) -> Option<SessionQuote> {
    let obj = value.filter(|v| v.is_object())?;
    let last_done = parse::num_of(Some(obj), "last_done");
    last_done?;
    Some(SessionQuote {
        last_done,
        timestamp: obj
            .get("timestamp")
            .and_then(Value::as_str)
            .map(str::to_string),
        volume: parse::num_of(Some(obj), "volume"),
        amount: parse::num_of(Some(obj), "turnover"),
    })
}

pub(crate) fn parse_live(
    quote: &Value,
    market: &str,
    code: &str,
    symbol: &str,
    now: i64,
) -> Result<LiveQuote, String> {
    let price = parse::num_of(Some(quote), "last_done")
        .ok_or_else(|| format!("LONGBRIDGE_NO_DATA: Longbridge returned no price for {symbol}"))?;
    let prev_close = parse::num_of(Some(quote), "prev_close");
    let change_pct = prev_close
        .filter(|prev| *prev > 0.0)
        .map(|prev| crate::invest::risk::round_to((price / prev - 1.0) * 100.0, 2));
    Ok(LiveQuote {
        market: market.to_string(),
        code: code.to_string(),
        symbol: symbol.to_string(),
        price,
        prev_close,
        open: parse::num_of(Some(quote), "open"),
        high: parse::num_of(Some(quote), "high"),
        low: parse::num_of(Some(quote), "low"),
        change_pct,
        volume: parse::num_of(Some(quote), "volume"),
        amount: parse::num_of(Some(quote), "turnover"),
        trade_status: quote
            .get("trade_status")
            .and_then(Value::as_str)
            .map(str::to_string),
        quote_time: quote
            .get("timestamp")
            .and_then(Value::as_str)
            .map(str::to_string),
        pre_market: session(quote.get("pre_market_quote")),
        post_market: session(quote.get("post_market_quote")),
        overnight: session(quote.get("overnight_quote")),
        currency: parse::currency_for(market).to_string(),
        fetched_at: now,
        fetched_at_text: super::unix_text(now),
        cached: false,
    })
}

/// The live quote of `(market, code)`: served from the TTL cache when fresh,
/// otherwise fetched via `quote.quote` through the resident serve process.
pub async fn live_quote(
    service: &LongbridgeService,
    market: &str,
    code: &str,
) -> Result<LiveQuote, String> {
    let market = symbol::normalize_market(market)?;
    let code = code.trim();
    let symbol = symbol::to_longbridge(market, code)?;
    let key = format!("{market}:{code}");
    if let Some(hit) = service.cache_get(&key, Instant::now()) {
        return Ok(hit);
    }
    let client = service.client().await?;
    let payload = client
        .request("quote.quote", json!({"symbols": [&symbol]}))
        .await?;
    let quote = payload
        .as_array()
        .and_then(|items| items.first())
        .cloned()
        .or_else(|| payload.is_object().then(|| payload.clone()))
        .ok_or_else(|| {
            "LONGBRIDGE_NO_DATA: Longbridge returned no quote for this instrument".to_string()
        })?;
    let now = super::now_secs();
    let data = parse_live(&quote, market, code, &symbol, now)?;
    service.cache_put(&key, Instant::now(), &data);
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_quote() -> Value {
        json!({
            "symbol": "NVDA.US",
            "last_done": "141.830",
            "prev_close": "140.810",
            "open": "140.020",
            "high": "143.568",
            "low": "139.880",
            "volume": 116821516,
            "turnover": "16602243033.000",
            "timestamp": "2026-12-24T18:00:00Z",
            "trade_status": "Normal",
            "pre_market_quote": {"last_done": "139.940", "timestamp": "2026-12-24T14:29:59Z", "volume": 2381730, "turnover": "334166241.150"},
            "post_market_quote": null,
            "overnight_quote": {"last_done": "140.930", "timestamp": "2026-12-24T09:00:00Z", "volume": 2025821, "turnover": "283780674.180"}
        })
    }

    #[test]
    fn parse_live_maps_price_change_and_extended_sessions() {
        let live = parse_live(&sample_quote(), "us", "NVDA", "NVDA.US", 100).expect("live");
        assert_eq!(live.price, 141.83);
        assert_eq!(live.prev_close, Some(140.81));
        assert_eq!(live.change_pct, Some(0.72));
        assert_eq!(live.currency, "USD");
        assert_eq!(live.trade_status.as_deref(), Some("Normal"));
        assert_eq!(live.quote_time.as_deref(), Some("2026-12-24T18:00:00Z"));
        assert_eq!(live.fetched_at, 100);
        assert_eq!(live.fetched_at_text, "1970-01-01 00:01:40 UTC");
        assert!(!live.cached);
        let pre = live.pre_market.expect("pre market");
        assert_eq!(pre.last_done, Some(139.94));
        assert_eq!(pre.amount, Some(334166241.15));
        assert!(live.post_market.is_none());
        assert_eq!(live.overnight.expect("overnight").last_done, Some(140.93));
        // A quote with no price is an explicit no-data error.
        let err = parse_live(&json!({"last_done": "-"}), "us", "NVDA", "NVDA.US", 1)
            .expect_err("no data");
        assert!(err.starts_with("LONGBRIDGE_NO_DATA"), "{err}");
    }

    #[test]
    fn cache_serves_within_ttl_and_expires_after() {
        let mut cache = LiveCache::new(Duration::from_secs(15));
        let start = Instant::now();
        let live = parse_live(&sample_quote(), "us", "NVDA", "NVDA.US", 100).expect("live");
        cache.put("us:NVDA", start, live);
        assert!(cache
            .get("us:NVDA", start + Duration::from_secs(10))
            .is_some());
        assert!(cache
            .get("us:NVDA", start + Duration::from_secs(16))
            .is_none());
        assert!(cache.get("hk:700", start).is_none());
        // A put after expiry drops the stale entry.
        let fresh = parse_live(&sample_quote(), "us", "NVDA", "NVDA.US", 200).expect("live");
        cache.put("us:NVDA", start + Duration::from_secs(20), fresh);
        assert!(cache
            .get("us:NVDA", start + Duration::from_secs(30))
            .is_some());
    }
}
