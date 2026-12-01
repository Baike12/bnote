//! Provider routing, URL rendering and quote parsing.

use super::expr::*;
use super::*;

pub(super) fn provider(
    id: &str,
    market: &str,
    url: &str,
    prefixes: &[(&str, &str)],
    fields: &[(&str, &str)],
) -> QuoteProvider {
    QuoteProvider {
        id: id.to_string(),
        kind: "text".to_string(),
        markets: vec![market.to_string()],
        url: url.to_string(),
        prefixes: prefixes
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
        fields: fields
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect(),
    }
}

/// The built-in Tencent sources, expressed as three provider entries (one per
/// market). The three markets are NOT isomorphic, so the unit scales and the
/// mapped fields differ: cn quotes are in lots and 万元, hk/us are already in
/// shares and the local currency, and hk/us carry no limit prices, no reliable
/// PB index (idx 46 is the English name) and no usable turnover.
pub fn builtin() -> QuotesConfig {
    QuotesConfig {
        version: 1,
        providers: vec![
            provider(
                "tencent-cn",
                "cn",
                "https://qt.gtimg.cn/q={prefix}{code}",
                &[("6", "sh"), ("*", "sz")],
                &[
                    ("price", "idx:3"),
                    ("prev_close", "idx:4"),
                    ("open", "idx:5"),
                    ("high", "idx:33"),
                    ("low", "idx:34"),
                    ("volume", "idx:6*100"),
                    ("amount", "idx:37*10000"),
                    ("turnover", "idx:38/100"),
                    ("pe", "idx:39"),
                    ("pb", "idx:46"),
                    ("market_cap", "idx:45*1e8"),
                    ("float_cap", "idx:44*1e8"),
                    ("limit_up", "idx:47"),
                    ("limit_down", "idx:48"),
                    ("amplitude", "idx:43/100"),
                    ("volume_ratio", "idx:49"),
                ],
            ),
            provider(
                "tencent-hk",
                "hk",
                "https://qt.gtimg.cn/q=hk{code}",
                &[],
                &[
                    ("price", "idx:3"),
                    ("prev_close", "idx:4"),
                    ("open", "idx:5"),
                    ("high", "idx:33"),
                    ("low", "idx:34"),
                    ("volume", "idx:6"),
                    ("amount", "idx:37"),
                    ("pe", "idx:39"),
                    ("market_cap", "idx:45*1e8"),
                    ("float_cap", "idx:44*1e8"),
                    ("amplitude", "idx:43/100"),
                ],
            ),
            provider(
                "tencent-us",
                "us",
                "https://qt.gtimg.cn/q=us{code}",
                &[],
                &[
                    ("price", "idx:3"),
                    ("prev_close", "idx:4"),
                    ("open", "idx:5"),
                    ("high", "idx:33"),
                    ("low", "idx:34"),
                    ("volume", "idx:6"),
                    ("amount", "idx:37"),
                    ("pe", "idx:39"),
                    ("market_cap", "idx:45*1e8"),
                    ("float_cap", "idx:44*1e8"),
                    ("amplitude", "idx:43/100"),
                    ("currency", "idx:35"),
                ],
            ),
        ],
    }
}

pub fn currency_for_market(market: &str) -> &'static str {
    match market {
        "hk" => "HKD",
        "us" => "USD",
        _ => "CNY",
    }
}

// ---------------------------------------------------------------------------
// Routing + payload parsing
// ---------------------------------------------------------------------------

/// Picks the provider for (market, code): user providers first, the built-in
/// Tencent set as the fall-back. A provider whose prefixes cannot produce a
/// url is skipped rather than aborting the chain.
pub fn route(config: &QuotesConfig, market: &str, code: &str) -> Option<(QuoteProvider, String)> {
    let user = config
        .providers
        .iter()
        .find(|p| p.markets.iter().any(|m| m == market))
        .and_then(|p| render_url(p, code).map(|url| (p.clone(), url)));
    if user.is_some() {
        return user;
    }
    let builtin = builtin();
    builtin
        .providers
        .iter()
        .find(|p| p.markets.iter().any(|m| m == market))
        .and_then(|p| render_url(p, code).map(|url| (p.clone(), url)))
}

/// `{code}` → the code; `{prefix}` → the exchange prefix for the code's first
/// character (`"*"` fallback). Returns None when a placeholder cannot expand.
pub(super) fn render_url(provider: &QuoteProvider, code: &str) -> Option<String> {
    let mut url = provider.url.clone();
    if url.contains("{prefix}") {
        let first = code.chars().next()?;
        let prefix = provider
            .prefixes
            .get(&first.to_string())
            .or_else(|| provider.prefixes.get("*"))?;
        url = url.replace("{prefix}", prefix);
    }
    if !url.contains("{code}") {
        return None;
    }
    Some(url.replace("{code}", code))
}

/// The `{...}` tokens inside a url: `{code}`, `{prefix}`, or anything a
/// hand-edited config imagined. An unclosed `{` yields the rest of the url,
/// which then fails the known-token check in `validate`.
pub(super) fn placeholder_tokens(url: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = url;
    while let Some(start) = rest.find('{') {
        let after = &rest[start + 1..];
        match after.find('}') {
            Some(end) => {
                out.push(&after[..end]);
                rest = &after[end + 1..];
            }
            None => {
                out.push(after);
                break;
            }
        }
    }
    out
}

/// Parses one response body with the provider's field map. A missing price is
/// treated as unusable (None) — the caller keeps the stored snapshot.
pub fn parse_quote(
    provider: &QuoteProvider,
    market: &str,
    code: &str,
    body: &str,
) -> Option<Snapshot> {
    let segments: Vec<&str>;
    let payload = match provider.kind.as_str() {
        "text" => {
            // Tencent wraps the record in double quotes — everything outside
            // them is noise (`v_sh600519=`). A plain feed without quotes is
            // used as-is, so `idx:N` works for any delimited vendor.
            let record = match (body.find('"'), body.rfind('"')) {
                (Some(start), Some(end)) if end > start => &body[start + 1..end],
                _ => body.trim(),
            };
            segments = record.split('~').collect();
            Payload::Text(&segments)
        }
        "json" => {
            let value: serde_json::Value = serde_json::from_str(body).ok()?;
            // Leak-free: parse within this scope by re-matching below.
            return build_snapshot(provider, market, code, &Payload::Json(&value));
        }
        _ => return None,
    };
    build_snapshot(provider, market, code, &payload)
}

pub(super) fn build_snapshot(
    provider: &QuoteProvider,
    market: &str,
    code: &str,
    payload: &Payload<'_>,
) -> Option<Snapshot> {
    let field = |name: &str| -> Option<f64> {
        let expr = parse_expr(provider.fields.get(name)?).ok()?;
        eval(&expr, payload)?.trim().parse().ok()
    };
    let price = field("price")?;
    let currency = provider
        .fields
        .get("currency")
        .and_then(|raw| parse_expr(raw).ok())
        .and_then(|expr| eval(&expr, payload))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| currency_for_market(market).to_string());
    Some(Snapshot {
        code: code.to_string(),
        market: market.to_string(),
        price: Some(price),
        prev_close: field("prev_close"),
        open: field("open"),
        high: field("high"),
        low: field("low"),
        volume: field("volume"),
        amount: field("amount"),
        turnover: field("turnover"),
        pe: field("pe"),
        pb: field("pb"),
        market_cap: field("market_cap"),
        float_cap: field("float_cap"),
        limit_up: field("limit_up"),
        limit_down: field("limit_down"),
        amplitude: field("amplitude"),
        volume_ratio: field("volume_ratio"),
        currency: Some(currency),
        fetched_at: crate::invest::ingest::now_secs(),
    })
}

/// Fetches and parses one quote through the resolved provider.
pub async fn fetch_quote_snapshot(
    config: &QuotesConfig,
    market: &str,
    code: &str,
) -> Option<Snapshot> {
    let (provider, url) = route(config, market, code)?;
    let raw = crate::invest::ingest::fetch_url(&url).await.ok()?;
    parse_quote(&provider, market, code, &raw)
}

// ---------------------------------------------------------------------------
// YAML subset (<vault>/.bnote/invest/quotes.yaml)
// ---------------------------------------------------------------------------
