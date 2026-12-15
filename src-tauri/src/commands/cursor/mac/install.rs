//! Installation: the interceptor, the monitors and the activation observers.

use std::ptr::NonNull;
use std::sync::atomic::{AtomicPtr, Ordering};

use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp};
use objc2::{define_class, msg_send, sel, AnyThread, MainThreadMarker};
use objc2_app_kit::{
    NSApplication, NSApplicationDidBecomeActiveNotification, NSEvent, NSEventMask,
    NSEventModifierFlags, NSEventType, NSWindow, NSWindowDidBecomeKeyNotification,
};
use objc2_foundation::{NSDate, NSNotification, NSNotificationCenter, NSObject, NSPoint, NSRect};

use super::{
    bnote_cursor_set, owned_cursor_at_pointer, repair, SetFn, CLICK_MONITOR, INSTALLED, OBSERVING,
    ORIGINAL_SET, REPAIR_MONITOR, SCROLL_MONITOR,
};

// ---------------------------------------------------------------------------
// Installation
// ---------------------------------------------------------------------------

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

/// Re-derives the cursor at the pointer for a view this app does not own.
///
/// WebKit re-derives a cursor only when a mouse move reaches the page, and the
/// UI process drops that request from an inactive window, a window another
/// window covers, or a point AppKit has a cursor rect on. A programmatic window
/// change (the focus lock's fake fullscreen and its restore) puts a different
/// element under a stationary pointer, so the previous shape stays until the
/// user moves the mouse. WebKit feeds the page the same synthetic move after
/// leaving fullscreen (`WKFullScreenWindowController.mm`, FIXME 53342); this is
/// that nudge, queued through the app's event loop so it hits the page exactly
/// like a real move.
///
/// Owned views need none of this: their page resolves the shape and this module
/// paints it.
pub fn refresh_at_pointer() {
    if owned_cursor_at_pointer().is_some() {
        return;
    }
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

fn install_monitor(
    mask: NSEventMask,
    slot: &'static AtomicPtr<AnyObject>,
    handler: block2::RcBlock<dyn Fn(NonNull<NSEvent>) -> *mut NSEvent>,
) {
    if !slot.load(Ordering::Relaxed).is_null() {
        return;
    }
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &handler) };
    if let Some(monitor) = monitor {
        slot.store(Retained::into_raw(monitor), Ordering::Relaxed);
    }
}

/// Re-asserts the owned shape whenever the pointer moves: macOS can replace the
/// cursor without telling the process, and the page only reports when its shape
/// changes.
fn install_repair_monitor() {
    if MainThreadMarker::new().is_none() {
        return;
    }
    let handler = block2::RcBlock::new(|event: NonNull<NSEvent>| -> *mut NSEvent {
        repair(false);
        event.as_ptr()
    });
    install_monitor(
        NSEventMask::MouseMoved
            | NSEventMask::LeftMouseDragged
            | NSEventMask::RightMouseDragged
            | NSEventMask::OtherMouseDragged,
        &REPAIR_MONITOR,
        handler,
    );
}

/// Nudges an unowned view after a click or a wheel event: both change what sits
/// under a pointer that did not move (the click replaced the tool, the wheel
/// scrolled new content), and the engine does not re-derive the cursor on its
/// own at either moment. One synthetic move per event, no throttling: only the
/// move after the last wheel event reflects the content that ended under the
/// pointer.
fn install_nudge_monitor(mask: NSEventMask, slot: &'static AtomicPtr<AnyObject>, by_window: bool) {
    if MainThreadMarker::new().is_none() {
        return;
    }
    let handler = block2::RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        let raw = event.as_ptr();
        let event = unsafe { event.as_ref() };
        if by_window {
            if let Some(mtm) = MainThreadMarker::new() {
                if let Some(window) = event.window(mtm) {
                    refresh_at_window(&window, mtm);
                    return raw;
                }
            }
        }
        refresh_at_pointer();
        raw
    });
    install_monitor(mask, slot, handler);
}

/// Whether the pointer is inside a window frame. Both are in screen
/// coordinates.
fn pointer_inside(frame: NSRect, point: NSPoint) -> bool {
    point.x >= frame.origin.x
        && point.x <= frame.origin.x + frame.size.width
        && point.y >= frame.origin.y
        && point.y <= frame.origin.y + frame.size.height
}

define_class!(
    // SAFETY: the observer only repairs the cursor and holds no UI state.
    #[unsafe(super(NSObject))]
    #[name = "BNoteCursorKeeper"]
    #[ivars = ()]
    struct CursorKeeper;

    impl CursorKeeper {
        #[unsafe(method(cursorRefresh:))]
        fn cursor_refresh(&self, _note: &NSNotification) {
            // Activation and a window becoming key are moments macOS may have
            // replaced the cursor with an arrow without telling this process.
            // Re-assert what owns the pointer, then let an unowned view
            // re-derive its own shape.
            repair(true);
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

/// Call once at launch: the interceptor has to be in place before the first
/// page asks for a cursor WebKit builds per move.
pub fn install() {
    install_once();
    install_observers();
    install_repair_monitor();
    install_nudge_monitor(NSEventMask::LeftMouseUp, &CLICK_MONITOR, true);
    install_nudge_monitor(NSEventMask::ScrollWheel, &SCROLL_MONITOR, false);
}

#[cfg(test)]
pub(crate) fn pointer_inside_for_test(frame: NSRect, point: NSPoint) -> bool {
    pointer_inside(frame, point)
}
