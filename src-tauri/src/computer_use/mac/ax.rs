//! ApplicationServices accessibility access: permission check, bounded AX tree
//! projection over one window, and semantic element actions.

use super::super::Rect;
use core_foundation::base::TCFType;
use core_foundation::string::CFString;
use core_foundation_sys::array::{CFArrayGetCount, CFArrayGetValueAtIndex, CFArrayRef};
use core_foundation_sys::base::{
    CFEqual, CFGetTypeID, CFIndex, CFRelease, CFRetain, CFTypeID, CFTypeRef,
};
use core_foundation_sys::number::{
    kCFNumberDoubleType, kCFNumberSInt64Type, CFBooleanGetTypeID, CFBooleanGetValue, CFBooleanRef,
    CFNumberGetTypeID, CFNumberGetValue, CFNumberRef,
};
use core_foundation_sys::string::{CFStringGetTypeID, CFStringRef};
use std::ffi::{c_void, CString};
use std::sync::OnceLock;

pub type AxRef = *const c_void;

const AX_ERROR_SUCCESS: i32 = 0;
const AX_ERROR_API_DISABLED: i32 = -25211;
const AX_ERROR_ATTRIBUTE_UNSUPPORTED: i32 = -25205;
const AX_ERROR_NO_VALUE: i32 = -25212;

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(options: *const c_void) -> bool;
    fn AXUIElementCreateApplication(pid: i32) -> AxRef;
    fn AXUIElementCopyAttributeValue(
        element: *const c_void,
        attribute: *const c_void,
        value: *mut *const c_void,
    ) -> i32;
    fn AXUIElementCopyActionNames(element: AxRef, names: *mut CFArrayRef) -> i32;
    fn AXUIElementPerformAction(element: AxRef, action: CFStringRef) -> i32;
    fn AXUIElementSetAttributeValue(
        element: AxRef,
        attribute: CFStringRef,
        value: CFTypeRef,
    ) -> i32;
    fn AXUIElementIsAttributeSettable(
        element: AxRef,
        attribute: CFStringRef,
        settable: *mut bool,
    ) -> i32;
    fn AXUIElementSetMessagingTimeout(element: AxRef, timeout_seconds: f32) -> i32;
    fn AXValueGetTypeID() -> CFTypeID;
    fn AXValueGetValue(value: CFTypeRef, kind: u32, out: *mut c_void) -> bool;

}

const AX_VALUE_CG_POINT: u32 = 1;
const AX_VALUE_CG_SIZE: u32 = 2;
const MAX_DEPTH: usize = 10;
const MAX_STRING_CHARS: usize = 180;

#[derive(Clone, Debug)]
pub struct AxElement(pub AxRef);

// AXUIElement is a thread-safe CF object; AX workers call it off the main
// thread (the same model as the system accessibility clients).
unsafe impl Send for AxElement {}
unsafe impl Sync for AxElement {}

impl Drop for AxElement {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CFRelease(self.0 as CFTypeRef) };
        }
    }
}

impl AxElement {
    fn retain(ptr: AxRef) -> Self {
        if !ptr.is_null() {
            unsafe { CFRetain(ptr as CFTypeRef) };
        }
        AxElement(ptr)
    }

    pub fn press(&self) -> Result<(), String> {
        let action = CFString::new("AXPress");
        let code = unsafe { AXUIElementPerformAction(self.0, action.as_concrete_TypeRef()) };
        ax_result(code, "perform AXPress")
    }

    pub fn set_value(&self, text: &str) -> Result<(), String> {
        let attribute = CFString::new("AXValue");
        let value = CFString::new(text);
        let code = unsafe {
            AXUIElementSetAttributeValue(
                self.0,
                attribute.as_concrete_TypeRef(),
                value.as_concrete_TypeRef() as CFTypeRef,
            )
        };
        ax_result(code, "set AXValue")
    }

    pub fn set_focused(&self) -> Result<(), String> {
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        let attribute = CFString::new("AXFocused");
        let code = unsafe {
            let value: *mut AnyObject = msg_send![class!(NSNumber), numberWithBool: true];
            AXUIElementSetAttributeValue(
                self.0,
                attribute.as_concrete_TypeRef(),
                value as CFTypeRef,
            )
        };
        ax_result(code, "set AXFocused")
    }
}

#[derive(Clone, Debug)]
pub struct AxNode {
    pub element: AxElement,
    pub role: String,
    pub title: Option<String>,
    pub value: Option<String>,
    pub bounds: Option<Rect>,
    pub actions: Vec<String>,
    pub enabled: Option<bool>,
    pub value_settable: bool,
}

impl AxNode {
    pub fn has_action(&self, action: &str) -> bool {
        self.actions.iter().any(|a| a == action)
    }
}

#[derive(Debug, Default)]
pub struct AxTree {
    pub nodes: Vec<AxNode>,
    pub lines: Vec<String>,
    pub truncated: bool,
    pub window_title: Option<String>,
    pub scoped_to_window: bool,
}

/// Bounded tree projection rooted at the AX window matching `window_id`.
/// `None` in `scoped_to_window` means AX could not identify that window (for
/// example a floating panel); the caller still has screenshot coordinates.
pub fn snapshot_tree(pid: i32, window_id: u32, max_elements: usize) -> Result<AxTree, String> {
    if !accessibility_trusted() {
        return Err(
            "PERMISSION_DENIED: Accessibility permission is required (System Settings → Privacy & Security → Accessibility)".into(),
        );
    }
    let app = AxElement(unsafe { AXUIElementCreateApplication(pid) });
    if app.0.is_null() {
        return Err(format!(
            "AX_APP_UNAVAILABLE: cannot create application for pid={pid}"
        ));
    }
    unsafe {
        AXUIElementSetMessagingTimeout(app.0, 0.5);
    }

    let windows = copy_array_attr(&app, "AXWindows")?;
    let mut selected: Option<AxElement> = None;
    for window in &windows {
        if get_window_id(window).is_some_and(|id| id == window_id) {
            selected = Some(window.clone());
            break;
        }
    }
    if selected.is_none() {
        // Fall back to main/focused window only when the _AXUIElementGetWindow
        // symbol is unavailable; otherwise another window's refs would target
        // the wrong surface.
        if window_id_symbol_available().is_none() {
            let main = copy_element_attr(&app, "AXMainWindow")
                .or_else(|| copy_element_attr(&app, "AXFocusedWindow"));
            selected = main.or_else(|| windows.first().cloned());
        }
    }
    let Some(root) = selected else {
        return Ok(AxTree {
            scoped_to_window: false,
            ..AxTree::default()
        });
    };
    let window_title = string_attr(&root, "AXTitle")?;

    let mut tree = AxTree {
        window_title,
        scoped_to_window: true,
        ..AxTree::default()
    };
    let mut stack: Vec<(AxElement, usize)> = vec![(root, 0)];
    let mut visited: Vec<AxRef> = Vec::new();
    let max_elements = max_elements.max(1);

    while let Some((element, depth)) = stack.pop() {
        if tree.nodes.len() >= max_elements {
            tree.truncated = true;
            break;
        }
        if depth > MAX_DEPTH {
            tree.truncated = true;
            continue;
        }
        if visited
            .iter()
            .any(|seen| unsafe { CFEqual(*seen as CFTypeRef, element.0 as CFTypeRef) != 0 })
        {
            continue;
        }
        visited.push(element.0);

        let role = match string_attr(&element, "AXRole") {
            Ok(role) => role.unwrap_or_else(|| "AXUnknown".into()),
            Err(_) => continue,
        };
        let subrole = string_attr(&element, "AXSubrole").unwrap_or_default();
        let secure = is_secure_role(&role, subrole.as_deref());
        let title = string_attr(&element, "AXTitle").ok().flatten();
        let description = string_attr(&element, "AXDescription").ok().flatten();
        let identifier = string_attr(&element, "AXIdentifier").ok().flatten();
        let placeholder = string_attr(&element, "AXPlaceholderValue").ok().flatten();
        let value = if secure {
            Some("••••".to_string())
        } else {
            read_value(&element).unwrap_or(None)
        };
        let enabled = bool_attr(&element, "AXEnabled").ok().flatten();
        let focused = bool_attr(&element, "AXFocused").ok().flatten();
        let bounds = element_bounds(&element);
        let actions = action_names(&element).unwrap_or_default();
        let value_settable = is_settable(&element, "AXValue");

        let mut line = format!(
            "[e{}] {}{}{}",
            tree.nodes.len(),
            "  ".repeat(depth),
            role,
            subrole
                .as_deref()
                .map(|s| format!(" ({s})"))
                .unwrap_or_default()
        );
        if let Some(t) = title.as_deref().filter(|s| !s.is_empty()) {
            line.push_str(&format!(" \"{}\"", one_line(t)));
        }
        if let Some(v) = value.as_deref().filter(|s| !s.is_empty()) {
            line.push_str(&format!(" value=\"{}\"", one_line(v)));
        }
        if let Some(d) = description
            .as_deref()
            .filter(|s| !s.is_empty() && Some(*s) != title.as_deref())
        {
            line.push_str(&format!(" desc=\"{}\"", one_line(d)));
        }
        if let Some(id) = identifier.as_deref().filter(|s| !s.is_empty()) {
            line.push_str(&format!(" id=\"{}\"", one_line(id)));
        }
        if let Some(p) = placeholder.as_deref().filter(|s| !s.is_empty()) {
            line.push_str(&format!(" placeholder=\"{}\"", one_line(p)));
        }
        if !actions.is_empty() {
            line.push_str(&format!(" actions=[{}]", actions.join(",")));
        }
        if let Some(en) = enabled {
            if !en {
                line.push_str(" enabled=false");
            }
        }
        if focused == Some(true) {
            line.push_str(" focused");
        }
        if let Some(b) = bounds {
            line.push_str(&format!(
                " @({:.0},{:.0} {:.0}x{:.0})",
                b.x, b.y, b.width, b.height
            ));
        }
        tree.nodes.push(AxNode {
            element: element.clone(),
            role: role.clone(),
            title: title.clone(),
            value: value.clone(),
            bounds,
            actions: actions.clone(),
            enabled,
            value_settable,
        });
        tree.lines.push(line.clone());

        // Children come last; push reversed so the first child is visited first.
        let children = copy_array_attr(&element, "AXChildren").unwrap_or_default();
        for child in children.into_iter().rev() {
            stack.push((child, depth + 1));
        }
    }
    Ok(tree)
}

fn is_secure_role(role: &str, subrole: Option<&str>) -> bool {
    role == "AXSecureTextField" || subrole == Some("AXSecureTextField")
}

fn one_line(text: &str) -> String {
    let mut out = String::new();
    for ch in text.chars().take(MAX_STRING_CHARS) {
        match ch {
            '\n' | '\r' => out.push_str("\\n"),
            '\t' => out.push(' '),
            c => out.push(c),
        }
    }
    if text.chars().count() > MAX_STRING_CHARS {
        out.push('…');
    }
    out
}

fn ax_result(code: i32, operation: &str) -> Result<(), String> {
    if code == AX_ERROR_SUCCESS {
        Ok(())
    } else if code == AX_ERROR_API_DISABLED {
        Err("PERMISSION_DENIED: Accessibility permission is not granted".into())
    } else {
        Err(format!("AX_ERROR: {operation} failed ({code})"))
    }
}

pub fn accessibility_trusted() -> bool {
    unsafe { AXIsProcessTrusted() }
}

/// Shows the macOS accessibility consent sheet (once per app) and returns the
/// current status.
pub fn request_accessibility_prompt() -> bool {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    unsafe {
        let dict: *mut AnyObject = msg_send![class!(NSMutableDictionary), new];
        let key_c = CString::new("AXTrustedCheckOptionPrompt").expect("static key");
        let key: *mut AnyObject = msg_send![
            class!(NSString),
            stringWithUTF8String: key_c.as_ptr()
        ];
        let value: *mut AnyObject = msg_send![class!(NSNumber), numberWithBool: true];
        let _: () = msg_send![dict, setObject: value, forKey: key];
        let trusted = AXIsProcessTrustedWithOptions(dict as *const c_void);
        let _: () = msg_send![dict, release];
        trusted
    }
}

fn copy_attr(element: &AxElement, name: &str) -> Result<Option<CFTypeRef>, String> {
    let attr = CFString::new(name);
    let mut value: CFTypeRef = std::ptr::null();
    let code = unsafe {
        AXUIElementCopyAttributeValue(
            element.0,
            attr.as_concrete_TypeRef() as *const c_void,
            &mut value as *mut CFTypeRef,
        )
    };
    if code == AX_ERROR_SUCCESS {
        if value.is_null() {
            Ok(None)
        } else {
            Ok(Some(value))
        }
    } else if code == AX_ERROR_ATTRIBUTE_UNSUPPORTED || code == AX_ERROR_NO_VALUE {
        Ok(None)
    } else {
        Err(ax_error_string(code))
    }
}

fn ax_error_string(code: i32) -> String {
    if code == AX_ERROR_API_DISABLED {
        "PERMISSION_DENIED: Accessibility permission is not granted".into()
    } else {
        format!("AX_ERROR: accessibility call failed ({code})")
    }
}

fn string_attr(element: &AxElement, name: &str) -> Result<Option<String>, String> {
    let Some(raw) = copy_attr(element, name)? else {
        return Ok(None);
    };
    let out = unsafe {
        if CFGetTypeID(raw) == CFStringGetTypeID() {
            Some(CFString::wrap_under_get_rule(raw as CFStringRef).to_string())
        } else {
            None
        }
    };
    unsafe { CFRelease(raw) };
    Ok(out)
}

fn bool_attr(element: &AxElement, name: &str) -> Result<Option<bool>, String> {
    let Some(raw) = copy_attr(element, name)? else {
        return Ok(None);
    };
    let out = unsafe {
        if CFGetTypeID(raw) == CFBooleanGetTypeID() {
            Some(CFBooleanGetValue(raw as CFBooleanRef))
        } else {
            None
        }
    };
    unsafe { CFRelease(raw) };
    Ok(out)
}

fn number_value(raw: CFTypeRef) -> Option<f64> {
    unsafe {
        let id = CFGetTypeID(raw);
        if id == CFNumberGetTypeID() {
            let mut value: f64 = 0.0;
            let ok = CFNumberGetValue(
                raw as CFNumberRef,
                kCFNumberDoubleType,
                &mut value as *mut f64 as *mut c_void,
            );
            return ok.then_some(value);
        }
        if id == CFBooleanGetTypeID() {
            return Some(if CFBooleanGetValue(raw as CFBooleanRef) {
                1.0
            } else {
                0.0
            });
        }
        None
    }
}

fn read_value(element: &AxElement) -> Result<Option<String>, String> {
    let Some(raw) = copy_attr(element, "AXValue")? else {
        return Ok(None);
    };
    let out = unsafe {
        let id = CFGetTypeID(raw);
        if id == CFStringGetTypeID() {
            Some(CFString::wrap_under_get_rule(raw as CFStringRef).to_string())
        } else if id == CFNumberGetTypeID() {
            let mut value: i64 = 0;
            if CFNumberGetValue(
                raw as CFNumberRef,
                kCFNumberSInt64Type,
                &mut value as *mut i64 as *mut c_void,
            ) {
                Some(value.to_string())
            } else {
                number_value(raw).map(|v| v.to_string())
            }
        } else if id == CFBooleanGetTypeID() {
            Some(CFBooleanGetValue(raw as CFBooleanRef).to_string())
        } else {
            None
        }
    };
    unsafe { CFRelease(raw) };
    Ok(out)
}

fn copy_array_attr(element: &AxElement, name: &str) -> Result<Vec<AxElement>, String> {
    let Some(raw) = copy_attr(element, name)? else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    unsafe {
        let count = CFArrayGetCount(raw as CFArrayRef);
        for i in 0..count.max(0) {
            let item = CFArrayGetValueAtIndex(raw as CFArrayRef, i as CFIndex) as CFTypeRef;
            if !item.is_null() {
                out.push(AxElement::retain(item as AxRef));
            }
        }
        CFRelease(raw);
    }
    Ok(out)
}

fn copy_element_attr(element: &AxElement, name: &str) -> Option<AxElement> {
    let raw = copy_attr(element, name).ok().flatten()?;
    let out = if unsafe { CFGetTypeID(raw) == ax_ui_element_type_id() } {
        Some(AxElement::retain(raw as AxRef))
    } else {
        None
    };
    unsafe { CFRelease(raw) };
    out
}

fn action_names(element: &AxElement) -> Result<Vec<String>, String> {
    let mut names: CFArrayRef = std::ptr::null();
    let code = unsafe { AXUIElementCopyActionNames(element.0, &mut names) };
    if code != AX_ERROR_SUCCESS || names.is_null() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    unsafe {
        let count = CFArrayGetCount(names);
        for i in 0..count.max(0) {
            let item = CFArrayGetValueAtIndex(names, i as CFIndex) as CFTypeRef;
            if !item.is_null() && CFGetTypeID(item) == CFStringGetTypeID() {
                out.push(CFString::wrap_under_get_rule(item as CFStringRef).to_string());
            }
        }
        CFRelease(names as CFTypeRef);
    }
    Ok(out)
}

fn is_settable(element: &AxElement, name: &str) -> bool {
    let attr = CFString::new(name);
    let mut settable = false;
    let code = unsafe {
        AXUIElementIsAttributeSettable(element.0, attr.as_concrete_TypeRef(), &mut settable)
    };
    code == AX_ERROR_SUCCESS && settable
}

#[repr(C)]
struct RawPoint {
    x: f64,
    y: f64,
}

#[repr(C)]
struct RawSize {
    width: f64,
    height: f64,
}

fn element_bounds(element: &AxElement) -> Option<Rect> {
    let pos = copy_attr(element, "AXPosition").ok().flatten()?;
    let size = copy_attr(element, "AXSize").ok().flatten()?;
    let mut point = RawPoint { x: 0.0, y: 0.0 };
    let mut sz = RawSize {
        width: 0.0,
        height: 0.0,
    };
    let ok = unsafe {
        CFGetTypeID(pos) == AXValueGetTypeID()
            && CFGetTypeID(size) == AXValueGetTypeID()
            && AXValueGetValue(
                pos,
                AX_VALUE_CG_POINT,
                &mut point as *mut RawPoint as *mut c_void,
            )
            && AXValueGetValue(
                size,
                AX_VALUE_CG_SIZE,
                &mut sz as *mut RawSize as *mut c_void,
            )
    };
    unsafe {
        CFRelease(pos);
        CFRelease(size);
    }
    if !ok
        || !point.x.is_finite()
        || !point.y.is_finite()
        || !sz.width.is_finite()
        || !sz.height.is_finite()
    {
        return None;
    }
    Some(Rect {
        x: point.x,
        y: point.y,
        width: sz.width,
        height: sz.height,
    })
}

fn ax_ui_element_type_id() -> CFTypeID {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static ID: AtomicUsize = AtomicUsize::new(usize::MAX);
    let cached = ID.load(Ordering::Relaxed);
    if cached != usize::MAX {
        return cached;
    }
    // AXUIElementGetTypeID is exported by ApplicationServices; avoid a second
    // extern block by reading the system-wide element's type id.
    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXUIElementGetTypeID() -> CFTypeID;
    }
    let id = unsafe { AXUIElementGetTypeID() };
    ID.store(id, Ordering::Relaxed);
    id
}

type GetWindowFn = unsafe extern "C" fn(AxRef, *mut u32) -> i32;

fn window_id_symbol() -> Option<GetWindowFn> {
    static SYMBOL: OnceLock<Option<GetWindowFn>> = OnceLock::new();
    *SYMBOL.get_or_init(|| {
        let name = CString::new("_AXUIElementGetWindow").ok()?;
        let ptr = unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) };
        if ptr.is_null() {
            None
        } else {
            Some(unsafe { std::mem::transmute::<*mut c_void, GetWindowFn>(ptr) })
        }
    })
}

fn window_id_symbol_available() -> Option<GetWindowFn> {
    window_id_symbol()
}

fn get_window_id(element: &AxElement) -> Option<u32> {
    let func = window_id_symbol()?;
    let mut id: u32 = 0;
    let code = unsafe { func(element.0, &mut id) };
    (code == AX_ERROR_SUCCESS && id != 0).then_some(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_line_collapses_newlines_and_caps_length() {
        assert_eq!(one_line("first\nsecond\tline"), "first\\nsecond line");
        let long = "a".repeat(MAX_STRING_CHARS + 5);
        let out = one_line(&long);
        assert!(out.ends_with('…'));
        assert_eq!(out.chars().count(), MAX_STRING_CHARS + 1);
    }

    #[test]
    fn ax_result_maps_api_disabled_to_permission_error() {
        assert!(ax_result(AX_ERROR_API_DISABLED, "x")
            .unwrap_err()
            .starts_with("PERMISSION_DENIED"));
        assert!(ax_result(AX_ERROR_SUCCESS, "x").is_ok());
    }

    #[test]
    fn secure_text_fields_are_detected_before_reading_their_value() {
        assert!(is_secure_role("AXTextField", Some("AXSecureTextField")));
        assert!(is_secure_role("AXSecureTextField", None));
        assert!(!is_secure_role("AXTextField", None));
        assert!(!is_secure_role("AXTextArea", Some("AXSecureTextField2")));
    }
}
