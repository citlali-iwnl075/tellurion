//! The only source connection is local, read-only and scoped to one SQLite snapshot.
//! No source settings, account credentials, permissions or tools are restored; each team keeps
//! only its own workspace folder (validated like a normal workspace edit) and member nicknames.
mod transfer;

use crate::{
    Error, Result,
    db::{Db, seq},
    wire::*,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

fn request_fingerprint(request: &ImportRequest) -> Result<[u8; 32]> {
    Ok(Sha256::digest(serde_json::to_vec(request).map_err(|_| Error::Invalid)?).into())
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// Per-seat historical identities have no local provider. Earlier imports put
/// them in the live roster, even when every real provider had been removed.
/// Repair only mapped seats, once, before any dispatch or phone reads. Normal
/// starts skip the potentially large legacy_map entirely.
pub(crate) fn archive_old_seats(db: &Connection) -> rusqlite::Result<()> {
    let pending: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM partner p
         WHERE p.id GLOB 'hm-*' AND length(p.id)=67
           AND NOT EXISTS(SELECT 1 FROM partner_access WHERE partner_id=p.id)
           AND NOT EXISTS(SELECT 1 FROM partner_setting WHERE partner_id=p.id))",
        [],
        |row| row.get(0),
    )?;
    if pending {
        db.execute(
            "INSERT OR IGNORE INTO partner_access(partner_id,state)
             SELECT p.id,'removed' FROM partner p
             WHERE p.id GLOB 'hm-*' AND length(p.id)=67
               AND substr(p.id,4) NOT GLOB '*[^0-9a-f]*'
               AND NOT EXISTS(SELECT 1 FROM partner_setting WHERE partner_id=p.id)
               AND p.id IN (SELECT new_id FROM legacy_map WHERE kind='partner')",
            [],
        )?;
    }
    Ok(())
}

pub(crate) fn import_id(id: &str) -> bool {
    id.strip_prefix("hm-").is_some_and(|digest| {
        digest.len() == 64
            && digest
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}

fn valid_selection(s: &ImportSelection) -> bool {
    valid_id(&s.preview_id)
        && (1..=4096).contains(&s.team_ids.len())
        && s.team_ids.iter().all(|id| import_id(id))
        && s.team_ids.iter().collect::<HashSet<_>>().len() == s.team_ids.len()
}

struct Job {
    fingerprint: [u8; 32],
    progress: ImportProgress,
}
#[derive(Clone, Default)]
pub struct Imports(Arc<Mutex<Option<Job>>>);

impl Imports {
    pub fn get(&self, id: &str) -> Result<ImportProgress> {
        self.0
            .lock()
            .map_err(|_| Error::Busy)?
            .as_ref()
            .filter(|job| job.progress.request_id == id)
            .map(|j| j.progress.clone())
            .ok_or(Error::Missing)
    }

    pub async fn status(&self, db: Db, id: String) -> Result<ImportProgress> {
        match self.get(&id) {
            Err(Error::Missing) => {
                db.call(move |conn| {
                    let data: String = conn
                        .query_row(
                            "SELECT result_json FROM import_receipt WHERE request_id=?",
                            [id],
                            |r| r.get(0),
                        )
                        .optional()?
                        .ok_or(Error::Missing)?;
                    serde_json::from_str(&data).map_err(|_| Error::Storage)
                })
                .await
            }
            result => result,
        }
    }

    pub fn start(&self, db: Db, request: ImportRequest) -> Result<ImportProgress> {
        let path = Path::new(&request.source_path);
        let id = &request.request_id;
        if !valid_id(id)
            || request
                .selection
                .as_ref()
                .is_some_and(|s| request.preview || !valid_selection(s))
            || !path.is_absolute()
            || request.source_path.starts_with(['\\', '/']) && cfg!(windows)
            || !path
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("db"))
        {
            return Err(Error::Invalid);
        }
        let fingerprint = request_fingerprint(&request)?;
        let progress = ImportProgress {
            request_id: id.clone(),
            preview: request.preview,
            state: ImportState::Running,
            total_teams: 0,
            teams: vec![],
            error: None,
        };
        let mut slot = self.0.lock().map_err(|_| Error::Busy)?;
        if let Some(active) = slot.as_ref() {
            if &active.progress.request_id == id {
                if active.fingerprint != fingerprint {
                    return Err(Error::KeyReuse);
                }
                return Ok(active.progress.clone());
            }
            if matches!(active.progress.state, ImportState::Running) {
                return Err(Error::Busy);
            }
        }
        // A new commit must refer to the most recent completed preview of the same file.
        // A receipt replay can still succeed after a restart, before reopening the source.
        let preview = if let Some(selection) = &request.selection {
            let expected = request_fingerprint(&ImportRequest {
                request_id: selection.preview_id.clone(),
                source_path: request.source_path.clone(),
                preview: true,
                selection: None,
            })?;
            slot.take()
                .filter(|j| {
                    j.fingerprint == expected && matches!(j.progress.state, ImportState::Done)
                })
                .map(|j| j.progress)
        } else {
            None
        };
        *slot = Some(Job {
            fingerprint,
            progress: progress.clone(),
        });
        drop(slot);
        let state = self.clone();
        tokio::spawn(async move {
            let worker = state.clone();
            let changes = db.changes.clone();
            let outcome = db
                .call(move |dest| {
                    let result = run(dest, &request, &fingerprint, &worker, preview)?;
                    if !request.preview {
                        changes.send_replace(seq(dest)?);
                    }
                    Ok(result)
                })
                .await;
            if let Ok(mut slot) = state.0.lock()
                && let Some(job) = slot.as_mut()
            {
                match outcome {
                    Ok(result) => job.progress = result,
                    Err(e) => {
                        job.progress.state = ImportState::Failed;
                        for team in &mut job.progress.teams {
                            team.added = 0;
                            team.delta = None;
                        }
                        job.progress.error = Some(
                            match e {
                                Error::KeyReuse => "REQUEST_ID_REUSED",
                                Error::Revision => "PREVIEW_CHANGED",
                                Error::Invalid => "INVALID_SOURCE",
                                Error::Busy => "BUSY",
                                Error::TooLarge => "TOO_LARGE",
                                _ => "IMPORT_FAILED",
                            }
                            .into(),
                        );
                    }
                }
            }
        });
        Ok(progress)
    }

    fn update(&self, f: impl FnOnce(&mut ImportProgress)) -> Result<()> {
        let mut slot = self.0.lock().map_err(|_| Error::Busy)?;
        f(&mut slot.as_mut().ok_or(Error::Missing)?.progress);
        Ok(())
    }
}

fn run(
    dest: &mut Connection,
    req: &ImportRequest,
    fingerprint: &[u8; 32],
    state: &Imports,
    preview: Option<ImportProgress>,
) -> Result<ImportProgress> {
    let id = &req.request_id;
    if let Some((hash, json)) = dest
        .query_row(
            "SELECT fingerprint,result_json FROM import_receipt WHERE request_id=?",
            [id],
            |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?
    {
        if hash != fingerprint[..] {
            return Err(Error::KeyReuse);
        }
        return serde_json::from_str(&json).map_err(|_| Error::Storage);
    }
    // Keep exactly the confirmed IDs and their preview counts, never a name or row position.
    let mut selected = if let Some(selection) = &req.selection {
        let ids: HashSet<_> = selection.team_ids.iter().collect();
        let expected: HashMap<_, _> = preview
            .ok_or(Error::Revision)?
            .teams
            .into_iter()
            .filter(|t| ids.contains(&t.team_id))
            .map(|t| (t.team_id.clone(), t))
            .collect();
        if expected.len() != ids.len() {
            return Err(Error::Revision);
        }
        Some(expected)
    } else {
        None
    };
    // Do not accept SQLite URI parameters, ATTACH or arbitrary SQL from the client.
    let path = Path::new(&req.source_path);
    if !path.is_file() {
        return Err(Error::Invalid);
    }
    let mut src = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| Error::Invalid)?;
    src.busy_timeout(Duration::from_secs(2))?;
    src.execute_batch(
        "PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY;",
    )?;
    let source = src.transaction()?;
    let tables: i64 = source
        .query_row(
            "SELECT count(*) FROM pragma_table_list
        WHERE schema='main' AND type='table' AND name IN ('teams','messages','team_room_sends',
        'team_tasks','team_user_inbox','mailbox','conversations')",
            [],
            |r| r.get(0),
        )
        .map_err(|_| Error::Invalid)?;
    if tables != 7 {
        return Err(Error::Invalid);
    }
    let (owners, user, total): (i64, Option<String>, i64) = source.query_row(
        "SELECT count(DISTINCT user_id),min(user_id),count(*) FROM teams",
        [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if owners != 1 || total == 0 {
        return Err(Error::Invalid);
    }
    let malformed:bool=source.query_row("SELECT EXISTS(SELECT 1 FROM teams WHERE user_id IS NULL OR json_type(agents) IS NOT 'array')",[],|r|r.get(0))?;
    if malformed {
        return Err(Error::Invalid);
    }
    let user = user.ok_or(Error::Invalid)?;
    let namespace = format!("hm-{:x}", Sha256::digest(user.as_bytes()));
    // Shared conversations and duplicate source team IDs make a per-team split ambiguous.
    let ambiguous: bool = source.query_row(
        "SELECT count(DISTINCT id)<>count(*) OR EXISTS(
         SELECT 1 FROM teams t,json_each(t.agents) a
         GROUP BY a.value->>'conversation_id' HAVING count(*)>1) FROM teams",
        [],
        |r| r.get(0),
    )?;
    if ambiguous {
        return Err(Error::Invalid);
    }
    state.update(|p| p.total_teams = selected.as_ref().map_or(total, |s| s.len() as i64))?;
    let tx = dest.transaction()?;
    let now: i64 = tx.query_row(
        "SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)",
        [],
        |r| r.get(0),
    )?;
    tx.execute(
        "INSERT INTO import_batch VALUES(?,?,?,'running')",
        params![id, namespace, now],
    )?;
    tx.execute("INSERT INTO device(id,name,platform) VALUES('phone','Housemates','mobile') ON CONFLICT(id) DO NOTHING",[])?;
    let mut teams =
        source.prepare("SELECT id,name,user_id,workspace FROM teams ORDER BY created_at,id")?;
    let mut rows = teams.query([])?;
    while let Some(r) = rows.next()? {
        if r.get::<_, String>(2)? != user {
            return Err(Error::Invalid);
        }
        let old: String = r.get(0)?;
        let expected = if let Some(teams) = &mut selected {
            let Some(report) = teams.remove(&transfer::team_id(&namespace, &old)) else {
                continue;
            };
            Some(report)
        } else {
            None
        };
        let team = transfer::Team::new(&source, &tx, id, &namespace, old, r.get(1)?, r.get(3)?);
        let policy = req
            .selection
            .as_ref()
            .and_then(|s| s.member_policy.as_ref());
        let report = team.copy(now, policy)?;
        if expected.is_some_and(|e| e != report) {
            return Err(Error::Revision);
        }
        state.update(|p| p.teams.push(report))?;
    }
    if selected.is_some_and(|teams| !teams.is_empty()) {
        return Err(Error::Revision);
    }
    let mut result = state.get(id)?;
    result.state = ImportState::Done;
    if req.preview {
        tx.rollback()?;
    } else {
        tx.execute("UPDATE import_batch SET state='done' WHERE id=?", [id])?;
        tx.execute(
            "INSERT INTO import_receipt VALUES(?,?,?)",
            params![
                id,
                fingerprint.as_slice(),
                serde_json::to_string(&result).map_err(|_| Error::Storage)?
            ],
        )?;
        tx.commit()?;
    }
    Ok(result)
}
