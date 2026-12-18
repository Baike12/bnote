//! Materials unit tests.

use super::import::*;
use super::sessions::*;
use super::*;

#[test]
fn chinese_file_names_become_pinyin_without_tones() {
    assert_eq!(pinyin_slug("机器学习"), "ji_qi_xue_xi");
    assert_eq!(pinyin_slug("深度学习 第2版"), "shen_du_xue_xi_di_2_ban");
}

#[test]
fn dots_and_symbols_become_underscores() {
    assert_eq!(pinyin_slug("LLM-TAP-v2.0"), "llm_tap_v2_0");
    assert_eq!(pinyin_slug("  《论文》  "), "lun_wen");
}

#[test]
fn polyphonic_characters_are_resolved_by_word() {
    // pinyin-pro's word-level dictionary: "yin hang", not "yin xing".
    assert_eq!(pinyin_slug("银行"), "yin_hang");
}

#[test]
fn a_web_url_slug_is_the_domain_plus_the_first_six_characters_of_the_last_segment() {
    assert_eq!(
        url_slug("https://x.com/thedankoe/status/2010751592346030461"),
        "x_com_201075"
    );
    assert_eq!(url_slug("https://www.example.com/"), "example_com");
    assert_eq!(url_slug("https://example.com/a/b"), "example_com_b");
}

#[test]
fn a_pdf_identity_is_vault_relative_so_moving_the_vault_keeps_the_material() {
    let vault = Path::new("/notes/vault");
    let study = StudyContent::Pdf {
        path: "/notes/vault/pdfs/paper.pdf".into(),
        title: "Paper".into(),
    };
    assert_eq!(identity(&study, vault), "pdf:pdfs/paper.pdf");
    // A PDF outside the vault keeps its absolute path (no relative form
    // exists), so two different files cannot collide.
    let outside = StudyContent::Pdf {
        path: "/elsewhere/paper.pdf".into(),
        title: String::new(),
    };
    assert_eq!(identity(&outside, vault), "pdf:/elsewhere/paper.pdf");
}

#[test]
fn a_url_identity_ignores_a_trailing_slash_but_not_the_query() {
    let vault = Path::new("/v");
    let with = StudyContent::Url {
        url: "https://x.com/a/?q=1".into(),
        title: String::new(),
    };
    assert_eq!(identity(&with, vault), "url:https://x.com/a/?q=1");
    let bare = StudyContent::Url {
        url: "https://x.com/a/".into(),
        title: String::new(),
    };
    let same = StudyContent::Url {
        url: "https://x.com/a".into(),
        title: String::new(),
    };
    assert_eq!(identity(&bare, vault), identity(&same, vault));
}

#[test]
fn only_the_weread_hosts_are_recognized_including_www() {
    assert!(is_weread("https://weread.qq.com/web/reader/abc"));
    assert!(is_weread("https://www.weread.qq.com/web/reader/abc"));
    assert!(!is_weread("https://weread.qq.com.evil.test/x"));
    // `host_str` is host-only, so a port does not change the identity.
    assert!(is_weread("http://weread.qq.com:8080/x"));
    assert!(!is_weread("not a url"));
}

#[test]
fn a_slug_is_lower_case_bounded_and_never_empty() {
    assert_eq!(sanitize_slug("Hello__World"), "hello_world");
    assert_eq!(sanitize_slug("  ...  "), "material");
    assert_eq!(sanitize_slug(""), "material");
    // Overlong names are cut to the component budget and never end in a
    // separator (an APFS component limit, not a preference).
    let long = sanitize_slug(&"a".repeat(200));
    assert_eq!(long.chars().count(), MAX_SLUG_CHARS);
    assert!(!long.ends_with('_'));
    assert_eq!(
        sanitize_slug(&format!("{}!", "a".repeat(MAX_SLUG_CHARS))).len(),
        MAX_SLUG_CHARS
    );
}

#[test]
fn a_file_name_keeps_chinese_but_drops_separators_and_leading_dots() {
    assert_eq!(safe_file_name("论 文.pdf"), "论 文.pdf");
    assert_eq!(safe_file_name(r"a/b\c.pdf"), "a_b_c.pdf");
    assert_eq!(safe_file_name("  .hidden.pdf"), "hidden.pdf");
    assert_eq!(safe_file_name("   "), "paper.pdf");
    // 120 characters is the cap; the extension is not preserved specially,
    // the name is simply truncated.
    assert_eq!(safe_file_name(&"x".repeat(200)).chars().count(), 120);
}

#[test]
fn a_conflicting_directory_name_gets_a_numeric_suffix() {
    let mut r = Registry {
        version: 1,
        materials: BTreeMap::new(),
    };
    r.materials.insert(
        "pdf:a.pdf".into(),
        RegistryEntry {
            kind: "pdfs".into(),
            dir: "lun_wen".into(),
            title: String::new(),
            file: String::new(),
        },
    );
    assert_eq!(unique_dir(&r, "pdfs", "pdf:b.pdf", "lun_wen"), "lun_wen-2");
    // Different kinds are independent, so this is not a conflict.
    assert_eq!(unique_dir(&r, "webpages", "url:x", "lun_wen"), "lun_wen");
    // Reusing its own name is not a conflict.
    assert_eq!(unique_dir(&r, "pdfs", "pdf:a.pdf", "lun_wen"), "lun_wen");
}

#[test]
fn importing_a_pdf_lands_in_the_materials_dir_reuses_the_title_and_returns_it_in_place() {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("bnote-material-import-{}", stamp));
    let vault = root.join("vault");
    let src_dir = root.join("src");
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::create_dir_all(&src_dir).unwrap();

    let src = src_dir.join("LLM-TAP-v2.pdf");
    std::fs::write(&src, b"%PDF-1.4 test").unwrap();
    let a = import_pdf_sync(&vault, &src, None).unwrap();
    assert_eq!(a.rel_path, "materials/pdfs/llm_tap_v2/LLM-TAP-v2.pdf");
    assert!(Path::new(&a.pdf_path).is_file());

    // Importing the same file again opens the existing copy instead of
    // creating a -2.
    let b = import_pdf_sync(&vault, &src, None).unwrap();
    assert_eq!(a.pdf_path, b.pdf_path);

    // A Chinese title becomes a pinyin directory.
    let src2 = src_dir.join("论文.pdf");
    std::fs::write(&src2, b"%PDF-1.4 other").unwrap();
    let c = import_pdf_sync(&vault, &src2, Some("论 文")).unwrap();
    assert!(c.rel_path.starts_with("materials/pdfs/lun_wen/"));

    // A PDF already inside the materials directory is returned in place,
    // not copied again.
    let d = import_pdf_sync(&vault, Path::new(&a.pdf_path), None).unwrap();
    assert_eq!(d.pdf_path, a.pdf_path);

    // The registry key is shaped like `identity()`, so ensureMaterial on the
    // copy hits the same directory.
    let state = state_root(&vault);
    let reg = Registry::load(&state.join("materials/index.json"));
    let key = "pdf:state/materials/pdfs/llm_tap_v2/LLM-TAP-v2.pdf";
    let entry = reg
        .materials
        .get(key)
        .expect("the registry must record the imported PDF");
    assert_eq!(entry.dir, "llm_tap_v2");
    assert_eq!(entry.file, "LLM-TAP-v2.pdf");
    // Resolve once more with the same identity rules `ensure` uses; the
    // directory is unchanged.
    let study = StudyContent::Pdf {
        path: a.pdf_path.clone(),
        title: a.title.clone(),
    };
    let info = ensure_material_sync(&vault, &study).unwrap();
    assert_eq!(info.dir, "llm_tap_v2");

    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn weread_uses_the_book_title_while_web_pages_use_the_url_rule() {
    let book = StudyContent::Url {
        url: "https://weread.qq.com/web/reader/abc123".into(),
        title: "三体".into(),
    };
    assert_eq!(desired_slug(&book), "san_ti");
    let shelf = StudyContent::Url {
        url: "https://weread.qq.com/".into(),
        title: "微信读书".into(),
    };
    assert_eq!(desired_slug(&shelf), "weread_qq_com");
    let page = StudyContent::Url {
        url: "https://x.com/thedankoe/status/2010751592346030461".into(),
        title: "x.com".into(),
    };
    assert_eq!(desired_slug(&page), "x_com_201075");
}

#[test]
fn a_local_page_is_named_after_its_file() {
    let page = StudyContent::Url {
        url: "file:///Users/me/learning/01-electron-model.html".into(),
        title: "01-electron-model.html".into(),
    };
    // The URL rule would give `material_01_ele` (no domain to name the
    // directory after); the file stem is what the user recognizes.
    assert_eq!(desired_slug(&page), "01_electron_model");
    assert_eq!(local_page_stem("https://x.com/a"), None);
}

fn tmp_session(name: &str, body: &str) -> PathBuf {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("bnote-session-{}-{}", name, stamp));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("{}.jsonl", name));
    std::fs::write(&path, body).unwrap();
    path
}

/// When the first user message carries a few MB of screenshot, the list
/// cannot read the title and shows "(empty session)": the 16KB head window
/// lands inside the base64 image, so parsing the whole line as JSON fails.
/// Reading the text from the prefix is enough.
#[test]
fn the_title_is_read_even_when_the_first_message_carries_a_large_image() {
    let image = "A".repeat(64 * 1024);
    let body = format!(
        "{{\"type\":\"user\",\"at\":1793000793461,\"text\":\"这里为什么是4倍\",\"images\":[{{\"mediaType\":\"image/png\",\"data\":\"{}\"}}]}}\n",
        image
    );
    let path = tmp_session("big-image", &body);
    let meta = summarize_session(&path).unwrap();
    assert_eq!(meta.title, "这里为什么是4倍");
    assert_eq!(meta.created_at, 1793000793461);
    std::fs::remove_dir_all(path.parent().unwrap()).ok();
}

/// The metadata line is always at the very front and very small: take the
/// title from it directly instead of parsing the user message.
#[test]
fn the_metadata_line_title_wins_over_the_first_user_message() {
    let body = concat!(
        r#"{"type":"meta","at":100,"title":"会话标题","model":{"provider":"anthropic","model":"m","baseUrl":"","maxTokens":1,"contextWindow":2}}"#,
        "\n",
        r#"{"type":"user","at":101,"text":"用户原话"}"#,
        "\n",
        r#"{"type":"assistant","at":102,"text":"回答"}"#,
        "\n"
    );
    let path = tmp_session("meta", body);
    let meta = summarize_session(&path).unwrap();
    assert_eq!(meta.title, "会话标题");
    assert_eq!(meta.created_at, 101);
    std::fs::remove_dir_all(path.parent().unwrap()).ok();
}

/// Legacy records without a metadata line fall back to the user's first
/// sentence; empty files never show up in the list.
#[test]
fn old_records_fall_back_to_the_first_user_message_and_empty_files_are_skipped() {
    let body = concat!(
        r#"{"type":"user","at":1,"text":"  第一行\n第二行  "}"#,
        "\n",
        r#"{"type":"assistant","at":2,"text":"回答"}"#,
        "\n"
    );
    let path = tmp_session("legacy", body);
    assert_eq!(summarize_session(&path).unwrap().title, "第一行 第二行");
    std::fs::remove_dir_all(path.parent().unwrap()).ok();

    let empty = tmp_session("empty", "");
    assert!(summarize_session(&empty).is_none());
    std::fs::remove_dir_all(empty.parent().unwrap()).ok();
}

/// The parent/child relation comes from the metadata line: restart
/// recovery uses it to reattach auxiliary sessions to their root session.
#[test]
fn the_metadata_line_carries_the_parent_relation_and_the_fork_prefix() {
    let body = concat!(
        r#"{"type":"meta","at":100,"title":"↳ 父会话的提问","parent":"s1-0","basedOn":"父会话的提问","forkAt":4}"#,
        "\n",
        r#"{"type":"user","at":101,"text":"子会话的问题"}"#,
        "\n"
    );
    let path = tmp_session("aux", body);
    let meta = summarize_session(&path).unwrap();
    assert_eq!(meta.parent.as_deref(), Some("s1-0"));
    assert_eq!(meta.based_on.as_deref(), Some("父会话的提问"));
    assert_eq!(meta.fork_at, Some(4));
    std::fs::remove_dir_all(path.parent().unwrap()).ok();

    // A root session has none of these three -> None (the frontend treats
    // that as the root).
    let main = tmp_session(
        "main",
        "{\"type\":\"meta\",\"at\":1,\"title\":\"主会话\"}\n",
    );
    let meta = summarize_session(&main).unwrap();
    assert_eq!(meta.parent, None);
    assert_eq!(meta.fork_at, None);
    std::fs::remove_dir_all(main.parent().unwrap()).ok();
}

/// A model-generated title only changes the first-line metadata; the body
/// and the remaining metadata fields are kept as is.
#[test]
fn retitling_only_touches_the_first_metadata_line() {
    let raw = concat!(
        r#"{"type":"meta","at":1,"title":"旧标题","parent":"s1-0","forkAt":2}"#,
        "\n",
        r#"{"type":"user","at":2,"text":"问题"}"#,
        "\n"
    );
    let next = retitle_transcript(raw, "特征值与矩阵对角化");
    let lines: Vec<&str> = next.lines().collect();
    assert_eq!(lines.len(), 2);
    let meta: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
    assert_eq!(meta["title"], "特征值与矩阵对角化");
    assert_eq!(meta["titleSource"], "llm");
    // Retitling must not lose the parent link or the fork point.
    assert_eq!(meta["parent"], "s1-0");
    assert_eq!(meta["forkAt"], 2);
    assert_eq!(lines[1], r#"{"type":"user","at":2,"text":"问题"}"#);

    // Legacy record (no metadata line): one is prepended, the original
    // text is not touched.
    let legacy = "{\"type\":\"user\",\"at\":2,\"text\":\"问题\"}\n";
    let next = retitle_transcript(legacy, "新标题");
    let mut lines = next.lines();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(lines.next().unwrap()).unwrap()["title"],
        "新标题"
    );
    assert_eq!(lines.next().unwrap(), legacy.trim_end());
}

/// The switcher shows what the user last asked, not the generated title: the
/// newest user line wins, collapsed to one line.
#[test]
fn the_last_input_is_the_newest_user_message() {
    let body = concat!(
        r#"{"type":"meta","at":1,"title":"生成的标题"}"#,
        "\n",
        r#"{"type":"user","at":2,"text":"第一问"}"#,
        "\n",
        r#"{"type":"assistant","at":3,"text":"回答"}"#,
        "\n",
        r#"{"type":"user","at":4,"text":"  第二问\n  续行  "}"#,
        "\n",
        r#"{"type":"assistant","at":5,"text":"又回答"}"#,
        "\n"
    );
    let path = tmp_session("last-input", body);
    let meta = summarize_session(&path).unwrap();
    assert_eq!(meta.last_input.as_deref(), Some("第二问 续行"));
    assert_eq!(meta.title, "生成的标题");
    std::fs::remove_dir_all(path.parent().unwrap()).ok();
}

/// Walking backwards crosses whole blocks: a huge assistant round (or several)
/// after the user message must not hide it, and the scan stops at the newest.
#[test]
fn the_last_input_is_found_across_large_blocks() {
    let big = "A".repeat(180 * 1024);
    let body = format!(
        "{}\n{}\n{}\n{}\n",
        r#"{"type":"user","at":1,"text":"旧问题"}"#,
        format_args!(r#"{{"type":"assistant","at":2,"text":"{}"}}"#, big),
        r#"{"type":"user","at":3,"text":"新问题"}"#,
        format_args!(r#"{{"type":"assistant","at":4,"text":"{}"}}"#, big),
    );
    let path = tmp_session("block-span", &body);
    let meta = summarize_session(&path).unwrap();
    assert_eq!(meta.last_input.as_deref(), Some("新问题"));
    std::fs::remove_dir_all(path.parent().unwrap()).ok();
}

/// A huge user line is cut before its closing brace: the text at the head is
/// still read, and an image-only message has a placeholder.
#[test]
fn a_huge_user_line_or_image_only_message_still_yields_an_input() {
    let image = "B".repeat(180 * 1024);
    let body = format!(
        "{}\n{}\n",
        format_args!(
            r#"{{"type":"user","at":1,"text":"看这张图","images":[{{"mediaType":"image/png","data":"{}"}}]}}"#,
            image
        ),
        r#"{"type":"assistant","at":2,"text":"看到了"}"#,
    );
    let path = tmp_session("big-user", &body);
    assert_eq!(
        summarize_session(&path).unwrap().last_input.as_deref(),
        Some("看这张图")
    );
    std::fs::remove_dir_all(path.parent().unwrap()).ok();

    let image_only =
        r#"{"type":"user","at":1,"text":"","images":[{"mediaType":"image/png","data":"AAAA"}]}"#;
    let path = tmp_session("image-only", &format!("{image_only}\n"));
    assert_eq!(
        summarize_session(&path).unwrap().last_input.as_deref(),
        Some("[图片]")
    );
    std::fs::remove_dir_all(path.parent().unwrap()).ok();
}

#[test]
fn deleting_a_material_trashes_its_directory_and_forgets_the_identity() {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("bnote-material-delete-{}", stamp));
    let vault = root.join("vault");
    std::fs::create_dir_all(&vault).unwrap();
    let study = StudyContent::Url {
        url: "https://example.com/post".into(),
        title: "Example".into(),
    };
    // `ensure` only registers: the directory appears when a first
    // annotation / session is written, which the test does by hand.
    let info = ensure_material_sync(&vault, &study).unwrap();
    let dir = state_root(&vault).join(&info.rel_dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("annotations.json"), "[]").unwrap();

    assert!(delete_material_sync(&vault, &study).unwrap());
    assert!(!dir.exists(), "the material directory must be gone");
    // Nothing left to delete, and the identity is forgotten, so opening the
    // page again starts over in a fresh directory of the same name.
    assert!(!delete_material_sync(&vault, &study).unwrap());
    assert_eq!(ensure_material_sync(&vault, &study).unwrap().dir, info.dir);

    std::fs::remove_dir_all(&root).ok();
}
