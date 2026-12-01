//! The creative-mode live preview and its screenshot capture.

use super::preview_study::PreviewBounds;
use super::*;

/// Label of the creative-mode live preview (agent-generated HTML) embedded
/// in the middle column. Same cooperation model as study-preview ("placeholder
/// rectangle + native child webview"); the two are mutually exclusive
/// (creative mode and study mode are different states of the panel).
const CREATIVE_PREVIEW_LABEL: &str = "creative-preview";

fn parse_preview_file_url(url: &str) -> Result<tauri::Url, String> {
    let parsed = tauri::Url::parse(url.trim()).map_err(|e| format!("INVALID_URL: {}", e))?;
    if parsed.scheme() != "file" {
        return Err(format!("INVALID_URL: 创作预览只接受 file:// URL({})", url));
    }
    Ok(parsed)
}

/// Shows (creating if needed) the creative-mode preview on the middle column.
/// Driven by the `creative-preview-updated` event: every preview_html write
/// lands a new versioned snapshot, and the frontend swaps the URL to reload.
#[tauri::command]
pub async fn show_creative_preview(
    app: tauri::AppHandle,
    url: String,
    bounds: PreviewBounds,
) -> CmdResult<()> {
    use tauri::Manager;

    let parsed = parse_preview_file_url(&url)?;
    if let Some(existing) = app.get_webview(CREATIVE_PREVIEW_LABEL) {
        let _ = existing.set_bounds(bounds.rect());
        existing
            .navigate(parsed)
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
        existing
            .show()
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
        return Ok(());
    }
    let window = app
        .get_window("main")
        .ok_or_else(|| "WEBVIEW_FAILED: 找不到主窗口".to_string())?;
    // add_child must be called from an async command (it schedules onto the
    // main thread and waits; calling it from a sync command deadlocks --
    // same constraint as show_study_preview).
    window
        .add_child(
            tauri::webview::WebviewBuilder::new(
                CREATIVE_PREVIEW_LABEL,
                tauri::WebviewUrl::External(parsed),
            )
            // Once a snapshot finishes loading, take a screenshot for the
            // agent's preview_html (fetched by version number, see the
            // screenshot registry below); navigations that are not snapshot
            // pages (redirects and the like) are not captured.
            .on_page_load(|webview, payload| {
                if payload.event() != PageLoadEvent::Finished {
                    return;
                }
                let Some(version) = preview_version_from_url(payload.url().as_str()) else {
                    return;
                };
                capture_preview_shot(&webview, version);
            }),
            bounds.position(),
            bounds.size(),
        )
        .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    Ok(())
}

#[tauri::command]
pub fn set_creative_preview_bounds(app: tauri::AppHandle, bounds: PreviewBounds) -> CmdResult<()> {
    use tauri::Manager;
    if let Some(webview) = app.get_webview(CREATIVE_PREVIEW_LABEL) {
        webview
            .set_bounds(bounds.rect())
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    Ok(())
}

#[tauri::command]
pub fn set_creative_preview_visible(app: tauri::AppHandle, visible: bool) -> CmdResult<()> {
    use tauri::Manager;
    if let Some(webview) = app.get_webview(CREATIVE_PREVIEW_LABEL) {
        let result = if visible {
            webview.show()
        } else {
            webview.hide()
        };
        result.map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    Ok(())
}

#[tauri::command]
pub fn close_creative_preview(app: tauri::AppHandle) -> CmdResult<()> {
    use tauri::Manager;
    if let Some(webview) = app.get_webview(CREATIVE_PREVIEW_LABEL) {
        webview
            .close()
            .map_err(|e| format!("WEBVIEW_FAILED: {}", e))?;
    }
    Ok(())
}

// ---------- Creative-mode preview screenshots: preview_html returns the render ----------

/// Captured preview screenshots, indexed by snapshot version. The only writer
/// is the preview webview's on_page_load (main thread); the only reader is
/// preview_html (waiting for its own version). Capped at 8: an older version
/// has no waiter left, so evicting the oldest keeps memory from growing.
static PREVIEW_SHOTS: std::sync::LazyLock<Mutex<std::collections::HashMap<u64, Vec<u8>>>> =
    std::sync::LazyLock::new(|| Mutex::new(std::collections::HashMap::new()));
static PREVIEW_SHOT_NOTIFY: tokio::sync::Notify = tokio::sync::Notify::const_new();

pub(super) fn store_preview_shot(version: u64, png: Vec<u8>) {
    if let Ok(mut shots) = PREVIEW_SHOTS.lock() {
        shots.insert(version, png);
        while shots.len() > 8 {
            let Some(oldest) = shots.keys().min().copied() else {
                break;
            };
            shots.remove(&oldest);
        }
    }
    PREVIEW_SHOT_NOTIFY.notify_one();
}

/// Waits for its own version's screenshot after preview_html has been written.
/// Registers the waiter before checking the table: notify_one stores a permit
/// when there is no waiter, so there is no race window between the table
/// lookup and the wait.
pub(crate) async fn wait_preview_shot(version: u64, timeout: Duration) -> Option<Vec<u8>> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let notified = PREVIEW_SHOT_NOTIFY.notified();
        if let Ok(shots) = PREVIEW_SHOTS.lock() {
            if let Some(png) = shots.get(&version) {
                return Some(png.clone());
            }
        }
        tokio::time::timeout_at(deadline, notified).await.ok()?;
    }
}

/// Snapshot file name `preview-{version}.html` -> version number; any other
/// URL (the user's own pages, redirects) returns None and is not captured.
pub(super) fn preview_version_from_url(url: &str) -> Option<u64> {
    let path = url.split(['?', '#']).next()?;
    let name = path.rsplit('/').next()?;
    let digits = name.strip_prefix("preview-")?.strip_suffix(".html")?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

/// Starts the capture from on_page_load (main thread). On macOS: delay 250ms
/// for the first frame's styles and images to settle, then return to the main
/// thread and takeSnapshot the WKWebView, encoding it as PNG for the waiter.
/// The delay uses "thread sleep + run_on_main_thread" instead of
/// dispatch_after: the latter's closure would have to carry the WKWebView
/// pointer across threads (not Send), whereas here the pointer is only
/// obtained and used inside the main-thread closure. Other platforms have no
/// implementation yet, so preview_html falls back to plain text without a
/// screenshot.
fn capture_preview_shot<R: tauri::Runtime>(webview: &tauri::Webview<R>, version: u64) {
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;
        let app = webview.app_handle().clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(250));
            let app2 = app.clone();
            let on_main = move || {
                use tauri::Manager;
                // The preview is closed: no screenshot for this version, and
                // the waiter falls back to plain text on timeout.
                let Some(webview) = app2.get_webview(CREATIVE_PREVIEW_LABEL) else {
                    return;
                };
                let _ = webview.with_webview(move |platform| {
                    let wk = platform.inner() as *mut objc2_web_kit::WKWebView;
                    unsafe { capture_wkwebview_png(wk, version) };
                });
            };
            let _ = app.run_on_main_thread(on_main);
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (webview, version);
    }
}

/// takeSnapshot: the visible viewport is output at 1x (logical points),
/// halving the token cost on the model side while staying readable.
/// Main-thread only; the pointer is owned by the original webview and only
/// borrowed here.
#[cfg(target_os = "macos")]
unsafe fn capture_wkwebview_png(wk: *mut objc2_web_kit::WKWebView, version: u64) {
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep};
    use objc2_foundation::{NSDictionary, NSError, NSNumber};
    use objc2_web_kit::WKSnapshotConfiguration;

    let Some(webview) = (unsafe { Retained::retain(wk) }) else {
        return;
    };
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let config = unsafe { WKSnapshotConfiguration::new(mtm) };
    // snapshotWidth is the logical point width: setting it to the view width
    // yields a 1x output (unset would give a Retina 2x).
    unsafe { config.setSnapshotWidth(Some(&NSNumber::new_f64(webview.bounds().size.width))) };
    let block = block2::RcBlock::new(
        move |image: *mut objc2_app_kit::NSImage, _error: *mut NSError| {
            let Some(image) = (unsafe { Retained::retain(image) }) else {
                return;
            };
            autoreleasepool(|_| {
                // NSImage -> TIFF -> bitmap representation -> PNG data. All three
                // steps are Options: if any step fails, this version's screenshot
                // is dropped and preview_html falls back on timeout.
                let Some(tiff) = image.TIFFRepresentation() else {
                    return;
                };
                let Some(rep) = NSBitmapImageRep::imageRepWithData(&tiff) else {
                    return;
                };
                let Some(png) = (unsafe {
                    rep.representationUsingType_properties(
                        NSBitmapImageFileType::PNG,
                        &NSDictionary::new(),
                    )
                }) else {
                    return;
                };
                store_preview_shot(version, png.to_vec());
            });
        },
    );
    unsafe {
        webview.takeSnapshotWithConfiguration_completionHandler(Some(&config), &block);
    }
}
