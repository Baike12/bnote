//! Edit matching strategies and post-edit feedback.
//!
//! The model never sees a `\r` and types straight quotes from memory, so an
//! exact string match is too brittle for real files. The chain is: exact,
//! quote-style-insensitive, then trailing-whitespace-insensitive. Every
//! fuzzy match maps back to the original byte range so the replacement lands
//! on the real characters, not on a normalized copy.

use crate::agent::types::{DiffKind, DiffRow};

/// Which strategy found the old text; reported back so the model knows its
/// string was not byte-identical to the file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatchKind {
    Exact,
    QuoteStyle,
    TrailingWhitespace,
}

impl MatchKind {
    pub fn note(self) -> &'static str {
        match self {
            MatchKind::Exact => "",
            MatchKind::QuoteStyle => " (matched ignoring quote style)",
            MatchKind::TrailingWhitespace => " (matched ignoring trailing whitespace)",
        }
    }
}

/// A byte range in the original (LF-normalized) file content.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Found {
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MatchError {
    NotFound(String),
    Ambiguous(usize),
}

/// The match for `old` in `content`, honoring `replace_all` for repeats.
pub fn edit_matches(
    content: &str,
    old: &str,
    replace_all: bool,
) -> Result<(MatchKind, Vec<Found>), MatchError> {
    if old.is_empty() {
        return Err(MatchError::NotFound(String::new()));
    }

    let exact: Vec<Found> = content
        .match_indices(old)
        .map(|(i, s)| Found {
            start: i,
            end: i + s.len(),
        })
        .collect();
    if !exact.is_empty() {
        return pick(MatchKind::Exact, exact, replace_all);
    }

    // Quote style: curly quotes in the file vs straight quotes typed by the
    // model (or the reverse). Both sides map through the same character
    // transform; ranges are mapped back to the original bytes.
    let (content_quotes, map_quotes) = map_chars(content, quote_char);
    let (old_quotes, _) = map_chars(old, quote_char);
    let quote_hits: Vec<Found> = content_quotes
        .match_indices(&old_quotes)
        .map(|(i, s)| map_range(&map_quotes, i, i + s.len()))
        .collect();
    if !quote_hits.is_empty() {
        return pick(MatchKind::QuoteStyle, quote_hits, replace_all);
    }

    // Trailing whitespace is invisible in an editor and in the Read output's
    // line prefix, so a model's copy rarely carries it.
    let (content_trim, map_trim) = rstrip_lines(content);
    let (old_trim, _) = rstrip_lines(old);
    if !old_trim.is_empty() {
        let trim_hits: Vec<Found> = content_trim
            .match_indices(&old_trim)
            .map(|(i, s)| map_range(&map_trim, i, i + s.len()))
            .collect();
        if !trim_hits.is_empty() {
            return pick(MatchKind::TrailingWhitespace, trim_hits, replace_all);
        }
    }

    Err(MatchError::NotFound(mismatch_hint(content, old)))
}

fn pick(
    kind: MatchKind,
    found: Vec<Found>,
    replace_all: bool,
) -> Result<(MatchKind, Vec<Found>), MatchError> {
    if found.len() > 1 && !replace_all {
        Err(MatchError::Ambiguous(found.len()))
    } else {
        Ok((kind, found))
    }
}

fn quote_char(c: char) -> char {
    match c {
        '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' | '\u{2032}' => '\'',
        '\u{201C}' | '\u{201D}' | '\u{201E}' | '\u{201F}' | '\u{2033}' => '"',
        _ => c,
    }
}

/// Maps each char through `f` and records, for every byte of the output, the
/// original byte offset that produced it. The map ends with `s.len()`.
fn map_chars(s: &str, f: fn(char) -> char) -> (String, Vec<usize>) {
    let mut out = String::with_capacity(s.len());
    let mut map = Vec::with_capacity(s.len() + 1);
    for (i, ch) in s.char_indices() {
        let before = out.len();
        out.push(f(ch));
        let added = out.len() - before;
        for _ in 0..added {
            map.push(i);
        }
    }
    map.push(s.len());
    (out, map)
}

fn map_range(map: &[usize], start: usize, end: usize) -> Found {
    let orig_start = map.get(start).copied().unwrap_or(map[map.len() - 1]);
    let orig_end = map.get(end).copied().unwrap_or(map[map.len() - 1]);
    Found {
        start: orig_start,
        end: orig_end.max(orig_start),
    }
}

/// Drops trailing spaces and tabs at the end of every line, keeping a map
/// from output bytes back to the original offsets.
fn rstrip_lines(s: &str) -> (String, Vec<usize>) {
    let mut out = String::with_capacity(s.len());
    let mut map = Vec::with_capacity(s.len() + 1);
    let mut i = 0usize;
    while i < s.len() {
        let rest = &s[i..];
        let line_len = rest.find('\n').map(|n| n + 1).unwrap_or(rest.len());
        let line = &rest[..line_len];
        let (body, newline) = match line.strip_suffix('\n') {
            Some(body) => (body, true),
            None => (line, false),
        };
        let trimmed = body.trim_end_matches([' ', '\t']);
        for (ci, ch) in trimmed.char_indices() {
            let before = out.len();
            out.push(ch);
            for _ in 0..(out.len() - before) {
                map.push(i + ci);
            }
        }
        if newline {
            let newline_at = i + body.len();
            let before = out.len();
            out.push('\n');
            for _ in 0..(out.len() - before) {
                map.push(newline_at);
            }
        }
        i += line_len;
    }
    map.push(s.len());
    (out, map)
}

/// A hint appended to the not-found error: the closest line in the file, so
/// the model can see whether whitespace, quotes or wording differ.
pub fn mismatch_hint(content: &str, old: &str) -> String {
    let needle = old
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    if needle.is_empty() {
        return String::new();
    }
    let needle_chars: Vec<char> = needle.chars().take(200).collect();
    let mut best: Option<(usize, usize, &str)> = None;
    for (index, line) in content.lines().take(50_000).enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let score = similarity(&needle_chars, trimmed);
        if best.is_none_or(|(top, _, _)| score > top) {
            best = Some((score, index + 1, line));
        }
    }
    let Some((score, line_no, line)) = best else {
        return String::new();
    };
    if score < 3 {
        return String::new();
    }
    let shown: String = line.trim().chars().take(160).collect();
    format!(" Closest line {line_no}: \"{shown}\"")
}

fn similarity(needle: &[char], line: &str) -> usize {
    let line_chars: Vec<char> = line.chars().take(200).collect();
    let prefix = needle
        .iter()
        .zip(line_chars.iter())
        .take_while(|(a, b)| a == b)
        .count();
    let suffix = needle
        .iter()
        .rev()
        .zip(line_chars.iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    (prefix + suffix).min(needle.len().max(line_chars.len()))
}

/// Above this many cells the LCS matrix is skipped and the change reads as a
/// whole-block rewrite (the same guard as the UI's `lineDiff`).
const MAX_DIFF_MATRIX_CELLS: usize = 250_000;
/// A diff carried in an event and a session record stays bounded: a 10,000
/// line rewrite would otherwise bloat every transcript line.
const MAX_DIFF_ROWS: usize = 500;

fn split_diff_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    lines
}

fn diff_script<'a>(before: &[&'a str], after: &[&'a str]) -> Vec<(DiffKind, &'a str)> {
    let n = before.len();
    let m = after.len();
    let rewrite = || -> Vec<(DiffKind, &'a str)> {
        before
            .iter()
            .map(|line| (DiffKind::Remove, *line))
            .chain(after.iter().map(|line| (DiffKind::Add, *line)))
            .collect()
    };
    if n == 0 {
        return after.iter().map(|line| (DiffKind::Add, *line)).collect();
    }
    if m == 0 {
        return before
            .iter()
            .map(|line| (DiffKind::Remove, *line))
            .collect();
    }
    if (n + 1).saturating_mul(m + 1) > MAX_DIFF_MATRIX_CELLS {
        return rewrite();
    }
    let width = m + 1;
    let mut lengths = vec![0u32; (n + 1) * width];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            lengths[i * width + j] = if before[i] == after[j] {
                lengths[(i + 1) * width + j + 1] + 1
            } else {
                lengths[(i + 1) * width + j].max(lengths[i * width + j + 1])
            };
        }
    }
    let mut ops = Vec::with_capacity(n + m);
    let (mut i, mut j) = (0usize, 0usize);
    while i < n && j < m {
        if before[i] == after[j] {
            ops.push((DiffKind::Context, before[i]));
            i += 1;
            j += 1;
        } else if lengths[(i + 1) * width + j] >= lengths[i * width + j + 1] {
            ops.push((DiffKind::Remove, before[i]));
            i += 1;
        } else {
            ops.push((DiffKind::Add, after[j]));
            j += 1;
        }
    }
    while i < n {
        ops.push((DiffKind::Remove, before[i]));
        i += 1;
    }
    while j < m {
        ops.push((DiffKind::Add, after[j]));
        j += 1;
    }
    ops
}

/// The structured line diff a Write/Edit applied: unchanged context around
/// each change (same rows the transcript's diff card draws), computed from the
/// real before/after text so fuzzy matches and replace-all show what changed
/// rather than what the tool arguments claimed. Empty when nothing changed or
/// the file pair is too large to diff cheaply.
pub fn diff_rows(before: &str, after: &str, context: usize) -> Vec<DiffRow> {
    let before_lines = split_diff_lines(before);
    let after_lines = split_diff_lines(after);
    if before_lines.len() + after_lines.len() > 4_000 {
        return Vec::new();
    }
    let ops = diff_script(&before_lines, &after_lines);
    let changed: Vec<bool> = ops
        .iter()
        .map(|(kind, _)| *kind != DiffKind::Context)
        .collect();
    if !changed.iter().any(|c| *c) {
        return Vec::new();
    }
    let mut keep = vec![false; ops.len()];
    for index in 0..ops.len() {
        if !changed[index] {
            continue;
        }
        let start = index.saturating_sub(context);
        let end = (index + context).min(ops.len() - 1);
        for flag in keep.iter_mut().take(end + 1).skip(start) {
            *flag = true;
        }
    }
    let mut rows = Vec::new();
    let mut old_line = 1u32;
    let mut new_line = 1u32;
    for (index, (kind, text)) in ops.iter().enumerate() {
        let row = match kind {
            DiffKind::Context => {
                let row = DiffRow {
                    kind: DiffKind::Context,
                    old_line: Some(old_line),
                    new_line: Some(new_line),
                    text: (*text).to_string(),
                };
                old_line += 1;
                new_line += 1;
                row
            }
            DiffKind::Remove => {
                let row = DiffRow {
                    kind: DiffKind::Remove,
                    old_line: Some(old_line),
                    new_line: None,
                    text: (*text).to_string(),
                };
                old_line += 1;
                row
            }
            DiffKind::Add => {
                let row = DiffRow {
                    kind: DiffKind::Add,
                    old_line: None,
                    new_line: Some(new_line),
                    text: (*text).to_string(),
                };
                new_line += 1;
                row
            }
        };
        if keep[index] {
            rows.push(row);
        }
    }
    if rows.len() > MAX_DIFF_ROWS {
        rows.truncate(MAX_DIFF_ROWS);
        rows.push(DiffRow {
            kind: DiffKind::Context,
            old_line: None,
            new_line: None,
            text: "… (diff truncated; open the file to see the rest)".to_string(),
        });
    }
    rows
}

/// A numbered window around a change in the updated file. The changed lines
/// carry a `>` marker so the model can verify its edit landed where intended.
pub fn context_window(
    text: &str,
    start_line: usize,
    changed_lines: usize,
    context: usize,
) -> String {
    let lines: Vec<&str> = text.split('\n').collect();
    let total = if text.ends_with('\n') {
        lines.len().saturating_sub(1)
    } else {
        lines.len()
    };
    if total == 0 || start_line == 0 || start_line > total {
        return String::new();
    }
    let changed_end = (start_line + changed_lines.saturating_sub(1)).min(total);
    let mut out = String::new();
    if changed_lines <= 12 {
        let first = start_line.saturating_sub(context).max(1);
        let last = (changed_end + context).min(total);
        for n in first..=last {
            let marker = if n >= start_line && n <= changed_end {
                '>'
            } else {
                ' '
            };
            out.push_str(&format!("{marker}{n:>5}\t{}\n", lines[n - 1]));
        }
    } else {
        let first_before = start_line.saturating_sub(context).max(1);
        for n in first_before..start_line {
            out.push_str(&format!(" {n:>5}\t{}\n", lines[n - 1]));
        }
        let head_end = (start_line + 4).min(changed_end);
        for n in start_line..=head_end {
            out.push_str(&format!(">{n:>5}\t{}\n", lines[n - 1]));
        }
        out.push_str(&format!(
            " … ({} more changed lines)\n",
            changed_end - head_end
        ));
        let tail_start = changed_end.saturating_sub(1).max(head_end + 1);
        for n in tail_start..=changed_end {
            out.push_str(&format!(">{n:>5}\t{}\n", lines[n - 1]));
        }
        let after_end = (changed_end + context).min(total);
        for n in (changed_end + 1)..=after_end {
            out.push_str(&format!(" {n:>5}\t{}\n", lines[n - 1]));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_match_replaces_one_or_all() {
        let (kind, found) = edit_matches("a b c", "a", false).expect("match");
        assert_eq!(kind, MatchKind::Exact);
        assert_eq!(found.len(), 1);
        let (_, all) = edit_matches("a b a", "a", true).expect("all");
        assert_eq!(all.len(), 2);
    }

    #[test]
    fn repeated_exact_match_is_ambiguous_without_replace_all() {
        assert_eq!(
            edit_matches("a b a", "a", false).expect_err("ambiguous"),
            MatchError::Ambiguous(2)
        );
    }

    #[test]
    fn curly_quotes_match_straight_quotes_and_map_to_the_original_range() {
        let content = "say \u{201C}hello\u{201D} now";
        let (kind, found) = edit_matches(content, "\"hello\"", false).expect("quote style match");
        assert_eq!(kind, MatchKind::QuoteStyle);
        assert_eq!(
            &content[found[0].start..found[0].end],
            "\u{201C}hello\u{201D}"
        );
    }

    #[test]
    fn trailing_whitespace_is_ignored_and_maps_to_the_original_range() {
        let content = "alpha   \nbeta\n";
        let (kind, found) = edit_matches(content, "alpha\nbeta", false).expect("ws match");
        assert_eq!(kind, MatchKind::TrailingWhitespace);
        assert_eq!(found[0].start, 0);
        assert_eq!(&content[found[0].start..found[0].end], "alpha   \nbeta");
    }

    #[test]
    fn missing_text_reports_the_closest_line() {
        let content = "fn main() {\n    let value = 1;\n}\n";
        let err = edit_matches(content, "let  value = 2;", false).expect_err("missing");
        let MatchError::NotFound(hint) = err else {
            panic!("expected not found");
        };
        assert!(hint.contains("line 2"), "{hint}");
        assert!(hint.contains("let value = 1;"), "{hint}");
    }

    #[test]
    fn context_window_marks_changed_lines() {
        let text = "one\ntwo\nthree\nfour\nfive\n";
        let window = context_window(text, 3, 1, 1);
        assert!(window.contains("     2\ttwo"), "{window}");
        assert!(window.contains(">    3\tthree"), "{window}");
        assert!(window.contains("     4\tfour"), "{window}");
        assert!(!window.contains("one"), "{window}");
    }

    #[test]
    fn a_long_replacement_is_abbreviated_in_the_window() {
        let mut text = String::from("top\n");
        for i in 1..=30 {
            text.push_str(&format!("line {i}\n"));
        }
        let window = context_window(&text, 2, 20, 1);
        assert!(window.contains("more changed lines"), "{window}");
        assert!(window.lines().count() < 30, "{window}");
    }

    #[test]
    fn diff_rows_shows_removed_and_added_lines_with_their_numbers() {
        let rows = diff_rows("a\nb\nc\n", "a\nB\nc\n", 3);
        let kinds: Vec<DiffKind> = rows.iter().map(|r| r.kind).collect();
        assert_eq!(
            kinds,
            vec![
                DiffKind::Context,
                DiffKind::Remove,
                DiffKind::Add,
                DiffKind::Context
            ]
        );
        assert_eq!(
            (rows[1].old_line, rows[1].new_line, rows[1].text.as_str()),
            (Some(2), None, "b")
        );
        assert_eq!(
            (rows[2].old_line, rows[2].new_line, rows[2].text.as_str()),
            (None, Some(2), "B")
        );
        assert_eq!((rows[0].old_line, rows[0].new_line), (Some(1), Some(1)));
        assert_eq!((rows[3].old_line, rows[3].new_line), (Some(3), Some(3)));
    }

    #[test]
    fn diff_rows_for_a_new_file_are_added_lines() {
        let rows = diff_rows("", "one\ntwo\n", 3);
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|r| r.kind == DiffKind::Add));
        assert_eq!(rows[1].new_line, Some(2));
    }

    #[test]
    fn diff_rows_are_identical_for_unchanged_text_and_bounded_for_huge_rewrites() {
        assert!(diff_rows("same\n", "same\n", 3).is_empty());
        let before: String = (0..1000).map(|i| format!("old {i}\n")).collect();
        let after: String = (0..1000).map(|i| format!("new {i}\n")).collect();
        let rows = diff_rows(&before, &after, 3);
        assert!(rows.len() <= MAX_DIFF_ROWS + 1);
        assert_eq!(rows.last().unwrap().old_line, None);
    }
}
