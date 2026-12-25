//! Read tool: text, images, PDFs and the guarded file reads.

use super::*;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncReadExt};

/// Files up to this size are read whole so encoding (UTF-8/GBK/UTF-16) and
/// line endings can be detected before a page is cut. Larger files take the
/// streaming path, which assumes UTF-8 and never buffers the whole file.
const WHOLE_READ_MAX: u64 = 8 * 1024 * 1024;

/// Input cap for an image before decoding. Larger files are refused instead
/// of risking a decompression bomb; the decoded payload is capped separately.
const MAX_IMAGE_INPUT_BYTES: u64 = 20 * 1024 * 1024;

/// Base64 inflates bytes by a third and providers cap the request around
/// 5 MB, so the decoded image sent to the model stays under this.
const MAX_IMAGE_SEND_BYTES: usize = 3_000_000;

/// The longest edge the model receives. Above this the image is downscaled
/// (keeps token cost predictable and under provider dimension limits).
const MAX_IMAGE_DIM: u32 = 2000;

/// An image already under both limits is sent untouched (lossless, keeps
/// animation and exact pixels).
const IMAGE_KEEP_BYTES: usize = 1_200_000;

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
    if is_blocked_device(&resolved) {
        return ToolOutput::text(
            false,
            format!(
                "{} is a device or pipe; refusing to read it as a file",
                resolved.display()
            ),
        );
    }
    if let Some(declared) = image_media_type(&resolved) {
        return read_image(ctx, &resolved, declared).await;
    }
    if is_pdf(&resolved) {
        let pages = input["pages"].as_str();
        return read_pdf(&resolved, pages).await;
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
    if is_binary_extension(&resolved) {
        return ToolOutput::text(
            false,
            format!(
                "{} is a binary file (not UTF-8 text); Read handles text files (UTF-8, GBK, UTF-16), PNG/JPEG/GIF/WebP images and PDF",
                resolved.display()
            ),
        );
    }
    let (ok, text) = read_text(ctx, &resolved, offset, limit).await;
    ToolOutput::text(ok, text)
}

fn is_pdf(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("pdf"))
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
/// the bytes really are the format the name claims, and the payload fits the
/// provider's size and dimension budget (large images are downscaled).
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
    if meta.len() > MAX_IMAGE_INPUT_BYTES {
        return ToolOutput::text(
            false,
            format!(
                "{} is {} bytes, above the {} MB image input limit; shrink it first",
                path.display(),
                meta.len(),
                MAX_IMAGE_INPUT_BYTES / (1024 * 1024)
            ),
        );
    }
    let bytes = match tokio::fs::read(path).await {
        Ok(bytes) => bytes,
        Err(e) => return ToolOutput::text(false, format!("read failed: {e}")),
    };
    // The stat above capped the size; the file can grow between the stat and
    // the read, so the bytes actually held are checked again.
    if bytes.len() as u64 > MAX_IMAGE_INPUT_BYTES {
        return ToolOutput::text(
            false,
            format!(
                "{} grew past the {} MB image input limit while being read; shrink it first",
                path.display(),
                MAX_IMAGE_INPUT_BYTES / (1024 * 1024)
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
    let content_hash = sha256(&bytes);
    let (send_bytes, send_type, note) =
        match tokio::task::spawn_blocking(move || fit_image(bytes, media_type)).await {
            Ok(Ok(fitted)) => fitted,
            Ok(Err(e)) => return ToolOutput::text(false, e),
            Err(e) => return ToolOutput::text(false, format!("image processing failed: {e}")),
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
                partial_view: false,
                whole_sha256: Some(content_hash),
            },
        );
    }
    use base64::Engine as _;
    let data = base64::engine::general_purpose::STANDARD.encode(&send_bytes);
    ToolOutput {
        ok: true,
        text: format!(
            "Read image {} ({}, {:.1} KB){}. It is attached below.",
            path.display(),
            send_type,
            send_bytes.len() as f64 / 1024.0,
            note
        ),
        images: vec![InlineImage {
            media_type: send_type.to_string(),
            data,
        }],
        diff: Vec::new(),
        diff_stats: None,
    }
}

/// Decodes an image and brings it under the send budget: untouched when it
/// already fits, otherwise resized to `MAX_IMAGE_DIM` and re-encoded as JPEG
/// (alpha composited over white; EXIF dropped by the re-encode). Returns the
/// bytes, the media type and a note for the tool result.
pub(crate) fn fit_image(
    bytes: Vec<u8>,
    media_type: &'static str,
) -> Result<(Vec<u8>, &'static str, String), String> {
    use image::ImageEncoder as _;

    let reader = image::ImageReader::new(std::io::Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|e| format!("cannot read image header: {e}"))?;
    let (w, h) = reader
        .into_dimensions()
        .map_err(|e| format!("cannot decode image dimensions: {e}"))?;
    if w == 0 || h == 0 {
        return Err("image has zero width or height".to_string());
    }
    if u64::from(w).saturating_mul(u64::from(h)) > 100_000_000 {
        return Err(format!(
            "image dimensions {w}x{h} are too large to decode safely"
        ));
    }
    if w <= MAX_IMAGE_DIM && h <= MAX_IMAGE_DIM && bytes.len() <= IMAGE_KEEP_BYTES {
        return Ok((bytes, media_type, String::new()));
    }

    let decoded = image::ImageReader::new(std::io::Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|e| format!("cannot read image: {e}"))?
        .decode()
        .map_err(|e| format!("cannot decode image: {e}"))?;

    let mut last_size = 0usize;
    for (dim, quality) in [(MAX_IMAGE_DIM, 82u8), (1200, 74), (800, 65)] {
        let resized = if decoded.width() > dim || decoded.height() > dim {
            decoded.resize(dim, dim, image::imageops::FilterType::Lanczos3)
        } else {
            decoded.clone()
        };
        let rgb = to_rgb8(&resized);
        let mut out = Vec::new();
        let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality);
        encoder
            .write_image(
                rgb.as_raw(),
                rgb.width(),
                rgb.height(),
                image::ExtendedColorType::Rgb8,
            )
            .map_err(|e| format!("cannot encode image: {e}"))?;
        last_size = out.len();
        if out.len() <= MAX_IMAGE_SEND_BYTES {
            let note = format!(
                " (downscaled from {w}x{h}, {:.1} KB, to {}x{})",
                bytes.len() as f64 / 1024.0,
                rgb.width(),
                rgb.height()
            );
            return Ok((out, "image/jpeg", note));
        }
    }
    Err(format!(
        "image is still {:.1} KB after resizing, above the {} MB image budget",
        last_size as f64 / 1024.0,
        MAX_IMAGE_SEND_BYTES / (1024 * 1024)
    ))
}

fn to_rgb8(img: &image::DynamicImage) -> image::RgbImage {
    if img.color().has_alpha() {
        let rgba = img.to_rgba8();
        let mut rgb = image::RgbImage::new(rgba.width(), rgba.height());
        for (dst, src) in rgb.pixels_mut().zip(rgba.pixels()) {
            let a = u32::from(src[3]);
            let blend = |c: u8| (((u32::from(c) * a) + 255 * (255 - a)) / 255) as u8;
            *dst = image::Rgb([blend(src[0]), blend(src[1]), blend(src[2])]);
        }
        rgb
    } else {
        img.to_rgb8()
    }
}

/// The line accumulator shared by the streaming and decoded paths: pages
/// stop at the line limit or the byte budget, whichever comes first.
struct PageWriter {
    out: String,
    max: usize,
    shown: usize,
    clipped: bool,
    next_line: Option<u64>,
    overlong_line: Option<u64>,
}

impl PageWriter {
    fn new(limit: Option<u64>) -> Self {
        Self {
            out: String::new(),
            max: limit.unwrap_or(2000) as usize,
            shown: 0,
            clipped: false,
            next_line: None,
            overlong_line: None,
        }
    }

    /// Returns false when the page is full and the caller must stop reading.
    fn push(&mut self, line_no: u64, line: &str, overlong: bool) -> bool {
        // One more line exists beyond what is shown: the result is a page.
        if self.shown >= self.max {
            self.clipped = true;
            self.next_line = Some(line_no);
            return false;
        }
        let prefix = format!("{:>6}\t", line_no);
        let remaining = MAX_RESULT_BYTES.saturating_sub(self.out.len() + prefix.len());
        let (body, cut) = if overlong {
            // The captured head is already a whole page; the rest of this line
            // is not reachable with offset/limit.
            (format!("{}…", line), true)
        } else {
            clip_line(line, remaining)
        };
        self.out.push_str(&prefix);
        self.out.push_str(&body);
        self.out.push('\n');
        self.shown += 1;
        if cut {
            self.clipped = true;
            if overlong {
                self.overlong_line = Some(line_no);
            } else {
                self.next_line = Some(line_no);
            }
            return false;
        }
        true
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

    let (writer, line_no, hash) = if meta.len() <= WHOLE_READ_MAX {
        let bytes = match tokio::fs::read(path).await {
            Ok(bytes) => bytes,
            Err(e) => return (false, format!("read failed: {e}")),
        };
        if !is_utf16_bom(&bytes) && bytes.contains(&0) {
            return (
                false,
                format!(
                    "{} is a binary file (not UTF-8 text); Read handles text files (UTF-8, GBK, UTF-16), PNG/JPEG/GIF/WebP images and PDF",
                    path.display()
                ),
            );
        }
        let decoded = match decode_text(&bytes) {
            Ok(decoded) => decoded,
            Err(e) => return (false, format!("{}: {e}", path.display())),
        };
        let hash = sha256(&bytes);
        let mut writer = PageWriter::new(limit);
        let mut line_no = 0u64;
        for line in decoded.text.lines() {
            line_no += 1;
            if line_no < offset {
                continue;
            }
            let (shown, overlong) = cap_line(line);
            if !writer.push(line_no, shown, overlong) {
                break;
            }
        }
        (writer, line_no, hash)
    } else {
        match stream_text(path, offset, limit).await {
            Ok(value) => value,
            Err(e) => return (false, e),
        }
    };

    ctx.note_read(path);
    // A full view (offset 1, no limit, nothing clipped) vouches for the whole
    // file's bytes; a range or page read only records its range. Either way the
    // range Read counts as a read for the Write/Edit gate, as in Claude Code.
    let whole = !writer.clipped && offset == 1 && limit.is_none();
    ctx.files.record(
        &key,
        FileState {
            mtime,
            offset: Some(offset),
            limit,
            partial_view: false,
            whole_sha256: whole.then_some(hash),
        },
    );
    if writer.out.is_empty() && line_no == 0 {
        return (
            true,
            format!(
                "{} is empty. It was Read: Write or Edit may replace it.",
                path.display()
            ),
        );
    }
    if writer.out.is_empty() {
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
    let mut out = writer.out;
    if let Some(line) = writer.overlong_line {
        out.push_str(&format!(
            "…(line {line} exceeds the {} KB single-line limit; only its head is shown — use Bash cut or fold to see the rest of the line)",
            MAX_LINE_CAPTURE / 1024
        ));
    } else if let Some(next) = writer.next_line {
        out.push_str(&format!(
            "…(truncated: showing {} lines from line {offset}; continue with offset={next})",
            writer.shown
        ));
    }
    (true, out)
}

/// Streams a file larger than `WHOLE_READ_MAX` page by page. Only UTF-8 is
/// accepted here: a multi-megabyte GBK/UTF-16 file would have to be decoded
/// whole in memory, and the error says so instead of returning garbage.
async fn stream_text(
    path: &Path,
    offset: u64,
    limit: Option<u64>,
) -> Result<(PageWriter, u64, [u8; 32]), String> {
    let mut probe = match tokio::fs::File::open(path).await {
        Ok(file) => file,
        Err(e) => return Err(format!("read failed: {e}")),
    };
    let mut head = vec![0u8; 4096];
    let n = probe
        .read(&mut head)
        .await
        .map_err(|e| format!("read failed: {e}"))?;
    head.truncate(n);
    if is_utf16_bom(&head) {
        return Err(format!(
            "{} is UTF-16 and larger than {} MB; it cannot be decoded as a page",
            path.display(),
            WHOLE_READ_MAX / (1024 * 1024)
        ));
    }
    if head.contains(&0) {
        return Err(format!(
            "{} is a binary file (not UTF-8 text); Read handles text files (UTF-8, GBK, UTF-16), PNG/JPEG/GIF/WebP images and PDF",
            path.display()
        ));
    }
    if std::str::from_utf8(&head)
        .err()
        .is_some_and(|e| e.error_len().is_some())
    {
        return Err(format!(
            "{} is not UTF-8 text and is larger than {} MB; it cannot be decoded as GBK/UTF-16",
            path.display(),
            WHOLE_READ_MAX / (1024 * 1024)
        ));
    }

    let file = match tokio::fs::File::open(path).await {
        Ok(file) => file,
        Err(e) => return Err(format!("read failed: {e}")),
    };
    let mut reader = tokio::io::BufReader::new(file);
    let mut pending: Vec<u8> = Vec::new();
    let mut hasher = Sha256::new();
    let mut writer = PageWriter::new(limit);
    let mut line_no = 0u64;
    let mut first_line = true;
    loop {
        let next = match read_line_capped(&mut reader, &mut pending, &mut hasher).await {
            Ok(next) => next,
            Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
                return Err(format!(
                    "{} is not UTF-8 text and is larger than {} MB; it cannot be decoded as GBK/UTF-16",
                    path.display(),
                    WHOLE_READ_MAX / (1024 * 1024)
                ));
            }
            Err(e) => return Err(format!("read failed: {e}")),
        };
        let Some((mut bytes, overlong)) = next else {
            break;
        };
        line_no += 1;
        if first_line {
            first_line = false;
            if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
                bytes.drain(..3);
            }
        }
        if line_no < offset {
            continue;
        }
        if bytes.contains(&0) {
            return Err(format!(
                "{} is a binary file (not UTF-8 text); Read handles text files (UTF-8, GBK, UTF-16), PNG/JPEG/GIF/WebP images and PDF",
                path.display()
            ));
        }
        // The model never sees a `\r`; Edit's fuzzy match assumes LF too.
        while bytes.last() == Some(&b'\r') {
            bytes.pop();
        }
        let line = match std::str::from_utf8(&bytes) {
            Ok(text) => text.to_string(),
            // Only a captured-too-long line can end mid-character; the valid
            // prefix is what the page shows.
            Err(e) if overlong => std::str::from_utf8(&bytes[..e.valid_up_to()])
                .unwrap_or_default()
                .to_string(),
            Err(_) => {
                return Err(format!(
                    "{} is not UTF-8 text and is larger than {} MB; it cannot be decoded as GBK/UTF-16",
                    path.display(),
                    WHOLE_READ_MAX / (1024 * 1024)
                ));
            }
        };
        if !writer.push(line_no, &line, overlong) {
            break;
        }
    }
    let digest = hasher.finalize();
    let mut hash = [0u8; 32];
    hash.copy_from_slice(&digest);
    Ok((writer, line_no, hash))
}

/// Caps one decoded line for the page budget. Lines longer than the page
/// budget are marked overlong (offset cannot resume mid-line).
fn cap_line(line: &str) -> (&str, bool) {
    if line.len() <= MAX_LINE_CAPTURE {
        return (line, false);
    }
    let mut end = MAX_LINE_CAPTURE;
    while end > 0 && !line.is_char_boundary(end) {
        end -= 1;
    }
    (&line[..end], true)
}

/// How much of one line is captured. The page budget is the same size, so a
/// longer line could never be shown whole anyway; capturing more would only
/// allocate memory for text that is discarded.
const MAX_LINE_CAPTURE: usize = MAX_RESULT_BYTES;

/// Reads one line without ever buffering the whole line. Chunks are consumed
/// until a newline, but only [`MAX_LINE_CAPTURE`] bytes are kept; the bool says
/// the line continued past the capture. Every consumed byte is hashed so a
/// full-file read carries a complete content fingerprint. This is what turns
/// a 200 MB line from an allocation into a bounded scan.
async fn read_line_capped(
    reader: &mut tokio::io::BufReader<tokio::fs::File>,
    pending: &mut Vec<u8>,
    hasher: &mut Sha256,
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
        hasher.update(&available[..consume]);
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
