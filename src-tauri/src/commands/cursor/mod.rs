//! Stable cursors for WKWebView surfaces (macOS).
//!
//! WKWebView rebuilds the platform cursor for CSS on every mouse move and sends
//! it to the UI process (`WebChromeClient::setCursor` ->
//! `PageClientImplMac::setCursor`), which skips `[NSCursor set]` only when the
//! new platform cursor is the **same object** as the current one. AppKit's own
//! cursors (`arrow`, `text`, `pointer`, `crosshair`...) are singletons and
//! compare equal; everything WebKit builds itself is a fresh object on every
//! move and is re-set on every move, which the user sees as a flickering
//! pointer:
//!
//! - `cursor: zoom-in` / `zoom-out` -> a new `WebCustomCursor` each time.
//! - `cursor: url(...)` (the highlight I-beam) -> the same: WebKit decodes the
//!   image and builds a fresh cursor on every move.
//!
//! The interceptor normalizes only the cursors bnote deliberately asks for:
//! WebKit's zoom-in / zoom-out cursors, mapped to AppKit's stable instances,
//! and the one declared image cursor (the highlight I-beam), mapped to an
//! instance built from the same PNG the CSS references. An image cursor is
//! recognized by its size, hot spot **and pixels**, so a picture the CSS did
//! not declare keeps WebKit's identity.
//!
//! Every other cursor goes back to WebKit unchanged. A generic cache keyed by
//! `cursorType` or image data looks attractive, but it makes this process-wide
//! layer a second cursor-state machine: one stale classification is enough to
//! keep a magnifier on the notes column or a hand over the PDF page.
//! Normalizing only known app cursors keeps the element under the pointer as
//! the single owner of every other shape.
//!
//! It never changes **which** cursor the page asked for. The element under the
//! pointer (and the CSS of that element) is the only owner of the cursor
//! appearance: an I-beam over the PDF page or the notes column, a magnifier
//! over a mermaid card, a hand over a button. An earlier design chose the pen
//! from the pointer's rectangle and the annotation mode; that is a second
//! owner that is always one layout update behind (the pointer over the
//! toolbar, a stale rectangle, a Retina-scaled image cursor), which is the
//! class of bug this module now rules out.
//!
//! macOS also replaces the cursor with an arrow when the app is deactivated;
//! that step does not go through `-[NSCursor set]`, so the interceptor cannot
//! see it. The last request is retained and painted again when the app becomes
//! active or the same window becomes key, so the pointer never stays an arrow
//! while it sits still over a zoom card or the editor.
//!
//! The cursor at rest is re-derived in exactly one reliable way: a mouse-move
//! event delivered to the page (`EventHandler::mouseMoved` ->
//! `updateCursor(view, hitTestResult)` -> `ChromeClient::setCursor` ->
//! `PageClientImpl::setCursor` -> `-[NSCursor set]`). A CSS change is not
//! enough. `RenderElement::styleDidChange` only asks for a deferred update
//! (`scheduleCursorUpdate` -> the `CursorUpdate` rendering-update step), and
//! the UI process drops the request unless the view is in the active key
//! window, no cursor-rect cursor is active, the window is topmost under the
//! mouse and the hit view descends from the web view
//! (`PageClientImpl::setCursor`). A click that changes a tool changes the CSS
//! under a pointer that did not move, so the pre-click shape stays until a
//! move happens.
//!
//! WebKit works around the same gap for elements moving under a stationary
//! pointer by feeding the page a synthetic mouse move
//! (`WKFullScreenWindowController.mm`, FIXME 53342). bnote does the same after
//! every click, after every wheel event (scrolling moves the content under a
//! pointer that does not move, and WebKit does not schedule a cursor update
//! for a scroll: `scheduleCursorUpdate` is called from style changes only),
//! after the focus lock and its restore, and when the app becomes active:
//! `refresh_at_pointer` posts that move through the app's event queue. The CSS
//! keeps owning the shape; this module only asks for the hit test.

#[cfg(target_os = "macos")]
mod mac;

#[cfg(target_os = "macos")]
pub use mac::{install, refresh_at_pointer};

#[cfg(not(target_os = "macos"))]
pub fn install() {}

#[cfg(not(target_os = "macos"))]
pub fn refresh_at_pointer() {}

/// The interceptor has no UI to look at and no JS caller: it lives entirely in
/// the UI process's `-[NSCursor set]`, and its only observable effect is drawn
/// by the window server. These are the checks that can run outside the app —
/// they pin the one condition every other branch depends on.
#[cfg(all(test, target_os = "macos"))]
mod tests;
