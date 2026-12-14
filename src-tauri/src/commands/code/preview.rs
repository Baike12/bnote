//! The web pane of code mode: one native child webview per browser tab.
//!
//! It is the same cooperation model as the study preview (a placeholder
//! rectangle + a native view glued to it, see `commands/agent/preview_study.rs`
//! for why it is not an iframe): a site may refuse to be framed, and the app
//! CSP only admits `agent-preview:` frames. The view loads `file://` HTML and
//! http(s) — a dev server such as Vite's is a plain browser view, so its HMR
//! client works unchanged.
//!
//! Tabs are identified by a frontend-chosen label (`code-preview-<id>`); the
//! label is validated here so a renderer bug cannot address arbitrary
//! webviews. A closed tab's view is closed (the WKWebView is freed); a hidden
//! tab is only hidden, so its page state (scroll, SPA route, a running demo)
//! survives tab switches.
//!
//! The page cannot reach app commands (no remote IPC), so it reports the two
//! things the chrome needs — the title (tab strip), and keyboard chords
//! forwarded from inside the page (`bnote-key:` in `document.title`) — over
//! the title channel, exactly like the study preview's key forwarding.

use super::*;
use tauri::webview::PageLoadEvent;

/// Prefix of every code-preview webview label.
const LABEL_PREFIX: &str = "code-preview-";

/// Title-channel prefix for keys pressed inside the page.
const KEY_PREFIX: &str = "bnote-key:";

/// Longest title kept for the tab strip; a page-controlled title must not
/// grow the event payload without bound.
const TITLE_LIMIT: usize = 300;

/// `code-preview-<id>` with a non-zero numeric id; anything else is refused.
fn validate_label(label: &str) -> Result<(), String> {
    let rest = label
        .strip_prefix(LABEL_PREFIX)
        .ok_or_else(|| format!("INVALID_LABEL: {}", label))?;
    let id = rest
        .parse::<u32>()
        .map_err(|_| format!("INVALID_LABEL: {}", label))?;
    if id == 0 {
        return Err(format!("INVALID_LABEL: {}", label));
    }
    Ok(())
}

/// Whether a path names a local HTML document (the only files the pane shows).
fn is_local_html(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("html") || e.eq_ignore_ascii_case("htm"))
}

/// A URL the web pane can show: an http(s) page (a dev server included) or a
/// local HTML file. A local file is read where it is, so its sibling assets
/// load through relative paths.
pub(super) fn parse_preview_url(raw: &str) -> Result<tauri::Url, String> {
    let parsed = tauri::Url::parse(raw.trim()).map_err(|e| format!("INVALID_URL: {}", e))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        "file" => {
            let path = parsed
                .to_file_path()
                .map_err(|_| format!("INVALID_URL: 无法解析本地文件路径({})", raw))?;
            if !is_local_html(&path) {
                return Err(format!("INVALID_URL: 本地文件只支持 .html({})", raw));
            }
            if !path.is_file() {
                return Err(format!("FILE_NOT_FOUND: {}", path.display()));
            }
            Ok(parsed)
        }
        scheme => Err(format!(
            "INVALID_URL: 只支持 http/https 链接或本地 html 文件({})",
            scheme
        )),
    }
}

/// One page title change: the tab strip gets the title, the key channel gets
/// the forwarded chord.
fn emit_title<R: tauri::Runtime>(webview: &tauri::Webview<R>, label: &str, title: &str) {
    use tauri::Emitter;

    if let Some(raw) = title.strip_prefix(KEY_PREFIX) {
        let Ok(payload) = serde_json::from_str::<serde_json::Value>(raw) else {
            return;
        };
        let Some(key) = payload.get("key").and_then(serde_json::Value::as_str) else {
            return;
        };
        if key.is_empty() || key.len() > 80 {
            return;
        }
        let _ = webview.emit_to(
            "main",
            "code-preview-key",
            serde_json::json!({ "label": label, "key": key }),
        );
        return;
    }
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return;
    }
    let capped: String = trimmed.chars().take(TITLE_LIMIT).collect();
    let _ = webview.emit_to(
        "main",
        "code-preview-title",
        serde_json::json!({ "label": label, "title": capped }),
    );
}

/// Shows (creating if needed) the tab's webview at `bounds`, loading `url`.
///
/// Called on first navigation and on every reload/navigate; geometry-only
/// updates go through [`code_preview_set_bounds`].
#[tauri::command]
pub async fn code_preview_show(
    app: tauri::AppHandle,
    label: String,
    url: String,
    bounds: crate::commands::preview::PreviewBounds,
    init_script: String,
) -> CmdResult<()> {
    use tauri::Manager;

    validate_label(&label)?;
    let parsed = parse_preview_url(&url)?;
    if let Some(existing) = app.get_webview(&label) {
        let _ = existing.set_bounds(bounds.rect());
        // Re-showing the pane, a tab switch or a bounds report must not
        // reload the page: the view is a browser tab and keeps its state
        // (scroll, SPA route, a running demo). Only a different URL
        // navigates.
        let same = existing.url().ok().is_some_and(|current| current == parsed);
        if !same {
            existing
                .navigate(parsed)
                .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
        }
        existing
            .show()
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
        // The script is registered as an initialization script at creation,
        // so a navigation re-installs it; evaluating it once more covers the
        // document that was already open (a hot update of the script).
        if !init_script.trim().is_empty() {
            let _ = existing.eval(init_script);
        }
        return Ok(());
    }

    let window = app
        .get_window("main")
        .ok_or_else(|| "WEBVIEW_FAILED: 找不到主窗口".to_string())?;
    let label_for_load = label.clone();
    let label_for_title = label.clone();
    // add_child schedules the build on the main thread and waits for it, so
    // it may only be called from an async command (same constraint as the
    // study preview).
    window
        .add_child(
            tauri::webview::WebviewBuilder::new(&label, tauri::WebviewUrl::External(parsed))
                .initialization_script(init_script)
                // Every in-page navigation (a link, a form, an SPA route)
                // lands here; the address bar follows the real URL.
                .on_page_load(move |webview, payload| {
                    if payload.event() != PageLoadEvent::Finished {
                        return;
                    }
                    use tauri::Emitter;
                    let _ = webview.emit_to(
                        "main",
                        "code-preview-loaded",
                        serde_json::json!({
                            "label": label_for_load,
                            "url": payload.url().to_string(),
                        }),
                    );
                })
                .on_document_title_changed(move |webview, title| {
                    emit_title(&webview, &label_for_title, &title);
                }),
            bounds.position(),
            bounds.size(),
        )
        .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    Ok(())
}

/// Moves/resizes one tab's view (divider drag, notes column toggle, window
/// resize, tab switch).
#[tauri::command]
pub fn code_preview_set_bounds(
    app: tauri::AppHandle,
    label: String,
    bounds: crate::commands::preview::PreviewBounds,
) -> CmdResult<()> {
    use tauri::Manager;

    validate_label(&label)?;
    if let Some(webview) = app.get_webview(&label) {
        webview
            .set_bounds(bounds.rect())
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    Ok(())
}

/// The native view always paints above the DOM, so it is hidden while the
/// code pane covers it, while another tab is active, and while an HTML
/// overlay (settings / palette / switcher) is open.
#[tauri::command]
pub fn code_preview_set_visible(
    app: tauri::AppHandle,
    label: String,
    visible: bool,
) -> CmdResult<()> {
    use tauri::Manager;

    validate_label(&label)?;
    if let Some(webview) = app.get_webview(&label) {
        let result = if visible {
            webview.show()
        } else {
            webview.hide()
        };
        result.map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    Ok(())
}

/// Hands the keyboard to one tab's page (a tab switch made from inside the
/// page: the new view has to become the first responder).
#[tauri::command]
pub fn code_preview_focus(app: tauri::AppHandle, label: String) -> CmdResult<()> {
    use tauri::Manager;

    validate_label(&label)?;
    if let Some(webview) = app.get_webview(&label) {
        webview
            .set_focus()
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    Ok(())
}

/// Closes one tab's view (the tab is gone; its page state goes with it).
#[tauri::command]
pub fn code_preview_close(app: tauri::AppHandle, label: String) -> CmdResult<()> {
    use tauri::Manager;

    validate_label(&label)?;
    if let Some(webview) = app.get_webview(&label) {
        webview
            .close()
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    Ok(())
}

/// Closes every code-preview view: switching or closing the project, and
/// quitting, must not leave pages (and their dev-server connections) behind.
#[tauri::command]
pub fn code_preview_close_all(app: tauri::AppHandle) -> CmdResult<()> {
    use tauri::Manager;

    for (label, webview) in app.webviews() {
        if !label.starts_with(LABEL_PREFIX) {
            continue;
        }
        if let Err(e) = webview.close() {
            eprintln!("[bnote] closing code preview {} failed: {}", label, e);
        }
    }
    Ok(())
}

/// Browser navigation of one tab: back / forward / reload. The page may sit
/// on a route the main window cannot see, so these run in the page itself.
#[tauri::command]
pub fn code_preview_action(app: tauri::AppHandle, label: String, action: String) -> CmdResult<()> {
    use tauri::Manager;

    validate_label(&label)?;
    let script = match action.as_str() {
        "back" => "history.back()",
        "forward" => "history.forward()",
        "reload" => "location.reload()",
        other => return Err(format!("INVALID_ACTION: {}", other)),
    };
    if let Some(webview) = app.get_webview(&label) {
        webview
            .eval(script)
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_are_confined_to_the_code_preview_family() {
        assert!(validate_label("code-preview-1").is_ok());
        assert!(validate_label("code-preview-4294967295").is_ok());
        for bad in [
            "code-preview-",
            "code-preview-0",
            "code-preview-x",
            "study-preview",
            "main",
            "",
        ] {
            assert!(validate_label(bad).is_err(), "{}", bad);
        }
    }

    #[test]
    fn urls_are_http_or_local_html() {
        assert!(parse_preview_url("https://example.com/a").is_ok());
        assert!(parse_preview_url("http://localhost:5173/").is_ok());
        for bad in [
            "javascript:alert(1)",
            "ftp://example.com",
            "data:text/html,<p>x</p>",
            "/not/a/url",
        ] {
            assert!(parse_preview_url(bad).is_err(), "{}", bad);
        }
    }

    #[test]
    fn a_local_file_must_exist_and_be_html() {
        let dir = std::env::temp_dir().join(format!(
            "bnote-preview-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let html = dir.join("report.html");
        std::fs::write(&html, "<p>hi</p>").expect("write");
        let txt = dir.join("notes.txt");
        std::fs::write(&txt, "x").expect("write");
        let ok = format!(
            "file://{}",
            html.to_str().expect("utf8 path").replace(' ', "%20")
        );
        assert!(parse_preview_url(&ok).is_ok());
        assert!(parse_preview_url(&format!("file://{}", txt.display())).is_err());
        assert!(parse_preview_url(&format!("file://{}/missing.html", dir.display())).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
