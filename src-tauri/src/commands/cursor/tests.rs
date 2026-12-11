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
        (true, true, true),
        "a known bnote cursor would fall back to WebKit's per-move instance"
    );
}

/// The highlight I-beam is joined to the CSS declaration by its pixels, not
/// by its size: a cursor of the same geometry but another picture keeps
/// WebKit's identity and is forwarded untouched. Matching on size alone would
/// paint the I-beam wherever any 24px image cursor appeared.
#[test]
fn normalizes_only_the_declared_picture() {
    let _guard = INSTALL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    install();
    let (size, spot) = mac::declared_geometry_for_test();
    assert!(mac::image_key_matches_for_test(size, spot, 0));
    assert!(!mac::image_key_matches_for_test(size, spot, 1));
    assert!(!mac::image_key_matches_for_test(size, spot, u64::MAX));
    assert!(!mac::image_key_matches_for_test(size + 1.0, spot, 0));
    assert!(!mac::image_key_matches_for_test(
        size,
        (spot.0 + 1.0, spot.1),
        0
    ));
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
