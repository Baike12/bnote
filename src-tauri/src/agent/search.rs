//! glob / grep / ls: the coding agent's code-finding tools.
//!
//! All three walk with the `ignore` crate so `.gitignore` is respected —
//! without that, a listing in a project with `node_modules` drowns the model
//! in vendored files. The walker also never follows symlinks: a pnpm workspace
//! links `node_modules/<pkg>` back into `packages/`, and following one such
//! link turns a 4 GB tree into millions of paths. Output is capped: a tool
//! result that fills the context window is worse than a truncated one.

use std::fmt::Write as _;
use std::path::{Path, PathBuf};

/// Hard caps shared by both tools.
const MAX_ENTRIES: usize = 500;
/// Grep's default emitted-line budget (CC's `head_limit`). The model raises it
/// explicitly or narrows with `path` / `glob`; silence never means unbounded.
const DEFAULT_HEAD_LIMIT: usize = 250;
const MAX_GREP_BYTES: usize = 60_000;
const MAX_LINE_BYTES: usize = 300;

/// What a Grep call asks for beyond the pattern: the subset of `rg` flags the
/// model actually uses. A content search is the default.
#[derive(Debug, Clone, Default)]
pub struct GrepOptions {
    /// File filter, matched against the path relative to the search root.
    pub include: Option<String>,
    pub output: GrepOutput,
    /// Lines of context before and after each match (content mode only).
    pub context: usize,
    pub ignore_case: bool,
    /// Emitted-entry cap; `None` is [`DEFAULT_HEAD_LIMIT`], `Some(0)` lifts it.
    pub head_limit: Option<usize>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum GrepOutput {
    #[default]
    Content,
    Files,
    Count,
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

/// Lists files matching a glob pattern under `root` (relative paths, sorted).
pub async fn glob(root: &Path, pattern: &str) -> Result<String, String> {
    let root = root.to_path_buf();
    let pattern = pattern.to_string();
    tokio::task::spawn_blocking(move || glob_sync(&root, &pattern))
        .await
        .map_err(|e| format!("join failed: {}", e))?
}

/// A pattern with no slash matches the file name at any depth, as rg and
/// CC's Glob do: `*.rs` must find `src/main.rs`. Without this, the model's
/// first `*.ts` returns nothing and it falls back to a shell `find`.
fn any_depth(pattern: &str) -> String {
    if pattern.contains('/') {
        pattern.to_string()
    } else {
        format!("**/{pattern}")
    }
}

fn glob_sync(root: &Path, pattern: &str) -> Result<String, String> {
    let scoped = any_depth(pattern);
    let matcher = globset::GlobBuilder::new(&scoped)
        .literal_separator(true)
        .build()
        .map_err(|e| format!("invalid glob: {}", e))?
        .compile_matcher();
    let mut files: Vec<PathBuf> = Vec::new();
    let mut truncated = false;
    for entry in crate::code::project::walk_for_agent(root.to_path_buf()) {
        let Ok(path) = entry else { continue };
        if !path.is_file() {
            continue;
        }
        let rel = match path.strip_prefix(root) {
            Ok(r) => r.to_string_lossy().to_string(),
            Err(_) => continue,
        };
        if matcher.is_match(&rel) || matcher.is_match(path.clone()) {
            if files.len() >= MAX_ENTRIES {
                truncated = true;
                break;
            }
            files.push(PathBuf::from(rel));
        }
    }
    files.sort();
    if files.is_empty() {
        return Ok(format!("(no files match {pattern})"));
    }
    let mut out = files
        .iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect::<Vec<_>>();
    if truncated {
        out.push(format!(
            "…(超过 {MAX_ENTRIES} 个,已截断;用更精确的 pattern)"
        ));
    }
    Ok(out.join("\n"))
}

/// Lists the files under `root` (one relative path per line, sorted). It is
/// the unbounded-looking tool made bounded: the same walker as glob (hidden
/// and gitignored entries are skipped, symlinks are never followed) and the
/// same entry cap, so a monorepo lists in one directory pass instead of
/// walking every symlink spelling of its packages.
pub async fn list(root: &Path) -> Result<String, String> {
    let root = root.to_path_buf();
    tokio::task::spawn_blocking(move || list_sync(&root))
        .await
        .map_err(|e| format!("join failed: {}", e))?
}

fn list_sync(root: &Path) -> Result<String, String> {
    if !root.is_dir() {
        return Err(format!("not a directory: {}", root.display()));
    }
    let mut files: Vec<String> = Vec::new();
    let mut truncated = false;
    for entry in crate::code::project::walk_for_agent(root.to_path_buf()) {
        let Ok(path) = entry else { continue };
        if !path.is_file() {
            continue;
        }
        let Ok(rel) = path.strip_prefix(root) else {
            continue;
        };
        if files.len() >= MAX_ENTRIES {
            truncated = true;
            break;
        }
        files.push(rel.to_string_lossy().to_string());
    }
    files.sort();
    if files.is_empty() {
        return Ok(format!("(no files under {})", root.display()));
    }
    let mut out = files.join("\n");
    if truncated {
        out.push_str(&format!(
            "\n…(超过 {MAX_ENTRIES} 个,已截断;用 path 缩小范围或改用 Glob)"
        ));
    }
    Ok(out)
}

/// Greps a regex over the files under `root` (a directory: the caller scopes
/// `path` before calling). `content` returns `path:line: text`, `files`
/// returns matching paths, `count` returns `path: N`. Hidden and gitignored
/// entries are skipped, as `rg` does.
pub async fn grep(root: &Path, pattern: &str, options: GrepOptions) -> Result<String, String> {
    let root = root.to_path_buf();
    let pattern = pattern.to_string();
    tokio::task::spawn_blocking(move || grep_sync(&root, &pattern, &options))
        .await
        .map_err(|e| format!("join failed: {}", e))?
}

fn grep_sync(root: &Path, pattern: &str, options: &GrepOptions) -> Result<String, String> {
    let re = regex::RegexBuilder::new(pattern)
        .case_insensitive(options.ignore_case)
        .size_limit(4 << 20)
        .build()
        .map_err(|e| format!("invalid regex: {}", e))?;
    let include = match options.include.as_deref() {
        Some(g) if !g.is_empty() => Some(
            globset::GlobBuilder::new(g)
                .literal_separator(false)
                .build()
                .map_err(|e| format!("invalid include glob: {}", e))?
                .compile_matcher(),
        ),
        _ => None,
    };
    let cap = options.cap();
    let mut out = String::new();
    let mut matched_files = 0usize;
    let mut matches = 0usize;
    let mut emitted = 0usize;
    let mut truncated = false;
    'files: for entry in crate::code::project::walk_for_agent(root.to_path_buf()) {
        let Ok(path) = entry else { continue };
        if !path.is_file() {
            continue;
        }
        let rel = match path.strip_prefix(root) {
            Ok(r) => r.to_string_lossy().to_string(),
            Err(_) => continue,
        };
        if let Some(inc) = &include {
            if !inc.is_match(&rel) {
                continue;
            }
        }
        // Binary files: skip by NUL sniff on the first chunk, like grep -I.
        let Ok(content) = std::fs::read(&path) else {
            continue;
        };
        if content.is_empty() || content.contains(&0u8) {
            continue;
        }
        let Ok(text) = String::from_utf8(content) else {
            continue;
        };
        let hits: Vec<usize> = text
            .lines()
            .enumerate()
            .filter_map(|(i, line)| re.is_match(line).then_some(i))
            .collect();
        if hits.is_empty() {
            continue;
        }
        match options.output {
            GrepOutput::Files => {
                if cap.is_some_and(|n| emitted >= n) || out.len() > MAX_GREP_BYTES {
                    truncated = true;
                    break 'files;
                }
                matched_files += 1;
                matches += 1;
                out.push_str(&rel);
                out.push('\n');
                emitted += 1;
            }
            GrepOutput::Count => {
                if cap.is_some_and(|n| emitted >= n) || out.len() > MAX_GREP_BYTES {
                    truncated = true;
                    break 'files;
                }
                matched_files += 1;
                matches += hits.len();
                let _ = writeln!(out, "{rel}: {}", hits.len());
                emitted += 1;
            }
            GrepOutput::Content => {
                matched_files += 1;
                matches += hits.len();
                let lines: Vec<&str> = text.lines().collect();
                let mut next = 0usize;
                'hits: for &i in &hits {
                    let start = i.saturating_sub(options.context);
                    let end = (i + options.context).min(lines.len() - 1);
                    // `:` marks a match line, `-` a context line, as rg does.
                    for j in start.max(next)..=end {
                        if cap.is_some_and(|n| emitted >= n) || out.len() > MAX_GREP_BYTES {
                            truncated = true;
                            break 'hits;
                        }
                        // A line emitted as another match's context can still
                        // be a match itself: mark it by membership, not by the
                        // hit currently being expanded.
                        let sep = if hits.binary_search(&j).is_ok() {
                            ':'
                        } else {
                            '-'
                        };
                        let _ = writeln!(out, "{rel}:{}{sep} {}", j + 1, clip(lines[j]));
                        emitted += 1;
                    }
                    next = next.max(end + 1);
                }
            }
        }
    }
    if matches == 0 {
        return Ok(format!("(no matches for {pattern})"));
    }
    if truncated {
        let _ = writeln!(
            out,
            "…(已截断:命中 {} 处 / {} 个文件后停止;用 path、glob 或 head_limit 缩小范围)",
            matches, matched_files
        );
    } else if options.output == GrepOutput::Files {
        let _ = writeln!(out, "({matched_files} 个文件)");
    } else {
        let _ = writeln!(out, "({matches} 处命中,{matched_files} 个文件)");
    }
    Ok(out)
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

#[cfg(test)]
mod tests {
    use super::*;

    fn tree() -> PathBuf {
        // Unique per run: tests execute in parallel and a shared directory is
        // torn down by one test while another is still writing to it.
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir =
            std::env::temp_dir().join(format!("bnote-search-{}-{}", std::process::id(), unique));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src/deep")).unwrap();
        std::fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        std::fs::write(
            dir.join("src/main.rs"),
            "fn main() {\n    let alpha = 1;\n}\n",
        )
        .unwrap();
        std::fs::write(dir.join("src/deep/util.rs"), "pub fn beta() -> u32 { 2 }\n").unwrap();
        std::fs::write(dir.join("README.md"), "# alpha project\n").unwrap();
        std::fs::write(dir.join(".gitignore"), "node_modules/\n").unwrap();
        std::fs::write(dir.join("node_modules/pkg/i.js"), "alpha").unwrap();
        dir
    }

    /// The LS hang: one link into the tree (a pnpm workspace links
    /// `node_modules/<pkg>` back into `packages/`, so following it reaches its
    /// own `node_modules` again) used to multiply every file per symlink
    /// spelling. The walk is now the glob/grep walk: no symlinks, gitignore,
    /// capped.
    #[tokio::test]
    async fn list_is_bounded_and_never_follows_symlinks() {
        let root = tree();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&root, root.join("loop")).unwrap();

        let out = list(&root).await.unwrap();
        assert!(out.contains("src/main.rs"), "{out}");
        assert!(out.contains("README.md"), "{out}");
        assert!(!out.contains("node_modules"), "gitignored: {out}");
        assert!(!out.contains(".gitignore"), "hidden: {out}");
        assert!(!out.contains("loop"), "symlinks are not followed: {out}");
        assert_eq!(out.matches("src/main.rs").count(), 1, "{out}");

        let out = list(&root.join("src")).await.unwrap();
        assert_eq!(out, "deep/util.rs\nmain.rs");

        assert!(list(&root.join("README.md"))
            .await
            .unwrap_err()
            .contains("not a directory"));
    }

    #[tokio::test]
    async fn list_reports_truncation_instead_of_growing_without_bound() {
        let root = tree();
        std::fs::create_dir_all(root.join("many")).unwrap();
        for i in 0..MAX_ENTRIES + 20 {
            std::fs::write(root.join("many").join(format!("f{i:04}.txt")), "").unwrap();
        }
        let out = list(&root).await.unwrap();
        assert!(out.contains("已截断"), "{}", out);
        assert_eq!(
            out.lines().count(),
            MAX_ENTRIES + 1,
            "the cap plus the truncation notice"
        );
    }

    #[tokio::test]
    async fn glob_matches_relative_patterns_and_respects_gitignore() {
        let root = tree();
        let out = glob(&root, "**/*.rs").await.unwrap();
        assert_eq!(out, "src/deep/util.rs\nsrc/main.rs", "{}", out);
        let out = glob(&root, "node_modules/**").await.unwrap();
        // .gitignore hides node_modules from the agent on purpose.
        assert!(out.contains("no files match"), "{}", out);
        let out = glob(&root, "*.{md,rs}").await.unwrap();
        // A slash-free pattern matches at any depth, as rg and CC's Glob do.
        assert!(
            out.contains("README.md")
                && out.contains("src/main.rs")
                && out.contains("src/deep/util.rs"),
            "{}",
            out
        );
    }

    #[tokio::test]
    async fn grep_finds_matches_with_file_line_and_reports_counts() {
        let root = tree();
        let out = grep(&root, "alpha", GrepOptions::default()).await.unwrap();
        assert!(out.contains("src/main.rs:2:"), "{}", out);
        assert!(out.contains("README.md:1:"), "{}", out);
        assert!(!out.contains("node_modules"), "{}", out);
        assert!(out.contains("(2 处命中,2 个文件)"), "{}", out);

        let out = grep(
            &root,
            "beta",
            GrepOptions {
                include: Some("*.rs".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(out.contains("src/deep/util.rs:1:"), "{}", out);

        let out = grep(&root, "nomatch-xyz", GrepOptions::default())
            .await
            .unwrap();
        assert!(out.contains("no matches"), "{}", out);
    }

    #[tokio::test]
    async fn grep_scopes_to_a_subdirectory_and_skips_hidden_entries() {
        let root = tree();
        std::fs::create_dir_all(root.join(".agents/skills")).unwrap();
        std::fs::write(root.join(".agents/skills/x.md"), "alpha\n").unwrap();

        let out = grep(&root.join("src"), "alpha", GrepOptions::default())
            .await
            .unwrap();
        // Paths are relative to the scope the caller passed, not the project.
        assert!(out.contains("main.rs:2:"), "{}", out);
        assert!(!out.contains("README.md"), "outside the scope: {out}");

        let out = grep(&root, "alpha", GrepOptions::default()).await.unwrap();
        assert!(
            !out.contains(".agents"),
            "hidden entries are skipped: {out}"
        );
    }

    #[tokio::test]
    async fn grep_output_modes_context_and_case_insensitivity() {
        let root = tree();
        let files = grep(
            &root,
            "alpha",
            GrepOptions {
                output: GrepOutput::Files,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(
            files.contains("README.md") && files.contains("src/main.rs"),
            "{files}"
        );
        assert!(files.contains("(2 个文件)"), "{files}");
        assert!(
            !files.contains("src/main.rs:"),
            "paths only, no line numbers: {files}"
        );

        let counts = grep(
            &root,
            "alpha",
            GrepOptions {
                output: GrepOutput::Count,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(counts.contains("src/main.rs: 1"), "{}", counts);

        let context = grep(
            &root,
            "let alpha",
            GrepOptions {
                context: 1,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(context.contains("src/main.rs:1- fn main() {"), "{context}");
        assert!(
            context.contains("src/main.rs:2:     let alpha = 1;"),
            "{context}"
        );
        assert!(context.contains("src/main.rs:3- }"), "{context}");

        let insensitive = grep(
            &root,
            "ALPHA",
            GrepOptions {
                ignore_case: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(insensitive.contains("src/main.rs:2:"), "{insensitive}");

        // Two adjacent matches: the second line was already emitted as the
        // first one's context, and must still carry the match marker.
        std::fs::write(root.join("notes.txt"), "alpha one\nalpha two\ntail\n").unwrap();
        let adjacent = grep(
            &root,
            "alpha",
            GrepOptions {
                context: 1,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert!(adjacent.contains("notes.txt:1: alpha one"), "{adjacent}");
        assert!(adjacent.contains("notes.txt:2: alpha two"), "{adjacent}");
        assert!(adjacent.contains("notes.txt:3- tail"), "{adjacent}");
    }

    #[tokio::test]
    async fn grep_head_limit_caps_the_output_and_says_so() {
        let root = tree();
        let out = grep(
            &root,
            "alpha",
            GrepOptions {
                head_limit: Some(1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(out.lines().count(), 2, "one match plus the notice: {out}");
        assert!(out.contains("已截断"), "{out}");
    }

    #[tokio::test]
    async fn invalid_patterns_are_reported_not_panicked() {
        let root = tree();
        assert!(grep(&root, "([", GrepOptions::default())
            .await
            .unwrap_err()
            .contains("invalid regex"));
        assert!(glob(&root, "[[")
            .await
            .unwrap_err()
            .contains("invalid glob"));
    }
}
