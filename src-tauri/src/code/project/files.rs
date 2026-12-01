//! File text read/write and the content search.

use super::*;

/// Reads a text file. A binary file (with NUL bytes) returns no content, only
/// the binary flag.
pub fn read_text(path: &Path) -> Result<(String, bool, u64), String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("READ_FAILED: {}", e))?;
    if meta.is_dir() {
        return Err("READ_FAILED: 是目录".to_string());
    }
    let size = meta.len();
    if size > MAX_TEXT_BYTES {
        return Ok((String::new(), true, size));
    }
    // A known binary suffix is handled as binary without sniffing the content:
    // a bitmap/font/archive is garbage even when its first 8 KiB happen to hold
    // no NUL — opened as text in the editor, the first save would corrupt the
    // original file (the image preview reads the original through the asset
    // protocol and never comes here).
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if is_binary_ext(&ext) {
        return Ok((String::new(), true, size));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("READ_FAILED: {}", e))?;
    // A NUL byte in the first 8 KiB means binary (the same idea git uses).
    let head = &bytes[..bytes.len().min(8192)];
    if head.contains(&0) {
        return Ok((String::new(), true, size));
    }
    let text = String::from_utf8_lossy(&bytes).to_string();
    Ok((text, false, size))
}

/// Writes a file (creates the parent directory when it is missing).
pub fn write_text(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("WRITE_FAILED: {}", e))?;
    }
    std::fs::write(path, content).map_err(|e| format!("WRITE_FAILED: {}", e))
}

/// Searches the contents of the already scanned files (literal, case
/// insensitive).
///
/// Only [`CodeTree::searchable`] entries are read: the ignore-hidden ones are
/// in the tree but must not flood the results. Only suffixes known to be text
/// are searched, so a binary never drags the
/// search through garbage. The number of hits is capped — a single search
/// dumping the whole repository is meaningless.
pub fn search_contents(
    root: &Path,
    tree: &CodeTree,
    query: &str,
    limit: usize,
) -> Vec<CodeSearchHit> {
    if query.is_empty() {
        return Vec::new();
    }
    let needle = query.to_lowercase();
    let mut hits = Vec::new();
    for entry in tree.searchable() {
        if entry.is_dir || hits.len() >= limit {
            continue;
        }
        let ext = Path::new(&entry.path)
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if is_binary_ext(&ext) {
            continue;
        }
        let path = match resolve_in(root, &entry.path) {
            Ok(p) => p,
            Err(_) => continue,
        };
        let (text, binary, _) = match read_text(&path) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if binary {
            continue;
        }
        for (i, line) in text.lines().enumerate() {
            if line.to_lowercase().contains(&needle) {
                hits.push(CodeSearchHit {
                    path: entry.path.clone(),
                    line: i as u32,
                    text: line.chars().take(400).collect(),
                });
                if hits.len() >= limit {
                    return hits;
                }
            }
        }
    }
    hits
}

/// Binary/large-file suffixes excluded by extension.
pub(super) fn is_binary_ext(ext: &str) -> bool {
    matches!(
        ext,
        "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "bmp"
            | "ico"
            | "avif"
            | "pdf"
            | "zip"
            | "gz"
            | "bz2"
            | "xz"
            | "zst"
            | "7z"
            | "rar"
            | "tar"
            | "woff"
            | "woff2"
            | "ttf"
            | "otf"
            | "eot"
            | "mp3"
            | "mp4"
            | "mov"
            | "wav"
            | "flac"
            | "ogg"
            | "webm"
            | "so"
            | "dylib"
            | "dll"
            | "exe"
            | "bin"
            | "o"
            | "a"
            | "class"
            | "wasm"
            | "pyc"
            | "rlib"
            | "node"
    )
}
