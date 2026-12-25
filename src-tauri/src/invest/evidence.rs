//! One session's evidence: the results its invest tools returned, recorded
//! under ids (`e1`, `e2`, ...) the model cites in its answer.
//!
//! The store is shared by the main session and every subagent it spawns, so an
//! id names the same result everywhere in a conversation. Each record carries a
//! one-line header — tool, what was asked, the source, the date the data is of
//! — that is printed before the tool's output; the answer's citations `[e3]`
//! are renumbered to `[1]` and listed from these headers when the transcript
//! renders (the backend keeps the ids stable across turns and subagents).

use std::sync::{Arc, Mutex};

/// What a tool call records about its result.
#[derive(Debug, Clone)]
pub struct EvidenceDraft {
    pub tool: String,
    /// The call's arguments in a few words ("贵州茅台(600519)").
    pub label: String,
    /// Who answered ("本地行情库", "本地计算", "模型分析").
    pub source: String,
    /// The date the data is of, when it has one.
    pub as_of: Option<String>,
    /// The beginning of the rendered result kept for previews.
    pub preview: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct EvidenceRecord {
    pub id: String,
    pub tool: String,
    pub label: String,
    pub source: String,
    pub as_of: Option<String>,
    pub preview: String,
}

impl EvidenceRecord {
    /// `[e3] invest_quote · 贵州茅台(600519) · local database · as of 2026-12-22`
    pub fn header(&self) -> String {
        let mut parts = vec![self.tool.clone()];
        let label = self.label.trim();
        if !label.is_empty() {
            parts.push(label.to_string());
        }
        if !self.source.trim().is_empty() {
            parts.push(self.source.trim().to_string());
        }
        if let Some(as_of) = self
            .as_of
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            parts.push(format!("as of {as_of}"));
        }
        format!("[{}] {}", self.id, parts.join(" · "))
    }
}

/// The session-wide store: ids are assigned in call order and never reused.
#[derive(Debug, Default)]
pub struct EvidenceStore {
    records: Vec<EvidenceRecord>,
    next: usize,
}

impl EvidenceStore {
    pub fn new() -> Self {
        EvidenceStore {
            records: Vec::new(),
            next: 1,
        }
    }

    /// Records a result and returns its record (its id is the citation).
    pub fn record(&mut self, draft: EvidenceDraft) -> EvidenceRecord {
        let record = EvidenceRecord {
            id: format!("e{}", self.next),
            tool: draft.tool,
            label: draft.label,
            source: draft.source,
            as_of: draft.as_of,
            preview: draft.preview,
        };
        self.next += 1;
        self.records.push(record.clone());
        record
    }

    pub fn get(&self, id: &str) -> Option<&EvidenceRecord> {
        self.records.iter().find(|r| r.id == id)
    }

    /// The headers of the records `text` cites, each once, in first-appearance
    /// order; unknown ids are left out.
    pub fn cited_headers(&self, text: &str) -> Vec<String> {
        let ids = cited_ids(text, |id| self.get(id).is_some());
        let mut out = Vec::new();
        for id in ids {
            if let Some(record) = self.get(&id) {
                out.push(record.header());
            }
        }
        out
    }
}

/// The shared handle stored on a session's `ToolContext`.
pub type SharedEvidence = Arc<Mutex<EvidenceStore>>;

/// A rendered tool result: the evidence header, then the body. The model sees
/// both; the header is what the transcript's citation list is built from.
pub fn with_header(record: &EvidenceRecord, body: &str) -> String {
    format!("{}\n{}", record.header(), body)
}

/// Records a subagent's report as evidence under its new header; the records
/// the report cites are listed below, so the parent session can cite the
/// report as one source and still see where the specialist's figures came
/// from.
pub fn record_report(store: &mut EvidenceStore, label: &str, report: &str) -> String {
    let body = report.trim();
    let record = store.record(EvidenceDraft {
        tool: "specialist report".to_string(),
        label: label.trim().to_string(),
        source: "model analysis".to_string(),
        as_of: None,
        preview: body.chars().take(160).collect(),
    });
    let cited = store.cited_headers(body);
    let mut out = with_header(&record, body);
    if !cited.is_empty() {
        out.push_str("\n\nCited sources:\n");
        out.push_str(&cited.join("\n"));
    }
    out
}

#[derive(Debug, Clone, PartialEq)]
enum Item {
    One(String),
    Range(String, String),
}

fn parse_id(text: &str) -> Option<u64> {
    let digits = text.strip_prefix('e')?;
    if digits.is_empty() || digits.starts_with('0') || !digits.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

fn parse_group(inner: &str) -> Option<Vec<Item>> {
    let trimmed = inner.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Commas and semicolons separate items (full-width punctuation included,
    // since a Chinese answer may type them).
    let mut items = Vec::new();
    for part in trimmed.split([',', ';', '，', '；']) {
        let part = part.trim();
        if part.is_empty() {
            return None;
        }
        let ends: Vec<&str> = part
            .split(['-', '\u{2013}', '\u{2014}'])
            .map(str::trim)
            .collect();
        match ends.as_slice() {
            [one] => {
                parse_id(one)?;
                items.push(Item::One((*one).to_string()));
            }
            [from, to] => {
                parse_id(from)?;
                parse_id(to)?;
                items.push(Item::Range((*from).to_string(), (*to).to_string()));
            }
            _ => return None,
        }
    }
    Some(items)
}

fn expand(item: &Item, exists: &impl Fn(&str) -> bool) -> Vec<String> {
    match item {
        Item::One(id) => vec![id.clone()],
        Item::Range(from, to) => {
            let (Some(a), Some(b)) = (parse_id(from), parse_id(to)) else {
                return Vec::new();
            };
            if a == b {
                return vec![from.clone()];
            }
            let step: i64 = if a <= b { 1 } else { -1 };
            let mut ids = vec![from.clone()];
            let mut n = a as i64 + step;
            while n != b as i64 {
                let id = format!("e{n}");
                if exists(&id) {
                    ids.push(id);
                }
                n += step;
            }
            ids.push(to.clone());
            ids
        }
    }
}

/// The ids an answer cites, each once, in the order they first appear;
/// `exists` decides which ids inside a range exist.
pub fn cited_ids(text: &str, exists: impl Fn(&str) -> bool) -> Vec<String> {
    let mut seen = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'[' {
            i += 1;
            continue;
        }
        // A bracket of citations never nests: stop at the next `[` or `]`.
        let mut close = None;
        let mut j = i + 1;
        while j < bytes.len() {
            match bytes[j] {
                b']' => {
                    close = Some(j);
                    break;
                }
                b'[' => break,
                _ => j += 1,
            }
        }
        let Some(end) = close else {
            i += 1;
            continue;
        };
        let inner = &text[i + 1..end];
        if let Some(items) = parse_group(inner) {
            for item in &items {
                for id in expand(item, &exists) {
                    if !seen.contains(&id) {
                        seen.push(id);
                    }
                }
            }
        }
        i = end + 1;
    }
    seen
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> EvidenceStore {
        let mut store = EvidenceStore::new();
        for (tool, label) in [
            ("invest_quote", "贵州茅台(600519)"),
            ("invest_technicals", "贵州茅台(600519)"),
        ] {
            store.record(EvidenceDraft {
                tool: tool.into(),
                label: label.into(),
                source: "local database".into(),
                as_of: Some("2026-12-22".into()),
                preview: String::new(),
            });
        }
        store
    }

    #[test]
    fn ids_are_sequential_and_headers_read_as_one_line() {
        let store = store();
        assert_eq!(store.get("e1").map(|r| r.id.as_str()), Some("e1"));
        assert_eq!(
            store.get("e2").map(|r| r.tool.as_str()),
            Some("invest_technicals")
        );
        assert_eq!(store.get("e9"), None);
        assert_eq!(
            store.get("e1").map(EvidenceRecord::header).as_deref(),
            Some("[e1] invest_quote · 贵州茅台(600519) · local database · as of 2026-12-22")
        );
    }

    #[test]
    fn cited_ids_groups_and_ranges() {
        let exists = |id: &str| id == "e1" || id == "e2" || id == "e4";
        assert_eq!(cited_ids("a [e1] b [e2, e1]", exists), vec!["e1", "e2"]);
        assert_eq!(cited_ids("see [e1-e4]", exists), vec!["e1", "e2", "e4"]);
        assert_eq!(cited_ids("[e3–e1; e2]", exists), vec!["e3", "e2", "e1"]);
        assert_eq!(cited_ids("a [e1，e2]", exists), vec!["e1", "e2"]);
        // Not citations: plain numbers, words, markdown links.
        assert!(cited_ids("[1] and [note] and [a](b)", exists).is_empty());
        // Unknown single ids pass through the scan; cited_headers drops them.
        assert_eq!(
            store().cited_headers("x [e2] y [e7] z [e2]"),
            vec!["[e2] invest_technicals · 贵州茅台(600519) · local database · as of 2026-12-22"]
        );
    }

    #[test]
    fn a_report_becomes_evidence_listing_the_records_it_cites() {
        let mut store = store();
        let out = record_report(&mut store, "基本面研究", "收入增长 [e1]，利润率 [e2]。");
        assert_eq!(
            out.lines().next(),
            Some("[e3] specialist report · 基本面研究 · model analysis")
        );
        assert!(out.ends_with(
            "Cited sources:\n\
[e1] invest_quote · 贵州茅台(600519) · local database · as of 2026-12-22\n\
[e2] invest_technicals · 贵州茅台(600519) · local database · as of 2026-12-22"
        ));
        assert_eq!(
            store.get("e3").map(|r| r.preview.as_str()),
            Some("收入增长 [e1]，利润率 [e2]。")
        );
    }

    #[test]
    fn a_header_without_a_label_or_date_stays_tidy() {
        let mut store = EvidenceStore::new();
        let record = store.record(EvidenceDraft {
            tool: "specialist report".into(),
            label: "量化技术分析".into(),
            source: "model analysis".into(),
            as_of: None,
            preview: String::new(),
        });
        assert_eq!(
            record.header(),
            "[e1] specialist report · 量化技术分析 · model analysis"
        );
        assert_eq!(
            with_header(&record, "{}"),
            "[e1] specialist report · 量化技术分析 · model analysis\n{}"
        );
    }
}
