//! Stable cursors for WKWebView surfaces (macOS).
//!
//! Two layers, one owner each.
//!
//! **The page's CSS owns the shape.** The element under the pointer (and the
//! CSS of that element) decides whether it is an I-beam, a hand or a
//! magnifier. This module never chooses a shape and never replaces one cursor
//! with a different picture. An earlier design chose the pen from the pointer's
//! rectangle and the annotation mode; that is a second owner that is always one
//! layout update behind, which is the class of bug this module rules out.
//!
//! **This module owns identity.** WKWebView rebuilds the platform cursor for
//! CSS on every mouse move and sends it to the UI process
//! (`WebChromeClient::setCursor` -> `PageClientImplMac::setCursor`), which skips
//! `[NSCursor set]` only when the new platform cursor is the **same object** as
//! the current one. AppKit's own cursors (`arrow`, `text`, `pointer`,
//! `crosshair`...) are singletons and compare equal; everything WebKit builds
//! itself is a fresh object on every move and is re-set on every move, which the
//! user sees as a flickering pointer:
//!
//! - `cursor: zoom-in` / `zoom-out` -> a new `WebCustomCursor` each time; mapped
//!   to AppKit's stable zoom instances.
//! - `cursor: url(...)` -> WebKit decodes the image and builds a fresh cursor on
//!   every move; every image cursor is reduced to one instance per
//!   `(size, hot spot, pixels)`.
//!
//! Identity is content, never classification: the retained instance was built
//! by WebKit from the same bytes, so a cache lookup cannot substitute another
//! picture. That is why a generic image cache is safe here while caching core
//! cursors by `cursorType` is not — one core type can carry different images.
//!
//! macOS also replaces the cursor with an arrow when the app is deactivated;
//! that step does not go through `-[NSCursor set]`, so the interceptor cannot
//! see it. The last request is retained and painted again when the app becomes
//! active or the same window becomes key, so the pointer never stays an arrow
//! while it sits still over a zoom card or the editor.
//!
//! **Refresh is a platform adaption.** The cursor at rest is re-derived in
//! exactly one reliable way: a mouse-move event delivered to the page
//! (`EventHandler::mouseMoved` -> `updateCursor(view, hitTestResult)` ->
//! `ChromeClient::setCursor` -> `PageClientImpl::setCursor` -> `-[NSCursor set]`).
//! A CSS change alone is not enough: `RenderElement::styleDidChange` only asks
//! for a deferred update (`scheduleCursorUpdate` -> the `CursorUpdate`
//! rendering-update step), and the UI process drops the request unless the view
//! is in the active key window, no cursor-rect cursor is active, the window is
//! topmost under the mouse and the hit view descends from the web view
//! (`PageClientImpl::setCursor`).
//!
//! WebKit works around the same gap for elements moving under a stationary
//! pointer by feeding the page a synthetic mouse move
//! (`WKFullScreenWindowController.mm`, FIXME 53342). bnote does the same after
//! every click, after every wheel event, after the focus lock and its restore,
//! and when the app becomes active: `refresh_at_pointer` posts that move through
//! the app's event queue. The frontend calls the `refresh_pointer_cursor`
//! command when a state change replaces the cursor under a stationary pointer
//! without a pointer event (leaving the highlight tool with Esc, cancelling a
//! crop, releasing a gesture). The CSS keeps owning the shape; this module only
//! asks for the hit test.

use crate::commands::CmdResult;

#[cfg(target_os = "macos")]
mod mac;

#[cfg(target_os = "macos")]
pub use mac::{install, refresh_at_pointer};

#[cfg(not(target_os = "macos"))]
pub fn install() {}

#[cfg(not(target_os = "macos"))]
pub fn refresh_at_pointer() {}

/// Re-hit-tests the cursor at the pointer's resting location.
///
/// Call this from every state change that replaces the CSS under a pointer
/// that may not move; a pointer event already triggers the hit test on its own.
/// The hit test needs the main thread (AppKit), and running it through the
/// event queue also lands it after the frontend's state commit.
#[tauri::command]
pub fn refresh_pointer_cursor(app: tauri::AppHandle) -> CmdResult<()> {
    app.run_on_main_thread(refresh_at_pointer)
        .map_err(|e| format!("MAIN_THREAD: {e}"))
}

/// The interceptor has no UI to look at and no JS caller: it lives entirely in
/// the UI process's `-[NSCursor set]`, and its only observable effect is drawn
/// by the window server. These are the checks that can run outside the app —
/// they pin the one condition every other branch depends on.
#[cfg(all(test, target_os = "macos"))]
mod tests;
