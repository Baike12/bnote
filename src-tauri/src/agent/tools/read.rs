//! Read tool: text, images, and the guarded file reads.

use super::web::*;
use super::*;

pub(super) async fn read_tool(ctx: &ToolContext, input: &Value) -> ToolOutput {
    let path = input["file_path"]
        .as_str()
        .or_else(|| input["path"].as_str())
        .unwrap_or_default()
        .to_string();
    let resolved = match ctx.resolve(&path) {
        Ok(p) => p,
        Err(e) => return ToolOutput::text(false, e),
    };
    if let Some(declared) = image_media_type(&resolved) {
        return read_image(ctx, &resolved, declared).await;
    }
    let offset = input["offset"].as_u64().unwrap_or(1).max(1);
    let limit = input["limit"].as_u64();
    let (ok, text) = read_text(ctx, &resolved, offset, limit).await;
    ToolOutput::text(ok, text)
}

/// The media type a Read should attach, chosen by extension. The content is
/// verified against the magic bytes before it is sent.
pub(super) fn image_media_type(path: &Path) -> Option<&'static str> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());
    match ext.as_deref() {
        Some("png") => Some("image/png"),
        Some("jpg") | Some("jpeg") => Some("image/jpeg"),
        Some("gif") => Some("image/gif"),
        Some("webp") => Some("image/webp"),
        _ => None,
    }
}

/// The true format of an image, from its first bytes: a text file renamed to
/// `.png` must not be handed to the provider as an image block.
pub(super) fn sniff_image(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

/// An image Read: the image goes to the model only when the model can see it,
/// and only when the bytes really are the format the name claims.
pub(super) async fn read_image(ctx: &ToolContext, path: &Path, declared: &str) -> ToolOutput {
    if !ctx.vision.load(Ordering::SeqCst) {
        return ToolOutput::text(
            false,
            format!(
                "{} is an image, but the current model cannot view images (no vision). Switch to a vision model to Read it",
                path.display()
            ),
        );
    }
    let meta = match tokio::fs::metadata(path).await {
        Ok(meta) => meta,
        Err(e) => return ToolOutput::text(false, format!("read failed: {e}")),
    };
    if meta.len() > MAX_IMAGE_BYTES {
        return ToolOutput::text(
            false,
            format!(
                "{} is {} bytes, above the {} MB image limit; shrink it first",
                path.display(),
                meta.len(),
                MAX_IMAGE_BYTES / (1024 * 1024)
            ),
        );
    }
    let bytes = match tokio::fs::read(path).await {
        Ok(bytes) => bytes,
        Err(e) => return ToolOutput::text(false, format!("read failed: {e}")),
    };
    let Some(media_type) = sniff_image(&bytes) else {
        return ToolOutput::text(
            false,
            format!(
                "{} has the extension of a {} file but its content is not PNG/JPEG/GIF/WebP",
                path.display(),
                declared.trim_start_matches("image/").to_uppercase()
            ),
        );
    };
    use base64::Engine as _;
    let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
    ToolOutput {
        ok: true,
        text: format!(
            "Read image {} ({}, {:.1} KB). It is attached below.",
            path.display(),
            media_type,
            bytes.len() as f64 / 1024.0
        ),
        images: vec![InlineImage {
            media_type: media_type.to_string(),
            data,
        }],
    }
}

/// WebFetch: a bounded read with honest status handling, then HTML → text.
pub(super) async fn read_text(
    ctx: &ToolContext,
    path: &Path,
    offset: u64,
    limit: Option<u64>,
) -> (bool, String) {
    let meta = match tokio::fs::metadata(path).await {
        Ok(meta) => meta,
        Err(e) => return (false, format!("read failed: {e}")),
    };
    let mtime = match meta.modified() {
        Ok(mtime) => mtime,
        Err(e) => {
            return (
                false,
                format!(
                    "read failed: cannot read the mtime of {}: {e}",
                    path.display()
                ),
            );
        }
    };
    // An unbounded read of a large file pulls the whole thing into memory only
    // to cut the result short; make the model page through it instead.
    if limit.is_none() && meta.len() > MAX_READ_BYTES {
        return (
            false,
            format!(
                "{} is {} bytes: Read it with offset and limit instead of in one result",
                path.display(),
                meta.len()
            ),
        );
    }
    let key = ToolContext::cache_key(path);
    if let Some(state) = ctx.files.get(&key) {
        if state.mtime == mtime && state.covers(offset, limit) {
            return (
                true,
                format!(
                    "{} is unchanged since the last Read in this session: the earlier content is still in the conversation",
                    path.display()
                ),
            );
        }
    }
    let content = match tokio::fs::read_to_string(path).await {
        Ok(content) => content,
        // A binary that is not a supported image: say what Read can take, not
        // the bare "stream did not contain valid UTF-8".
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
            return (
                false,
                format!(
                    "{} is not UTF-8 text; Read handles text files and PNG/JPEG/GIF/WebP images",
                    path.display()
                ),
            );
        }
        Err(e) => return (false, format!("read failed: {e}")),
    };
    ctx.note_read(path);
    // cat -n format (CC's Read): line numbers starting at 1, honoring
    // offset/limit when given (2000 lines when the model gave no limit).
    let lines: Vec<&str> = content.lines().collect();
    let start = (offset as usize - 1).min(lines.len());
    let end = (start + limit.unwrap_or(2000) as usize).min(lines.len());
    let mut out = String::new();
    for (i, line) in lines[start..end].iter().enumerate() {
        out.push_str(&format!("{:>6}\t{}\n", start + i + 1, line));
    }
    let truncated = out.len() > MAX_RESULT_BYTES;
    ctx.files.record(
        &key,
        FileState {
            mtime,
            // A result cut by the output cap did not show the whole range, so
            // a repeat must re-send it: recording no range makes `covers` false.
            offset: (!truncated).then_some(offset),
            limit,
        },
    );
    (true, truncate(&out, MAX_RESULT_BYTES))
}
