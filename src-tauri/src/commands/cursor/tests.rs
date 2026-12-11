use super::*;
use objc2_foundation::{NSPoint, NSRect, NSSize};
use std::sync::Mutex;

/// `install` swaps INSTALLED before it writes ORIGINAL_SET; two tests
/// running in parallel would otherwise observe the half-done state.
static INSTALL_LOCK: Mutex<()> = Mutex::new(());

/// A silent swizzle failure (the class or the method is not found, or the
/// `set` selector moved) would leave `ORIGINAL_SET` at 0: every `set` from
/// then on is a no-op for the cached cursors and WebKit re-sets the zoom
/// and image cursors on every mouse move again — the exact regression this
/// module exists to prevent, invisible to every other test layer.
#[test]
fn nscursor_set_points_at_the_interceptor() {
    let _guard = INSTALL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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

/// Installing again (launch + tests) must not swizzle our own
/// implementation into a loop.
#[test]
fn installing_twice_keeps_the_original_implementation() {
    let _guard = INSTALL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    install();
    let original = mac::original_for_test();
    install();
    install();
    assert_eq!(mac::original_for_test(), original);
    assert!(mac::interceptor_installed_for_test());
}

#[test]
fn install_prepares_every_normalized_cursor() {
    let _guard = INSTALL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    install();
    assert_eq!(
        mac::normalized_cursors_for_test(),
        (true, true),
        "a zoom cursor would fall back to WebKit's per-move instance"
    );
}

/// WebKit builds a new platform cursor for the same CSS image on every mouse
/// move. The identity cache must resolve all of them to one object, or the
/// pointer is re-set on every move (the flicker this module exists to stop).
#[test]
fn identical_image_cursors_share_one_identity() {
    let _guard = INSTALL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    install();
    let png = include_bytes!("../../../../src/assets/cursors/pdf-highlight.png");
    let (first, second) =
        mac::image_identity_for_test(png, 24.0, (12.0, 12.0)).expect("the PNG decodes");
    assert_eq!(first, second);
}

/// The identity is the whole picture, not just its pixels: the same image at a
/// different hot spot points differently and must stay a different cursor.
#[test]
fn the_hotspot_is_part_of_the_identity() {
    let _guard = INSTALL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    install();
    let png = include_bytes!("../../../../src/assets/cursors/pdf-highlight.png");
    let (first, _) =
        mac::image_identity_for_test(png, 24.0, (12.0, 12.0)).expect("the PNG decodes");
    let (second, _) =
        mac::image_identity_for_test(png, 24.0, (10.0, 12.0)).expect("the PNG decodes");
    assert_ne!(first, second);
}

/// A synthetic move must only be posted while the pointer is inside the
/// window it targets: a pointer on another screen or over another app's
/// window must be left to the window that owns it, or the re-hit-test would
/// decide the cursor for the wrong window.
#[test]
fn pointer_inside_uses_the_window_frame() {
    let frame = NSRect::new(NSPoint::new(100.0, 200.0), NSSize::new(800.0, 600.0));
    assert!(mac::pointer_inside_for_test(
        frame,
        NSPoint::new(500.0, 400.0)
    ));
    // The two corners the frame includes.
    assert!(mac::pointer_inside_for_test(
        frame,
        NSPoint::new(100.0, 200.0)
    ));
    assert!(mac::pointer_inside_for_test(
        frame,
        NSPoint::new(900.0, 800.0)
    ));
    assert!(!mac::pointer_inside_for_test(
        frame,
        NSPoint::new(99.0, 400.0)
    ));
    assert!(!mac::pointer_inside_for_test(
        frame,
        NSPoint::new(500.0, 801.0)
    ));
}
