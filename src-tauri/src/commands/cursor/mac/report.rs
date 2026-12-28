//! Reports from the page: one shape per webview, painted where it applies.

use base64::Engine;
use objc2::rc::Retained;
use objc2_app_kit::NSCursor;
use tauri::Manager;

use super::super::CursorImage;
use super::cursors::{image_cursor, shape_cursor};
use super::install::install;
use super::{repair, OWNED, PENDING, VIEWS};

/// Requests the WKWebView pointer of `label`, so the interceptor can tell which
/// views the pages own. Every report carries one: the registration itself is an
/// event-loop message, and a window whose webview was replaced must not keep a
/// dead view pointer.
fn request_registration(webview: &tauri::Webview, label: &str) {
    let label = label.to_string();
    let _ = webview.with_webview(move |platform| {
        let view = platform.inner() as usize;
        if view == 0 {
            return;
        }
        let previous = VIEWS.with(|views| views.borrow_mut().insert(label.clone(), view));
        // A window whose webview was replaced leaves its old view behind: the
        // entry would name a view that no longer exists.
        if let Some(previous) = previous.filter(|previous| *previous != view) {
            OWNED.with(|owned| owned.borrow_mut().remove(&previous));
        }
        let pending = PENDING.with(|pending| pending.borrow_mut().remove(&label));
        if let Some(cursor) = pending {
            OWNED.with(|owned| owned.borrow_mut().insert(view, cursor));
            repair(false);
        }
    });
}

/// The cursor one report paints: the picture when it decodes, the reported CSS
/// fallback shape otherwise — a `url(...)` cursor always names the shape the
/// page wants when no usable image arrives.
fn report_cursor(shape: &str, image: Option<&CursorImage>) -> *mut NSCursor {
    image
        .and_then(image_cursor)
        .unwrap_or_else(|| shape_cursor(shape))
}

/// Stores one shape for the reporting page and paints it when the pointer is
/// over that page.
fn apply_report(label: &str, shape: &str, image: Option<&CursorImage>) {
    let cursor_ptr = report_cursor(shape, image);
    let Some(cursor) =
        (unsafe { Retained::retain(cursor_ptr as *const NSCursor as *mut NSCursor) })
    else {
        return;
    };
    let view = VIEWS.with(|views| views.borrow().get(label).copied());
    match view {
        Some(view) => {
            OWNED.with(|owned| owned.borrow_mut().insert(view, cursor));
        }
        None => {
            PENDING.with(|pending| pending.borrow_mut().insert(label.to_string(), cursor));
        }
    }
    repair(false);
}

/// Applies one shape report from the calling webview.
pub fn set_pointer_cursor(
    webview: &tauri::Webview,
    shape: &str,
    image: Option<&CursorImage>,
) -> Result<(), String> {
    if let Some(image) = image {
        // Validate on the calling thread so a malformed payload reaches the
        // page as an error instead of silently painting the fallback.
        base64::engine::general_purpose::STANDARD
            .decode(image.data.as_bytes())
            .map_err(|error| format!("CURSOR_IMAGE: {}", error))?;
    }
    install();
    let label = webview.label().to_string();
    request_registration(webview, &label);
    let shape = shape.to_string();
    let image = image.cloned();
    let app = webview.app_handle().clone();
    app.run_on_main_thread(move || apply_report(&label, &shape, image.as_ref()))
        .map_err(|error| format!("CURSOR_REPORT: {}", error))
}

#[cfg(test)]
pub(crate) fn report_cursor_for_test(shape: &str, image: Option<&CursorImage>) -> *mut NSCursor {
    report_cursor(shape, image)
}
