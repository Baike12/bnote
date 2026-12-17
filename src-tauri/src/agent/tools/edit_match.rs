//! Edit matching strategies and post-edit feedback.
//!
//! The model never sees a `\r` and types straight quotes from memory, so an
//! exact string match is too brittle for real files. The chain is: exact,
//! quote-style-insensitive, then trailing-whitespace-insensitive. Every
//! fuzzy match maps back to the original byte range so the replacement lands
//! on the real characters, not on a normalized copy.

use crate::agent::types::{DiffKind, DiffRow};
use std::collections::HashMap;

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

/// Above this many cells (on the changed middle only) the LCS matrix is
/// skipped. Unique-line anchors split a large middle first, the same way
/// ZCode falls back to patience-style anchors; prefix/suffix trimming happens
/// at every level, so a one-line edit in a long file stays tiny.
const MAX_DIFF_MATRIX_CELLS: usize = 1_000_000;
/// A diff carried in an event and a session record stays bounded: a 10,000
/// line rewrite would otherwise bloat every transcript line. The exact totals
/// live in `AppliedDiff::stats`, independent of this display cap.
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
    let mut ops = Vec::with_capacity(before.len() + after.len());
    diff_lines(before, after, &mut ops);
    ops
}

fn diff_lines<'a>(before: &[&'a str], after: &[&'a str], ops: &mut Vec<(DiffKind, &'a str)>) {
    let mut prefix = 0usize;
    while prefix < before.len() && prefix < after.len() && before[prefix] == after[prefix] {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < before.len() - prefix
        && suffix < after.len() - prefix
        && before[before.len() - 1 - suffix] == after[after.len() - 1 - suffix]
    {
        suffix += 1;
    }
    ops.extend(
        before[..prefix]
            .iter()
            .map(|line| (DiffKind::Context, *line)),
    );
    let before_mid = &before[prefix..before.len() - suffix];
    let after_mid = &after[prefix..after.len() - suffix];
    diff_middle(before_mid, after_mid, ops);
    let suffix_start = before.len() - suffix;
    ops.extend(
        before[suffix_start..]
            .iter()
            .map(|line| (DiffKind::Context, *line)),
    );
}

fn diff_middle<'a>(before: &[&'a str], after: &[&'a str], ops: &mut Vec<(DiffKind, &'a str)>) {
    let n = before.len();
    let m = after.len();
    if n == 0 {
        ops.extend(after.iter().map(|line| (DiffKind::Add, *line)));
        return;
    }
    if m == 0 {
        ops.extend(before.iter().map(|line| (DiffKind::Remove, *line)));
        return;
    }
    if (n + 1).saturating_mul(m + 1) <= MAX_DIFF_MATRIX_CELLS {
        diff_lcs(before, after, ops);
        return;
    }
    let anchors = unique_anchors(before, after);
    if anchors.is_empty() {
        ops.extend(before.iter().map(|line| (DiffKind::Remove, *line)));
        ops.extend(after.iter().map(|line| (DiffKind::Add, *line)));
        return;
    }
    let mut bi = 0usize;
    let mut ai = 0usize;
    for (b_at, a_at) in anchors {
        diff_lines(&before[bi..b_at], &after[ai..a_at], ops);
        ops.push((DiffKind::Context, before[b_at]));
        bi = b_at + 1;
        ai = a_at + 1;
    }
    diff_lines(&before[bi..], &after[ai..], ops);
}

fn diff_lcs<'a>(before: &[&'a str], after: &[&'a str], ops: &mut Vec<(DiffKind, &'a str)>) {
    let n = before.len();
    let m = after.len();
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
}

/// Lines that occur exactly once on both sides, paired in order by a longest
/// increasing subsequence of the after-side positions.
fn unique_anchors<'a>(before: &[&'a str], after: &[&'a str]) -> Vec<(usize, usize)> {
    let mut before_positions: HashMap<&str, (usize, usize)> = HashMap::new();
    for (index, line) in before.iter().enumerate() {
        before_positions
            .entry(*line)
            .and_modify(|(count, _)| *count += 1)
            .or_insert((1, index));
    }
    let mut after_positions: HashMap<&str, (usize, usize)> = HashMap::new();
    for (index, line) in after.iter().enumerate() {
        after_positions
            .entry(*line)
            .and_modify(|(count, _)| *count += 1)
            .or_insert((1, index));
    }
    let mut matches: Vec<(usize, usize)> = before_positions
        .iter()
        .filter_map(|(line, (count, before_at))| {
            if *count != 1 {
                return None;
            }
            let (after_count, after_at) = after_positions.get(*line)?;
            (*after_count == 1).then_some((*before_at, *after_at))
        })
        .collect();
    matches.sort_unstable_by_key(|(before_at, _)| *before_at);
    if matches.is_empty() {
        return matches;
    }
    let mut predecessors: Vec<Option<usize>> = vec![None; matches.len()];
    let mut pile_tops: Vec<usize> = Vec::new();
    for (index, (_, after_at)) in matches.iter().enumerate() {
        let slot = pile_tops.partition_point(|&top| matches[top].1 < *after_at);
        if slot > 0 {
            predecessors[index] = Some(pile_tops[slot - 1]);
        }
        if slot == pile_tops.len() {
            pile_tops.push(index);
        } else {
            pile_tops[slot] = index;
        }
    }
    let mut anchors = Vec::with_capacity(pile_tops.len());
    let mut current = pile_tops.last().copied();
    while let Some(index) = current {
        anchors.push(matches[index]);
        current = predecessors[index];
    }
    anchors.reverse();
    anchors
}

/// The bounded display rows plus the exact totals of a whole before/after
/// change.
pub struct AppliedDiff {
    pub rows: Vec<DiffRow>,
    pub stats: crate::agent::types::DiffStats,
}

/// The structured line diff a Write/Edit applied: unchanged context around
/// each change (same rows the transcript's diff card draws), computed from the
/// real before/after text so fuzzy matches and replace-all show what changed
/// rather than what the tool arguments claimed.
pub fn diff_change(before: &str, after: &str, context: usize) -> AppliedDiff {
    let before_lines = split_diff_lines(before);
    let after_lines = split_diff_lines(after);
    let ops = diff_script(&before_lines, &after_lines);
    let mut added = 0u32;
    let mut removed = 0u32;
    for (kind, _) in &ops {
        match kind {
            DiffKind::Add => added = added.saturating_add(1),
            DiffKind::Remove => removed = removed.saturating_add(1),
            DiffKind::Context => {}
        }
    }
    let stats = crate::agent::types::DiffStats { added, removed };
    if added == 0 && removed == 0 {
        return AppliedDiff {
            rows: Vec::new(),
            stats,
        };
    }
    let changed: Vec<bool> = ops
        .iter()
        .map(|(kind, _)| *kind != DiffKind::Context)
        .collect();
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
                old_line = old_line.saturating_add(1);
                new_line = new_line.saturating_add(1);
                row
            }
            DiffKind::Remove => {
                let row = DiffRow {
                    kind: DiffKind::Remove,
                    old_line: Some(old_line),
                    new_line: None,
                    text: (*text).to_string(),
                };
                old_line = old_line.saturating_add(1);
                row
            }
            DiffKind::Add => {
                let row = DiffRow {
                    kind: DiffKind::Add,
                    old_line: None,
                    new_line: Some(new_line),
                    text: (*text).to_string(),
                };
                new_line = new_line.saturating_add(1);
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
    AppliedDiff { rows, stats }
}

/// Display rows only; callers that need exact totals use `diff_change`.
pub fn diff_rows(before: &str, after: &str, context: usize) -> Vec<DiffRow> {
    diff_change(before, after, context).rows
}

/// Preserves the file's curly-quote style when the edit matched through quote
/// normalization: straight quotes in the replacement become curly in the same
/// style as the matched text (the same rule CC and ZCode apply).
pub fn preserve_quote_style(old: &str, actual_old: &str, new: &str) -> String {
    if old == actual_old {
        return new.to_string();
    }
    let mut result = new.to_string();
    if actual_old.contains('\u{201C}') || actual_old.contains('\u{201D}') {
        result = apply_curly_quotes(&result, '"', '\u{201C}', '\u{201D}');
    }
    if actual_old.contains('\u{2018}') || actual_old.contains('\u{2019}') {
        result = apply_curly_quotes(&result, '\'', '\u{2018}', '\u{2019}');
    }
    result
}

fn apply_curly_quotes(input: &str, straight: char, open: char, close: char) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    for (index, ch) in chars.iter().copied().enumerate() {
        if ch != straight {
            out.push(ch);
            continue;
        }
        let previous = index.checked_sub(1).and_then(|i| chars.get(i)).copied();
        let next = chars.get(index + 1).copied();
        let in_word = straight == '\''
            && previous.is_some_and(|c| c.is_alphabetic())
            && next.is_some_and(|c| c.is_alphabetic());
        let opening = previous.is_none_or(|c| {
            matches!(
                c,
                ' ' | '\t' | '\n' | '\r' | '(' | '[' | '{' | '\u{2014}' | '\u{2013}'
            )
        });
        if in_word {
            out.push(close);
        } else if opening {
            out.push(open);
        } else {
            out.push(close);
        }
    }
    out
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
        let applied = diff_change(&before, &after, 3);
        assert!(applied.rows.len() <= MAX_DIFF_ROWS + 1);
        assert_eq!(applied.rows.last().unwrap().old_line, None);
        assert_eq!(applied.stats.added, 1000);
        assert_eq!(applied.stats.removed, 1000);
    }

    #[test]
    fn a_small_edit_in_a_long_file_keeps_exact_stats() {
        let before: String = (0..800).map(|i| format!("line {i}\n")).collect();
        let after = before.replace("line 400\n", "line four hundred\n");
        let applied = diff_change(&before, &after, 3);
        assert_eq!(applied.stats.added, 1);
        assert_eq!(applied.stats.removed, 1);
        assert!(applied.rows.len() < 10, "rows: {}", applied.rows.len());
    }

    #[test]
    fn edits_at_both_ends_of_a_long_file_use_anchors_and_stay_exact() {
        let mut before: Vec<String> = (0..3000).map(|i| format!("line {i}")).collect();
        let mut after = before.clone();
        before[0] = "first old".into();
        after[0] = "first new".into();
        let last = after.len() - 1;
        before[last] = "last old".into();
        after[last] = "last new".into();
        let before = format!("{}\n", before.join("\n"));
        let after = format!("{}\n", after.join("\n"));
        let applied = diff_change(&before, &after, 3);
        assert_eq!(applied.stats.added, 2);
        assert_eq!(applied.stats.removed, 2);
        assert!(applied.rows.len() < 30, "rows: {}", applied.rows.len());
    }

    #[test]
    fn preserve_quote_style_maps_straight_quotes_to_curly() {
        assert_eq!(
            preserve_quote_style("\"hi\"", "\u{201C}hi\u{201D}", "\"bye\""),
            "\u{201C}bye\u{201D}"
        );
        assert_eq!(
            preserve_quote_style("\"hi\"", "\"hi\"", "\"bye\""),
            "\"bye\""
        );
    }
}
