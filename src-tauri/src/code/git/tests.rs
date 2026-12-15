//! Git unit tests.

use super::changes::*;
use super::worktree::*;

use super::*;

fn tmpdir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("bnote-git-{}-{}", name, std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn git_init(dir: &Path) {
    let run = |args: &[&str]| {
        let ok = Command::new("git")
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "git {:?} failed", args);
    };
    run(&["init", "-q", "."]);
    run(&["config", "user.email", "t@e.st"]);
    run(&["config", "user.name", "t"]);
}

#[test]
fn parses_ordinary_untracked_and_rename_records() {
    // Measured shape: header and records are separated by NUL; the original
    // path of a rename is the segment right after it.
    let raw = b"# branch.oid abc\0# branch.head main\0\
2 RM N... 100644 100644 100644 h1 h2 R100 renamed.txt\0a.txt\0\
? new.txt\0";
    let s = parse_status_v2(raw);
    assert_eq!(s.branch.as_deref(), Some("main"));
    assert_eq!(s.files.len(), 2);
    assert_eq!(s.files[0].path, "renamed.txt");
    assert_eq!(s.files[0].orig_path.as_deref(), Some("a.txt"));
    assert_eq!(s.files[0].index, "R");
    assert_eq!(s.files[0].worktree, "M");
    assert_eq!(s.files[1].path, "new.txt");
    assert_eq!(s.files[1].index, "?");
}

#[test]
fn parses_branch_ab_header() {
    let raw = b"# branch.ab +3 -1\0";
    let s = parse_status_v2(raw);
    assert_eq!(s.ahead, 3);
    assert_eq!(s.behind, 1);
}

#[test]
fn path_with_spaces_is_not_split() {
    let raw = b"1 .M N... 100644 100644 100644 h1 h2 my file name.txt\0";
    let s = parse_status_v2(raw);
    assert_eq!(s.files[0].path, "my file name.txt");
}

#[test]
fn status_of_real_repo_reports_modified_and_untracked() {
    let dir = tmpdir("status");
    git_init(&dir);
    std::fs::write(dir.join("a.txt"), "one\n").unwrap();
    Command::new("git")
        .args(["add", "."])
        .current_dir(&dir)
        .output()
        .unwrap();
    Command::new("git")
        .args(["commit", "-qm", "init"])
        .current_dir(&dir)
        .output()
        .unwrap();
    std::fs::write(dir.join("a.txt"), "two\n").unwrap();
    std::fs::write(dir.join("new.txt"), "x\n").unwrap();

    let st = status(&dir).unwrap();
    assert!(st.is_repo);
    assert_eq!(st.branch.as_deref(), Some("main"));
    let paths: Vec<&str> = st.files.iter().map(|f| f.path.as_str()).collect();
    assert!(paths.contains(&"a.txt"), "{:?}", paths);
    assert!(paths.contains(&"new.txt"), "{:?}", paths);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn diff_of_modified_file_has_hunk() {
    let dir = tmpdir("diff");
    git_init(&dir);
    std::fs::write(dir.join("a.txt"), "one\ntwo\n").unwrap();
    Command::new("git")
        .args(["add", "."])
        .current_dir(&dir)
        .output()
        .unwrap();
    Command::new("git")
        .args(["commit", "-qm", "init"])
        .current_dir(&dir)
        .output()
        .unwrap();
    std::fs::write(dir.join("a.txt"), "one\nTWO\n").unwrap();
    let d = diff(&dir, "a.txt", false).unwrap();
    assert!(d.contains("@@"), "{}", d);
    assert!(d.contains("-two"), "{}", d);
    assert!(d.contains("+TWO"), "{}", d);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn parses_numstat_records_including_binary_and_rename_shapes() {
    // Measured shapes (git 2.x, -z): `added\tremoved\tpath`, `-` for a
    // binary, and for a rename an empty path field followed by old and new.
    let raw = b"2\t1\tf.txt\0-\t-\timage.png\01\t0\t\0g.txt\0h.txt\0";
    let stats = parse_numstat_z(raw);
    assert_eq!(
        stats.get("f.txt").map(|s| (s.added, s.removed)),
        Some((2, 1))
    );
    assert_eq!(
        stats.get("image.png").map(|s| (s.added, s.removed)),
        Some((0, 0)),
        "a binary file reports - for both counts"
    );
    // Both sides of the rename resolve to the same counts.
    assert_eq!(stats.get("h.txt").map(|s| s.added), Some(1));
    assert_eq!(stats.get("g.txt").map(|s| s.added), Some(1));
}

#[test]
fn status_carries_worktree_staged_and_untracked_line_counts() {
    let dir = tmpdir("numstat-status");
    git_init(&dir);
    std::fs::write(dir.join("a.txt"), "one\ntwo\n").unwrap();
    std::fs::write(dir.join("s.txt"), "x\n").unwrap();
    Command::new("git")
        .args(["add", "."])
        .current_dir(&dir)
        .output()
        .unwrap();
    Command::new("git")
        .args(["commit", "-qm", "init"])
        .current_dir(&dir)
        .output()
        .unwrap();
    // Worktree change: one line replaced, one added.
    std::fs::write(dir.join("a.txt"), "one\nTWO\nthree\n").unwrap();
    // Staged addition.
    std::fs::write(dir.join("s.txt"), "x\ny\n").unwrap();
    Command::new("git")
        .args(["add", "s.txt"])
        .current_dir(&dir)
        .output()
        .unwrap();
    // Untracked: its own line count is the added count.
    std::fs::write(dir.join("fresh.txt"), "brand new\nfile\n").unwrap();

    let st = status(&dir).unwrap();
    let find = |path: &str| st.files.iter().find(|f| f.path == path).unwrap();
    let a = find("a.txt");
    assert_eq!((a.added, a.removed), (2, 1), "worktree vs index");
    let s = find("s.txt");
    assert_eq!((s.staged_added, s.staged_removed), (1, 0), "index vs HEAD");
    let fresh = find("fresh.txt");
    assert_eq!(
        (fresh.added, fresh.removed),
        (2, 0),
        "untracked counts its lines"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn diff_of_untracked_file_shows_it_as_added() {
    let dir = tmpdir("diff-untracked");
    git_init(&dir);
    std::fs::write(dir.join("a.txt"), "one\n").unwrap();
    Command::new("git")
        .args(["add", "."])
        .current_dir(&dir)
        .output()
        .unwrap();
    Command::new("git")
        .args(["commit", "-qm", "init"])
        .current_dir(&dir)
        .output()
        .unwrap();
    std::fs::write(dir.join("fresh.txt"), "brand new\n").unwrap();
    let d = diff(&dir, "fresh.txt", false).unwrap();
    assert!(d.contains("+brand new"), "{}", d);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Parses the measured porcelain shape: `worktree` lines start entries,
/// `branch`/`detached` are attributes, `HEAD`/`bare` are ignorable.
#[test]
fn parses_worktree_porcelain() {
    let raw = b"worktree /repos/demo\n\
                HEAD 1111111\n\
                branch refs/heads/main\n\n\
                worktree /repos/worktrees/demo/fix-auth\n\
                HEAD 2222222\n\
                branch refs/heads/fix-auth\n\n\
                worktree /tmp/peek\n\
                HEAD 3333333\n\
                detached\n";
    let list = parse_worktrees(raw);
    assert_eq!(list.len(), 3);
    assert_eq!(list[0].path, "/repos/demo");
    assert_eq!(list[0].name, "demo");
    assert_eq!(list[0].branch.as_deref(), Some("main"));
    assert!(!list[0].is_detached);
    assert_eq!(list[1].branch.as_deref(), Some("fix-auth"));
    assert!(list[2].branch.is_none());
    assert!(list[2].is_detached);
}

/// The full worktree round trip on a real repository: create from HEAD,
/// list with the main flag, anchor at the main repo, remove.
#[test]
fn worktree_add_list_remove_round_trip() {
    // Canonicalized: git prints resolved paths (`/private/var/...`), so the
    // path comparisons below must run on the same spelling.
    let dir = std::fs::canonicalize(tmpdir("worktree")).unwrap();
    git_init(&dir);
    std::fs::write(dir.join("a.txt"), "one\n").unwrap();
    Command::new("git")
        .args(["add", "."])
        .current_dir(&dir)
        .output()
        .unwrap();
    Command::new("git")
        .args(["commit", "-qm", "init"])
        .current_dir(&dir)
        .output()
        .unwrap();

    // The sibling-directory rule: <parent>/worktrees/<project>/<name>.
    let wt = worktree_add(&dir, "fix-auth", true, "fix-auth", None).unwrap();
    let expected = dir
        .parent()
        .unwrap()
        .join("worktrees")
        .join(dir.file_name().unwrap())
        .join("fix-auth");
    assert_eq!(Path::new(&wt.path), &expected, "{}", wt.path);
    assert_eq!(wt.branch.as_deref(), Some("fix-auth"));
    assert!(!wt.is_main);
    assert!(expected.join("a.txt").exists(), "worktree checked out");

    let list = worktrees(&dir).unwrap();
    assert_eq!(list.len(), 2);
    assert!(list[0].is_main, "git lists the main worktree first");
    assert!(list[1..].iter().all(|w| !w.is_main));

    // The main anchor: a plain repository is its own identity.
    assert_eq!(main_worktree(&dir).as_deref(), Some(dir.to_str().unwrap()));
    // …and the linked worktree resolves back to the same repository.
    assert_eq!(
        main_worktree(&expected).as_deref(),
        Some(dir.to_str().unwrap())
    );
    // Branches list carries both branches for the picker.
    let names = branches(&dir).unwrap();
    assert!(names.contains(&"main".to_string()));
    assert!(names.contains(&"fix-auth".to_string()));

    worktree_remove(&dir, &wt.path, false).unwrap();
    assert!(!expected.exists());
    assert_eq!(worktrees(&dir).unwrap().len(), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Removing a dirty worktree needs the explicit force flag.
#[test]
fn worktree_remove_refuses_dirty_without_force() {
    let dir = tmpdir("worktree-dirty");
    git_init(&dir);
    std::fs::write(dir.join("a.txt"), "one\n").unwrap();
    Command::new("git")
        .args(["add", "."])
        .current_dir(&dir)
        .output()
        .unwrap();
    Command::new("git")
        .args(["commit", "-qm", "init"])
        .current_dir(&dir)
        .output()
        .unwrap();
    let wt = worktree_add(&dir, "dirty", true, "dirty", None).unwrap();
    std::fs::write(std::path::Path::new(&wt.path).join("a.txt"), "changed\n").unwrap();

    let err = worktree_remove(&dir, &wt.path, false).unwrap_err();
    assert!(err.contains("GIT_FAILED"), "{}", err);
    assert!(std::path::Path::new(&wt.path).exists(), "still there");
    worktree_remove(&dir, &wt.path, true).unwrap();
    assert!(!std::path::Path::new(&wt.path).exists());
    let _ = std::fs::remove_dir_all(&dir);
}

/// A linked worktree of the repo created through the sibling rule anchors
/// at the main repo, so the next worktree lands next to the previous one.
#[test]
fn worktree_add_from_linked_worktree_anchors_at_main() {
    let dir = std::fs::canonicalize(tmpdir("worktree-anchor")).unwrap();
    git_init(&dir);
    std::fs::write(dir.join("a.txt"), "one\n").unwrap();
    Command::new("git")
        .args(["add", "."])
        .current_dir(&dir)
        .output()
        .unwrap();
    Command::new("git")
        .args(["commit", "-qm", "init"])
        .current_dir(&dir)
        .output()
        .unwrap();
    let first = worktree_add(&dir, "one", true, "one", None).unwrap();

    // Opened project = the linked worktree; the new one still lands in the
    // main repo's sibling worktrees directory.
    let second = worktree_add(std::path::Path::new(&first.path), "two", true, "two", None).unwrap();
    assert_eq!(
        Path::new(&second.path).parent().unwrap(),
        Path::new(&first.path).parent().unwrap()
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// Checking out an existing branch must not create a new one (the shipped
/// bug: the missing branch argument made git name a fresh branch after the
/// directory, so "existing branch" mode silently invented a branch).
#[test]
fn worktree_add_checks_out_existing_branch() {
    let dir = std::fs::canonicalize(tmpdir("worktree-existing")).unwrap();
    git_init(&dir);
    std::fs::write(dir.join("a.txt"), "one\n").unwrap();
    Command::new("git")
        .args(["add", "."])
        .current_dir(&dir)
        .output()
        .unwrap();
    Command::new("git")
        .args(["commit", "-qm", "init"])
        .current_dir(&dir)
        .output()
        .unwrap();
    Command::new("git")
        .args(["branch", "feature"])
        .current_dir(&dir)
        .output()
        .unwrap();

    let wt = worktree_add(&dir, "feature-wt", false, "feature", None).unwrap();
    assert_eq!(wt.branch.as_deref(), Some("feature"));
    // No new branch was created: the branch list is still exactly these.
    let names = branches(&dir).unwrap();
    assert!(names.contains(&"feature".to_string()), "{:?}", names);
    assert!(!names.contains(&"feature-wt".to_string()), "{:?}", names);
    let _ = std::fs::remove_dir_all(&dir);
}

/// The name guard rejects path segments that would escape the worktrees
/// directory or hide inside it.
#[test]
fn worktree_name_guard() {
    for bad in ["", "a/b", "a\\b", "..", "a..b", ".hidden", " spaced "] {
        assert!(
            worktree_add(Path::new("/nonexistent-repo"), bad, true, "b", None).is_err(),
            "{} should be rejected",
            bad
        );
    }
}

/// The watcher's git signal: state files count, the object store and the
/// worktree do not, and a non-repository has no state dirs at all.
#[test]
fn state_dirs_and_state_changes_cover_git_state_but_not_objects() {
    let dir = std::fs::canonicalize(tmpdir("state-dirs")).unwrap();
    git_init(&dir);
    let dirs = state_dirs(&dir);
    assert_eq!(dirs, vec![dir.join(".git")]);
    assert!(is_state_change(&dirs, &dir.join(".git/HEAD")));
    assert!(is_state_change(&dirs, &dir.join(".git/index")));
    assert!(is_state_change(&dirs, &dir.join(".git/refs/heads/main")));
    assert!(is_state_change(&dirs, &dir.join(".git/packed-refs")));
    // Every commit writes objects and a repack rewrites them: neither moves
    // the status, and watching them would refresh on unrelated churn.
    assert!(!is_state_change(&dirs, &dir.join(".git/objects/ab/cdef")));
    assert!(!is_state_change(&dirs, &dir.join("a.txt")));
    let _ = std::fs::remove_dir_all(&dir);

    let plain = tmpdir("state-not-a-repo");
    assert!(state_dirs(&plain).is_empty());
    assert!(!is_state_change(&[], &plain.join("HEAD")));
    let _ = std::fs::remove_dir_all(&plain);
}

/// A linked worktree keeps HEAD in its own git dir and refs in the shared
/// common dir: both must be watched, or a commit there is invisible.
#[test]
fn a_linked_worktrees_state_includes_the_shared_common_dir() {
    let dir = std::fs::canonicalize(tmpdir("state-worktree")).unwrap();
    git_init(&dir);
    std::fs::write(dir.join("a.txt"), "one\n").unwrap();
    Command::new("git")
        .args(["add", "."])
        .current_dir(&dir)
        .output()
        .unwrap();
    Command::new("git")
        .args(["commit", "-qm", "init"])
        .current_dir(&dir)
        .output()
        .unwrap();
    let wt = worktree_add(&dir, "state-wt", true, "state-wt", None).unwrap();
    let wt_root = std::fs::canonicalize(&wt.path).unwrap();

    let dirs = state_dirs(&wt_root);
    assert_eq!(dirs.len(), 2, "{:?}", dirs);
    assert!(dirs.contains(&dir.join(".git")), "{:?}", dirs);
    assert!(is_state_change(
        &dirs,
        &dir.join(".git/worktrees/state-wt/HEAD")
    ));
    assert!(is_state_change(
        &dirs,
        &dir.join(".git/refs/heads/state-wt")
    ));
    assert!(!is_state_change(&dirs, &dir.join(".git/objects/ab/cdef")));

    worktree_remove(&dir, &wt.path, false).unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}
