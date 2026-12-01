//! The study column's native web preview.

use super::*;

/// Label of the study-mode web preview embedded in the middle column.
///
/// It is a child *webview* of the main window, not an iframe: a site can
/// refuse to be framed (`X-Frame-Options` / CSP `frame-ancestors`), and a
/// child webview is a plain browser view that ignores both. The cost is that
/// it is a native view — it does not take part in DOM layout, so the frontend
/// reports the rectangle of its placeholder element and we keep the native
/// view glued to it.
const STUDY_PREVIEW_LABEL: &str = "study-preview";

/// Label of the standalone preview window (escape hatch when a page misbehaves
/// inside the embedded view).
const STUDY_WINDOW_LABEL: &str = "study-preview-window";

/// Rectangle of the middle column's preview placeholder, in logical pixels
/// relative to the top-left corner of the window's content area — which is
/// what `Element.getBoundingClientRect()` returns.
#[derive(serde::Deserialize)]
pub struct PreviewBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl PreviewBounds {
    pub(super) fn position(&self) -> tauri::LogicalPosition<f64> {
        tauri::LogicalPosition::new(self.x, self.y)
    }

    pub(super) fn size(&self) -> tauri::LogicalSize<f64> {
        tauri::LogicalSize::new(self.width, self.height)
    }

    pub(super) fn rect(&self) -> tauri::Rect {
        tauri::Rect {
            position: tauri::Position::Logical(self.position()),
            size: tauri::Size::Logical(self.size()),
        }
    }
}

/// Whether an absolute path names a local HTML document. Only those are
/// readable in the column: a page from disk is opened in place, never imported.
pub(super) fn is_local_html(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("html") || e.eq_ignore_ascii_case("htm"))
}

/// A URL the study column can show: an http(s) page or a local HTML file.
///
/// A local page is read where it is — a generated report, one's own notes —
/// and the plain navigation is enough for the sibling stylesheet and the
/// relative links to load (measured in an offscreen WKWebView on macOS 26:
/// both work through `loadRequest`, also when the view was on an http page
/// before, so no read-access grant is needed).
pub(super) fn parse_study_url(url: &str) -> Result<tauri::Url, String> {
    let parsed = tauri::Url::parse(url.trim()).map_err(|e| format!("INVALID_URL: {}", e))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        "file" => {
            let path = parsed
                .to_file_path()
                .map_err(|_| format!("INVALID_URL: 无法解析本地文件路径({})", url))?;
            if !is_local_html(&path) {
                return Err(format!("INVALID_URL: 本地文件只支持 .html({})", url));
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

/// Shows (creating if needed) the embedded preview on the middle column.
///
/// Called on mount and whenever the URL changes; a ResizeObserver reports
/// geometry-only updates through [`set_study_preview_bounds`].
///
/// `annotation_script` is the page-side annotation runtime (built by
/// `study/webAnnotations.ts`). It is registered as an initialization script at
/// creation, so every navigation — including links the user clicks inside the
/// page — re-installs it. The script only touches its own DOM/localStorage and
/// reports changes through `document.title`; remote IPC stays closed.
#[tauri::command]
pub async fn show_study_preview(
    app: tauri::AppHandle,
    url: String,
    bounds: PreviewBounds,
    annotation_script: String,
) -> CmdResult<()> {
    use tauri::Manager;

    let parsed = parse_study_url(&url)?;
    if let Some(existing) = app.get_webview(STUDY_PREVIEW_LABEL) {
        let _ = existing.set_bounds(bounds.rect());
        existing
            .navigate(parsed)
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
        existing
            .show()
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
        // The script was registered when the webview was created; install it
        // once more so the current document really has the runtime (after a
        // hot update the script in the old webview may be a stale version).
        if !annotation_script.trim().is_empty() {
            let _ = existing.eval(annotation_script);
        }
        // Pen cursor: the same webview may be reused, so attach it again
        // (idempotent).
        let _ = existing.with_webview(|platform| pen_cursor::attach(platform.inner()));
        return Ok(());
    }

    let window = app
        .get_window("main")
        .ok_or_else(|| "WEBVIEW_FAILED: 找不到主窗口".to_string())?;
    // add_child schedules the build on the main thread and waits for the
    // result, so it may only be called from an async command (calling it
    // from a sync command or an event callback deadlocks; see tauri's
    // WebviewBuilder docs).
    let webview = window
        .add_child(
            tauri::webview::WebviewBuilder::new(
                STUDY_PREVIEW_LABEL,
                tauri::WebviewUrl::External(parsed),
            )
            .initialization_script(annotation_script)
            // After the page loads, tell the main window: re-apply the
            // annotation mode and push the vault's anchors back into the page.
            .on_page_load(|webview, payload| {
                if payload.event() == PageLoadEvent::Finished {
                    let _ = webview.emit_to(
                        "main",
                        "study-preview-loaded",
                        payload.url().to_string(),
                    );
                }
            })
            // Annotation changes in the page are written behind the
            // `bnote-anno:` prefix of document.title.
            // No remote IPC: no web page can reach app commands; this title
            // channel only carries data.
            // WeRead's route tracking (`src/study/weread.ts`) reuses the
            // same channel with the `bnote-weread:` prefix and is dispatched
            // as study-weread-route; titles without a prefix (the page title
            // WeRead sets itself) are ignored.
            .on_document_title_changed(|webview, title| {
                const ANNO_PREFIX: &str = "bnote-anno:";
                const WEREAD_PREFIX: &str = "bnote-weread:";
                // Reading-region shortcuts pressed inside the page (switch to
                // the Agent panel / notes region). Keys in a child webview do
                // not bubble to the main window, so they are forwarded through
                // this existing title channel.
                const KEY_PREFIX: &str = "bnote-key:";
                // Selection translation: the page only sends the text and a
                // request id; the translation happens in Rust (single words hit
                // the built-in dictionary, sentences go through the configured
                // API) and the result is eval'd back into the page's card. That
                // way the page never sees the API key and does not need a
                // detour through the main window and the child webview.
                const TRANSLATE_PREFIX: &str = "bnote-translate:";
                if let Some(raw) = title.strip_prefix(TRANSLATE_PREFIX) {
                    let Ok(payload) = serde_json::from_str::<serde_json::Value>(raw) else {
                        return;
                    };
                    let id = payload
                        .get("id")
                        .and_then(serde_json::Value::as_u64)
                        .unwrap_or(0);
                    let text = payload
                        .get("text")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    // The page generates a document token on every load and
                    // sends it back verbatim with the result, so a late reply
                    // from before a navigation cannot be painted onto the new
                    // page.
                    let doc = payload
                        .get("doc")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    if id == 0 || text.trim().is_empty() || doc.is_empty() || doc.len() > 80 {
                        return;
                    }
                    let doc_lit =
                        serde_json::to_string(&doc).unwrap_or_else(|_| "\"\"".to_string());
                    // Switch off: even a page script forging the title cannot
                    // trigger a lookup or translation.
                    if !PREVIEW_TRANSLATE_ENABLED.load(Ordering::Relaxed) {
                        return;
                    }
                    // Sentences go through a paid API: at most one per 600ms;
                    // single words only hit the built-in dictionary, cost no
                    // quota, and work normally when selected in quick
                    // succession.
                    if matches!(
                        crate::translate::classify(&text),
                        crate::translate::SelectionKind::Sentence
                    ) {
                        let allowed = match PREVIEW_TRANSLATE_LAST.lock() {
                            Ok(mut slot) => {
                                let now = Instant::now();
                                let fresh = match *slot {
                                    Some(last) => {
                                        now.saturating_duration_since(last)
                                            >= Duration::from_millis(600)
                                    }
                                    None => true,
                                };
                                if fresh {
                                    *slot = Some(now);
                                }
                                fresh
                            }
                            Err(_) => false,
                        };
                        if !allowed {
                            let js = format!(
                                "window.__bnoteAnno && window.__bnoteAnno.showTranslation({}, {}, {});",
                                id,
                                doc_lit,
                                serde_json::json!({
                                    "kind": "error",
                                    "message": "翻译请求过于频繁，请稍后再试。",
                                })
                            );
                            let _ = webview.eval(js);
                            return;
                        }
                    }
                    let webview = webview.clone();
                    let data_dir = webview.app_handle().path().app_data_dir().ok();
                    tauri::async_runtime::spawn(async move {
                        let payload = match data_dir {
                            None => serde_json::json!({
                                "kind": "error",
                                "message": "无法定位应用数据目录",
                            }),
                            Some(dir) => {
                                match crate::translate::translate_selection(&dir, &text).await {
                                    Ok(result) => {
                                        serde_json::to_value(result).unwrap_or_else(|_| {
                                            serde_json::json!({
                                                "kind": "error",
                                                "message": "翻译结果序列化失败",
                                            })
                                        })
                                    }
                                    Err(e) => {
                                        serde_json::json!({ "kind": "error", "message": e })
                                    }
                                }
                            }
                        };
                        let js = format!(
                            "window.__bnoteAnno && window.__bnoteAnno.showTranslation({}, {}, {});",
                            id, doc_lit, payload
                        );
                        let _ = webview.eval(js);
                    });
                    return;
                }
                let (event, raw) = if let Some(raw) = title.strip_prefix(ANNO_PREFIX) {
                    ("study-web-annotations", raw)
                } else if let Some(raw) = title.strip_prefix(WEREAD_PREFIX) {
                    ("study-weread-route", raw)
                } else if let Some(raw) = title.strip_prefix(KEY_PREFIX) {
                    ("study-preview-key", raw)
                } else {
                    return;
                };
                let Ok(payload) = serde_json::from_str::<serde_json::Value>(raw) else {
                    return;
                };
                let _ = webview.emit_to("main", event, payload);
            }),
            bounds.position(),
            bounds.size(),
        )
        .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    // The pen cursor lives on the native view: the page CSS only keeps the
    // native cursor keyword, the real pen is swapped in here.
    let _ = webview.with_webview(|platform| pen_cursor::attach(platform.inner()));
    Ok(())
}

/// Sets the page-side annotation tool: `"highlight"` (yellow), `"note"`
/// (blue + in-page note card), or `None` to leave annotation mode.
#[tauri::command]
pub fn set_study_preview_annotation_mode(
    app: tauri::AppHandle,
    mode: Option<String>,
) -> CmdResult<()> {
    use tauri::Manager;
    if let Some(webview) = app.get_webview(STUDY_PREVIEW_LABEL) {
        let arg = match mode.as_deref() {
            Some("highlight") => "\"highlight\"",
            Some("note") => "\"note\"",
            _ => "null",
        };
        webview
            .eval(format!(
                "window.__bnoteAnno && window.__bnoteAnno.setMode({});",
                arg
            ))
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
        // The native pen follows the tool (highlight = yellow pen, text note =
        // blue pen); leaving annotation mode still uses the yellow pen.
        pen_cursor::set_mode(mode.as_deref() == Some("note"));
    }
    Ok(())
}

/// Enables/disables selection translation in the embedded web page.
///
/// Translation and annotation never compete for the same gesture: the page
/// runtime only translates when its annotation mode is `null`, and entering an
/// annotation mode closes any open translation card. This flag is the user's
/// global switch; the annotation tool remains the higher-priority mode.
#[tauri::command]
pub fn set_study_preview_translate(app: tauri::AppHandle, enabled: bool) -> CmdResult<()> {
    PREVIEW_TRANSLATE_ENABLED.store(enabled, Ordering::Relaxed);
    if let Ok(mut slot) = PREVIEW_TRANSLATE_LAST.lock() {
        *slot = None;
    }
    use tauri::Manager;
    if let Some(webview) = app.get_webview(STUDY_PREVIEW_LABEL) {
        webview
            .eval(format!(
                "window.__bnoteAnno && window.__bnoteAnno.setTranslate({});",
                enabled
            ))
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    Ok(())
}

/// Study-mode paging: while focus is in the main window, the command layer
/// forwards PageUp/PageDown to the embedded web page here. The in-page runtime
/// detects the main scroll container itself and scrolls by the configured step.
#[tauri::command]
pub fn scroll_study_preview(app: tauri::AppHandle, delta: i32) -> CmdResult<()> {
    use tauri::Manager;
    if let Some(webview) = app.get_webview(STUDY_PREVIEW_LABEL) {
        let direction = delta.signum();
        if direction != 0 {
            webview
                .eval(format!(
                    "window.__bnoteReader && window.__bnoteReader.page({});",
                    direction
                ))
                .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
        }
    }
    Ok(())
}

/// Pushes the paging step to the in-page runtime (shared by keyboard paging
/// and the top-half gradient).
#[tauri::command]
pub fn set_study_preview_read_step(app: tauri::AppHandle, step: f64) -> CmdResult<()> {
    use tauri::Manager;
    let step = if step.is_finite() {
        step.clamp(0.1, 1.0)
    } else {
        0.5
    };
    if let Some(webview) = app.get_webview(STUDY_PREVIEW_LABEL) {
        webview
            .eval(format!(
                "window.__bnoteReader && window.__bnoteReader.setStep({});",
                step
            ))
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    Ok(())
}

/// Hands keyboard focus to the embedded web page (used by the region-switch
/// command "switch to reading region").
///
/// The native child webview's focus is not part of the main window's DOM:
/// focusing only the main window's placeholder div still keeps the keys from
/// reaching the page. Focusing the native view here hands the keys to the
/// in-page runtime.
#[tauri::command]
pub fn focus_study_preview(app: tauri::AppHandle) -> CmdResult<()> {
    use tauri::Manager;
    if let Some(webview) = app.get_webview(STUDY_PREVIEW_LABEL) {
        webview
            .set_focus()
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    Ok(())
}

/// Pushes the command layer's paging bindings to the in-page runtime (custom
/// shortcuts work inside the web page too).
#[tauri::command]
pub fn set_study_preview_read_keys(
    app: tauri::AppHandle,
    prev: Vec<String>,
    next: Vec<String>,
) -> CmdResult<()> {
    use tauri::Manager;
    if let Some(webview) = app.get_webview(STUDY_PREVIEW_LABEL) {
        let payload = serde_json::json!({ "prev": prev, "next": next });
        webview
            .eval(format!(
                "window.__bnoteReader && window.__bnoteReader.setKeys({}, {});",
                payload["prev"], payload["next"]
            ))
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    Ok(())
}

/// Pushes the reading-region shortcuts that are "forwarded to the main window"
/// to the in-page runtime.
///
/// Web pages and WeRead run in a native child webview, so their keys never
/// bubble to the main window; the in-page runtime matches these keys, writes
/// document.title, and the title channel above turns it into
/// `study-preview-key`.
#[tauri::command]
pub fn set_study_preview_shortcuts(app: tauri::AppHandle, keys: Vec<String>) -> CmdResult<()> {
    use tauri::Manager;
    if let Some(webview) = app.get_webview(STUDY_PREVIEW_LABEL) {
        let list = serde_json::to_string(&keys).unwrap_or_else(|_| "[]".to_string());
        webview
            .eval(format!(
                "window.__bnoteReader && window.__bnoteReader.setHostKeys({});",
                list
            ))
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    Ok(())
}

/// Page zoom of the embedded web page (browser-level: text reflows and the
/// whole page scales).
///
/// The zoom value is owned only by the main window's settings (single
/// writer); here it is translated into the native view's page zoom: on macOS
/// `WKWebView.pageZoom`, on Windows WebView2's `SetZoomFactor` -- both live
/// on the view, so navigating within the same webview does not reset it.
/// The frontend already clamps the range; this clamps it again as a backstop.
#[tauri::command]
pub fn set_study_preview_zoom(app: tauri::AppHandle, zoom: f64) -> CmdResult<()> {
    use tauri::Manager;
    if !zoom.is_finite() {
        return Err("INVALID_ZOOM: 网页缩放必须是有限数值".into());
    }
    let zoom = zoom.clamp(0.5, 3.0);
    if let Some(webview) = app.get_webview(STUDY_PREVIEW_LABEL) {
        webview
            .set_zoom(zoom)
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    Ok(())
}

/// Pushes vault-side anchors into the page (the page merges by id, so this is
/// idempotent and never overwrites newer page-side data).
#[tauri::command]
pub fn merge_study_preview_annotations(
    app: tauri::AppHandle,
    url: String,
    annotations: serde_json::Value,
) -> CmdResult<()> {
    use tauri::Manager;
    if let Some(webview) = app.get_webview(STUDY_PREVIEW_LABEL) {
        let payload = serde_json::json!({ "url": url, "annotations": annotations });
        webview
            .eval(format!(
                "window.__bnoteAnno && window.__bnoteAnno.merge({});",
                payload
            ))
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    Ok(())
}

/// Moves/resizes the embedded preview (window resize, divider drag, sidebar
/// toggle — anything that reflows the middle column).
#[tauri::command]
pub fn set_study_preview_bounds(app: tauri::AppHandle, bounds: PreviewBounds) -> CmdResult<()> {
    use tauri::Manager;
    if let Some(webview) = app.get_webview(STUDY_PREVIEW_LABEL) {
        webview
            .set_bounds(bounds.rect())
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
        // The native view moved: the pen cursor's cached screen rectangle
        // has to be recomputed.
        pen_cursor::refresh();
    }
    Ok(())
}

/// The native view always paints *above* the DOM, so it has to be hidden while
/// an HTML overlay (settings / command palette / quick switcher) is open.
#[tauri::command]
pub fn set_study_preview_visible(app: tauri::AppHandle, visible: bool) -> CmdResult<()> {
    use tauri::Manager;
    if let Some(webview) = app.get_webview(STUDY_PREVIEW_LABEL) {
        let result = if visible {
            webview.show()
        } else {
            webview.hide()
        };
        result.map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
        // Right after showing it again the mouse may not be moving, so draw
        // the pen once immediately instead of waiting for the next move.
        if visible {
            pen_cursor::refresh();
        }
    }
    Ok(())
}

/// Drops the embedded preview (leaving study mode / closing the URL content).
#[tauri::command]
pub fn close_study_preview(app: tauri::AppHandle) -> CmdResult<()> {
    use tauri::Manager;
    // With the preview gone, the page-side translation channel closes too;
    // leftover titles no longer trigger requests.
    PREVIEW_TRANSLATE_ENABLED.store(false, Ordering::Relaxed);
    if let Ok(mut slot) = PREVIEW_TRANSLATE_LAST.lock() {
        *slot = None;
    }
    if let Some(webview) = app.get_webview(STUDY_PREVIEW_LABEL) {
        webview
            .close()
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    // With the view gone: drop the pen takeover, so the main window's own
    // cursor rules take effect immediately.
    pen_cursor::detach();
    Ok(())
}

/// Opens (or re-navigates) the standalone preview window.
///
/// The JS `new WebviewWindow(...)` API reports failures through a
/// `tauri://error` event instead of rejecting, so a failed preview used to be
/// invisible. Creating the window here turns every failure into a real error
/// the frontend can show.
#[tauri::command]
pub async fn open_study_url(app: tauri::AppHandle, url: String) -> CmdResult<()> {
    use tauri::Manager;

    let parsed = parse_study_url(&url)?;
    // A plain webview lookup: `get_webview_window` answers only while the window
    // owns no child webviews (see crate::main_window).
    if let Some(existing) = app.get_webview(STUDY_WINDOW_LABEL) {
        existing
            .navigate(parsed)
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
        let _ = existing.set_focus();
        return Ok(());
    }
    tauri::WebviewWindowBuilder::new(
        &app,
        STUDY_WINDOW_LABEL,
        tauri::WebviewUrl::External(parsed),
    )
    .title("bnote 网页预览")
    .inner_size(1100.0, 820.0)
    .build()
    .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    Ok(())
}
