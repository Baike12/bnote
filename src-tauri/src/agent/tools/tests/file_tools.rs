//! File-tool tests: encoding, line endings, fuzzy edit matching, backups,
//! image downscaling and PDF reads. Kept beside the existing tool tests so no
//! source file passes the 800-line cap.

use super::*;

#[tokio::test]
async fn a_range_read_counts_as_a_read_for_edit_and_write() {
    let vault = std::env::temp_dir().join("bnote-range-read-gate");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let file = vault.join("note.md");
    std::fs::write(&file, "one\ntwo\nthree\nfour\n").unwrap();
    let c = ctx(&vault, &vault);

    // Claude Code's rule: a range Read is a read, not a partial view.
    let out = run(
        &c,
        Mode::Auto,
        "Read",
        json!({"file_path": "note.md", "limit": 2}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "note.md", "old_string": "three", "new_string": "THREE"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "one\ntwo\nTHREE\nfour\n"
    );
    let out = read(&c, "note.md").await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Write",
        json!({"file_path": "note.md", "content": "replaced"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "replaced");
}

#[tokio::test]
async fn a_later_range_read_does_not_invalidate_an_earlier_full_read() {
    // The regression that refused every Edit with "only part has been read":
    // a range Read overwrote the full-read entry instead of just recording
    // its own range.
    let vault = std::env::temp_dir().join("bnote-range-after-full-gate");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let file = vault.join("note.md");
    std::fs::write(&file, "one\ntwo\nthree\nfour\n").unwrap();
    let c = ctx(&vault, &vault);

    let out = read(&c, "note.md").await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Read",
        json!({"file_path": "note.md", "offset": 2, "limit": 2}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "note.md", "old_string": "four", "new_string": "FOUR"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "one\ntwo\nthree\nFOUR\n"
    );
}

#[tokio::test]
async fn a_clipped_page_read_still_opens_edit_on_a_large_file() {
    let vault = std::env::temp_dir().join("bnote-large-read-gate");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let file = vault.join("big.txt");
    let mut body = String::from("first line\n");
    for i in 0..3000 {
        body.push_str(&format!("line {i} with enough text to pass the byte cap\n"));
    }
    std::fs::write(&file, &body).unwrap();
    let c = ctx(&vault, &vault);

    let out = read(&c, "big.txt").await;
    assert!(out.ok && out.text.contains("offset="), "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "big.txt", "old_string": "first line", "new_string": "FIRST line"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert!(std::fs::read_to_string(&file)
        .unwrap()
        .starts_with("FIRST line\n"));
}

#[tokio::test]
async fn a_truncated_compaction_restore_requires_a_fresh_read() {
    let vault = std::env::temp_dir().join("bnote-partial-view-gate");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let file = vault.join("note.md");
    std::fs::write(&file, "alpha\nbeta\n").unwrap();
    let c = ctx(&vault, &vault);
    let out = read(&c, "note.md").await;
    assert!(out.ok, "{}", out.text);
    c.files
        .mark_partial(&file.canonicalize().expect("canonical path"));
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "note.md", "old_string": "beta", "new_string": "BETA"}),
    )
    .await;
    assert!(
        !out.ok && out.text.contains("has not been read"),
        "{}",
        out.text
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "alpha\nbeta\n");
    let out = read(&c, "note.md").await;
    assert!(out.ok && out.text.contains("beta"), "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "note.md", "old_string": "beta", "new_string": "BETA"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "alpha\nBETA\n");
}

#[tokio::test]
async fn crlf_files_read_as_lf_and_keep_crlf_through_edit_and_write() {
    let vault = std::env::temp_dir().join("bnote-crlf-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let file = vault.join("win.txt");
    std::fs::write(&file, b"one\r\ntwo\r\nthree\r\n").unwrap();
    let c = ctx(&vault, &vault);

    let out = read(&c, "win.txt").await;
    assert!(out.ok, "{}", out.text);
    assert!(!out.text.contains('\r'), "Read shows LF: {:?}", out.text);

    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "win.txt", "old_string": "two\nthree", "new_string": "two\nX\nthree"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(
        std::fs::read(&file).unwrap(),
        b"one\r\ntwo\r\nX\r\nthree\r\n"
    );

    let out = read(&c, "win.txt").await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Write",
        json!({"file_path": "win.txt", "content": "new\nfile\n"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(std::fs::read(&file).unwrap(), b"new\r\nfile\r\n");
}

#[tokio::test]
async fn gbk_and_utf16_files_round_trip_through_read_and_edit() {
    let vault = std::env::temp_dir().join("bnote-encoding-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let c = ctx(&vault, &vault);

    let gbk = vault.join("gbk.txt");
    std::fs::write(
        &gbk,
        encode_text("中文\n第二行\n", TextEncoding::Gbk, Eol::Lf),
    )
    .unwrap();
    let out = read(&c, "gbk.txt").await;
    assert!(out.ok && out.text.contains("中文"), "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "gbk.txt", "old_string": "中文", "new_string": "英文"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    let decoded = decode_text(&std::fs::read(&gbk).unwrap()).unwrap();
    assert_eq!(decoded.text, "英文\n第二行\n");
    assert_eq!(decoded.encoding, TextEncoding::Gbk);

    let utf16 = vault.join("utf16.txt");
    std::fs::write(
        &utf16,
        encode_text("hello\n", TextEncoding::Utf16Le, Eol::Lf),
    )
    .unwrap();
    let out = read(&c, "utf16.txt").await;
    assert!(out.ok && out.text.contains("hello"), "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "utf16.txt", "old_string": "hello", "new_string": "hi"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    let bytes = std::fs::read(&utf16).unwrap();
    assert_eq!(&bytes[..2], &[0xFF, 0xFE], "UTF-16LE BOM preserved");
    let decoded = decode_text(&bytes).unwrap();
    assert_eq!(decoded.text, "hi\n");
    assert_eq!(decoded.encoding, TextEncoding::Utf16Le);
}

#[tokio::test]
async fn a_touch_with_identical_content_does_not_block_an_edit() {
    let vault = std::env::temp_dir().join("bnote-touch-gate");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let file = vault.join("note.md");
    std::fs::write(&file, "alpha\n").unwrap();
    let c = ctx(&vault, &vault);
    let out = read(&c, "note.md").await;
    assert!(out.ok, "{}", out.text);
    // Same bytes rewritten: mtime moves, content hash does not.
    external_write(&file, "alpha\n");
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "note.md", "old_string": "alpha", "new_string": "beta"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "beta\n");
}

#[tokio::test]
async fn edit_matches_quotes_and_trailing_space_and_reports_the_change() {
    let vault = std::env::temp_dir().join("bnote-edit-fuzzy-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let file = vault.join("note.md");
    std::fs::write(&file, "say \u{201C}hi\u{201D}\nlast\n").unwrap();
    let c = ctx(&vault, &vault);
    let out = read(&c, "note.md").await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "note.md", "old_string": "\"hi\"", "new_string": "\"bye\""}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("quote style"), "{}", out.text);
    assert!(out.text.contains("line 1"), "{}", out.text);
    assert!(out.text.contains(">    1"), "{}", out.text);

    // Trailing whitespace fallback.
    std::fs::write(&file, "alpha   \nbeta\n").unwrap();
    let out = read(&c, "note.md").await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "note.md", "old_string": "alpha\nbeta", "new_string": "alpha\nBETA"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("trailing whitespace"), "{}", out.text);

    // Not found names the closest line.
    std::fs::write(&file, "fn main() {\n    let value = 1;\n}\n").unwrap();
    let out = read(&c, "note.md").await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "note.md", "old_string": "let value = 2;", "new_string": "let value = 3;"}),
    )
    .await;
    assert!(
        !out.ok && out.text.contains("Closest line 2"),
        "{}",
        out.text
    );
}

#[tokio::test]
async fn write_and_edit_back_up_the_previous_version_and_leave_no_temp_file() {
    let vault = std::env::temp_dir().join("bnote-backup-tool-test");
    let data = std::env::temp_dir().join("bnote-backup-tool-data");
    let _ = std::fs::remove_dir_all(&vault);
    let _ = std::fs::remove_dir_all(&data);
    std::fs::create_dir_all(&vault).unwrap();
    let c = ctx(&vault, &data);
    let out = run(
        &c,
        Mode::Auto,
        "Write",
        json!({"file_path": "note.md", "content": "alpha\n"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    let out = read(&c, "note.md").await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "note.md", "old_string": "alpha", "new_string": "beta"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert!(
        out.text.contains("previous version saved to"),
        "{}",
        out.text
    );
    let history = data.join("agent-file-history");
    let mut found = None;
    for entry in walk_files(&history) {
        if std::fs::read_to_string(&entry).unwrap_or_default() == "alpha\n" {
            found = Some(entry);
        }
    }
    assert!(found.is_some(), "the old content is kept in file history");
    let leftovers: Vec<_> = std::fs::read_dir(&vault)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
        .collect();
    assert!(leftovers.is_empty());
}

fn walk_files(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            out.extend(walk_files(&path));
        } else {
            out.push(path);
        }
    }
    out
}

#[tokio::test]
async fn a_large_image_is_downscaled_to_the_send_budget() {
    let vault = std::env::temp_dir().join("bnote-image-resize-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let img = image::RgbImage::from_pixel(2100, 50, image::Rgb([255, 255, 255]));
    let path = vault.join("wide.png");
    img.save(&path).unwrap();
    let c = ctx(&vault, &vault);
    let out = read(&c, "wide.png").await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(out.images.len(), 1);
    assert_eq!(out.images[0].media_type, "image/jpeg");
    assert!(out.text.contains("downscaled"), "{}", out.text);
    use base64::Engine as _;
    let sent = base64::engine::general_purpose::STANDARD
        .decode(&out.images[0].data)
        .unwrap();
    let decoded = image::load_from_memory(&sent).unwrap();
    assert!(decoded.width() <= 2000 && decoded.height() <= 2000);
}

#[tokio::test]
async fn read_refuses_nul_bytes_as_binary_text() {
    let vault = std::env::temp_dir().join("bnote-nul-binary-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::write(vault.join("data.txt"), b"a\0b").unwrap();
    let c = ctx(&vault, &vault);
    let out = read(&c, "data.txt").await;
    assert!(!out.ok && out.text.contains("binary file"), "{}", out.text);
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn read_extracts_pdf_pages_by_pdfkit() {
    let vault = std::env::temp_dir().join("bnote-pdf-read-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let pdf = sample_pdf("Hello PDF");
    std::fs::write(vault.join("doc.pdf"), pdf).unwrap();
    let c = ctx(&vault, &vault);
    let out = run(
        &c,
        Mode::Auto,
        "Read",
        json!({"file_path": "doc.pdf", "pages": "1"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert!(out.text.contains("Hello PDF"), "{}", out.text);
    assert!(out.text.contains("--- Page 1 ---"), "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Read",
        json!({"file_path": "doc.pdf", "pages": "2"}),
    )
    .await;
    assert!(!out.ok && out.text.contains("out of range"), "{}", out.text);
}

#[tokio::test]
async fn write_and_edit_attach_the_applied_diff_for_the_transcript() {
    use crate::agent::types::DiffKind;
    let vault = std::env::temp_dir().join("bnote-tool-diff-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let c = ctx(&vault, &vault);
    let out = run(
        &c,
        Mode::Auto,
        "Write",
        json!({"file_path": "note.md", "content": "one\ntwo\n"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(out.diff.len(), 2);
    assert!(out.diff.iter().all(|r| r.kind == DiffKind::Add));
    assert_eq!(out.diff[1].new_line, Some(2));

    let out = read(&c, "note.md").await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "note.md", "old_string": "two", "new_string": "TWO"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    let kinds: Vec<DiffKind> = out.diff.iter().map(|r| r.kind).collect();
    assert!(kinds.contains(&DiffKind::Remove) && kinds.contains(&DiffKind::Add));
    let removed = out
        .diff
        .iter()
        .find(|r| r.kind == DiffKind::Remove)
        .expect("removed row");
    let added = out
        .diff
        .iter()
        .find(|r| r.kind == DiffKind::Add)
        .expect("added row");
    assert_eq!(removed.text, "two");
    assert_eq!(removed.old_line, Some(2));
    assert_eq!(added.text, "TWO");
    assert_eq!(added.new_line, Some(2));
}

#[tokio::test]
async fn edit_and_write_stats_stay_exact_on_long_files() {
    let vault = std::env::temp_dir().join("bnote-long-diff-stats-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let c = ctx(&vault, &vault);
    let file = vault.join("long.txt");
    let lines: Vec<String> = (0..800).map(|i| format!("line {i}")).collect();
    std::fs::write(&file, format!("{}\n", lines.join("\n"))).unwrap();

    let out = read(&c, "long.txt").await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "long.txt", "old_string": "line 400", "new_string": "line four hundred"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    let stats = out.diff_stats.expect("edit stats");
    assert_eq!((stats.added, stats.removed), (1, 1));
    assert!(out.diff.len() < 12, "display rows stay local");

    let mut replaced = lines.clone();
    replaced[100] = "line one hundred".into();
    replaced[400] = "line four hundred".into();
    let out = run(
        &c,
        Mode::Auto,
        "Write",
        json!({"file_path": "long.txt", "content": format!("{}\n", replaced.join("\n"))}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    let stats = out.diff_stats.expect("write stats");
    assert_eq!((stats.added, stats.removed), (1, 1));
    assert!(out.diff.len() < 12, "display rows stay local");

    let big: Vec<String> = (0..600).map(|i| format!("new {i}")).collect();
    let out = run(
        &c,
        Mode::Auto,
        "Write",
        json!({"file_path": "big.txt", "content": format!("{}\n", big.join("\n"))}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    let stats = out.diff_stats.expect("new file stats");
    assert_eq!((stats.added, stats.removed), (600, 0));
    assert_eq!(out.diff.len(), 501, "500 rows plus the truncation note");
}

#[tokio::test]
async fn edit_preserves_curly_quotes_and_deleting_a_line_removes_its_newline() {
    let vault = std::env::temp_dir().join("bnote-edit-quote-delete-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let file = vault.join("note.md");
    std::fs::write(&file, "say \u{201C}hi\u{201D}\nkeep\n").unwrap();
    let c = ctx(&vault, &vault);
    let out = read(&c, "note.md").await;
    assert!(out.ok, "{}", out.text);

    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "note.md", "old_string": "\"hi\"", "new_string": "\"bye\""}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "say \u{201C}bye\u{201D}\nkeep\n"
    );

    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "note.md", "old_string": "keep", "new_string": ""}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(
        std::fs::read_to_string(&file).unwrap(),
        "say \u{201C}bye\u{201D}\n"
    );
}

#[tokio::test]
async fn edit_with_empty_old_string_creates_or_fills_only_an_empty_file() {
    let vault = std::env::temp_dir().join("bnote-edit-create-test");
    let _ = std::fs::remove_dir_all(&vault);
    std::fs::create_dir_all(&vault).unwrap();
    let c = ctx(&vault, &vault);

    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "new.md", "old_string": "", "new_string": "hello\n"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(
        std::fs::read_to_string(vault.join("new.md")).unwrap(),
        "hello\n"
    );
    assert_eq!(out.diff_stats.map(|s| (s.added, s.removed)), Some((1, 0)));

    std::fs::write(vault.join("empty.md"), "").unwrap();
    let out = read(&c, "empty.md").await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "empty.md", "old_string": "", "new_string": "filled\n"}),
    )
    .await;
    assert!(out.ok, "{}", out.text);
    assert_eq!(
        std::fs::read_to_string(vault.join("empty.md")).unwrap(),
        "filled\n"
    );

    let out = read(&c, "new.md").await;
    assert!(out.ok, "{}", out.text);
    let out = run(
        &c,
        Mode::Auto,
        "Edit",
        json!({"file_path": "new.md", "old_string": "", "new_string": "overwrite"}),
    )
    .await;
    assert!(
        !out.ok && out.text.contains("already exists"),
        "{}",
        out.text
    );
    assert_eq!(
        std::fs::read_to_string(vault.join("new.md")).unwrap(),
        "hello\n"
    );
}

/// A one-page PDF with a real xref table so PDFKit opens it.
#[cfg(target_os = "macos")]
fn sample_pdf(text: &str) -> Vec<u8> {
    let content = format!("BT /F1 24 Tf 72 720 Td ({text}) Tj ET\n");
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_string(),
        format!("<< /Length {} >>\nstream\n{content}endstream", content.len()),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
    ];
    let mut pdf = b"%PDF-1.4\n".to_vec();
    let mut offsets = Vec::new();
    for (i, obj) in objects.iter().enumerate() {
        offsets.push(pdf.len());
        pdf.extend_from_slice(format!("{} 0 obj\n{obj}\nendobj\n", i + 1).as_bytes());
    }
    let xref_at = pdf.len();
    pdf.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
    pdf.extend_from_slice(b"0000000000 65535 f \n");
    for off in offsets {
        pdf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    pdf.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_at}\n%%EOF\n",
            objects.len() + 1
        )
        .as_bytes(),
    );
    pdf
}
