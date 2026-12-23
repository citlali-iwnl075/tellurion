use super::{fingerprint, team_busy};
use crate::{
    Error, Result,
    commands::Change,
    dispatch::now,
    wire::{DeleteTeam, DeletedTeam},
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};

/// Do not recreate a team, its initial run or an item in a newly imported
/// incarnation when the client retries an old request after a lost reply.
pub(crate) fn check_retired(db: &Connection, scope: &str, key: &str, hash: &[u8]) -> Result<()> {
    let digest: Option<Vec<u8>> = db
        .query_row(
            "SELECT digest FROM retired_request WHERE scope=? AND request_id=?",
            params![scope, key],
            |r| r.get(0),
        )
        .optional()?;
    match digest {
        Some(d) if d == hash => Err(Error::TeamDeleted),
        Some(_) => Err(Error::KeyReuse),
        None => Ok(()),
    }
}

pub(crate) fn prune_retired_counts(db: &Connection, at: i64) -> Result<()> {
    // A sender's per-run cap has no expiry until that run is finished.
    db.execute(
        "DELETE FROM retired_cross WHERE created_at<=? AND NOT EXISTS(
        SELECT 1 FROM run WHERE id=retired_cross.source_run_id AND status IN ('queued','running'))",
        [at.saturating_sub(crate::cross_team::WINDOW_MS)],
    )?;
    db.execute(
        "DELETE FROM retired_peer WHERE created_at<=?",
        [at.saturating_sub(crate::peer_dispatch::WINDOW_MS)],
    )?;
    db.execute(
        "DELETE FROM retired_wake WHERE started_at<=?",
        [at.saturating_sub(crate::duty::DAY_MS)],
    )?;
    Ok(())
}

fn keep_counts(tx: &Transaction<'_>, team: &str, at: i64) -> Result<()> {
    prune_retired_counts(tx, at)?;
    tx.execute(
        "INSERT INTO retired_cross SELECT x.source_run_id,x.source_team_id,x.target_team_id,x.created_at
         FROM cross_team_message x JOIN message m ON m.id=x.message_id JOIN channel c ON c.id=m.channel_id
         WHERE c.team_id=?1 AND (x.created_at>?2 OR EXISTS(
           SELECT 1 FROM run r WHERE r.id=x.source_run_id AND r.status IN ('queued','running')))",
        params![team,at.saturating_sub(crate::cross_team::WINDOW_MS)])?;
    tx.execute(
        &format!("INSERT INTO retired_peer SELECT from_partner_id,to_partner_id,created_at FROM peer_dispatch
         WHERE kind='dispatch' AND created_at>?2 AND (run_id IN ({TEAM_RUNS}) OR message_id IN ({TEAM_MESSAGES}))"),
        params![team,at.saturating_sub(crate::peer_dispatch::WINDOW_MS)])?;
    tx.execute("INSERT INTO retired_wake SELECT started_at FROM duty_wake WHERE team_id=? AND started_at>?",
        params![team,at.saturating_sub(crate::duty::DAY_MS)])?;
    Ok(())
}

// Transfer::source_key encodes a byte count, then the old team id twice
// for the team row. Never use LIKE (ids may contain %, _, : or Unicode).
fn legacy_scope(key: &str) -> Option<&str> {
    let (len, tail) = key.split_once(':')?;
    let len = len.parse::<usize>().ok()?;
    let old = tail.get(..len)?;
    if old.is_empty() || tail.get(len..)?.strip_prefix(':')? != old {
        return None;
    }
    key.get(..key.len() - len)
}

fn clear_legacy(tx: &Transaction<'_>, team: &str) -> Result<()> {
    // A partner id can be shared by several teams (even in the same batch).
    let origins = {
        let mut stmt =
            tx.prepare("SELECT source_id,old_id FROM legacy_map WHERE kind='team' AND new_id=?")?;
        stmt.query_map([team], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for (source, key) in origins {
        if let Some(prefix) = legacy_scope(&key) {
            tx.execute(
                "DELETE FROM legacy_map WHERE source_id=?1 AND instr(old_id,?2)=1
                AND kind IN ('team','channel','direct','partner','message','task','mail','card')",
                params![source, prefix],
            )?;
        } else {
            // Unscoped legacy rows have no reliable partner key. Limit the
            // fallback to the same source and an independently owned entity.
            tx.execute(
                &format!("DELETE FROM legacy_map WHERE source_id=?2 AND (
                    (kind='team' AND new_id=?1)
                    OR (kind IN ('channel','direct') AND new_id IN ({TEAM_CHANNELS}))
                    OR (kind='message' AND new_id IN ({TEAM_MESSAGES}))
                    OR (kind='task' AND new_id IN ({TEAM_TASKS}))
                    OR (kind='mail' AND new_id IN (SELECT id FROM imported_mail WHERE team_id=?1))
                    OR (kind='card' AND new_id IN (SELECT id FROM imported_card WHERE channel_id IN ({TEAM_CHANNELS}))))"),
                params![team,source],
            )?;
        }
    }
    Ok(())
}

// Only structured ownership fields count. Text, titles and arbitrary nested
// strings never identify a team. Preserve malformed or unresolvable receipts.
// Run this before deleting the entities needed to prove ownership.
fn retire_receipts(tx: &Transaction<'_>, team: &str) -> Result<()> {
    for (table, scope, owned) in [
        ("team_memory_receipt", "memory", String::from(
            "CASE WHEN json_type(body,'$.teamId') IS NOT NULL THEN json_extract(body,'$.teamId')=?1
                  ELSE json_extract(body,'$.id') IN (SELECT id FROM team_memory WHERE team_id=?1) END")),
        ("cron_receipt", "cron", format!(
            "CASE WHEN json_type(body,'$.channelId') IS NOT NULL THEN json_extract(body,'$.channelId') IN ({TEAM_CHANNELS})
                  WHEN json_type(body,'$.messageId') IS NOT NULL THEN json_extract(body,'$.messageId') IN ({TEAM_MESSAGES})
                  ELSE coalesce(json_extract(body,'$.jobId'),json_extract(body,'$.id')) IN
                       (SELECT id FROM cron_job WHERE channel_id IN ({TEAM_CHANNELS})) END"))
    ] {
        tx.execute(&format!("INSERT INTO retired_request SELECT ?2,request_id,digest FROM {table}
            WHERE CASE WHEN json_valid(body) THEN {owned} END"), params![team, scope])?;
        tx.execute(
            &format!("DELETE FROM {table} WHERE CASE WHEN json_valid(body) THEN {owned} END"),
            [team],
        )?;
    }
    Ok(())
}

const TEAM_CHANNELS: &str = "SELECT id FROM channel WHERE team_id=?1";
const TEAM_MESSAGES: &str =
    "SELECT m.id FROM message m JOIN channel c ON c.id=m.channel_id WHERE c.team_id=?1";
const TEAM_TASKS: &str =
    "SELECT t.id FROM task t JOIN channel c ON c.id=t.channel_id WHERE c.team_id=?1";
const TEAM_RUNS: &str = "SELECT r.id FROM run r JOIN message m ON m.id=r.message_id JOIN channel c ON c.id=m.channel_id WHERE c.team_id=?1";
const TEAM_EVENTS: &str = "channel_id IN (SELECT id FROM channel WHERE team_id=?1) OR
    (channel_id IS NULL AND kind IN ('channelsChanged','overrideChanged','memoryCleared') AND entity_id=?1)";

pub fn delete(db: &mut Connection, id: &str, cmd: DeleteTeam) -> Result<DeletedTeam> {
    if id == "home" {
        return Err(Error::Invalid);
    }
    let key = cmd.request_id.as_str();
    // The team id is part of the digest so a request id cannot be replayed against another team.
    let hash = fingerprint(key, &(id, &cmd))?;
    let tx = db.transaction()?;
    // A retried DELETE must get the original answer even though the team and its
    // events are already gone: the receipt lives in its own table with no event FK.
    if let Some((stored, body)) = tx
        .query_row(
            "SELECT digest,body FROM team_delete_receipt WHERE request_id=?",
            [key],
            |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()?
    {
        if stored != hash {
            return Err(Error::KeyReuse);
        }
        return serde_json::from_str(&body).map_err(|_| Error::Storage);
    }
    // DELETE and team creation share the event request namespace.
    if super::previous(&tx, key, &hash)?.is_some() {
        return Err(Error::KeyReuse);
    }
    let revision: i64 = tx
        .query_row("SELECT revision FROM team WHERE id=?", [id], |r| r.get(0))
        .optional()?
        .ok_or(Error::Missing)?;
    if revision != cmd.expected_revision {
        return Err(Error::Revision);
    }
    let at = now(&tx)?;
    if team_busy(&tx, id, at)? {
        return Err(Error::TeamBusy);
    }
    let out = delete_tx(&tx, id, at)?;
    // AUTOINCREMENT cannot reuse the previous head, even if all events
    // belonged to this team. Reconnecting from the old cursor stays valid.
    Change::TeamList(id).append(&tx, at, None)?;
    tx.execute(
        "INSERT INTO team_delete_receipt(request_id,digest,team_id,revision,body) VALUES(?,?,?,?,?)",
        params![
            key,
            hash,
            id,
            revision,
            serde_json::to_string(&out).map_err(|_| Error::Storage)?
        ],
    )?;
    tx.commit()?;
    Ok(out)
}

fn delete_tx(tx: &Transaction<'_>, team: &str, at: i64) -> Result<DeletedTeam> {
    let (channel_id, incarnation): (Option<String>, Option<i64>) = tx.query_row(
        "SELECT (SELECT id FROM channel WHERE team_id=?1 AND kind='team'),
                (SELECT MAX(revision) FROM team_delete_receipt WHERE team_id=?1)",
        [team],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let goals: i64 = tx.query_row(
        "SELECT COUNT(*) FROM channel WHERE team_id=?1 AND goal_title IS NOT NULL AND trim(goal_title)<>''",
        [team],
        |r| r.get(0),
    )?;

    // 1. Resolve ownership while every entity is still present.
    clear_legacy(tx, team)?;
    retire_receipts(tx, team)?;
    keep_counts(tx, team, at)?;

    // 2. Task -> artifact -> revision -> submission graph.
    tx.execute(
        &format!(
            "DELETE FROM submission WHERE artifact_id IN (SELECT a.id FROM artifact a WHERE a.task_id IN ({TEAM_TASKS}))"
        ),
        [team],
    )?;
    tx.execute(
        &format!(
            "DELETE FROM revision WHERE artifact_id IN (SELECT a.id FROM artifact a WHERE a.task_id IN ({TEAM_TASKS}))"
        ),
        [team],
    )?;
    tx.execute(
        &format!("DELETE FROM artifact WHERE task_id IN ({TEAM_TASKS})"),
        [team],
    )?;
    tx.execute(
        &format!(
            "DELETE FROM submission_report WHERE channel_id IN ({TEAM_CHANNELS}) OR task_id IN ({TEAM_TASKS})"
        ),
        [team],
    )?;
    tx.execute(
        &format!("DELETE FROM claim WHERE task_id IN ({TEAM_TASKS})"),
        [team],
    )?;
    tx.execute(
        &format!("DELETE FROM imported_task WHERE task_id IN ({TEAM_TASKS})"),
        [team],
    )?;

    // 3. Run graph (tool calls -> approvals -> decisions, summaries, peer sends).
    tx.execute(
        &format!(
            "DELETE FROM decision WHERE approval_id IN (SELECT a.id FROM approval a JOIN tool_call tc ON tc.id=a.call_id WHERE tc.run_id IN ({TEAM_RUNS}))"
        ),
        [team],
    )?;
    tx.execute(
        &format!(
            "DELETE FROM approval WHERE call_id IN (SELECT tc.id FROM tool_call tc WHERE tc.run_id IN ({TEAM_RUNS}))"
        ),
        [team],
    )?;
    tx.execute(
        &format!("DELETE FROM tool_call WHERE run_id IN ({TEAM_RUNS})"),
        [team],
    )?;
    tx.execute(
        &format!(
            "DELETE FROM summary_job WHERE channel_id IN ({TEAM_CHANNELS}) OR run_id IN ({TEAM_RUNS})"
        ),
        [team],
    )?;
    tx.execute(
        &format!(
            "DELETE FROM peer_dispatch WHERE run_id IN ({TEAM_RUNS}) OR message_id IN ({TEAM_MESSAGES})"
        ),
        [team],
    )?;
    tx.execute(
        &format!(
            "DELETE FROM peer_send WHERE run_id IN ({TEAM_RUNS}) OR message_id IN ({TEAM_MESSAGES})"
        ),
        [team],
    )?;
    // Cost records are kept (see 033's note); only the link to the removed run is cut.
    tx.execute(
        &format!("UPDATE usage_event SET run_id=NULL WHERE run_id IN ({TEAM_RUNS})"),
        [team],
    )?;
    tx.execute(
        &format!(
            "DELETE FROM run_result WHERE run_id IN ({TEAM_RUNS}) OR reply_id IN ({TEAM_MESSAGES})"
        ),
        [team],
    )?;
    tx.execute(
        &format!("DELETE FROM run WHERE message_id IN ({TEAM_MESSAGES})"),
        [team],
    )?;

    // 4. Messages (children first; recipient is referenced by run, already deleted).
    tx.execute(
        &format!("DELETE FROM recipient WHERE message_id IN ({TEAM_MESSAGES})"),
        [team],
    )?;
    tx.execute(
        &format!("DELETE FROM message_attachment WHERE message_id IN ({TEAM_MESSAGES})"),
        [team],
    )?;
    tx.execute(
        &format!("DELETE FROM cross_team_message WHERE message_id IN ({TEAM_MESSAGES})"),
        [team],
    )?;
    let messages = tx.execute(
        &format!("DELETE FROM message WHERE channel_id IN ({TEAM_CHANNELS})"),
        [team],
    )?;

    // 5. Tasks and the remaining channel-scoped rows.
    let tasks = tx.execute(
        &format!("DELETE FROM task WHERE channel_id IN ({TEAM_CHANNELS})"),
        [team],
    )?;
    let question_rows = tx.execute(
        &format!("DELETE FROM question WHERE channel_id IN ({TEAM_CHANNELS})"),
        [team],
    )?;
    tx.execute(
        &format!("DELETE FROM round_summary WHERE channel_id IN ({TEAM_CHANNELS})"),
        [team],
    )?;
    tx.execute(
        &format!("DELETE FROM responder_summary WHERE channel_id IN ({TEAM_CHANNELS})"),
        [team],
    )?;
    tx.execute(
        &format!("DELETE FROM draft WHERE channel_id IN ({TEAM_CHANNELS})"),
        [team],
    )?;
    tx.execute(
        &format!("DELETE FROM file_edit WHERE channel_id IN ({TEAM_CHANNELS})"),
        [team],
    )?;
    tx.execute(
        &format!("DELETE FROM peer_chain WHERE channel_id IN ({TEAM_CHANNELS})"),
        [team],
    )?;
    tx.execute(
        &format!("DELETE FROM memory_cutoff WHERE channel_id IN ({TEAM_CHANNELS})"),
        [team],
    )?;
    tx.execute(
        &format!(
            "DELETE FROM imported_answer WHERE id IN (SELECT id FROM imported_card WHERE channel_id IN ({TEAM_CHANNELS}))"
        ),
        [team],
    )?;
    let imported_cards = tx.execute(
        &format!("DELETE FROM imported_card WHERE channel_id IN ({TEAM_CHANNELS})"),
        [team],
    )?;
    tx.execute(
        &format!("DELETE FROM cron_brief WHERE channel_id IN ({TEAM_CHANNELS})"),
        [team],
    )?;
    let cron_jobs = tx.execute(
        &format!("DELETE FROM cron_job WHERE channel_id IN ({TEAM_CHANNELS})"),
        [team],
    )?;

    // 6. Restrict global events to team-scoped kinds. A partner or quota
    // event with an identical entity id has no relationship to this team.
    let seqs = format!("SELECT seq FROM event WHERE {TEAM_EVENTS}");
    tx.execute(
        &format!(
            "DELETE FROM activity_snapshot WHERE channel_id IN ({TEAM_CHANNELS}) OR seq IN ({seqs})"
        ),
        [team],
    )?;
    tx.execute(
        &format!("DELETE FROM outbox WHERE event_seq IN ({seqs})"),
        [team],
    )?;
    tx.execute(
        &format!(
            "INSERT INTO retired_request SELECT 'event',request_id,digest FROM event
        WHERE request_id IS NOT NULL AND ({TEAM_EVENTS})"
        ),
        [team],
    )?;
    for table in ["team_receipt", "forget_receipt", "partner_receipt"] {
        tx.execute(&format!("DELETE FROM {table} WHERE request_id IN (SELECT request_id FROM event WHERE {TEAM_EVENTS})"), [team])?;
    }
    tx.execute(&format!("DELETE FROM event WHERE {TEAM_EVENTS}"), [team])?;

    // 7. Channels (after every channel child), then the team's own rows and memberships.
    let channels = tx.execute("DELETE FROM channel WHERE team_id=?1", [team])?;
    tx.execute("DELETE FROM imported_mail WHERE team_id=?1", [team])?;
    let memories = tx.execute("DELETE FROM team_memory WHERE team_id=?1", [team])?;
    tx.execute("DELETE FROM memory_version WHERE team_id=?1", [team])?;
    tx.execute("DELETE FROM duty_event WHERE team_id=?1", [team])?;
    tx.execute("DELETE FROM duty_action WHERE team_id=?1", [team])?;
    tx.execute("DELETE FROM duty_wake WHERE team_id=?1", [team])?;
    tx.execute("DELETE FROM duty_state WHERE team_id=?1", [team])?;
    tx.execute("DELETE FROM hidden_member WHERE team_id=?1", [team])?;
    let overrides = tx.execute("DELETE FROM team_override WHERE team_id=?1", [team])?;
    let members = tx.execute("DELETE FROM membership WHERE team_id=?1", [team])?;
    let removed = tx.execute("DELETE FROM team WHERE id=?1", [team])?;
    if removed != 1 {
        return Err(Error::Storage);
    }

    Ok(DeletedTeam {
        id: team.to_string(),
        channel_id,
        incarnation,
        channels: channels as i64,
        messages: messages as i64,
        tasks: tasks as i64,
        cards: (question_rows + imported_cards) as i64,
        memories: memories as i64,
        members: members as i64,
        overrides: overrides as i64,
        goals,
        cron_jobs: cron_jobs as i64,
    })
}
