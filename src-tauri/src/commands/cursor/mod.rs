//! Pointer shape ownership (macOS).
//!
//! One pointer, one owner.
//!
//! **A page owns the shape of its own pixels.** The element under the pointer
//! decides the cursor through its CSS; the page resolves that shape
//! (`lib/pointerShape`) and reports it with `set_pointer_cursor`. This module
//! paints exactly that shape and re-asserts it whenever macOS may have replaced
//! the cursor behind the app's back (app deactivation, a window becoming key,
//! the focus lock changing the window's shape). The platform therefore cannot
//! leave a stale pointer on screen. Window geometry changes also feed the
//! window a synthetic mouse move: the page's cached client coordinates belong
//! to the old frame, so a move is what lets it hit-test the new element under a
//! stationary pointer.
//!
//! Why the page resolves instead of relying on WebKit's own cursor pipeline:
//! the engine re-derives the cursor in its web process on every mouse move and
//! ships it to the UI process, where `PageClientImpl::setCursor` drops it unless
//! the view sits in the active key window, no cursor rect is active, the window
//! is topmost under the mouse, the hit view descends from the web view and a
//! text input context does not hold the event queue. Any of those conditions
//! fails silently: the previous shape stays on screen until some later event
//! happens to pass the same gates (a click's synthetic move is what users see as
//! "clicking once fixes the cursor"). Resolving in the page and painting in the
//! UI process removes every one of those gates from the path.
//!
//! **WebKit keeps the views bnote does not drive** — the embedded preview
//! webviews (study page, creative preview, code web pane) and any other window
//! whose document is not ours. Their WebKit cursor requests pass through; this
//! module only gives the cursors WebKit builds per mouse move a stable identity
//! (a rebuilt `NSCursor` re-set on every move is a flickering pointer) and
//! repairs the cursor after activation. An owned view's requests are ignored:
//! the page is the only writer for its own region.
//!
//! **AppKit keeps its own chrome**: over a cursor rect (window edges, traffic
//! lights, native controls) and during a drag session, the system cursor is the
//! right one and this module stays out of the way.

use crate::commands::CmdResult;

#[cfg(target_os = "macos")]
mod mac;

#[cfg(target_os = "macos")]
pub use mac::{install, refresh_at_pointer};

#[cfg(not(target_os = "macos"))]
pub fn install() {}

#[cfg(not(target_os = "macos"))]
pub fn refresh_at_pointer() {}

/// The image of a `url(...)` cursor: the bytes and the hot spot in pixels.
#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorImage {
    /// Base64 PNG/JPEG bytes.
    pub data: String,
    pub hot_x: f64,
    pub hot_y: f64,
}

/// Reports the pointer shape the calling webview resolved at the pointer.
///
/// Called by `lib/pointerOwner` whenever the resolved shape changes. The shape
/// tokens are the closed set in `lib/pointerShape`; an unknown token paints the
/// arrow. `image` carries the picture of a CSS `url(...)` cursor, with `shape`
/// as its fallback.
#[tauri::command]
pub fn set_pointer_cursor(
    webview: tauri::Webview,
    shape: String,
    image: Option<CursorImage>,
) -> CmdResult<()> {
    #[cfg(target_os = "macos")]
    {
        mac::set_pointer_cursor(&webview, &shape, image.as_ref())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (&webview, &shape, &image);
        Ok(())
    }
}

/// The native side has no UI to look at: its only observable effect is the
/// cursor the window server draws. These are the checks that can run outside
/// the app.
#[cfg(all(test, target_os = "macos"))]
mod tests;
