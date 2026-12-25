//! The search tools' behavior: gitignore, caps, output modes and paging.

use super::*;

fn tree() -> PathBuf {
    // Unique per run: tests execute in parallel and a shared directory is
    // torn down by one test while another is still writing to it.
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("bnote-search-{}-{}", std::process::id(), unique));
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
    assert!(out.contains("truncated"), "{}", out);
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
    let out = grep(
        &root,
        "alpha",
        GrepOptions {
            output: GrepOutput::Content,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(out.contains("src/main.rs:2:"), "{}", out);
    assert!(out.contains("README.md:1:"), "{}", out);
    assert!(!out.contains("node_modules"), "{}", out);
    assert!(out.contains("(2 matches in 2 files)"), "{}", out);

    let out = grep(
        &root,
        "beta",
        GrepOptions {
            include: Some("*.rs".into()),
            output: GrepOutput::Content,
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

    let out = grep(
        &root.join("src"),
        "alpha",
        GrepOptions {
            output: GrepOutput::Content,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    // Paths are relative to the scope the caller passed, not the project.
    assert!(out.contains("main.rs:2:"), "{}", out);
    assert!(!out.contains("README.md"), "outside the scope: {out}");

    let out = grep(
        &root,
        "alpha",
        GrepOptions {
            output: GrepOutput::Content,
            ..Default::default()
        },
    )
    .await
    .unwrap();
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
    assert!(files.contains("(2 files)"), "{files}");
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
            output: GrepOutput::Content,
            before: 1,
            after: 1,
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
            output: GrepOutput::Content,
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
            output: GrepOutput::Content,
            before: 1,
            after: 1,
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
            output: GrepOutput::Content,
            head_limit: Some(1),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(out.lines().count(), 2, "one match plus the notice: {out}");
    assert!(out.contains("truncated"), "{out}");
}

#[tokio::test]
async fn grep_searches_one_file_and_pages_with_offset() {
    let root = tree();
    let file = root.join("src/main.rs");
    let out = grep(
        &file,
        "fn main",
        GrepOptions {
            output: GrepOutput::Content,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(
        out.contains("main.rs:1:"),
        "a file path is a valid scope: {out}"
    );

    // Offset is a page cursor: paths are sorted first, so skipping one
    // entry deterministically lands on the second file.
    let out = grep(
        &root,
        "alpha",
        GrepOptions {
            output: GrepOutput::Content,
            offset: 1,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(
        !out.contains("README.md:1:"),
        "the first entry is skipped: {out}"
    );
    assert!(out.contains("src/main.rs:2:"), "{out}");
}

#[tokio::test]
async fn grep_filters_by_type_matches_multiline_and_prints_only_the_match() {
    let root = tree();
    std::fs::write(root.join("app.js"), "function outer() {\n  return 1;\n}\n").unwrap();

    let typed = grep(
        &root,
        "function",
        GrepOptions {
            output: GrepOutput::Files,
            file_type: Some("rust".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(
        !typed.contains("app.js"),
        "the js file is filtered out: {typed}"
    );

    let multi = grep(
        &root,
        r"fn main\(\) \{\n    let \w+",
        GrepOptions {
            output: GrepOutput::Content,
            multiline: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(
        multi.contains("src/main.rs:1:"),
        "a cross-line match maps to its start line: {multi}"
    );

    let only = grep(
        &root,
        "alpha",
        GrepOptions {
            output: GrepOutput::Content,
            only_matching: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(only.contains("README.md:1: alpha"), "{only}");
    assert!(
        !only.contains("# alpha"),
        "only the match, not the line: {only}"
    );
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
    let err = grep(
        &root,
        "alpha",
        GrepOptions {
            file_type: Some("nosuchtype".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert!(err.contains("invalid type"), "{err}");
}

#[tokio::test]
async fn grep_pages_in_path_order_across_calls() {
    let root = tree();
    let first = grep(
        &root,
        "alpha",
        GrepOptions {
            output: GrepOutput::Files,
            head_limit: Some(1),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(first.contains("README.md"), "first entry: {first}");
    assert!(!first.contains("src/main.rs"), "page one only: {first}");

    // The second page must continue where the first stopped, in both files
    // and count modes.
    let second = grep(
        &root,
        "alpha",
        GrepOptions {
            output: GrepOutput::Files,
            offset: 1,
            head_limit: Some(1),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(
        second.contains("src/main.rs") && !second.contains("README.md"),
        "the next entry in the same order: {second}"
    );
    assert!(
        second.contains("1 file on this page; 2 in total"),
        "the summary describes the window, not a whole-result count: {second}"
    );

    let counts = grep(
        &root,
        "alpha",
        GrepOptions {
            output: GrepOutput::Count,
            offset: 1,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(
        counts.contains("src/main.rs: 1") && !counts.contains("README.md"),
        "offset applies to count mode too: {counts}"
    );
}

#[tokio::test]
async fn grep_labels_a_single_file_scope_with_the_callers_spelling() {
    let root = tree();
    let out = grep(
        &root.join("README.md"),
        "alpha",
        GrepOptions {
            output: GrepOutput::Content,
            label: Some("docs/readme.md".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert!(out.contains("docs/readme.md:1:"), "{out}");
}
