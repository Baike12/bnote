//! Read tool: text, images, and the guarded file reads.

use super::*;
use tokio::io::AsyncBufReadExt;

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
    // A zero, negative or non-integer offset/limit is a malformed range, not
    // "from the start": saying so beats returning a page the model did not ask
    // for and cannot tell apart from a correct one.
    let offset = match input.get("offset") {
        None | Some(Value::Null) => 1,
        Some(value) => match value.as_u64() {
            Some(0) => {
                return ToolOutput::text(
                    false,
                    "offset must be at least 1 (line numbers start at 1)",
                )
            }
            Some(n) => n,
            None => {
                return ToolOutput::text(
                    false,
                    format!("offset must be a whole number >= 1, got {value}"),
                )
            }
        },
    };
    let limit = match input.get("limit") {
        None | Some(Value::Null) => None,
        Some(value) => match value.as_u64() {
            Some(0) => {
                return ToolOutput::text(
                    false,
                    "limit must be at least 1 line; omit it to read 2000",
                )
            }
            Some(n) => Some(n),
            None => {
                return ToolOutput::text(
                    false,
                    format!("limit must be a whole number >= 1, got {value}"),
                )
            }
        },
    };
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
    // The stat above capped the size; the file can grow between the stat and
    // the read, so the bytes actually held are checked again.
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return ToolOutput::text(
            false,
            format!(
                "{} grew past the {} MB image limit while being read; shrink it first",
                path.display(),
                MAX_IMAGE_BYTES / (1024 * 1024)
            ),
        );
    }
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
    // Viewing an image is a Read for the write gate too: the model has seen
    // the file's current state, so a later Write/Edit must not be refused. The
    // mtime is the one from before the read: recording a later stat would
    // vouch for bytes that were never shown.
    if let Ok(mtime) = meta.modified() {
        ctx.files.record(
            &ToolContext::cache_key(path),
            FileState {
                mtime,
                offset: None,
                limit: None,
            },
        );
    }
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
    if meta.is_dir() {
        return (
            false,
            format!("{} is a directory; use LS to list it", path.display()),
        );
    }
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
    // Stream instead of reading the whole file: a 2 GB log must cost the same
    // first page as a 2 KB note, and a large file is no longer an error that
    // sends the model to `sed`/`head` in Bash.
    let file = match tokio::fs::File::open(path).await {
        Ok(file) => file,
        Err(e) => return (false, format!("read failed: {e}")),
    };
    let mut reader = tokio::io::BufReader::new(file);
    let mut pending: Vec<u8> = Vec::new();
    let max = limit.unwrap_or(2000) as usize;
    let mut out = String::new();
    let mut line_no = 0u64;
    let mut shown = 0usize;
    let mut clipped = false;
    // The two ways a page stops: more lines follow (the next offset resumes),
    // or one line is longer than the page (no offset can resume mid-line).
    let mut next_line: Option<u64> = None;
    let mut overlong_line: Option<u64> = None;
    loop {
        let next = match read_line_capped(&mut reader, &mut pending).await {
            Ok(next) => next,
            // A binary that is not a supported image: say what Read can take,
            // not the bare "stream did not contain valid UTF-8".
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
        let Some((bytes, overlong)) = next else {
            break;
        };
        line_no += 1;
        if line_no < offset {
            continue;
        }
        // One more line exists beyond what is shown: the result is a page.
        if shown >= max {
            clipped = true;
            next_line = Some(line_no);
            break;
        }
        // One line can be the whole file (a minified bundle): clip that line
        // and show it, instead of returning a page with zero lines.
        let line = match std::str::from_utf8(&bytes) {
            Ok(text) => text,
            // Only a captured-too-long line can end mid-character; the valid
            // prefix is what the page shows.
            Err(e) if overlong => {
                std::str::from_utf8(&bytes[..e.valid_up_to()]).unwrap_or_default()
            }
            Err(_) => {
                return (
                    false,
                    format!(
                        "{} is not UTF-8 text; Read handles text files and PNG/JPEG/GIF/WebP images",
                        path.display()
                    ),
                );
            }
        };
        let prefix = format!("{:>6}\t", line_no);
        let remaining = MAX_RESULT_BYTES.saturating_sub(out.len() + prefix.len());
        let (body, cut) = if overlong {
            // The captured head is already a whole page; the rest of this line
            // is not reachable with offset/limit.
            (format!("{}…", line), true)
        } else {
            clip_line(line, remaining)
        };
        out.push_str(&prefix);
        out.push_str(&body);
        out.push('\n');
        shown += 1;
        if cut {
            clipped = true;
            if overlong {
                overlong_line = Some(line_no);
            } else {
                next_line = Some(line_no);
            }
            break;
        }
    }
    ctx.note_read(path);
    ctx.files.record(
        &key,
        FileState {
            mtime,
            // A page cut short did not show the whole range, so a repeat must
            // re-send it: recording no range makes `covers` false.
            offset: (!clipped).then_some(offset),
            limit,
        },
    );
    if line_no == 0 {
        return (
            true,
            format!(
                "{} is empty (0 bytes). It was Read: Write or Edit may replace it.",
                path.display()
            ),
        );
    }
    if out.is_empty() {
        return (
            true,
            format!(
                "{} has {} lines; offset {} is past the end",
                path.display(),
                line_no,
                offset
            ),
        );
    }
    if let Some(line) = overlong_line {
        out.push_str(&format!(
            "…(第 {line} 行超过单行上限 {} KB,只显示行首;用 Bash 的 cut 或 fold 查看该行其余部分)",
            MAX_LINE_CAPTURE / 1024
        ));
    } else if let Some(next) = next_line {
        out.push_str(&format!(
            "…(已截断:从第 {offset} 行起只显示 {shown} 行;继续读请用 offset={next})"
        ));
    }
    (true, out)
}

/// How much of one line is captured. The page budget is the same size, so a
/// longer line could never be shown whole anyway; capturing more would only
/// allocate memory for text that is discarded.
const MAX_LINE_CAPTURE: usize = MAX_RESULT_BYTES;

/// Reads one line without ever buffering the whole line. Chunks are consumed
/// until a newline, but only [`MAX_LINE_CAPTURE`] bytes are kept; the bool says
/// the line continued past the capture. This is what turns a 200 MB line from
/// an allocation into a bounded scan.
async fn read_line_capped(
    reader: &mut tokio::io::BufReader<tokio::fs::File>,
    pending: &mut Vec<u8>,
) -> std::io::Result<Option<(Vec<u8>, bool)>> {
    let mut overlong = false;
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return Ok((!pending.is_empty()).then(|| (std::mem::take(pending), overlong)));
        }
        let newline = available.iter().position(|&b| b == b'\n');
        let (part, consume) = match newline {
            Some(pos) => (&available[..pos], pos + 1),
            None => (available, available.len()),
        };
        if !overlong {
            let room = MAX_LINE_CAPTURE.saturating_sub(pending.len());
            let take = part.len().min(room);
            pending.extend_from_slice(&part[..take]);
            overlong = take < part.len();
        }
        reader.consume(consume);
        if newline.is_some() {
            return Ok(Some((std::mem::take(pending), overlong)));
        }
    }
}

/// Cuts a line to the remaining page budget on a character boundary.
fn clip_line(line: &str, remaining: usize) -> (String, bool) {
    if line.len() + 1 <= remaining {
        return (line.to_string(), false);
    }
    let mut end = remaining.saturating_sub(1).min(line.len());
    while end > 0 && !line.is_char_boundary(end) {
        end -= 1;
    }
    (format!("{}…", &line[..end]), true)
}
