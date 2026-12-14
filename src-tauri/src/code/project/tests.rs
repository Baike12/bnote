//! Project unit tests.

use super::delta::*;
use super::files::*;
use super::resolve::*;
use super::scan::*;
use super::*;

fn tmpdir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("bnote-code-{}-{}", name, std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn resolve_rejects_parent_escape() {
    let root = tmpdir("escape");
    std::fs::write(root.join("a.txt"), "x").unwrap();
    let err = resolve_in(&root, "../a.txt").unwrap_err();
    assert!(
        err.contains("FORBIDDEN") || err.contains("PATH_INVALID"),
        "got {}",
        err
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn resolve_rejects_absolute_path() {
    let root = tmpdir("abs");
    assert!(resolve_in(&root, "/etc/passwd").is_err());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn target_keeps_relative_paths_inside_the_project() {
    let root = tmpdir("target-in");
    std::fs::write(root.join("a.txt"), "x").unwrap();
    let t = resolve_target(&root, "a.txt").unwrap();
    assert!(!t.external);
    assert!(t.abs.ends_with("a.txt"));
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn target_accepts_an_absolute_path_outside_the_root() {
    let root = tmpdir("target-out-root");
    let outside = tmpdir("target-out-file");
    std::fs::write(outside.join("url.d.ts"), "declare class URL {}").unwrap();
    let p = outside.join("url.d.ts");
    let t = resolve_target(&root, p.to_str().unwrap()).unwrap();
    assert!(t.external, "a file outside the root is read-only");
    assert!(t.abs.ends_with("url.d.ts"));
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&outside);
}

#[test]
fn target_treats_an_absolute_path_inside_the_root_as_internal() {
    let root = tmpdir("target-abs-in");
    std::fs::write(root.join("a.txt"), "x").unwrap();
    let abs = root.join("a.txt").canonicalize().unwrap();
    let t = resolve_target(&root, abs.to_str().unwrap()).unwrap();
    assert!(!t.external);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn target_still_rejects_parent_escape() {
    let root = tmpdir("target-escape");
    assert!(resolve_target(&root, "../a.txt").is_err());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn target_rejects_a_missing_absolute_path() {
    let root = tmpdir("target-missing");
    let missing = root.join("not-there.d.ts");
    assert!(resolve_target(&root, missing.to_str().unwrap()).is_err());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn resolve_accepts_inner_path_and_missing_file() {
    let root = tmpdir("inner");
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/a.rs"), "fn main(){}").unwrap();
    let p = resolve_in(&root, "src/a.rs").unwrap();
    assert!(p.ends_with("src/a.rs"));
    // A file that does not exist yet (a new one) must be resolvable too.
    let p = resolve_in(&root, "src/new.rs").unwrap();
    assert!(p.ends_with("src/new.rs"));
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn resolve_rejects_symlink_pointing_outside_root() {
    let root = tmpdir("symlink");
    let outside = tmpdir("symlink-outside");
    std::fs::write(outside.join("secret.txt"), "s3cret").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
    let err = resolve_in(&root, "link/secret.txt").unwrap_err();
    assert!(err.contains("FORBIDDEN"), "got {}", err);
    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&outside);
}

#[test]
fn scan_lists_files_and_dirs_relative_to_root() {
    let root = tmpdir("scan");
    std::fs::create_dir_all(root.join("src/deep")).unwrap();
    std::fs::write(root.join("src/a.rs"), "fn a(){}").unwrap();
    std::fs::write(root.join("src/deep/b.rs"), "fn b(){}").unwrap();
    std::fs::write(root.join("README.md"), "hi").unwrap();
    let tree = scan(&root);
    let paths: Vec<&str> = tree.entries.iter().map(|e| e.path.as_str()).collect();
    assert!(paths.contains(&"src/a.rs"), "{:?}", paths);
    assert!(paths.contains(&"src/deep/b.rs"), "{:?}", paths);
    assert!(paths.contains(&"README.md"), "{:?}", paths);
    assert!(paths.contains(&"src"), "{:?}", paths);
    assert!(!tree.truncated);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn scan_root_reads_only_the_root_level() {
    let root = tmpdir("scan-root");
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::create_dir_all(root.join("src/deep")).unwrap();
    std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
    std::fs::write(root.join(".gitignore"), "node_modules/\n").unwrap();
    std::fs::write(root.join("src/a.rs"), "fn a(){}").unwrap();
    std::fs::write(root.join("src/deep/b.rs"), "fn b(){}").unwrap();
    std::fs::write(root.join("README.md"), "hi").unwrap();
    std::fs::write(root.join("node_modules/pkg/index.js"), "x").unwrap();

    let tree = scan_root(&root);
    let paths: Vec<&str> = tree.entries.iter().map(|e| e.path.as_str()).collect();
    assert!(paths.contains(&"src"), "{:?}", paths);
    assert!(paths.contains(&"README.md"), "{:?}", paths);
    assert!(paths.contains(&".gitignore"), "{:?}", paths);
    // An ignore-hidden directory is a lazy row immediately, exactly as it is
    // in the full scan.
    let modules = tree
        .entries
        .iter()
        .find(|e| e.path == "node_modules")
        .unwrap();
    assert!(modules.is_dir && modules.lazy, "{:?}", modules);
    // Nothing below the root level is read.
    assert!(!paths.contains(&"src/a.rs"), "{:?}", paths);
    assert!(!paths.contains(&"src/deep/b.rs"), "{:?}", paths);
    assert!(!paths.contains(&"node_modules/pkg/index.js"), "{:?}", paths);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn merge_trees_keeps_lazy_children_and_prefers_the_scanned_entries() {
    let entry = |path: &str, size: u64| CodeEntry {
        path: path.to_string(),
        name: path.rsplit('/').next().unwrap().to_string(),
        is_dir: false,
        size,
        lazy: false,
    };
    let base = CodeTree {
        entries: vec![entry("a.txt", 1), entry("node_modules/pkg.js", 5)],
        truncated: false,
        ignored: HashSet::from(["node_modules".to_string()]),
    };
    let scanned = CodeTree {
        entries: vec![entry("a.txt", 2), entry("b.txt", 7)],
        truncated: true,
        ignored: HashSet::new(),
    };
    let merged = merge_trees(&base, scanned);
    let paths: Vec<&str> = merged.entries.iter().map(|e| e.path.as_str()).collect();
    assert!(paths.contains(&"a.txt"), "{:?}", paths);
    assert!(paths.contains(&"b.txt"), "{:?}", paths);
    // The level the user expanded before the scan landed survives the merge.
    assert!(paths.contains(&"node_modules/pkg.js"), "{:?}", paths);
    let a = merged.entries.iter().find(|e| e.path == "a.txt").unwrap();
    assert_eq!(a.size, 2, "the scanned entry wins");
    assert!(merged.truncated);
    assert!(merged.ignored.contains("node_modules"));
}

#[test]
fn scan_shows_the_whole_folder_but_searches_only_the_project() {
    let root = tmpdir("ignore");
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::create_dir_all(root.join(".venv/lib")).unwrap();
    std::fs::create_dir_all(root.join("node_modules")).unwrap();
    std::fs::write(root.join(".git/config"), "x").unwrap();
    std::fs::write(root.join(".gitignore"), ".venv/\nnode_modules/\n").unwrap();
    std::fs::write(root.join(".venv/lib/needle.py"), "needle = 1").unwrap();
    std::fs::write(root.join("node_modules/pkg.js"), "needle").unwrap();
    std::fs::write(root.join("keep.js"), "needle").unwrap();
    let mut tree = scan(&root);
    let paths: Vec<&str> = tree.entries.iter().map(|e| e.path.as_str()).collect();

    // The ignored directories stay visible as rows — a `.venv` that stays
    // invisible reads as "the app cannot see my project" — but one level
    // only: walking them was 99% of a project open.
    assert!(paths.contains(&".gitignore"), "{:?}", paths);
    assert!(paths.contains(&".venv"), "{:?}", paths);
    assert!(paths.contains(&"node_modules"), "{:?}", paths);
    assert!(paths.contains(&"keep.js"), "{:?}", paths);
    assert!(!paths.contains(&".venv/lib/needle.py"), "{:?}", paths);
    assert!(!paths.contains(&"node_modules/pkg.js"), "{:?}", paths);
    // The one exception: `.git` is the repository's internals, not content.
    assert!(!paths.iter().any(|p| p.starts_with(".git/")), "{:?}", paths);
    let venv = tree.entries.iter().find(|e| e.path == ".venv").unwrap();
    assert!(venv.is_dir && venv.lazy, "{:?}", venv);

    // Expanding the stub reads exactly that level.
    let children = read_dir_entries(&root, "node_modules").unwrap();
    let added = merge_dir_entries(&mut tree, "node_modules", children);
    assert_eq!(added.len(), 1, "{:?}", added);
    assert_eq!(added[0].path, "node_modules/pkg.js");
    assert!(!added[0].lazy);
    // Still one read: the level is not fetched twice.
    let again = read_dir_entries(&root, "node_modules").unwrap();
    assert!(merge_dir_entries(&mut tree, "node_modules", again).is_empty());

    // Shown but not searchable: vendored files must not answer a search.
    let searchable: Vec<&str> = tree.searchable().map(|e| e.path.as_str()).collect();
    assert!(searchable.contains(&"keep.js"), "{:?}", searchable);
    assert!(searchable.contains(&".gitignore"), "{:?}", searchable);
    assert!(
        !searchable.iter().any(|p| p.starts_with(".venv/")),
        "{:?}",
        searchable
    );
    assert!(
        !searchable.iter().any(|p| p.starts_with("node_modules/")),
        "{:?}",
        searchable
    );

    let hits = search_contents(&root, &tree, "needle", 10);
    assert_eq!(hits.len(), 1, "{:?}", hits);
    assert_eq!(hits[0].path, "keep.js");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn read_text_detects_binary() {
    let root = tmpdir("bin");
    let p = root.join("b.bin");
    std::fs::write(&p, [0u8, 1, 2, 3]).unwrap();
    let (text, binary, size) = read_text(&p).unwrap();
    assert!(binary);
    assert_eq!(text, "");
    assert_eq!(size, 4);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn read_text_treats_image_extension_as_binary_even_if_utf8() {
    // A "png whose first 8 KiB hold no NUL": content sniffing would treat
    // it as text and the first save would corrupt the image. A suffix in
    // the known-binary table must take the binary path.
    let root = tmpdir("imgext");
    let p = root.join("fake.png");
    std::fs::write(&p, b"plain utf8 text, no nul").unwrap();
    let (text, binary, size) = read_text(&p).unwrap();
    assert!(binary);
    assert_eq!(text, "");
    assert_eq!(size, 23);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn search_finds_case_insensitive_matches() {
    let root = tmpdir("search");
    std::fs::write(root.join("a.ts"), "const Foo = 1;\nfoo()\n").unwrap();
    let tree = scan(&root);
    let hits = search_contents(&root, &tree, "FOO", 10);
    assert_eq!(hits.len(), 2, "{:?}", hits);
    assert_eq!(hits[0].path, "a.ts");
    assert_eq!(hits[0].line, 0);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_file_created_outside_the_app_shows_up_as_a_delta() {
    // The agent's Write and a shell command land here: the tree has to
    // follow the disk without a manual rescan.
    let root = tmpdir("delta-add");
    std::fs::write(root.join("a.ts"), "x").unwrap();
    let mut tree = scan(&root);
    assert!(tree.entries.iter().all(|e| e.path != "b.md"));

    std::fs::write(root.join("b.md"), "hello").unwrap();
    let delta = apply_changes(&mut tree, &root, &[root.join("b.md")]).unwrap();
    assert_eq!(delta.root, root.to_string_lossy());
    assert_eq!(delta.added.len(), 1);
    assert_eq!(delta.added[0].path, "b.md");
    assert_eq!(delta.added[0].size, 5);
    assert!(!delta.added[0].is_dir);
    assert!(tree.entries.iter().any(|e| e.path == "b.md"));
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_new_directory_arrives_with_the_files_already_inside() {
    // The watcher coalesces events: a directory checked out with its files
    // may report only the directory, so the subtree is scanned with it.
    let root = tmpdir("delta-dir");
    let mut tree = scan(&root);
    std::fs::create_dir_all(root.join("docs/assets")).unwrap();
    std::fs::write(root.join("docs/assets/flow.html"), "<p/>").unwrap();

    let delta = apply_changes(&mut tree, &root, &[root.join("docs")]).unwrap();
    let added: Vec<&str> = delta.added.iter().map(|e| e.path.as_str()).collect();
    assert!(added.contains(&"docs"), "{:?}", added);
    assert!(added.contains(&"docs/assets"), "{:?}", added);
    assert!(added.contains(&"docs/assets/flow.html"), "{:?}", added);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_new_ignored_directory_arrives_as_a_lazy_stub() {
    // `npm install` while the app is open: the watcher reports the
    // directory, and the .gitignore (already on disk) hides it. The row
    // must not walk the new subtree — that is the cost lazy stubs remove.
    let root = tmpdir("delta-ignored-dir");
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::write(root.join(".gitignore"), "node_modules/\n").unwrap();
    let mut tree = scan(&root);
    std::fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
    std::fs::write(root.join("node_modules/pkg/index.js"), "x").unwrap();

    let delta = apply_changes(&mut tree, &root, &[root.join("node_modules")]).unwrap();
    let added: Vec<&CodeEntry> = delta.added.iter().collect();
    let dir = added
        .iter()
        .find(|e| e.path == "node_modules")
        .expect("the directory row");
    assert!(dir.lazy && dir.is_dir, "{:?}", dir);
    let stub = added
        .iter()
        .find(|e| e.path == "node_modules/pkg")
        .expect("one stub level");
    assert!(stub.lazy, "{:?}", stub);
    assert!(
        !tree.entries.iter().any(|e| e.path.ends_with("index.js")),
        "the hidden subtree is not walked"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn deleting_a_directory_drops_its_subtree() {
    let root = tmpdir("delta-remove");
    std::fs::create_dir_all(root.join("src/deep")).unwrap();
    std::fs::write(root.join("src/deep/a.ts"), "x").unwrap();
    std::fs::write(root.join("keep.ts"), "x").unwrap();
    let mut tree = scan(&root);
    assert!(tree.entries.iter().any(|e| e.path == "src/deep/a.ts"));

    std::fs::remove_dir_all(root.join("src")).unwrap();
    let delta = apply_changes(&mut tree, &root, &[root.join("src")]).unwrap();
    assert_eq!(delta.removed, vec!["src".to_string()]);
    assert!(tree.entries.iter().all(|e| e.path != "src/deep/a.ts"));
    assert!(tree.entries.iter().any(|e| e.path == "keep.ts"));
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_known_directory_event_adds_nothing() {
    // Writing a child moves the parent's mtime, so the parent arrives as
    // its own event on every flush; it must not re-enter the tree.
    let root = tmpdir("delta-known-dir");
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/a.ts"), "x").unwrap();
    let mut tree = scan(&root);
    let delta = apply_changes(&mut tree, &root, &[root.join("src")]).unwrap();
    assert!(delta.added.is_empty() && delta.removed.is_empty());
    assert_eq!(tree.entries.iter().filter(|e| e.path == "src").count(), 1);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn rewriting_a_known_file_reports_it_as_changed() {
    // The tree looks the same (the name did not move), but the bytes did:
    // the web preview reloads the page it shows from this signal.
    let root = tmpdir("delta-changed");
    std::fs::create_dir_all(root.join("reports")).unwrap();
    std::fs::write(root.join("reports/r.html"), "<p>1</p>").unwrap();
    let mut tree = scan(&root);
    std::fs::write(root.join("reports/r.html"), "<p>a much longer body</p>").unwrap();
    let delta = apply_changes(&mut tree, &root, &[root.join("reports/r.html")]).unwrap();
    assert_eq!(delta.changed, vec!["reports/r.html".to_string()]);
    assert!(delta.added.is_empty() && delta.removed.is_empty());
    assert!(!delta.reset);
    // The same path twice in one flush is one change.
    let delta = apply_changes(
        &mut tree,
        &root,
        &[root.join("reports/r.html"), root.join("reports/r.html")],
    )
    .unwrap();
    assert_eq!(delta.changed.len(), 1);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_gitignore_change_asks_for_a_rescan() {
    let root = tmpdir("delta-ignore");
    let mut tree = scan(&root);
    std::fs::write(root.join(".gitignore"), "build/\n").unwrap();
    let delta = apply_changes(&mut tree, &root, &[root.join(".gitignore")]).unwrap();
    assert!(delta.reset);
    assert!(delta.added.is_empty() && delta.removed.is_empty());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn git_and_ds_store_paths_are_not_tree_changes() {
    let root = tmpdir("delta-noop");
    let mut tree = scan(&root);
    let paths = [
        root.join(".git").join("index"),
        root.join(".git").join("refs").join("heads").join("main"),
        root.join(".DS_Store"),
        // Outside the root: a stale event from the previous project.
        PathBuf::from("/somewhere/else/file.ts"),
    ];
    assert!(apply_changes(&mut tree, &root, &paths).is_none());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_replayed_delta_adds_nothing_twice() {
    // Events can arrive after a full rescan already contains the file.
    let root = tmpdir("delta-idempotent");
    std::fs::write(root.join("a.ts"), "x").unwrap();
    let mut tree = scan(&root);
    let path = root.join("a.ts");
    let delta = apply_changes(&mut tree, &root, &[path.clone()]).unwrap();
    assert!(delta.added.is_empty() && delta.removed.is_empty());
    assert_eq!(tree.entries.iter().filter(|e| e.path == "a.ts").count(), 1);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_new_file_under_an_ignored_directory_stays_out_of_search() {
    let root = tmpdir("delta-ignored");
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::write(root.join(".gitignore"), "build/\n").unwrap();
    std::fs::create_dir_all(root.join("build")).unwrap();
    std::fs::write(root.join("build/old.log"), "x").unwrap();
    let mut tree = scan(&root);
    assert!(tree.ignored.contains("build"));

    std::fs::write(root.join("build/new.log"), "y").unwrap();
    let delta = apply_changes(&mut tree, &root, &[root.join("build/new.log")]).unwrap();
    assert_eq!(delta.added.len(), 1);
    assert!(tree.ignored.contains("build/new.log"));
    assert!(tree.searchable().all(|e| e.path != "build/new.log"));
    let _ = std::fs::remove_dir_all(&root);
}
