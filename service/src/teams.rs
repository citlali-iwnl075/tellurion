mod removal;
pub(crate) use removal::{check_retired, delete, prune_retired_counts};

use crate::{
    Error, Result,
    commands::{Change, send_tx_from},
    db,
    dispatch::now,
    wire::*,
};
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};
use uuid::Uuid;

#[derive(serde::Serialize)]
pub enum Edit {
    Create(CreateTeam),
    Patch(String, PatchTeam),
    // S147: set (or clear) the team's workspace folder and its file-permission policy.
    SetWorkspace(String, SetTeamWorkspace),
    SetMemberPermission(String, SetMemberPermission),
    // S159: choose who answers progress questions / writes summaries.
    SetResponder(String, SetTeamResponder),
}
pub fn fingerprint<T: serde::Serialize>(id: &str, cmd: &T) -> Result<Vec<u8>> {
    if !(1..=128).contains(&id.len())
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err(Error::Invalid);
    }
    Ok(Sha256::digest(serde_json::to_vec(cmd).map_err(|_| Error::Invalid)?).to_vec())
}
pub fn previous(db: &Connection, key: &str, digest: &[u8]) -> Result<Option<i64>> {
    check_retired(db, "event", key, digest)?;
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM team_delete_receipt WHERE request_id=?)",
        [key],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(Error::KeyReuse);
    }
    let old = db
        .query_row(
            "SELECT seq,digest FROM event WHERE request_id=?",
            [key],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?)),
        )
        .optional()?;
    match old {
        Some((n, d)) if d == digest => Ok(Some(n)),
        Some(_) => Err(Error::KeyReuse),
        None => Ok(None),
    }
}
fn label(name: &str) -> Result<&str> {
    let n = name.trim();
    if n.is_empty() || n.chars().count() > 100 || n.contains(char::is_control) {
        return Err(Error::Invalid);
    }
    Ok(n)
}
fn create_id() -> String {
    Uuid::new_v4().to_string()
}
pub const MAX_WORKSPACE_DIR_BYTES: usize = 4096;
/// S147: service only checks syntax (absolute path, no control chars, no `.`/`..`
/// segments, at most 4096 UTF-8 bytes); the main process resolves realpath and
/// rejects system / install folders before calling SetTeamWorkspace.
pub fn clean_workspace_dir(dir: Option<&str>) -> Result<Option<String>> {
    let Some(d) = dir else { return Ok(None) };
    if d.is_empty() || d.len() > MAX_WORKSPACE_DIR_BYTES || d.trim() != d {
        return Err(Error::Invalid);
    }
    if d.chars().any(char::is_control) {
        return Err(Error::Invalid);
    }
    if d.split(['/', '\\']).any(|seg| seg == "." || seg == "..") {
        return Err(Error::Invalid);
    }
    let b = d.as_bytes();
    let win =
        b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'\\' | b'/');
    let unc = d.starts_with("\\\\");
    let unix = d.starts_with('/');
    if !(win || unc || unix) {
        return Err(Error::Invalid);
    }
    Ok(Some(d.to_owned()))
}
// The desktop checks real paths. Also reject malformed or broad grants before
// persistence. Keep the original spelling in the database.
fn workspace_key(dir: &str) -> Result<String> {
    clean_workspace_dir(Some(dir))?;
    let path = dir.replace('\\', "/");
    let key = path.trim_end_matches('/');
    if path.starts_with("//") || key.is_empty() || key.ends_with(':') {
        return Err(Error::Invalid);
    }
    Ok(if path.as_bytes().get(1) == Some(&b':') {
        key.to_lowercase()
    } else {
        key.to_owned()
    })
}

/// Full automation is a per-member choice. Never allow an unbounded bypass.
pub fn clean_file_policy(mode: &str) -> Result<&str> {
    match mode {
        "ask" | "auto-edit" | "full-auto" => Ok(mode),
        _ => Err(Error::Invalid),
    }
}
/// S159: who answers progress questions and writes summaries.
/// 'auto' = DeepSeek flash -> highest-quota subscription (claude/codex); never gemini.
pub fn responder_key(value: &TeamResponder) -> &'static str {
    match value {
        TeamResponder::Auto => "auto",
        TeamResponder::Off => "off",
        TeamResponder::Deepseek => "deepseek",
        TeamResponder::Claude => "claude",
        TeamResponder::Codex => "codex",
        TeamResponder::Gemini => "gemini",
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workspace_dir_syntax() {
        assert_eq!(clean_workspace_dir(None).unwrap(), None);
        assert_eq!(
            clean_workspace_dir(Some(r"D:\Work\Team")).unwrap(),
            Some(r"D:\Work\Team".into())
        );
        assert_eq!(
            clean_workspace_dir(Some("/home/u/ws")).unwrap(),
            Some("/home/u/ws".into())
        );
        assert_eq!(
            clean_workspace_dir(Some(r"\\srv\share\ws")).unwrap(),
            Some(r"\\srv\share\ws".into())
        );
        let long = format!("C:\\{}", "a".repeat(4096));
        for bad in [
            "",
            "relative/dir",
            r"C:\a\..\b",
            r"C:\a\.\b",
            " C:\\a",
            "C:\\a\tb",
            "C:\\a\nb",
            "C:\\a\0b",
            long.as_str(),
        ] {
            assert!(clean_workspace_dir(Some(bad)).is_err(), "accepted {bad:?}");
        }
    }
    #[test]
    fn file_policy_values() {
        assert_eq!(clean_file_policy("ask").unwrap(), "ask");
        assert_eq!(clean_file_policy("full-auto").unwrap(), "full-auto");
        assert_eq!(clean_file_policy("auto-edit").unwrap(), "auto-edit");
        for bad in ["", "full", "bypassPermissions", "ask ", "ASK", "auto_edit"] {
            assert!(clean_file_policy(bad).is_err(), "accepted {bad:?}");
        }
    }
}
pub fn edit(db: &mut Connection, cmd: Edit) -> Result<TeamResult> {
    let key = match &cmd {
        Edit::Create(c) => &c.request_id,
        Edit::Patch(_, p) => &p.request_id,
        Edit::SetWorkspace(_, w) => &w.request_id,
        Edit::SetMemberPermission(_, p) => &p.request_id,
        Edit::SetResponder(_, r) => &r.request_id,
    };
    let hash = fingerprint(key, &cmd)?;
    let tx = db.transaction()?;
    if previous(&tx, key, &hash)?.is_some() {
        let json: String = tx.query_row(
            "SELECT body FROM team_receipt WHERE request_id=?",
            [key],
            |r| r.get(0),
        )?;
        return serde_json::from_str(&json).map_err(|_| Error::Storage);
    }
    let result = edit_tx(&tx, &cmd, key, &hash, "desktop", true)?;
    tx.commit()?;
    Ok(result)
}

// Keep the team on this computer. The event and first message record the device
// that requested the edit, in the same transaction as its signed receipt.
pub(crate) fn edit_tx(
    tx: &rusqlite::Transaction<'_>,
    cmd: &Edit,
    key: &str,
    hash: &[u8],
    device: &str,
    dispatch: bool,
) -> Result<TeamResult> {
    let nicknames = match cmd {
        Edit::Create(v) => v.nicknames.as_deref(),
        Edit::Patch(..) | Edit::SetWorkspace(..) | Edit::SetResponder(..) | Edit::SetMemberPermission(..) => None,
    };
    let (team, c, ids, first) = match cmd {
        Edit::Create(v) => {
            let name = v.name.clone().unwrap_or_else(|| {
                v.first_message
                    .as_ref()
                    .map(|m| {
                        m.text
                            .trim()
                            .split(['。', '！', '？', '\n', '\r', '!', '?'])
                            .next()
                            .unwrap_or("")
                            .chars()
                            .take(20)
                            .map(|ch| if ch.is_control() { ' ' } else { ch })
                            .collect::<String>()
                    })
                    .filter(|n| !n.trim().is_empty())
                    .unwrap_or_else(|| "Tellurion".into())
            });
            let name = label(&name)?;
            let team = create_id();
            let c = create_id();
            tx.execute(
                "INSERT INTO team(id,device_id,name) VALUES(?,'desktop',?)",
                params![team, name],
            )?;
            tx.execute(
                "INSERT INTO channel(id,team_id,name,kind) VALUES(?,?,?,'team')",
                params![c, team, name],
            )?;
            (team, c, Some(&v.member_ids), v.first_message.as_ref())
        }
        Edit::Patch(t, v) => {
            if v.name.is_none() && v.member_ids.is_none() && v.archived.is_none() {
                return Err(Error::Invalid);
            }
            let c: String = tx
                .query_row(
                    "SELECT id FROM channel WHERE team_id=? AND kind='team'",
                    [t],
                    |r| r.get(0),
                )
                .optional()?
                .ok_or(Error::Missing)?;
            if let Some(n) = &v.name {
                let n = label(n)?;
                tx.execute("UPDATE team SET name=? WHERE id=?", params![n, t])?;
                tx.execute("UPDATE channel SET name=? WHERE id=?", params![n, c])?;
            }
            if let Some(flag) = v.archived {
                set_archive_tx(tx, t, flag, now(tx)?)?;
            }
            (t.clone(), c, v.member_ids.as_ref(), None)
        }
        Edit::SetWorkspace(t, v) => {
            let mode = clean_file_policy(&v.mode)?;
            if mode == "full-auto" {
                return Err(Error::Invalid);
            }
            let dir = clean_workspace_dir(v.dir.as_deref())?;
            let c: String = tx
                .query_row(
                    "SELECT id FROM channel WHERE team_id=? AND kind='team'",
                    [t],
                    |r| r.get(0),
                )
                .optional()?
                .ok_or(Error::Missing)?;
            let (old_dir, old_extras, old_policy): (Option<String>, Vec<String>, String) = tx
                .query_row(
                    "SELECT workspace_dir,workspace_extra_dirs,file_policy FROM team WHERE id=?",
                    [t],
                    |r| Ok((r.get(0)?, db::workspace_extra_dirs(r, 1)?, r.get(2)?)),
                )?;
            // Older clients may change just the policy. Never silently carry their
            // extra grants across a change of primary directory.
            let extras = match &v.extra_dirs {
                Some(dirs) => dirs.as_slice(),
                None if dir == old_dir => old_extras.as_slice(),
                None => &[],
            };
            if extras.len() > 8 || (dir.is_none() && !extras.is_empty()) {
                return Err(Error::Invalid);
            }
            let mut seen = std::collections::HashSet::new();
            for path in dir.iter().chain(extras) {
                if !seen.insert(workspace_key(path)?) {
                    return Err(Error::Invalid);
                }
            }
            // Claimed jobs retain startup grants. Never report a successful revoke
            // while one is running. Queued jobs read the new list at claim.
            if old_dir.is_some()
                && (dir != old_dir || extras != old_extras || mode != old_policy)
                && tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM run r JOIN message m ON m.id=r.message_id
                      JOIN channel c ON c.id=m.channel_id WHERE c.team_id=? AND r.status='running')",
                    [t],
                    |r| r.get::<_, bool>(0),
                )?
            {
                return Err(Error::TeamBusy);
            }
            let encoded = serde_json::to_string(extras).map_err(|_| Error::Storage)?;
            let n = tx.execute(
                "UPDATE team SET workspace_dir=?, workspace_extra_dirs=?, file_policy=? WHERE id=?",
                params![dir, encoded, mode, t],
            )?;
            if n != 1 {
                return Err(Error::Missing);
            }
            (t.clone(), c, None, None)
        }
        Edit::SetMemberPermission(t, v) => {
            let custom: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM partner_setting WHERE partner_id=? AND deleted=0 AND partner_id GLOB 'custom-*')",
                [&v.partner_id], |r| r.get(0),
            )?;
            if device != "desktop" || !(custom || matches!(v.partner_id.as_str(), "claude" | "codex" | "deepseek")) {
                return Err(Error::Invalid);
            }
            let mode = if v.mode == "inherit" { None } else { Some(clean_file_policy(&v.mode)?) };
            let at = now(tx)?;
            let until = match (mode, v.duration.as_str()) {
                (Some("full-auto"), "hour") => Some(at + 3_600_000),
                (Some("full-auto"), "today") => {
                    let end: i64 = tx.query_row(
                        "SELECT unixepoch(?1 / 1000,'unixepoch','localtime','start of day','+1 day','utc') * 1000",
                        [at], |r| r.get(0),
                    )?;
                    if end <= at || end - at > 26 * 3_600_000 {
                        return Err(Error::Invalid);
                    }
                    Some(end)
                }
                (Some("full-auto"), "always") => None,
                (Some("full-auto"), _) => return Err(Error::Invalid),
                (_, "none") => None,
                _ => return Err(Error::Invalid),
            };
            let c: String = tx.query_row(
                "SELECT c.id FROM team t JOIN channel c ON c.team_id=t.id
                 JOIN active_member a ON a.team_id=t.id
                 WHERE t.id=? AND t.revision=? AND t.archived=0 AND t.workspace_dir IS NOT NULL
                   AND c.kind='team' AND a.partner_id=?",
                params![t, v.expected_revision, v.partner_id], |r| r.get(0),
            ).optional()?.ok_or(Error::Revision)?;
            if tx.execute(
                "UPDATE membership SET permission=?,permission_until=? WHERE team_id=? AND partner_id=?",
                params![mode, until, t, v.partner_id],
            )? != 1 {
                return Err(Error::Revision);
            }
            (t.clone(), c, None, None)
        }
        Edit::SetResponder(t, v) => {
            let value = responder_key(&v.responder);
            let c: String = tx
                .query_row(
                    "SELECT id FROM channel WHERE team_id=? AND kind='team'",
                    [t],
                    |r| r.get(0),
                )
                .optional()?
                .ok_or(Error::Missing)?;
            let n = tx.execute("UPDATE team SET responder=? WHERE id=?", params![value, t])?;
            if n != 1 {
                return Err(Error::Missing);
            }
            (t.clone(), c, None, None)
        }
    };
    if let Some(ids) = ids {
        if ids.is_empty() || ids.len() > 64 {
            return Err(Error::Invalid);
        }
        for (i, p) in ids.iter().enumerate() {
            if ids[..i].contains(p) {
                return Err(Error::Invalid);
            }
            let name: String = tx
                .query_row(
                    "SELECT p.name FROM partner p
                     JOIN available_partner a ON a.id=p.id
                     WHERE p.id=?",
                    [p],
                    |r| r.get(0),
                )
                .optional()?
                .ok_or(Error::Missing)?;
            tx.execute(
                "INSERT OR IGNORE INTO membership(team_id,partner_id) VALUES(?,?)",
                params![team, p],
            )?;
            tx.execute(
                "DELETE FROM hidden_member WHERE team_id=? AND partner_id=?",
                params![team, p],
            )?;
            tx.execute(
                "INSERT INTO channel(id,team_id,kind,name,partner_id) SELECT ?,?,'direct',?,?
 WHERE NOT EXISTS(SELECT 1 FROM channel WHERE team_id=? AND partner_id=?)",
                params![create_id(), team, name, p, team, p],
            )?;
        }
        let list = serde_json::to_string(ids).map_err(|_| Error::Invalid)?;
        if tx.prepare("SELECT 1 FROM run r JOIN message m ON m.id=r.message_id JOIN channel c ON c.id=m.channel_id
 WHERE c.team_id=? AND r.status IN ('running','queued') AND r.partner_id NOT IN (SELECT value FROM json_each(?))
 AND NOT EXISTS(SELECT 1 FROM summary_job j WHERE j.run_id=r.id)")?.exists(params![team,list])?{return Err(Error::Revision)}
        // S97: removing a teammate while they are summarizing is allowed; their active
        // summary runs are failed below with a clear reason instead of blocking the edit.
        let stale: Vec<String> = tx
            .prepare(
                "SELECT DISTINCT r.partner_id FROM summary_job j JOIN run r ON r.id=j.run_id
 JOIN message m ON m.id=r.message_id JOIN channel c ON c.id=m.channel_id
 WHERE c.team_id=? AND j.outcome='' AND r.status IN ('running','queued')
   AND r.partner_id NOT IN (SELECT value FROM json_each(?))",
            )?
            .query_map(params![team, list], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for partner in stale {
            crate::dispatch::fail_summary_runs_for_partner(
                tx,
                Some(team.as_str()),
                &partner,
                "partner_removed_from_team",
            )?;
        }
        tx.execute("INSERT OR IGNORE INTO hidden_member SELECT team_id,partner_id FROM active_member WHERE team_id=? AND partner_id NOT IN (SELECT value FROM json_each(?))",params![team,list])?;
        // S83: optional per-member nicknames on team creation; reference members only.
        if let Some(list) = nicknames {
            if list.len() > 64 {
                return Err(Error::Invalid);
            }
            let mut seen: Vec<&str> = Vec::with_capacity(list.len());
            for n in list {
                if !ids.contains(&n.partner_id) || seen.contains(&n.partner_id.as_str()) {
                    return Err(Error::Invalid);
                }
                seen.push(&n.partner_id);
                let nick = crate::nicknames::clean(&n.nickname)?;
                tx.execute(
                    "UPDATE membership SET nickname=? WHERE team_id=? AND partner_id=?",
                    params![nick, team, n.partner_id],
                )?;
            }
        }
    }
    // S325: every successful edit moves the team revision forward; DELETE must present it as expectedRevision.
    if !matches!(cmd, Edit::Create(_)) {
        tx.execute("UPDATE team SET revision=revision+1 WHERE id=?", [&team])?;
    }
    let now = now(tx)?;
    let change = match cmd {
        Edit::Patch(_, p) if p.archived.is_some() => Change::TeamList(&team),
        _ => Change::Channels(&c, &team),
    };
    change.append_from(tx, now, Some((key, hash)), device)?;
    let message = if let Some(m) = first {
        let input = SendMessage {
            request_id: key.to_owned(),
            text: m.text.clone(),
            draft_revision: m.draft_revision,
            recipient_ids: m.recipient_ids.clone().or_else(|| ids.cloned()),
            reply_to_id: None,
            attachments: None,
            reply_excerpt: None,
            injected_ids: None,
            note: (!dispatch).then_some(true),
        };
        let n = send_tx_from(tx, &c, &input, now, None, None, device)?;
        db::events(tx, n - 1, 1)?
            .items
            .pop()
            .ok_or(Error::Storage)?
            .message
    } else {
        None
    };
    let mut channels = db::team_channels(tx, &team)?;
    let pos = channels
        .iter()
        .position(|row| row.id == c)
        .ok_or(Error::Storage)?;
    let result = TeamResult {
        team: channels.remove(pos),
        directs: channels,
        message,
    };
    tx.execute(
        "INSERT INTO team_receipt VALUES(?,?)",
        params![
            key,
            serde_json::to_string(&result).map_err(|_| Error::Storage)?
        ],
    )?;
    Ok(result)
}

// Archiving pauses delivery, including scheduled work. Restoring never runs
// a dispatch tick and skips schedules which fell due while the team was paused.
pub(crate) fn set_archive_tx(
    tx: &rusqlite::Transaction<'_>,
    team: &str,
    flag: bool,
    at: i64,
) -> Result<()> {
    if flag && team == "home" {
        return Err(Error::Invalid);
    }
    let archived: bool =
        tx.query_row("SELECT archived FROM team WHERE id=?", [team], |r| r.get(0))?;
    if archived == flag {
        return Ok(());
    }
    if flag && team_busy(tx, team, at)? {
        return Err(Error::TeamBusy);
    }
    if !flag {
        crate::cron::resume_team(tx, team, at)?;
    }
    tx.execute(
        "UPDATE duty_event SET consumed_at=?2 WHERE team_id=?1 AND consumed_at IS NULL",
        params![team, at],
    )?;
    tx.execute("UPDATE duty_state SET wait_until=NULL,wait_set_at=0,last_wake_id=NULL,updated_at=?2 WHERE team_id=?1",params![team,at])?;
    tx.execute("UPDATE cron_brief SET queued_day=NULL,retry_at=0 WHERE channel_id IN (SELECT id FROM channel WHERE team_id=?)",[team])?;
    tx.execute("UPDATE team SET archived=?2,resumed_at=CASE WHEN ?2 THEN resumed_at ELSE ?3 END WHERE id=?1",
               params![team,flag,at])?;
    Ok(())
}

// An untouched imported status is historical. A local claim/edit, a live
// run, or a timed lease (manual responder, scheduled brief, duty wake)
// blocks both archive and delete. Never treat every old summary as live.
fn team_busy(tx: &rusqlite::Transaction<'_>, team: &str, at: i64) -> Result<bool> {
    let busy: bool = tx.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM run r JOIN message m ON m.id=r.message_id JOIN channel c ON c.id=m.channel_id
            WHERE c.team_id=?1 AND r.status IN ('running','queued')
         ) OR EXISTS(
            SELECT 1 FROM task t JOIN channel c ON c.id=t.channel_id
            WHERE c.team_id=?1 AND t.status='in_progress'
              AND NOT EXISTS (SELECT 1 FROM imported_task i WHERE i.task_id=t.id
                  AND i.updated_at=t.updated_at AND t.updated_by IS NULL AND t.version=1
                  AND t.assign_run_id IS NULL AND t.review_run_id IS NULL
                  AND NOT EXISTS (SELECT 1 FROM claim WHERE task_id=t.id))
         ) OR EXISTS(
            SELECT 1 FROM responder_summary s JOIN channel c ON c.id=s.channel_id
            WHERE c.team_id=?1 AND s.active_until>?3
              AND NOT EXISTS (SELECT 1 FROM round_summary r WHERE r.channel_id=s.channel_id
                  AND r.round_id=s.round_id AND r.version=s.version)
         ) OR EXISTS(
            SELECT 1 FROM cron_brief b JOIN channel c ON c.id=b.channel_id
            WHERE c.team_id=?1 AND b.claim_id IS NOT NULL AND b.last_at>?2 AND b.last_at<=?3
         ) OR EXISTS(
            SELECT 1 FROM duty_wake WHERE team_id=?1 AND ended_at IS NULL AND started_at>=?4
         )",
        params![team, at-crate::cron::brief::TIMEOUT, at, at-crate::duty::WAKE_TTL_MS],
        |r| r.get(0),
    )?;
    Ok(busy)
}

#[cfg(test)]
mod s325_tests {
    use super::*;
    use crate::Error;
    use rusqlite::Connection;

    // Two complete teams: t1 (channels c1 team + c2 direct, members p1/p2) and
    // t2 (channels c3 team + c4 direct, member p3). Every table that hangs off a
    // team / channel / message / run / task has at least one t1 row and one t2 row,
    // so the second team can be checked for isolation.
    fn fixture() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        for sql in db::MIGRATIONS {
            db.execute_batch(sql).unwrap();
        }
        db.execute_batch(
            r#"
            INSERT INTO provider_account(id,device_id,provider,billing) VALUES('acc1','desktop','openai','api');
            INSERT INTO partner(id,device_id,provider,name,avatar) VALUES
              ('p1','desktop','openai','P1','openai'),
              ('p2','desktop','anthropic','P2','anthropic'),
              ('p3','desktop','google','P3','google');
            INSERT INTO team(id,device_id,name) VALUES('t1','desktop','Alpha'),('t2','desktop','Beta');
            INSERT INTO membership(team_id,partner_id) VALUES('t1','p1'),('t1','p2'),('t2','p3');
            INSERT INTO hidden_member(team_id,partner_id) VALUES('t1','p2');
            INSERT INTO team_override(team_id,partner_id,model,effort,revision,device_id) VALUES
              ('t1','p1','m','high',1,'desktop'),('t2','p3','m','low',1,'desktop');
            INSERT INTO channel(id,team_id,name,kind) VALUES('c1','t1','Alpha','team'),('c3','t2','Beta','team');
            INSERT INTO channel(id,team_id,name,kind,partner_id) VALUES
              ('c2','t1','P1','direct','p1'),('c4','t2','P3','direct','p3');
            UPDATE channel SET goal_title='ship it', autopilot=1 WHERE id='c1';
            INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at) VALUES
              ('m1','c1',1,'mr1','p1','P1','openai','desktop','hello',1),
              ('m2','c1',2,'mr2','p2','P2','anthropic','desktop','reply',2),
              ('m3','c2',1,'mr3','p1','P1','openai','desktop','direct',3),
              ('m5','c3',1,'mr5','p3','P3','google','desktop','other',4),
              ('m6','c3',2,'mr6','p3','P3','google','desktop','other reply',5);
            INSERT INTO recipient(message_id,partner_id) VALUES
              ('m1','p1'),('m1','p2'),('m2','p1'),('m3','p1'),('m5','p3'),('m6','p3');
            INSERT INTO run(id,message_id,partner_id,device_id,status,model,effort,kind) VALUES
              ('r1','m1','p1','desktop','completed','m','high','reply'),
              ('r2','m3','p1','desktop','failed','m','high','reply'),
              ('r3','m5','p3','desktop','completed','m','low','reply');
            INSERT INTO run_result(run_id,reply_id,completed_at) VALUES('r1','m2',2),('r3','m6',5);
            INSERT INTO tool_call(id,run_id,operation,status) VALUES('tc1','r1','read','done'),('tc3','r3','read','done');
            INSERT INTO approval(id,call_id,device_id,summary,resource_version,expires_at) VALUES
              ('ap1','tc1','desktop','sum','v1',9),('ap3','tc3','desktop','sum','v1',9);
            INSERT INTO decision(approval_id,device_id,allowed,created_at) VALUES('ap1','desktop',1,1),('ap3','desktop',0,1);
            INSERT INTO summary_job(run_id,channel_id,round_id,version,author_partner_id,range_start_seq,range_end_seq,created_at) VALUES
              ('r2','c1','rd1',1,'p1',1,1,1),('r3','c3','rd3',1,'p3',1,1,1);
            INSERT INTO draft(channel_id,device_id,text,revision) VALUES
              ('c1','desktop','draft',1),('c3','desktop','draft3',1);
            INSERT INTO round_summary(channel_id,round_id,version,body,created_at,range_start_seq,range_end_seq) VALUES
              ('c1','rd1',1,'body',1,1,1),('c3','rd3',1,'body3',1,1,1);
            INSERT INTO responder_summary(request_id,channel_id,round_id,version,range_start_seq,range_end_seq,request_message_id,created_at) VALUES
              ('rs1','c1','rd1',1,1,1,'m1',1),('rs3','c3','rd3',1,1,1,'m5',1);
            INSERT INTO question(id,channel_id,partner_id,body,state) VALUES
              ('q1','c1','p1','?','open'),('q3','c3','p3','?','open');
            INSERT INTO imported_card(id,channel_id,partner_id,kind,body,state,created_at) VALUES
              ('ic1','c1','p1','ask','b','open',1),('ic3','c3','p3','ask','b','open',1);
            INSERT INTO imported_answer(id,reply) VALUES('ic1','yes'),('ic3','no');
            INSERT INTO imported_mail(id,team_id,sender_id,recipient_id,body,created_at) VALUES
              ('im1','t1','p1','p2','mail',1),('im3','t2','p3','p3','mail3',1);
            INSERT INTO task(id,channel_id,title,status,device_id,owner_id) VALUES
              ('k1','c1','task 1','completed','desktop','p1'),
              ('k2','c1','task 2','pending','desktop','p2'),
              ('k3','c3','other task','pending','desktop','p3');
            INSERT INTO claim(task_id,version,partner_id,created_at) VALUES('k1',1,'p1',1),('k3',1,'p3',1);
            INSERT INTO imported_task(task_id,description,owner_id,blocked_by,created_at,updated_at) VALUES
              ('k1',NULL,'p1','[]',1,1),('k3',NULL,'p3','[]',1,1);
            INSERT INTO asset(id,owner_id,sha256,relative_path,bytes,retention) VALUES
              ('s1','p1','h1','team/a.txt',3,'keep'),('s3','p3','h3','other/b.txt',4,'keep');
            INSERT INTO artifact(id,task_id,name) VALUES('a1','k1','report.txt'),('a3','k3','other.txt');
            INSERT INTO revision(artifact_id,version,asset_id,created_at) VALUES('a1',1,'s1',1),('a3',1,'s3',1);
            INSERT INTO submission(id,partner_id,artifact_id,version,created_at) VALUES
              ('sub1','p1','a1',1,1),('sub3','p3','a3',1,1);
            INSERT INTO submission_report(id,channel_id,partner_id,task_id,title,summary,version,source_message_id,created_at) VALUES
              ('sr1','c1','p1','k1','T1','S1',1,'m2',1),('sr3','c3','p3','k3','T3','S3',1,'m6',1);
            INSERT INTO team_memory(id,team_id,text,source_message_id,created_at,updated_at) VALUES
              ('tm1','t1','remember','m1',1,1),('tm3','t2','remember3','m5',1,1);
            INSERT INTO memory_version(team_id,partner_id,version,forgotten_at) VALUES('t1','p1',1,1),('t2','p3',1,1);
            INSERT INTO memory_cutoff(channel_id,partner_id,channel_seq) VALUES('c1','p1',2),('c3','p3',2);
            INSERT INTO cron_job(id,name,expr,channel_id,text,created_at,updated_at,next_run_at) VALUES
              ('cj1','daily','0 9 * * *','c1','hi',1,1,100),('cj3','daily3','0 9 * * *','c3','hi',1,1,100);
            INSERT INTO cron_brief(channel_id,time,template,enabled,revision) VALUES
              ('c1','09:00','',1,'r1'),('c3','09:00','',1,'r1');
            INSERT INTO file_edit(id,channel_id,run_id,partner_id,path,path_key,edited_at) VALUES
              ('fe1','c1','r1','p1','a.txt','a.txt',1),('fe3','c3','r3','p3','b.txt','b.txt',1);
            INSERT INTO peer_chain(id,channel_id,rounds,created_at,updated_at) VALUES
              ('pc1','c1',1,1,1),('pc3','c3',1,1,1);
            INSERT INTO peer_dispatch(run_id,message_id,from_partner_id,to_partner_id,chain_id,depth,kind,created_at) VALUES
              ('r2','m3','p1','p2','pc1',1,'dispatch',1),('r3','m5','p3','p3','pc3',1,'dispatch',1);
            INSERT INTO peer_send(run_id,message_id,created_at) VALUES('r1','m1',1),('r3','m5',1);
            INSERT INTO cross_team_message(message_id,source_run_id,source_channel_id,source_team_id,source_team_name,source_partner_id,source_partner_name,target_team_id,target_channel_id,target_partner_id,chain_id,hop,created_at) VALUES
              ('m1','r2','c3','t2','Beta','p3','P3','t1','c1',NULL,'pc1',1,1),
              ('m5','r1','c1','t1','Alpha','p1','P1','t2','c3','p3','pc3',1,1);
            INSERT INTO import_batch(id,source_id,created_at,state) VALUES('ib1','src',1,'done');
            INSERT INTO legacy_map(batch_id,source_id,kind,old_id,new_id,imported_version) VALUES
              ('ib1','src','team','old-t1','t1',1),('ib1','src','team','old-t2','t2',1),
              ('ib1','src','channel','old-c1','c1',1),('ib1','src','direct','old-c2','c2',1),
              ('ib1','src','message','old-m1','m1',1),('ib1','src','task','old-k1','k1',1),
              ('ib1','src','card','old-ic1','ic1',1),('ib1','src','mail','old-im1','im1',1);
            INSERT INTO duty_state(team_id,updated_at) VALUES('t1',1),('t2',1);
            INSERT INTO duty_wake(id,team_id,started_at) VALUES('w1','t1',1),('w3','t2',1);
            INSERT INTO duty_action(id,wake_id,team_id,kind,summary,created_at) VALUES
              ('da1','w1','t1','wake','s',1),('da3','w3','t2','wake','s',1);
            INSERT INTO duty_event(id,team_id,kind,created_at) VALUES
              ('de1','t1','reset_due',1),('de3','t2','reset_due',1);
            INSERT INTO notification_endpoint(id,device_id,credential_ref) VALUES('ep1','desktop','cred');
            INSERT INTO attachment(id,sha256,name,mime,bytes,created_at) VALUES('at1','hh','f.txt','text/plain',3,1);
            INSERT INTO message_attachment(message_id,attachment_id,position) VALUES('m1','at1',0),('m5','at1',0);
            INSERT INTO event(id,channel_id,channel_seq,kind,entity_id,partner_id,version,device_id,created_at,request_id,digest) VALUES
              ('ev1','c1',1,'messageCreated','m1',NULL,1,'desktop',1,'evr1',x'01'),
              ('ev2','c1',2,'messageCreated','m2',NULL,1,'desktop',2,'evr2',x'02'),
              ('ev3',NULL,NULL,'channelsChanged','t1',NULL,1,'desktop',3,'evr3',x'03'),
              ('ev4','c3',1,'messageCreated','m5',NULL,1,'desktop',4,'evr4',x'04'),
              ('ev5',NULL,NULL,'channelsChanged','t2',NULL,1,'desktop',5,'evr5',x'05'),
              ('ev6','c1',3,'memoryForgotten','tm1','p1',1,'desktop',6,'evr6',x'06'),
              ('ev7',NULL,NULL,'partnerForgotten','p1',NULL,1,'desktop',7,'evr7',x'07'),
              ('ev8','c3',2,'memoryForgotten','tm3','p3',1,'desktop',8,'evr8',x'08');
            INSERT INTO activity_snapshot(seq,channel_id,body) VALUES(1,'c1','{}'),(4,'c3','{}');
            UPDATE channel SET channel_seq=3 WHERE id='c1';
            UPDATE channel SET channel_seq=2 WHERE id='c3';
            INSERT INTO outbox(event_seq,endpoint_id) VALUES(1,'ep1'),(3,'ep1'),(4,'ep1'),(5,'ep1');
            INSERT INTO team_receipt(request_id,body) VALUES('evr3','{}'),('evr5','{}');
            INSERT INTO forget_receipt(request_id,body) VALUES('evr6','{}'),('evr8','{}');
            INSERT INTO partner_receipt(request_id,body) VALUES('evr7','{}');
            INSERT INTO cron_receipt(request_id,digest,body) VALUES
              ('cr1',x'11','{"channelId":"c1","jobId":"cj1"}'),('cr3',x'13','{"channelId":"c3","jobId":"cj3"}');
            INSERT INTO team_memory_receipt(request_id,digest,body) VALUES
              ('tmr1',x'21','{"teamId":"t1","id":"tm1"}'),('tmr3',x'23','{"teamId":"t2","id":"tm3"}');
            INSERT INTO usage_event(id,account_id,request_id,source,run_id,model,occurred_at) VALUES
              ('ue1','acc1','req1','api','r1','m',1),('ue3','acc1','req3','api','r3','m',1);
            "#,
        )
        .unwrap();
        db
    }

    fn count(db: &Connection, sql: &str) -> i64 {
        db.query_row(sql, [], |r| r.get(0)).unwrap()
    }
    fn team_rev(db: &Connection, id: &str) -> i64 {
        db.query_row("SELECT revision FROM team WHERE id=?", [id], |r| r.get(0))
            .unwrap()
    }
    fn patch(id: &str, request_id: &str, archived: Option<bool>) -> Edit {
        Edit::Patch(
            id.into(),
            PatchTeam {
                request_id: request_id.into(),
                name: None,
                member_ids: None,
                archived,
            },
        )
    }
    fn delete_cmd(request_id: &str, expected_revision: i64) -> DeleteTeam {
        DeleteTeam {
            request_id: request_id.into(),
            expected_revision,
        }
    }
    fn expect_err<T>(r: crate::Result<T>) -> Error {
        match r {
            Ok(_) => panic!("expected an error"),
            Err(e) => e,
        }
    }

    #[test]
    fn archive_hides_team_from_default_listing_and_can_be_restored() {
        let mut db = fixture();
        let initial = team_rev(&db, "t1");
        assert!(initial >= 1);
        let listed: Vec<String> = db::channels(&db)
            .unwrap()
            .items
            .into_iter()
            .map(|c| c.id)
            .collect();
        assert!(listed.contains(&"c1".to_string()) && listed.contains(&"c2".to_string()));

        let r = edit(&mut db, patch("t1", "arc-1", Some(true))).unwrap();
        assert!(r.team.archived);
        assert_eq!(r.team.revision, initial + 1);
        assert_eq!(team_rev(&db, "t1"), initial + 1);

        let listed: Vec<String> = db::channels(&db)
            .unwrap()
            .items
            .into_iter()
            .map(|c| c.id)
            .collect();
        assert!(!listed.contains(&"c1".to_string()) && !listed.contains(&"c2".to_string()));
        assert!(listed.contains(&"c3".to_string()) && listed.contains(&"c4".to_string()));

        let archived: Vec<String> = db::archived_teams(&db)
            .unwrap()
            .items
            .into_iter()
            .map(|c| c.id)
            .collect();
        assert_eq!(archived, vec!["c1".to_string()]);

        let r = edit(&mut db, patch("t1", "arc-2", Some(false))).unwrap();
        assert!(!r.team.archived);
        assert!(r.team.revision > initial + 1);
        assert!(db::archived_teams(&db).unwrap().items.is_empty());
        let listed: Vec<String> = db::channels(&db)
            .unwrap()
            .items
            .into_iter()
            .map(|c| c.id)
            .collect();
        assert!(listed.contains(&"c1".to_string()) && listed.contains(&"c2".to_string()));

        // re-sending the same request id returns the previous result and does not bump again
        let again = edit(&mut db, patch("t1", "arc-2", Some(false))).unwrap();
        assert!(!again.team.archived);
        assert_eq!(again.team.revision, r.team.revision);
        assert_eq!(team_rev(&db, "t1"), r.team.revision);

        // an empty patch (no name / member_ids / archived) is still rejected
        let empty = expect_err(edit(
            &mut db,
            Edit::Patch(
                "t1".into(),
                PatchTeam {
                    request_id: "empty-1".into(),
                    name: None,
                    member_ids: None,
                    archived: None,
                },
            ),
        ));
        assert!(matches!(empty, Error::Invalid));
    }

    #[test]
    fn busy_team_refuses_archive() {
        let mut db = fixture();
        let initial = team_rev(&db, "t1");
        db.execute("UPDATE run SET status='running' WHERE id='r2'", [])
            .unwrap();
        assert!(matches!(
            expect_err(edit(&mut db, patch("t1", "arc-busy", Some(true)))),
            Error::TeamBusy
        ));
        assert_eq!(team_rev(&db, "t1"), initial);
        assert!(db::archived_teams(&db).unwrap().items.is_empty());
        // queued runs count as busy too
        db.execute("UPDATE run SET status='queued' WHERE id='r2'", [])
            .unwrap();
        assert!(matches!(
            expect_err(edit(&mut db, patch("t1", "arc-busy2", Some(true)))),
            Error::TeamBusy
        ));

        // a task being worked on counts as busy too
        db.execute("UPDATE run SET status='completed' WHERE id='r2'", [])
            .unwrap();
        db.execute("UPDATE task SET status='in_progress' WHERE id='k2'", [])
            .unwrap();
        assert!(matches!(
            expect_err(edit(&mut db, patch("t1", "arc-busy3", Some(true)))),
            Error::TeamBusy
        ));
        db.execute("UPDATE task SET status='pending' WHERE id='k2'", [])
            .unwrap();
        assert!(
            edit(&mut db, patch("t1", "arc-busy3", Some(true)))
                .unwrap()
                .team
                .archived
        );
    }

    #[test]
    fn archive_protects_home_preserves_old_patch_hash_and_notifies_every_subscriber() {
        let mut db = fixture();
        let before = db::seq(&db).unwrap();
        assert!(matches!(
            edit(&mut db, patch("home", "home-archive", Some(true))),
            Err(Error::Invalid)
        ));
        assert_eq!(db::seq(&db).unwrap(), before);
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM team WHERE id='home' AND archived=0"
            ),
            1
        );
        let req: PatchTeam =
            serde_json::from_str(r#"{"requestId":"old-patch","name":"A"}"#).unwrap();
        let legacy = br#"{"Patch":["t1",{"requestId":"old-patch","name":"A","memberIds":null}]}"#;
        let cmd = Edit::Patch("t1".into(), req);
        assert_eq!(
            fingerprint("old-patch", &cmd).unwrap(),
            Sha256::digest(legacy).to_vec()
        );
        let mut cursor = before;
        for (key, flag) in [("off", true), ("on", false)] {
            edit(&mut db, patch("t1", key, Some(flag))).unwrap();
            edit(&mut db, patch("t1", key, Some(flag))).unwrap();
            let page = db::events(&db, cursor, 10).unwrap();
            assert_eq!(page.items.len(), 1);
            let e = &page.items[0];
            assert!(matches!(e.kind, EventKind::ChannelsChanged));
            assert!(e.channel_id.is_none() && e.channel_seq.is_none());
            assert_eq!(e.entity_id, "t1");
            assert!(page.seq > cursor);
            cursor = page.seq;
        }
    }

    #[test]
    fn archive_blocks_cross_team_goals_summaries_and_duty_without_charging_a_wake() {
        let mut db = fixture();
        let at = now(&db).unwrap();
        db.execute("UPDATE run SET status='running' WHERE id='r3'", [])
            .unwrap();
        edit(&mut db, patch("t1", "archive", Some(true))).unwrap();
        let before = db::seq(&db).unwrap();
        let tx = db.transaction().unwrap();
        let send = CrossTeamSend {
            run_id: "r3".into(),
            channel_id: "c3".into(),
            partner_id: "p3".into(),
            target_team_id: "t1".into(),
            message: "go".into(),
            to_partner_name: Some("P1".into()),
        };
        assert!(matches!(
            crate::cross_team::send(&tx, &send, at),
            Err(Error::TargetNotFound)
        ));
        assert!(matches!(
            crate::commands::start_summary_tx(
                &tx,
                "c1",
                &StartSummary {
                    request_id: "old".into(),
                    partner_id: "p1".into(),
                    redo: None
                },
                at,
                None
            ),
            Err(Error::Missing)
        ));
        assert!(matches!(
            crate::commands::responder_summary_start_tx(
                &tx,
                "c1",
                &StartResponderSummary {
                    request_id: "rs1".into(),
                    redo: None
                },
                at
            ),
            Err(Error::Missing)
        ));
        assert!(matches!(
            crate::duty::status_tx(
                &tx,
                &DutyStatusReq {
                    team_id: "t1".into()
                },
                at
            )
            .unwrap(),
            crate::duty::DutyOutcome::Refused { status: 404, .. }
        ));
        assert!(matches!(
            crate::duty::triggers_tx(
                &tx,
                &DutyTriggersReq {
                    team_id: "t1".into()
                }
            )
            .unwrap(),
            crate::duty::DutyOutcome::Refused { status: 404, .. }
        ));
        crate::duty::record_event_tx(&tx, "t1", "reset_due", Some("c1"), None, None, "", at)
            .unwrap();
        crate::goal_flow::tick_tx(&tx, "c1", at).unwrap();
        assert_eq!(
            count(
                &tx,
                "SELECT COUNT(*) FROM duty_event WHERE team_id='t1' AND consumed_at IS NULL"
            ),
            0
        );
        assert_eq!(
            count(
                &tx,
                "SELECT COUNT(*) FROM duty_event WHERE team_id='t2' AND consumed_at IS NULL"
            ),
            1
        );
        assert_eq!(
            count(&tx, "SELECT COUNT(*) FROM duty_wake WHERE team_id='t1'"),
            1
        );
        assert_eq!(
            count(
                &tx,
                "SELECT COUNT(*) FROM run WHERE message_id IN ('m1','m2','m3')"
            ),
            2
        );
        assert_eq!(db::seq(&tx).unwrap(), before);
    }

    #[test]
    fn archive_skips_missed_slots_including_run_once_and_other_team_keeps_running() {
        let mut db = fixture();
        let at = now(&db).unwrap();
        db.execute(
            "UPDATE cron_job SET on_missed='run_once',next_run_at=?1,expr='* * * * *'",
            [at - 1],
        )
        .unwrap();
        db.execute(
            "UPDATE duty_state SET wait_until=?1 WHERE team_id='t1'",
            [at + 5000],
        )
        .unwrap();
        edit(&mut db, patch("t1", "off", Some(true))).unwrap();
        let fired = crate::cron::tick(&mut db, at, 5000).unwrap();
        assert_eq!(fired.len(), 1);
        assert_eq!(
            count(&db, "SELECT run_count FROM cron_job WHERE id='cj3'"),
            1
        );
        assert_eq!(
            count(&db, "SELECT run_count FROM cron_job WHERE id='cj1'"),
            0
        );
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM duty_state WHERE team_id='t1' AND wait_until IS NOT NULL"
            ),
            0
        );
        edit(&mut db, patch("t1", "on", Some(false))).unwrap();
        let next = count(&db, "SELECT next_run_at FROM cron_job WHERE id='cj1'");
        assert!(next > at);
        assert!(crate::cron::tick(&mut db, at, 5000).unwrap().is_empty());
        crate::cron::tick(&mut db, next, 5000).unwrap();
        assert_eq!(
            count(&db, "SELECT run_count FROM cron_job WHERE id='cj1'"),
            1
        );
    }

    #[test]
    fn archive_waits_for_unexpired_duty_and_brief_work_only() {
        let mut db = fixture();
        let at = now(&db).unwrap();
        db.execute(
            "UPDATE duty_wake SET started_at=?1 WHERE team_id='t1'",
            [at],
        )
        .unwrap();
        assert!(matches!(
            edit(&mut db, patch("t1", "off", Some(true))),
            Err(Error::TeamBusy)
        ));
        db.execute("UPDATE duty_wake SET ended_at=?1 WHERE team_id='t1'", [at])
            .unwrap();
        db.execute("UPDATE cron_brief SET last_at=?1,claim_id='claim',last_outcome='running' WHERE channel_id='c1'",[at]).unwrap();
        assert!(matches!(
            edit(&mut db, patch("t1", "off", Some(true))),
            Err(Error::TeamBusy)
        ));
        db.execute("UPDATE cron_brief SET last_at=0 WHERE channel_id='c1'", [])
            .unwrap();
        edit(&mut db, patch("t1", "off", Some(true))).unwrap();
    }

    #[test]
    fn delete_checks_revision_and_is_idempotent_per_request_id() {
        let mut db = fixture();
        let before = team_rev(&db, "t1");
        assert!(matches!(
            expect_err(delete(&mut db, "t1", delete_cmd("del-1", before + 7))),
            Error::Revision
        ));
        let initial = team_rev(&db, "t1");
        assert_eq!(initial, before);
        assert_eq!(
            count(&db, "SELECT COUNT(*) FROM channel WHERE team_id='t1'"),
            2
        );
        assert!(matches!(
            expect_err(delete(&mut db, "nope", delete_cmd("del-x", 1))),
            Error::Missing
        ));

        // archive bumps the revision, so the old revision is now stale
        edit(&mut db, patch("t1", "arc-1", Some(true))).unwrap();
        assert_eq!(team_rev(&db, "t1"), initial + 1);
        assert!(matches!(
            expect_err(delete(&mut db, "t1", delete_cmd("del-1", initial))),
            Error::Revision
        ));

        let first = delete(&mut db, "t1", delete_cmd("del-1", initial + 1)).unwrap();
        assert_eq!(first.id, "t1");
        assert_eq!(
            (
                first.channels,
                first.messages,
                first.tasks,
                first.cards,
                first.memories,
                first.members,
                first.overrides,
                first.goals,
                first.cron_jobs
            ),
            (2, 3, 2, 2, 1, 2, 1, 1, 1)
        );

        // same request id, same body -> replay returns the original result
        let again = delete(&mut db, "t1", delete_cmd("del-1", initial + 1)).unwrap();
        assert_eq!(again.id, first.id);
        assert_eq!(again.messages, first.messages);
        assert_eq!(again.tasks, first.tasks);
        assert_eq!(again.cron_jobs, first.cron_jobs);

        // same request id, different body -> rejected as key reuse
        assert!(matches!(
            expect_err(delete(&mut db, "t1", delete_cmd("del-1", initial + 2))),
            Error::KeyReuse
        ));
        // a new request id finds the team gone
        assert!(matches!(
            expect_err(delete(&mut db, "t1", delete_cmd("del-2", 2))),
            Error::Missing
        ));
    }

    #[test]
    fn delete_removes_every_row_of_the_team_and_leaves_the_other_team_alone() {
        let mut db = fixture();

        // put a real file under the team's workspace: deleting the team must not touch it
        let ws = std::env::temp_dir().join(format!(
            "tellurion-s325-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&ws).unwrap();
        let keep = ws.join("notes.txt");
        std::fs::write(&keep, b"keep me").unwrap();
        db.execute(
            "UPDATE team SET workspace_dir=? WHERE id='t1'",
            [ws.to_string_lossy().as_ref()],
        )
        .unwrap();

        let rev = team_rev(&db, "t1");
        let other = team_rev(&db, "t2");
        let out = delete(&mut db, "t1", delete_cmd("del-iso", rev)).unwrap();
        assert_eq!(out.id, "t1");
        assert_eq!(
            (
                out.channels,
                out.messages,
                out.tasks,
                out.cards,
                out.memories,
                out.members,
                out.overrides,
                out.goals,
                out.cron_jobs
            ),
            (2, 3, 2, 2, 1, 2, 1, 1, 1)
        );
        assert!(keep.exists());
        std::fs::remove_dir_all(&ws).ok();

        // nothing of t1 is left behind in any table
        let zero = [
            "SELECT COUNT(*) FROM team WHERE id='t1'",
            "SELECT COUNT(*) FROM channel WHERE team_id='t1'",
            "SELECT COUNT(*) FROM membership WHERE team_id='t1'",
            "SELECT COUNT(*) FROM team_override WHERE team_id='t1'",
            "SELECT COUNT(*) FROM hidden_member WHERE team_id='t1'",
            "SELECT COUNT(*) FROM message WHERE channel_id IN ('c1','c2')",
            "SELECT COUNT(*) FROM recipient WHERE message_id IN ('m1','m2','m3')",
            "SELECT COUNT(*) FROM run WHERE id IN ('r1','r2')",
            "SELECT COUNT(*) FROM run_result WHERE run_id IN ('r1','r2')",
            "SELECT COUNT(*) FROM tool_call WHERE run_id IN ('r1','r2')",
            "SELECT COUNT(*) FROM approval WHERE id='ap1'",
            "SELECT COUNT(*) FROM decision WHERE approval_id='ap1'",
            "SELECT COUNT(*) FROM summary_job WHERE channel_id IN ('c1','c2') OR run_id IN ('r1','r2')",
            "SELECT COUNT(*) FROM task WHERE channel_id IN ('c1','c2')",
            "SELECT COUNT(*) FROM claim WHERE task_id IN ('k1','k2')",
            "SELECT COUNT(*) FROM imported_task WHERE task_id IN ('k1','k2')",
            "SELECT COUNT(*) FROM artifact WHERE task_id IN ('k1','k2')",
            "SELECT COUNT(*) FROM revision WHERE artifact_id='a1'",
            "SELECT COUNT(*) FROM submission WHERE artifact_id='a1'",
            "SELECT COUNT(*) FROM submission_report WHERE channel_id IN ('c1','c2') OR task_id IN ('k1','k2')",
            "SELECT COUNT(*) FROM question WHERE channel_id IN ('c1','c2')",
            "SELECT COUNT(*) FROM imported_card WHERE channel_id IN ('c1','c2')",
            "SELECT COUNT(*) FROM imported_answer WHERE id='ic1'",
            "SELECT COUNT(*) FROM imported_mail WHERE team_id='t1'",
            "SELECT COUNT(*) FROM team_memory WHERE team_id='t1'",
            "SELECT COUNT(*) FROM memory_version WHERE team_id='t1'",
            "SELECT COUNT(*) FROM memory_cutoff WHERE channel_id IN ('c1','c2')",
            "SELECT COUNT(*) FROM cron_job WHERE channel_id IN ('c1','c2')",
            "SELECT COUNT(*) FROM cron_brief WHERE channel_id IN ('c1','c2')",
            "SELECT COUNT(*) FROM cron_receipt WHERE request_id='cr1'",
            "SELECT COUNT(*) FROM team_memory_receipt WHERE request_id='tmr1'",
            "SELECT COUNT(*) FROM file_edit WHERE channel_id IN ('c1','c2')",
            "SELECT COUNT(*) FROM peer_chain WHERE channel_id IN ('c1','c2')",
            "SELECT COUNT(*) FROM peer_dispatch WHERE run_id IN ('r1','r2')",
            "SELECT COUNT(*) FROM peer_send WHERE run_id IN ('r1','r2')",
            "SELECT COUNT(*) FROM cross_team_message WHERE message_id IN ('m1','m2','m3')",
            "SELECT COUNT(*) FROM draft WHERE channel_id IN ('c1','c2')",
            "SELECT COUNT(*) FROM round_summary WHERE channel_id IN ('c1','c2')",
            "SELECT COUNT(*) FROM responder_summary WHERE channel_id IN ('c1','c2')",
            "SELECT COUNT(*) FROM message_attachment WHERE message_id IN ('m1','m2','m3')",
            "SELECT COUNT(*) FROM event WHERE channel_id IN ('c1','c2') OR (channel_id IS NULL AND entity_id='t1' AND seq<=8)",
            "SELECT COUNT(*) FROM activity_snapshot WHERE channel_id IN ('c1','c2') OR seq IN (1,2,3,6)",
            "SELECT COUNT(*) FROM outbox WHERE event_seq IN (1,2,3,6)",
            "SELECT COUNT(*) FROM team_receipt WHERE request_id='evr3'",
            "SELECT COUNT(*) FROM forget_receipt WHERE request_id='evr6'",
            "SELECT COUNT(*) FROM duty_state WHERE team_id='t1'",
            "SELECT COUNT(*) FROM duty_wake WHERE team_id='t1'",
            "SELECT COUNT(*) FROM duty_action WHERE team_id='t1'",
            "SELECT COUNT(*) FROM duty_event WHERE team_id='t1'",
            "SELECT COUNT(*) FROM legacy_map WHERE new_id IN ('t1','c1','c2','m1','m2','m3','k1','k2','ic1','im1')",
            "SELECT COUNT(*) FROM usage_event WHERE id='ue1' AND run_id IS NOT NULL",
        ];
        for sql in zero {
            assert_eq!(count(&db, sql), 0, "{sql}");
        }

        // the other team (t2) is untouched
        let listed: Vec<String> = db::channels(&db)
            .unwrap()
            .items
            .into_iter()
            .map(|c| c.id)
            .collect();
        assert!(!listed.contains(&"c1".to_string()) && !listed.contains(&"c2".to_string()));
        assert!(listed.contains(&"c3".to_string()) && listed.contains(&"c4".to_string()));
        assert_eq!(team_rev(&db, "t2"), other);
        let one = [
            "SELECT COUNT(*) FROM team WHERE id='t2'",
            "SELECT COUNT(*) FROM membership WHERE team_id='t2'",
            "SELECT COUNT(*) FROM team_override WHERE team_id='t2'",
            "SELECT COUNT(*) FROM team_memory WHERE team_id='t2'",
            "SELECT COUNT(*) FROM memory_version WHERE team_id='t2'",
            "SELECT COUNT(*) FROM imported_mail WHERE team_id='t2'",
            "SELECT COUNT(*) FROM recipient WHERE message_id='m5'",
            "SELECT COUNT(*) FROM run WHERE id='r3'",
            "SELECT COUNT(*) FROM run_result WHERE run_id='r3'",
            "SELECT COUNT(*) FROM tool_call WHERE run_id='r3'",
            "SELECT COUNT(*) FROM approval WHERE id='ap3'",
            "SELECT COUNT(*) FROM decision WHERE approval_id='ap3'",
            "SELECT COUNT(*) FROM summary_job WHERE run_id='r3'",
            "SELECT COUNT(*) FROM task WHERE channel_id='c3'",
            "SELECT COUNT(*) FROM claim WHERE task_id='k3'",
            "SELECT COUNT(*) FROM imported_task WHERE task_id='k3'",
            "SELECT COUNT(*) FROM artifact WHERE id='a3'",
            "SELECT COUNT(*) FROM revision WHERE artifact_id='a3'",
            "SELECT COUNT(*) FROM submission WHERE id='sub3'",
            "SELECT COUNT(*) FROM submission_report WHERE channel_id='c3'",
            "SELECT COUNT(*) FROM question WHERE channel_id='c3'",
            "SELECT COUNT(*) FROM imported_card WHERE channel_id='c3'",
            "SELECT COUNT(*) FROM imported_answer WHERE id='ic3'",
            "SELECT COUNT(*) FROM memory_cutoff WHERE channel_id='c3'",
            "SELECT COUNT(*) FROM cron_job WHERE channel_id='c3'",
            "SELECT COUNT(*) FROM cron_brief WHERE channel_id='c3'",
            "SELECT COUNT(*) FROM cron_receipt WHERE request_id='cr3'",
            "SELECT COUNT(*) FROM team_memory_receipt WHERE request_id='tmr3'",
            "SELECT COUNT(*) FROM file_edit WHERE channel_id='c3'",
            "SELECT COUNT(*) FROM peer_chain WHERE channel_id='c3'",
            "SELECT COUNT(*) FROM peer_dispatch WHERE run_id='r3'",
            "SELECT COUNT(*) FROM peer_send WHERE run_id='r3'",
            "SELECT COUNT(*) FROM cross_team_message WHERE message_id='m5'",
            "SELECT COUNT(*) FROM draft WHERE channel_id='c3'",
            "SELECT COUNT(*) FROM round_summary WHERE channel_id='c3'",
            "SELECT COUNT(*) FROM responder_summary WHERE channel_id='c3'",
            "SELECT COUNT(*) FROM message_attachment WHERE message_id='m5'",
            "SELECT COUNT(*) FROM activity_snapshot WHERE seq=4",
            "SELECT COUNT(*) FROM team_receipt WHERE request_id='evr5'",
            "SELECT COUNT(*) FROM forget_receipt WHERE request_id='evr8'",
            "SELECT COUNT(*) FROM partner_receipt WHERE request_id='evr7'",
            "SELECT COUNT(*) FROM duty_state WHERE team_id='t2'",
            "SELECT COUNT(*) FROM duty_wake WHERE team_id='t2'",
            "SELECT COUNT(*) FROM duty_action WHERE team_id='t2'",
            "SELECT COUNT(*) FROM duty_event WHERE team_id='t2'",
            "SELECT COUNT(*) FROM legacy_map WHERE new_id='t2'",
            "SELECT COUNT(*) FROM import_batch WHERE id='ib1'",
            "SELECT COUNT(*) FROM usage_event WHERE id='ue3' AND run_id='r3'",
            "SELECT COUNT(*) FROM attachment WHERE id='at1'",
        ];
        for sql in one {
            assert_eq!(count(&db, sql), 1, "{sql}");
        }
        // usage_event survives the run being removed, with run_id cleared
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM usage_event WHERE id='ue1' AND run_id IS NULL"
            ),
            1
        );
        // partners, assets and the remaining outbox rows are untouched
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM partner WHERE id IN ('p1','p2','p3')"
            ),
            3
        );
        assert_eq!(
            count(&db, "SELECT COUNT(*) FROM asset WHERE id IN ('s1','s3')"),
            2
        );
        assert_eq!(
            count(&db, "SELECT COUNT(*) FROM outbox WHERE event_seq IN (4,5)"),
            2
        );
        // c3 keeps both its messages and all three of t2's events
        assert_eq!(
            count(&db, "SELECT COUNT(*) FROM message WHERE channel_id='c3'"),
            2
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM event WHERE channel_id='c3' OR (channel_id IS NULL AND entity_id='t2')"
            ),
            3
        );
    }

    fn remove_one(db: &mut Connection) -> Result<DeletedTeam> {
        let rev = team_rev(db, "t1");
        delete(db, "t1", delete_cmd("remove-team", rev))
    }

    #[test]
    fn delete_preserves_other_scopes_even_with_shared_ids_and_misleading_body_text() {
        let mut db = fixture();
        db.execute_batch(r#"
            UPDATE legacy_map SET old_id='7:甲%_:a:甲%_:a' WHERE new_id='t1';
            INSERT INTO import_batch(id,source_id,created_at,state) VALUES('ib2','other',1,'done');
            INSERT INTO legacy_map VALUES
              ('ib1','src','partner','7:甲%_:a:slot','p1',1),
              ('ib1','src','partner','7:乙%_:a:slot','p1',1),
              ('ib2','other','partner','7:甲%_:a:slot','p1',1),
              ('ib2','other','message','7:甲%_:a:m','m1',1);
            INSERT INTO team_memory_receipt VALUES
              ('b-text',x'0A','{"teamId":"t2","text":"t1","id":"tm3"}'),
              ('b-unknown',x'0B','{"id":"not-mappable"}'),('bad',x'0C','{');
            INSERT INTO cron_receipt VALUES
              ('b-cron',x'0D','{"channelId":"c3","id":"cj3","text":"c1","name":"cj1"}'),
              ('b-move',x'0E','{"channelId":"c3","id":"cj1"}'),
              ('a-run',x'0F','{"messageId":"m1"}'),
              ('unknown',x'10','{"id":"other"}');
            INSERT INTO event(id,kind,entity_id,partner_id,version,device_id,created_at,request_id,digest)
              VALUES('global','partnersChanged','t1','p1',1,'desktop',9,'global-key',x'ff');
        "#).unwrap();
        remove_one(&mut db).unwrap();
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM legacy_map WHERE source_id='other'"
            ),
            2
        );
        assert_eq!(
            count(&db, "SELECT count(*) FROM legacy_map WHERE kind='partner'"),
            2
        );
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM legacy_map WHERE kind='partner' AND source_id='src' AND old_id='7:甲%_:a:slot'"
            ),
            0
        );
        assert_eq!(
            count(&db, "SELECT count(*) FROM event WHERE id='global'"),
            1
        );
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM team_memory_receipt WHERE request_id IN ('b-text','b-unknown','bad')"
            ),
            3
        );
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM cron_receipt WHERE request_id IN ('b-cron','b-move','unknown')"
            ),
            3
        );
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM cron_receipt WHERE request_id IN ('a-run','cr1')"
            ),
            0
        );
        assert!(matches!(
            check_retired(&db, "cron", "a-run", &[15]),
            Err(Error::TeamDeleted)
        ));
        assert!(matches!(
            check_retired(&db, "memory", "tmr1", &[33]),
            Err(Error::TeamDeleted)
        ));
        assert!(matches!(
            previous(&db, "evr3", &[3]),
            Err(Error::TeamDeleted)
        ));
        assert!(matches!(previous(&db, "evr3", &[4]), Err(Error::KeyReuse)));
        assert_eq!(previous(&db, "evr4", &[4]).unwrap(), Some(4));
    }

    #[test]
    fn delete_preserves_quota_windows_and_running_senders_until_they_end() {
        let mut db = fixture();
        let at = now(&db).unwrap();
        db.execute("UPDATE cross_team_message SET created_at=?1,source_run_id='r3' WHERE target_team_id='t1'",[at]).unwrap();
        db.execute("UPDATE run SET status='running' WHERE id='r3'", [])
            .unwrap();
        db.execute(
            "UPDATE peer_dispatch SET created_at=?1 WHERE run_id='r2'",
            [at],
        )
        .unwrap();
        db.execute("UPDATE duty_wake SET started_at=?1,ended_at=?1", [at])
            .unwrap();
        remove_one(&mut db).unwrap();
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM cross_usage WHERE source_team_id='t2' AND target_team_id='t1'"
            ),
            1
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM peer_usage WHERE from_partner_id='p1' AND to_partner_id='p2'"
            ),
            1
        );
        assert_eq!(count(&db, "SELECT COUNT(*) FROM wake_usage"), 2);
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM cross_team_message WHERE target_team_id='t2' AND source_team_name='Alpha'"
            ),
            1
        );
        prune_retired_counts(&db, at + crate::peer_dispatch::WINDOW_MS + 1).unwrap();
        assert_eq!(count(&db, "SELECT COUNT(*) FROM retired_peer"), 0);
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM retired_cross WHERE source_run_id='r3'"
            ),
            1
        );
        assert_eq!(count(&db, "SELECT COUNT(*) FROM retired_wake"), 1);
        db.execute("UPDATE run SET status='completed' WHERE id='r3'", [])
            .unwrap();
        prune_retired_counts(&db, at + crate::duty::DAY_MS + 1).unwrap();
        assert_eq!(count(&db, "SELECT COUNT(*) FROM retired_cross"), 0);
        assert_eq!(count(&db, "SELECT COUNT(*) FROM retired_wake"), 0);
    }

    #[test]
    fn failed_final_receipt_rolls_back_the_whole_delete_including_cursor_and_tombstones() {
        let mut db = fixture();
        db.execute_batch(
            "CREATE TRIGGER reject_receipt BEFORE INSERT ON team_delete_receipt
            BEGIN SELECT RAISE(ABORT,'simulated failure'); END;",
        )
        .unwrap();
        db.execute(
            "UPDATE peer_dispatch SET created_at=? WHERE run_id='r2'",
            [now(&db).unwrap()],
        )
        .unwrap();
        let head = db::seq(&db).unwrap();
        let rev = team_rev(&db, "t1");
        assert!(matches!(remove_one(&mut db), Err(Error::Storage)));
        assert_eq!(db::seq(&db).unwrap(), head);
        assert_eq!(team_rev(&db, "t1"), rev);
        assert_eq!(count(&db, "SELECT count(*) FROM retired_request"), 0);
        assert_eq!(count(&db, "SELECT count(*) FROM retired_peer"), 0);
        assert_eq!(count(&db, "SELECT count(*) FROM legacy_map"), 8);
        assert_eq!(count(&db, "SELECT count(*) FROM outbox"), 4);
        assert_eq!(count(&db, "SELECT count(*) FROM team_memory_receipt"), 2);
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM usage_event WHERE run_id IS NOT NULL"
            ),
            2
        );
        assert_eq!(
            count(&db, "SELECT count(*) FROM pragma_foreign_key_check"),
            0
        );
        db.execute_batch("DROP TRIGGER reject_receipt").unwrap();
        remove_one(&mut db).unwrap();
        assert_eq!(db::seq(&db).unwrap(), head + 1);
    }

    #[test]
    fn delete_rejects_live_work_but_not_history_or_expired_leases() {
        let mut db = fixture();
        let at = now(&db).unwrap();
        for (set, clear) in [
            (
                "UPDATE run SET status='running' WHERE id='r2'",
                "UPDATE run SET status='completed' WHERE id='r2'",
            ),
            (
                "UPDATE run SET status='queued' WHERE id='r1'",
                "UPDATE run SET status='completed' WHERE id='r1'",
            ),
            (
                "UPDATE task SET status='in_progress' WHERE id='k2'",
                "UPDATE task SET status='pending' WHERE id='k2'",
            ),
            (
                "UPDATE responder_summary SET version=2,active_until=?1+60000 WHERE request_id='rs1'",
                "UPDATE responder_summary SET active_until=1",
            ),
            (
                "UPDATE cron_brief SET claim_id='hold',last_at=?1 WHERE channel_id='c1'",
                "UPDATE cron_brief SET last_at=1",
            ),
            (
                "UPDATE duty_wake SET started_at=?1 WHERE id='w1'",
                "UPDATE duty_wake SET started_at=1",
            ),
        ] {
            db.execute_batch(&set.replace("?1", &at.to_string()))
                .unwrap();
            assert!(matches!(remove_one(&mut db), Err(Error::TeamBusy)), "{set}");
            db.execute_batch(clear).unwrap();
        }
        db.execute_batch(
            "UPDATE task SET status='in_progress',updated_at=10 WHERE id='k2';
            INSERT INTO imported_task VALUES('k2',NULL,'p2','[]',1,10);",
        )
        .unwrap();
        db.execute("UPDATE task SET updated_at=11 WHERE id='k2'", [])
            .unwrap();
        assert!(matches!(remove_one(&mut db), Err(Error::TeamBusy)));
        db.execute("UPDATE task SET updated_at=10 WHERE id='k2'", [])
            .unwrap();
        remove_one(&mut db).unwrap();
    }
}
