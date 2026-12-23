//! Independent per-channel, per-partner queues. An adapter may publish display-safe step labels and
//! elapsed seconds, never raw model reasoning, tool arguments or credentials.
use crate::{
    Error, Result,
    commands::Change,
    wire::{ActivityPhase, DirectActivity, QueuedInterruption, QueuedRun, RunSteps},
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use uuid::Uuid;

/// Per-lane queue order shared by head selection, `dispatch::claim`, and
/// `DirectActivity.queue`: promoted runs first, then original insertion order.
pub(crate) const QUEUE_ORDER: &str = "r.priority DESC, m.rowid, r.rowid";

pub fn read(db: &Connection, seq: i64) -> rusqlite::Result<DirectActivity> {
    let body: String = db.query_row(
        "SELECT body FROM activity_snapshot WHERE seq=?",
        [seq],
        |r| r.get(0),
    )?;
    serde_json::from_str(&body).map_err(|_| rusqlite::Error::InvalidQuery)
}

// Desktop only. Project a bounded page instead of returning messages, step text or tool data.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthEvent {
    seq: i64,
    at: i64,
    channel_id: String,
    partner_id: String,
    run_id: String,
    phase: ActivityPhase,
    evidence: &'static str,
}

#[derive(serde::Serialize)]
pub struct HealthPage {
    events: Vec<HealthEvent>,
    running: Vec<String>,
}

pub fn health(db: &Connection, after: i64) -> Result<HealthPage> {
    if after < 0 || after > crate::db::seq(db)? {
        return Err(Error::Cursor);
    }
    // Seed from recent history without announcing old jobs. Subsequent pages
    // run forwards, even when a burst of updates exceeds a single page.
    let sql = if after == 0 {
        "SELECT seq FROM activity_snapshot WHERE seq>? ORDER BY seq DESC LIMIT 256"
    } else {
        "SELECT seq FROM activity_snapshot WHERE seq>? ORDER BY seq LIMIT 256"
    };
    let mut stmt = db.prepare_cached(sql)?;
    let mut times = db.prepare_cached("SELECT created_at FROM event WHERE seq=?")?;
    let mut items = Vec::new();
    for seq in stmt.query_map([after], |r| r.get::<_, i64>(0))? {
        let seq = seq?;
        let lane = read(db, seq)?;
        let evidence = match lane.steps.last().map(String::as_str) {
            Some("provider.reply") => "reply",
            Some("provider.signedOut") => "login",
            Some("interrupted.connection" | "interrupted.restart") => "disconnected",
            _ => "none",
        };
        items.push(HealthEvent {
            seq,
            at: times.query_row([seq], |r| r.get(0))?,
            channel_id: lane.channel_id,
            partner_id: lane.partner_id,
            run_id: lane.run_id.ok_or(Error::Storage)?,
            phase: lane.phase,
            evidence,
        });
    }
    if after == 0 {
        items.reverse();
    }
    // A partner may be running in another channel, outside the replay page.
    let running = db
        .prepare_cached("SELECT DISTINCT partner_id FROM run WHERE status='running'")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    Ok(HealthPage { events: items, running })
}

pub fn snapshot(db: &Connection, c: &str) -> Result<DirectActivity> {
    let p: String = db
        .query_row(
            "SELECT partner_id FROM channel WHERE id=? AND kind='direct'",
            [c],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Error::Missing)?;
    lane(db, c, &p)
}

pub fn lane(db: &Connection, c: &str, p: &str) -> Result<DirectActivity> {
    let last: Option<i64> = db.query_row(
        "SELECT max(seq) FROM event WHERE channel_id=? AND partner_id=? AND kind='activityChanged'",
        [c, p],
        |r| r.get(0),
    )?;
    if let Some(seq) = last {
        return Ok(read(db, seq)?);
    }
    Ok(DirectActivity {
        channel_id: c.into(),
        partner_id: p.into(),
        seq: 0,
        run_id: None,
        message_id: None,
        phase: ActivityPhase::Idle,
        queued: 0,
        busy_since: None,
        thinking_seconds: 0,
        steps: vec![],
        queue: vec![],
        interruptions: vec![],
    })
}

pub(crate) fn publish(tx: &Transaction<'_>, mut state: DirectActivity, now: i64) -> Result<()> {
    let c = &state.channel_id;
    state.queue = tx
        .prepare(&format!(
            "SELECT r.id,m.id,m.channel_seq FROM run r JOIN message m ON m.id=r.message_id
            WHERE m.channel_id=? AND r.partner_id=? AND r.status='queued' ORDER BY {QUEUE_ORDER}"
        ))?
        .query_map(params![c, state.partner_id], |r| {
            Ok(QueuedRun {
                run_id: r.get(0)?,
                message_id: r.get(1)?,
                channel_seq: r.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    state.queued = state.queue.len() as i64;
    // A retry may use a different run id for the same message. Never match by text.
    state.interruptions.retain(|item| {
        !state
            .queue
            .iter()
            .any(|q| q.message_id == item.message_id || q.run_id == item.run_id)
            && !(matches!(
                state.phase,
                ActivityPhase::Running | ActivityPhase::Completed
            ) && (state.message_id.as_ref() == Some(&item.message_id)
                || state.run_id.as_ref() == Some(&item.run_id)))
    });
    let run = state.run_id.as_deref().ok_or(Error::Invalid)?;
    state.seq = Change::Activity(c, &state.partner_id, run).append(tx, now, None)?;
    tx.execute(
        "INSERT INTO activity_snapshot VALUES(?,?,?)",
        params![
            state.seq,
            c,
            serde_json::to_string(&state).map_err(|_| Error::Storage)?
        ],
    )?;
    Ok(())
}

pub fn route(
    tx: &Transaction<'_>,
    c: &str,
    message: &str,
    ids: Option<&[String]>,
    now: i64,
) -> Result<()> {
    let direct: Option<String> =
        tx.query_row("SELECT partner_id FROM channel WHERE id=?", [c], |r| {
            r.get(0)
        })?;
    if let Some(p) = direct {
        if ids.is_some() {
            return Err(Error::Invalid);
        }
        return enqueue(tx, c, message, &p, now).map(|_| ());
    }
    // Legacy clients that didn't explicitly address anyone only save history.
    let Some(ids) = ids else { return Ok(()) };
    if ids.is_empty() || ids.len() > crate::peer_dispatch::MAX_CHAIN_ROUNDS as usize {
        return Err(Error::Invalid);
    }
    for (i, p) in ids.iter().enumerate() {
        if ids[..i].contains(p) {
            return Err(Error::Invalid);
        }
        enqueue(tx, c, message, p, now)?;
    }
    Ok(())
}

pub(crate) fn record_recipient(
    tx: &Transaction<'_>,
    c: &str,
    message: &str,
    p: &str,
) -> Result<()> {
    let added = tx.execute(
        "INSERT INTO recipient SELECT ?,a.partner_id FROM live_channel c
         JOIN active_member a ON c.team_id=a.team_id WHERE c.id=? AND a.partner_id=?",
        params![message, c, p],
    )?;
    if added != 1 {
        return Err(Error::Missing);
    }
    Ok(())
}

// S223: returns the id of the run that was created for `p` (peer dispatch records it in
// `peer_dispatch`).
pub(crate) fn enqueue(
    tx: &Transaction<'_>,
    c: &str,
    message: &str,
    p: &str,
    now: i64,
) -> Result<String> {
    record_recipient(tx, c, message, p)?;
    let mut state = lane(tx, c, p)?;
    // The desktop's "continue" posts a new message explicitly replying to
    // the interrupted one. Only remove that entry on the addressed lane.
    if !state.interruptions.is_empty() {
        let reply: Option<String> = tx.query_row(
            "SELECT CASE WHEN author_id='owner' THEN reply_to END FROM message WHERE id=? AND channel_id=?",
            params![message, c],
            |r| r.get(0),
        )?;
        if let Some(target) = reply {
            state.interruptions.retain(|item| item.message_id != target);
        }
    }
    let run = Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO run(id,message_id,partner_id,device_id,status,model,effort)
 SELECT ?1,?2,p.id,'desktop','queued',coalesce(o.model,p.model),coalesce(o.effort,p.effort)
 FROM channel c JOIN partner p ON p.id=?4 LEFT JOIN team_override o
 ON o.team_id=c.team_id AND o.partner_id=p.id WHERE c.id=?3",
        params![run, message, c, p],
    )?;
    if state.busy_since.is_none() && !matches!(state.phase, ActivityPhase::Queued) {
        // A previous run may just have finished with another message already waiting.
        let (first, source) = head(tx, c, p)?;
        state.phase = ActivityPhase::Queued;
        state.run_id = Some(first);
        state.message_id = Some(source);
        state.thinking_seconds = 0;
        state.steps.clear();
    }
    publish(tx, state, now)?;
    Ok(run)
}

pub(crate) fn head(db: &Connection, c: &str, p: &str) -> Result<(String, String)> {
    db.query_row(
        &format!(
            "SELECT r.id,m.id FROM run r JOIN message m ON m.id=r.message_id
            WHERE m.channel_id=? AND r.partner_id=? AND r.status='queued' ORDER BY {QUEUE_ORDER} LIMIT 1"
        ),
        [c, p],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()?
    .ok_or(Error::Missing)
}

// Only service-side adapters can advance a run. Call inside the same write transaction as
// the corresponding tool or reply, then wake the event stream after commit.
pub(crate) fn advance(
    tx: &Transaction<'_>,
    id: &str,
    phase: ActivityPhase,
    seconds: i64,
    steps: Vec<String>,
    now: i64,
) -> Result<()> {
    let (c, message, status,p): (String, String, String,String) = tx
        .query_row(
            "SELECT m.channel_id,m.id,r.status,r.partner_id FROM run r JOIN message m ON m.id=r.message_id
        WHERE r.id=?",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?,r.get(3)?)),
        )
        .optional()?
        .ok_or(Error::Missing)?;
    let mut state = lane(tx, &c, &p)?;
    if !(0..=crate::db::MAX_SAFE).contains(&seconds)
        || steps.len() > 64
        || steps
            .iter()
            .any(|s| s.len() > 256 || s.contains(char::is_control))
    {
        return Err(Error::Invalid);
    }
    let same = state.run_id.as_deref() == Some(id);
    // Only a terminal connection reason may displace the 64th progress
    // label. All other updates must append to the complete stored prefix.
    let keep = if matches!(phase, ActivityPhase::Interrupted)
        && steps.last().is_some_and(|s| s == "interrupted.connection")
    {
        state.steps.len().min(63)
    } else {
        state.steps.len()
    };
    if status == "queued" && matches!(phase, ActivityPhase::Running) {
        let (first, _) = head(tx, &c, &p)?;
        if first != id || state.busy_since.is_some() {
            return Err(Error::Revision);
        }
        state.busy_since = Some(now);
    } else if status != "running"
        || !same
        || seconds < state.thinking_seconds
        || !steps.starts_with(&state.steps[..keep])
    {
        return Err(Error::Revision);
    }
    let status = match phase {
        ActivityPhase::Running => "running",
        ActivityPhase::Completed => "completed",
        ActivityPhase::Failed => "failed",
        ActivityPhase::Interrupted => "interrupted",
        _ => return Err(Error::Invalid),
    };
    if status != "running" {
        state.busy_since = None;
    }
    tx.execute("UPDATE run SET status=? WHERE id=?", [status, id])?;
    state.phase = phase;
    state.run_id = Some(id.into());
    state.message_id = Some(message);
    state.thinking_seconds = seconds;
    state.steps = steps;
    publish(tx, state, now)
}

pub(crate) const USER: &str = "interrupted.user";
pub(crate) const TEAM: &str = "interrupted.team";
pub(crate) const CHAIN: &str = "interrupted.chain";
pub(crate) const RESTART: &str = "interrupted.restart";
pub(crate) const REMOVED: &str = "interrupted.removed";

pub(crate) fn mark_interrupted(state: &mut DirectActivity, reason: &str) {
    state.phase = ActivityPhase::Interrupted;
    state.busy_since = None;
    state.steps.truncate(63);
    state.steps.push(reason.to_owned());
}

/// Server stops use only the stored progress. An adapter cannot replace a
/// progress step through this path, even when all 64 slots are occupied.
pub(crate) fn stop_running(
    tx: &Transaction<'_>,
    mut state: DirectActivity,
    id: &str,
    reason: &str,
    now: i64,
) -> Result<()> {
    if state.run_id.as_deref() != Some(id)
        || !matches!(state.phase, ActivityPhase::Running)
        || tx.execute(
            "UPDATE run SET status='interrupted' WHERE id=? AND status='running'",
            [id],
        )? != 1
    {
        return Err(Error::Revision);
    }
    if let Some(start) = state.busy_since {
        state.thinking_seconds = state.thinking_seconds.max((now - start) / 1000);
    }
    mark_interrupted(&mut state, reason);
    // Resuming the queue will replace this head before the UI can offer
    // to continue it. Keep its identity just like a stopped queued run.
    if reason == RESTART && state.queued > 0 {
        if let Some(message) = state.message_id.clone() {
            remember_interruption(&mut state, id, &message, reason);
        }
    }
    publish(tx, state, now)
}

/// A queued run behind a live head has no activity of its own. Keep a small
/// history on the lane without replacing or aborting the current head.
pub(crate) fn record_queued_stop(
    state: &mut DirectActivity,
    run: &str,
    message: &str,
    reason: &str,
) {
    if state.run_id.is_none() || state.run_id.as_deref() == Some(run) {
        state.run_id = Some(run.to_owned());
        state.message_id = Some(message.to_owned());
        state.thinking_seconds = 0;
        state.steps.clear();
        mark_interrupted(state, reason);
    } else {
        remember_interruption(state, run, message, reason);
    }
}

fn remember_interruption(state: &mut DirectActivity, run: &str, message: &str, reason: &str) {
    state.interruptions.retain(|item| item.run_id != run);
    state.interruptions.push(QueuedInterruption {
        run_id: run.to_owned(),
        message_id: message.to_owned(),
        steps: vec![reason.to_owned()],
    });
    let excess = state.interruptions.len().saturating_sub(5);
    state.interruptions.drain(..excess);
}

pub fn recover(db: &mut Connection) -> Result<()> {
    let tx = db.transaction()?;
    let now = tx.query_row(
        "SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)",
        [],
        |r| r.get(0),
    )?;
    let interrupted = tx
        .prepare(
            "SELECT m.channel_id,r.id,r.partner_id FROM run r JOIN message m ON m.id=r.message_id
        JOIN channel c ON c.id=m.channel_id WHERE r.status='running' ",
        )?
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (channel, id, p) in interrupted {
        let last = lane(&tx, &channel, &p)?;
        stop_running(&tx, last, &id, RESTART, now)?;
        tx.execute(
            "UPDATE summary_job SET outcome='interrupted',
                    failure_reason=CASE WHEN failure_reason='' THEN 'interrupted' ELSE failure_reason END
             WHERE run_id=? AND outcome=''",
            [&id],
        )?;
        // S223 (§2 point 5): a recovered dispatch run gets the same notice + wake as a failure.
        crate::peer_dispatch::on_recovered_run_tx(&tx, &channel, &id, &p, now)?;
        crate::goal_flow::hold_after_restart(&tx, &id, &channel, now)?;
    }
    tx.commit()?;
    Ok(())
}

/// Parses the comma-separated `replyIds` query parameter: each id is non-empty, at most 64
/// UTF-8 bytes, without whitespace or control characters; duplicates are dropped and the
/// resulting list must hold 1..=100 ids.
pub fn reply_ids(raw: &str) -> Result<Vec<String>> {
    if raw.is_empty() || raw.len() > 100 * 65 {
        return Err(Error::Invalid);
    }
    let mut ids: Vec<String> = Vec::new();
    for part in raw.split(',') {
        if part.is_empty()
            || part.len() > 64
            || part.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err(Error::Invalid);
        }
        if !ids.iter().any(|id| id == part) {
            ids.push(part.to_string());
        }
    }
    if ids.is_empty() || ids.len() > 100 {
        return Err(Error::Invalid);
    }
    Ok(ids)
}

fn fallback_seconds(started_at: Option<i64>, completed_at: i64) -> i64 {
    started_at
        .map(|s| ((completed_at - s).max(0) / 1000).min(crate::db::MAX_SAFE))
        .unwrap_or(0)
}

/// Completed run records for the replies in one channel, ordered by the reply message's
/// `channel_seq` ascending. Replies outside `channel`, non-replies, and ids without a
/// `run_result` row are skipped. The latest `activityChanged` snapshot of the run whose phase is
/// `completed` wins (looked up by `entity_id = run.id`); when none exists the record degrades to
/// empty steps and the duration from `run_result`.
pub fn steps(db: &Connection, channel: &str, reply_ids: &[String]) -> Result<Vec<RunSteps>> {
    if reply_ids.is_empty() || reply_ids.len() > 100 {
        return Err(Error::Invalid);
    }
    crate::db::require_channel(db, channel)?;
    let marks = vec!["?"; reply_ids.len()].join(",");
    let sql = format!(
        "SELECT z.reply_id,r.id,r.message_id,r.partner_id,z.started_at,z.completed_at,a.body
         FROM run_result z
         JOIN run r ON r.id=z.run_id
         JOIN message m ON m.id=z.reply_id
         LEFT JOIN event e ON e.seq=(
             SELECT e2.seq FROM event e2 JOIN activity_snapshot s ON s.seq=e2.seq
             WHERE e2.kind='activityChanged' AND e2.channel_id=m.channel_id
               AND e2.partner_id=r.partner_id AND e2.entity_id=r.id
               AND json_extract(s.body,'$.phase')='completed'
             ORDER BY e2.seq DESC LIMIT 1
         )
         LEFT JOIN activity_snapshot a ON a.seq=e.seq
         WHERE m.channel_id=? AND z.reply_id IN ({marks})
         ORDER BY m.channel_seq ASC,m.id ASC"
    );
    let mut args: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(reply_ids.len() + 1);
    args.push(&channel);
    for id in reply_ids {
        args.push(id);
    }
    let rows = db
        .prepare(&sql)?
        .query_map(rusqlite::params_from_iter(args), |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, Option<i64>>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, Option<String>>(6)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut items = Vec::with_capacity(rows.len());
    for (reply_id, run_id, message_id, partner_id, started_at, completed_at, body) in rows {
        let snapshot = body
            .and_then(|body| serde_json::from_str::<DirectActivity>(&body).ok())
            .filter(|a| matches!(a.phase, ActivityPhase::Completed));
        let (thinking_seconds, steps) = match snapshot {
            Some(a) => (a.thinking_seconds, a.steps),
            None => (fallback_seconds(started_at, completed_at), Vec::new()),
        };
        items.push(RunSteps {
            run_id,
            reply_id,
            message_id,
            partner_id,
            phase: ActivityPhase::Completed,
            thinking_seconds,
            steps,
            started_at,
            completed_at,
        });
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::events;

    fn post(db: &mut Connection, id: &str, n: i64) {
        let tx = db.transaction().unwrap();
        tx.execute(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at) VALUES(?1,'direct',?2,?1,'owner','You','','desktop','hello',?2)",
            params![id, n],
        )
        .unwrap();
        route(&tx, "direct", id, None, 100 + n).unwrap();
        tx.commit().unwrap();
    }

    #[test]
    fn health_only_returns_fixed_evidence_in_sequence_order() {
        let mut db = Connection::open_in_memory().unwrap();
        for (index, sql) in crate::db::MIGRATIONS.iter().enumerate() {
            db.execute_batch(sql).unwrap();
            if index == 0 {
                db.execute_batch(include_str!("../migrations/demo.sql")).unwrap();
            }
        }
        post(&mut db, "one", 1);
        let first = snapshot(&db, "direct").unwrap().run_id.unwrap();
        let tx = db.transaction().unwrap();
        advance(&tx, &first, ActivityPhase::Running, 0, vec!["private".into()], 102).unwrap();
        assert_eq!(health(&tx, 0).unwrap().running.len(), 1);
        advance(&tx, &first, ActivityPhase::Failed, 1,
            vec!["private".into(), "provider.signedOut".into()], 103).unwrap();
        tx.commit().unwrap();
        let page = health(&db, 0).unwrap();
        assert!(page.running.is_empty());
        let rows = page.events;
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[2].evidence, "login");
        assert_eq!(health(&db, rows[1].seq).unwrap().events.len(), 1);
        assert!(health(&db, rows[2].seq).unwrap().events.is_empty());
        let json = serde_json::to_string(&rows).unwrap();
        assert!(!json.contains("private") && !json.contains("hello"));
        assert!(health(&db, -1).is_err());
    }

    #[test]
    fn direct_runs_keep_fifo_and_replay_progress_without_leaking_another_team() {
        let mut db = Connection::open_in_memory().unwrap();
        for (index, sql) in crate::db::MIGRATIONS.iter().enumerate() {
            db.execute_batch(sql).unwrap();
            if index == 0 {
                db.execute_batch(include_str!("../migrations/demo.sql"))
                    .unwrap();
            }
        }
        let other: String = db
            .query_row(
                "SELECT id FROM channel WHERE kind='direct' AND team_id='lab'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        post(&mut db, "one", 1);
        let first = snapshot(&db, "direct").unwrap().run_id.unwrap();
        post(&mut db, "two", 2);
        let second: String = db
            .query_row("SELECT id FROM run WHERE message_id='two'", [], |r| {
                r.get(0)
            })
            .unwrap();
        let tx = db.transaction().unwrap();
        assert!(matches!(
            advance(&tx, &second, ActivityPhase::Running, 0, vec![], 102),
            Err(Error::Revision)
        ));
        advance(&tx, &first, ActivityPhase::Running, 0, vec![], 103).unwrap();
        advance(
            &tx,
            &first,
            ActivityPhase::Running,
            3,
            vec!["Read document".into()],
            106,
        )
        .unwrap();
        assert!(matches!(
            advance(&tx, &first, ActivityPhase::Running, 2, vec![], 108),
            Err(Error::Revision)
        ));
        assert!(matches!(
            advance(&tx, &second, ActivityPhase::Running, 0, vec![], 108),
            Err(Error::Revision)
        ));
        advance(
            &tx,
            &first,
            ActivityPhase::Completed,
            4,
            vec!["Read document".into()],
            109,
        )
        .unwrap();
        advance(&tx, &second, ActivityPhase::Running, 0, vec![], 110).unwrap();
        tx.commit().unwrap();
        recover(&mut db).unwrap();
        let replay: Vec<_> = events(&db, 0, 64)
            .unwrap()
            .items
            .into_iter()
            .map(|e| e.activity.unwrap())
            .collect();
        assert_eq!(
            replay.iter().map(|a| a.queued).collect::<Vec<_>>(),
            [1, 2, 1, 1, 1, 0, 0]
        );
        assert_eq!(replay[3].busy_since, Some(103));
        assert_eq!(replay[3].steps, ["Read document"]);
        assert_eq!(replay[3].thinking_seconds, 3);
        assert!(matches!(replay[4].phase, ActivityPhase::Completed));
        assert!(matches!(replay[6].phase, ActivityPhase::Interrupted));
        assert_eq!(replay[6].busy_since, None);
        assert!(matches!(
            snapshot(&db, &other).unwrap().phase,
            ActivityPhase::Idle
        ));
        assert!(snapshot(&db, "general").is_err());
    }
}

#[cfg(test)]
mod steps_tests {
    use super::*;

    fn fresh() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        for (i, sql) in crate::db::MIGRATIONS.iter().enumerate() {
            db.execute_batch(sql).unwrap();
            if i == 0 {
                db.execute_batch(include_str!("../migrations/demo.sql"))
                    .unwrap();
            }
        }
        db
    }

    fn post(
        tx: &Transaction<'_>,
        channel: &str,
        id: &str,
        seq: i64,
        recipients: &[&str],
        now: i64,
    ) -> String {
        tx.execute(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at)
             VALUES(?1,?2,?3,?1,'owner','You','','desktop','hello',?4)",
            params![id, channel, seq, now],
        )
        .unwrap();
        let ids: Vec<String> = recipients.iter().map(|s| s.to_string()).collect();
        route(tx, channel, id, Some(&ids), now).unwrap();
        tx.query_row("SELECT id FROM run WHERE message_id=?", [id], |r| r.get(0))
            .unwrap()
    }

    fn reply(tx: &Transaction<'_>, channel: &str, id: &str, author: &str, now: i64) {
        Change::Message(channel, id).append(tx, now, None).unwrap();
        let seq: i64 = tx
            .query_row(
                "SELECT channel_seq FROM channel WHERE id=?",
                [channel],
                |r| r.get(0),
            )
            .unwrap();
        tx.execute(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at)
             VALUES(?1,?2,?3,?1,?4,'Partner','','desktop','reply',?5)",
            params![id, channel, seq, author, now],
        )
        .unwrap();
    }

    fn result_row(
        tx: &Transaction<'_>,
        run: &str,
        reply: &str,
        started_at: Option<i64>,
        completed_at: i64,
    ) {
        tx.execute(
            "INSERT INTO run_result(run_id,reply_id,model,completed_at,started_at) VALUES(?1,?2,'m',?3,?4)",
            params![run, reply, completed_at, started_at],
        )
        .unwrap();
    }

    #[test]
    fn team_history_carries_the_actual_recipient_without_rerouting() {
        let mut db = fresh();
        let tx = db.transaction().unwrap();
        post(&tx, "general", "m1", 1, &["claude"], 1000);
        let before = tx.total_changes();
        let page = crate::db::messages(&tx, "general", None, 10).unwrap();
        let sent = page.items.iter().find(|m| m.id == "m1").unwrap();
        assert_eq!(sent.recipient_ids, Some(vec!["claude".to_owned()]));
        assert_eq!(tx.total_changes(), before);
    }

    #[test]
    fn completed_steps_use_latest_completed_snapshot_by_run_id() {
        let mut db = fresh();
        let tx = db.transaction().unwrap();
        let run = post(&tx, "general", "m1", 1, &["claude"], 1000);
        advance(&tx, &run, ActivityPhase::Running, 0, vec![], 1001).unwrap();
        advance(
            &tx,
            &run,
            ActivityPhase::Running,
            2,
            vec!["provider.request".into()],
            1002,
        )
        .unwrap();
        reply(&tx, "general", "r1", "claude", 1005);
        result_row(&tx, &run, "r1", Some(1000), 1020);
        // An unrelated channel event sits between the reply and the completion event.
        Change::Draft("general", 1).append(&tx, 1006, None).unwrap();
        advance(
            &tx,
            &run,
            ActivityPhase::Completed,
            3,
            vec!["provider.request".into(), "provider.reply".into()],
            1020,
        )
        .unwrap();
        tx.commit().unwrap();

        let reply_seq: i64 = db
            .query_row(
                "SELECT channel_seq FROM event WHERE kind='messageCreated' AND entity_id='r1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let done_seq: i64 = db
            .query_row(
                "SELECT channel_seq FROM event WHERE kind='activityChanged' AND entity_id=?1 ORDER BY seq DESC LIMIT 1",
                [&run],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(done_seq, reply_seq + 2, "the extra event breaks adjacency");

        let items = steps(&db, "general", &["r1".into()]).unwrap();
        assert_eq!(items.len(), 1);
        let item = &items[0];
        assert_eq!(item.run_id, run);
        assert_eq!(item.reply_id, "r1");
        assert_eq!(item.message_id, "m1");
        assert_eq!(item.partner_id, "claude");
        assert!(matches!(item.phase, ActivityPhase::Completed));
        assert_eq!(item.thinking_seconds, 3);
        assert_eq!(item.steps, ["provider.request", "provider.reply"]);
        assert_eq!(item.started_at, Some(1000));
        assert_eq!(item.completed_at, 1020);

        // Reply ids outside the requested channel and unknown ids are ignored.
        assert!(steps(&db, "lab", &["r1".into()]).unwrap().is_empty());
        assert!(steps(&db, "general", &["nope".into()]).unwrap().is_empty());
    }

    #[test]
    fn missing_completed_snapshot_falls_back_to_duration_and_empty_steps() {
        let mut db = fresh();
        let tx = db.transaction().unwrap();
        let run = post(&tx, "general", "m2", 1, &["claude"], 2000);
        advance(&tx, &run, ActivityPhase::Running, 0, vec![], 2000).unwrap();
        // Reply + run_result without completing the activity (only a running snapshot exists).
        reply(&tx, "general", "r2", "claude", 7500);
        result_row(&tx, &run, "r2", Some(2000), 7500);
        tx.commit().unwrap();

        let items = steps(&db, "general", &["r2".into()]).unwrap();
        assert_eq!(items.len(), 1);
        assert!(items[0].steps.is_empty());
        assert_eq!(items[0].thinking_seconds, 5);
        assert_eq!(items[0].started_at, Some(2000));
        assert_eq!(items[0].completed_at, 7500);

        // A missing started_at degrades to zero seconds.
        let mut db2 = fresh();
        let tx = db2.transaction().unwrap();
        let run2 = post(&tx, "general", "m9", 1, &["claude"], 9000);
        reply(&tx, "general", "r9", "claude", 9100);
        result_row(&tx, &run2, "r9", None, 9100);
        tx.commit().unwrap();
        let items = steps(&db2, "general", &["r9".into()]).unwrap();
        assert_eq!(items.len(), 1);
        assert!(items[0].steps.is_empty());
        assert_eq!(items[0].thinking_seconds, 0);
        assert_eq!(items[0].started_at, None);
    }

    #[test]
    fn steps_order_by_reply_channel_seq_and_keep_old_runs() {
        let mut db = fresh();
        let tx = db.transaction().unwrap();
        let run1 = post(&tx, "general", "m3", 1, &["claude"], 3000);
        advance(&tx, &run1, ActivityPhase::Running, 0, vec![], 3000).unwrap();
        reply(&tx, "general", "r3", "claude", 3500);
        result_row(&tx, &run1, "r3", Some(3000), 4000);
        advance(
            &tx,
            &run1,
            ActivityPhase::Completed,
            1,
            vec!["provider.request".into(), "provider.reply".into()],
            4000,
        )
        .unwrap();

        // A second message from the same partner clears the lane, but the first reply keeps its record.
        let run2 = post(&tx, "general", "m4", 2, &["claude"], 5000);
        advance(&tx, &run2, ActivityPhase::Running, 0, vec![], 5001).unwrap();
        reply(&tx, "general", "r4", "claude", 5050);
        result_row(&tx, &run2, "r4", Some(5000), 5010);
        advance(
            &tx,
            &run2,
            ActivityPhase::Completed,
            1,
            vec!["provider.request".into(), "provider.reply".into()],
            5010,
        )
        .unwrap();
        tx.commit().unwrap();

        let lane = lane(&db, "general", "claude").unwrap();
        assert_eq!(lane.steps, ["provider.request", "provider.reply"]);
        assert_eq!(lane.message_id.as_deref(), Some("m4"));

        let items = steps(&db, "general", &["r4".into(), "r3".into()]).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].reply_id, "r3");
        assert_eq!(items[0].message_id, "m3");
        assert_eq!(items[0].thinking_seconds, 1);
        assert_eq!(items[1].reply_id, "r4");
        assert_eq!(items[1].message_id, "m4");
        assert_eq!(items[1].thinking_seconds, 1);
    }

    #[test]
    fn reply_ids_validation_and_unknown_channel() {
        assert_eq!(reply_ids("a,b,a").unwrap(), ["a", "b"]);
        assert!(matches!(reply_ids(""), Err(Error::Invalid)));
        assert!(matches!(reply_ids("a,,b"), Err(Error::Invalid)));
        assert!(matches!(reply_ids("a b"), Err(Error::Invalid)));
        assert!(matches!(reply_ids(&"x".repeat(65)), Err(Error::Invalid)));
        let hundred: Vec<String> = (0..100).map(|i| format!("r{i}")).collect();
        assert_eq!(reply_ids(&hundred.join(",")).unwrap().len(), 100);
        let over: Vec<String> = (0..101).map(|i| format!("r{i}")).collect();
        assert!(matches!(reply_ids(&over.join(",")), Err(Error::Invalid)));

        let db = fresh();
        assert!(matches!(
            steps(&db, "nope", &["x".into()]),
            Err(Error::Missing)
        ));
        assert!(matches!(steps(&db, "general", &[]), Err(Error::Invalid)));
    }
}
