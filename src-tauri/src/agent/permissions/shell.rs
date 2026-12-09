//! Shell-command classification for plan mode and the danger prompt.
//!
//! Split from the decision rules: this module answers "what does this
//! command do", the parent answers "what does this tool call mean".
/// Whether a shell command only reads. Plan mode allows these and denies
/// everything else that could change the repository.
///
/// The check is conservative (whitespace-separated segments, every segment
/// must be a reader): a command it does not recognize is denied, the agent
/// can still read files with read_file / grep.
pub(super) fn read_only_command(command: &str) -> bool {
    let command = command.trim();
    if command.is_empty() {
        return true;
    }
    // A pipe / chain is only as safe as its parts.
    for segment in segments(command) {
        let segment = segment.trim();
        if segment.is_empty() {
            continue;
        }
        // `echo x > f` has a reader at its head; the redirection is the write.
        // A `>` inside quotes is data (`git log --format='%h > %s'`), and
        // `2>&1` duplicates a descriptor instead of opening a file.
        if has_unquoted_redirect(segment) {
            return false;
        }
        if !read_only_segment(segment) {
            return false;
        }
    }
    true
}

/// Splits a command into its chain segments. Separators inside quotes are
/// data (`grep 'a|b'`), and the `&` in `2>&1` is part of a redirection rather
/// than a background operator.
fn segments(command: &str) -> Vec<&str> {
    let bytes = command.as_bytes();
    let mut out = Vec::new();
    let mut start = 0usize;
    let mut quote: Option<u8> = None;
    let mut i = 0usize;
    while i < bytes.len() {
        let byte = bytes[i];
        match quote {
            Some(q) => {
                if byte == b'\\' && q == b'"' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if byte == q {
                    quote = None;
                }
            }
            None => match byte {
                b'\'' | b'"' => quote = Some(byte),
                b'\\' => i += 1,
                b'|' | b';' | b'\n' => {
                    out.push(&command[start..i]);
                    start = i + 1;
                }
                b'&' => {
                    let descriptor =
                        (i > 0 && bytes[i - 1] == b'>') || bytes.get(i + 1) == Some(&b'>');
                    if !descriptor {
                        out.push(&command[start..i]);
                        start = i + 1;
                    }
                }
                _ => {}
            },
        }
        i += 1;
    }
    out.push(&command[start..]);
    out
}

/// Whether a segment contains a `>` redirection outside quotes. Byte-wise on
/// purpose: every character inspected is ASCII, and skipping a backslash byte
/// can never split a multi-byte sequence in a way that matters here.
fn has_unquoted_redirect(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    let mut quote: Option<u8> = None;
    let mut i = 0;
    while i < bytes.len() {
        let byte = bytes[i];
        match quote {
            Some(q) => {
                if byte == b'\\' && q == b'"' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if byte == q {
                    quote = None;
                }
            }
            None => match byte {
                b'\\' => i += 1,
                b'\'' | b'"' => quote = Some(byte),
                // `2>&1` / `>&2` duplicate a descriptor; they open no file.
                b'>' if bytes.get(i + 1) != Some(&b'&') => return true,
                _ => {}
            },
        }
        i += 1;
    }
    false
}

fn read_only_segment(segment: &str) -> bool {
    let mut parts = segment.split_whitespace();
    let Some(head) = parts.next() else {
        return true;
    };
    let head = head.trim_start_matches('(').trim();
    const READERS: &[&str] = &[
        "ls", "cat", "head", "tail", "wc", "pwd", "echo", "printf", "stat", "file", "tree", "rg",
        "grep", "find", "fd", "sort", "uniq", "cut", "tr", "diff", "cmp", "sed", "awk", "jq",
        "basename", "dirname", "realpath", "which", "type", "du", "df", "date", "uname", "env",
        "printenv", "cd", "test", "true", "false",
    ];
    if READERS.contains(&head) {
        let rest: Vec<&str> = parts.collect();
        // The in-place and exec forms turn a reader into a writer.
        if head == "sed"
            && rest
                .iter()
                .any(|a| *a == "-i" || a.starts_with("-i") || a.starts_with("--in-place"))
        {
            return false;
        }
        if head == "awk" && rest.iter().any(|a| a.contains("inplace")) {
            return false;
        }
        if head == "find"
            && rest.iter().any(|a| {
                matches!(*a, "-delete" | "-exec" | "-execdir" | "-ok" | "-okdir")
                    || a.starts_with("-exec")
            })
        {
            return false;
        }
        return true;
    }
    if head == "git" {
        let sub = parts.next().unwrap_or_default();
        let rest: Vec<&str> = parts.collect();
        // `git config` without a value only reads; the writing form needs one.
        if sub == "config" {
            return false;
        }
        // branch / tag have a reading form (enumerate refs) and a writing form
        // (create, move, delete, configure). Only listing flags are read; a
        // positional is a new ref unless a listing flag selected the filtered
        // form.
        if sub == "branch" || sub == "tag" {
            return git_refs_read_only(sub == "tag", &rest);
        }
        if sub == "remote" {
            return rest.is_empty()
                || matches!(
                    rest.first().copied(),
                    Some("-v") | Some("show") | Some("get-url")
                );
        }
        return matches!(
            sub,
            "status"
                | "diff"
                | "log"
                | "show"
                | "rev-parse"
                | "ls-files"
                | "describe"
                | "blame"
                | "grep"
        );
    }
    if head == "cargo" {
        // `cargo check` compiles into target/: not a reader.
        return matches!(
            parts.next().unwrap_or_default(),
            "metadata" | "tree" | "search"
        );
    }
    false
}

/// `git branch` / `git tag` in their reading forms. The allowlist is explicit:
/// an unrecognized flag (`--set-upstream-to`, `--edit-description`, `-f`, `-d`)
/// is a write, and a bare positional creates a ref. Value-taking read flags
/// (`--contains`, `--merged`, `--points-at`, `--format`, `--sort`) select the
/// listing form, so the ref or pattern after them is a filter, not a new ref.
fn git_refs_read_only(tag: bool, args: &[&str]) -> bool {
    let mut listing = false;
    for arg in args {
        if *arg == "--" {
            // After `--` every token is a ref filter; only listing has them.
            return listing;
        }
        if let Some(long) = arg.strip_prefix("--") {
            let name = long.split('=').next().unwrap_or(long);
            let allowed = matches!(
                name,
                "list"
                    | "contains"
                    | "no-contains"
                    | "merged"
                    | "no-merged"
                    | "points-at"
                    | "sort"
                    | "format"
                    | "show-current"
                    | "all"
                    | "remotes"
                    | "verbose"
                    | "abbrev"
                    | "ignore-case"
                    | "quiet"
                    | "color"
                    | "no-color"
                    | "column"
                    | "no-column"
                    | "omit-empty"
            );
            if !allowed {
                return false;
            }
            listing |= matches!(
                name,
                "list"
                    | "contains"
                    | "no-contains"
                    | "merged"
                    | "no-merged"
                    | "points-at"
                    | "sort"
                    | "format"
                    | "show-current"
                    | "all"
                    | "remotes"
                    | "verbose"
            );
            continue;
        }
        if let Some(short) = arg.strip_prefix('-') {
            let (short_listing, ok) = git_refs_short_flags(short, tag);
            if !ok {
                return false;
            }
            listing |= short_listing;
            continue;
        }
        // A positional ref/pattern is read only while listing.
        if !listing {
            return false;
        }
    }
    true
}

/// Single-letter ref-query flags. `-a` / `-r` mean "all/remote branches" for
/// `branch` but "annotate/sign" for `tag`, so they are allowed for branch only.
fn git_refs_short_flags(short: &str, tag: bool) -> (bool, bool) {
    if short.is_empty() {
        return (false, false);
    }
    let mut listing = false;
    for ch in short.chars() {
        match ch {
            // -n / -l / -v enumerate (tag's -n also takes a count: -n5).
            'n' | 'l' | 'v' => listing = true,
            'a' | 'r' if !tag => listing = true,
            'i' | 'q' => {}
            c if c.is_ascii_digit() && short.starts_with('n') => {}
            _ => return (false, false),
        }
    }
    (listing, true)
}

/// Recognized destructive shell commands (ZCode's guarded matcher, trimmed to
/// the patterns that lose work): everything else runs without a prompt.
pub(super) fn dangerous_command(command: &str) -> Option<&'static str> {
    let lower = command.to_lowercase();
    let patterns: &[(&str, &str)] = &[
        ("rm -rf", "rm -rf"),
        ("rm -fr", "rm -fr"),
        ("rm -r ", "rm -r"),
        ("git reset --hard", "git reset --hard"),
        ("git push --force", "git push --force"),
        ("git push -f", "git push -f"),
        ("git clean -f", "git clean -f"),
        ("git checkout -- .", "git checkout -- ."),
        ("sudo ", "sudo"),
        ("mkfs", "mkfs"),
        ("dd if=", "dd"),
        ("shutdown", "shutdown"),
        ("reboot", "reboot"),
        ("killall", "killall"),
        ("pkill -9", "pkill -9"),
        ("chmod -r 777", "chmod -R 777"),
        ("chmod -r 777", "chmod -R 777"),
        ("truncate -s 0", "truncate -s 0"),
        ("drop table", "DROP TABLE"),
        ("drop database", "DROP DATABASE"),
        ("/dev/sd", "write to /dev/sdX"),
    ];
    patterns
        .iter()
        .find(|(needle, _)| lower.contains(needle))
        .map(|(_, label)| *label)
}
