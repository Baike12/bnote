//! File I/O shared by the Read/Write/Edit tools: text encoding, line endings,
//! atomic replacement, pre-write backups and binary/device guards.

use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

/// How a text file's bytes were encoded when it was last read. Write and Edit
/// keep this so a GBK or UTF-16 file stays one after an edit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextEncoding {
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
    Gbk,
}

/// The file's dominant line ending. Read shows LF to the model; Write and Edit
/// convert back so a CRLF repository does not end up half-converted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Eol {
    Lf,
    CrLf,
}

/// A decoded text file normalized to LF for the tools.
#[derive(Debug, Clone)]
pub struct DecodedText {
    pub text: String,
    pub encoding: TextEncoding,
    pub eol: Eol,
}

pub fn is_utf16_bom(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF])
}

/// Normalizes CRLF to LF. The model never sees `\r`, so matching and replacing
/// work in one line-ending world and `encode_text` restores the file's own.
pub fn normalize_lf(text: &str) -> String {
    if text.contains('\r') {
        text.replace("\r\n", "\n")
    } else {
        text.to_string()
    }
}

fn detect_eol(text: &str) -> Eol {
    match text.find('\n') {
        Some(i) if i > 0 && text.as_bytes()[i - 1] == b'\r' => Eol::CrLf,
        _ => Eol::Lf,
    }
}

fn not_text() -> String {
    "not UTF-8 text; Read handles text files (UTF-8, GBK, UTF-16), PNG/JPEG/GIF/WebP images and PDF"
        .to_string()
}

/// Decodes raw file bytes into LF-normalized text plus the metadata Write and
/// Edit need to write the file back in its original encoding.
pub fn decode_text(bytes: &[u8]) -> Result<DecodedText, String> {
    let (mut text, encoding) = if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        let s = std::str::from_utf8(rest)
            .map_err(|_| not_text())?
            .to_string();
        (s, TextEncoding::Utf8Bom)
    } else if bytes.starts_with(&[0xFF, 0xFE]) {
        // encoding_rs' decode strips the BOM it recognizes.
        let (cow, _, _) = encoding_rs::UTF_16LE.decode(bytes);
        (cow.into_owned(), TextEncoding::Utf16Le)
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        let (cow, _, _) = encoding_rs::UTF_16BE.decode(bytes);
        (cow.into_owned(), TextEncoding::Utf16Be)
    } else {
        match std::str::from_utf8(bytes) {
            Ok(s) => (s.to_string(), TextEncoding::Utf8),
            Err(_) => {
                // UTF-8 failed: a Chinese Windows file is usually GBK, and
                // GB18030 also covers GBK. A binary that decodes as GBK is
                // stopped by the NUL and extension guards before it gets here.
                match encoding_rs::GB18030
                    .decode_without_bom_handling_and_without_replacement(bytes)
                {
                    Some(cow) => (cow.into_owned(), TextEncoding::Gbk),
                    None => return Err(not_text()),
                }
            }
        }
    };
    let eol = detect_eol(&text);
    if text.contains('\r') {
        text = text.replace("\r\n", "\n");
    }
    Ok(DecodedText {
        text,
        encoding,
        eol,
    })
}

/// Encodes LF-normalized text back into the file's original encoding and line
/// endings.
pub fn encode_text(text: &str, encoding: TextEncoding, eol: Eol) -> Vec<u8> {
    let lf = normalize_lf(text);
    let body = match eol {
        Eol::CrLf => lf.replace('\n', "\r\n"),
        Eol::Lf => lf,
    };
    match encoding {
        TextEncoding::Utf8 => body.into_bytes(),
        TextEncoding::Utf8Bom => {
            let mut out = vec![0xEF, 0xBB, 0xBF];
            out.extend_from_slice(body.as_bytes());
            out
        }
        TextEncoding::Utf16Le => {
            let mut out = vec![0xFF, 0xFE];
            for unit in body.encode_utf16() {
                out.extend_from_slice(&unit.to_le_bytes());
            }
            out
        }
        TextEncoding::Utf16Be => {
            let mut out = vec![0xFE, 0xFF];
            for unit in body.encode_utf16() {
                out.extend_from_slice(&unit.to_be_bytes());
            }
            out
        }
        TextEncoding::Gbk => {
            let (bytes, _, _) = encoding_rs::GB18030.encode(&body);
            bytes.into_owned()
        }
    }
}

pub fn sha256(bytes: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

/// Extensions that are never text and have no Read handler. Scanned and
/// interrupted under Read would otherwise be decoded as GBK garbage.
const BINARY_EXTENSIONS: &[&str] = &[
    "bin", "exe", "dll", "dylib", "so", "o", "a", "class", "jar", "war", "pyc", "pyo", "wasm",
    "zip", "gz", "tgz", "bz2", "xz", "7z", "rar", "tar", "zst", "mp3", "mp4", "m4a", "mov", "avi",
    "mkv", "wav", "flac", "ogg", "aac", "ttf", "otf", "ttc", "woff", "woff2", "sqlite", "sqlite3",
    "db", "ico", "bmp", "tif", "tiff", "psd", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "key",
    "numbers", "pages", "dmg", "iso", "eot", "wasm",
];

pub fn is_binary_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .is_some_and(|ext| BINARY_EXTENSIONS.contains(&ext.as_str()))
}

/// Device nodes and proc descriptors block or stream forever; reading one as
/// a file hangs the turn.
pub fn is_blocked_device(path: &Path) -> bool {
    let s = path.to_string_lossy();
    matches!(
        s.as_ref(),
        "/dev/zero"
            | "/dev/random"
            | "/dev/urandom"
            | "/dev/stdin"
            | "/dev/stdout"
            | "/dev/stderr"
            | "/dev/tty"
    ) || s.starts_with("/dev/fd/")
        || (s.starts_with("/proc/") && s.contains("/fd/"))
}

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Replaces a file atomically: writes a sibling temp file, flushes it to
/// disk, keeps the original mode and renames it over the target. A crash
/// mid-write leaves the old file intact instead of a truncated one.
///
/// A symlink is resolved first so the target is replaced while the link
/// itself survives. When `expected_mtime` is given, the target must still
/// carry it right before the rename; otherwise the write is refused.
pub fn atomic_write(
    path: &Path,
    bytes: &[u8],
    expected_mtime: Option<SystemTime>,
) -> io::Result<()> {
    let target = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let dir = target
        .parent()
        .filter(|d| !d.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!(".{name}.tmp.{}.{seq}", std::process::id()));
    let original_perms = fs::metadata(&target).ok().map(|m| m.permissions());

    let result = (|| -> io::Result<()> {
        let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        if let Err(e) = file.write_all(bytes).and_then(|()| file.sync_all()) {
            drop(file);
            return Err(e);
        }
        drop(file);
        if let Some(perms) = original_perms {
            fs::set_permissions(&tmp, perms)?;
        }
        if let Some(expected) = expected_mtime {
            let current = fs::metadata(&target).and_then(|m| m.modified()).ok();
            if current != Some(expected) {
                return Err(io::Error::new(
                    io::ErrorKind::Other,
                    "file changed on disk while writing",
                ));
            }
        }
        fs::rename(&tmp, &target)
    })();

    if result.is_err() {
        if let Err(cleanup) = fs::remove_file(&tmp) {
            if cleanup.kind() != io::ErrorKind::NotFound {
                // Best-effort cleanup after a failed write; the write error
                // is the one the caller reports.
                eprintln!(
                    "bnote: failed to remove temp file {}: {cleanup}",
                    tmp.display()
                );
            }
        }
    }
    result
}

/// Backups kept per file. Every Write/Edit replaces the previous content;
/// keeping the last N versions gives the user a recovery point without a
/// version-control system.
const BACKUPS_PER_FILE: usize = 20;

/// Saves the pre-edit bytes under `<data_dir>/agent-file-history/<path hash>/`.
/// Returns the backup path so the tool result names where the old version
/// went, or `None` when there was nothing to save or the copy failed.
pub fn backup_file(data_dir: &Path, path: &Path, bytes: &[u8]) -> Option<PathBuf> {
    let key = sha256(path.to_string_lossy().as_bytes());
    let key_hex: String = key.iter().take(8).map(|b| format!("{b:02x}")).collect();
    let dir = data_dir.join("agent-file-history").join(key_hex);
    fs::create_dir_all(&dir).ok()?;
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .replace(['/', '\\', '\0'], "_");
    let backup = dir.join(format!("{millis:013}-{seq}-{name}"));
    fs::write(&backup, bytes).ok()?;

    // Prune the oldest entries past the cap; the timestamp prefix sorts them.
    if let Ok(entries) = fs::read_dir(&dir) {
        let mut names: Vec<String> = entries
            .filter_map(|entry| entry.ok())
            .filter_map(|entry| entry.file_name().into_string().ok())
            .collect();
        names.sort();
        if names.len() > BACKUPS_PER_FILE {
            for old in &names[..names.len() - BACKUPS_PER_FILE] {
                if let Err(e) = fs::remove_file(dir.join(old)) {
                    if e.kind() != io::ErrorKind::NotFound {
                        eprintln!("bnote: failed to prune file-history backup {old}: {e}");
                    }
                }
            }
        }
    }
    Some(backup)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_bom_round_trips() {
        let encoded = encode_text("a\nb\n", TextEncoding::Utf8Bom, Eol::Lf);
        assert!(encoded.starts_with(&[0xEF, 0xBB, 0xBF]));
        let decoded = decode_text(&encoded).expect("decodes");
        assert_eq!(decoded.text, "a\nb\n");
        assert_eq!(decoded.encoding, TextEncoding::Utf8Bom);
    }

    #[test]
    fn gbk_chinese_round_trips() {
        let original = "中文笔记\n第二行\n";
        let bytes = encode_text(original, TextEncoding::Gbk, Eol::Lf);
        assert!(!std::str::from_utf8(&bytes).is_ok(), "must not be UTF-8");
        let decoded = decode_text(&bytes).expect("GBK decodes");
        assert_eq!(decoded.text, original);
        assert_eq!(decoded.encoding, TextEncoding::Gbk);
    }

    #[test]
    fn utf16_le_round_trips_with_bom() {
        let bytes = encode_text("hi 中文\n", TextEncoding::Utf16Le, Eol::Lf);
        assert_eq!(&bytes[..2], &[0xFF, 0xFE]);
        let decoded = decode_text(&bytes).expect("UTF-16LE decodes");
        assert_eq!(decoded.text, "hi 中文\n");
        assert_eq!(decoded.encoding, TextEncoding::Utf16Le);
    }

    #[test]
    fn utf16_be_round_trips_with_bom() {
        let bytes = encode_text("hi\n", TextEncoding::Utf16Be, Eol::Lf);
        assert_eq!(&bytes[..2], &[0xFE, 0xFF]);
        let decoded = decode_text(&bytes).expect("UTF-16BE decodes");
        assert_eq!(decoded.text, "hi\n");
        assert_eq!(decoded.encoding, TextEncoding::Utf16Be);
    }

    #[test]
    fn crlf_is_normalized_on_read_and_restored_on_write() {
        let raw = b"one\r\ntwo\r\n";
        let decoded = decode_text(raw).expect("decodes");
        assert_eq!(decoded.text, "one\ntwo\n");
        assert_eq!(decoded.eol, Eol::CrLf);
        let encoded = encode_text(&decoded.text, decoded.encoding, decoded.eol);
        assert_eq!(encoded, raw);
    }

    #[test]
    fn atomic_write_replaces_content_and_keeps_mode() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("bnote-atomic-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.txt");
        fs::write(&file, "old").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o640)).unwrap();
        atomic_write(&file, b"new", None).expect("atomic write");
        assert_eq!(fs::read(&file).unwrap(), b"new");
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o640
        );
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
            .collect();
        assert!(leftovers.is_empty(), "no temp file remains");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_refuses_a_changed_expected_mtime() {
        let dir = std::env::temp_dir().join(format!("bnote-atomic-mtime-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.txt");
        fs::write(&file, "old").unwrap();
        let stale = SystemTime::UNIX_EPOCH;
        let err = atomic_write(&file, b"new", Some(stale)).expect_err("stale mtime refuses");
        assert!(err.to_string().contains("changed on disk"));
        assert_eq!(fs::read_to_string(&file).unwrap(), "old");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_follows_a_symlink_to_its_target() {
        use std::os::unix::fs::symlink;
        let dir = std::env::temp_dir().join(format!("bnote-atomic-link-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("target.txt");
        let link = dir.join("link.txt");
        fs::write(&target, "old").unwrap();
        symlink(&target, &link).unwrap();
        atomic_write(&link, b"new", None).expect("write through link");
        assert_eq!(fs::read_to_string(&target).unwrap(), "new");
        assert!(fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_keeps_the_old_bytes_and_prunes_past_the_cap() {
        let dir = std::env::temp_dir().join(format!("bnote-backup-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let file = dir.join("note.md");
        let data = dir.join("data");
        let first = backup_file(&data, &file, b"old").expect("backup");
        assert_eq!(fs::read(&first).unwrap(), b"old");
        for _ in 0..(BACKUPS_PER_FILE + 3) {
            backup_file(&data, &file, b"v").expect("backup");
        }
        let count = fs::read_dir(first.parent().unwrap()).unwrap().count();
        assert_eq!(count, BACKUPS_PER_FILE);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn binary_extensions_and_devices_are_recognized() {
        assert!(is_binary_extension(Path::new("a/b/app.dylib")));
        assert!(is_binary_extension(Path::new("archive.ZIP")));
        assert!(!is_binary_extension(Path::new("src/main.rs")));
        assert!(is_blocked_device(Path::new("/dev/zero")));
        assert!(is_blocked_device(Path::new("/dev/fd/3")));
        assert!(!is_blocked_device(Path::new("/dev/null")));
    }
}
