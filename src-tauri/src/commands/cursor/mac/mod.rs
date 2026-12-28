//! macOS pointer shape ownership.
//!
//! One pointer, one owner. A page owns the shape of its own pixels: the element
//! under the pointer decides the cursor through its CSS, the page resolves that
//! shape and reports it (`report`), and this module paints exactly that shape
//! and re-asserts it whenever macOS may have replaced the cursor behind the
//! app's back. WebKit keeps the views bnote does not drive (`cursors` gives its
//! per-move cursors a stable identity); AppKit keeps its own chrome — cursor
//! rects and drag sessions — and this module stays out of the way there.

mod cursors;
mod install;
mod report;

pub use install::{install, refresh_at_pointer};
pub(crate) use report::set_pointer_cursor;

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicUsize, Ordering};

use objc2::rc::Retained;
#[cfg(test)]
use objc2::runtime::AnyClass;
use objc2::runtime::{AnyObject, Bool, Sel};
use objc2::{msg_send, sel, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSCursor, NSEvent, NSWindow};

use cursors::{core_cursor, stable_image_cursor};

/// The original `-[NSCursor set]` implementation; 0 = not installed yet.
static ORIGINAL_SET: AtomicUsize = AtomicUsize::new(0);
static INSTALLED: AtomicBool = AtomicBool::new(false);
static OBSERVING: AtomicBool = AtomicBool::new(false);

/// The local monitors' retained objects. AppKit keeps a monitor until it is
/// removed and the process ends before that, so the pointers only exist to be
/// non-zero (one install per process).
static REPAIR_MONITOR: AtomicPtr<AnyObject> = AtomicPtr::new(std::ptr::null_mut());
static CLICK_MONITOR: AtomicPtr<AnyObject> = AtomicPtr::new(std::ptr::null_mut());
static SCROLL_MONITOR: AtomicPtr<AnyObject> = AtomicPtr::new(std::ptr::null_mut());

type SetFn = unsafe extern "C-unwind" fn(*mut AnyObject, Sel);

thread_local! {
    /// The cursors the pages reported, keyed by the WKWebView they belong to.
    static OWNED: RefCell<HashMap<usize, Retained<NSCursor>>> = RefCell::new(HashMap::new());
    /// Reports that arrived before their webview registered its WKWebView.
    static PENDING: RefCell<HashMap<String, Retained<NSCursor>>> = RefCell::new(HashMap::new());
    /// Label -> WKWebView pointer.
    static VIEWS: RefCell<HashMap<String, usize>> = RefCell::new(HashMap::new());
    /// The last cursor WebKit set for a view this app does not own.
    static UNOWNED_LAST: RefCell<Option<Retained<NSCursor>>> = const { RefCell::new(None) };
}

// ---------------------------------------------------------------------------
// Who owns the pointer right now
// ---------------------------------------------------------------------------

fn current_cursor() -> *mut NSCursor {
    let current = NSCursor::currentCursor();
    Retained::as_ptr(&current) as *mut NSCursor
}

/// Paints `cursor` through the original implementation, unless it is already
/// the current cursor object.
fn apply_cursor(cursor: *mut NSCursor) {
    let raw = ORIGINAL_SET.load(Ordering::Acquire);
    if raw == 0 || cursor.is_null() || current_cursor() == cursor {
        return;
    }
    let original: SetFn = unsafe { std::mem::transmute(raw) };
    unsafe { original(cursor.cast(), sel!(set)) };
}

/// The topmost window under the pointer, if it belongs to this app.
fn window_at_pointer(mtm: MainThreadMarker) -> Option<Retained<NSWindow>> {
    let mouse = NSEvent::mouseLocation();
    let number = NSWindow::windowNumberAtPoint_belowWindowWithWindowNumber(mouse, 0, mtm);
    if number == 0 {
        return None;
    }
    let app = NSApplication::sharedApplication(mtm);
    let windows = app.windows();
    for index in 0..windows.count() {
        let candidate = windows.objectAtIndex(index);
        if candidate.windowNumber() == number {
            return Some(candidate);
        }
    }
    None
}

/// The cursor an owned page reported for the view under the pointer, if any.
///
/// The topmost view under the pointer is found the way AppKit does: the window
/// that owns the point, a hit test in its content view, then up the superview
/// chain. The first owned web view on that chain owns the pointer.
///
/// Stored view pointers are only ever compared, never dereferenced: a webview
/// that was torn down must not turn a stale pointer into a message.
fn owned_cursor_at_pointer() -> Option<*mut NSCursor> {
    let mtm = MainThreadMarker::new()?;
    if OWNED.with(|owned| owned.borrow().is_empty()) {
        return None;
    }
    let mouse = NSEvent::mouseLocation();
    let window = window_at_pointer(mtm)?;
    let content = window.contentView()?;
    let window_point = window.convertPointFromScreen(mouse);
    let hit_point = match unsafe { content.superview() } {
        Some(superview) => superview.convertPoint_fromView(window_point, None),
        None => window_point,
    };
    let mut node = content.hitTest(hit_point);
    while let Some(current) = node {
        let ptr = Retained::as_ptr(&current) as usize;
        let found = OWNED.with(|owned| {
            owned
                .borrow()
                .get(&ptr)
                .map(|cursor| Retained::as_ptr(cursor) as *mut NSCursor)
        });
        if found.is_some() {
            return found;
        }
        node = unsafe { current.superview() };
    }
    None
}

/// The cursor AppKit's cursor rects currently show under the pointer (window
/// edges, traffic lights, native controls), if any. Over one of those the
/// system owns the pointer and this module must not paint over it.
fn cursor_rect_cursor(app: &NSApplication) -> Option<*mut NSCursor> {
    unsafe {
        let responds: Bool = msg_send![app, respondsToSelector: sel!(_cursorRectCursor)];
        if !responds.as_bool() {
            return None;
        }
        let cursor: *mut NSCursor = msg_send![app, _cursorRectCursor];
        (!cursor.is_null()).then_some(cursor)
    }
}

/// Puts the owner's shape back on screen when the system replaced it (app
/// activation, a window becoming key, a drag ending) — or, for a view this app
/// does not own, the last cursor WebKit asked for there.
fn repair(allow_unowned: bool) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let app = NSApplication::sharedApplication(mtm);
    if !app.isActive() || cursor_rect_cursor(&app).is_some() {
        return;
    }
    if let Some(cursor) = owned_cursor_at_pointer() {
        apply_cursor(cursor);
        return;
    }
    if !allow_unowned {
        return;
    }
    let last = UNOWNED_LAST.with(|slot| {
        slot.borrow()
            .as_ref()
            .map(|cursor| Retained::as_ptr(cursor) as *mut NSCursor)
    });
    if let Some(cursor) = last {
        apply_cursor(cursor);
    }
}

// ---------------------------------------------------------------------------
// The interceptor: WebKit's requests
// ---------------------------------------------------------------------------

/// The implementation installed on `-[NSCursor set]`.
///
/// An owned view's request is dropped: its page is that region's only writer
/// (see the module doc). For every other view the request is passed through
/// with a stable identity — the core cursors WebKit rebuilds per move (the
/// zoom pair, cell, the resize family) become one instance per type, and an
/// image cursor one instance per picture.
unsafe extern "C-unwind" fn bnote_cursor_set(receiver: *mut AnyObject, cmd: Sel) {
    let raw = ORIGINAL_SET.load(Ordering::Acquire);
    if raw == 0 {
        return;
    }
    let original: SetFn = unsafe { std::mem::transmute(raw) };

    // A drag session's cursors belong to AppKit: the drag is outside the page's
    // reach and its cursor must not be swallowed.
    if is_drag_cursor(receiver) {
        paint_unowned(original, receiver.cast(), cmd);
        return;
    }
    if owned_cursor_at_pointer().is_some() {
        return;
    }
    if let Some(type_) = core_cursor_type(receiver) {
        if let Some(stable) = core_cursor(type_) {
            paint_unowned(original, stable, cmd);
            return;
        }
    } else if let Some(stable) = stable_image_cursor(unsafe { &*(receiver as *const NSCursor) }) {
        paint_unowned(original, stable, cmd);
        return;
    }
    paint_unowned(original, receiver.cast(), cmd);
}

/// Passes a request through (deduplicated) and remembers it for the activation
/// repair.
fn paint_unowned(original: SetFn, cursor: *mut NSCursor, cmd: Sel) {
    if current_cursor() == cursor {
        return;
    }
    if let Some(retained) = unsafe { Retained::retain(cursor as *const NSCursor as *mut NSCursor) }
    {
        UNOWNED_LAST.with(|slot| *slot.borrow_mut() = Some(retained));
    }
    unsafe { original(cursor.cast(), cmd) };
}

/// The WebKit core cursor type of `cursor`, or None for AppKit cursors and for
/// the image cursors WebKit builds from a picture.
fn core_cursor_type(cursor: *mut AnyObject) -> Option<isize> {
    unsafe {
        let responds: Bool = msg_send![cursor, respondsToSelector: sel!(cursorType)];
        if !responds.as_bool() {
            return None;
        }
        let type_: isize = msg_send![cursor, cursorType];
        (type_ >= 0).then_some(type_)
    }
}

/// Whether `cursor` is one of AppKit's drag-session cursors.
fn is_drag_cursor(cursor: *mut AnyObject) -> bool {
    let copy = NSCursor::dragCopyCursor();
    if std::ptr::eq(
        Retained::as_ptr(&copy) as *const AnyObject,
        cursor as *const AnyObject,
    ) {
        return true;
    }
    let link = NSCursor::dragLinkCursor();
    std::ptr::eq(
        Retained::as_ptr(&link) as *const AnyObject,
        cursor as *const AnyObject,
    )
}

// ---------------------------------------------------------------------------
// Test surface
// ---------------------------------------------------------------------------

/// Whether `-[NSCursor set]` currently points at this module.
#[cfg(test)]
pub(crate) fn interceptor_installed_for_test() -> bool {
    let Some(cls) = AnyClass::get(c"NSCursor") else {
        return false;
    };
    let Some(method) = cls.instance_method(sel!(set)) else {
        return false;
    };
    method.implementation() as usize == bnote_cursor_set as *const () as usize
}

#[cfg(test)]
pub(crate) fn original_for_test() -> usize {
    ORIGINAL_SET.load(Ordering::SeqCst)
}

#[cfg(test)]
pub(crate) use cursors::{
    arrow_cursor_for_test, core_cursor_for_test, image_cursor_for_test, image_identity_for_test,
    shape_cursor_for_test,
};
#[cfg(test)]
pub(crate) use install::pointer_inside_for_test;
#[cfg(test)]
pub(crate) use report::report_cursor_for_test;
