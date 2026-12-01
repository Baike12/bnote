//! RSS / JSON-feed / HTML item parsers and the page fetch.

use super::*;

/// One fetched item, normalized across the rss/json/html kinds.
pub struct FetchedItem {
    pub title: String,
    pub body: String,
    pub url: String,
    pub date: String,
}

/// Parses an RSS/Atom document into items (string-level XML walk; RSS is
/// regular enough and avoids an XML dependency).
pub fn parse_rss(xml: &str, limit: usize) -> Vec<FetchedItem> {
    let mut out = Vec::new();
    for chunk in split_tags(xml, "<item", "</item>")
        .into_iter()
        .chain(split_tags(xml, "<entry", "</entry>"))
    {
        let title = tag_text_of(&chunk, "title")
            .map(|t| extract_text(&t))
            .unwrap_or_default();
        let link = tag_text_of(&chunk, "link")
            .or_else(|| attr_href(&chunk, "link"))
            .unwrap_or_default();
        let body = tag_text_of(&chunk, "description")
            .or_else(|| tag_text_of(&chunk, "content:encoded"))
            .or_else(|| tag_text_of(&chunk, "summary"))
            .map(|t| extract_text(&t))
            .unwrap_or_default();
        let date = tag_text_of(&chunk, "pubDate")
            .or_else(|| tag_text_of(&chunk, "updated"))
            .or_else(|| tag_text_of(&chunk, "published"))
            .map(|d| pick_date("", &d, ""))
            .unwrap_or_default();
        if title.is_empty() {
            continue;
        }
        out.push(FetchedItem {
            title,
            body,
            url: link,
            date,
        });
        if out.len() >= limit {
            break;
        }
    }
    out
}

pub(super) fn split_tags<'a>(xml: &'a str, open: &str, close: &str) -> Vec<&'a str> {
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find(open) {
        let after_open = &rest[start..];
        match after_open.find(close) {
            Some(end_rel) => {
                let end = end_rel + close.len();
                out.push(&after_open[..end]);
                rest = &after_open[end..];
            }
            None => break,
        }
    }
    out
}

pub(super) fn tag_text_of(chunk: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}");
    let start = chunk.find(&open)?;
    let after = &chunk[start..];
    let inner_start = after.find('>')? + 1;
    let close = format!("</{tag}>");
    let end = after[inner_start..].find(&close)? + inner_start;
    Some(after[inner_start..end].to_string())
}

pub(super) fn attr_href(chunk: &str, tag: &str) -> Option<String> {
    // <link href="…" /> (Atom)
    let open = format!("<{tag}");
    let start = chunk.find(&open)?;
    let after = &chunk[start..];
    let end_rel = after.find('>')?;
    let tag_inner = &after[..end_rel];
    let href_idx = tag_inner.find("href=\"")? + 6;
    let rest = &tag_inner[href_idx..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

/// Parses a JSON feed (either a bare array or `{items|data|list: [...]}`) into
/// items using the common title/body/url/date field names.
pub fn parse_json_feed(text: &str, limit: usize) -> Vec<FetchedItem> {
    let value: serde_json::Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let arr = match &value {
        serde_json::Value::Array(items) => Some(items.clone()),
        serde_json::Value::Object(map) => ["items", "data", "list", "result"]
            .iter()
            .find_map(|k| map.get(*k).and_then(|v| v.as_array()).cloned()),
        _ => None,
    };
    let Some(arr) = arr else { return Vec::new() };
    let mut out = Vec::new();
    for item in arr.into_iter().take(limit) {
        let get = |keys: &[&str]| -> String {
            keys.iter()
                .find_map(|k| item.get(*k).and_then(|v| v.as_str()).map(|s| s.to_string()))
                .unwrap_or_default()
        };
        let title = get(&["title", "name", "summary"]);
        if title.is_empty() {
            continue;
        }
        out.push(FetchedItem {
            body: extract_text(&get(&["content", "body", "description", "text"])),
            url: get(&["url", "link", "href"]),
            date: {
                let raw = get(&["date", "time", "publish_time", "created_at"]);
                pick_date("", &raw, "")
            },
            title,
        });
    }
    out
}

/// Parses an HTML page into headline items using a CSS selector (or the
/// built-in anchor heuristic when no selector is configured).
pub fn parse_html(html: &str, selector: &str, limit: usize) -> Vec<FetchedItem> {
    let doc = scraper::Html::parse_document(html);
    let mut out = Vec::new();
    let sel = if selector.trim().is_empty() {
        scraper::Selector::parse("a").map_err(|_| "SELECTOR_FAILED".to_string())
    } else {
        scraper::Selector::parse(selector.trim())
            .map_err(|_| format!("SELECTOR_FAILED: {selector}"))
    };
    let Ok(sel) = sel else { return out };
    for el in doc.select(&sel) {
        let title = normalize_ws(&el.text().collect::<String>());
        if title.chars().count() < 8 {
            continue; // nav links, "更多" — not headlines
        }
        let url = el
            .value()
            .attr("href")
            .map(|h| h.to_string())
            .unwrap_or_default();
        out.push(FetchedItem {
            title,
            body: String::new(),
            url,
            date: String::new(),
        });
        if out.len() >= limit {
            break;
        }
    }
    out
}

/// Fetches a source's raw payload over HTTPS (10s timeout, browser UA).
pub(crate) async fn fetch_url(url: &str) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) bnote-invest/0.1")
        .build()
        .map_err(|e| format!("HTTP_CLIENT_FAILED: {}", e))?;
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("HTTP_FAILED: {url}: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP_STATUS: {url}: {}", resp.status()));
    }
    resp.text()
        .await
        .map_err(|e| format!("HTTP_BODY_FAILED: {url}: {}", e))
}
