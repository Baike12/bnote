//! Stable cursors for WKWebView surfaces (macOS).
//!
//! On every mouse move the web process sends the whole Cursor to the UI process
//! over IPC (`WebChromeClient::setCursor` -> `PageClientImplMac::setCursor`),
//! and the latter skips `[NSCursor set]` only when the newly built platform
//! cursor is the **same object** as the current one (`PageClientImplMac.mm`
//! compares pointers). Only AppKit's own cursors are singletons
//! (`arrow`/`text`/`pointer`/`crosshair`/grab...), so for them the comparison
//! holds and the cursor is never re-set. Everything WebKit builds itself is a
//! new object on every move and is re-set on every move, which the user sees
//! as a flickering pointer:
//!
//! - `cursor: zoom-in` / `zoom-out`: `Cursor::platformCursor()` allocates a new
//!   `WebCustomCursor` each time (`CursorMac.mm`). This is the mermaid zoom
//!   card (agent transcript and the code pane's markdown preview).
//! - `cursor: url(...) 12 22`: `createCustomCursor` builds a new NSCursor (and
//!   a new NSImage) each time. This is the PDF highlighter's pen.
//!
//! Both are fixed at the in-process `-[NSCursor set]` (the UI process is this
//! process), without changing what the page asks for:
//!
//! - Core cursors are cached per core type: the first instance WebKit hands us
//!   is kept and painted instead of the next new one, so the pointer stops
//!   changing identity from move to move.
//! - The PDF pen (the app's only CSS image cursor, identified by its own 24x24
//!   image and 12 22 hot spot) is replaced by the pre-built pen NSCursor.
//!
//! The study mode web page goes one step further: the page CSS only uses a
//! native keyword (`crosshair`, see installCursorSheet in
//! study/webAnnotationRuntime.ts), and every cursor request inside the child
//! webview is replaced with **the same** pen for the whole visit (the same PNG
//! and hot spot 12 22 as the PDF reader). That takeover is process-wide, so it
//! is double gated on "the pointer is inside the child webview rect" plus "the
//! webview is visible"; the rest of the main window is unaffected.

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU64, AtomicUsize, Ordering};

    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
    use objc2::{class, define_class, msg_send, sel, AnyThread, MainThreadMarker};
    use objc2_app_kit::{
        NSApplication, NSApplicationDidBecomeActiveNotification, NSCursor, NSEvent, NSImage,
        NSView, NSWindow, NSWindowDidBecomeKeyNotification, NSWindowDidChangeScreenNotification,
        NSWindowDidMoveNotification, NSWindowDidResizeNotification,
    };
    use objc2_foundation::{
        NSData, NSNotification, NSNotificationCenter, NSObject, NSPoint, NSSize,
    };

    /// The same image as the PDF reader (the `?inline` variant is for the page;
    /// this one is for the native side).
    const PEN_HIGHLIGHT_PNG: &[u8] =
        include_bytes!("../../../src/assets/cursors/pdf-highlight.png");
    const PEN_NOTE_PNG: &[u8] = include_bytes!("../../../src/assets/cursors/pdf-note.png");
    const PEN_SIZE: f64 = 24.0;
    /// Tip position inside the image (origin at the top left), matching the
    /// `12 22` in the CSS.
    const HOTSPOT_X: f64 = 12.0;
    const HOTSPOT_Y: f64 = 22.0;

    /// The original `-[NSCursor set]` implementation; 0 = not installed yet.
    static ORIGINAL_SET: AtomicUsize = AtomicUsize::new(0);
    static INSTALLED: AtomicBool = AtomicBool::new(false);
    /// The study mode web view (WKWebView), dereferenced only on the main thread.
    static WEBVIEW: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
    static PEN_HIGHLIGHT: AtomicPtr<NSCursor> = AtomicPtr::new(std::ptr::null_mut());
    static PEN_NOTE: AtomicPtr<NSCursor> = AtomicPtr::new(std::ptr::null_mut());
    /// Whether the current annotation tool is a text annotation (blue pen);
    /// everything else uses the highlighter (yellow pen).
    static NOTE_MODE: AtomicBool = AtomicBool::new(false);
    static OBSERVING: AtomicBool = AtomicBool::new(false);
    /// The web view's rect in screen coordinates. The hot path (every
    /// `-[NSCursor set]`) only reads this cache and does arithmetic; window
    /// move/resize and view re-layout recompute it through notifications or
    /// refresh(). Never query the WindowServer here: `windowNumberAtPoint`
    /// measured 27.7 us per call, and the cursor set happens on every mouse
    /// move and in every post-layout cursor recomputation.
    static RECT: [AtomicU64; 4] = [
        AtomicU64::new(0),
        AtomicU64::new(0),
        AtomicU64::new(0),
        AtomicU64::new(0),
    ];
    static RECT_VALID: AtomicBool = AtomicBool::new(false);
    /// One cached platform cursor per WebKit core cursor type (`cursorType`).
    /// WebKit allocates a fresh core cursor on every mouse move; painting one
    /// instance per type removes the identity change that made the zoom cursor
    /// flicker. Indexed by the type value WebKit reports (well below 64), so
    /// the hot path is a bounds check plus one atomic load.
    const CORE_SLOTS: usize = 64;
    static CORE_CURSORS: [AtomicPtr<NSCursor>; CORE_SLOTS] =
        [const { AtomicPtr::new(std::ptr::null_mut()) }; CORE_SLOTS];

    type SetFn = unsafe extern "C-unwind" fn(*mut AnyObject, Sel);

    /// Recompute the web view's screen rect (main thread).
    fn refresh_rect() {
        let view = WEBVIEW.load(Ordering::Relaxed) as *const NSView;
        if view.is_null() || MainThreadMarker::new().is_none() {
            RECT_VALID.store(false, Ordering::Relaxed);
            return;
        }
        unsafe {
            let view = &*view;
            let Some(window) = view.window() else {
                RECT_VALID.store(false, Ordering::Relaxed);
                return;
            };
            let rect = window.convertRectToScreen(view.convertRect_toView(view.bounds(), None));
            RECT[0].store(rect.origin.x.to_bits(), Ordering::Relaxed);
            RECT[1].store(rect.origin.y.to_bits(), Ordering::Relaxed);
            RECT[2].store(rect.size.width.to_bits(), Ordering::Relaxed);
            RECT[3].store(rect.size.height.to_bits(), Ordering::Relaxed);
            RECT_VALID.store(true, Ordering::Relaxed);
        }
    }

    fn inside_cached(mouse: NSPoint) -> bool {
        if !RECT_VALID.load(Ordering::Relaxed) {
            return false;
        }
        let x = f64::from_bits(RECT[0].load(Ordering::Relaxed));
        let y = f64::from_bits(RECT[1].load(Ordering::Relaxed));
        let w = f64::from_bits(RECT[2].load(Ordering::Relaxed));
        let h = f64::from_bits(RECT[3].load(Ordering::Relaxed));
        mouse.x >= x && mouse.x <= x + w && mouse.y >= y && mouse.y <= y + h
    }

    // Re-apply the pen when the app becomes active or the window becomes key.
    //
    // Switching to another app makes macOS replace our cursor with an arrow,
    // and that step does not go through `-[NSCursor set]`, so the interceptor
    // never sees it; when the user switches back without moving the mouse,
    // WebKit does not set the cursor again either. So re-set the pen
    // proactively on these two notifications.
    //
    // A window move/resize changes the cached rect for the same reason, so it
    // is recomputed at the same time.
    define_class!(
        // SAFETY: the observer only calls apply_now()/refresh_rect() and holds
        // no other UI state.
        #[unsafe(super(NSObject))]
        #[name = "BNotePenCursorKeeper"]
        #[ivars = ()]
        struct PenCursorKeeper;

        impl PenCursorKeeper {
            #[unsafe(method(penCursorRefresh:))]
            fn pen_cursor_refresh(&self, _note: &NSNotification) {
                apply_now();
            }

            #[unsafe(method(penCursorGeometry:))]
            fn pen_cursor_geometry(&self, _note: &NSNotification) {
                refresh_rect();
            }
        }
    );

    impl PenCursorKeeper {
        fn new() -> Retained<Self> {
            let this = Self::alloc().set_ivars(());
            unsafe { msg_send![super(this), init] }
        }
    }

    /// The implementation installed on `-[NSCursor set]`.
    ///
    /// WebKit calls this on every mouse move, so the branches run from the
    /// cheapest and most specific to the generic one: the study page check is
    /// arithmetic on a cached rect, each cache is one lookup, and only a cursor
    /// that matches nothing reaches the original implementation. Every branch
    /// paints the same instance for repeated requests, which is what stops the
    /// re-set flicker.
    unsafe extern "C-unwind" fn bnote_cursor_set(receiver: *mut AnyObject, cmd: Sel) {
        let raw = ORIGINAL_SET.load(Ordering::Relaxed);
        if raw == 0 {
            return;
        }
        let original: SetFn = unsafe { std::mem::transmute(raw) };

        // The study page: one pen for every request inside its rect.
        if let Some(pen) = wanted_pen() {
            set_if_changed(original, pen, cmd);
            return;
        }

        let core = core_cursor_type(receiver);
        // The PDF highlighter: the request is a freshly built image cursor,
        // paint the one pen instance the app keeps instead.
        if core.is_none() && is_pdf_pen(receiver) {
            if let Some(pen) = pdf_pen() {
                set_if_changed(original, pen, cmd);
                return;
            }
        }
        // Core cursors (zoom-in/out, resize, move...): WebKit rebuilds them on
        // every move, so paint the instance cached for this type.
        if let Some(type_) = core {
            if let Some(pen) = cached_core(type_) {
                set_if_changed(original, pen, cmd);
                return;
            }
            cache_core(type_, receiver);
        }
        unsafe { original(receiver, cmd) };
    }

    fn current_cursor() -> *mut AnyObject {
        unsafe { msg_send![class!(NSCursor), currentCursor] }
    }

    /// Paints `cursor` unless it already is the current one. Every takeover
    /// branch ends here: WebKit repeats the same request on every mouse move,
    /// and only a real difference may reach the original implementation.
    fn set_if_changed(original: SetFn, cursor: *mut NSCursor, cmd: Sel) {
        if current_cursor() != cursor.cast() {
            unsafe { original(cursor.cast(), cmd) };
        }
    }

    /// The WebKit core cursor type of `cursor`, or None for AppKit cursors and
    /// for the image cursors built by `createCustomCursor`.
    ///
    /// `cursorType` is WebKit's own accessor on its `WebCustomCursor` class (not
    /// public API), and every other NSCursor does not respond to it. That is
    /// exactly the discriminator: the core cursors are the ones WebKit rebuilds
    /// on every mouse move.
    fn core_cursor_type(cursor: *mut AnyObject) -> Option<usize> {
        unsafe {
            let responds: Bool = msg_send![cursor, respondsToSelector: sel!(cursorType)];
            if !responds.as_bool() {
                return None;
            }
            let type_: isize = msg_send![cursor, cursorType];
            (type_ >= 0).then_some(type_ as usize)
        }
    }

    fn cached_core(type_: usize) -> Option<*mut NSCursor> {
        let cached = CORE_CURSORS.get(type_)?.load(Ordering::Relaxed);
        (!cached.is_null()).then_some(cached)
    }

    /// Keeps the first instance WebKit hands us for this core type (image and
    /// hot spot are WebKit's own; only the identity is ours to keep). One
    /// instance per type lives for the whole process.
    fn cache_core(type_: usize, cursor: *mut AnyObject) {
        let Some(slot) = CORE_CURSORS.get(type_) else {
            return;
        };
        if let Some(retained) = unsafe { Retained::retain(cursor.cast::<NSCursor>()) } {
            slot.store(Retained::into_raw(retained), Ordering::Relaxed);
        }
    }

    /// Whether `cursor` is the PDF highlighter's `cursor: url(...) 12 22`: the
    /// app's only image cursor, a 24x24 pen whose hot spot is the tip. The
    /// signature keeps the substitution away from every other cursor.
    fn is_pdf_pen(cursor: *mut AnyObject) -> bool {
        const EPSILON: f64 = 0.5;
        // `-[NSCursor set]` is only ever sent an NSCursor.
        let cursor = unsafe { &*(cursor as *const NSCursor) };
        let size = cursor.image().size();
        let spot = cursor.hotSpot();
        (size.width - PEN_SIZE).abs() < EPSILON
            && (size.height - PEN_SIZE).abs() < EPSILON
            && (spot.x - HOTSPOT_X).abs() < EPSILON
            && (spot.y - HOTSPOT_Y).abs() < EPSILON
    }

    /// The PDF pen, built on first use (and once at launch, see `install`).
    fn pdf_pen() -> Option<*mut NSCursor> {
        ensure_pens();
        let pen = PEN_HIGHLIGHT.load(Ordering::Relaxed);
        (!pen.is_null()).then_some(pen)
    }

    /// Which pen the pointer should show right now; None = do not take over,
    /// hand the cursor back unchanged.
    ///
    /// This runs on **every** `-[NSCursor set]` (mouse moves, post-layout cursor
    /// recomputation), so it starts with a pure arithmetic check against the
    /// cached rect: if the pointer is not over the web view it returns without
    /// making a single AppKit call. The key-window test is the cheap occlusion
    /// proxy for this hot path; the re-apply path below uses the exact one.
    fn wanted_pen() -> Option<*mut NSCursor> {
        wanted_pen_gated(true)
    }

    /// The re-apply decision for the low-frequency paths (activation, key
    /// window, tool switch, show, attach): the pointer may be sitting still,
    /// so the pen has to be painted without waiting for the next move.
    ///
    /// `keyed = false` does not require `isKeyWindow`: at
    /// `NSApplicationDidBecomeActiveNotification` the window's key state has
    /// not settled yet, and a false negative here leaves the arrow on screen
    /// until the next mouse move — the exact regression the topmost-window
    /// test was introduced for (see the history of this module). The
    /// WindowServer round trip (~28µs) is affordable at these call sites.
    fn wanted_pen_settled() -> Option<*mut NSCursor> {
        wanted_pen_gated(false)
    }

    fn wanted_pen_gated(keyed: bool) -> Option<*mut NSCursor> {
        let mtm = MainThreadMarker::new()?;
        let view = WEBVIEW.load(Ordering::Relaxed) as *const NSView;
        if view.is_null() {
            return None;
        }
        let mouse = NSEvent::mouseLocation();
        if !inside_cached(mouse) {
            return None;
        }
        unsafe {
            let view = &*view;
            let window = view.window()?;
            // Do not take over when the app is not in the foreground or the
            // view is hidden (a popup covers it).
            if !NSApplication::sharedApplication(mtm).isActive()
                || view.isHiddenOrHasHiddenAncestor()
            {
                return None;
            }
            // Another bnote window is on top: keyed = the cheap proxy; the
            // settled path accepts the window that is actually topmost at the
            // pointer, whether or not the key status has caught up yet.
            let occluded = if keyed {
                !window.isKeyWindow()
            } else {
                !window.isKeyWindow()
                    && NSWindow::windowNumberAtPoint_belowWindowWithWindowNumber(mouse, 0, mtm)
                        != window.windowNumber()
            };
            if occluded {
                return None;
            }
        }
        let slot = if NOTE_MODE.load(Ordering::Relaxed) {
            &PEN_NOTE
        } else {
            &PEN_HIGHLIGHT
        };
        let pen = slot.load(Ordering::Relaxed);
        if pen.is_null() {
            None
        } else {
            Some(pen)
        }
    }

    fn make_pen(png: &[u8]) -> Option<Retained<NSCursor>> {
        let data = NSData::with_bytes(png);
        let image = NSImage::initWithData(NSImage::alloc(), &data)?;
        image.setSize(NSSize::new(PEN_SIZE, PEN_SIZE));
        Some(NSCursor::initWithImage_hotSpot(
            NSCursor::alloc(),
            &image,
            NSPoint::new(HOTSPOT_X, HOTSPOT_Y),
        ))
    }

    fn ensure_pens() {
        if PEN_HIGHLIGHT.load(Ordering::Relaxed).is_null() {
            if let Some(pen) = make_pen(PEN_HIGHLIGHT_PNG) {
                PEN_HIGHLIGHT.store(Retained::into_raw(pen), Ordering::Relaxed);
            }
        }
        if PEN_NOTE.load(Ordering::Relaxed).is_null() {
            if let Some(pen) = make_pen(PEN_NOTE_PNG) {
                PEN_NOTE.store(Retained::into_raw(pen), Ordering::Relaxed);
            }
        }
    }

    fn install_once() {
        if INSTALLED.swap(true, Ordering::SeqCst) {
            return;
        }
        let Some(cls) = AnyClass::get(c"NSCursor") else {
            return;
        };
        let Some(method) = cls.instance_method(sel!(set)) else {
            return;
        };
        let replacement: Imp = unsafe { std::mem::transmute::<SetFn, Imp>(bnote_cursor_set) };
        let original = unsafe { method.set_implementation(replacement) };
        ORIGINAL_SET.store(original as usize, Ordering::SeqCst);
    }

    /// Whether `-[NSCursor set]` currently points at this module (the swizzle
    /// is the whole fix: a silent failure restores the per-move re-set). Only
    /// the test layer can observe it — the app itself has no way to ask.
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

    /// Immediately paints the current cursor with the pen it should show (the
    /// mouse may be sitting still). Every call site is a low-frequency event
    /// (activation, tool switch, view shown/moved), so the rect cache is
    /// refreshed here as well. The predicate is the settled one: at activation
    /// the key status may still be in flight, and skipping the paint here is
    /// visible as a stale arrow until the mouse moves again.
    fn apply_now() {
        let raw = ORIGINAL_SET.load(Ordering::SeqCst);
        if raw == 0 {
            return;
        }
        refresh_rect();
        if let Some(pen) = wanted_pen_settled() {
            let current = current_cursor();
            if current == pen.cast() {
                return;
            }
            let original: SetFn = unsafe { std::mem::transmute(raw) };
            unsafe { original(pen.cast(), sel!(set)) };
        }
    }

    /// Re-applies the pen when the app becomes active or the window becomes
    /// key: at those moments macOS replaces the cursor with an arrow, and that
    /// step does not go through `-[NSCursor set]`, so the interceptor never
    /// sees it.
    fn install_observers() {
        if OBSERVING.swap(true, Ordering::SeqCst) {
            return;
        }
        if MainThreadMarker::new().is_none() {
            return;
        }
        // A selector-based observer is not retained by the notification center:
        // leak one so it lives until the process ends.
        let observer = Retained::into_raw(PenCursorKeeper::new()) as *const AnyObject;
        let center = NSNotificationCenter::defaultCenter();
        unsafe {
            let observer = &*observer;
            center.addObserver_selector_name_object(
                observer,
                sel!(penCursorRefresh:),
                Some(NSApplicationDidBecomeActiveNotification),
                None,
            );
            center.addObserver_selector_name_object(
                observer,
                sel!(penCursorRefresh:),
                Some(NSWindowDidBecomeKeyNotification),
                None,
            );
            // The window geometry changed, so the cached rect is recomputed.
            for name in [
                NSWindowDidMoveNotification,
                NSWindowDidResizeNotification,
                NSWindowDidChangeScreenNotification,
            ] {
                center.addObserver_selector_name_object(
                    observer,
                    sel!(penCursorGeometry:),
                    Some(name),
                    None,
                );
            }
        }
    }

    /// Call once at launch: the interceptor has to be in place before the first
    /// page asks for a cursor (`cursor: zoom-in` in the mermaid card, the PDF
    /// pen), and those pages exist without a study web view. The pens are
    /// built here too, so the first `-[NSCursor set]` never pays for an NSImage
    /// decode.
    pub fn install() {
        install_once();
        ensure_pens();
    }

    /// Call after the web view is created or rebuilt; calling it again is
    /// idempotent.
    pub fn attach(view: *mut c_void) {
        if view.is_null() {
            return;
        }
        install_once();
        install_observers();
        ensure_pens();
        WEBVIEW.store(view, Ordering::SeqCst);
        apply_now();
    }

    /// Call after the web view is closed: hand the system cursor back (the next
    /// mouse move is taken over by the main window itself).
    pub fn detach() {
        WEBVIEW.store(std::ptr::null_mut(), Ordering::SeqCst);
        RECT_VALID.store(false, Ordering::SeqCst);
        if MainThreadMarker::new().is_some() {
            NSCursor::arrowCursor().set();
        }
    }

    /// Annotation tool switch: true = text annotation (blue pen), false =
    /// highlighter (yellow pen).
    pub fn set_mode(note: bool) {
        NOTE_MODE.store(note, Ordering::SeqCst);
        apply_now();
    }

    /// Refreshes once after the view is shown again or re-laid out (a popup was
    /// closed, set_bounds moved it).
    pub fn refresh() {
        apply_now();
    }
}

#[cfg(target_os = "macos")]
pub use mac::{attach, detach, install, refresh, set_mode};

#[cfg(not(target_os = "macos"))]
pub fn install() {}

#[cfg(not(target_os = "macos"))]
pub fn attach(_view: *mut std::ffi::c_void) {}

#[cfg(not(target_os = "macos"))]
pub fn detach() {}

#[cfg(not(target_os = "macos"))]
pub fn set_mode(_note: bool) {}

#[cfg(not(target_os = "macos"))]
pub fn refresh() {}

/// The interceptor has no UI to look at and no JS caller: it lives entirely in
/// the UI process's `-[NSCursor set]`, and its only observable effect is drawn
/// by the window server. These are the checks that can run outside the app —
/// they pin the one condition every other branch depends on.
#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    /// A silent swizzle failure (the class or the method is not found, or the
    /// `set` selector moved) would leave `ORIGINAL_SET` at 0: every `set` from
    /// then on is a no-op for the pen and re-sets the zoom cursor on every
    /// mouse move again — the exact regression this module exists to prevent,
    /// invisible to every other test layer.
    #[test]
    fn nscursor_set_points_at_the_interceptor() {
        install();
        assert!(
            mac::interceptor_installed_for_test(),
            "-[NSCursor set] was not replaced"
        );
        assert_ne!(
            mac::original_for_test(),
            0,
            "the original implementation was not captured"
        );
    }

    /// Installing again (launch + every webview attach) must not swizzle our
    /// own implementation into a loop.
    #[test]
    fn installing_twice_keeps_the_original_implementation() {
        install();
        let original = mac::original_for_test();
        install();
        install();
        assert_eq!(mac::original_for_test(), original);
        assert!(mac::interceptor_installed_for_test());
    }
}
