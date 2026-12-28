//! Longbridge account reads: watchlist groups, account assets and stock
//! positions, plus the live quote join that adds market value and P/L.
//!
//! Everything here is read-only over the whitelisted serve methods
//! (`quote.watchlist`, `trade.account_balance`, `trade.stock_positions` and
//! `quote.quote`). The parsed view is cached for a short TTL; the watchlist
//! mirror lives in the local database (`invest::watchlist`).

use std::collections::BTreeMap;
use std::time::Instant;

use serde::Serialize;
use serde_json::{json, Value};

use super::{parse, LongbridgeService};

/// How long an account view is reused before hitting Longbridge again.
pub const ACCOUNT_TTL_SECS: u64 = 15;

#[derive(Debug, Clone, Serialize)]
pub struct WatchlistItem {
    pub market: String,
    pub code: String,
    pub symbol: String,
    pub name: String,
    pub watched_price: Option<f64>,
    pub watched_at: Option<String>,
    pub pinned: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct WatchlistGroup {
    pub id: String,
    pub name: String,
    pub items: Vec<WatchlistItem>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WatchlistView {
    pub groups: Vec<WatchlistGroup>,
    pub synced_at: Option<i64>,
    pub synced_at_text: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CashInfo {
    pub currency: String,
    pub available_cash: Option<f64>,
    pub frozen_cash: Option<f64>,
    pub settling_cash: Option<f64>,
    pub withdraw_cash: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AccountAssets {
    pub currency: String,
    pub net_assets: Option<f64>,
    pub total_cash: Option<f64>,
    pub buy_power: Option<f64>,
    pub max_finance_amount: Option<f64>,
    pub remaining_finance_amount: Option<f64>,
    pub init_margin: Option<f64>,
    pub maintenance_margin: Option<f64>,
    pub margin_call: Option<f64>,
    pub risk_level: Option<String>,
    pub cash_infos: Vec<CashInfo>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AccountPosition {
    pub market: String,
    pub code: String,
    pub symbol: String,
    pub name: String,
    pub currency: String,
    pub quantity: f64,
    pub available_quantity: f64,
    pub cost_price: Option<f64>,
    pub price: Option<f64>,
    pub prev_close: Option<f64>,
    pub market_value: Option<f64>,
    pub pnl: Option<f64>,
    pub pnl_pct: Option<f64>,
    pub today_pnl: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AccountView {
    pub assets: Option<AccountAssets>,
    pub positions: Vec<AccountPosition>,
    pub fetched_at: i64,
    pub fetched_at_text: String,
}

/// Reverses `symbol::to_longbridge`: `700.HK` → `("hk", "700")`,
/// `600519.SH` → `("cn", "600519")`, `BRK.B.US` → `("us", "BRK.B")`.
pub fn parse_symbol(symbol_text: &str) -> Option<(String, String)> {
    let (code, suffix) = symbol_text.trim().rsplit_once('.')?;
    let code = code.trim();
    if code.is_empty() {
        return None;
    }
    let market = match suffix.trim().to_ascii_uppercase().as_str() {
        "US" => "us",
        "HK" => "hk",
        "SH" | "SZ" => "cn",
        "SG" => "sg",
        _ => return None,
    };
    Some((market.to_string(), code.to_string()))
}

fn text_of(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(s) => {
            let trimmed = s.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        }
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// Parses the `quote.watchlist` payload (groups + securities).
pub fn parse_watchlist(payload: &Value) -> Vec<WatchlistGroup> {
    let Some(groups) = payload.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (index, group) in groups.iter().enumerate() {
        let id = text_of(group.get("id")).unwrap_or_else(|| format!("group-{index}"));
        let name = text_of(group.get("name")).unwrap_or_else(|| id.clone());
        let mut items = Vec::new();
        if let Some(securities) = group.get("securities").and_then(Value::as_array) {
            for security in securities {
                let Some(symbol_text) = security.get("symbol").and_then(Value::as_str) else {
                    continue;
                };
                // Unknown suffixes (crypto .HAS and similar) have no invest
                // market model yet; skipping keeps the list honest.
                let Some((market, code)) = parse_symbol(symbol_text) else {
                    continue;
                };
                let item_name = text_of(security.get("name"))
                    .or_else(|| text_of(security.get("name_cn")))
                    .unwrap_or_else(|| code.clone());
                items.push(WatchlistItem {
                    market,
                    code,
                    symbol: symbol_text.to_string(),
                    name: item_name,
                    watched_price: parse::num_of(Some(security), "watched_price"),
                    watched_at: security
                        .get("watched_at")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    pinned: security
                        .get("is_pinned")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                });
            }
        }
        out.push(WatchlistGroup { id, name, items });
    }
    out
}

/// Parses `trade.account_balance` (an array holding the account summary).
pub fn parse_assets(payload: &Value) -> Option<AccountAssets> {
    let balance = match payload {
        Value::Array(items) => items.first()?,
        Value::Object(_) => payload,
        _ => return None,
    };
    if !balance.is_object() {
        return None;
    }
    let mut cash_infos = Vec::new();
    if let Some(list) = balance.get("cash_infos").and_then(Value::as_array) {
        for info in list {
            let Some(currency) = text_of(info.get("currency")) else {
                continue;
            };
            cash_infos.push(CashInfo {
                currency,
                available_cash: parse::num_of(Some(info), "available_cash"),
                frozen_cash: parse::num_of(Some(info), "frozen_cash"),
                settling_cash: parse::num_of(Some(info), "settling_cash"),
                withdraw_cash: parse::num_of(Some(info), "withdraw_cash"),
            });
        }
    }
    Some(AccountAssets {
        currency: text_of(balance.get("currency")).unwrap_or_default(),
        net_assets: parse::num_of(Some(balance), "net_assets"),
        total_cash: parse::num_of(Some(balance), "total_cash"),
        buy_power: parse::num_of(Some(balance), "buy_power"),
        max_finance_amount: parse::num_of(Some(balance), "max_finance_amount"),
        remaining_finance_amount: parse::num_of(Some(balance), "remaining_finance_amount"),
        init_margin: parse::num_of(Some(balance), "init_margin"),
        maintenance_margin: parse::num_of(Some(balance), "maintenance_margin"),
        margin_call: parse::num_of(Some(balance), "margin_call"),
        risk_level: text_of(balance.get("risk_level")),
        cash_infos,
    })
}

/// Parses `trade.stock_positions`, flattening channels and merging the same
/// symbol across channels (quantities summed, cost weighted by quantity).
pub fn parse_positions(payload: &Value) -> Vec<AccountPosition> {
    let mut by_key: BTreeMap<(String, String), AccountPosition> = BTreeMap::new();
    let empty = Vec::new();
    let channels = payload
        .get("list")
        .and_then(Value::as_array)
        .unwrap_or(&empty);
    for channel in channels {
        let rows = channel
            .get("stock_info")
            .and_then(Value::as_array)
            .unwrap_or(&empty);
        for row in rows {
            let Some(symbol_text) = row.get("symbol").and_then(Value::as_str) else {
                continue;
            };
            let Some((parsed_market, parsed_code)) = parse_symbol(symbol_text) else {
                continue;
            };
            let market = text_of(row.get("market"))
                .map(|m| m.to_ascii_lowercase())
                .filter(|m| matches!(m.as_str(), "cn" | "hk" | "us" | "sg"))
                .unwrap_or(parsed_market.clone());
            let code = parsed_code;
            let quantity = parse::num_of(Some(row), "quantity").unwrap_or(0.0);
            let available = parse::num_of(Some(row), "available_quantity").unwrap_or(0.0);
            let cost_price = parse::num_of(Some(row), "cost_price");
            let name = text_of(row.get("symbol_name")).unwrap_or_else(|| code.clone());
            let currency = text_of(row.get("currency")).unwrap_or_else(|| "USD".to_string());
            let key = (market.clone(), code.clone());
            let entry = by_key.entry(key).or_insert_with(|| AccountPosition {
                market,
                code,
                symbol: symbol_text.to_string(),
                name,
                currency,
                quantity: 0.0,
                available_quantity: 0.0,
                cost_price: None,
                price: None,
                prev_close: None,
                market_value: None,
                pnl: None,
                pnl_pct: None,
                today_pnl: None,
            });
            // Weighted average cost across channels.
            let merged_qty = entry.quantity + quantity;
            if let Some(cost) = cost_price {
                let prior = entry.cost_price.unwrap_or(0.0) * entry.quantity;
                if merged_qty != 0.0 {
                    entry.cost_price = Some((prior + cost * quantity) / merged_qty);
                } else if entry.cost_price.is_none() {
                    entry.cost_price = Some(cost);
                }
            }
            entry.quantity = merged_qty;
            entry.available_quantity += available;
        }
    }
    by_key.into_values().collect()
}

/// Joins the live quotes onto the positions and derives market value and P/L.
pub fn apply_quotes(positions: &mut [AccountPosition], quotes: &Value) {
    let mut by_symbol: BTreeMap<String, (Option<f64>, Option<f64>)> = BTreeMap::new();
    let items: Vec<&Value> = match quotes {
        Value::Array(items) => items.iter().collect(),
        Value::Object(_) => vec![quotes],
        _ => Vec::new(),
    };
    for item in items {
        let Some(symbol_text) = item.get("symbol").and_then(Value::as_str) else {
            continue;
        };
        by_symbol.insert(
            symbol_text.to_string(),
            (
                parse::num_of(Some(item), "last_done"),
                parse::num_of(Some(item), "prev_close"),
            ),
        );
    }
    for position in positions.iter_mut() {
        let (price, prev_close) = by_symbol
            .get(&position.symbol)
            .copied()
            .unwrap_or((None, None));
        position.price = price;
        position.prev_close = prev_close;
        if let Some(price) = price {
            position.market_value = Some(price * position.quantity);
            if let Some(cost) = position.cost_price {
                position.pnl = Some((price - cost) * position.quantity);
                if cost > 0.0 {
                    position.pnl_pct = Some(price / cost - 1.0);
                }
            }
            if let Some(prev) = prev_close {
                position.today_pnl = Some((price - prev) * position.quantity);
            }
        }
    }
    // Largest market value first; rows without a quote fall to the bottom in
    // symbol order.
    positions.sort_by(|a, b| {
        let av = a.market_value.unwrap_or(f64::MIN);
        let bv = b.market_value.unwrap_or(f64::MIN);
        bv.total_cmp(&av).then_with(|| a.symbol.cmp(&b.symbol))
    });
}

/// The account view: assets, positions and their live marks. Cached for the
/// TTL unless `refresh` bypasses it.
pub async fn fetch_account(
    service: &LongbridgeService,
    refresh: bool,
) -> Result<AccountView, String> {
    if !refresh {
        if let Some(hit) = service.account_cache_get(Instant::now()) {
            return Ok(hit);
        }
    }
    let client = service.client().await?;
    let balance = client.request("trade.account_balance", json!({})).await?;
    let raw_positions = client.request("trade.stock_positions", json!({})).await?;
    let mut positions = parse_positions(&raw_positions);
    if !positions.is_empty() {
        let symbols: Vec<&str> = positions.iter().map(|p| p.symbol.as_str()).collect();
        let quotes = client
            .request("quote.quote", json!({"symbols": symbols}))
            .await?;
        apply_quotes(&mut positions, &quotes);
    }
    let now = super::now_secs();
    let view = AccountView {
        assets: parse_assets(&balance),
        positions,
        fetched_at: now,
        fetched_at_text: super::unix_text(now),
    };
    service.account_cache_put(Instant::now(), &view);
    Ok(view)
}

/// Fetches the watchlist groups from the account (read-only).
pub async fn fetch_watchlist(service: &LongbridgeService) -> Result<Vec<WatchlistGroup>, String> {
    let client = service.client().await?;
    let payload = client.request("quote.watchlist", json!({})).await?;
    Ok(parse_watchlist(&payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn symbols_round_trip_and_unknown_suffixes_are_skipped() {
        assert_eq!(
            parse_symbol("700.HK"),
            Some(("hk".to_string(), "700".to_string()))
        );
        assert_eq!(
            parse_symbol("600519.SH"),
            Some(("cn".to_string(), "600519".to_string()))
        );
        assert_eq!(
            parse_symbol("000001.SZ"),
            Some(("cn".to_string(), "000001".to_string()))
        );
        assert_eq!(
            parse_symbol("BRK.B.US"),
            Some(("us".to_string(), "BRK.B".to_string()))
        );
        assert_eq!(
            parse_symbol("D05.SG"),
            Some(("sg".to_string(), "D05".to_string()))
        );
        assert!(parse_symbol("BTCUSD.HAS").is_none());
        assert!(parse_symbol(".US").is_none());
        assert!(parse_symbol("NVDA").is_none());
    }

    #[test]
    fn watchlist_parses_groups_items_and_skips_unknown_markets() {
        let payload = json!([
            {
                "id": "3282828",
                "name": "all",
                "securities": [
                    {"symbol": "NVDA.US", "market": "US", "name": "NVIDIA",
                     "watched_price": "141.83", "watched_at": "2026-12-24T00:00:00Z", "is_pinned": true},
                    {"symbol": "700.HK", "market": "HK", "name": "腾讯控股",
                     "watched_price": "400.2"}
                ]
            },
            {
                "id": 2,
                "name": "科技",
                "securities": [
                    {"symbol": "BTCUSD.HAS", "market": "HAS", "name": "Bitcoin"}
                ]
            }
        ]);
        let groups = parse_watchlist(&payload);
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0].id, "3282828");
        assert_eq!(groups[0].name, "all");
        assert_eq!(groups[0].items.len(), 2);
        let nvda = &groups[0].items[0];
        assert_eq!(nvda.market, "us");
        assert_eq!(nvda.code, "NVDA");
        assert_eq!(nvda.watched_price, Some(141.83));
        assert!(nvda.pinned);
        assert_eq!(groups[0].items[1].market, "hk");
        assert_eq!(groups[1].id, "2");
        assert!(groups[1].items.is_empty());
    }

    #[test]
    fn assets_parse_numbers_and_cash_infos() {
        let payload = json!([{
            "total_cash": "1000.50",
            "max_finance_amount": "0",
            "remaining_finance_amount": "0",
            "risk_level": "2",
            "margin_call": "0",
            "currency": "USD",
            "cash_infos": [
                {"withdraw_cash": "900", "available_cash": "1000.5", "frozen_cash": "0",
                 "settling_cash": "0", "currency": "USD"}
            ],
            "net_assets": "50000",
            "init_margin": "0",
            "maintenance_margin": "0",
            "buy_power": "2000"
        }]);
        let assets = parse_assets(&payload).expect("assets");
        assert_eq!(assets.currency, "USD");
        assert_eq!(assets.net_assets, Some(50000.0));
        assert_eq!(assets.total_cash, Some(1000.5));
        assert_eq!(assets.buy_power, Some(2000.0));
        assert_eq!(assets.risk_level.as_deref(), Some("2"));
        assert_eq!(assets.cash_infos.len(), 1);
        assert_eq!(assets.cash_infos[0].currency, "USD");
        assert_eq!(assets.cash_infos[0].available_cash, Some(1000.5));
        assert!(parse_assets(&json!([])).is_none());
    }

    #[test]
    fn positions_merge_channels_and_quotes_derive_value_and_pnl() {
        let payload = json!({
            "list": [
                {"account_channel": "lb", "stock_info": [
                    {"symbol": "NVDA.US", "symbol_name": "NVIDIA", "quantity": "10",
                     "available_quantity": "10", "currency": "USD", "cost_price": "100",
                     "market": "US", "init_quantity": "10"}
                ]},
                {"account_channel": "other", "stock_info": [
                    {"symbol": "NVDA.US", "symbol_name": "NVIDIA", "quantity": "10",
                     "available_quantity": "5", "currency": "USD", "cost_price": "120",
                     "market": "US"},
                    {"symbol": "700.HK", "symbol_name": "腾讯控股", "quantity": "100",
                     "available_quantity": "100", "currency": "HKD", "cost_price": "300",
                     "market": "HK"}
                ]}
            ]
        });
        let mut positions = parse_positions(&payload);
        assert_eq!(positions.len(), 2);
        let nvda = positions.iter().find(|p| p.code == "NVDA").expect("nvda");
        assert_eq!(nvda.quantity, 20.0);
        assert_eq!(nvda.available_quantity, 15.0);
        assert_eq!(nvda.cost_price, Some(110.0));
        let hk = positions.iter().find(|p| p.code == "700").expect("hk");
        assert_eq!(hk.market, "hk");
        assert_eq!(hk.currency, "HKD");

        let quotes = json!([
            {"symbol": "NVDA.US", "last_done": "120", "prev_close": "118"},
            {"symbol": "700.HK", "last_done": "330", "prev_close": "320"}
        ]);
        apply_quotes(&mut positions, &quotes);
        let nvda = positions.iter().find(|p| p.code == "NVDA").expect("nvda");
        assert_eq!(nvda.price, Some(120.0));
        assert_eq!(nvda.market_value, Some(2400.0));
        assert_eq!(nvda.pnl, Some(200.0));
        assert!((nvda.pnl_pct.expect("pct") - (120.0 / 110.0 - 1.0)).abs() < 1e-9);
        assert_eq!(nvda.today_pnl, Some(40.0));
        // Sorted by market value descending: 100 * 330 = 33000 > 20 * 120 = 2400.
        assert_eq!(positions[0].code, "700");
    }

    #[test]
    fn apply_quotes_leaves_missing_symbols_unpriced_and_finite() {
        let mut positions = parse_positions(&json!({
            "list": [{"stock_info": [
                {"symbol": "NVDA.US", "quantity": "5", "cost_price": "100", "currency": "USD"}
            ]}]
        }));
        apply_quotes(&mut positions, &json!([]));
        assert!(positions[0].price.is_none());
        assert!(positions[0].market_value.is_none());
        assert!(positions[0].pnl.is_none());
    }
}
