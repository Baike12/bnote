use super::modes::*;

use super::*;
use crate::commands::test_support::block_on;

#[test]
fn only_the_three_known_mode_ids_parse() {
    assert_eq!(mode_from("coding").expect("coding").id(), "coding");
    // Surrounding whitespace is tolerated: the value crosses IPC.
    assert_eq!(mode_from("  study\n").expect("study").id(), "study");
    for bad in ["", "review", "CODING", "coding2"] {
        let err = mode_from(bad).expect_err("unknown mode must be rejected");
        assert!(err.starts_with("INVALID_MODE"), "{err}");
    }
}

#[test]
fn a_session_title_must_not_be_blank() {
    let err = block_on(agent_home_set_session_title(
        "/tmp".into(),
        "s1".into(),
        "   ".into(),
    ))
    .expect_err("blank title");
    assert_eq!(err, "BAD_ARGS: title");
}

/// The id becomes a file name under the project directory: a separator or
/// a parent component would let the caller write outside it.
#[test]
fn a_session_id_cannot_carry_a_path() {
    for id in ["../x", "a/b", "a\\b", ""] {
        let err = block_on(agent_home_set_session_title(
            "/tmp".into(),
            id.into(),
            "title".into(),
        ))
        .expect_err("invalid id must be rejected");
        assert!(err.starts_with("INVALID_ID"), "{id}: {err}");
    }
}

#[test]
fn home_file_paths_must_be_absolute_and_inside_the_home() {
    // `confined` is the only gate between the panel and the agent home, and
    // both halves are checked before any read or write happens.
    let err = confined("relative/note.md").expect_err("relative path");
    assert!(err.starts_with("INVALID_PATH"), "{err}");
    // An absolute path outside the home is refused no matter what the home
    // currently resolves to (the check runs against the live home root).
    let err = confined("/etc/hosts").expect_err("outside the home");
    assert!(err.starts_with("FORBIDDEN"), "{err}");
}

#[test]
fn a_workdir_that_is_not_a_directory_is_rejected_before_touching_the_home() {
    // These commands never reach the home directory with a bad workdir, so
    // a relative or missing path cannot read the machine-level fallback.
    let missing = "/nonexistent-bnote-workdir";
    match block_on(agent_home_workspace(missing.into())) {
        Ok(_) => panic!("a missing workdir must be rejected"),
        Err(err) => assert!(err.starts_with("INVALID_WORKDIR"), "{err}"),
    }
    assert!(block_on(agent_home_sessions_list("/etc/hosts".into()))
        .expect_err("a file is not a workdir")
        .starts_with("INVALID_WORKDIR"));
    assert!(block_on(agent_home_set_session_title(
        missing.into(),
        "s1".into(),
        "title".into(),
    ))
    .expect_err("missing workdir")
    .starts_with("INVALID_WORKDIR"));
    for command in [
        block_on(agent_home_sessions_archived("/etc/hosts".into())).map(|_| ()),
        block_on(agent_home_session_archive("/etc/hosts".into(), "s1".into())),
        block_on(agent_home_session_unarchive(
            "/etc/hosts".into(),
            "s1".into(),
        )),
        block_on(agent_home_session_delete("/etc/hosts".into(), "s1".into())),
    ] {
        assert!(command
            .expect_err("a file is not a workdir")
            .starts_with("INVALID_WORKDIR"));
    }
}

/// Archive, restore and delete run on one temp project directory: the
/// helpers take the directory so the rules are testable without the
/// process-wide home.
fn temp_project(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "bnote-home-archive-{}-{}",
        name,
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("temp project");
    dir
}

#[test]
fn archiving_moves_the_transcript_out_of_the_listing_and_back() {
    let dir = temp_project("round-trip");
    let id = "s1";
    std::fs::write(dir.join("s1.jsonl"), "{\"type\":\"meta\"}\n").expect("transcript");
    std::fs::create_dir_all(dir.join("s1").join("tool-results")).expect("runtime dir");

    move_transcript(&dir, id, true).expect("archive");
    assert!(!dir.join("s1.jsonl").exists());
    assert!(dir.join(ARCHIVED_DIR).join("s1.jsonl").is_file());
    // The runtime directory stays: only the listing moves.
    assert!(dir.join("s1").is_dir());

    move_transcript(&dir, id, false).expect("unarchive");
    assert!(dir.join("s1.jsonl").is_file());
    assert!(!dir.join(ARCHIVED_DIR).join("s1.jsonl").exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn archive_and_restore_refuse_the_wrong_state() {
    let dir = temp_project("states");
    assert!(move_transcript(&dir, "s1", true)
        .expect_err("nothing to archive")
        .starts_with("NOT_FOUND"));
    assert!(move_transcript(&dir, "s1", false)
        .expect_err("nothing to restore")
        .starts_with("NOT_FOUND"));
    // Restoring over a live transcript must not overwrite it.
    std::fs::write(dir.join("s1.jsonl"), "{}\n").expect("transcript");
    std::fs::create_dir_all(dir.join(ARCHIVED_DIR)).expect("archived dir");
    std::fs::write(dir.join(ARCHIVED_DIR).join("s1.jsonl"), "{}\n").expect("parked");
    assert!(move_transcript(&dir, "s1", false)
        .expect_err("live copy wins")
        .starts_with("EXISTS"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn deleting_an_archived_session_removes_its_runtime_directory() {
    let dir = temp_project("delete");
    std::fs::create_dir_all(dir.join(ARCHIVED_DIR)).expect("archived dir");
    std::fs::write(dir.join(ARCHIVED_DIR).join("s1.jsonl"), "{}\n").expect("parked");
    std::fs::create_dir_all(dir.join("s1").join("subagents")).expect("runtime dir");

    // A live session is never deleted through this path.
    assert!(delete_archived_transcript(&dir, "s2")
        .expect_err("not archived")
        .starts_with("NOT_ARCHIVED"));

    delete_archived_transcript(&dir, "s1").expect("delete");
    assert!(!dir.join(ARCHIVED_DIR).join("s1.jsonl").exists());
    assert!(!dir.join("s1").exists());
    let _ = std::fs::remove_dir_all(&dir);
}

fn set_mtime(path: &Path, secs: u64) {
    let file = std::fs::File::options()
        .write(true)
        .open(path)
        .expect("open the record");
    file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs))
        .expect("set the record time");
}

/// A project directory lists `.jsonl` records newest first and nothing else:
/// the sidebar's order is the record's time, and a non-record or empty file
/// must not become a phantom session row.
#[test]
fn a_project_directory_lists_records_newest_first_and_skips_other_files() {
    let dir = temp_project("listing");
    std::fs::write(
        dir.join("old.jsonl"),
        "{\"type\":\"meta\",\"at\":1,\"title\":\"Old\"}\n",
    )
    .expect("old record");
    std::fs::write(
        dir.join("new.jsonl"),
        "{\"type\":\"meta\",\"at\":2,\"title\":\"New\"}\n",
    )
    .expect("new record");
    std::fs::write(dir.join("notes.txt"), "not a record").expect("txt");
    std::fs::write(dir.join("empty.jsonl"), "").expect("empty record");
    set_mtime(&dir.join("old.jsonl"), 10);
    set_mtime(&dir.join("new.jsonl"), 20);

    let list = summarize_dir(&dir);
    assert_eq!(
        list.iter().map(|meta| meta.id.as_str()).collect::<Vec<_>>(),
        vec!["new", "old"]
    );
    assert_eq!(list[0].title, "New");
    assert_eq!(list[1].title, "Old");

    // A missing directory (a project with no sessions yet) lists as empty.
    assert!(summarize_dir(&dir.join("missing")).is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

/// A fresh subdirectory of the process-wide test home, so the home path
/// helpers run against the real `confined` gate without touching `~/.bnote`.
fn temp_home_dir(name: &str) -> PathBuf {
    let dir = crate::commands::test_support::test_home()
        .join(format!("home-fs-{name}-{}", std::process::id()));
    if dir.exists() {
        std::fs::remove_dir_all(&dir).expect("clear temp home dir");
    }
    std::fs::create_dir_all(&dir).expect("temp home dir");
    dir
}

#[test]
fn home_read_dir_lists_folders_first_and_skips_dotfiles() {
    let dir = temp_home_dir("list");
    std::fs::write(dir.join("a.md"), "a").expect("file");
    std::fs::create_dir_all(dir.join("sub")).expect("dir");
    std::fs::write(dir.join(".hidden"), "h").expect("dotfile");

    let nodes = block_on(agent_home_read_dir(dir.to_string_lossy().to_string())).expect("list");

    assert_eq!(
        nodes.iter().map(|n| n.name.as_str()).collect::<Vec<_>>(),
        vec!["sub", "a.md"]
    );
    assert_eq!(nodes[0].kind, "dir");
    assert_eq!(nodes[1].kind, "file");
    // The rel path is home-relative, not absolute.
    assert!(nodes[1].rel_path.ends_with("a.md"));
    assert!(!nodes[1].rel_path.starts_with('/'));

    // A missing directory is an empty list, not an error.
    let missing = dir.join("missing");
    assert!(
        block_on(agent_home_read_dir(missing.to_string_lossy().to_string()))
            .expect("missing dir")
            .is_empty()
    );
}

#[test]
fn home_create_file_dedupes_and_refuses_a_missing_parent() {
    let dir = temp_home_dir("create");
    let parent = dir.to_string_lossy().to_string();

    let first = block_on(agent_home_create_file(parent.clone(), "a.md".into())).expect("create");
    assert!(std::path::Path::new(&first).is_file());
    let second = block_on(agent_home_create_file(parent.clone(), "a.md".into())).expect("dedupe");
    assert_ne!(second, first);
    assert!(std::path::Path::new(&second).is_file());

    // The parent must exist: a wrong path must not be silently created.
    let missing = dir.join("missing").to_string_lossy().to_string();
    assert!(block_on(agent_home_create_file(missing, "a.md".into()))
        .expect_err("missing parent")
        .starts_with("INVALID_PATH"));

    // A name that carries a separator is rejected by validate_name.
    assert!(block_on(agent_home_create_file(parent, "../escape.md".into())).is_err());
}

#[test]
fn home_ensure_dir_creates_ancestors_and_is_idempotent() {
    let dir = temp_home_dir("ensure");
    let target = dir.join("a").join("b");
    let path = target.to_string_lossy().to_string();

    block_on(agent_home_ensure_dir(path.clone())).expect("mkdir -p");
    assert!(target.is_dir());
    block_on(agent_home_ensure_dir(path)).expect("idempotent");
    assert!(target.is_dir());
}

#[test]
fn home_read_file_base64_answers_none_for_a_missing_file() {
    use base64::Engine as _;
    let dir = temp_home_dir("base64");
    let file = dir.join("a.bin");
    std::fs::write(&file, [0u8, 1, 2, 255]).expect("binary");

    let encoded = block_on(agent_home_read_file_base64(
        file.to_string_lossy().to_string(),
    ))
    .expect("read")
    .expect("some");
    assert_eq!(
        base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .expect("decode"),
        vec![0u8, 1, 2, 255]
    );
    let missing = dir.join("missing.bin").to_string_lossy().to_string();
    assert_eq!(
        block_on(agent_home_read_file_base64(missing)).expect("missing is none"),
        None
    );
}
