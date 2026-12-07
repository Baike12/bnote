use std::cell::RefCell;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU64, AtomicUsize, Ordering};

use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
use objc2::{class, define_class, msg_send, sel, AnyThread, MainThreadMarker};
use objc2_app_kit::{
    NSApplication, NSApplicationDidBecomeActiveNotification, NSBitmapImageRep, NSCursor, NSEvent,
    NSEventMask, NSEventModifierFlags, NSEventType, NSGraphicsContext, NSImage, NSWindow,
    NSWindowDidBecomeKeyNotification,
};
use objc2_core_graphics::{CGDataProvider, CGImage};
use objc2_foundation::{
    NSData, NSDate, NSNotification, NSNotificationCenter, NSObject, NSPoint, NSRect, NSSize,
};

/// The original `-[NSCursor set]` implementation; 0 = not installed yet.
static ORIGINAL_SET: AtomicUsize = AtomicUsize::new(0);
static INSTALLED: AtomicBool = AtomicBool::new(false);
/// The same image as the PDF reader. The CSS owns which one is requested;
/// these instances only give that request a stable native identity.
const PEN_HIGHLIGHT_PNG: &[u8] = include_bytes!("../../../../src/assets/cursors/pdf-highlight.png");
const PEN_NOTE_PNG: &[u8] = include_bytes!("../../../../src/assets/cursors/pdf-note.png");
const PEN_SIZE: f64 = 24.0;
const HOTSPOT_X: f64 = 12.0;
const HOTSPOT_Y: f64 = 22.0;

/// WebKit's CoreCursorType values for its two per-move cursors. They are
/// not exposed by AppKit's public headers; WebKit's HIServicesSPI.h fixes
/// the SPI contract at 41 and 42.
const CORE_CURSOR_ZOOM_IN: usize = 41;
const CORE_CURSOR_ZOOM_OUT: usize = 42;

static PEN_HIGHLIGHT: AtomicPtr<NSCursor> = AtomicPtr::new(std::ptr::null_mut());
static PEN_NOTE: AtomicPtr<NSCursor> = AtomicPtr::new(std::ptr::null_mut());
static PEN_HIGHLIGHT_HASH: AtomicU64 = AtomicU64::new(0);
static PEN_NOTE_HASH: AtomicU64 = AtomicU64::new(0);
static ZOOM_IN: AtomicPtr<NSCursor> = AtomicPtr::new(std::ptr::null_mut());
static ZOOM_OUT: AtomicPtr<NSCursor> = AtomicPtr::new(std::ptr::null_mut());
/// The window that owned the last cursor request (see `remember`). Kept
/// outside the hot path: it is written only when the painted cursor
/// actually changes.
static LAST_WINDOW: AtomicU64 = AtomicU64::new(0);
static OBSERVING: AtomicBool = AtomicBool::new(false);
/// The local click monitor; AppKit owns it until the process ends, so the
/// retained object is kept only to keep the block alive.
static CLICK_MONITOR: AtomicPtr<AnyObject> = AtomicPtr::new(std::ptr::null_mut());
/// The local wheel monitor, same lifetime contract (see
/// `install_nudge_monitor`).
static SCROLL_MONITOR: AtomicPtr<AnyObject> = AtomicPtr::new(std::ptr::null_mut());

type SetFn = unsafe extern "C-unwind" fn(*mut AnyObject, Sel);

/// An image cursor is identified by everything that makes it look and
/// point differently: its point size, its hot spot and its pixels. Two
/// pens of the same size and hot spot (yellow highlight, blue note) must
/// not share an instance, and a page cursor must not inherit the pen.
#[derive(Clone, Copy, PartialEq, Eq)]
struct ImageKey {
    width: u64,
    height: u64,
    hot_x: u64,
    hot_y: u64,
    pixels: u64,
}

thread_local! {
    /// The cursor WebKit asked for last, retained so the pointer can be
    /// restored after app activation without waiting for a mouse move.
    static LAST_CURSOR: RefCell<Option<Retained<NSCursor>>> = const { RefCell::new(None) };
}

/// The implementation installed on `-[NSCursor set]`.
///
/// Unknown cursors are forwarded exactly as WebKit asked for them. Only
/// the two pens and zoom cursors need a stable native identity here.
unsafe extern "C-unwind" fn bnote_cursor_set(receiver: *mut AnyObject, cmd: Sel) {
    let raw = ORIGINAL_SET.load(Ordering::Relaxed);
    if raw == 0 {
        return;
    }
    let original: SetFn = unsafe { std::mem::transmute(raw) };

    if let Some(type_) = core_cursor_type(receiver) {
        if let Some(normalized) = normalized_core_cursor(type_) {
            paint_normalized(original, normalized, cmd);
        } else {
            paint_original(original, receiver, cmd);
        }
        return;
    }

    // `cursor: url(...)`: WebKit rebuilds the NSCursor on every move. A
    // matching bnote pen is replaced by the prebuilt instance; any other
    // image cursor is left alone.
    let cursor = unsafe { &*(receiver as *const NSCursor) };
    if let Some(key) = image_key(cursor) {
        if let Some(normalized) = normalized_pen(key) {
            paint_normalized(original, normalized, cmd);
        } else {
            paint_original(original, receiver, cmd);
        }
        return;
    }
    paint_original(original, receiver, cmd);
}

/// Paints a normalized cursor unless it is already current.
fn paint_normalized(original: SetFn, cursor: *mut NSCursor, cmd: Sel) {
    if current_cursor() == cursor.cast() {
        return;
    }
    remember(cursor);
    unsafe { original(cursor.cast(), cmd) };
}

/// Paints exactly what WebKit requested. PageClientImpl has already
/// compared the request with the current cursor before calling `set`, so
/// this branch must not reinterpret or suppress it.
fn paint_original(original: SetFn, receiver: *mut AnyObject, cmd: Sel) {
    if current_cursor() == receiver {
        return;
    }
    remember(receiver.cast());
    unsafe { original(receiver, cmd) };
}

fn current_cursor() -> *mut AnyObject {
    unsafe { msg_send![class!(NSCursor), currentCursor] }
}

/// Keeps the last request (and the window that owned it) so activation can
/// restore the cursor without a mouse move.
fn remember(cursor: *mut NSCursor) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let window = NSApplication::sharedApplication(mtm)
        .keyWindow()
        .map(|window| window.windowNumber() as u64)
        .unwrap_or(0);
    LAST_WINDOW.store(window, Ordering::Relaxed);
    if let Some(retained) = unsafe { Retained::retain(cursor) } {
        LAST_CURSOR.with(|slot| *slot.borrow_mut() = Some(retained));
    }
}

/// The WebKit core cursor type of `cursor`, or None for AppKit cursors and
/// for the image cursors built by `createCustomCursor`.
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

fn normalized_core_cursor(type_: usize) -> Option<*mut NSCursor> {
    let slot = match type_ {
        CORE_CURSOR_ZOOM_IN => &ZOOM_IN,
        CORE_CURSOR_ZOOM_OUT => &ZOOM_OUT,
        _ => return None,
    };
    let cursor = slot.load(Ordering::Relaxed);
    (!cursor.is_null()).then_some(cursor)
}

fn normalized_pen(key: ImageKey) -> Option<*mut NSCursor> {
    if key.width != PEN_SIZE.to_bits()
        || key.height != PEN_SIZE.to_bits()
        || key.hot_x != HOTSPOT_X.to_bits()
        || key.hot_y != HOTSPOT_Y.to_bits()
    {
        return None;
    }
    let pen = if key.pixels == PEN_HIGHLIGHT_HASH.load(Ordering::Relaxed) {
        &PEN_HIGHLIGHT
    } else if key.pixels == PEN_NOTE_HASH.load(Ordering::Relaxed) {
        &PEN_NOTE
    } else {
        return None;
    };
    let cursor = pen.load(Ordering::Relaxed);
    (!cursor.is_null()).then_some(cursor)
}

/// Identifies the image cursor by the same properties CSS distinguishes:
/// point size, hot spot, and the actual pixels (two pens can share both).
fn image_key(cursor: &NSCursor) -> Option<ImageKey> {
    let image = cursor.image();
    let size = image.size();
    if size.width <= 0.0 || size.height <= 0.0 {
        return None;
    }
    let pixels = image_hash(&image)?;
    let spot = cursor.hotSpot();
    Some(ImageKey {
        width: size.width.to_bits(),
        height: size.height.to_bits(),
        hot_x: spot.x.to_bits(),
        hot_y: spot.y.to_bits(),
        pixels,
    })
}

/// A 64-bit hash of the cursor image's pixels. The hot path runs on every
/// mouse move over a pen area; `CGImageForProposedRect` on the snapshot rep
/// WebKit created measured at 6.7 us, which is far below one frame.
fn image_hash(image: &NSImage) -> Option<u64> {
    // Fast path: the image already carries an `NSBitmapImageRep` (an image
    // decoded from the PNG). Its pixels are read without copying.
    let reps = image.representations();
    for i in 0..reps.count() {
        let rep = reps.objectAtIndex(i);
        let Ok(bitmap) = rep.downcast::<NSBitmapImageRep>() else {
            continue;
        };
        let data = bitmap.bitmapData();
        let height = bitmap.pixelsHigh();
        let row = bitmap.bytesPerRow();
        if data.is_null() || height <= 0 || row <= 0 {
            continue;
        }
        let len = row as usize * height as usize;
        // SAFETY: the bitmap owns `row * height` bytes for as long as the
        // image is alive, and the hash reads them without keeping them.
        return Some(fnv1a(unsafe { std::slice::from_raw_parts(data, len) }));
    }
    // WebKit builds image cursors from a CGImage, which lands in a
    // snapshot representation without a bitmap. Asking for the CGImage is
    // still cheap (measured 6.7 us for a 24x24 cursor).
    let size = image.size();
    let mut rect = NSRect::new(NSPoint::ZERO, NSSize::new(size.width, size.height));
    let cg = unsafe {
        image.CGImageForProposedRect_context_hints(&mut rect, None::<&NSGraphicsContext>, None)
    }?;
    let provider = CGImage::data_provider(Some(&cg))?;
    let data = CGDataProvider::data(Some(&provider))?;
    Some(fnv1a(unsafe { data.as_bytes_unchecked() }))
}

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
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

fn make_pen(png: &[u8]) -> Option<(Retained<NSCursor>, u64)> {
    let data = NSData::with_bytes(png);
    let image = NSImage::initWithData(NSImage::alloc(), &data)?;
    image.setSize(NSSize::new(PEN_SIZE, PEN_SIZE));
    let hash = image_hash(&image)?;
    let cursor = NSCursor::initWithImage_hotSpot(
        NSCursor::alloc(),
        &image,
        NSPoint::new(HOTSPOT_X, HOTSPOT_Y),
    );
    Some((cursor, hash))
}

fn stable_class_cursor(selector: &std::ffi::CStr) -> Option<Retained<NSCursor>> {
    let cls = AnyClass::get(c"NSCursor")?;
    let selector = Sel::register(selector);
    unsafe {
        let responds: Bool = msg_send![cls, respondsToSelector: selector];
        if !responds.as_bool() {
            return None;
        }
        let cursor: *mut NSCursor = msg_send![cls, performSelector: selector];
        Retained::retain(cursor)
    }
}

fn ensure_normalized_cursors() {
    if PEN_HIGHLIGHT.load(Ordering::Relaxed).is_null() {
        if let Some((pen, hash)) = make_pen(PEN_HIGHLIGHT_PNG) {
            PEN_HIGHLIGHT_HASH.store(hash, Ordering::Relaxed);
            PEN_HIGHLIGHT.store(Retained::into_raw(pen), Ordering::Relaxed);
        }
    }
    if PEN_NOTE.load(Ordering::Relaxed).is_null() {
        if let Some((pen, hash)) = make_pen(PEN_NOTE_PNG) {
            PEN_NOTE_HASH.store(hash, Ordering::Relaxed);
            PEN_NOTE.store(Retained::into_raw(pen), Ordering::Relaxed);
        }
    }
    if ZOOM_IN.load(Ordering::Relaxed).is_null() {
        if let Some(cursor) = stable_class_cursor(c"_zoomInCursor") {
            ZOOM_IN.store(Retained::into_raw(cursor), Ordering::Relaxed);
        }
    }
    if ZOOM_OUT.load(Ordering::Relaxed).is_null() {
        if let Some(cursor) = stable_class_cursor(c"_zoomOutCursor") {
            ZOOM_OUT.store(Retained::into_raw(cursor), Ordering::Relaxed);
        }
    }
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

/// Paints the last request again. Called when the app becomes active or
/// the window that owned that request becomes key: at those moments macOS
/// replaces the cursor with an arrow, and that step never reaches
/// `-[NSCursor set]`.
fn apply_now() {
    let raw = ORIGINAL_SET.load(Ordering::SeqCst);
    if raw == 0 || MainThreadMarker::new().is_none() {
        return;
    }
    let original: SetFn = unsafe { std::mem::transmute(raw) };
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let application = NSApplication::sharedApplication(mtm);
    if !application.isActive() {
        return;
    }
    // Another bnote window owns the pointer: its own requests will paint
    // its cursor, and re-applying the previous window's cursor here would
    // show the wrong shape until the next move.
    let window = application
        .keyWindow()
        .map(|window| window.windowNumber() as u64)
        .unwrap_or(0);
    if window != LAST_WINDOW.load(Ordering::Relaxed) {
        return;
    }
    let cursor = LAST_CURSOR.with(|slot| slot.borrow().clone());
    if let Some(cursor) = cursor {
        let ptr = Retained::as_ptr(&cursor) as *mut NSCursor;
        if current_cursor() != ptr.cast() {
            unsafe { original(ptr.cast(), sel!(set)) };
        }
    }
}

/// Re-hit-tests the cursor at the pointer's current location.
///
/// WebKit re-derives the cursor only when a mouse move reaches the page; a
/// CSS change alone is deferred to a rendering update that the UI process
/// may drop (see the module doc). A programmatic window change (the focus
/// lock's fake fullscreen and its restore) puts a different element under
/// a stationary pointer, so the previous shape stays until the user moves
/// the mouse. WebKit feeds the page the same synthetic move after leaving
/// fullscreen (`WKFullScreenWindowController.mm`, FIXME 53342); this is
/// that nudge, queued through the app's event loop so it hits the page
/// exactly like a real move.
///
/// Only a window that owns the screen and the pointer may do this: WebKit
/// drops cursor requests from an inactive or unkeyed window
/// (`PageClientImpl::setCursor` checks `isViewWindowActive`) and from a
/// window that is not the topmost one under the mouse.
pub fn refresh_at_pointer() {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let app = NSApplication::sharedApplication(mtm);
    let Some(window) = app.keyWindow() else {
        return;
    };
    refresh_at_window(&window, mtm);
}

/// Feeds a mouse move to one window at the pointer's current location.
///
/// The click monitor passes the window that received the click, which is
/// not always the key window (a child preview window can own the pointer
/// while the main window stays key).
fn refresh_at_window(window: &NSWindow, mtm: MainThreadMarker) {
    let app = NSApplication::sharedApplication(mtm);
    if !app.isActive() {
        return;
    }
    let mouse = NSEvent::mouseLocation();
    if !pointer_inside(window.frame(), mouse) {
        return;
    }
    let number = window.windowNumber();
    if NSWindow::windowNumberAtPoint_belowWindowWithWindowNumber(mouse, 0, mtm) != number {
        return;
    }
    // The event carries window coordinates; `mouseLocation` is in screen
    // coordinates (the frame check above owns the containment decision).
    let location = window.convertPointFromScreen(mouse);
    let Some(event) = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
        NSEventType::MouseMoved,
        location,
        NSEventModifierFlags::empty(),
        NSDate::timeIntervalSinceReferenceDate_class(),
        number,
        None,
        0,
        0,
        0.0,
    ) else {
        return;
    };
    app.postEvent_atStart(&event, false);
}

/// Re-derives the cursor after every event of `mask` that changes what sits
/// under a stationary pointer.
///
/// The click changed the tool and therefore the CSS cursor under a pointer
/// that did not move; a wheel event scrolls new content under it. The
/// engine does not re-hit-test on its own at either moment (see the module
/// doc), so without this the pointer keeps its previous shape until the
/// user moves it. The monitor is local: it only sees events already
/// destined for bnote, and it returns the event unchanged so it is
/// dispatched normally. The synthetic move is queued at the end of the
/// event queue, i.e. after the click handler has run and React has
/// committed the state that changes the CSS, or after the wheel event has
/// applied its scroll offset.
///
/// One synthetic move per wheel event, no throttling: the pointer does not
/// move during a trackpad burst, but each event scrolls by a different
/// amount, so only the move that follows the last one reflects the content
/// that really ended under the pointer. Skipping events would leave the
/// shape of an earlier frame on screen — the stale hover this monitor
/// exists to prevent.
fn install_nudge_monitor(mask: NSEventMask, slot: &'static AtomicPtr<AnyObject>) {
    if !slot.load(Ordering::Relaxed).is_null() {
        return;
    }
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let handler = block2::RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        let raw = event.as_ptr();
        let event = unsafe { event.as_ref() };
        match event.window(mtm) {
            Some(window) => refresh_at_window(&window, mtm),
            None => refresh_at_pointer(),
        }
        raw
    });
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &handler) };
    if let Some(monitor) = monitor {
        slot.store(Retained::into_raw(monitor), Ordering::Relaxed);
    }
}

/// Left clicks select a tool; a right click opens a menu, and a synthetic
/// move during menu tracking has no job here.
fn install_click_monitor() {
    install_nudge_monitor(NSEventMask::LeftMouseUp, &CLICK_MONITOR);
}

/// Scrolling moves the document, the transcript and the PDF page under a
/// pointer that stays still: the hovered element (and with it the cursor
/// the CSS asks for) changes with every wheel event.
fn install_scroll_monitor() {
    install_nudge_monitor(NSEventMask::ScrollWheel, &SCROLL_MONITOR);
}

/// Whether the pointer is inside a window frame. Both are in screen
/// coordinates. A pointer outside the window belongs to whatever is under
/// it (another window, another app, another screen) and must not be
/// re-hit-tested here.
fn pointer_inside(frame: NSRect, point: NSPoint) -> bool {
    point.x >= frame.origin.x
        && point.x <= frame.origin.x + frame.size.width
        && point.y >= frame.origin.y
        && point.y <= frame.origin.y + frame.size.height
}

define_class!(
    // SAFETY: the observer only calls apply_now() and holds no other UI
    // state.
    #[unsafe(super(NSObject))]
    #[name = "BNoteCursorKeeper"]
    #[ivars = ()]
    struct CursorKeeper;

    impl CursorKeeper {
        #[unsafe(method(cursorRefresh:))]
        fn cursor_refresh(&self, _note: &NSNotification) {
            // Activation is when macOS may have replaced the cursor with
            // an arrow without telling this process. Replay the last
            // request, then re-derive the shape from the element under
            // the pointer: the window may have moved under it while the
            // app was inactive (the focus lock does exactly that).
            apply_now();
            refresh_at_pointer();
        }
    }
);

impl CursorKeeper {
    fn new() -> Retained<Self> {
        let this = Self::alloc().set_ivars(());
        unsafe { msg_send![super(this), init] }
    }
}

/// Re-applies the pen when the app becomes active or the window becomes
/// key. A selector-based observer is not retained by the notification
/// center: leak one so it lives until the process ends.
fn install_observers() {
    if OBSERVING.swap(true, Ordering::SeqCst) {
        return;
    }
    if MainThreadMarker::new().is_none() {
        return;
    }
    let observer = Retained::into_raw(CursorKeeper::new()) as *const AnyObject;
    let center = NSNotificationCenter::defaultCenter();
    unsafe {
        let observer = &*observer;
        center.addObserver_selector_name_object(
            observer,
            sel!(cursorRefresh:),
            Some(NSApplicationDidBecomeActiveNotification),
            None,
        );
        center.addObserver_selector_name_object(
            observer,
            sel!(cursorRefresh:),
            Some(NSWindowDidBecomeKeyNotification),
            None,
        );
    }
}

/// Call once at launch: the interceptor has to be in place before the
/// first page asks for a cursor WebKit builds per move (`cursor: zoom-in`
/// in the mermaid card, the PDF pen), and the click / wheel monitors are
/// the only triggers that re-derive the cursor while the pointer rests.
pub fn install() {
    install_once();
    ensure_normalized_cursors();
    install_observers();
    install_click_monitor();
    install_scroll_monitor();
}

#[cfg(test)]
pub(crate) fn pointer_inside_for_test(frame: NSRect, point: NSPoint) -> bool {
    pointer_inside(frame, point)
}

#[cfg(test)]
pub(crate) fn image_hash_for_test(png: &[u8]) -> Option<u64> {
    let data = objc2_foundation::NSData::with_bytes(png);
    let image = NSImage::initWithData(NSImage::alloc(), &data)?;
    image_hash(&image)
}

#[cfg(test)]
pub(crate) fn normalized_cursors_for_test() -> (bool, bool, bool, bool) {
    ensure_normalized_cursors();
    (
        !PEN_HIGHLIGHT.load(Ordering::Relaxed).is_null(),
        !PEN_NOTE.load(Ordering::Relaxed).is_null(),
        !ZOOM_IN.load(Ordering::Relaxed).is_null(),
        !ZOOM_OUT.load(Ordering::Relaxed).is_null(),
    )
}

#[cfg(test)]
pub(crate) fn normalizes_pen_for_test(png: &[u8]) -> bool {
    ensure_normalized_cursors();
    let data = NSData::with_bytes(png);
    let Some(image) = NSImage::initWithData(NSImage::alloc(), &data) else {
        return false;
    };
    image.setSize(NSSize::new(PEN_SIZE, PEN_SIZE));
    let Some(pixels) = image_hash(&image) else {
        return false;
    };
    normalized_pen(ImageKey {
        width: PEN_SIZE.to_bits(),
        height: PEN_SIZE.to_bits(),
        hot_x: HOTSPOT_X.to_bits(),
        hot_y: HOTSPOT_Y.to_bits(),
        pixels,
    })
    .is_some()
}
