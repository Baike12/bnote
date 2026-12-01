//! The quotes.yaml parser and the config file helpers.

use super::expr::*;
use super::*;

/// Parses the quotes.yaml subset. Errors carry a 1-based line number so the
/// settings UI can point at the offending line.
pub fn parse_yaml(text: &str) -> Result<QuotesConfig, String> {
    let mut cfg = QuotesConfig::empty();
    let mut current: Option<QuoteProvider> = None;
    let mut in_providers = false;
    let mut in_fields = false;
    let mut in_prefixes = false;

    for (idx, raw) in text.lines().enumerate() {
        let line_no = idx + 1;
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("- ") {
            if !in_providers {
                return Err(format!(
                    "quotes.yaml:{line_no}: list item outside providers"
                ));
            }
            if let Some(prev) = current.take() {
                cfg.providers.push(prev);
            }
            in_fields = false;
            in_prefixes = false;
            let (key, value) = split_kv(rest)
                .ok_or_else(|| format!("quotes.yaml:{line_no}: provider needs `id: <id>`"))?;
            let mut p = blank_provider();
            apply_key(&mut p, &key, value.as_deref(), line_no)?;
            current = Some(p);
            continue;
        }
        let Some((key, value)) = split_kv(trimmed) else {
            return Err(format!("quotes.yaml:{line_no}: expected `key: value`"));
        };
        match key.as_str() {
            "version" => {
                cfg.version = value
                    .and_then(|v| v.trim().parse().ok())
                    .ok_or_else(|| format!("quotes.yaml:{line_no}: version must be an integer"))?;
            }
            "providers" => in_providers = true,
            "fields" => {
                in_fields = true;
                in_prefixes = false;
                if current.is_none() {
                    return Err(format!("quotes.yaml:{line_no}: fields outside a provider"));
                }
            }
            "prefixes" => {
                in_prefixes = true;
                in_fields = false;
                if current.is_none() {
                    return Err(format!(
                        "quotes.yaml:{line_no}: prefixes outside a provider"
                    ));
                }
            }
            _ => {
                let Some(p) = current.as_mut() else {
                    return Err(format!("quotes.yaml:{line_no}: `{key}` outside a provider"));
                };
                if in_fields {
                    let value = value.ok_or_else(|| {
                        format!("quotes.yaml:{line_no}: field {key} needs a value")
                    })?;
                    p.fields.insert(unquote(&key), unquote(&value));
                } else if in_prefixes {
                    let value = value.ok_or_else(|| {
                        format!("quotes.yaml:{line_no}: prefix {key} needs a value")
                    })?;
                    p.prefixes.insert(unquote(&key), unquote(&value));
                } else {
                    apply_key(p, &key, value.as_deref(), line_no)?;
                }
            }
        }
    }
    if let Some(prev) = current.take() {
        cfg.providers.push(prev);
    }
    cfg.validate()?;
    Ok(cfg)
}

pub(super) fn blank_provider() -> QuoteProvider {
    QuoteProvider {
        id: String::new(),
        kind: String::new(),
        markets: Vec::new(),
        url: String::new(),
        prefixes: BTreeMap::new(),
        fields: BTreeMap::new(),
    }
}

pub(super) fn split_kv(s: &str) -> Option<(String, Option<String>)> {
    let (k, v) = s.split_once(':')?;
    Some((unquote(k.trim()), Some(v.trim().to_string())))
}

pub(super) fn unquote(s: &str) -> String {
    let s = s.trim();
    let s = s.strip_prefix('"').unwrap_or(s);
    let s = s.strip_suffix('"').unwrap_or(s);
    let s = s.strip_prefix('\'').unwrap_or(s);
    s.strip_suffix('\'').unwrap_or(s).to_string()
}

pub(super) fn apply_key(
    p: &mut QuoteProvider,
    key: &str,
    value: Option<&str>,
    line_no: usize,
) -> Result<(), String> {
    let value = value.ok_or_else(|| format!("quotes.yaml:{line_no}: {key} needs a value"))?;
    match key {
        "id" => p.id = unquote(value),
        "kind" => p.kind = unquote(value),
        "url" => p.url = unquote(value),
        "markets" => p.markets = parse_inline_list(value),
        other => {
            return Err(format!(
                "quotes.yaml:{line_no}: unknown provider key `{other}` (id | kind | markets | url | prefixes | fields)"
            ))
        }
    }
    Ok(())
}

/// `[cn, hk, us]` → vec. Quotes are stripped; empty entries dropped.
pub(super) fn parse_inline_list(raw: &str) -> Vec<String> {
    let inner = raw.trim();
    let inner = inner.strip_prefix('[').unwrap_or(inner);
    let inner = inner.strip_suffix(']').unwrap_or(inner);
    inner
        .split(',')
        .map(unquote)
        .filter(|s| !s.is_empty())
        .collect()
}

impl QuotesConfig {
    /// Validates the whole file; the first problem names its field.
    pub fn validate(&self) -> Result<(), String> {
        if self.version != 1 {
            return Err(format!("QUOTES_BAD_VERSION: {} (expected 1)", self.version));
        }
        for p in &self.providers {
            if p.id.is_empty() {
                return Err("QUOTES_NO_ID: every provider needs an id".to_string());
            }
            if p.kind != "json" && p.kind != "text" {
                return Err(format!(
                    "QUOTES_BAD_KIND: {} has kind `{}` (json | text)",
                    p.id, p.kind
                ));
            }
            if p.markets.is_empty() {
                return Err(format!("QUOTES_NO_MARKETS: {} lists no markets", p.id));
            }
            for market in &p.markets {
                if !matches!(market.as_str(), "cn" | "hk" | "us") {
                    return Err(format!(
                        "QUOTES_BAD_MARKET: {} serves `{}` (cn | hk | us)",
                        p.id, market
                    ));
                }
            }
            if !p.url.contains("{code}") {
                return Err(format!("QUOTES_NO_CODE_SLOT: {} url needs {{code}}", p.id));
            }
            if p.url.contains("{prefix}") && p.prefixes.is_empty() {
                return Err(format!(
                    "QUOTES_NO_PREFIXES: {} url uses {{prefix}} but prefixes is empty",
                    p.id
                ));
            }
            // Every `{...}` token must be a known placeholder: anything else
            // (a typo'd `{p!efix}`, a stray brace) would ride the url
            // literally to the vendor. The old check only demanded `{code}`,
            // so a corrupted or hand-edited token shipped verbatim.
            for token in placeholder_tokens(&p.url) {
                if token != "code" && token != "prefix" {
                    return Err(format!(
                        "QUOTES_UNKNOWN_PLACEHOLDER: {} url has {{{token}}} (code | prefix)",
                        p.id
                    ));
                }
            }
            if p.fields.is_empty() {
                return Err(format!("QUOTES_NO_FIELDS: {} maps no fields", p.id));
            }
            for (name, raw) in &p.fields {
                if !KNOWN_FIELDS.contains(&name.as_str()) {
                    return Err(format!(
                        "QUOTES_UNKNOWN_FIELD: {} maps `{}` (known: {})",
                        p.id,
                        name,
                        KNOWN_FIELDS.join(", ")
                    ));
                }
                let expr = parse_expr(raw).map_err(|e| format!("{}: {}", p.id, e))?;
                match (&expr, p.kind.as_str()) {
                    (Expr::Index { .. }, "json") => {
                        return Err(format!(
                            "QUOTES_KIND_MISMATCH: {} uses `{}` but kind is json (use path:)",
                            p.id, raw
                        ))
                    }
                    (Expr::Path(_), "text") => {
                        return Err(format!(
                            "QUOTES_KIND_MISMATCH: {} uses `{}` but kind is text (use idx:)",
                            p.id, raw
                        ))
                    }
                    _ => {}
                }
            }
            if !p.fields.contains_key("price") {
                return Err(format!("QUOTES_NO_PRICE: {} does not map price", p.id));
            }
        }
        Ok(())
    }
}

/// The on-disk path of the quotes file.
pub fn quotes_path(vault_root: &std::path::Path) -> std::path::PathBuf {
    crate::invest::root_dir(vault_root).join("quotes.yaml")
}

/// The raw quotes.yaml text (writes the commented template on first read).
pub fn read_yaml(vault_root: &std::path::Path) -> String {
    let path = quotes_path(vault_root);
    if let Ok(text) = std::fs::read_to_string(&path) {
        return text;
    }
    let template = default_yaml();
    let _ = std::fs::create_dir_all(crate::invest::root_dir(vault_root));
    let _ = std::fs::write(&path, &template);
    template
}

/// The effective config: the user's file when it parses, the built-in set
/// otherwise (offline-first — a broken config never blocks a refresh).
pub fn read_config(vault_root: Option<&std::path::Path>) -> QuotesConfig {
    if let Some(root) = vault_root {
        if let Ok(text) = std::fs::read_to_string(quotes_path(root)) {
            if let Ok(cfg) = parse_yaml(&text) {
                return cfg;
            }
        }
    }
    builtin()
}

/// Validates then writes; an invalid file never lands on disk.
pub fn save_yaml(vault_root: &std::path::Path, yaml: &str) -> Result<(), String> {
    parse_yaml(yaml)?;
    let path = quotes_path(vault_root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("WRITE_FAILED: {} ({})", parent.display(), e))?;
    }
    std::fs::write(&path, yaml).map_err(|e| format!("WRITE_FAILED: {} ({})", path.display(), e))
}

/// The first-run template: comments plus a worked yahoo example. An empty
/// provider list means "use the built-in Tencent sources".
pub fn default_yaml() -> String {
    r#"version: 1
# 行情快照源（H7）。接入新数据源 = 写一段声明，无需改代码：
#   kind: json  用 path:a.b[0].c 点路径取值
#   kind: text  用 idx:N 按 ~ 分隔的字段下标取值，可带 *倍数 或 /除数
# 字段名固定为快照键：price / prev_close / open / high / low / volume /
# amount / turnover / pe / pb / market_cap / float_cap / limit_up /
# limit_down / amplitude / volume_ratio / currency；currency 可写 const:USD。
# 没有声明的字段留空（不猜）。providers 为空时使用内置腾讯源。
providers:
#  - id: yahoo
#    kind: json
#    markets: [us]
#    url: "https://query1.finance.yahoo.com/v8/finance/chart/{code}?range=1d&interval=1d"
#    fields:
#      price: "path:chart.result[0].meta.regularMarketPrice"
#      prev_close: "path:chart.result[0].meta.chartPreviousClose"
#      currency: "path:chart.result[0].meta.currency"
#      volume: "path:chart.result[0].indicators.quote[0].volume[0]"
#  - id: my-cn-feed
#    kind: text
#    markets: [cn]
#    url: "https://example.com/quote?symbol={prefix}{code}"
#    prefixes:
#      "6": sh
#      "*": sz
#    fields:
#      price: "idx:3"
#      volume: "idx:6*100"
#      amount: "idx:37*10000"
"#
    .to_string()
}
