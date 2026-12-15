//! Per-session record of what the agent has read, and when.
//!
//! Write and Edit must not touch a file the model has not read in this
//! session, nor one that changed on disk after that read (the user, a
//! formatter, or a shell command). A range Read (offset/limit) still counts as
//! a read: like Claude Code, the gate rejects only an unread file, a partial
//! view (content injected into context that differs from disk, e.g. a truncated
//! compaction restore), and a stale file. The entry holds the read mtime,
//! range and content fingerprint only — never the file contents — so it costs
//! a few dozen bytes per path.
//!
//! Claude Code keeps contents in the same cache and therefore has to cap it at
//! 25MB. Nothing on this side reads cached bytes back: Edit re-reads from disk,
//! and dedupe only needs the range and the mtime, so the content copy buys
//! nothing here.

use lru::LruCache;
use std::num::NonZeroUsize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

/// Files remembered per session. Beyond this the least recently used entry is
/// dropped, which forces a fresh Read before writing that file — the safe
/// direction. 100 matches Claude Code's default.
const MAX_ENTRIES: usize = 100;

/// What one successful Read (or Write/Edit) left behind for a path.
/// Mirrors Claude Code's `FileState`: range plus a partial-view flag; the
/// content itself is replaced by a fingerprint of the whole file.
#[derive(Debug, Clone, Copy)]
pub struct FileState {
    /// The file's mtime at the moment of the read. A later Write/Edit compares
    /// the disk mtime against it to detect an external change.
    pub mtime: SystemTime,
    /// The Read range as the model sent it. Write and Edit record `None`, which
    /// is what `covers` relies on: their result predates the write, so a
    /// following Read must re-send the content instead of a stub.
    pub offset: Option<u64>,
    pub limit: Option<u64>,
    /// True when the content the model holds in context is not the whole disk
    /// content (the compaction restore cut the file short). Write and Edit
    /// refuse until a fresh Read replaces this entry.
    pub partial_view: bool,
    /// Fingerprint of the raw bytes for an entry that vouches for the whole
    /// file (a full text Read, an image Read, a Write/Edit). When the mtime
    /// moved but the content is identical (a touch or an equivalent formatter
    /// rewrite) the write gate compares this and lets the edit through.
    pub whole_sha256: Option<[u8; 32]>,
}

impl FileState {
    /// True when this entry was recorded by a Read of exactly this range, so a
    /// repeated call on an unchanged file can be answered with a stub. Entries
    /// from Write/Edit (offset `None`) and partial views never match.
    pub fn covers(&self, offset: u64, limit: Option<u64>) -> bool {
        !self.partial_view && self.offset == Some(offset) && self.limit == limit
    }
}

pub struct FileStateCache {
    cache: Mutex<LruCache<PathBuf, FileState>>,
}

impl Default for FileStateCache {
    fn default() -> Self {
        Self::new()
    }
}

impl FileStateCache {
    pub fn new() -> Self {
        let capacity = NonZeroUsize::new(MAX_ENTRIES).unwrap_or(NonZeroUsize::MIN);
        Self {
            cache: Mutex::new(LruCache::new(capacity)),
        }
    }

    /// The last recorded state, promoting the entry to most-recently used. A
    /// poisoned lock is recovered: the map stays consistent even if another
    /// thread panicked while holding the guard.
    pub fn get(&self, path: &Path) -> Option<FileState> {
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        cache.get(path).copied()
    }

    pub fn record(&self, path: &Path, state: FileState) {
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        cache.put(path.to_path_buf(), state);
    }

    /// Downgrades an entry whose in-context content no longer matches disk
    /// (compaction restored a truncated excerpt): Write/Edit must wait for a
    /// real Read, as Claude Code does for injected instruction files.
    pub fn mark_partial(&self, path: &Path) {
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = cache.get_mut(path) {
            entry.partial_view = true;
        }
    }

    /// The most recently used paths, newest first (the LRU order Read and
    /// Write/Edit keep). Compaction restores the head of this list.
    pub fn recent(&self, count: usize) -> Vec<PathBuf> {
        let cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        cache
            .iter()
            .take(count)
            .map(|(path, _)| path.clone())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(offset: Option<u64>, limit: Option<u64>) -> FileState {
        FileState {
            mtime: SystemTime::UNIX_EPOCH,
            offset,
            limit,
            partial_view: false,
            whole_sha256: Some([1; 32]),
        }
    }

    #[test]
    fn a_repeated_read_is_a_stub_only_for_the_same_range() {
        let cache = FileStateCache::new();
        let path = Path::new("/brief/a.md");
        cache.record(path, state(Some(1), Some(50)));
        let entry = cache.get(path).expect("recorded");
        assert!(entry.covers(1, Some(50)), "the identical range is a stub");
        assert!(
            !entry.covers(1, Some(51)),
            "a wider limit must re-read instead of claiming the range was seen"
        );
        assert!(
            !entry.covers(2, Some(50)),
            "a shifted offset must re-read instead of claiming the range was seen"
        );
    }

    #[test]
    fn a_write_style_entry_never_covers_a_read() {
        // Write/Edit record the whole file as `(None, None)`: the tool result
        // they left behind predates the write, so the next Read must send the
        // content again rather than answer with a "read before" stub.
        let cache = FileStateCache::new();
        let path = Path::new("/brief/b.md");
        cache.record(path, state(None, None));
        let entry = cache.get(path).expect("recorded");
        assert!(!entry.covers(1, None));
        assert!(!entry.covers(1, Some(1)));
    }

    #[test]
    fn a_partial_view_never_answers_a_read_or_opens_a_write() {
        let cache = FileStateCache::new();
        let path = Path::new("/brief/c.md");
        cache.record(path, state(Some(1), None));
        cache.mark_partial(path);
        let entry = cache.get(path).expect("recorded");
        assert!(entry.partial_view);
        assert!(
            !entry.covers(1, None),
            "the model's context no longer holds the whole file, so Read must re-send it"
        );
    }

    #[test]
    fn recent_is_newest_first_and_get_promotes() {
        let cache = FileStateCache::new();
        for name in ["a.md", "b.md", "c.md"] {
            cache.record(Path::new(name), state(None, None));
        }
        assert_eq!(
            cache.recent(2),
            vec![PathBuf::from("c.md"), PathBuf::from("b.md")],
            "the newest record heads the restore list"
        );
        assert!(cache.get(Path::new("a.md")).is_some());
        assert_eq!(
            cache.recent(1),
            vec![PathBuf::from("a.md")],
            "reading an old entry promotes it to most-recent"
        );
    }

    #[test]
    fn the_cache_evicts_the_least_recently_used_entry_at_the_cap() {
        let cache = FileStateCache::new();
        let paths: Vec<PathBuf> = (0..MAX_ENTRIES)
            .map(|i| PathBuf::from(format!("/brief/{i}.md")))
            .collect();
        for path in &paths {
            cache.record(path, state(None, None));
        }
        assert_eq!(cache.recent(MAX_ENTRIES).len(), MAX_ENTRIES);
        cache.record(Path::new("/brief/new.md"), state(None, None));
        assert_eq!(
            cache.recent(MAX_ENTRIES).len(),
            MAX_ENTRIES,
            "the cache stays capped after one more record"
        );
        assert!(
            cache.get(&paths[0]).is_none(),
            "the oldest entry is the one evicted, forcing a fresh read before write"
        );
        assert!(cache.get(Path::new("/brief/new.md")).is_some());
    }
}
