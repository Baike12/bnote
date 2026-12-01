//! NSWindow level/behavior helpers and the main-thread hop.

use super::*;

pub(super) fn native_level(ns: *mut AnyObject) -> isize {
    unsafe { msg_send![ns, level] }
}

pub(super) fn set_native_level(ns: *mut AnyObject, level: isize) {
    unsafe { msg_send![ns, setLevel: level] }
}

pub(super) fn native_behavior(ns: *mut AnyObject) -> usize {
    unsafe { msg_send![ns, collectionBehavior] }
}

pub(super) fn set_native_behavior(ns: *mut AnyObject, behavior: usize) {
    unsafe { msg_send![ns, setCollectionBehavior: behavior] }
}

pub(super) fn native_style_mask(ns: *mut AnyObject) -> usize {
    unsafe { msg_send![ns, styleMask] }
}

/// Changes the styleMask.
///
/// Deliberately **not** using tao's `set_decorations`: it changes the mask
/// asynchronously through GCD, and that late change would overwrite our
/// exact restore value (tao only gives
/// Titled|Closable|Miniaturizable|Resizable, dropping FullSizeContentView,
/// so the overlay title bar is gone and a native title bar appears at the
/// top of the window). We change it synchronously ourselves -- we are on
/// the main thread anyway (`setStyleMask:` is only safe on the main thread).
///
/// The first responder is not handed back here: see
/// `hand_keyboard_back`. Every caller of this function has to pair the two.
pub(super) fn set_style_mask(ns: *mut AnyObject, mask: usize) {
    unsafe {
        let _: () = msg_send![ns, setStyleMask: mask];
    }
}

/// Hands the keyboard back after a style mask change, unless a view still
/// holds it.
///
/// AppKit leaves the window itself as the first responder when the mask
/// change dropped the focused view; that is the state in which the window
/// answers no keystrokes ("key handling will break at least until the
/// window is clicked again", tao's own comment). Anything else that still
/// holds the responder — the main webview, or the child webview of a page
/// the user is typing into — is left untouched: stealing the responder from
/// a field the user is in would be its own interruption.
pub(super) fn hand_keyboard_back(app: &AppHandle, ns: *mut AnyObject) {
    let first: *mut AnyObject = unsafe { msg_send![ns, firstResponder] };
    if !first.is_null() {
        let is_window: bool = unsafe { msg_send![first, isKindOfClass: class!(NSWindow)] };
        if !is_window {
            return;
        }
    }
    focus_webview(app);
}

/// Makes the main webview the first responder.
///
/// `makeFirstResponder` needs a view that is inside the window. The main
/// webview is wrapped by wry in a parent view that wry installs as the
/// window's content view, so tao's `ns_view` — the view this module used to
/// make first responder — is detached by then and the call does nothing.
/// The window is then left without a first responder after `setStyleMask:`
/// and reads as frozen until the page is clicked once. Ask the webview
/// itself for focus instead; that is exactly what wry does when it creates
/// it.
///
/// The focus is applied through the event loop, which is the ordering the
/// restore needs anyway: the style mask change lands first, the responder
/// follows.
pub(super) fn focus_webview(app: &AppHandle) {
    use tauri::Manager;
    let Some(webview) = app.get_webview("main") else {
        eprintln!("focus: main webview is gone, the keyboard stays unassigned");
        return;
    };
    if let Err(e) = webview.set_focus() {
        eprintln!("focus: handing the keyboard to the webview failed: {e}");
    }
}

/// The styleMask of a borderless window: the same value tao's "no
/// decorations" branch uses.
pub(super) fn borderless_mask() -> usize {
    (NSWindowStyleMask::Borderless | NSWindowStyleMask::Resizable).0 as usize
}

/// Runs a block of AppKit work on the main thread and waits for it.
///
/// AppKit is not thread safe. Tauri's synchronous commands run on the thread
/// the IPC arrived on (usually the main thread), but a command may also be
/// called from elsewhere, so everything goes through here instead of
/// gambling on the thread at each call site. Already on the main thread
/// means run it directly, so we never wait on ourselves.
pub(super) fn on_main_thread<T: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    if objc2::MainThreadMarker::new().is_some() {
        return f();
    }
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| format!("MAIN_THREAD: {}", e))?;
    match rx.recv_timeout(Duration::from_secs(3)) {
        Ok(result) => result,
        Err(e) => Err(format!("MAIN_THREAD_TIMEOUT: {}", e)),
    }
}

/// Reads the main window's current level, on the main thread.
///
/// `None` when the window is gone or the native handle is unavailable; the
/// caller treats that as "not locked".
pub(super) fn window_level(app: &AppHandle) -> Option<isize> {
    let app = app.clone();
    let inner_app = app.clone();
    on_main_thread(&app, move || {
        let win = main_window(&inner_app).ok_or("NO_WINDOW")?;
        let ns = win.ns_window().map_err(|e| format!("ns_window: {e}"))? as *mut AnyObject;
        Ok(native_level(ns))
    })
    .ok()
}
