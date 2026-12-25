//! Tool dispatch by canonical name.

use super::read::*;
use super::web::*;
use super::*;
use crate::agent::search::{GrepOptions, GrepOutput};

pub async fn execute(
    ctx: &ToolContext,
    skills: &crate::agent::skills::SkillRegistry,
    name: &str,
    input: &Value,
    mode: crate::agent::permissions::Mode,
) -> ToolOutput {
    // Tools whose result is richer than text: a rendered screenshot
    // (preview_html), image content (Read) or an applied diff (Write/Edit).
    match canonical(name) {
        "preview_html" => {
            let path = input["path"].as_str().unwrap_or_default();
            return preview_html(ctx, path).await;
        }
        "Read" => return read_tool(ctx, input).await,
        "Computer" => return crate::computer_use::execute(ctx, canonical(name), input).await,
        "Write" => {
            let path = input["file_path"]
                .as_str()
                .or_else(|| input["path"].as_str())
                .unwrap_or_default();
            return write_file(
                ctx,
                path,
                input["content"].as_str().unwrap_or_default(),
                mode,
            )
            .await;
        }
        "Edit" => {
            let path = input["file_path"]
                .as_str()
                .or_else(|| input["path"].as_str())
                .unwrap_or_default();
            let old = input["old_string"].as_str().unwrap_or_default();
            let new = input["new_string"].as_str().unwrap_or_default();
            let replace_all = input["replace_all"].as_bool().unwrap_or(false);
            return edit_file(ctx, path, old, new, replace_all, mode).await;
        }
        _ => {}
    }
    if super::invest::is_invest_tool(canonical(name)) {
        return super::invest::execute(ctx, canonical(name), input).await;
    }
    let (ok, text) = execute_text(ctx, skills, name, input).await;
    ToolOutput::text(ok, text)
}

/// Write: replaces a file atomically, keeps an existing file's encoding and
/// line endings, snapshots the old version and reports what was written with
/// the applied diff for the transcript.
async fn write_file(
    ctx: &ToolContext,
    path: &str,
    content: &str,
    mode: crate::agent::permissions::Mode,
) -> ToolOutput {
    let fail = |msg: String| ToolOutput::text(false, msg);
    let p = match ctx.resolve(path) {
        Ok(p) => p,
        Err(e) => return fail(e),
    };
    if let Err(e) = ctx.ensure_confined(&p, mode) {
        return fail(e);
    }
    let existing = match ctx.writable_file(&p).await {
        Ok(existing) => existing,
        Err(e) => return fail(e),
    };
    let (encoding, eol, before) = match &existing {
        Some(file) => match decode_text(&file.bytes) {
            Ok(decoded) => (decoded.encoding, decoded.eol, decoded.text),
            // The old bytes were an image or another binary the model read:
            // a text Write replaces it as UTF-8 with LF.
            Err(_) => (TextEncoding::Utf8, Eol::Lf, String::new()),
        },
        None => (TextEncoding::Utf8, Eol::Lf, String::new()),
    };
    let bytes = encode_text(content, encoding, eol);
    let backup = existing
        .as_ref()
        .and_then(|file| backup_file(&ctx.data_dir, &p, &file.bytes));
    let expected = existing.as_ref().map(|file| file.mtime);
    if let Some(parent) = p.parent() {
        if let Err(e) = tokio::fs::create_dir_all(parent).await {
            return fail(format!("cannot create {}: {e}", parent.display()));
        }
    }
    let target = p.clone();
    let payload = bytes.clone();
    let written =
        tokio::task::spawn_blocking(move || atomic_write(&target, &payload, expected)).await;
    match written {
        Ok(Ok(())) => {
            ctx.note_written(&p, sha256(&bytes)).await;
            let lines = if content.is_empty() {
                0
            } else {
                content.lines().count()
            };
            let mut msg = format!(
                "wrote {} ({lines} lines, {} bytes)",
                p.display(),
                bytes.len()
            );
            if let Some(backup) = backup {
                msg.push_str(&format!("; previous version saved to {}", backup.display()));
            }
            let applied = diff_change(&before, &normalize_lf(content), 3);
            ToolOutput {
                ok: true,
                text: msg,
                images: Vec::new(),
                diff: applied.rows,
                diff_stats: Some(applied.stats),
            }
        }
        Ok(Err(e)) => fail(format!("write failed: {e}")),
        Err(e) => fail(format!("write failed: {e}")),
    }
}

/// Edit: exact replacement with quote-style and trailing-whitespace fallback,
/// atomic write in the file's original encoding/EOL, a backup of the old
/// version, a numbered context window for the model, and the applied diff for
/// the transcript.
async fn edit_file(
    ctx: &ToolContext,
    path: &str,
    old_raw: &str,
    new_raw: &str,
    replace_all: bool,
    mode: crate::agent::permissions::Mode,
) -> ToolOutput {
    let fail = |msg: String| ToolOutput::text(false, msg);
    let old = normalize_lf(old_raw);
    let new = normalize_lf(new_raw);
    if old == new {
        return fail(
            "new_string must differ from old_string: this edit would change nothing".into(),
        );
    }
    let p = match ctx.resolve(path) {
        Ok(p) => p,
        Err(e) => return fail(e),
    };
    if let Err(e) = ctx.ensure_confined(&p, mode) {
        return fail(e);
    }
    let existing = match ctx.writable_file(&p).await {
        Ok(existing) => existing,
        Err(e) => return fail(e),
    };
    if old.is_empty() {
        return create_from_empty_edit(ctx, &p, &new, existing).await;
    }
    let Some(file) = existing else {
        return fail(format!(
            "{} does not exist; use Write to create it",
            p.display()
        ));
    };
    let decoded = match decode_text(&file.bytes) {
        Ok(decoded) => decoded,
        Err(e) => return fail(format!("cannot edit {}: its contents are {e}", p.display())),
    };
    let content = decoded.text;
    let (kind, found) = match edit_matches(&content, &old, replace_all) {
        Ok(value) => value,
        Err(MatchError::Ambiguous(count)) => {
            return fail(format!(
                "old_string occurs {count} times: add more surrounding context to make it unique, or set replace_all: true"
            ))
        }
        Err(MatchError::NotFound(hint)) => {
            return fail(format!(
                "old_string does not exist in the file (Read it first; check whitespace and line endings).{hint}"
            ))
        }
    };
    let line_numbers: Vec<usize> = found
        .iter()
        .map(|m| 1 + content[..m.start].matches('\n').count())
        .collect();
    let first_line = line_numbers[0];
    let mut updated = String::with_capacity(content.len() + new.len() * found.len());
    let mut cursor = 0usize;
    for m in &found {
        let actual_old = &content[m.start..m.end];
        let replacement = if kind == MatchKind::QuoteStyle {
            preserve_quote_style(&old, actual_old, &new)
        } else {
            new.clone()
        };
        // Deleting a line whose old_string has no trailing newline removes
        // that newline too, so the file does not gain a blank line.
        let mut end = m.end;
        if replacement.is_empty() && !old.ends_with('\n') && content[end..].starts_with('\n') {
            end += 1;
        }
        updated.push_str(&content[cursor..m.start]);
        updated.push_str(&replacement);
        cursor = end;
    }
    updated.push_str(&content[cursor..]);

    let encoded = encode_text(&updated, decoded.encoding, decoded.eol);
    let backup = backup_file(&ctx.data_dir, &p, &file.bytes);
    let target = p.clone();
    let payload = encoded.clone();
    let expected = Some(file.mtime);
    let written =
        tokio::task::spawn_blocking(move || atomic_write(&target, &payload, expected)).await;
    match written {
        Ok(Ok(())) => {
            ctx.note_written(&p, sha256(&encoded)).await;
            let changed_lines = if new.is_empty() {
                1
            } else {
                new.matches('\n').count() + 1
            };
            let mut msg = format!(
                "edited {} ({} replacement{}){} at line {first_line}",
                p.display(),
                found.len(),
                if found.len() > 1 { "s" } else { "" },
                kind.note()
            );
            if found.len() > 1 {
                let listed: Vec<String> =
                    line_numbers.iter().take(8).map(usize::to_string).collect();
                msg.push_str(&format!(" (lines {})", listed.join(", ")));
            }
            let window = context_window(&updated, first_line, changed_lines, 3);
            if !window.is_empty() {
                msg.push('\n');
                msg.push_str(&window);
                if msg.ends_with('\n') {
                    msg.pop();
                }
            }
            if let Some(backup) = backup {
                msg.push_str(&format!("\nprevious version saved to {}", backup.display()));
            }
            let applied = diff_change(&content, &updated, 3);
            ToolOutput {
                ok: true,
                text: msg,
                images: Vec::new(),
                diff: applied.rows,
                diff_stats: Some(applied.stats),
            }
        }
        Ok(Err(e)) => fail(format!("write failed: {e}")),
        Err(e) => fail(format!("write failed: {e}")),
    }
}

/// `old_string: ""` creates a new file or fills an existing empty file, the
/// same contract CC, ZCode and grok-build expose. A non-empty existing file
/// is never overwritten through this path.
async fn create_from_empty_edit(
    ctx: &ToolContext,
    p: &std::path::Path,
    new: &str,
    existing: Option<DiskFile>,
) -> ToolOutput {
    let fail = |msg: String| ToolOutput::text(false, msg);
    let (before, encoding, eol, backup, expected) = match existing {
        None => (String::new(), TextEncoding::Utf8, Eol::Lf, None, None),
        Some(file) => {
            let decoded = match decode_text(&file.bytes) {
                Ok(decoded) => decoded,
                Err(e) => {
                    return fail(format!("cannot edit {}: its contents are {e}", p.display()))
                }
            };
            if !decoded.text.trim().is_empty() {
                return fail("Cannot create new file - file already exists.".into());
            }
            let backup = backup_file(&ctx.data_dir, p, &file.bytes);
            (
                decoded.text,
                decoded.encoding,
                decoded.eol,
                backup,
                Some(file.mtime),
            )
        }
    };
    if let Some(parent) = p.parent() {
        if let Err(e) = tokio::fs::create_dir_all(parent).await {
            return fail(format!("cannot create {}: {e}", parent.display()));
        }
    }
    let bytes = encode_text(new, encoding, eol);
    let target = p.to_path_buf();
    let payload = bytes.clone();
    let written =
        tokio::task::spawn_blocking(move || atomic_write(&target, &payload, expected)).await;
    match written {
        Ok(Ok(())) => {
            ctx.note_written(p, sha256(&bytes)).await;
            let lines = if new.is_empty() {
                0
            } else {
                new.lines().count()
            };
            let mut msg = format!(
                "created {} ({lines} lines, {} bytes)",
                p.display(),
                bytes.len()
            );
            if let Some(backup) = backup {
                msg.push_str(&format!("; previous version saved to {}", backup.display()));
            }
            let applied = diff_change(&before, new, 3);
            ToolOutput {
                ok: true,
                text: msg,
                images: Vec::new(),
                diff: applied.rows,
                diff_stats: Some(applied.stats),
            }
        }
        Ok(Err(e)) => fail(format!("write failed: {e}")),
        Err(e) => fail(format!("write failed: {e}")),
    }
}

/// Executes a built-in tool. Returns (ok, output).
async fn execute_text(
    ctx: &ToolContext,
    skills: &crate::agent::skills::SkillRegistry,
    name: &str,
    input: &Value,
) -> (bool, String) {
    // The canonical dispatch name: legacy names in restored histories land here
    // through the same table the schema list uses.
    let name = canonical(name);
    match name {
        "LS" => {
            let root = match ctx.root() {
                Ok(r) => r,
                Err(e) => return (false, e),
            };
            // `path` scopes the listing; an empty path keeps the historical
            // whole-workspace default. The traversal itself is bounded in
            // `search::list` (gitignore, no symlinks, entry cap).
            let path = input["path"].as_str().unwrap_or_default().trim();
            let dir = if path.is_empty() {
                root
            } else {
                match ctx.resolve(path) {
                    Ok(p) => p,
                    Err(e) => return (false, e),
                }
            };
            match crate::agent::search::list(&dir).await {
                Ok(text) => (true, text),
                Err(e) => (false, e),
            }
        }
        "Glob" => {
            let pattern = input["pattern"].as_str().unwrap_or_default().to_string();
            if pattern.trim().is_empty() {
                return (false, "pattern must not be empty".into());
            }
            let scope = input["path"]
                .as_str()
                .map(str::trim)
                .filter(|p| !p.is_empty());
            let root = match scope {
                Some(path) => match ctx.resolve(path) {
                    Ok(p) => p,
                    Err(e) => return (false, e),
                },
                None => match ctx.root() {
                    Ok(r) => r,
                    Err(e) => return (false, e),
                },
            };
            if !root.is_dir() {
                return (false, format!("not a directory: {}", root.display()));
            }
            match crate::agent::search::glob(&root, &pattern).await {
                Ok(text) => (true, text),
                Err(e) => (false, e),
            }
        }
        "Grep" => {
            let pattern = input["pattern"].as_str().unwrap_or_default().to_string();
            if pattern.trim().is_empty() {
                return (false, "pattern must not be empty".into());
            }
            // `glob` is the CC name; `include` is the legacy key.
            let include = input["glob"]
                .as_str()
                .or_else(|| input["include"].as_str())
                .map(|s| s.to_string());
            // CC counts entries per mode; `-l` / `-c` are the shell spellings a
            // model reaches for and are read as `output_mode`, like CC does.
            let flag = |key: &str| input[key].as_bool().unwrap_or(false);
            let mode = input["output_mode"].as_str().filter(|m| !m.is_empty());
            let output = match mode {
                Some("content") => GrepOutput::Content,
                Some("files_with_matches") => GrepOutput::Files,
                Some("count") => GrepOutput::Count,
                Some(other) => return (false, format!("invalid output_mode: {other}")),
                None if flag("-l") => GrepOutput::Files,
                None if flag("-c") => GrepOutput::Count,
                // CC's default: which files matched, one path per line.
                None => GrepOutput::Files,
            };
            // A scoped search is what keeps the model out of the shell: the
            // walk starts at `path` instead of the whole project. `file_path`
            // is CC's tolerated alias; a single file is a valid scope.
            let scope = input["path"]
                .as_str()
                .or_else(|| input["file_path"].as_str())
                .map(str::trim)
                .filter(|p| !p.is_empty());
            // Whole numbers >= 0 only; a malformed value must fail loudly
            // instead of silently becoming 0 and returning everything.
            let numbers = (|| -> Result<GrepOptions, String> {
                let number = |key: &str| -> Result<Option<usize>, String> {
                    match input.get(key) {
                        None | Some(Value::Null) => Ok(None),
                        Some(value) => value.as_u64().map(|n| Some(n as usize)).ok_or_else(|| {
                            format!("{key} must be a whole number >= 0, got {value}")
                        }),
                    }
                };
                let context = number("context")?.or(number("-C")?);
                Ok(GrepOptions {
                    include,
                    file_type: input["type"].as_str().map(|s| s.to_string()),
                    output,
                    before: number("-B")?.or(context).unwrap_or(0),
                    after: number("-A")?.or(context).unwrap_or(0),
                    ignore_case: flag("-i"),
                    line_numbers: input["-n"].as_bool().unwrap_or(true),
                    only_matching: flag("-o"),
                    head_limit: number("head_limit")?,
                    offset: number("offset")?.unwrap_or(0),
                    multiline: flag("multiline"),
                    label: scope.map(str::to_string),
                })
            })();
            let options = match numbers {
                Ok(options) => options,
                Err(e) => return (false, e),
            };
            let root = match scope {
                Some(path) => match ctx.resolve(path) {
                    Ok(p) => p,
                    Err(e) => return (false, e),
                },
                None => match ctx.root() {
                    Ok(r) => r,
                    Err(e) => return (false, e),
                },
            };
            match crate::agent::search::grep(&root, &pattern, options).await {
                Ok(text) => (true, text),
                Err(e) => (false, e),
            }
        }
        "WebFetch" => {
            let url = input["url"].as_str().unwrap_or_default().to_string();
            if !url.starts_with("http://") && !url.starts_with("https://") {
                return (false, "invalid url".into());
            }
            match fetch_url(&url).await {
                Ok(text) => (true, text),
                Err(e) => (false, e),
            }
        }
        "read_skill" => {
            // The invest workspace is machine-level (`~/.bnote/invest/`), not
            // the notebook vault; the scope comes from the session, never from
            // the tool input, so one session sees exactly one scope's bundle.
            let Some(scope) = ctx.invest_scope.as_deref() else {
                return (
                    false,
                    "no invest scope: this session is not scoped to an instrument".into(),
                );
            };
            let part = input["part"].as_str().unwrap_or("all");
            // Scope bundles live under the invest root (`~/.bnote/invest`),
            // the same root `skill::read` uses — not inside the vault.
            let root = crate::invest::root_dir();
            match crate::invest::skill::read_bundle(&root, scope) {
                Ok(bundle) => {
                    let text = match part {
                        "skill" => bundle.skill,
                        "memory" => bundle.memory,
                        "versions" => {
                            if bundle.versions.is_empty() {
                                "(no version snapshots yet)".to_string()
                            } else {
                                bundle
                                    .versions
                                    .iter()
                                    .map(|v| format!("v{} — {}", v.version, v.file))
                                    .collect::<Vec<_>>()
                                    .join("\n")
                            }
                        }
                        _ => format!(
                            "# SKILL.md\n\n{}\n\n# MEMORY.md\n\n{}\n\n# versions\n\n{}",
                            bundle.skill,
                            if bundle.memory.trim().is_empty() {
                                "(empty)"
                            } else {
                                &bundle.memory
                            },
                            bundle
                                .versions
                                .iter()
                                .map(|v| format!("v{} — {}", v.version, v.file))
                                .collect::<Vec<_>>()
                                .join("\n")
                        ),
                    };
                    (true, text)
                }
                Err(e) => (false, format!("skill read failed: {}", e)),
            }
        }
        "read_study_content" => {
            let content = ctx.study_content.read().ok().and_then(|g| g.clone());
            match content {
                Some(StudyContent::Pdf { .. }) => (
                    false,
                    "PDF text is no longer extracted: send the page to the assistant as a reading-area screenshot (⌘⇧E)".into(),
                ),
                Some(StudyContent::Url { url, title }) => {
                    let client = match reqwest::Client::builder()
                        .timeout(std::time::Duration::from_secs(30))
                        .build()
                    {
                        Ok(c) => c,
                        Err(e) => return (false, format!("http client init failed: {}", e)),
                    };
                    match client.get(&url).send().await {
                        Ok(resp) => {
                            let body = resp.text().await.unwrap_or_default();
                            (
                                true,
                                format!(
                                    "# {}\n\n{}",
                                    title,
                                    truncate(&html_to_text(&body), 60_000)
                                ),
                            )
                        }
                        Err(e) => (false, format!("fetch failed: {}", e)),
                    }
                }
                None => (false, "no study content is open".into()),
            }
        }
        "Skill" => {
            let skill_name = input["skill"]
                .as_str()
                .or_else(|| input["name"].as_str())
                .unwrap_or_default();
            let args = input["args"].as_str().unwrap_or_default();
            match skills.model_load(skill_name, args) {
                Ok(content) => (true, content),
                Err(e) => (false, e),
            }
        }
        name if super::invest::is_invest_tool(name) => {
            let out = super::invest::execute(ctx, name, input).await;
            (out.ok, out.text)
        }
        _ => (false, format!("unknown tool: {}", name)),
    }
}
