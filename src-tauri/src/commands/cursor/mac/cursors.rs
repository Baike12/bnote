//! Cursor objects: the stable instance for every shape, core type and picture.
//!
//! AppKit draws a system cursor from its CoreCursorType and hands out its own
//! cursors as singletons; WebKit instead rebuilds its core cursors and its image
//! cursors on every mouse move. One retained instance per shape, per core type
//! and per picture is what turns those repeated requests into one identity (a
//! cursor object re-set on every move is a flickering pointer).

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ffi::CStr;

use base64::Engine;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, Bool, Sel};
use objc2::{define_class, msg_send, AnyThread, DefinedClass};
use objc2_app_kit::{NSBitmapImageRep, NSCursor, NSGraphicsContext, NSImage};
use objc2_core_graphics::{CGDataProvider, CGImage};
use objc2_foundation::{NSData, NSPoint, NSRect, NSSize};

use super::super::CursorImage;

/// Image cursors are content, not a known list: every picture (and every image
/// a preview page declares) gets one retained instance. Bounded, because a
/// page can declare more.
const IMAGE_SLOTS: usize = 16;

/// CoreCursorType of the cell cursor (HIServices SPI).
const CORE_CURSOR_CELL: isize = 41;

thread_local! {
    static SHAPES: RefCell<HashMap<String, Retained<NSCursor>>> = RefCell::new(HashMap::new());
    static IMAGE_CURSORS: RefCell<Vec<(ImageKey, Retained<NSCursor>)>> =
        const { RefCell::new(Vec::new()) };
    static CORE_CURSORS: RefCell<Vec<(isize, Retained<NSCursor>)>> =
        const { RefCell::new(Vec::new()) };
}

// ---------------------------------------------------------------------------
// Stable system cursors
// ---------------------------------------------------------------------------

/// An `NSCursor` that only reports a CoreCursorType. AppKit draws the pointer
/// from that type, which is the same override WebKit's per-move cursors use.
struct CoreCursorIvars {
    type_: Cell<isize>,
}

define_class!(
    // SAFETY: `_coreCursorType` is the only behaviour added; the superclass
    // owns everything else.
    #[unsafe(super(NSCursor))]
    #[name = "BNoteCoreCursor"]
    #[ivars = CoreCursorIvars]
    struct CoreCursor;

    impl CoreCursor {
        #[unsafe(method(_coreCursorType))]
        fn core_cursor_type(&self) -> isize {
            self.ivars().type_.get()
        }
    }
);

/// One retained cursor per CoreCursorType. WebKit rebuilds its core cursors on
/// every mouse move; the type is their identity, so the instance is too.
pub(super) fn core_cursor(type_: isize) -> Option<*mut NSCursor> {
    let existing = CORE_CURSORS.with(|cache| {
        cache
            .borrow()
            .iter()
            .find(|(cached, _)| *cached == type_)
            .map(|(_, cursor)| Retained::as_ptr(cursor) as *mut NSCursor)
    });
    if let Some(cursor) = existing {
        return Some(cursor);
    }
    let object = CoreCursor::alloc().set_ivars(CoreCursorIvars {
        type_: Cell::new(type_),
    });
    let cursor: Retained<CoreCursor> = unsafe { msg_send![super(object), init] };
    let cursor: Retained<NSCursor> = unsafe { Retained::cast_unchecked(cursor) };
    let ptr = Retained::as_ptr(&cursor) as *mut NSCursor;
    CORE_CURSORS.with(|cache| cache.borrow_mut().push((type_, cursor)));
    Some(ptr)
}

/// A class-method system cursor that has no binding in `objc2-app-kit`
/// (`_zoomInCursor`, the window resize cursors). Returns None when this macOS
/// does not have it, so a missing selector degrades to another shape.
fn class_cursor(selector: &CStr) -> Option<*mut NSCursor> {
    let cls = AnyClass::get(c"NSCursor")?;
    let selector = Sel::register(selector);
    unsafe {
        let responds: Bool = msg_send![cls, respondsToSelector: selector];
        if !responds.as_bool() {
            return None;
        }
        let cursor: *mut NSCursor = msg_send![cls, performSelector: selector];
        Retained::retain(cursor).map(Retained::into_raw)
    }
}

/// A 1x1 transparent PNG: the picture of `cursor: none`.
const TRANSPARENT_PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/// A fully transparent cursor for `cursor: none`.
fn none_cursor() -> Option<*mut NSCursor> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(TRANSPARENT_PNG)
        .ok()?;
    let data = NSData::with_bytes(&bytes);
    let image = NSImage::initWithData(NSImage::alloc(), &data)?;
    image.setSize(NSSize::new(1.0, 1.0));
    let cursor = NSCursor::initWithImage_hotSpot(NSCursor::alloc(), &image, NSPoint::ZERO);
    Retained::into_raw(cursor).into()
}

// ---------------------------------------------------------------------------
// Shape table: the page's vocabulary -> one cursor per shape
// ---------------------------------------------------------------------------

/// The cursor for one shape token. The table is total: an unknown token paints
/// the arrow, and every shape is cached so the same token never builds a second
/// cursor (a rebuilt cursor re-set on every move is a flickering pointer).
pub(super) fn shape_cursor(shape: &str) -> *mut NSCursor {
    let existing = SHAPES.with(|shapes| {
        shapes
            .borrow()
            .get(shape)
            .map(|cursor| Retained::as_ptr(cursor) as *mut NSCursor)
    });
    if let Some(cursor) = existing {
        return cursor;
    }
    let Some(cursor) = build_shape_cursor(shape) else {
        return std::ptr::null_mut();
    };
    let ptr = Retained::as_ptr(&cursor) as *mut NSCursor;
    SHAPES.with(|shapes| {
        shapes.borrow_mut().insert(shape.to_string(), cursor);
    });
    ptr
}

fn build_shape_cursor(shape: &str) -> Option<Retained<NSCursor>> {
    // The system cursors first: they are AppKit singletons, so their identity
    // is already stable.
    let native = match shape {
        "text" => Some(NSCursor::IBeamCursor()),
        "vertical-text" => Some(NSCursor::IBeamCursorForVerticalLayout()),
        "pointer" => Some(NSCursor::pointingHandCursor()),
        "context-menu" => Some(NSCursor::contextualMenuCursor()),
        "crosshair" => Some(NSCursor::crosshairCursor()),
        "not-allowed" => Some(NSCursor::operationNotAllowedCursor()),
        "grab" => Some(NSCursor::openHandCursor()),
        "grabbing" => Some(NSCursor::closedHandCursor()),
        "col-resize" => Some(NSCursor::columnResizeCursor()),
        "row-resize" => Some(NSCursor::rowResizeCursor()),
        "zoom-in" => Some(NSCursor::zoomInCursor()),
        "zoom-out" => Some(NSCursor::zoomOutCursor()),
        "copy" => Some(NSCursor::dragCopyCursor()),
        "wait" => {
            class_cursor(c"busyButClickableCursor").and_then(|ptr| unsafe { Retained::retain(ptr) })
        }
        "help" => class_cursor(c"_helpCursor").and_then(|ptr| unsafe { Retained::retain(ptr) }),
        "nwse-resize" => class_cursor(c"_windowResizeNorthWestSouthEastCursor")
            .and_then(|ptr| unsafe { Retained::retain(ptr) }),
        "nesw-resize" => class_cursor(c"_windowResizeNorthEastSouthWestCursor")
            .and_then(|ptr| unsafe { Retained::retain(ptr) }),
        "none" => return none_cursor().and_then(|ptr| unsafe { Retained::retain(ptr) }),
        _ => None,
    };
    if let Some(cursor) = native {
        return Some(cursor);
    }
    // Cell and every other CoreCursorType AppKit does not expose by name.
    if shape == "cell" {
        return core_cursor(CORE_CURSOR_CELL).and_then(|ptr| unsafe { Retained::retain(ptr) });
    }
    Some(NSCursor::arrowCursor())
}

// ---------------------------------------------------------------------------
// Image cursors: identity by content
// ---------------------------------------------------------------------------

/// Everything that makes an image cursor look and point differently: its point
/// size, its hot spot and the pixels. Two cursors can share the first two, so
/// the pixels identify the picture.
#[derive(Clone, Copy, PartialEq, Eq)]
struct ImageKey {
    width: u64,
    height: u64,
    hot_x: u64,
    hot_y: u64,
    pixels: u64,
}

/// The stable instance for one image cursor, retained under its content key.
///
/// This is identity, never classification: the cached object is the one built
/// from the same image and hot spot, so a lookup cannot substitute a different
/// picture.
pub(super) fn stable_image_cursor(cursor: &NSCursor) -> Option<*mut NSCursor> {
    let key = image_key(cursor)?;
    let existing = IMAGE_CURSORS.with(|cache| {
        cache
            .borrow()
            .iter()
            .find(|(cached, _)| *cached == key)
            .map(|(_, stable)| Retained::as_ptr(stable) as *mut NSCursor)
    });
    if let Some(stable) = existing {
        return Some(stable);
    }
    let retained = unsafe { Retained::retain(cursor as *const NSCursor as *mut NSCursor) }?;
    let stable = Retained::as_ptr(&retained) as *mut NSCursor;
    IMAGE_CURSORS.with(|cache| {
        let mut cache = cache.borrow_mut();
        if cache.len() >= IMAGE_SLOTS {
            cache.remove(0);
        }
        cache.push((key, retained));
    });
    Some(stable)
}

/// The image cursor a `url(...)` cursor asks for, decoded from its bytes.
pub(super) fn image_cursor(image: &CursorImage) -> Option<*mut NSCursor> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(image.data.as_bytes())
        .ok()?;
    let data = NSData::with_bytes(&bytes);
    let picture = NSImage::initWithData(NSImage::alloc(), &data)?;
    let cursor = NSCursor::initWithImage_hotSpot(
        NSCursor::alloc(),
        &picture,
        NSPoint::new(image.hot_x, image.hot_y),
    );
    stable_image_cursor(&cursor)
}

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

/// A 64-bit hash of the cursor image's pixels. `CGImageForProposedRect` on the
/// snapshot rep WebKit created measured at 6.7 us, far below one frame.
fn image_hash(image: &NSImage) -> Option<u64> {
    // Fast path: the image already carries an `NSBitmapImageRep`. Its pixels
    // are read without copying.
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
        // SAFETY: the bitmap owns `row * height` bytes for as long as the image
        // is alive, and the hash reads them without keeping them.
        return Some(fnv1a(unsafe { std::slice::from_raw_parts(data, len) }));
    }
    // WebKit builds image cursors from a CGImage, which lands in a snapshot
    // representation without a bitmap.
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

// ---------------------------------------------------------------------------
// Test surface
// ---------------------------------------------------------------------------

/// The shape table must be total and stable: every token names a cursor, the
/// same token names the same object, and an unknown token is the arrow.
#[cfg(test)]
pub(crate) fn shape_cursor_for_test(shape: &str) -> *mut NSCursor {
    shape_cursor(shape)
}

#[cfg(test)]
pub(crate) fn arrow_cursor_for_test() -> *mut NSCursor {
    shape_cursor("arrow")
}

/// The core cursor of a WebKit type: stable per type, and a cursor whose
/// CoreCursorType is that type (AppKit draws the pointer from it).
#[cfg(test)]
pub(crate) fn core_cursor_for_test(type_: isize) -> *mut NSCursor {
    core_cursor(type_).unwrap_or(std::ptr::null_mut())
}

/// Two platform cursors built from the same picture and hot spot, each passed
/// through the identity cache; the caller asserts they resolve to one object.
#[cfg(test)]
pub(crate) fn image_identity_for_test(
    png: &[u8],
    size: f64,
    hotspot: (f64, f64),
) -> Option<(*mut NSCursor, *mut NSCursor)> {
    let data = NSData::with_bytes(png);
    let image = NSImage::initWithData(NSImage::alloc(), &data)?;
    image.setSize(NSSize::new(size, size));
    let first = NSCursor::initWithImage_hotSpot(
        NSCursor::alloc(),
        &image,
        NSPoint::new(hotspot.0, hotspot.1),
    );
    let second = NSCursor::initWithImage_hotSpot(
        NSCursor::alloc(),
        &image,
        NSPoint::new(hotspot.0, hotspot.1),
    );
    Some((stable_image_cursor(&first)?, stable_image_cursor(&second)?))
}

/// The image cursor decoded from a base64 payload, through the same cache.
#[cfg(test)]
pub(crate) fn image_cursor_for_test(image: &CursorImage) -> Option<*mut NSCursor> {
    image_cursor(image)
}
