//! Web tools: fetch, HTML to text, and the preview screenshot path.

use super::*;

pub(super) async fn fetch_url(url: &str) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        // No default UA gets a 403 from many documentation sites.
        .user_agent("bnote-agent/0.1")
        .build()
        .map_err(|e| format!("http client init failed: {e}"))?;
    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("fetch failed: {e}"))?;
    let status = resp.status();
    // Redirects are followed by the client; report where the content came from
    // so the model cites the right URL.
    let final_url = resp.url().to_string();
    if !status.is_success() {
        return Err(format!("fetch failed: HTTP {status} from {final_url}"));
    }
    let mime = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if let Some(len) = resp.content_length() {
        if len > MAX_FETCH_BYTES as u64 {
            return Err(format!(
                "fetch failed: {final_url} is {len} bytes, above the {} MB fetch cap",
                MAX_FETCH_BYTES / (1024 * 1024)
            ));
        }
    }
    let mut body: Vec<u8> = Vec::new();
    let mut capped = false;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("fetch failed: {e}"))?
    {
        if body.len() + chunk.len() > MAX_FETCH_BYTES {
            body.extend_from_slice(&chunk[..MAX_FETCH_BYTES - body.len()]);
            capped = true;
            break;
        }
        body.extend_from_slice(&chunk);
    }
    // Binary bodies (a PDF, an image, a zip) would reach the model as
    // replacement characters; name the type instead of pretending it is text.
    // A server that labels a text file `application/octet-stream` is common
    // (static buckets); valid UTF-8 is the deciding evidence there.
    let textual =
        is_textual_mime(&mime) || (is_opaque_mime(&mime) && std::str::from_utf8(&body).is_ok());
    if !textual {
        return Err(format!(
            "fetch failed: {final_url} is {mime}, not a text page; WebFetch returns text"
        ));
    }
    let raw = String::from_utf8_lossy(&body);
    let text = if mime.contains("html") {
        html_to_text(&raw)
    } else {
        raw.into_owned()
    };
    let note = if capped {
        "\n\n[truncated at 2 MB]"
    } else {
        ""
    };
    Ok(format!(
        "{final_url}\n\n{}{}",
        truncate(&text, MAX_RESULT_BYTES),
        note
    ))
}

/// The Read tool: mtime-keyed dedupe, the byte guard, then `cat -n` output.
///
/// The state is recorded from the stat taken *before* the content, so a file
/// that changes during the read is stored with the older mtime; the next
/// Write/Edit then refuses it as stale instead of accepting content the model
/// never saw.
pub fn html_to_text(html: &str) -> String {
    let fragment = scraper::Html::parse_fragment(html);
    let root = fragment.tree.root();
    let mut out = String::new();
    walk_html(root, &mut out);
    // collapse blank lines
    let mut compact = String::new();
    let mut blank = 0;
    for line in out.lines() {
        let t = line.trim_end();
        if t.is_empty() {
            blank += 1;
            if blank <= 2 {
                compact.push('\n');
            }
        } else {
            blank = 0;
            compact.push_str(t);
            compact.push('\n');
        }
    }
    compact
}

const SKIP_TAGS: &[&str] = &["script", "style", "noscript", "svg", "head", "template"];

fn is_textual_mime(mime: &str) -> bool {
    let base = mime.split(';').next().unwrap_or("").trim();
    base.is_empty()
        || base.starts_with("text/")
        || base.contains("json")
        || base.contains("xml")
        || base.contains("yaml")
        || base.contains("javascript")
        || matches!(
            base,
            "application/toml"
                | "application/graphql"
                | "application/x-sh"
                | "application/sql"
                | "application/x-httpd-php"
                | "application/x-ndjson"
        )
}

/// A type that says nothing about the content. The body decides whether it is
/// text.
fn is_opaque_mime(mime: &str) -> bool {
    let base = mime.split(';').next().unwrap_or("").trim();
    matches!(
        base,
        "" | "application/octet-stream" | "binary/octet-stream" | "application/unknown"
    )
}

pub(super) fn walk_html(node: ego_tree::NodeRef<scraper::Node>, out: &mut String) {
    walk_html_at(node, out, false);
}

/// `raw` keeps a code block's own whitespace: trimming and space-joining every
/// text node turns an indented sample into one unusable line, and highlighted
/// code is a tree of spans.
fn walk_html_at(node: ego_tree::NodeRef<scraper::Node>, out: &mut String, raw: bool) {
    match node.value() {
        scraper::Node::Text(t) => {
            if raw {
                out.push_str(t);
            } else {
                let text = t.trim();
                if !text.is_empty() {
                    out.push_str(text);
                    out.push(' ');
                }
            }
        }
        scraper::Node::Element(el) => {
            if SKIP_TAGS.contains(&el.name()) {
                return;
            }
            let name = el.name();
            if raw {
                if name == "br" {
                    out.push('\n');
                }
                for child in node.children() {
                    walk_html_at(child, out, true);
                }
                return;
            }
            match name {
                "pre" => {
                    out.push_str("\n```\n");
                    for child in node.children() {
                        walk_html_at(child, out, true);
                    }
                    out.push_str("\n```\n");
                    return;
                }
                "code" => {
                    out.push('`');
                    for child in node.children() {
                        walk_html_at(child, out, true);
                    }
                    out.push('`');
                    return;
                }
                // A table's cell boundaries carry meaning; without a separator
                // the cells merge into one sentence.
                "td" | "th" => out.push_str(" | "),
                _ => {}
            }
            if name == "br" {
                out.push('\n');
            }
            let block = matches!(
                name,
                "p" | "div"
                    | "li"
                    | "tr"
                    | "section"
                    | "article"
                    | "h1"
                    | "h2"
                    | "h3"
                    | "h4"
                    | "h5"
                    | "h6"
                    | "blockquote"
                    | "table"
            );
            if block {
                out.push('\n');
            }
            for child in node.children() {
                walk_html_at(child, out, false);
            }
            if block {
                out.push('\n');
            }
        }
        _ => {
            for child in node.children() {
                walk_html_at(child, out, raw);
            }
        }
    }
}

/// preview_html: copies a versioned snapshot of the vault HTML file into the
/// app data directory, then pushes a `creative-preview-updated` event (with the
/// snapshot's file:// URL) to the front end, which drives the native child
/// webview in the center column.
///
/// Why copy instead of previewing the source file: the child webview only
/// reloads when its URL changes, and reloading a same-named file:// URL has
/// unreliable cache behaviour on WKWebView/WebView2. A separate versioned file
/// turns "change the URL" into a reliable reload signal. Leaving the snapshot
/// on disk is harmless (the next preview overwrites it) and helps debugging.
pub(super) async fn preview_html(ctx: &ToolContext, path: &str) -> ToolOutput {
    if !path.to_ascii_lowercase().ends_with(".html") {
        return ToolOutput::text(false, "preview_html accepts only .html files");
    }
    let source = match ctx.resolve(path) {
        Ok(p) => p,
        Err(e) => return ToolOutput::text(false, e),
    };
    let content = match tokio::fs::read_to_string(&source).await {
        Ok(c) => c,
        Err(e) => return ToolOutput::text(false, format!("read failed: {}", e)),
    };
    let version = ctx
        .preview_seq
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = ctx.data_dir.join("creative-preview");
    if let Err(e) = tokio::fs::create_dir_all(&dir).await {
        return ToolOutput::text(false, format!("prepare preview dir failed: {}", e));
    }
    let snapshot = dir.join(format!("preview-{version}.html"));
    if let Err(e) = tokio::fs::write(&snapshot, content).await {
        return ToolOutput::text(false, format!("write preview failed: {}", e));
    }
    let file_url = match tauri::Url::from_file_path(&snapshot) {
        Ok(url) => url.to_string(),
        Err(_) => return ToolOutput::text(false, "could not build the preview URL"),
    };
    if let Some(app) = &ctx.app {
        use tauri::Emitter;
        let _ = app.emit(
            "creative-preview-updated",
            serde_json::json!({ "url": file_url, "source": path, "version": version }),
        );
    }
    // Rendered screenshot: the native layer takes the PNG once the preview
    // webview has loaded this snapshot, and it is fetched back by version here.
    // A missing screenshot (unsupported platform / timeout) only degrades to
    // plain text; the preview itself is unaffected.
    let mut images = Vec::new();
    // A model without vision gets no screenshot: the OpenAI wire would drop it
    // and a strict gateway would reject the turn.
    if ctx.vision.load(Ordering::SeqCst) && ctx.app.is_some() && cfg!(target_os = "macos") {
        if let Some(png) =
            crate::commands::agent::wait_preview_shot(version, std::time::Duration::from_secs(4))
                .await
        {
            use base64::Engine as _;
            images.push(InlineImage {
                media_type: "image/png".into(),
                data: base64::engine::general_purpose::STANDARD.encode(&png),
            });
        }
    }
    let text = if images.is_empty() {
        format!("preview updated: {path}\n[no screenshot this time — the render is on the middle column for the user]")
    } else {
        format!("preview updated: {path}\n[attached] screenshot of the rendered page — check the layout before delivering")
    };
    ToolOutput {
        ok: true,
        text,
        images,
        diff: Vec::new(),
        diff_stats: None,
    }
}

pub(super) fn truncate(s: &str, n: usize) -> String {
    if s.len() <= n {
        s.to_string()
    } else {
        let mut out = s.chars().take(n).collect::<String>();
        out.push_str("\n…[truncated]");
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_to_text_keeps_readable_text_and_drops_embedded_code() {
        let text = html_to_text(
            "<h1>Docs</h1><script>alert('x')</script>\
             <p>Hello <b>world</b></p><style>p{}</style>\
             <noscript>enable js</noscript>",
        );
        assert!(text.contains("Docs"), "{text}");
        assert!(text.contains("Hello world"), "{text}");
        assert!(!text.contains("<b>"), "tags are stripped: {text}");
        assert!(
            !text.contains("alert") && !text.contains("p{}") && !text.contains("enable js"),
            "script, style and noscript bodies are skipped: {text}"
        );
    }

    #[test]
    fn html_to_text_breaks_blocks_and_decodes_entities() {
        let text = html_to_text("<p>first</p><p>second</p><div>third</div>");
        let first = text.find("first").expect("text");
        let second = text.find("second").expect("text");
        let third = text.find("third").expect("text");
        assert!(first < second && second < third, "{text}");
        assert!(
            text[first..second].contains('\n'),
            "block elements start a new line: {text:?}"
        );
        assert!(
            html_to_text("<p>a &amp; b</p>").contains("a & b"),
            "entities are decoded rather than passed through as markup"
        );
    }

    #[test]
    fn html_to_text_keeps_code_indentation_and_fences() {
        let text = html_to_text(
            "<p>before</p><pre><code>fn main() {\n    let x = 1;\n}</code></pre><p>after</p>",
        );
        assert!(text.contains("```"), "code is fenced: {text}");
        assert!(
            text.contains("    let x = 1;"),
            "indentation survives: {text:?}"
        );
    }

    #[test]
    fn html_to_text_separates_table_cells() {
        let text = html_to_text("<table><tr><td>a</td><td>b</td></tr></table>");
        assert!(
            text.contains('a') && text.contains('b') && text.contains("|"),
            "cells keep a separator: {text:?}"
        );
    }

    #[test]
    fn binary_content_types_are_not_text_pages() {
        assert!(!is_textual_mime("application/pdf"));
        assert!(!is_textual_mime("image/png"));
        assert!(is_textual_mime("text/html; charset=utf-8"));
        assert!(is_textual_mime("application/json"));
        assert!(is_textual_mime(""));
    }

    #[test]
    fn html_to_text_collapses_runs_of_blank_lines() {
        let text = html_to_text("<p>a</p><br><br><br><br><br><p>b</p>");
        assert!(
            !text.contains("\n\n\n\n"),
            "a run of blank lines collapses to at most two: {text:?}"
        );
        assert!(text.contains('a') && text.contains('b'), "{text:?}");
    }
}
