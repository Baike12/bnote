//! Window-only screenshots through ScreenCaptureKit and PNG encoding through
//! ImageIO. The completion callbacks are bridged to the calling thread with a
//! bounded channel; no capture blocks the main run loop.

use super::super::Rect;
use block2::RcBlock;
use core_foundation::base::TCFType;
use core_foundation::string::CFString;
use core_foundation_sys::base::{CFRelease, CFTypeRef};
use core_foundation_sys::data::{
    CFDataCreateMutable, CFDataGetBytePtr, CFDataGetLength, CFDataRef, CFMutableDataRef,
};
use core_foundation_sys::string::CFStringRef;
use objc2::AnyThread;
use objc2_core_graphics::CGImage;
use objc2_foundation::{NSError, NSString};
use objc2_screen_capture_kit::{
    SCContentFilter, SCScreenshotManager, SCShareableContent, SCStreamConfiguration,
};
use std::ffi::c_void;
use std::sync::mpsc;
use std::time::Duration;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}

#[link(name = "ImageIO", kind = "framework")]
extern "C" {
    fn CGImageDestinationCreateWithData(
        data: CFMutableDataRef,
        uti: CFStringRef,
        count: usize,
        options: *const c_void,
    ) -> *mut c_void;
    fn CGImageDestinationAddImage(
        destination: *mut c_void,
        image: *const c_void,
        properties: *const c_void,
    );
    fn CGImageDestinationFinalize(destination: *mut c_void) -> bool;
}

#[derive(Debug, Clone)]
pub struct CapturedImage {
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

pub fn screen_recording_trusted() -> bool {
    unsafe { CGPreflightScreenCaptureAccess() }
}

/// Triggers the macOS screen-recording consent prompt; returns the current
/// preflight state (the user may still need to enable bnote in System Settings).
pub fn request_screen_recording() -> bool {
    unsafe { CGRequestScreenCaptureAccess() }
}

pub fn capture_window(pid: i32, window_id: u32, expected: Rect) -> Result<CapturedImage, String> {
    if !screen_recording_trusted() {
        return Err(
            "PERMISSION_DENIED: Screen Recording permission is required (System Settings → Privacy & Security → Screen & System Audio Recording)".into(),
        );
    }
    let (tx, rx) = mpsc::channel::<Result<CapturedImage, String>>();
    let tx_outer = tx.clone();
    let outer = RcBlock::new(
        move |content: *mut SCShareableContent, error: *mut NSError| {
            let fail = |message: String| {
                let _ = tx_outer.send(Err(message));
            };
            if content.is_null() {
                fail(format!("SCREEN_CAPTURE_FAILED: {}", error_text(error)));
                return;
            }
            let content = unsafe { &*content };
            let windows = unsafe { content.windows() };
            let mut matched = None;
            for index in 0..windows.count() {
                let window = windows.objectAtIndex(index);
                let matches_id = unsafe { window.windowID() } == window_id;
                let matches_pid = unsafe { window.owningApplication() }
                    .is_some_and(|app| unsafe { app.processID() } == pid);
                if matches_id && matches_pid {
                    matched = Some(window);
                    break;
                }
            }
            let Some(window) = matched else {
                fail("WINDOW_NOT_FOUND: the window closed or no longer belongs to this app; snapshot again".into());
                return;
            };
            let frame = unsafe { window.frame() };
            let moved = (frame.origin.x - expected.x).abs() > 1.0
                || (frame.origin.y - expected.y).abs() > 1.0
                || (frame.size.width - expected.width).abs() > 1.0
                || (frame.size.height - expected.height).abs() > 1.0;
            if moved {
                fail("SNAPSHOT_STALE: the window moved or resized; snapshot again".into());
                return;
            }
            let filter = unsafe {
                SCContentFilter::initWithDesktopIndependentWindow(SCContentFilter::alloc(), &window)
            };
            let scale = unsafe { filter.pointPixelScale() } as f64;
            let content_rect = unsafe { filter.contentRect() };
            let width = ((content_rect.size.width * scale).ceil() as isize).max(1) as usize;
            let height = ((content_rect.size.height * scale).ceil() as isize).max(1) as usize;
            if width == 0 || height == 0 || width > 8192 || height > 8192 {
                fail(format!(
                    "SCREEN_CAPTURE_FAILED: invalid window pixel size ({width}x{height})"
                ));
                return;
            }
            let config = unsafe { SCStreamConfiguration::new() };
            unsafe {
                config.setWidth(width);
                config.setHeight(height);
                config.setShowsCursor(false);
                config.setIgnoreShadowsSingleWindow(true);
                config.setIgnoreGlobalClipSingleWindow(true);
                config.setIncludeChildWindows(false);
            }
            let tx_inner = tx_outer.clone();
            let inner = RcBlock::new(move |image: *mut CGImage, error: *mut NSError| {
                if image.is_null() {
                    let _ =
                        tx_inner.send(Err(format!("SCREEN_CAPTURE_FAILED: {}", error_text(error))));
                    return;
                }
                let result = unsafe { encode_png(image) };
                let _ = tx_inner.send(result);
            });
            unsafe {
                SCScreenshotManager::captureImageWithFilter_configuration_completionHandler(
                    &filter,
                    &config,
                    Some(&inner),
                );
            }
        },
    );
    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
            false,
            false,
            &outer,
        );
    }
    match rx.recv_timeout(Duration::from_secs(10)) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => Err(
            "SCREEN_CAPTURE_TIMEOUT: ScreenCaptureKit returned no image within 10 seconds".into(),
        ),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err(
            "SCREEN_CAPTURE_FAILED: the screenshot callback was interrupted by the system".into(),
        ),
    }
}

fn error_text(error: *mut NSError) -> String {
    if error.is_null() {
        return "ScreenCaptureKit returned no error description".into();
    }
    unsafe {
        let description: *mut NSString = objc2::msg_send![error, localizedDescription];
        if description.is_null() {
            "ScreenCaptureKit call failed".into()
        } else {
            (*description).to_string()
        }
    }
}

unsafe fn encode_png(image: *mut CGImage) -> Result<CapturedImage, String> {
    let data = CFDataCreateMutable(std::ptr::null(), 0);
    if data.is_null() {
        return Err("SCREEN_CAPTURE_FAILED: cannot create PNG data buffer".into());
    }
    let uti = CFString::new("public.png");
    let destination = CGImageDestinationCreateWithData(
        data as CFMutableDataRef,
        uti.as_concrete_TypeRef(),
        1,
        std::ptr::null(),
    );
    if destination.is_null() {
        CFRelease(data as CFTypeRef);
        return Err("SCREEN_CAPTURE_FAILED: cannot create PNG encoder".into());
    }
    CGImageDestinationAddImage(destination, image as *const c_void, std::ptr::null());
    let finalized = CGImageDestinationFinalize(destination);
    CFRelease(destination as CFTypeRef);
    if !finalized {
        CFRelease(data as CFTypeRef);
        return Err("SCREEN_CAPTURE_FAILED: PNG encoding failed".into());
    }
    let length = CFDataGetLength(data as CFDataRef);
    let pointer = CFDataGetBytePtr(data as CFDataRef);
    if length <= 0 || pointer.is_null() {
        CFRelease(data as CFTypeRef);
        return Err("SCREEN_CAPTURE_FAILED: PNG encoder returned no data".into());
    }
    let png = std::slice::from_raw_parts(pointer, length as usize).to_vec();
    CFRelease(data as CFTypeRef);
    let reader = image::ImageReader::new(std::io::Cursor::new(&png))
        .with_guessed_format()
        .map_err(|e| format!("SCREEN_CAPTURE_FAILED: cannot read PNG header: {e}"))?;
    let (width, height) = reader
        .into_dimensions()
        .map_err(|e| format!("SCREEN_CAPTURE_FAILED: cannot read PNG dimensions: {e}"))?;
    Ok(CapturedImage { png, width, height })
}
