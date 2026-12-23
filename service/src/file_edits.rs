//! 1b (#20): workspace file edit ledger and collision warnings.
//!
//! The Claude workspace runner calls `record` after every allowed
//! Write/Edit/MultiEdit/NotebookEdit and `check` before showing a file-edit
//! approval card. Both endpoints live under /v1/internal/file-edits and take
//! `{runId, paths}`; the run must belong to the calling desktop device.
//! Paths are workspace-relative ('/' separated, normalized by
//! app/src/main/workspace.ts resolveWorkspacePath); comparisons use the
//! lower-cased path so Windows case differences still collide.
use crate::{
    Error, Result,
    commands::Change,
    dispatch::now,
    http::DesktopIdentity,
    wire::{FileConflict, FileConflicts, FileEditRecord, FileEditRecorded},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::collections::HashMap;

/// A file edited by at least two different partners inside this window shows
/// up in the collaboration panel (撞档).
pub const WINDOW_MS: i64 = 30 * 60 * 1000;
pub const MAX_PATHS: usize = 32;
pub const MAX_PATH_CHARS: usize = 512;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCollision {
    pub path: String,
    pub partner_ids: Vec<String>,
    pub minutes_ago: i64,
    pub edited_at: i64,
}

fn minutes_ago(at: i64, then: i64) -> i64 {
    let diff = (at - then).max(0);
    ((diff + 59_999) / 60_000).max(1)
}

fn normalize(raw: &str) -> Result<(String, String)> {
    // S160: canonicalise the stored path / path_key so equivalent spellings collide:
    // trim, backslashes -> '/', drop empty and '.' components (leading "./", repeated "/",
    // trailing "/"), then lowercase for the key. Reject '..' components, absolute paths and
    // Windows drive / UNC prefixes.
    let cooked = raw.trim().replace('\\', "/");
    if cooked.is_empty()
        || cooked.chars().count() > MAX_PATH_CHARS
        || cooked.chars().any(|c| c.is_control())
    {
        return Err(Error::Invalid);
    }
    let bytes = cooked.as_bytes();
    if cooked.starts_with('/')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
    {
        return Err(Error::Invalid);
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in cooked.split('/') {
        match part {
            "" | "." => {}
            ".." => return Err(Error::Invalid),
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        return Err(Error::Invalid);
    }
    let path = parts.join("/");
    let key = path.to_lowercase();
    Ok((path, key))
}

fn validate(input: &FileEditRecord) -> Result<Vec<(String, String)>> {
    if input.paths.is_empty() || input.paths.len() > MAX_PATHS {
        return Err(Error::Invalid);
    }
    let mut out: Vec<(String, String)> = Vec::new();
    for raw in &input.paths {
        let (path, key) = normalize(raw)?;
        if out.iter().any(|(_, k)| *k == key) {
            continue;
        }
        out.push((path, key));
    }
    Ok(out)
}

/// The run's channel and owning partner, only for the device that owns the run and only
/// while that run is still running (S160: same guard as approvals.rs propose; an old or
/// finished runId can no longer write/read the file-edits ledger).
fn run_scope(db: &Connection, run_id: &str, device: DesktopIdentity) -> Result<(String, String)> {
    db.query_row(
        "SELECT m.channel_id, r.partner_id FROM run r JOIN message m ON m.id=r.message_id
          WHERE r.id=? AND r.device_id=? AND r.status='running'",
        params![run_id, device.id()],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()?
    .ok_or(Error::Missing)
}

/// POST /v1/internal/file-edits — remember that the run's partner just edited
/// these workspace files (one row per unique path).
pub fn record(
    db: &mut Connection,
    input: FileEditRecord,
    device: DesktopIdentity,
) -> Result<FileEditRecorded> {
    let paths = validate(&input)?;
    let tx = db.transaction()?;
    let at = now(&tx)?;
    let (channel, partner) = run_scope(&tx, &input.run_id, device)?;
    let mut first: Option<String> = None;
    let mut recorded = 0i64;
    for (path, key) in &paths {
        let id = uuid::Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO file_edit(id,channel_id,run_id,partner_id,path,path_key,edited_at)
             VALUES(?,?,?,?,?,?,?)",
            params![&id, &channel, &input.run_id, &partner, path, key, at],
        )?;
        if first.is_none() {
            first = Some(id);
        }
        recorded += 1;
    }
    if let Some(entity) = first.as_deref() {
        Change::Collaboration(&channel, entity).append_from(&tx, at, None, device.id())?;
    }
    tx.commit()?;
    Ok(FileEditRecorded { recorded })
}

/// POST /v1/internal/file-edits/check — for each requested path, is there a
/// recent edit by another partner of the same channel (30 minutes window)?
/// Only the most recent other partner per path is reported.
pub fn check(
    db: &mut Connection,
    input: FileEditRecord,
    device: DesktopIdentity,
) -> Result<FileConflicts> {
    let paths = validate(&input)?;
    let at = now(db)?;
    let (channel, partner) = run_scope(db, &input.run_id, device)?;
    let since = at - WINDOW_MS;
    let mut stmt = db.prepare_cached(
        "SELECT e.partner_id, COALESCE(p.name, ''), e.edited_at
           FROM file_edit e LEFT JOIN partner p ON p.id=e.partner_id
          WHERE e.channel_id=?1 AND e.path_key=?2 AND e.edited_at>=?3 AND e.partner_id<>?4
          ORDER BY e.edited_at DESC LIMIT 1",
    )?;
    let mut conflicts = Vec::new();
    for (path, key) in &paths {
        if let Some((partner_id, partner_name, edited_at)) = stmt
            .query_row(params![&channel, key, since, &partner], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            })
            .optional()?
        {
            conflicts.push(FileConflict {
                path: path.clone(),
                partner_id,
                partner_name,
                minutes_ago: minutes_ago(at, edited_at),
            });
        }
    }
    Ok(FileConflicts { conflicts })
}

/// Collaboration panel "撞档" list: files edited by two or more different
/// partners of the channel inside the window, most recent edit first.
pub fn collisions(db: &Connection, channel: &str) -> Result<Vec<FileCollision>> {
    let at = now(db)?;
    let since = at - WINDOW_MS;
    let mut stmt = db.prepare_cached(
        "SELECT path_key, path, partner_id, edited_at
           FROM file_edit
          WHERE channel_id=? AND edited_at>=?
          ORDER BY edited_at DESC, rowid DESC",
    )?;
    let mut rows = stmt.query(params![channel, since])?;
    let mut order: Vec<String> = Vec::new();
    let mut latest: HashMap<String, (String, i64)> = HashMap::new();
    let mut partners: HashMap<String, Vec<String>> = HashMap::new();
    while let Some(row) = rows.next()? {
        let key: String = row.get(0)?;
        let path: String = row.get(1)?;
        let partner: String = row.get(2)?;
        let edited_at: i64 = row.get(3)?;
        if !latest.contains_key(&key) {
            order.push(key.clone());
            latest.insert(key.clone(), (path, edited_at));
        }
        let list = partners.entry(key).or_default();
        if !list.iter().any(|p| p == &partner) {
            list.push(partner);
        }
    }
    let mut out = Vec::new();
    for key in order {
        let ids = partners.remove(&key).unwrap_or_default();
        if ids.len() < 2 {
            continue;
        }
        let (path, edited_at) = latest.remove(&key).unwrap_or_default();
        out.push(FileCollision {
            path,
            partner_ids: ids,
            edited_at,
            minutes_ago: minutes_ago(at, edited_at),
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_rules() {
        assert_eq!(
            normalize(" src\\a.ts ").unwrap(),
            ("src/a.ts".to_string(), "src/a.ts".to_string())
        );
        assert_eq!(normalize("Doc/A.md").unwrap().1, "doc/a.md");
        assert!(matches!(normalize(""), Err(Error::Invalid)));
        assert!(matches!(normalize("   "), Err(Error::Invalid)));
        assert!(matches!(normalize("a\u{0007}b"), Err(Error::Invalid)));
        assert!(matches!(
            normalize(&"a".repeat(MAX_PATH_CHARS + 1)),
            Err(Error::Invalid)
        ));
        assert!(normalize(&"中".repeat(MAX_PATH_CHARS)).is_ok());
        // S160: canonicalisation and rejection rules.
        assert_eq!(
            normalize("./docs//Plan.md").unwrap(),
            ("docs/Plan.md".to_string(), "docs/plan.md".to_string())
        );
        assert_eq!(normalize(".\\a\\.\\b\\").unwrap().0, "a/b");
        assert_eq!(normalize("a///b//").unwrap().0, "a/b");
        for bad in [
            "..",
            "../escape.md",
            "docs/../Plan.md",
            "docs/..",
            "/etc/passwd",
            "\\\\server\\share\\x",
            "//server/share/x",
            "C:/Windows/win.ini",
            "c:\\Windows\\win.ini",
            ".",
            "./",
            "././",
        ] {
            assert!(
                matches!(normalize(bad), Err(Error::Invalid)),
                "should reject {bad:?}"
            );
        }
    }

    #[test]
    fn validate_rules() {
        let ok = |paths: Vec<String>| FileEditRecord {
            run_id: "r1".into(),
            paths,
        };
        assert!(matches!(validate(&ok(vec![])), Err(Error::Invalid)));
        assert!(
            validate(&ok(vec!["a.md".into(), "A.md".into()]))
                .unwrap()
                .len()
                == 1
        );
        assert!(
            validate(&ok(vec!["a.md".into(), "b.md".into()]))
                .unwrap()
                .len()
                == 2
        );
        // S160: equivalent spellings dedupe after canonicalisation.
        let canon = validate(&ok(vec![
            "./a.md".into(),
            "a.md".into(),
            "a//b.md".into(),
            "a/b.md".into(),
            ".\\a\\b.md".into(),
        ]))
        .unwrap();
        assert_eq!(
            canon.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>(),
            vec!["a.md", "a/b.md"]
        );
        assert!(matches!(
            validate(&ok(vec!["ok.md".into(), "../bad.md".into()])),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            validate(&ok(vec!["x".into(); MAX_PATHS + 1])),
            Err(Error::Invalid)
        ));
    }

    #[test]
    fn minute_rules() {
        assert_eq!(minutes_ago(1000, 1000), 1);
        assert_eq!(minutes_ago(1000, 1000 - 1), 1);
        assert_eq!(minutes_ago(1000, 1000 - 60_000), 1);
        assert_eq!(minutes_ago(1000, 1000 - 60_001), 2);
        assert_eq!(minutes_ago(1000, 1000 - 12 * 60_000), 12);
    }
}
