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
    // (preview_html) or image content (Read).
    match canonical(name) {
        "preview_html" => {
            let path = input["path"].as_str().unwrap_or_default();
            return preview_html(ctx, path).await;
        }
        "Read" => return read_tool(ctx, input).await,
        _ => {}
    }
    let (ok, text) = execute_text(ctx, skills, name, input, mode).await;
    ToolOutput::text(ok, text)
}

/// Executes a built-in tool. Returns (ok, output).
async fn execute_text(
    ctx: &ToolContext,
    skills: &crate::agent::skills::SkillRegistry,
    name: &str,
    input: &Value,
    mode: crate::agent::permissions::Mode,
) -> (bool, String) {
    // The canonical dispatch name: legacy names in restored histories land here
    // through the same table the schema list uses.
    let name = canonical(name);
    // CC-style param names with the legacy keys as fallbacks.
    let path_param = || {
        input["file_path"]
            .as_str()
            .or_else(|| input["path"].as_str())
            .unwrap_or_default()
            .to_string()
    };
    match name {
        "Write" => {
            let path = path_param();
            let content = input["content"].as_str().unwrap_or_default();
            match ctx.resolve(&path) {
                Ok(p) => {
                    if let Err(e) = ctx.ensure_confined(&p, mode) {
                        return (false, e);
                    }
                    if let Err(e) = ctx.writable_mtime(&p).await {
                        return (false, e);
                    }
                    if let Some(parent) = p.parent() {
                        if let Err(e) = tokio::fs::create_dir_all(parent).await {
                            return (false, format!("cannot create {}: {e}", parent.display()));
                        }
                    }
                    match tokio::fs::write(&p, content).await {
                        Ok(()) => {
                            ctx.note_written(&p).await;
                            (
                                true,
                                format!("wrote {} ({} bytes)", p.display(), content.len()),
                            )
                        }
                        Err(e) => (false, format!("write failed: {}", e)),
                    }
                }
                Err(e) => (false, e),
            }
        }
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
            match ctx.root() {
                Ok(root) => match crate::agent::search::glob(&root, &pattern).await {
                    Ok(text) => (true, text),
                    Err(e) => (false, e),
                },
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
            let output = match input["output_mode"].as_str() {
                None | Some("") | Some("content") => GrepOutput::Content,
                Some("files_with_matches") => GrepOutput::Files,
                Some("count") => GrepOutput::Count,
                Some(other) => return (false, format!("invalid output_mode: {other}")),
            };
            let options = GrepOptions {
                include,
                output,
                // `context` is the CC name; `-C` is the flag spelling.
                context: input["context"]
                    .as_u64()
                    .or_else(|| input["-C"].as_u64())
                    .unwrap_or(0) as usize,
                ignore_case: input["-i"].as_bool().unwrap_or(false),
                head_limit: input["head_limit"].as_u64().map(|n| n as usize),
            };
            // A scoped search is what keeps the model out of the shell: the
            // walk starts at `path` instead of the whole project.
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
        "Edit" => {
            let path = path_param();
            let old = input["old_string"].as_str().unwrap_or_default();
            let new = input["new_string"].as_str().unwrap_or_default();
            let replace_all = input["replace_all"].as_bool().unwrap_or(false);
            if old.is_empty() {
                return (
                    false,
                    "old_string must not be empty (use Write for a new file)".into(),
                );
            }
            match ctx.resolve(&path) {
                Ok(p) => {
                    if let Err(e) = ctx.ensure_confined(&p, mode) {
                        return (false, e);
                    }
                    if let Err(e) = ctx.writable_mtime(&p).await {
                        return (false, e);
                    }
                    match tokio::fs::read_to_string(&p).await {
                        Ok(content) => {
                            let hits = content.matches(old).count();
                            if hits == 0 {
                                (false, "old_string does not exist in the file (Read it first; check whitespace and line endings)".into())
                            } else if hits > 1 && !replace_all {
                                (false, format!("old_string occurs {hits} times: add more surrounding context to make it unique, or set replace_all: true"))
                            } else {
                                let updated = if replace_all {
                                    content.replace(old, new)
                                } else {
                                    content.replacen(old, new, 1)
                                };
                                match tokio::fs::write(&p, updated).await {
                                    Ok(()) => {
                                        ctx.note_written(&p).await;
                                        (
                                            true,
                                            format!(
                                                "edited {} ({} replacement{})",
                                                p.display(),
                                                if replace_all { hits } else { 1 },
                                                if replace_all && hits > 1 { "s" } else { "" }
                                            ),
                                        )
                                    }
                                    Err(e) => (false, format!("write failed: {}", e)),
                                }
                            }
                        }
                        Err(e) => (false, format!("read failed: {}", e)),
                    }
                }
                Err(e) => (false, e),
            }
        }
        "read_skill" => {
            // The scope comes from the session, never from the tool input:
            // one session sees exactly one scope's bundle.
            let Some(scope) = ctx.invest_scope.as_deref() else {
                return (
                    false,
                    "no invest scope: this session is not scoped to an instrument".into(),
                );
            };
            let Some(vault) = ctx.vault.as_deref() else {
                return (false, "no vault is open".into());
            };
            let part = input["part"].as_str().unwrap_or("all");
            match crate::invest::skill::read_bundle(std::path::Path::new(vault), scope) {
                Ok(bundle) => {
                    let text = match part {
                        "skill" => bundle.skill,
                        "memory" => bundle.memory,
                        "versions" => {
                            if bundle.versions.is_empty() {
                                "（还没有版本快照）".to_string()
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
                                "（空）"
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
                    "PDF 文本不再提取:请用阅读区截图(⌘⇧E)把页面发给助手".into(),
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
        _ => (false, format!("unknown tool: {}", name)),
    }
}
