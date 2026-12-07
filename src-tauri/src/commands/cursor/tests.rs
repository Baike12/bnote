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

/// The image cache is keyed by the pixels: the yellow highlight pen and
/// the blue note pen share their size and hot spot, so a key without the
/// pixels would paint one of them for the other. The same PNG must hash
/// the same on every request, otherwise the cache would never hit and the
/// pen would flicker again.
#[test]
fn image_hash_is_stable_and_distinguishes_the_two_pens() {
    let highlight = include_bytes!("../../../../src/assets/cursors/pdf-highlight.png");
    let note = include_bytes!("../../../../src/assets/cursors/pdf-note.png");
    let first = mac::image_hash_for_test(highlight);
    let second = mac::image_hash_for_test(highlight);
    let other = mac::image_hash_for_test(note);
    assert!(first.is_some(), "the highlight pen did not hash");
    assert!(other.is_some(), "the note pen did not hash");
    assert_eq!(first, second, "the same PNG hashed differently");
    assert_ne!(first, other, "the two pens share an image key");
}

#[test]
fn install_prepares_every_normalized_cursor() {
    let _guard = INSTALL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    install();
    assert_eq!(
        mac::normalized_cursors_for_test(),
        (true, true, true, true),
        "a known bnote cursor would fall back to WebKit's per-move instance"
    );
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

#[test]
fn both_annotation_pens_map_to_their_prebuilt_cursor() {
    let _guard = INSTALL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    install();
    assert!(
        mac::normalizes_pen_for_test(include_bytes!(
            "../../../../src/assets/cursors/pdf-highlight.png"
        )),
        "the highlight pen would fall back to WebKit's per-move instance"
    );
    assert!(
        mac::normalizes_pen_for_test(include_bytes!(
            "../../../../src/assets/cursors/pdf-note.png"
        )),
        "the note pen would fall back to WebKit's per-move instance"
    );
}
