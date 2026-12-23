//! Attachment blobs live under `<local>/attachments/<sha[..2]>/<sha>` (content addressed).
//! Every path is rebuilt from a validated hex sha and re-checked so nothing escapes the store
//! root and symlinks (or Windows junctions) are never followed. Also owns the orphan sweep.

use crate::{Error, Result};
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

pub const MAX_ATTACHMENTS: usize = 5;
pub const MAX_ATTACHMENT_BYTES: usize = 20 * 1024 * 1024;
/// Only a single separately authorized streaming phone upload, never an HTTP in-memory body.
pub const MAX_PHONE_BYTES: usize = 200 * 1024 * 1024;
pub const MAX_TOTAL_BYTES: usize = 50 * 1024 * 1024;
pub const MAX_NAME_CHARS: usize = 200;
pub const MAX_EXCERPT_BYTES: usize = 64 * 1024;
/// Route-level body cap for `PUT /v1/attachments/{id}/blob`: 20 MiB plus 1 MiB of slack so the
/// handler (not the extractor) reports a declared-size mismatch first.
pub const BLOB_BODY_LIMIT: usize = MAX_ATTACHMENT_BYTES + 1024 * 1024;
pub const ORPHAN_AGE_MS: i64 = 24 * 60 * 60 * 1000;
/// Leftover `.tmp-*` files (from a crash between write and rename) are swept after one hour.
pub const TMP_MAX_AGE_MS: i64 = 60 * 60 * 1000;

/// Service-side attachment whitelist. Desktop selection can be more restrictive.
/// Video types here do not enable desktop preview or change upload size limits.
pub const TYPES: &[(&str, &str)] = &[
    ("pdf", "application/pdf"),
    ("txt", "text/plain"),
    ("md", "text/markdown"),
    ("markdown", "text/markdown"),
    ("csv", "text/csv"),
    ("tsv", "text/tab-separated-values"),
    ("json", "application/json"),
    ("jsonl", "application/x-ndjson"),
    ("yaml", "application/yaml"),
    ("yml", "application/yaml"),
    ("xml", "application/xml"),
    ("log", "text/plain"),
    ("ini", "text/plain"),
    ("toml", "application/toml"),
    ("html", "text/html"),
    ("htm", "text/html"),
    ("ts", "text/plain"),
    ("tsx", "text/plain"),
    ("js", "text/plain"),
    ("jsx", "text/plain"),
    ("mjs", "text/plain"),
    ("cjs", "text/plain"),
    ("py", "text/plain"),
    ("rs", "text/plain"),
    ("go", "text/plain"),
    ("java", "text/plain"),
    ("kt", "text/plain"),
    ("swift", "text/plain"),
    ("c", "text/plain"),
    ("h", "text/plain"),
    ("cc", "text/plain"),
    ("cpp", "text/plain"),
    ("hpp", "text/plain"),
    ("cs", "text/plain"),
    ("rb", "text/plain"),
    ("php", "text/plain"),
    ("sh", "text/plain"),
    ("sql", "text/plain"),
    ("css", "text/plain"),
    ("scss", "text/plain"),
    ("vue", "text/plain"),
    (
        "docx",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ),
    (
        "xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ),
    (
        "pptx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ),
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("webp", "image/webp"),
    ("gif", "image/gif"),
    ("bmp", "image/bmp"),
    ("mp4", "video/mp4"),
    ("webm", "video/webm"),
    ("mov", "video/quicktime"),
    ("m4v", "video/x-m4v"),
];

pub fn sha256_hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// True only for a lowercase 64-character hex string (the only shape a blob path accepts).
pub fn is_sha256(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The mime for a display name: last extension (ASCII case-insensitive) must be whitelisted.
pub fn mime_for(name: &str) -> Option<&'static str> {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let dot = base.rfind('.')?;
    if dot == 0 || dot + 1 >= base.len() {
        return None;
    }
    let ext = base[dot + 1..].to_ascii_lowercase();
    TYPES.iter().find(|(e, _)| *e == ext).map(|(_, m)| *m)
}

/// Strips control characters and path separators; rejects empty, over-long or dot-only names.
pub fn sanitize_name(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control() && *c != '/' && *c != '\\')
        .collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty()
        || cleaned == "."
        || cleaned == ".."
        || cleaned.chars().count() > MAX_NAME_CHARS
    {
        return None;
    }
    Some(cleaned.to_string())
}

/// Canonical store root, creating it on demand. A symlinked root is refused.
fn root_dir(root: &Path) -> Result<PathBuf> {
    match fs::symlink_metadata(root) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(Error::Storage);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(root).map_err(|_| Error::Storage)?;
            let meta = fs::symlink_metadata(root).map_err(|_| Error::Storage)?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(Error::Storage);
            }
        }
        Err(_) => return Err(Error::Storage),
    }
    fs::canonicalize(root).map_err(|_| Error::Storage)
}

/// Resolves `<root>/<sha[..2]>/<sha>` after validating the sha, refusing symlinked shard
/// directories or files, and confirming the resolved paths stay under the canonical root.
fn checked_path(root: &Path, sha: &str, create: bool) -> Result<PathBuf> {
    if !is_sha256(sha) {
        return Err(Error::Invalid);
    }
    let canon = root_dir(root)?;
    let shard = canon.join(&sha[..2]);
    match fs::symlink_metadata(&shard) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(Error::Storage);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if !create {
                return Err(Error::Missing);
            }
            match fs::create_dir(&shard) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err(Error::Storage),
            }
            let meta = fs::symlink_metadata(&shard).map_err(|_| Error::Storage)?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(Error::Storage);
            }
        }
        Err(_) => return Err(Error::Storage),
    }
    // Resolving the shard catches directory symlinks and Windows junctions alike.
    let real_shard = fs::canonicalize(&shard).map_err(|_| Error::Storage)?;
    if !real_shard.starts_with(&canon) {
        return Err(Error::Storage);
    }
    let path = real_shard.join(sha);
    if !path.starts_with(&canon) {
        return Err(Error::Storage);
    }
    match fs::symlink_metadata(&path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(Error::Storage);
            }
            let real = fs::canonicalize(&path).map_err(|_| Error::Storage)?;
            if !real.starts_with(&canon) {
                return Err(Error::Storage);
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(Error::Storage),
    }
    Ok(path)
}

/// True when a regular blob file of exactly `bytes` bytes is already stored for `sha`.
pub fn blob_ready(root: &Path, sha: &str, bytes: i64) -> Result<bool> {
    if !is_sha256(sha) {
        return Ok(false);
    }
    let path = match checked_path(root, sha, false) {
        Ok(path) => path,
        Err(Error::Missing) => return Ok(false),
        Err(e) => return Err(e),
    };
    match fs::symlink_metadata(&path) {
        Ok(meta) if !meta.file_type().is_symlink() && meta.is_file() => {
            Ok(meta.len() as i64 == bytes)
        }
        Ok(_) => Err(Error::Storage),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(Error::Storage),
    }
}

/// Verifies `sha256(bytes) == sha`, then writes a temp file next to the final path and renames
/// it into place. A failed write or rename removes the temp file. An existing blob with the
/// same content-addressed name is accepted as-is.
pub fn write_blob(root: &Path, sha: &str, bytes: &[u8]) -> Result<()> {
    if !is_sha256(sha) || sha256_hex(bytes) != sha {
        return Err(Error::Invalid);
    }
    let path = checked_path(root, sha, true)?;
    if fs::symlink_metadata(&path).is_ok() {
        return Ok(());
    }
    let tmp = path.with_file_name(format!(".tmp-{}", uuid::Uuid::new_v4()));
    let written = (|| -> std::io::Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
        return Err(Error::Storage);
    }
    if fs::rename(&tmp, &path).is_err() {
        let _ = fs::remove_file(&tmp);
        // Another writer may have stored the same content first; the path guard has already
        // confirmed the existing entry is a regular file.
        let stored = fs::symlink_metadata(&path)
            .map(|m| !m.file_type().is_symlink() && m.is_file())
            .unwrap_or(false);
        return if stored { Ok(()) } else { Err(Error::Storage) };
    }
    Ok(())
}

/// Prepared outside the SQLite worker. No user path is accepted. Publish the
/// immutable bytes only in the signed message transaction and undo on rollback.
pub(crate) struct PhoneBlob {
    tmp: PathBuf,
    dest: PathBuf,
    linked: bool,
}

impl PhoneBlob {
    pub(crate) fn publish(&mut self) -> Result<()> {
        if self.linked {
            return Err(Error::Invalid);
        }
        match fs::hard_link(&self.tmp, &self.dest) {
            Ok(()) => self.linked = true,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let meta = fs::symlink_metadata(&self.dest).map_err(|_| Error::Storage)?;
                if meta.is_symlink()
                    || !meta.is_file()
                    || meta.len() != fs::metadata(&self.tmp).map_err(|_| Error::Storage)?.len()
                {
                    return Err(Error::Storage);
                }
            }
            Err(_) => return Err(Error::Storage),
        }
        Ok(())
    }
    pub(crate) fn committed(&mut self) {
        self.linked = false;
    }
}

impl Drop for PhoneBlob {
    fn drop(&mut self) {
        if self.linked {
            let _ = fs::remove_file(&self.dest);
        }
        let _ = fs::remove_file(&self.tmp);
    }
}

pub(crate) fn prepare_phone(root: &Path, key: &str, sha: &str, size: u64) -> Result<PhoneBlob> {
    use std::io::Read;
    if !is_sha256(key) || !is_sha256(sha) || !(1..=MAX_PHONE_BYTES as u64).contains(&size) {
        return Err(Error::Invalid);
    }
    let local = root.parent().ok_or(Error::Storage)?;
    let from = local.join("phone-incoming");
    let directory = fs::symlink_metadata(&from).map_err(|_| Error::Missing)?;
    if !directory.is_dir()
        || directory.is_symlink()
        || fs::canonicalize(&from).map_err(|_| Error::Storage)?
            != fs::canonicalize(local)
                .map_err(|_| Error::Storage)?
                .join("phone-incoming")
    {
        return Err(Error::Storage);
    }
    let path = from.join(format!("{key}.part"));
    let meta = fs::symlink_metadata(&path).map_err(|_| Error::Missing)?;
    if !meta.is_file() || meta.is_symlink() || meta.len() != size {
        return Err(Error::Invalid);
    }
    let mut src = fs::File::open(&path)
        .map_err(|_| Error::Storage)?
        .take(size + 1);
    let dest = checked_path(root, sha, true)?;
    let tmp = dest.with_file_name(format!(".tmp-{}", uuid::Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let out = options.open(&tmp).map_err(|_| Error::Storage)?;
    let pending = PhoneBlob {
        tmp,
        dest,
        linked: false,
    };
    let mut out = out;
    let mut buffer = vec![0u8; 256 * 1024];
    let mut hash = Sha256::new();
    let mut read = 0;
    loop {
        let n = src.read(&mut buffer).map_err(|_| Error::Storage)?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
        out.write_all(&buffer[..n]).map_err(|_| Error::Storage)?;
        read += n as u64;
    }
    if read != size || format!("{:x}", hash.finalize()) != sha {
        return Err(Error::Invalid);
    }
    out.sync_all().map_err(|_| Error::Storage)?;
    Ok(pending)
}

/// Used for explicit desktop Save As, never to inflate the normal preview limit.
pub fn read_part(root: &Path, sha: &str, offset: u64) -> Result<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};
    const STEP: u64 = 1024 * 1024;
    let path = checked_path(root, sha, false)?;
    let meta = fs::symlink_metadata(&path).map_err(|_| Error::Missing)?;
    if !meta.is_file() || meta.is_symlink() {
        return Err(Error::Storage);
    }
    if meta.len() > MAX_PHONE_BYTES as u64 || offset >= meta.len() || offset % STEP != 0 {
        return Err(Error::Invalid);
    }
    let mut file = fs::File::open(path).map_err(|_| Error::Storage)?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|_| Error::Storage)?;
    let mut bytes = vec![0; STEP.min(meta.len() - offset) as usize];
    file.read_exact(&mut bytes).map_err(|_| Error::Storage)?;
    Ok(bytes)
}

/// Reads a stored blob; missing shard/file is `Missing`, a symlink or escaping path is `Storage`.
pub fn read_blob(root: &Path, sha: &str) -> Result<Vec<u8>> {
    let path = checked_path(root, sha, false)?;
    let meta = fs::symlink_metadata(&path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            Error::Missing
        } else {
            Error::Storage
        }
    })?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(Error::Storage);
    }
    // Do not route a large mobile upload through the desktop in-memory preview.
    if meta.len() > MAX_ATTACHMENT_BYTES as u64 {
        return Err(Error::Invalid);
    }
    fs::read(&path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            Error::Missing
        } else {
            Error::Storage
        }
    })
}

/// Removes a blob if present. Missing shard/file is fine; symlinks are refused.
pub fn remove_blob(root: &Path, sha: &str) -> Result<()> {
    if !is_sha256(sha) {
        return Ok(());
    }
    let path = match checked_path(root, sha, false) {
        Ok(path) => path,
        Err(Error::Missing) => return Ok(()),
        Err(e) => return Err(e),
    };
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(Error::Storage),
    }
}

/// Confirms, after the blob bytes were written, that the attachment row still exists. The
/// orphan sweep may have deleted an unbound row older than 24 hours in the meantime; when that
/// happened and no other row references the same sha, the freshly written blob is removed and
/// `Missing` is returned. A still-shared sha is kept.
pub fn settle_blob(db: &Connection, root: &Path, id: &str, sha: &str) -> Result<()> {
    let alive: Option<i64> = db
        .query_row("SELECT 1 FROM attachment WHERE id = ?1", params![id], |r| {
            r.get(0)
        })
        .optional()?;
    if alive.is_some() {
        return Ok(());
    }
    let shared: Option<i64> = db
        .query_row(
            "SELECT 1 FROM attachment WHERE sha256 = ?1 AND id <> ?2 LIMIT 1",
            params![sha, id],
            |r| r.get(0),
        )
        .optional()?;
    if shared.is_none() {
        remove_blob(root, sha)?;
    }
    Err(Error::Missing)
}

/// Removes `.tmp-*` leftovers from crashed writes that are older than one hour. Walks only
/// real shard directories kept under the canonical root and only deletes regular files
/// (symlinks and directories are left alone).
fn sweep_stale_tmp(root: &Path, now: i64) -> Result<usize> {
    let canon = root_dir(root)?;
    let cutoff = now.saturating_sub(TMP_MAX_AGE_MS);
    let mut removed = 0usize;
    let shards = match fs::read_dir(&canon) {
        Ok(entries) => entries,
        Err(_) => return Err(Error::Storage),
    };
    for shard in shards.flatten() {
        let Ok(kind) = shard.file_type() else {
            continue;
        };
        if !kind.is_dir() || kind.is_symlink() {
            continue;
        }
        let Ok(real) = fs::canonicalize(shard.path()) else {
            continue;
        };
        if !real.starts_with(&canon) {
            continue;
        }
        let Ok(files) = fs::read_dir(&real) else {
            continue;
        };
        for file in files.flatten() {
            let Ok(kind) = file.file_type() else { continue };
            // Only regular files: symlinks and nested directories are never touched.
            if !kind.is_file() || kind.is_symlink() {
                continue;
            }
            let name = file.file_name();
            let Some(name) = name.to_str() else { continue };
            if !name.starts_with(".tmp-") {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(file.path()) else {
                continue;
            };
            if !meta.file_type().is_file() {
                continue;
            }
            let Ok(modified) = meta.modified() else {
                continue;
            };
            let Ok(since) = modified.duration_since(std::time::UNIX_EPOCH) else {
                continue;
            };
            let Ok(age_ms) = i64::try_from(since.as_millis()) else {
                continue;
            };
            if age_ms < cutoff && fs::remove_file(file.path()).is_ok() {
                removed += 1;
            }
        }
    }
    Ok(removed)
}

/// Deletes attachment rows created more than 24 hours before `now` that no message has bound,
/// then removes the blobs that no remaining attachment row points at (a sha still shared by
/// another row stays on disk). Also sweeps `.tmp-*` leftovers older than one hour. Returns the
/// number of attachment rows deleted.
pub fn cleanup(db: &Connection, root: &Path, now: i64) -> Result<usize> {
    let cutoff = now.saturating_sub(ORPHAN_AGE_MS);
    let tx = db.unchecked_transaction()?;
    let doomed: Vec<(String, String)> = {
        let mut stmt = tx.prepare(
            "SELECT a.id, a.sha256 FROM attachment a
             WHERE a.created_at < ?1
               AND NOT EXISTS (SELECT 1 FROM message_attachment ma WHERE ma.attachment_id = a.id)",
        )?;
        let rows = stmt.query_map([cutoff], |r| Ok((r.get(0)?, r.get(1)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut removed = 0usize;
    let mut candidates = HashSet::new();
    for (id, sha) in doomed {
        let deleted = tx.execute("DELETE FROM attachment WHERE id = ?1", params![id])?;
        removed += deleted;
        if deleted > 0 {
            candidates.insert(sha);
        }
    }
    let mut orphan_shas = Vec::new();
    for sha in candidates {
        let still: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM attachment WHERE sha256 = ?1 LIMIT 1",
                params![sha],
                |r| r.get(0),
            )
            .optional()?;
        if still.is_none() {
            orphan_shas.push(sha);
        }
    }
    tx.commit()?;
    for sha in orphan_shas {
        remove_blob(root, &sha)?;
    }
    sweep_stale_tmp(root, now)?;
    Ok(removed)
}

/// Runs the orphan sweep once at startup and then once an hour.
pub fn spawn_cleanup(db: crate::db::Db) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(60 * 60));
        loop {
            tick.tick().await;
            let root = db.attachments().to_path_buf();
            let outcome = db
                .mutate(move |conn| {
                    let now = crate::dispatch::now(conn)?;
                    crate::teams::prune_retired_counts(conn, now)?;
                    cleanup(conn, &root, now)
                })
                .await;
            if let Ok(count) = outcome {
                if count > 0 {
                    eprintln!("attachments: removed {count} orphan(s)");
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("tellurion-s63-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn mem() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        for sql in crate::db::MIGRATIONS {
            conn.execute_batch(sql).unwrap();
        }
        conn
    }

    fn seed(conn: &Connection, id: &str, sha: &str, bytes: i64, created_at: i64) {
        conn.execute(
            "INSERT INTO attachment(id,sha256,name,mime,bytes,text_excerpt,excerpt_chars,created_at)
             VALUES(?1,?2,'note.txt','text/plain',?3,NULL,0,?4)",
            params![id, sha, bytes, created_at],
        )
        .unwrap();
    }

    fn files_under(dir: &Path) -> Vec<String> {
        let mut out = Vec::new();
        let mut stack = vec![dir.to_path_buf()];
        while let Some(d) = stack.pop() {
            if let Ok(entries) = fs::read_dir(&d) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    if p.is_dir() {
                        stack.push(p);
                    } else {
                        out.push(p.to_string_lossy().to_string());
                    }
                }
            }
        }
        out
    }

    #[test]
    fn video_extensions_match_only_the_final_suffix() {
        assert_eq!(mime_for("clip.MP4"), Some("video/mp4"));
        assert_eq!(mime_for("clip.v2.webm"), Some("video/webm"));
        assert_eq!(mime_for("clip.Mov"), Some("video/quicktime"));
        assert_eq!(mime_for("clip.m4v"), Some("video/x-m4v"));
        for bad in [
            ".mp4",
            "clip.mp4.exe",
            "video.webm/",
            "video.mov.",
            "file.avi",
        ] {
            assert_eq!(mime_for(bad), None);
        }
    }

    #[test]
    fn attachment_whitelist() {
        assert_eq!(TYPES.len(), 54);
        assert_eq!(mime_for("notes.txt"), Some("text/plain"));
        assert_eq!(mime_for("README.MD"), Some("text/markdown"));
        assert_eq!(mime_for("a.b.markdown"), Some("text/markdown"));
        assert_eq!(mime_for("data.jsonl"), Some("application/x-ndjson"));
        assert_eq!(mime_for("pic.JPG"), Some("image/jpeg"));
        assert_eq!(mime_for("pic.jpeg"), Some("image/jpeg"));
        assert_eq!(
            mime_for("plan.docx"),
            Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document")
        );
        assert_eq!(
            mime_for("sheet.xlsx"),
            Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        );
        assert_eq!(
            mime_for("deck.pptx"),
            Some("application/vnd.openxmlformats-officedocument.presentationml.presentation")
        );
        assert_eq!(mime_for("report.pdf"), Some("application/pdf"));
        assert_eq!(mime_for("REPORT.PDF"), Some("application/pdf"));
        assert_eq!(mime_for("noext"), None);
        assert_eq!(mime_for(".txt"), None);
        assert_eq!(mime_for("trailing."), None);
        assert_eq!(mime_for("dir/file.txt"), Some("text/plain"));
        assert_eq!(mime_for("dir.txt/file"), None);
    }

    #[test]
    fn sha256_hex_and_shape_check() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(is_sha256(&sha256_hex(b"abc")));
        assert!(!is_sha256(&"A".repeat(64)));
        assert!(!is_sha256(&"a".repeat(63)));
        assert!(!is_sha256(
            "../aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        ));
    }

    #[test]
    fn names_are_cleaned_of_control_chars_and_separators() {
        assert_eq!(
            sanitize_name("  report.txt ").as_deref(),
            Some("report.txt")
        );
        assert_eq!(sanitize_name("a\nb/c\\d.txt").as_deref(), Some("abcd.txt"));
        assert_eq!(sanitize_name("   "), None);
        assert_eq!(sanitize_name(".."), None);
        assert_eq!(sanitize_name("."), None);
        assert_eq!(
            sanitize_name(&"字".repeat(MAX_NAME_CHARS)).map(|n| n.chars().count()),
            Some(MAX_NAME_CHARS)
        );
        assert_eq!(sanitize_name(&"字".repeat(MAX_NAME_CHARS + 1)), None);
    }

    #[test]
    fn write_and_read_blob_round_trip() {
        let root = temp_root("roundtrip");
        let bytes = b"hello attachment";
        let sha = sha256_hex(bytes);
        assert!(!blob_ready(&root, &sha, bytes.len() as i64).unwrap());

        write_blob(&root, &sha, bytes).unwrap();
        assert_eq!(blob_ready(&root, &sha, bytes.len() as i64).unwrap(), true);
        assert_eq!(
            blob_ready(&root, &sha, bytes.len() as i64 + 1).unwrap(),
            false
        );
        let path = root.join(&sha[..2]).join(&sha);
        assert!(path.is_file());
        assert_eq!(read_blob(&root, &sha).unwrap(), bytes);
        // Writing the same content again is fine and leaves no temp files.
        write_blob(&root, &sha, bytes).unwrap();
        let files = files_under(&root);
        assert_eq!(files.len(), 1);
        assert!(files[0].ends_with(&sha));
        assert!(!files.iter().any(|f| f.contains(".tmp-")));

        remove_blob(&root, &sha).unwrap();
        assert!(!path.exists());
        remove_blob(&root, &sha).unwrap();
        assert!(matches!(read_blob(&root, &sha), Err(Error::Missing)));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn write_blob_rejects_mismatched_sha_and_leaves_no_tmp() {
        let root = temp_root("mismatch");
        let sha = sha256_hex(b"expected");
        assert!(matches!(
            write_blob(&root, &sha, b"different"),
            Err(Error::Invalid)
        ));
        assert!(files_under(&root).is_empty());
        // Invalid sha shapes never reach the file system either.
        assert!(matches!(
            write_blob(&root, "../../escape", b"x"),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            write_blob(&root, &"G".repeat(64), b"x"),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            read_blob(&root, "../outside"),
            Err(Error::Invalid)
        ));
        assert!(files_under(&root).is_empty());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn cleanup_removes_only_unbound_rows_older_than_a_day() {
        let root = temp_root("cleanup");
        let conn = mem();
        let now = 1_700_000_000_000i64;
        let old = now - ORPHAN_AGE_MS - 1;
        let fresh = now - ORPHAN_AGE_MS + 60_000;

        let bytes_a = b"blob-a";
        let bytes_b = b"blob-b";
        let bytes_c = b"blob-c";
        let sha_a = sha256_hex(bytes_a);
        let sha_b = sha256_hex(bytes_b);
        let sha_c = sha256_hex(bytes_c);
        for (bytes, sha) in [(bytes_a, &sha_a), (bytes_b, &sha_b), (bytes_c, &sha_c)] {
            write_blob(&root, sha, bytes).unwrap();
        }
        // a1/a2: old, unbound, share sha_a -> both rows and the blob go.
        seed(&conn, "a1", &sha_a, bytes_a.len() as i64, old);
        seed(&conn, "a2", &sha_a, bytes_a.len() as i64, old);
        // b1: old, bound -> stays. b2: old, unbound, same sha -> row goes, blob stays.
        seed(&conn, "b1", &sha_b, bytes_b.len() as i64, old);
        seed(&conn, "b2", &sha_b, bytes_b.len() as i64, old);
        // c1: fresh, unbound -> stays till it is a day old.
        seed(&conn, "c1", &sha_c, bytes_c.len() as i64, fresh);
        conn.execute(
            "INSERT INTO message_attachment(message_id,attachment_id,position) VALUES('m1','b1',0)",
            [],
        )
        .unwrap();

        let removed = cleanup(&conn, &root, now).unwrap();
        assert_eq!(removed, 3);
        let left: Vec<String> = conn
            .prepare("SELECT id FROM attachment ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(left, vec!["b1".to_string(), "c1".to_string()]);
        assert!(!root.join(&sha_a[..2]).join(&sha_a).exists());
        assert!(root.join(&sha_b[..2]).join(&sha_b).exists());
        assert!(root.join(&sha_c[..2]).join(&sha_c).exists());

        // Nothing more to delete at the same moment; a day later c1 is swept too.
        assert_eq!(cleanup(&conn, &root, now).unwrap(), 0);
        assert_eq!(cleanup(&conn, &root, fresh + ORPHAN_AGE_MS + 1).unwrap(), 1);
        assert!(!root.join(&sha_c[..2]).join(&sha_c).exists());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn cleanup_tolerates_rows_whose_blob_was_never_uploaded() {
        let root = temp_root("cleanup-noblob");
        let conn = mem();
        let now = 5_000_000i64;
        let sha = sha256_hex(b"never uploaded");
        seed(&conn, "x1", &sha, 14, now - ORPHAN_AGE_MS - 1);
        assert_eq!(cleanup(&conn, &root, now).unwrap(), 1);
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM attachment", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        fs::remove_dir_all(&root).ok();
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_shard_and_blob_are_refused() {
        use std::os::unix::fs::symlink;
        let root = temp_root("symlink");
        let outside = temp_root("symlink-outside");
        let bytes = b"payload";
        let sha = sha256_hex(bytes);
        let shard = root.join(&sha[..2]);
        // A symlinked shard directory must not be used.
        symlink(&outside, &shard).unwrap();
        assert!(matches!(
            write_blob(&root, &sha, bytes),
            Err(Error::Storage)
        ));
        assert!(files_under(&outside).is_empty());
        fs::remove_file(&shard).unwrap();
        // A symlinked blob file must not be read or overwritten.
        fs::create_dir_all(&shard).unwrap();
        let target = outside.join("target.bin");
        fs::write(&target, bytes).unwrap();
        symlink(&target, shard.join(&sha)).unwrap();
        assert!(matches!(read_blob(&root, &sha), Err(Error::Storage)));
        assert!(matches!(
            write_blob(&root, &sha, bytes),
            Err(Error::Storage)
        ));
        assert!(matches!(
            blob_ready(&root, &sha, bytes.len() as i64),
            Err(Error::Storage)
        ));
        fs::remove_dir_all(&root).ok();
        fs::remove_dir_all(&outside).ok();
    }

    #[cfg(windows)]
    #[test]
    fn junction_shard_is_refused_on_windows() {
        let root = temp_root("junction");
        let outside = temp_root("junction-outside");
        let bytes = b"payload";
        let sha = sha256_hex(bytes);
        let shard = root.join(&sha[..2]);
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&shard)
            .arg(&outside)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        // Junctions need no elevation; if the environment still refuses, skip quietly.
        if !matches!(status, Ok(s) if s.success()) {
            fs::remove_dir_all(&root).ok();
            fs::remove_dir_all(&outside).ok();
            return;
        }
        assert!(matches!(
            write_blob(&root, &sha, bytes),
            Err(Error::Storage)
        ));
        assert!(files_under(&outside).is_empty());
        assert!(matches!(read_blob(&root, &sha), Err(Error::Storage)));
        fs::remove_dir_all(&root).ok();
        fs::remove_dir_all(&outside).ok();
    }

    #[test]
    fn settle_blob_drops_the_blob_only_when_the_row_vanished_and_is_unshared() {
        let root = temp_root("settle");
        let conn = mem();
        let old = 1_700_000_000_000i64 - ORPHAN_AGE_MS - 1;
        let bytes = b"late blob";
        let sha = sha256_hex(bytes);
        write_blob(&root, &sha, bytes).unwrap();

        // The sweep deleted the old unbound row while the blob was being written: the row is
        // gone, nothing else uses the sha, so the blob goes and the upload reports Missing.
        seed(&conn, "late", &sha, bytes.len() as i64, old);
        conn.execute("DELETE FROM attachment WHERE id='late'", [])
            .unwrap();
        assert!(matches!(
            settle_blob(&conn, &root, "late", &sha),
            Err(Error::Missing)
        ));
        assert!(!root.join(&sha[..2]).join(&sha).exists());

        // If another row still references the same sha, the blob stays.
        write_blob(&root, &sha, bytes).unwrap();
        seed(&conn, "keep", &sha, bytes.len() as i64, old);
        assert!(matches!(
            settle_blob(&conn, &root, "gone", &sha),
            Err(Error::Missing)
        ));
        assert!(root.join(&sha[..2]).join(&sha).exists());

        // A row that is still present settles as Ok and keeps its blob.
        assert!(settle_blob(&conn, &root, "keep", &sha).is_ok());
        assert!(root.join(&sha[..2]).join(&sha).exists());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn cleanup_sweeps_stale_tmp_files_only() {
        let root = temp_root("tmp-sweep");
        let conn = mem();
        let now = 1_700_000_000_000i64;
        let bytes = b"kept blob";
        let sha = sha256_hex(bytes);
        write_blob(&root, &sha, bytes).unwrap();
        let shard = root.join(&sha[..2]);
        let stale = shard.join(".tmp-stale");
        let fresh = shard.join(".tmp-fresh");
        fs::write(&stale, b"partial").unwrap();
        fs::write(&fresh, b"partial").unwrap();
        let stale_time = std::time::UNIX_EPOCH
            + std::time::Duration::from_millis((now - TMP_MAX_AGE_MS - 1) as u64);
        let fresh_time = std::time::UNIX_EPOCH
            + std::time::Duration::from_millis((now - TMP_MAX_AGE_MS + 60_000) as u64);
        fs::OpenOptions::new()
            .write(true)
            .open(&stale)
            .unwrap()
            .set_modified(stale_time)
            .unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&fresh)
            .unwrap()
            .set_modified(fresh_time)
            .unwrap();
        // A directory (and on unix a symlink) using the temp prefix is never touched.
        let dir_tmp = shard.join(".tmp-dir");
        fs::create_dir(&dir_tmp).unwrap();
        #[cfg(unix)]
        let link_tmp = shard.join(".tmp-link");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&fresh, &link_tmp).unwrap();

        assert_eq!(cleanup(&conn, &root, now).unwrap(), 0);
        assert!(!stale.exists());
        assert!(fresh.is_file());
        assert!(dir_tmp.is_dir());
        assert!(shard.join(&sha).is_file());
        #[cfg(unix)]
        assert!(fs::symlink_metadata(&link_tmp).is_ok());

        // The fresh leftover goes once it is older than an hour.
        assert_eq!(
            cleanup(&conn, &root, now + TMP_MAX_AGE_MS + 60_000).unwrap(),
            0
        );
        assert!(!fresh.exists());
        fs::remove_dir_all(&root).ok();
    }
}
