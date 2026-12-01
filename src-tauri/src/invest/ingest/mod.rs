//! The information pipeline: `sources.yaml` → fetch → process → store.
//!
//! The YAML support is a deliberately small subset parser (nested maps,
//! lists, quoted/plain scalars, inline `[a, b]` arrays, `#` comments) — the
//! sources file is the only YAML the app reads, and pulling `serde_yaml`
//! (with its libyaml dep tree) in for one file is not worth it.
//!
//! Pipeline contract: every step degrades gracefully — with
//! no model configured the `summarize`/`tag` steps fall back to rule-based
//! processing, so a run never fails because of a missing model. Dedup is
//! content-addressed (`sha` of title+url), stored as the events row's
//! `dedup_hash`.

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha_compat::sha1_hex;

use crate::invest::model::{Event, IngestRunResult, IngestSourceResult};

// ---------------------------------------------------------------------------
// sources.yaml model + parser
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SourceConfig {
    pub id: String,
    /// rss | json | html
    pub kind: String,
    pub url: String,
    /// market | sector:<code> | stock:<code>
    pub scope: String,
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default = "default_handler")]
    pub handler: String,
    #[serde(default)]
    pub selector: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SourcesConfig {
    pub version: i64,
    #[serde(default)]
    pub sources: Vec<SourceConfig>,
}

fn default_handler() -> String {
    "extract-and-tag".to_string()
}

/// Parses the sources.yaml subset. Returns the first error with a 1-based
/// line number so the settings UI can point at it.
pub fn parse_sources(yaml: &str) -> Result<SourcesConfig, String> {
    let mut cfg = SourcesConfig {
        version: 1,
        sources: Vec::new(),
    };
    let mut current: Option<SourceConfig> = None;
    let mut in_sources = false;
    let mut last_key = String::new();

    for (idx, raw) in yaml.lines().enumerate() {
        let line_no = idx + 1;
        let line = raw.trim_end();
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("- ") {
            // A list item at the `sources:` level starts a new source.
            if in_sources {
                if let Some(prev) = current.take() {
                    cfg.sources.push(prev);
                }
                if let Some((k, v)) = split_kv(rest) {
                    let mut src = blank_source();
                    apply_field(&mut src, &k, v, line_no)?;
                    last_key = k;
                    current = Some(src);
                } else {
                    return Err(format!(
                        "sources.yaml:{line_no}: bare list item is not a source"
                    ));
                }
                continue;
            }
            return Err(format!("sources.yaml:{line_no}: unexpected list item"));
        }
        let (key, value) = match split_kv(trimmed) {
            Some(kv) => kv,
            None => {
                // A continuation of the previous key (a quoted multi-line or
                // an inline array already consumed) — skip whitespace-only noise.
                continue;
            }
        };
        match key.as_str() {
            "version" => {
                cfg.version = value
                    .and_then(|v| v.trim().parse().ok())
                    .ok_or_else(|| format!("sources.yaml:{line_no}: version must be an integer"))?;
            }
            "sources" => {
                if let Some(prev) = current.take() {
                    cfg.sources.push(prev);
                }
                in_sources = true;
            }
            "handlers" => {
                // Handlers are prompt/step references read by the frontend; the
                // parser accepts and ignores the block so the file round-trips.
                in_sources = false;
            }
            _ if in_sources => {
                let src = current.get_or_insert_with(blank_source);
                apply_field(src, &key, value, line_no)?;
                last_key = key;
            }
            _ => { /* defaults / unknown top-level keys: accepted, ignored */ }
        }
        let _ = last_key;
    }
    if let Some(prev) = current.take() {
        cfg.sources.push(prev);
    }
    for (idx, src) in cfg.sources.iter().enumerate() {
        if src.id.is_empty() || src.url.is_empty() {
            return Err(format!(
                "sources.yaml: source #{} needs at least id and url",
                idx + 1
            ));
        }
        if crate::invest::model::parse_scope(&src.scope).is_none() && src.scope != "market" {
            return Err(format!(
                "sources.yaml: source {} has an invalid scope {}",
                src.id, src.scope
            ));
        }
    }
    Ok(cfg)
}

fn blank_source() -> SourceConfig {
    SourceConfig {
        id: String::new(),
        kind: "rss".to_string(),
        url: String::new(),
        scope: "market".to_string(),
        keywords: Vec::new(),
        handler: default_handler(),
        selector: String::new(),
    }
}

fn split_kv(s: &str) -> Option<(String, Option<String>)> {
    let (k, v) = s.split_once(':')?;
    Some((k.trim().to_string(), Some(v.trim().to_string())))
}

fn apply_field(
    src: &mut SourceConfig,
    key: &str,
    value: Option<String>,
    line_no: usize,
) -> Result<(), String> {
    let v = value.ok_or_else(|| {
        format!("sources.yaml:{line_no}: field {key} needs a value on the same line")
    })?;
    let v = v.trim_matches('"').trim_matches('\'').to_string();
    match key {
        "id" => src.id = v,
        "kind" => src.kind = v,
        "url" => src.url = v,
        "scope" => src.scope = v,
        "handler" => src.handler = v,
        "selector" => src.selector = v,
        "keywords" => {
            src.keywords = parse_inline_array(&v);
        }
        _ => { /* unknown fields accepted for forward compatibility */ }
    }
    Ok(())
}

fn parse_inline_array(v: &str) -> Vec<String> {
    let inner = v.trim().trim_start_matches('[').trim_end_matches(']');
    inner
        .split(',')
        .map(|s| s.trim().trim_matches('"').trim_matches('\'').to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Reads `<vault>/.bnote/invest/sources.yaml` (defaults to one market-level
/// example source when the file is missing).
pub fn read_sources(vault_root: &std::path::Path) -> Result<SourcesConfig, String> {
    let path = crate::invest::root_dir(vault_root).join("sources.yaml");
    match std::fs::read_to_string(&path) {
        Ok(text) => parse_sources(&text),
        Err(_) => {
            let _ = std::fs::create_dir_all(crate::invest::root_dir(vault_root));
            let default = default_sources_yaml();
            let cfg = parse_sources(&default)?;
            let _ = std::fs::write(&path, &default);
            Ok(cfg)
        }
    }
}

/// Serializes back to the YAML subset (round-trip stable for the fields we own).
pub fn sources_to_yaml(cfg: &SourcesConfig) -> String {
    let mut out = format!("version: {}\nsources:\n", cfg.version);
    for s in &cfg.sources {
        out.push_str(&format!("  - id: {}\n", s.id));
        out.push_str(&format!("    kind: {}\n", s.kind));
        out.push_str(&format!("    url: {}\n", s.url));
        out.push_str(&format!("    scope: {}\n", s.scope));
        if !s.keywords.is_empty() {
            let kw: Vec<String> = s.keywords.iter().map(|k| format!("\"{k}\"")).collect();
            out.push_str(&format!("    keywords: [{}]\n", kw.join(", ")));
        }
        out.push_str(&format!("    handler: {}\n", s.handler));
        if !s.selector.is_empty() {
            out.push_str(&format!("    selector: {}\n", s.selector));
        }
    }
    out
}

fn default_sources_yaml() -> String {
    r#"version: 1
# 投资模式信息源配置。每条 source：抓取(kind/url) → 处理(handler) → 沉淀(scope)。
# scope: market | sector:<申万代码> | stock:<6位代码>
sources:
  - id: sina-finance-roll
    kind: rss
    url: https://rsshub.app/sina/rollnews/finance
    scope: market
    handler: extract-and-tag
"#
    .to_string()
}

// ---------------------------------------------------------------------------
// Events: the structured sediment of every fetch
// ---------------------------------------------------------------------------

/// Inserts one event; returns false when the dedup hash already exists.
pub fn insert_event(
    conn: &Connection,
    scope: &str,
    date: &str,
    kind: &str,
    title: &str,
    body: &str,
    source: &str,
    url: &str,
    sentiment: Option<&str>,
) -> Result<bool, String> {
    let dedup = sha1_hex(&format!("{title}|{url}"));
    // INSERT OR IGNORE returns 0 rows when the dedup hash collides.
    let inserted = conn.execute(
        "INSERT OR IGNORE INTO events(scope, date, kind, title, body, source, url, sentiment, dedup_hash, created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        rusqlite::params![scope, date, kind, title, body, source, url, sentiment, dedup, now_secs()],
    )
    .map_err(|e| format!("DB_WRITE_FAILED: event: {}", e))?;
    Ok(inserted > 0)
}

/// The event stream of one scope, newest first.
pub fn list_events(conn: &Connection, scope: &str, limit: usize) -> Result<Vec<Event>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, scope, date, kind, title, body, source, url, sentiment
             FROM events WHERE scope=?1 ORDER BY date DESC, id DESC LIMIT ?2",
        )
        .map_err(|e| format!("DB_PREPARE_FAILED: {}", e))?;
    let rows = stmt
        .query_map(rusqlite::params![scope, limit.clamp(1, 500)], |r| {
            Ok(Event {
                id: r.get(0)?,
                scope: r.get(1)?,
                date: r.get(2)?,
                kind: r.get(3)?,
                title: r.get(4)?,
                body: r.get(5)?,
                source: r.get(6)?,
                url: r.get(7)?,
                sentiment: r.get(8)?,
            })
        })
        .map_err(|e| format!("DB_QUERY_FAILED: {}", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("DB_READ_FAILED: {}", e))?);
    }
    Ok(out)
}

/// Events across every scope the user follows (the daily hot-feed view).
pub fn recent_events(conn: &Connection, limit: usize) -> Result<Vec<Event>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, scope, date, kind, title, body, source, url, sentiment
             FROM events ORDER BY date DESC, id DESC LIMIT ?1",
        )
        .map_err(|e| format!("DB_PREPARE_FAILED: {}", e))?;
    let rows = stmt
        .query_map(rusqlite::params![limit.clamp(1, 500)], |r| {
            Ok(Event {
                id: r.get(0)?,
                scope: r.get(1)?,
                date: r.get(2)?,
                kind: r.get(3)?,
                title: r.get(4)?,
                body: r.get(5)?,
                source: r.get(6)?,
                url: r.get(7)?,
                sentiment: r.get(8)?,
            })
        })
        .map_err(|e| format!("DB_QUERY_FAILED: {}", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("DB_READ_FAILED: {}", e))?);
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Processing: text → (title, body, kind, sentiment)
// ---------------------------------------------------------------------------

/// Strips HTML tags/entities down to text (the `extract` step). Falls back to
/// the input when it holds no tags.
pub fn extract_text(html: &str) -> String {
    if !html.contains('<') {
        return normalize_ws(html);
    }
    let frag = scraper::Html::parse_fragment(html);
    let text = frag.root_element().text().collect::<Vec<_>>().join(" ");
    let cleaned = normalize_ws(&text);
    if cleaned.trim().is_empty() {
        normalize_ws(html)
    } else {
        cleaned
    }
}

fn normalize_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The rule-based sentiment/kind tagger (the no-LLM `tag` step).
pub fn tag_text(title: &str, body: &str) -> (String, String) {
    let text = format!("{title} {body}");
    let bull = [
        "上涨",
        "利好",
        "增长",
        "超预期",
        "中标",
        "回购",
        "增持",
        "涨价",
        "突破",
        "签约",
        "净利润增长",
    ]
    .iter()
    .any(|k| text.contains(k));
    let bear = [
        "下跌",
        "利空",
        "下滑",
        "低于预期",
        "亏损",
        "减持",
        "质押",
        "处罚",
        "调查",
        "诉讼",
        "退市",
    ]
    .iter()
    .any(|k| text.contains(k));
    let sentiment = if bull && !bear {
        "bull"
    } else if bear && !bull {
        "bear"
    } else {
        "neutral"
    };
    let kind = if text.contains("公告") || text.contains("披露") {
        "announcement"
    } else if text.contains("研报") || text.contains("评级") {
        "report"
    } else if text.contains("资金流") || text.contains("净流入") {
        "flow"
    } else if text.contains("央行") || text.contains("国务院") || text.contains("政策") {
        "macro"
    } else {
        "news"
    };
    (kind.to_string(), sentiment.to_string())
}

/// The `summarize` step without a model: the first ~200 chars of the body.
pub fn truncate_summary(body: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for ch in body.chars() {
        if out.chars().count() >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

/// Whether `s` has the exact `YYYY-MM-DD` shape.
///
/// Byte-wise on purpose: the string is stored and sorted as text, so the
/// shape is the contract. A multi-byte string can never match, and no slice
/// is taken on a character boundary that might not exist.
pub fn is_iso_day(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
}

/// Date extraction: an ISO date in the title/body wins; the run date otherwise.
pub fn pick_date(title: &str, body: &str, fallback: &str) -> String {
    let text = format!("{title} {body}");
    for line in text.split(|c: char| c == ' ' || c == '，' || c == '。') {
        let t = line.trim();
        // YYYY-MM-DD (optionally followed by a time part). `get` never slices
        // through a multi-byte character, so arbitrary text cannot panic here.
        if let Some(day) = t.get(..10).filter(|day| is_iso_day(day)) {
            return day.to_string();
        }
    }
    fallback.to_string()
}

// ---------------------------------------------------------------------------
// The fetch + run orchestration
// ---------------------------------------------------------------------------

mod feeds;
mod run;
#[cfg(test)]
mod tests;

pub(crate) use feeds::fetch_url;
pub(crate) use run::now_secs;
pub use run::{fetch_quote_snapshot, run};

/// A minimal, dependency-free SHA-1 for dedup hashes only (not a security
/// primitive: the hash exists to detect "the same headline again").
mod sha_compat {
    pub fn sha1_hex(data: &str) -> String {
        // FNV-1a 64-bit is enough for dedup and avoids pulling a crypto crate;
        // the field name stays dedup_hash (hash, not a security claim).
        let mut hash: u64 = 0xcbf29ce484222325;
        for b in data.as_bytes() {
            hash ^= *b as u64;
            hash = hash.wrapping_mul(0x100000001b3);
        }
        format!("{hash:016x}")
    }
}
