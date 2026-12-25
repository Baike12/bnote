//! Grep execution: the option set, the paging counters and the three output
//! modes. Split from the module root so each file stays one concern.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

/// Grep's default emitted-entry budget (CC's `head_limit`). The model raises it
/// explicitly or narrows with `path` / `glob`; silence never means unbounded.
const DEFAULT_HEAD_LIMIT: usize = 250;
const MAX_GREP_BYTES: usize = 60_000;
const MAX_LINE_BYTES: usize = 300;
/// A single file larger than this is skipped, not read into memory. Past the
/// limit the allocation (not the search) is the risk; the summary says how many
/// files were skipped.
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
/// Empty-matchable patterns produce one match per position; the per-file cap
/// keeps that from turning into a Vec the size of the file.
const MAX_MATCHES_PER_FILE: usize = 10_000;

/// `1 file` / `2 files` / `2 matches`: counts read naturally in the note.
fn plural(n: usize, noun: &str) -> String {
    if n == 1 {
        return format!("1 {noun}");
    }
    let sibilant =
        noun.ends_with('s') || noun.ends_with('x') || noun.ends_with("ch") || noun.ends_with("sh");
    if sibilant {
        format!("{n} {noun}es")
    } else {
        format!("{n} {noun}s")
    }
}

/// What a Grep call asks for beyond the pattern: the `rg` flags the model uses,
/// named the way Claude Code names them. The default output is
/// `files_with_matches`, as in CC: the model sees which files matched before
/// asking for the lines, so a broad search costs one line per file instead of
/// one line per match.
#[derive(Debug, Clone)]
pub struct GrepOptions {
    /// File filter, matched against the path relative to the search root.
    pub include: Option<String>,
    /// `rg --type` name (the `ignore` crate ships ripgrep's type table).
    pub file_type: Option<String>,
    pub output: GrepOutput,
    /// Lines of context before each match (content mode only).
    pub before: usize,
    /// Lines of context after each match (content mode only).
    pub after: usize,
    pub ignore_case: bool,
    /// Line numbers in content mode; on by default, as `rg -n`.
    pub line_numbers: bool,
    /// Print only the matched part of each matching line (`rg -o`).
    pub only_matching: bool,
    /// Emitted-entry cap after `offset`; `None` is [`DEFAULT_HEAD_LIMIT`],
    /// `Some(0)` removes the entry cap (the 60 KB budget still applies).
    pub head_limit: Option<usize>,
    /// Entries to skip before `head_limit` applies (`rg`'s `| tail -n +N |`).
    pub offset: usize,
    /// `rg -U --multiline-dotall`: `.` matches newlines and a pattern may span
    /// lines.
    pub multiline: bool,
    /// The label a single-file scope prints (the path as the model wrote it).
    /// `None` derives it from the file name.
    pub label: Option<String>,
}

impl Default for GrepOptions {
    fn default() -> Self {
        Self {
            include: None,
            file_type: None,
            output: GrepOutput::Files,
            before: 0,
            after: 0,
            ignore_case: false,
            line_numbers: true,
            only_matching: false,
            head_limit: None,
            offset: 0,
            multiline: false,
            label: None,
        }
    }
}

impl GrepOptions {
    fn cap(&self) -> Option<usize> {
        match self.head_limit {
            None => Some(DEFAULT_HEAD_LIMIT),
            Some(0) => None,
            Some(n) => Some(n),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum GrepOutput {
    #[default]
    Files,
    Content,
    Count,
}

/// Greps a regex over the files under `root`; `root` is a directory or a single
/// file (CC's `path` accepts both). `content` returns `path:line: text`,
/// `files` returns matching paths, `count` returns `path: N`. Hidden and
/// gitignored entries are skipped, as `rg` does.
pub async fn grep(root: &Path, pattern: &str, options: GrepOptions) -> Result<String, String> {
    let root = root.to_path_buf();
    let pattern = pattern.to_string();
    tokio::task::spawn_blocking(move || grep_sync(&root, &pattern, &options))
        .await
        .map_err(|e| format!("join failed: {}", e))?
}

/// One grep call's counters and output. The run owns the offset/head_limit
/// accounting so all three output modes page identically: `offset` entries are
/// skipped, then `head_limit` caps what is emitted.
struct GrepRun<'a> {
    re: &'a regex::Regex,
    options: &'a GrepOptions,
    include: Option<globset::GlobMatcher>,
    types: Option<ignore::types::Types>,
    cap: Option<usize>,
    out: String,
    matched_files: usize,
    matches: usize,
    emitted: usize,
    skipped: usize,
    skipped_large: usize,
    truncated: bool,
}

impl GrepRun<'_> {
    fn stop(&self) -> bool {
        self.cap.is_some_and(|n| self.emitted >= n) || self.out.len() > MAX_GREP_BYTES
    }

    /// Emits one output entry, applying offset and the cap. `false` means the
    /// call is done: the cap was reached or the byte budget ran out.
    fn entry(&mut self, line: &str) -> bool {
        if self.stop() {
            self.truncated = true;
            return false;
        }
        if self.skipped < self.options.offset {
            self.skipped += 1;
            return true;
        }
        self.out.push_str(line);
        self.out.push('\n');
        self.emitted += 1;
        true
    }

    /// Greps one file. `false` means stop walking (the cap or byte budget was
    /// reached); a file that does not match returns `true`. `explicit` is a
    /// path the caller named directly, so a symlink to it is followed.
    fn file(&mut self, path: &Path, rel: &str, explicit: bool) -> bool {
        if let Some(inc) = &self.include {
            if !inc.is_match(rel) {
                return true;
            }
        }
        if let Some(types) = &self.types {
            if !types.matched(path, false).is_whitelist() {
                return true;
            }
        }
        // rg's default walk does not follow symlinks: a workspace link can loop
        // or point outside the tree.
        let meta = if explicit {
            std::fs::metadata(path)
        } else {
            std::fs::symlink_metadata(path)
        };
        let Ok(meta) = meta else {
            return true;
        };
        if !meta.file_type().is_file() {
            return true;
        }
        if meta.len() > MAX_FILE_BYTES {
            self.skipped_large += 1;
            return true;
        }
        // Binary files: skip by NUL sniff, like grep -I.
        let Ok(content) = std::fs::read(path) else {
            return true;
        };
        if content.is_empty() || content.contains(&0u8) {
            return true;
        }
        // Lossy rather than skip: rg searches raw bytes, and one invalid
        // sequence must not hide every other line of the file.
        let text = String::from_utf8_lossy(&content);
        let hit = if self.options.multiline {
            self.multiline(&text, rel)
        } else {
            self.lines(&text, rel)
        };
        if hit {
            self.matched_files += 1;
        }
        !self.truncated
    }

    fn lines(&mut self, text: &str, rel: &str) -> bool {
        let lines: Vec<&str> = text.lines().collect();
        if lines.is_empty() {
            return false;
        }
        let hits: Vec<usize> = lines
            .iter()
            .enumerate()
            .filter(|(_, line)| self.re.is_match(line))
            .map(|(i, _)| i)
            .take(MAX_MATCHES_PER_FILE)
            .collect();
        if hits.is_empty() {
            return false;
        }
        self.matches += hits.len();
        match self.options.output {
            GrepOutput::Files => {
                self.entry(rel);
            }
            GrepOutput::Count => {
                self.entry(&format!("{rel}: {}", hits.len()));
            }
            GrepOutput::Content => {
                let mut next = 0usize;
                'hits: for &i in &hits {
                    // `-o` prints the matched parts only, one per line.
                    if self.options.only_matching {
                        let prefix = self.prefix(rel, i + 1);
                        let found: Vec<&str> = self
                            .re
                            .find_iter(lines[i])
                            .take(MAX_MATCHES_PER_FILE)
                            .map(|m| m.as_str())
                            .collect();
                        for m in found {
                            if !self.entry(&format!("{prefix}{}", clip(m))) {
                                break 'hits;
                            }
                        }
                        continue;
                    }
                    let start = i.saturating_sub(self.options.before);
                    let end = i.saturating_add(self.options.after).min(lines.len() - 1);
                    // `:` marks a match line, `-` a context line, as rg does.
                    for j in start.max(next)..=end {
                        // A line emitted as another match's context can still
                        // be a match itself: mark it by membership, not by the
                        // hit currently being expanded.
                        let sep = if hits.binary_search(&j).is_ok() {
                            ':'
                        } else {
                            '-'
                        };
                        let line = if self.options.line_numbers {
                            format!("{rel}:{}{sep} {}", j + 1, clip(lines[j]))
                        } else {
                            format!("{rel}{sep} {}", clip(lines[j]))
                        };
                        if !self.entry(&line) {
                            break 'hits;
                        }
                    }
                    next = next.max(end + 1);
                }
            }
        }
        true
    }

    fn multiline(&mut self, text: &str, rel: &str) -> bool {
        let starts = line_starts(text);
        let lines: Vec<&str> = text.lines().collect();
        if lines.is_empty() {
            return false;
        }
        let last = lines.len() - 1;
        let found: Vec<(usize, usize, &str)> = self
            .re
            .find_iter(text)
            .take(MAX_MATCHES_PER_FILE)
            // A match that ends exactly at the file's final newline maps to a
            // line that does not exist; clamp it onto the last real line.
            .map(|m| {
                let start = line_index(&starts, m.start()).min(last);
                let end = line_index(&starts, m.end().saturating_sub(1).max(m.start())).min(last);
                (start, end, m.as_str())
            })
            .collect();
        if found.is_empty() {
            return false;
        }
        self.matches += found.len();
        match self.options.output {
            GrepOutput::Files => {
                self.entry(rel);
            }
            GrepOutput::Count => {
                self.entry(&format!("{rel}: {}", found.len()));
            }
            GrepOutput::Content => {
                if self.options.only_matching {
                    for (start, _, m) in &found {
                        let prefix = self.prefix(rel, start + 1);
                        if !self.entry(&format!("{prefix}{}", clip(m))) {
                            break;
                        }
                    }
                } else {
                    // Every line covered by any match, computed once: asking
                    // per line turns a page into O(matches × lines).
                    let mut is_match = vec![false; lines.len()];
                    for (start, end, _) in &found {
                        for flag in &mut is_match[*start..=*end] {
                            *flag = true;
                        }
                    }
                    let mut next = 0usize;
                    'matches: for (start, end, _) in &found {
                        let from = start.saturating_sub(self.options.before);
                        let to = end.saturating_add(self.options.after).min(last);
                        for j in from.max(next)..=to {
                            let sep = if is_match[j] { ':' } else { '-' };
                            let line = if self.options.line_numbers {
                                format!("{rel}:{}{sep} {}", j + 1, clip(lines[j]))
                            } else {
                                format!("{rel}{sep} {}", clip(lines[j]))
                            };
                            if !self.entry(&line) {
                                break 'matches;
                            }
                        }
                        next = next.max(to + 1);
                    }
                }
            }
        }
        true
    }

    fn prefix(&self, rel: &str, line: usize) -> String {
        if self.options.line_numbers {
            format!("{rel}:{line}: ")
        } else {
            format!("{rel}:")
        }
    }

    /// The page's closing note: how much was scanned, whether the page ended
    /// early, and the offset that continues it.
    fn summary(&self, pattern: &str) -> String {
        let mut out = String::new();
        if self.matched_files == 0 {
            let _ = writeln!(out, "(no matches for {pattern})");
        } else if self.truncated {
            // Paging is only usable if the next call can name where this one
            // stopped.
            let _ = writeln!(
                out,
                "…(truncated: {} rows on this page; next offset is {}; narrow the scope with path, glob, type or head_limit)",
                self.emitted,
                self.skipped + self.emitted
            );
        } else if self.out.is_empty() {
            let _ = writeln!(
                out,
                "(offset {} skipped all {})",
                self.options.offset,
                plural(self.skipped, "result")
            );
        } else if self.options.output == GrepOutput::Files {
            if self.options.offset == 0 {
                let _ = writeln!(out, "({})", plural(self.emitted, "file"));
            } else {
                let _ = writeln!(
                    out,
                    "({} on this page; {} in total)",
                    plural(self.emitted, "file"),
                    self.matched_files
                );
            }
        } else if self.options.offset == 0 {
            let _ = writeln!(
                out,
                "({} in {})",
                plural(self.matches, "match"),
                plural(self.matched_files, "file")
            );
        } else {
            let _ = writeln!(
                out,
                "({} on this page; {} in {} in total)",
                plural(self.emitted, "row"),
                plural(self.matches, "match"),
                plural(self.matched_files, "file")
            );
        }
        if self.skipped_large > 0 {
            let _ = writeln!(
                out,
                "(skipped {} larger than {} MB)",
                plural(self.skipped_large, "file"),
                MAX_FILE_BYTES / (1024 * 1024)
            );
        }
        out
    }
}

/// Byte offset of each line start; multiline matches are mapped back to lines
/// with it.
fn line_starts(text: &str) -> Vec<usize> {
    let mut starts = vec![0];
    for (i, byte) in text.bytes().enumerate() {
        if byte == b'\n' {
            starts.push(i + 1);
        }
    }
    starts
}

fn line_index(starts: &[usize], pos: usize) -> usize {
    match starts.partition_point(|&start| start <= pos) {
        0 => 0,
        n => n - 1,
    }
}

fn grep_sync(root: &Path, pattern: &str, options: &GrepOptions) -> Result<String, String> {
    let re = regex::RegexBuilder::new(pattern)
        .case_insensitive(options.ignore_case)
        // rg's anchors are line-oriented; the whole-file mode keeps that while
        // letting `.` cross newlines.
        .multi_line(true)
        .dot_matches_new_line(options.multiline)
        .size_limit(4 << 20)
        .build()
        .map_err(|e| {
            format!("invalid regex: {e} (ripgrep syntax: escape literal braces and parentheses)")
        })?;
    let include = match options.include.as_deref() {
        Some(g) if !g.is_empty() => Some(
            globset::GlobBuilder::new(&super::any_depth(g))
                // Same glob model as Glob: `*.rs` matches at any depth, while
                // `src/*.rs` stays one level deep.
                .literal_separator(true)
                .build()
                .map_err(|e| format!("invalid include glob: {}", e))?
                .compile_matcher(),
        ),
        _ => None,
    };
    let types = match options.file_type.as_deref() {
        Some(name) if !name.is_empty() => {
            let mut builder = ignore::types::TypesBuilder::new();
            builder.add_defaults();
            builder.select(name);
            Some(
                builder
                    .build()
                    .map_err(|e| format!("invalid type {name}: {e}"))?,
            )
        }
        _ => None,
    };
    let mut run = GrepRun {
        re: &re,
        options,
        include,
        types,
        cap: options.cap(),
        out: String::new(),
        matched_files: 0,
        matches: 0,
        emitted: 0,
        skipped: 0,
        skipped_large: 0,
        truncated: false,
    };
    if root.is_file() {
        // CC's `path` takes a file as well as a directory; the model's own
        // spelling is the label it prints.
        let label = options.label.clone().unwrap_or_else(|| {
            root.file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| root.display().to_string())
        });
        run.file(root, &label, true);
    } else if !root.is_dir() {
        return Err(format!("no such file or directory: {}", root.display()));
    } else {
        // Every page walks in path order: offset is a cursor into the result,
        // so the filesystem's readdir order (which also changes under edits)
        // cannot decide what page two sees.
        let mut files: Vec<(PathBuf, String)> =
            crate::code::project::walk_for_agent(root.to_path_buf())
                .filter_map(|entry| {
                    let path = entry.ok()?;
                    if !path.is_file() {
                        return None;
                    }
                    let rel = path.strip_prefix(root).ok()?.to_string_lossy().to_string();
                    Some((path, rel))
                })
                .collect();
        files.sort_by(|a, b| a.1.cmp(&b.1));
        for (path, rel) in files {
            if !run.file(&path, &rel, false) {
                break;
            }
        }
    }
    run.out.push_str(&run.summary(pattern));
    Ok(run.out)
}

/// One output line per match, clipped to keep wide minified lines from
/// dominating the result.
fn clip(line: &str) -> String {
    let t = line.trim_end();
    if t.len() <= MAX_LINE_BYTES {
        t.to_string()
    } else {
        let mut cut = MAX_LINE_BYTES;
        while !t.is_char_boundary(cut) {
            cut += 1;
        }
        format!("{}…", &t[..cut])
    }
}
