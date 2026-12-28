use super::*;
use base64::Engine as _;
use objc2::msg_send;
use objc2::runtime::AnyObject;
use objc2_foundation::{NSPoint, NSRect, NSSize};
use std::sync::Mutex;

use super::mac;
use objc2::MainThreadMarker;
use objc2_app_kit::NSApplication;
use std::sync::Once;

/// `install` swaps INSTALLED before it writes ORIGINAL_SET; two tests running in
/// parallel would otherwise observe the half-done state.
static INSTALL_LOCK: Mutex<()> = Mutex::new(());

fn lock() -> std::sync::MutexGuard<'static, ()> {
    // AppKit hands out its singleton cursors only after the application object
    // exists; a test binary starts without one.
    static APP: Once = Once::new();
    APP.call_once(|| {
        if let Some(mtm) = MainThreadMarker::new() {
            let _ = NSApplication::sharedApplication(mtm);
        } else {
            let mtm = unsafe { MainThreadMarker::new_unchecked() };
            let _ = NSApplication::sharedApplication(mtm);
        }
    });
    INSTALL_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

/// The CoreCursorType AppKit reports for a cursor; -1 when the cursor does not
/// carry one (plain AppKit cursors).
fn core_type(cursor: *mut objc2_app_kit::NSCursor) -> isize {
    unsafe {
        let responds: objc2::runtime::Bool = msg_send![
            cursor as *mut AnyObject,
            respondsToSelector: objc2::sel!(_coreCursorType)
        ];
        if !responds.as_bool() {
            return -1;
        }
        msg_send![cursor as *mut AnyObject, _coreCursorType]
    }
}

/// A silent swizzle failure (the class or the method is not found, or the `set`
/// selector moved) would leave `ORIGINAL_SET` at 0: every paint from then on is
/// a no-op and the pointer falls back to WebKit's per-move requests again.
#[test]
fn nscursor_set_points_at_the_interceptor() {
    let _guard = lock();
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

/// Installing again (launch + tests) must not swizzle our own implementation
/// into a loop.
#[test]
fn installing_twice_keeps_the_original_implementation() {
    let _guard = lock();
    install();
    let original = mac::original_for_test();
    install();
    install();
    assert_eq!(mac::original_for_test(), original);
    assert!(mac::interceptor_installed_for_test());
}

/// The shape table is the page's whole vocabulary: every token resolves to a
/// cursor object and an unknown token falls back to the arrow. This is the
/// class the zoom constants bug belonged to: `zoom-in` wore the zoom-out
/// cursor because the CoreCursorType table was off by one, so the test pins
/// the *types AppKit itself reports*, not our own numbers.
#[test]
fn every_shape_resolves_and_zoom_in_is_not_zoom_out() {
    let _guard = lock();
    install();
    let shapes = [
        "arrow",
        "default",
        "text",
        "vertical-text",
        "pointer",
        "context-menu",
        "crosshair",
        "cell",
        "help",
        "wait",
        "not-allowed",
        "grab",
        "grabbing",
        "col-resize",
        "row-resize",
        "nwse-resize",
        "nesw-resize",
        "zoom-in",
        "zoom-out",
        "copy",
        "none",
        "no-such-shape",
    ];
    for shape in shapes {
        assert!(
            !mac::shape_cursor_for_test(shape).is_null(),
            "the shape table has no cursor for {shape}"
        );
    }
    let zoom_in = mac::shape_cursor_for_test("zoom-in");
    let zoom_out = mac::shape_cursor_for_test("zoom-out");
    assert_ne!(zoom_in, zoom_out, "zoom-in and zoom-out must differ");
    assert_eq!(
        core_type(zoom_in),
        42,
        "zoom-in must carry AppKit's zoom-in type"
    );
    assert_eq!(
        core_type(zoom_out),
        43,
        "zoom-out must carry AppKit's zoom-out type"
    );
    // The icon the mermaid card showed: the zoom-out cursor with a `zoom-in`
    // request is the visible symptom of a wrong table.
    let cell = mac::shape_cursor_for_test("cell");
    assert_eq!(core_type(cell), 41, "cell is CoreCursorType 41");
}

/// A token names one cursor object forever: the native layer compares the
/// current cursor with the owned one by identity, so a rebuilt cursor would be
/// re-set on every position and flicker.
#[test]
fn shapes_have_one_stable_identity() {
    let _guard = lock();
    install();
    for shape in ["pointer", "zoom-in", "col-resize", "unknown-token"] {
        let first = mac::shape_cursor_for_test(shape);
        let second = mac::shape_cursor_for_test(shape);
        assert_eq!(first, second, "{shape} rebuilt its cursor");
    }
    let unknown = mac::shape_cursor_for_test("unknown-token");
    let arrow = mac::arrow_cursor_for_test();
    assert_eq!(unknown, arrow, "an unknown token must paint the arrow");
}

/// WebKit rebuilds a core cursor on every mouse move. Identity by type makes
/// one instance per CoreCursorType, and the instance must still report that
/// type (AppKit draws the pointer from it).
#[test]
fn core_cursors_are_stable_per_type() {
    let _guard = lock();
    install();
    for type_ in [0_isize, 1, 20, 40, 41, 42, 43] {
        let first = mac::core_cursor_for_test(type_);
        assert!(!first.is_null(), "no cursor for type {type_}");
        let second = mac::core_cursor_for_test(type_);
        assert_eq!(first, second, "type {type_} rebuilt its cursor");
        assert_eq!(
            core_type(first),
            type_,
            "type {type_} reports the wrong type"
        );
    }
    assert_ne!(
        mac::core_cursor_for_test(42),
        mac::core_cursor_for_test(43),
        "distinct types must be distinct objects"
    );
}

/// WebKit builds a new platform cursor for the same CSS image on every mouse
/// move. The identity cache must resolve all of them to one object, or the
/// pointer is re-set on every move (the flicker this module exists to stop).
#[test]
fn identical_image_cursors_share_one_identity() {
    let _guard = lock();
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
    let _guard = lock();
    install();
    let png = include_bytes!("../../../../src/assets/cursors/pdf-highlight.png");
    let (first, _) =
        mac::image_identity_for_test(png, 24.0, (12.0, 12.0)).expect("the PNG decodes");
    let (second, _) =
        mac::image_identity_for_test(png, 24.0, (10.0, 12.0)).expect("the PNG decodes");
    assert_ne!(first, second);
}

/// An image cursor reported by the page goes through the same identity cache
/// as an engine one, so a `url(...)` cursor never flickers either.
#[test]
fn image_cursors_from_the_page_are_deduplicated() {
    let _guard = lock();
    install();
    let png = include_bytes!("../../../../src/assets/cursors/pdf-highlight.png");
    let data = base64::engine::general_purpose::STANDARD.encode(png);
    let image = CursorImage {
        data,
        hot_x: 12.0,
        hot_y: 12.0,
    };
    let first = mac::image_cursor_for_test(&image).expect("the image decodes");
    let second = mac::image_cursor_for_test(&image).expect("the image decodes");
    assert_eq!(first, second);

    let other = CursorImage {
        data: base64::engine::general_purpose::STANDARD.encode(b"not a picture"),
        hot_x: 0.0,
        hot_y: 0.0,
    };
    assert!(mac::image_cursor_for_test(&other).is_none());
}

/// A picture that does not decode leaves the shape the page named as the CSS
/// fallback; the arrow it stranded on before was the visible symptom of a
/// cursor URL the renderer had lowercased.
#[test]
fn an_undecodable_image_falls_back_to_the_reported_shape() {
    let _guard = lock();
    install();
    let broken = CursorImage {
        data: base64::engine::general_purpose::STANDARD.encode(b"not a picture"),
        hot_x: 12.0,
        hot_y: 12.0,
    };
    assert_eq!(
        mac::report_cursor_for_test("text", Some(&broken)),
        mac::shape_cursor_for_test("text")
    );
    assert_eq!(
        mac::report_cursor_for_test("text", None),
        mac::shape_cursor_for_test("text")
    );
}

/// A synthetic move must only be posted while the pointer is inside the window
/// it targets: a pointer on another screen or over another app's window must be
/// left to the window that owns it, or the re-hit-test would decide the cursor
/// for the wrong window.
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
