//! The Dock strip: the hard lock swallows clicks inside it.

use super::*;

// ---- Dock strip (the hard lock blocks Dock clicks) ----------------------
//
// The Dock's visible area can only be obtained from the accessibility tree:
// in WindowServer the Dock's window spans the whole screen (measured bounds
// = 2560x1440), so the window list cannot pick out that strip; in AX the
// Dock's AXList child element *is* the strip (when hidden, y = screen
// height and the whole strip is off-screen).

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXUIElementCreateApplication(pid: i32) -> *const c_void;
    fn AXUIElementCopyAttributeValue(
        element: *const c_void,
        attribute: *const c_void,
        value: *mut *const c_void,
    ) -> i32;
    fn AXValueGetValue(value: *const c_void, value_type: u32, out: *mut c_void) -> bool;
    fn CFArrayGetCount(array: *const c_void) -> isize;
    fn CFArrayGetValueAtIndex(array: *const c_void, index: isize) -> *const c_void;
}

/// kAXValueCGPointType / kAXValueCGSizeType (AXValueConstants.h).
const AX_VALUE_CG_POINT: u32 = 1;
const AX_VALUE_CG_SIZE: u32 = 2;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGGetActiveDisplayList(max_displays: u32, displays: *mut u32, count: *mut u32) -> i32;
    fn CGDisplayBounds(display: u32) -> CGRect;
}

/// Visible Dock strip (global screen coordinates, top-left origin): [x, y, w, h].
/// None = the whole Dock is off-screen (auto-hiding), in which case no click
/// is blocked at all.
static DOCK_BAND: Mutex<Option<[f64; 4]>> = Mutex::new(None);
/// The polling thread is started only once.
static DOCK_WATCHED: AtomicBool = AtomicBool::new(false);
/// Dock process id; AX queries fail after the Dock restarts, so clear it to
/// 0 and look it up again.
static DOCK_PID: AtomicI32 = AtomicI32::new(0);
/// Whether this mouse gesture started with a press inside the Dock: the
/// following Dragged/Up are swallowed together, so no half-gesture is left
/// over for another window.
pub(super) static DOCK_GESTURE: AtomicBool = AtomicBool::new(false);
/// Seeing the Dock entirely off-screen means it auto-hides, so when it rises
/// it covers the window and must be blocked. A permanent Dock is always on
/// screen, and the locked window (level 25) already covers it, so blocking
/// it would only make the app's own bottom strip unclickable -- hence it is
/// not blocked.
static DOCK_AUTOHIDE: AtomicBool = AtomicBool::new(false);

/// Padding added around the strip: polling lags, and during the Dock's rise
/// animation the strip is moving up.
const DOCK_PAD: f64 = 6.0;

unsafe fn ns_string(text: &str) -> *mut AnyObject {
    let c = std::ffi::CString::new(text).unwrap_or_default();
    let s: *mut AnyObject = msg_send![class!(NSString), alloc];
    msg_send![s, initWithUTF8String: c.as_ptr()]
}

/// The Dock's pid. NSRunningApplication is an AppKit class; only its class
/// method is used here, to avoid pulling in another objc2-app-kit feature.
fn dock_pid() -> Option<i32> {
    let cached = DOCK_PID.load(Ordering::Relaxed);
    if cached > 0 {
        return Some(cached);
    }
    unsafe {
        let bundle = ns_string("com.apple.dock");
        let apps: *mut AnyObject = msg_send![
            class!(NSRunningApplication),
            runningApplicationsWithBundleIdentifier: bundle
        ];
        let _: () = msg_send![bundle, release];
        if apps.is_null() {
            return None;
        }
        let app: *mut AnyObject = msg_send![apps, firstObject];
        if app.is_null() {
            return None;
        }
        let pid: i32 = msg_send![app, processIdentifier];
        if pid <= 0 {
            return None;
        }
        DOCK_PID.store(pid, Ordering::Relaxed);
        Some(pid)
    }
}

/// Reads one AX attribute (Copy rule: +1, the caller owns the CFRelease).
unsafe fn ax_attr(element: *const c_void, name: &str) -> Option<*const c_void> {
    let attr = CFString::new(name);
    let mut value: *const c_void = std::ptr::null();
    let err = AXUIElementCopyAttributeValue(element, attr.as_concrete_TypeRef().cast(), &mut value);
    if err == 0 && !value.is_null() {
        Some(value)
    } else {
        None
    }
}

unsafe fn ax_point(element: *const c_void, name: &str) -> Option<CGPoint> {
    let value = ax_attr(element, name)?;
    let mut out = CGPoint { x: 0.0, y: 0.0 };
    let ok = AXValueGetValue(value, AX_VALUE_CG_POINT, (&mut out as *mut CGPoint).cast());
    CFRelease(value);
    ok.then_some(out)
}

unsafe fn ax_size(element: *const c_void, name: &str) -> Option<CGSize> {
    let value = ax_attr(element, name)?;
    let mut out = CGSize {
        width: 0.0,
        height: 0.0,
    };
    let ok = AXValueGetValue(value, AX_VALUE_CG_SIZE, (&mut out as *mut CGSize).cast());
    CFRelease(value);
    ok.then_some(out)
}

/// The Dock's visible strip. When hidden the AXList sits below the bottom
/// edge of the screen (y == screen height); it is returned as-is and
/// rejected by `on_screen`.
fn dock_strip() -> Option<[f64; 4]> {
    let pid = dock_pid()?;
    let strip = unsafe {
        let app = AXUIElementCreateApplication(pid);
        if app.is_null() {
            return None;
        }
        let mut out = None;
        if let Some(children) = ax_attr(app, "AXChildren") {
            if CFArrayGetCount(children) > 0 {
                // children[0] is the AXList: the whole Dock (without
                // whatever lives in the menu bar).
                let list = CFArrayGetValueAtIndex(children, 0);
                if !list.is_null() {
                    if let (Some(pos), Some(size)) =
                        (ax_point(list, "AXPosition"), ax_size(list, "AXSize"))
                    {
                        if size.width > 1.0 && size.height > 1.0 {
                            out = Some([pos.x, pos.y, size.width, size.height]);
                        }
                    }
                }
            }
            CFRelease(children);
        }
        CFRelease(app);
        out
    };
    if strip.is_none() {
        // Failing to find it most likely means the Dock restarted with a
        // new pid: look it up again next time.
        DOCK_PID.store(0, Ordering::Relaxed);
    }
    strip
}

/// Whether the strip intersects any display in use. A hidden Dock lies
/// entirely off-screen, so the intersection is 0.
fn on_screen(band: [f64; 4]) -> bool {
    let [x, y, w, h] = band;
    let mut displays = [0u32; 8];
    let mut count = 0u32;
    let ok =
        unsafe { CGGetActiveDisplayList(displays.len() as u32, displays.as_mut_ptr(), &mut count) }
            == 0;
    if !ok {
        return false;
    }
    displays.iter().take(count as usize).any(|&id| {
        let b = unsafe { CGDisplayBounds(id) };
        (x + w).min(b.origin.x + b.size.width) - x.max(b.origin.x) > 0.0
            && (y + h).min(b.origin.y + b.size.height) - y.max(b.origin.y) > 0.0
    })
}

pub(super) fn in_dock_band(point: CGPoint) -> bool {
    let band = *DOCK_BAND.lock().unwrap_or_else(|e| e.into_inner());
    let Some([x, y, w, h]) = band else {
        return false;
    };
    point.x >= x - DOCK_PAD
        && point.x <= x + w + DOCK_PAD
        && point.y >= y - DOCK_PAD
        && point.y <= y + h + DOCK_PAD
}

/// Polls the Dock strip. AX is only queried while the hard lock is really
/// active (a pomodoro is running); otherwise the strip is written as None
/// and nothing is blocked. When the Dock is visible the poll speeds up to
/// ~60ms: during the rise animation the strip is moving up, and a slower
/// poll would miss clicks in the early part of the animation.
pub(super) fn ensure_dock_watch() {
    if DOCK_WATCHED.swap(true, Ordering::Relaxed) {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("bnote-dock-watch".into())
        .spawn(|| loop {
            let strip = if HARD_LOCK.load(Ordering::Relaxed) && HARD_ACTIVE.load(Ordering::Relaxed)
            {
                dock_strip()
            } else {
                None
            };
            if let Some(b) = strip {
                if !on_screen(b) {
                    DOCK_AUTOHIDE.store(true, Ordering::Relaxed);
                }
            }
            let band = strip.filter(|b| on_screen(*b) && DOCK_AUTOHIDE.load(Ordering::Relaxed));
            let visible = band.is_some();
            *DOCK_BAND.lock().unwrap_or_else(|e| e.into_inner()) = band;
            std::thread::sleep(Duration::from_millis(if visible { 60 } else { 250 }));
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Only clicks inside the visible strip (plus the rise-animation padding)
    /// are swallowed; a hidden Dock or a point on the page above it passes
    /// through, or the hard lock would eat ordinary clicks.
    #[test]
    fn only_points_inside_the_visible_dock_band_are_blocked() {
        let previous = *DOCK_BAND.lock().unwrap_or_else(|e| e.into_inner());
        *DOCK_BAND.lock().unwrap_or_else(|e| e.into_inner()) = Some([0.0, 1320.0, 2560.0, 120.0]);

        assert!(in_dock_band(CGPoint {
            x: 100.0,
            y: 1400.0
        }));
        // The padding covers the strip's rise animation.
        assert!(in_dock_band(CGPoint {
            x: DOCK_PAD,
            y: 1320.0 - DOCK_PAD,
        }));
        assert!(!in_dock_band(CGPoint {
            x: 100.0,
            y: 1320.0 - DOCK_PAD - 1.0,
        }));
        assert!(!in_dock_band(CGPoint {
            x: 3000.0,
            y: 1400.0
        }));
        assert!(!in_dock_band(CGPoint { x: 100.0, y: 100.0 }));

        // An auto-hidden Dock stands for "no strip": nothing is blocked.
        *DOCK_BAND.lock().unwrap_or_else(|e| e.into_inner()) = None;
        assert!(!in_dock_band(CGPoint {
            x: 100.0,
            y: 1400.0
        }));

        *DOCK_BAND.lock().unwrap_or_else(|e| e.into_inner()) = previous;
    }
}
