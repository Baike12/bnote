//! PDF pages for the Read tool, backed by macOS PDFKit.
//!
//! The old in-house PDF text extractor was removed with pdf2md; PDFKit ships
//! with macOS and returns the text layer of each page for a page range,
//! which is all an agent needs to read a paper or a spec without adding a
//! large parser back into the binary.

use super::web::truncate;
use super::*;

/// Pages returned by one Read unless the model asks for a range.
const DEFAULT_PDF_PAGES: usize = 10;
/// Upper bound per Read: each page can be several KB of text.
const MAX_PDF_PAGES: usize = 20;

/// Parses `pages` ("3", "1-3,7") into ascending, deduplicated 1-based page
/// numbers, validated against the document's page count.
pub(super) fn parse_page_spec(spec: Option<&str>, total: usize) -> Result<Vec<usize>, String> {
    let spec = spec.map(str::trim).filter(|s| !s.is_empty());
    let Some(text) = spec else {
        if total == 0 {
            return Err("the PDF has no pages".to_string());
        }
        return Ok((1..=total.min(DEFAULT_PDF_PAGES)).collect());
    };
    let mut pages: Vec<usize> = Vec::new();
    for part in text.split(',') {
        let part = part.trim();
        if part.is_empty() {
            return Err(format!("invalid pages value: {text}"));
        }
        let parse = |s: &str| -> Result<usize, String> {
            s.trim()
                .parse::<usize>()
                .map_err(|_| format!("invalid page number: {s}"))
        };
        let (start, end) = match part.split_once('-') {
            Some((a, b)) => (parse(a)?, parse(b)?),
            None => {
                let page = parse(part)?;
                (page, page)
            }
        };
        if start == 0 || end == 0 {
            return Err("page numbers start at 1".to_string());
        }
        if start > end {
            return Err(format!("page range {part} is reversed"));
        }
        if end > total {
            return Err(format!(
                "page {end} is out of range (the PDF has {total} page{})",
                if total == 1 { "" } else { "s" }
            ));
        }
        for page in start..=end {
            if !pages.contains(&page) {
                pages.push(page);
            }
            if pages.len() > MAX_PDF_PAGES {
                return Err(format!("at most {MAX_PDF_PAGES} pages per Read"));
            }
        }
    }
    if pages.is_empty() {
        return Err("no pages requested".to_string());
    }
    Ok(pages)
}

/// Opens the PDF, resolves the requested pages and extracts each page's text.
/// Returns (page count, requested pages, (page number, text) pairs).
pub(super) fn extract_pages(
    path: &Path,
    spec: Option<&str>,
) -> Result<(usize, Vec<usize>, Vec<(usize, String)>), String> {
    #[cfg(target_os = "macos")]
    {
        mac::extract(path, spec)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (path, spec);
        Err("PDF reading uses macOS PDFKit and is unavailable on this platform".to_string())
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use objc2::msg_send;
    use objc2::rc::autoreleasepool;
    use objc2::runtime::{AnyClass, AnyObject};

    #[link(name = "PDFKit", kind = "framework")]
    extern "C" {}

    unsafe fn ns_string(text: &str) -> *mut AnyObject {
        let c = std::ffi::CString::new(text).unwrap_or_default();
        let s: *mut AnyObject = msg_send![objc2::class!(NSString), alloc];
        msg_send![s, initWithUTF8String: c.as_ptr()]
    }

    unsafe fn ns_to_string(s: *mut AnyObject) -> Option<String> {
        if s.is_null() {
            return None;
        }
        let ptr: *const std::ffi::c_char = msg_send![s, UTF8String];
        if ptr.is_null() {
            return None;
        }
        Some(std::ffi::CStr::from_ptr(ptr).to_string_lossy().into_owned())
    }

    pub(super) fn extract(
        path: &Path,
        spec: Option<&str>,
    ) -> Result<(usize, Vec<usize>, Vec<(usize, String)>), String> {
        let path_text = path.to_string_lossy().into_owned();
        autoreleasepool(|_| unsafe {
            let Some(cls) = AnyClass::get(c"PDFDocument") else {
                return Err("PDFKit is unavailable".to_string());
            };
            let path_ns = ns_string(&path_text);
            if path_ns.is_null() {
                return Err("cannot allocate an NSString".to_string());
            }
            let url: *mut AnyObject = msg_send![objc2::class!(NSURL), fileURLWithPath: path_ns];
            let _: () = msg_send![path_ns, release];
            if url.is_null() {
                return Err("cannot build the PDF URL".to_string());
            }
            let doc_alloc: *mut AnyObject = msg_send![cls, alloc];
            let doc: *mut AnyObject = msg_send![doc_alloc, initWithURL: url];
            if doc.is_null() {
                return Err(format!("cannot open {} as a PDF", path.display()));
            }
            let count: usize = msg_send![doc, pageCount];
            let pages = match parse_page_spec(spec, count) {
                Ok(pages) => pages,
                Err(e) => {
                    let _: () = msg_send![doc, release];
                    return Err(e);
                }
            };
            let mut out = Vec::with_capacity(pages.len());
            for &page in &pages {
                let obj: *mut AnyObject = msg_send![doc, pageAtIndex: page - 1];
                if obj.is_null() {
                    continue;
                }
                let s: *mut AnyObject = msg_send![obj, string];
                let text = ns_to_string(s).unwrap_or_default();
                out.push((page, text));
            }
            let _: () = msg_send![doc, release];
            Ok((count, pages, out))
        })
    }
}

/// Read a PDF: the requested pages' text, capped like any other Read result.
pub(super) async fn read_pdf(path: &Path, pages_spec: Option<&str>) -> ToolOutput {
    let meta = match tokio::fs::metadata(path).await {
        Ok(meta) => meta,
        Err(e) => return ToolOutput::text(false, format!("read failed: {e}")),
    };
    if meta.is_dir() {
        return ToolOutput::text(
            false,
            format!("{} is a directory; use LS to list it", path.display()),
        );
    }
    let owned = path.to_path_buf();
    let spec = pages_spec.map(str::to_string);
    let extracted =
        tokio::task::spawn_blocking(move || extract_pages(&owned, spec.as_deref())).await;
    let (total, pages, texts) = match extracted {
        Ok(Ok(value)) => value,
        Ok(Err(e)) => return ToolOutput::text(false, e),
        Err(e) => return ToolOutput::text(false, format!("PDF read failed: {e}")),
    };
    let page_list = pages
        .iter()
        .map(|p| p.to_string())
        .collect::<Vec<_>>()
        .join(", ");
    let mut out = format!(
        "PDF {} ({total} page{}); pages {page_list}\n",
        path.display(),
        if total == 1 { "" } else { "s" }
    );
    let mut capped = false;
    for (page, text) in texts {
        let trimmed = text.trim();
        let mut section = format!("--- Page {page} ---\n");
        if trimmed.is_empty() {
            section.push_str("(no extractable text on this page)\n");
        } else {
            section.push_str(trimmed);
            section.push('\n');
        }
        if out.len() + section.len() > MAX_RESULT_BYTES {
            let room = MAX_RESULT_BYTES.saturating_sub(out.len());
            if room > 200 && !capped {
                out.push_str(&truncate(&section, room));
            }
            capped = true;
            break;
        }
        out.push_str(&section);
    }
    if capped {
        out.push_str(
            "…(PDF output capped; request the remaining pages with a narrower `pages` range)\n",
        );
    }
    ToolOutput::text(true, out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_spec_defaults_to_the_first_ten_pages() {
        assert_eq!(parse_page_spec(None, 3).unwrap(), vec![1, 2, 3]);
        assert_eq!(parse_page_spec(Some(""), 25).unwrap().len(), 10);
    }

    #[test]
    fn page_spec_accepts_ranges_and_lists() {
        assert_eq!(
            parse_page_spec(Some("1-3,7"), 10).unwrap(),
            vec![1, 2, 3, 7]
        );
        assert_eq!(parse_page_spec(Some("4,4,2"), 10).unwrap(), vec![4, 2]);
    }

    #[test]
    fn page_spec_rejects_bad_ranges() {
        assert!(parse_page_spec(Some("0"), 5).is_err());
        assert!(parse_page_spec(Some("5-2"), 5).is_err());
        assert!(parse_page_spec(Some("9"), 5)
            .unwrap_err()
            .contains("out of range"));
        assert!(parse_page_spec(Some("abc"), 5).is_err());
        assert!(parse_page_spec(Some("1-30"), 40)
            .unwrap_err()
            .contains("at most"));
    }
}
