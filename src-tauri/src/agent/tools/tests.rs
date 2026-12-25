//! Tool unit tests.

use super::execute::*;
use super::schemas::*;

use super::*;
use serde_json::json;
use std::sync::Arc;

use crate::agent::permissions::Mode;

mod file_tools;

fn ctx(vault: &Path, data_dir: &Path) -> ToolContext {
    ToolContext {
        vault: Some(vault.to_path_buf()),
        data_dir: data_dir.to_path_buf(),
        study_content: Arc::new(std::sync::RwLock::new(None)),
        abort: crate::agent::cancel::Abort::new(),
        app: None,
        preview_seq: std::sync::atomic::AtomicU64::new(0),
        workdir: None,
        shell: Arc::new(crate::agent::shell::ShellCwd::new()),
        jobs: crate::agent::jobs::JobRegistry::memory(),
        terminals: None,
        read_paths: std::sync::Mutex::new(Vec::new()),
        files: Arc::new(FileStateCache::new()),
        vision: AtomicBool::new(true),
        extra_roots: Vec::new(),
        invest_scope: None,
        invest_db: None,
        invest_evidence: None,
        longbridge: None,
        computer_use: None,
    }
}

fn skills() -> crate::agent::skills::SkillRegistry {
    crate::agent::skills::SkillRegistry { skills: vec![] }
}

/// Runs a tool under `mode`; a confinement decision depends on the mode,
/// so the mode is part of every call.
async fn run(c: &ToolContext, mode: Mode, name: &str, input: Value) -> ToolOutput {
    execute(c, &skills(), name, &input, mode).await
}

/// A directory outside every writable root that the test process can still
/// write to (sticky, world-writable): "forbidden" is then proven by the
/// tool's own boundary, not by an OS permission error.
///
/// One directory per call: the tests run in parallel and each one cleans up
/// after itself.
fn outside_dir() -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let base = if Path::new("/private/var/tmp").is_dir() {
        PathBuf::from("/private/var/tmp")
    } else {
        PathBuf::from("/var/tmp")
    };
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    base.join(format!("bnote-outside-{}-{}", std::process::id(), n))
}

#[tokio::test]
async fn edit_file_replaces_the_exact_match_once() {
    let vault = std::env::temp_dir().join("bnote-edit-test-1");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let file = vault.join("post.html");
    std::fs::write(&file, "<h1>旧标题</h1>\n<p>正文</p>\n").unwrap();
    let c = ctx(&vault, &vault);
    let out = run(&c, Mode::Auto, "Read", json!({"file_path": "post.html"})).await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "post.html", "old_string": "<h1>旧标题</h1>", "new_string": "<h1>新标题</h1>"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "<h1>新标题</h1>\n<p>正文</p>\n"
    );
}

#[tokio::test]
async fn edit_file_rejects_a_missing_old_string_and_a_repeated_one() {
    let vault = std::env::temp_dir().join("bnote-edit-test-2");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let file = vault.join("post.md");
    std::fs::write(&file, "a b a").unwrap();
    let c = ctx(&vault, &vault);
    let out = run(&c, Mode::Auto, "Read", json!({"file_path": "post.md"})).await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "post.md", "old_string": "xyz", "new_string": "q"}),
    )
    .await;
    assert!(
        !out.ok && out.text.contains("does not exist"),
        "{}",
        out.text
    );
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "post.md", "old_string": "a", "new_string": "q"}),
    )
    .await;
    assert!(!out.ok && out.text.contains("2 times"), "{}", out.text);
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "a b a",
        "the file must be unchanged"
    );
}

#[tokio::test]
async fn edit_file_refuses_a_path_outside_the_roots_in_autonomous_mode() {
    let vault = std::env::temp_dir().join("bnote-edit-test-3");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let c = ctx(&vault, &vault);
    let outside = outside_dir();
    std::fs::create_dir_all(&outside).unwrap();
    let file = outside.join("note.md");
    std::fs::write(&file, "x").unwrap();
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": file, "old_string": "x", "new_string": "y"}),
    )
    .await;
    assert!(!out.ok && out.text.contains("FORBIDDEN"), "{}", out.text);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "x");
    let _ = std::fs::remove_dir_all(&outside);
}

#[tokio::test]
async fn full_access_writes_anywhere_without_a_path_boundary() {
    // "完全访问" is the composer's label for `full`: a write the user
    // granted must not be vetoed by the path boundary (the `/tmp` failure).
    let vault = std::env::temp_dir().join("bnote-full-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let c = ctx(&vault, &vault);
    let outside = outside_dir();
    std::fs::create_dir_all(&outside).unwrap();
    let file = outside.join("anywhere.md");
    let out = run(
        &c,
        Mode::Full,
        "Write",
        json!({"file_path": file, "content": "ok"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "ok");
    let _ = std::fs::remove_dir_all(&outside);
}

#[tokio::test]
async fn temp_directories_are_writable_in_every_mode() {
    // Scratch space is not a file the user has to approve: another tool
    // wrote /tmp/f.html successfully while Write refused it, which is the
    // inconsistency this test locks shut.
    let vault = std::env::temp_dir().join("bnote-temp-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let c = ctx(&vault, &vault);
    for mode in [Mode::Auto, Mode::Confirm] {
        let name = format!("bnote-temp-{:?}.html", mode).to_lowercase();
        // `$TMPDIR` and the literal `/tmp` are different trees on macOS.
        for dir in [std::env::temp_dir(), PathBuf::from("/tmp")] {
            let file = dir.join(&name);
            let out = run(
                &c,
                mode,
                "Write",
                json!({"file_path": file, "content": "x"}),
            )
            .await;
            assert!(out.ok, "{:?} {}: {}", mode, file.display(), out.text);
            let _ = std::fs::remove_file(&file);
        }
    }
}

#[tokio::test]
async fn a_workdir_anchors_relative_paths_and_is_writable() {
    // Coding session: the project root is the anchor for relative paths and
    // part of the writable boundary — without this the coding agent could
    // not touch the project it was opened for.
    //
    // The vault sits outside every root here: `$TMPDIR` is itself a
    // writable root (scratch space), so a vault inside it could not prove
    // the "a coding session does not write the notebook" rule.
    let outside = outside_dir();
    let _ = std::fs::remove_dir_all(&outside);
    let vault = outside.join("vault");
    let project = std::env::temp_dir().join("bnote-workdir-project");
    let _ = std::fs::remove_dir_all(&project);
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::create_dir_all(&project).unwrap();
    let mut c = ctx(&vault, &vault);
    c.workdir = Some(project.clone());
    let out = run(
        &c,
        Mode::Auto,
        "Write",
        json!({"file_path": "src/lib.rs", "content": "fn a() {}"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert!(
        project.join("src/lib.rs").is_file(),
        "relative paths anchor at the workdir"
    );
    // A vault write from a coding session is refused: the repository and
    // the notebook are unrelated stores, so the project root alone is the
    // boundary.
    let out = run(
        &c,
        Mode::Auto,
        "Write",
        json!({"file_path": format!("{}/v.md", vault.display()), "content": "x"}),
    )
    .await;
    assert!(!out.ok && out.text.contains("FORBIDDEN"), "{}", out.text);
    assert!(!vault.join("v.md").exists());
    // Outside every root stays forbidden.
    let file = outside.join("keep.md");
    std::fs::write(&file, "keep").unwrap();
    let out = run(
        &c,
        Mode::Auto,
        "Write",
        json!({"file_path": file, "content": "y"}),
    )
    .await;
    assert!(!out.ok && out.text.contains("FORBIDDEN"), "{}", out.text);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "keep");
    let _ = std::fs::remove_dir_all(&outside);
}

#[tokio::test]
async fn preview_html_writes_a_versioned_snapshot_and_rejects_non_html_files() {
    let vault = std::env::temp_dir().join("bnote-preview-test");
    let data = std::env::temp_dir().join("bnote-preview-data");
    let _ = std::fs::remove_dir_all(&vault);
    let _ = std::fs::remove_dir_all(&data);
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::write(vault.join("page.html"), "<p>hi</p>").unwrap();
    let c = ctx(&vault, &data);
    let out = run(&c, Mode::Auto, "preview_html", json!({"path": "page.html"})).await;
    assert!(out.ok, "{}", out.text);
    let snapshot = data.join("creative-preview").join("preview-0.html");
    assert_eq!(std::fs::read_to_string(&snapshot).unwrap(), "<p>hi</p>");
    // The test environment has no AppHandle: no screenshot is awaited, the
    // result degrades to plain text and says so.
    assert!(
        out.images.is_empty(),
        "there must be no images without an app handle"
    );
    assert!(out.text.contains("no screenshot"), "{}", out.text);
    // A non-.html file is rejected
    let out = run(&c, Mode::Auto, "preview_html", json!({"path": "page.md"})).await;
    assert!(!out.ok && out.text.contains(".html"), "{}", out.text);
}

/// Reads through the tool, so the session records the state a later
/// Write/Edit gates on.
async fn read(c: &ToolContext, path: &str) -> ToolOutput {
    run(c, Mode::Auto, "Read", json!({"file_path": path})).await
}

/// Rewrites a file behind the agent's back (the user, a formatter, or a
/// shell command). Sleeps first: the gate compares mtimes, and a
/// coarse-grained filesystem would otherwise report the two writes as one.
fn external_write(path: &Path, content: &str) {
    std::thread::sleep(std::time::Duration::from_millis(20));
    std::fs::write(path, content).unwrap();
}

#[tokio::test]
async fn write_refuses_an_existing_file_that_was_not_read() {
    let vault = std::env::temp_dir().join("bnote-write-gate-test-1");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let file = vault.join("note.md");
    std::fs::write(&file, "user text").unwrap();
    let c = ctx(&vault, &vault);
    let out = run(
        &c,
        Mode::Auto,
        "Write",
        json!({"file_path": "note.md", "content": "agent text"}),
    )
    .await;
    assert!(
        !out.ok && out.text.contains("has not been read"),
        "{}",
        out.text
    );
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "user text",
        "the refused write must not touch the file"
    );
    let out = read(&c, "note.md").await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Write",
        json!({"file_path": "note.md", "content": "agent text"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "agent text");
}

#[tokio::test]
async fn write_and_edit_refuse_a_file_changed_since_the_read() {
    let vault = std::env::temp_dir().join("bnote-write-gate-test-2");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let file = vault.join("note.md");
    std::fs::write(&file, "one").unwrap();
    let c = ctx(&vault, &vault);
    let out = read(&c, "note.md").await;
    assert!(out.ok, "{}", out.text);
    external_write(&file, "two");
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "note.md", "old_string": "two", "new_string": "three"}),
    )
    .await;
    assert!(
        !out.ok && out.text.contains("changed on disk"),
        "{}",
        out.text
    );
    let out = run(
        &c,
        Mode::Auto,
        "Write",
        json!({"file_path": "note.md", "content": "x"}),
    )
    .await;
    assert!(
        !out.ok && out.text.contains("changed on disk"),
        "{}",
        out.text
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "two");
    // Reading again is the documented recovery: the gate then opens.
    let out = read(&c, "note.md").await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "note.md", "old_string": "two", "new_string": "three"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "three");
}

#[tokio::test]
async fn a_file_the_agent_wrote_can_be_edited_without_reading_it_again() {
    let vault = std::env::temp_dir().join("bnote-write-gate-test-3");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let c = ctx(&vault, &vault);
    let out = run(
        &c,
        Mode::Auto,
        "Write",
        json!({"file_path": "fresh.md", "content": "a b"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "fresh.md", "old_string": "b", "new_string": "c"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(
        std::fs::read_to_string(vault.join("fresh.md")).unwrap(),
        "a c"
    );
}

#[tokio::test]
async fn reading_the_same_range_twice_returns_a_stub() {
    let vault = std::env::temp_dir().join("bnote-read-dedupe-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let file = vault.join("note.md");
    std::fs::write(&file, "alpha\nbeta\n").unwrap();
    let c = ctx(&vault, &vault);
    let out = read(&c, "note.md").await;
    assert!(out.ok && out.text.contains("alpha"), "{}", out.text);
    let out = read(&c, "note.md").await;
    assert!(
        out.ok && out.text.contains("unchanged since the last Read"),
        "{}",
        out.text
    );
    // A changed file is read again in full, not stubbed.
    external_write(&file, "gamma\n");
    let out = read(&c, "note.md").await;
    assert!(out.ok && out.text.contains("gamma"), "{}", out.text);
}

#[tokio::test]
async fn read_rejects_a_malformed_range_and_names_the_next_offset() {
    let vault = std::env::temp_dir().join("bnote-read-range-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::write(vault.join("note.md"), "a\nb\nc\nd\n").unwrap();
    let c = ctx(&vault, &vault);
    // Negative and non-integer values are malformed, not "start from 1".
    for bad in [json!(-1), json!("2"), json!(1.5)] {
        let out = run(
            &c,
            Mode::Auto,
            "Read",
            json!({"file_path": "note.md", "offset": bad}),
        )
        .await;
        assert!(
            !out.ok && out.text.contains("whole number"),
            "offset {bad}: {}",
            out.text
        );
    }
    // A page stopped by its line count names the offset that continues it.
    let out = run(
        &c,
        Mode::Auto,
        "Read",
        json!({"file_path": "note.md", "limit": 2}),
    )
    .await;
    assert!(out.ok && out.text.contains("offset=3"), "{}", out.text);
}

#[tokio::test]
async fn a_large_file_is_streamed_in_pages() {
    let vault = std::env::temp_dir().join("bnote-read-size-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let file = vault.join("big.txt");
    // One long line: the worst case for "read the first page".
    std::fs::write(&file, "x".repeat(300 * 1024)).unwrap();
    let c = ctx(&vault, &vault);
    let out = read(&c, "big.txt").await;
    assert!(
        out.ok
            && out.text.contains("single-line limit")
            && out.text.contains("cut")
            && out.text.contains('x'),
        "a single over-long line is clipped with an honest continuation hint: {}",
        out.text
    );
    let out = run(
        &c,
        Mode::Auto,
        "Read",
        json!({"file_path": "big.txt", "limit": 3}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
}

/// Serves exactly one HTTP response and returns its URL. The tool's client
/// is the real one; the test only owns the wire bytes.
async fn serve_once(status: &'static str, content_type: &'static str, body: String) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    tokio::spawn(async move {
        let Ok((mut sock, _)) = listener.accept().await else {
            return;
        };
        let mut buf = [0u8; 4096];
        let _ = sock.read(&mut buf).await;
        let _ = sock.write_all(response.as_bytes()).await;
    });
    format!("http://{addr}/")
}

#[tokio::test]
async fn webfetch_returns_stripped_text_and_reports_the_fetch_url() {
    let vault = std::env::temp_dir().join("bnote-webfetch-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let c = ctx(&vault, &vault);
    let url = serve_once(
        "200 OK",
        "text/html; charset=utf-8",
        "<html><body><h1>Docs</h1><p>Hello</p></body></html>".to_string(),
    )
    .await;
    let out = run(&c, Mode::Auto, "WebFetch", json!({"url": url})).await;
    assert!(out.ok, "{}", out.text);
    assert!(
        out.text.contains("Docs") && out.text.contains("Hello"),
        "{}",
        out.text
    );
    assert!(
        out.text.starts_with("http://127.0.0.1:"),
        "the final URL heads the result: {}",
        out.text
    );
    assert!(!out.text.contains("<h1>"), "HTML must be stripped");
}

#[tokio::test]
async fn webfetch_treats_a_non_2xx_response_as_an_error() {
    let vault = std::env::temp_dir().join("bnote-webfetch-404-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let c = ctx(&vault, &vault);
    let url = serve_once(
        "404 Not Found",
        "text/html",
        "<html><body>missing</body></html>".to_string(),
    )
    .await;
    let out = run(&c, Mode::Auto, "WebFetch", json!({"url": url})).await;
    assert!(!out.ok && out.text.contains("404"), "{}", out.text);
}

#[tokio::test]
async fn read_returns_an_image_as_image_content() {
    let vault = std::env::temp_dir().join("bnote-read-image-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    // The canonical 1x1 transparent PNG: the reader sniffs the signature.
    const PNG_1PX: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];
    std::fs::write(vault.join("shot.png"), PNG_1PX).unwrap();
    let c = ctx(&vault, &vault);
    let out = read(&c, "shot.png").await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(out.images.len(), 1);
    assert_eq!(out.images[0].media_type, "image/png");
    assert!(out.text.contains("Read image"), "{}", out.text);

    // A model without vision must not be handed an image block.
    c.vision.store(false, Ordering::SeqCst);
    let out = read(&c, "shot.png").await;
    assert!(!out.ok && out.text.contains("no vision"), "{}", out.text);
    assert!(out.images.is_empty());

    // The extension alone does not make a file an image.
    let c = ctx(&vault, &vault);
    std::fs::write(vault.join("fake.png"), "plain text").unwrap();
    let out = read(&c, "fake.png").await;
    assert!(
        !out.ok && out.text.contains("not PNG/JPEG/GIF/WebP"),
        "{}",
        out.text
    );
}

#[tokio::test]
async fn read_names_what_it_supports_for_a_binary_file() {
    let vault = std::env::temp_dir().join("bnote-read-binary-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::write(vault.join("blob.bin"), [0xFFu8, 0xFE, 0x00, 0x01]).unwrap();
    let c = ctx(&vault, &vault);
    let out = read(&c, "blob.bin").await;
    assert!(
        !out.ok && out.text.contains("not UTF-8 text"),
        "{}",
        out.text
    );
}

#[test]
fn task_stop_accepts_an_agent_id_without_a_task_id() {
    let schema = tool_schemas()
        .iter()
        .find(|(name, _, _)| *name == "TaskStop")
        .map(|(_, _, schema)| schema)
        .expect("TaskStop must be registered");
    assert!(crate::agent::schema::validate(
        schema,
        &json!({"agent_id": "s1-7-agent-1700000000000-1"})
    )
    .is_ok());
    assert!(crate::agent::schema::validate(schema, &json!({"task_id": 3})).is_ok());
}

#[tokio::test]
async fn read_study_content_sends_pdfs_to_the_screenshot_workflow() {
    let vault = std::env::temp_dir().join("bnote-study-content-test");
    let c = ctx(&vault, &vault);
    *c.study_content.write().unwrap() = Some(StudyContent::Pdf {
        path: "/tmp/paper.pdf".into(),
        title: "paper".into(),
    });
    let out = run(&c, Mode::Auto, "read_study_content", json!({})).await;
    // PDF text extraction was removed together with pdf2md: the tool must
    // point at the reading-area screenshot instead of failing silently.
    assert!(!out.ok, "{}", out.text);
    assert!(out.text.contains("⌘⇧E"), "{}", out.text);
    assert!(out.text.contains("screenshot"), "{}", out.text);
}

/// LS is path-scoped and uses the project walker: the old version walked the
/// whole workspace on every call, so a 4.3 GB monorepo with pnpm workspace
/// symlinks froze the turn.
#[tokio::test]
async fn ls_scopes_to_the_requested_directory() {
    let vault = std::env::temp_dir().join(format!("bnote-ls-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(vault.join("sub")).unwrap();
    std::fs::write(vault.join("top.md"), "# top\n").unwrap();
    std::fs::write(vault.join("sub").join("note.md"), "# sub\n").unwrap();
    std::fs::write(vault.join(".hidden"), "x").unwrap();
    let c = ctx(&vault, &vault);

    let out = run(&c, Mode::Auto, "LS", json!({"path": "sub"})).await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(out.text, "note.md", "{}", out.text);

    let out = run(&c, Mode::Auto, "LS", json!({})).await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("top.md"), "{}", out.text);
    assert!(out.text.contains("sub/note.md"), "{}", out.text);
    assert!(
        !out.text.contains(".hidden"),
        "hidden entries: {}",
        out.text
    );

    let out = run(&c, Mode::Auto, "LS", json!({"path": "top.md"})).await;
    assert!(
        !out.ok && out.text.contains("not a directory"),
        "{}",
        out.text
    );
}

#[tokio::test]
async fn read_names_an_empty_file_and_refuses_a_directory() {
    let vault = std::env::temp_dir().join(format!("bnote-read-edge-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(vault.join("dir")).unwrap();
    std::fs::write(vault.join("empty.md"), "").unwrap();
    let c = ctx(&vault, &vault);

    let out = run(&c, Mode::Auto, "Read", json!({"file_path": "empty.md"})).await;
    assert!(out.ok && out.text.contains("empty"), "{}", out.text);

    let out = run(&c, Mode::Auto, "Read", json!({"file_path": "dir"})).await;
    assert!(
        !out.ok && out.text.contains("is a directory"),
        "{}",
        out.text
    );

    // A zero limit is a malformed range, not an empty read.
    let out = run(
        &c,
        Mode::Auto,
        "Read",
        json!({"file_path": "empty.md", "limit": 0}),
    )
    .await;
    assert!(!out.ok && out.text.contains("limit"), "{}", out.text);
}

#[tokio::test]
async fn edit_refuses_a_no_op_and_viewing_an_image_permits_a_write() {
    let vault = std::env::temp_dir().join(format!("bnote-write-gate-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::write(vault.join("note.md"), "alpha\n").unwrap();
    // A real 1x1 PNG: Read decodes it to check dimensions, so a bare signature
    // is not an image.
    const PNG_1PX: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];
    std::fs::write(vault.join("pic.png"), PNG_1PX).unwrap();
    let c = ctx(&vault, &vault);

    let out = run(&c, Mode::Auto, "Read", json!({"file_path": "note.md"})).await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "note.md", "old_string": "alpha", "new_string": "alpha"}),
    )
    .await;
    assert!(
        !out.ok && out.text.contains("change nothing"),
        "{}",
        out.text
    );

    // An image Read is a Read: the write gate must not ask for it again.
    let out = run(&c, Mode::Auto, "Read", json!({"file_path": "pic.png"})).await;
    assert!(out.ok && out.images.len() == 1, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Write",
        json!({"file_path": "pic.png", "content": "replaced"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
}
