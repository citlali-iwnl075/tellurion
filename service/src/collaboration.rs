use crate::{
    Error, Result, collaboration_reads as reads, commands::Change, db, dispatch::now, goal_board,
    http::DesktopIdentity, teams, wire::*,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Panel {
    seq: i64,
    questions: Vec<reads::QuestionRow>,
    board: Vec<reads::BoardRow>,
    next_task: Option<String>,
    next_summary: Option<String>,
    submissions: Vec<reads::SubmissionRow>,
    cards: Vec<Value>,
    approvals: Vec<Value>,
    summaries: Vec<reads::SummaryRow>,
    unread_summaries: i64,
    collisions: Vec<crate::file_edits::FileCollision>,
}
const PAGE: i64 = 100;

pub fn panel(
    db: &Connection,
    c: &str,
    after: Option<String>,
    before_summary: Option<String>,
    device: DesktopIdentity,
) -> Result<Panel> {
    db::require_channel(db, c)?;
    let mut board = if let Some(cursor) = after {
        if !db
            .prepare("SELECT 1 FROM task WHERE channel_id=? AND id=?")?
            .exists([c, &cursor])?
        {
            return Err(Error::Invalid);
        }
        reads::board_after(db, c, &cursor, PAGE)?
    } else {
        reads::board(db, c, PAGE)?
    };
    for row in &mut board {
        if row.partner_id.is_none() && row.version == 1 {
            row.partner_id = row.owner_id.clone();
        }
    }
    let next_task = match board.last() {
        Some(last)
            if db
                .prepare("SELECT 1 FROM task WHERE channel_id=? AND id>?")?
                .exists([c, &last.id])? =>
        {
            Some(last.id.clone())
        }
        _ => None,
    };
    let cards=db.prepare("SELECT i.id,i.partner_id,i.kind,i.body,i.state,i.created_at,a.reply FROM imported_card i LEFT JOIN imported_answer a USING(id) WHERE i.channel_id=? ORDER BY i.created_at DESC,i.id")?
 .query_map([c],|r|Ok(json!({"id":r.get::<_,String>(0)?,"partnerId":r.get::<_,Option<String>>(1)?,"kind":r.get::<_,String>(2)?,"body":r.get::<_,String>(3)?,"state":r.get::<_,String>(4)?,"createdAt":r.get::<_,i64>(5)?,"reply":r.get::<_,Option<String>>(6)?})))?.collect::<rusqlite::Result<_>>()?;
    let approvals=db.prepare("SELECT a.id,a.summary,a.resource_version,a.expires_at,r.partner_id,t.operation FROM approval a
 JOIN tool_call t ON a.call_id=t.id JOIN run r ON t.run_id=r.id JOIN message m ON m.id=r.message_id
 LEFT JOIN decision d ON d.approval_id=a.id WHERE m.channel_id=? AND a.device_id=? AND r.device_id=a.device_id AND a.expires_at>?
 AND d.approval_id IS NULL AND t.status='pending' AND r.status='running' ORDER BY a.expires_at")?
 .query_map(params![c,device.id(),now(db)?],|r| {
     let mut card=json!({"id":r.get::<_,String>(0)?,"summary":r.get::<_,String>(1)?,"resourceVersion":r.get::<_,String>(2)?,"expiresAt":r.get::<_,i64>(3)?,"partnerId":r.get::<_,String>(4)?});
     let op = Value::String(r.get(5)?);
     if serde_json::from_value::<ControlOperation>(op.clone()).is_ok() {
         card["operation"] = op;
     }
     Ok(card)
 })?.collect::<rusqlite::Result<_>>()?;
    debug_assert_eq!(PAGE, reads::SUMMARY_PAGE);
    let before_summary = match before_summary {
        Some(cursor) => {
            let rowid: i64 = cursor.parse().map_err(|_| Error::Invalid)?;
            if !db
                .prepare("SELECT 1 FROM round_summary WHERE channel_id=? AND rowid=?")?
                .exists(params![c, rowid])?
            {
                return Err(Error::Invalid);
            }
            Some(rowid)
        }
        None => None,
    };
    let summaries = match before_summary {
        Some(before) => reads::summaries_before(db, c, before, reads::SUMMARY_PAGE)?,
        None => reads::summaries(db, c, reads::SUMMARY_PAGE)?,
    };
    let next_summary = match summaries.last() {
        Some(last)
            if db
                .prepare(
                    "SELECT 1 FROM round_summary r WHERE r.channel_id=? AND r.message_id IS NOT NULL AND r.rowid<? \
                     AND r.version=(SELECT MAX(version) FROM round_summary r2 WHERE r2.channel_id=r.channel_id AND r2.round_id=r.round_id)",
                )?
                .exists(params![c, last.rowid])? =>
        {
            Some(last.rowid.to_string())
        }
        _ => None,
    };
    let unread_summaries = reads::unread_summaries(db, c)?;
    Ok(Panel {
        seq: db::seq(db)?,
        questions: reads::open_questions(db, c, PAGE)?,
        board,
        next_task,
        next_summary,
        submissions: reads::submissions(db, c, PAGE)?,
        cards,
        approvals,
        summaries,
        unread_summaries,
        collisions: crate::file_edits::collisions(db, c)?,
    })
}

#[derive(Serialize)]
pub enum Action {
    Answer(String, Answer),
    Decide(String, Decide),
    CreateTask(String, CreateTask),
    SetStatus(String, SetStatus),
    // S231 (G1b): the user toggles needsReview per task from the panel.
    SetNeedsReview(String, SetNeedsReview),
    SetBlockedBy(String, SetBlockedBy),
    Assign(String, Assign),
    Resume(String, ResumeTask),
    Delete(String, DeleteTask),
    Reorder(String, ReorderTask),
    ReviewSubmission(String, ReviewSubmission),
}
pub fn apply(db: &mut Connection, cmd: Action, device: DesktopIdentity) -> Result<Event> {
    let key = match &cmd {
        Action::Answer(_, a) => &a.request_id,
        Action::Decide(_, d) => &d.request_id,
        Action::CreateTask(_, t) => &t.request_id,
        Action::SetStatus(_, s) => &s.request_id,
        Action::SetNeedsReview(_, n) => &n.request_id,
        Action::SetBlockedBy(_, b) => &b.request_id,
        Action::Assign(_, a) => &a.request_id,
        Action::Resume(_, a) => &a.request_id,
        Action::Delete(_, a) => &a.request_id,
        Action::Reorder(_, a) => &a.request_id,
        Action::ReviewSubmission(_, r) => &r.request_id,
    };
    let hash = teams::fingerprint(key, &cmd)?;
    let tx = db.transaction()?;
    if let Some(seq) = teams::previous(&tx, key, &hash)? {
        let event = db::events(&tx, seq - 1, 1)?
            .items
            .pop()
            .ok_or(Error::Storage)?;
        if event.device_id != device.id() {
            return Err(Error::KeyReuse);
        }
        return Ok(event);
    }
    let now = now(&tx)?;
    let (c, entity): (String, String) = match &cmd {
        Action::Answer(id, a) => {
            if a.reply
                .as_ref()
                .is_some_and(|s| s.trim().is_empty() || s.len() > db::MAX_TEXT)
            {
                return Err(Error::Invalid);
            }
            if a.choice
                .as_deref()
                .is_some_and(|c| !matches!(c, "approve" | "reject"))
            {
                return Err(Error::Invalid);
            }
            // S231 (G1b): a task_change proposal card is answered by approve/reject. Approving
            // applies the proposed edit in this same transaction (expected_updated_at guards
            // drift); rejecting hides the card and wakes the proposer once with the result.
            let proposal_channel: Option<String> = if let Some(choice) = a.choice.as_deref() {
                if let Some((c, partner, payload)) = tx
                    .query_row(
                        "SELECT channel_id,partner_id,payload FROM question
                         WHERE id=? AND kind='task_change' AND state='open'",
                        [id],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, Option<String>>(2)?,
                            ))
                        },
                    )
                    .optional()?
                {
                    let change: crate::wire::TaskChange =
                        serde_json::from_str(payload.as_deref().ok_or(Error::Invalid)?)
                            .map_err(|_| Error::Invalid)?;
                    if choice == "approve" {
                        crate::goal_flow::apply_task_change_tx(&tx, &c, &change, device.id(), now)?;
                        let text = a.reply.clone().unwrap_or_else(|| "已同意".to_string());
                        if tx.execute(
                            "UPDATE question SET state='answered',reply=? WHERE id=? AND state='open'",
                            params![text, id],
                        )? != 1
                        {
                            return Err(Error::Revision);
                        }
                    } else {
                        let text = a
                            .reply
                            .clone()
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or_else(|| "不同意".to_string());
                        if tx.execute(
                            "UPDATE question SET state='answered',reply=? WHERE id=? AND state='open'",
                            params![text, id],
                        )? != 1
                        {
                            return Err(Error::Revision);
                        }
                        deliver_answer(&tx, &c, Some(&partner), None, &text, now)?;
                    }
                    Some(c)
                } else {
                    None
                }
            } else {
                None
            };
            let state = if a.reply.is_some() || a.choice.is_some() {
                "answered"
            } else {
                "dismissed"
            };
            let c = if let Some(c) = proposal_channel {
                c
            } else if let Some(c) = tx
                .query_row("SELECT channel_id FROM question WHERE id=?", [id], |r| {
                    r.get::<_, String>(0)
                })
                .optional()?
            {
                resolve_question_tx(&tx, id, &c, state, a.reply.as_deref(), now, device.id())?;
                c
            } else {
                let (c, partner) = tx
                    .query_row(
                        "SELECT channel_id,partner_id FROM imported_card WHERE id=? AND kind='ask'",
                        [id],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
                    )
                    .optional()?
                    .ok_or(Error::Missing)?;
                if tx.execute(
                    "UPDATE imported_card SET state=? WHERE id=? AND state='open'",
                    params![state, id],
                )? != 1
                {
                    return Err(Error::Revision);
                }
                tx.execute(
                    "INSERT INTO imported_answer VALUES(?,?)",
                    params![id, a.reply],
                )?;
                if let Some(reply) = a.reply.as_deref() {
                    deliver_answer(&tx, &c, partner.as_deref(), None, reply, now)?;
                }
                c
            };
            (c, id.clone())
        }
        Action::Decide(id, d) => {
            let (c,call):(String,String)=tx.query_row("SELECT m.channel_id,t.id FROM approval a
 JOIN tool_call t ON a.call_id=t.id JOIN run r ON r.id=t.run_id JOIN message m ON m.id=r.message_id
 WHERE a.id=? AND a.device_id=? AND r.device_id=a.device_id AND a.resource_version=? AND a.expires_at>?
 AND t.status='pending' AND r.status='running' AND NOT EXISTS(SELECT 1 FROM decision WHERE approval_id=a.id)",
 params![id,device.id(),d.resource_version,now],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.ok_or(Error::Revision)?;
            tx.execute(
                "INSERT INTO decision VALUES(?,?,?,?)",
                params![id, device.id(), d.allowed, now],
            )?;
            tx.execute(
                "UPDATE tool_call SET status=? WHERE id=?",
                params![if d.allowed { "approved" } else { "denied" }, call],
            )?;
            (c, id.clone())
        }
        Action::CreateTask(channel, t) => {
            let id = create_task(&tx, channel, t, &device, now)?;
            (channel.clone(), id)
        }
        Action::SetStatus(id, s) => (set_status(&tx, id, s, now)?, id.clone()),
        Action::SetNeedsReview(id, n) => {
            (set_needs_review(&tx, id, n, device.id(), now)?, id.clone())
        }
        Action::SetBlockedBy(id, b) => (set_blocked_by(&tx, id, b, now)?, id.clone()),
        Action::Assign(id, a) => (assign(&tx, id, a, now)?, id.clone()),
        Action::Delete(id, a) => {
            let (channel, _, updated) = task_for_update(&tx, id)?;
            if updated != a.expected_updated_at {
                return Err(Error::Revision);
            }
            let raw = goal_board::read_raw(&tx, &channel, id)?.ok_or(Error::Missing)?;
            crate::goal_flow::delete_task_tx(&tx, &channel, &raw, now, true)?;
            (channel, id.clone())
        }
        Action::Reorder(id, a) => (reorder(&tx, id, a, now, device.id())?, id.clone()),
        Action::Resume(id, a) => (
            crate::goal_flow::resume_tx(&tx, id, a.expected_updated_at, now)?,
            id.clone(),
        ),
        Action::ReviewSubmission(id, r) => (review_submission(&tx, id, r, now)?, id.clone()),
    };
    db::require_live_channel(&tx, &c)?;
    let seq = Change::Collaboration(&c, &entity).append_from(
        &tx,
        now,
        Some((key, &hash)),
        device.id(),
    )?;
    let e = db::events(&tx, seq - 1, 1)?
        .items
        .pop()
        .ok_or(Error::Storage)?;
    // S231 (G1b): a desktop task edit may make a task doable → run the dispatch tick. No-op
    // for non-team channels.
    crate::goal_flow::tick_tx(&tx, &c, now)?;
    tx.commit()?;
    Ok(e)
}

/// Shared by ordinary desktop decisions and the explicitly scoped phone path.
/// The caller checks the kind/version; consume the open row and queue the reply together.
pub(crate) fn resolve_question_tx(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    channel: &str,
    state: &str,
    reply: Option<&str>,
    now: i64,
    device: &str,
) -> Result<()> {
    let (partner, source) = tx
        .query_row(
            "UPDATE question SET state=?,reply=? WHERE id=? AND channel_id=? AND state='open'
         RETURNING partner_id,source_message_id",
            params![state, reply, id, channel],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
        )
        .optional()?
        .ok_or(Error::Revision)?;
    if let Some(text) = reply {
        deliver_answer_from(
            tx,
            channel,
            Some(&partner),
            source.as_deref(),
            text,
            now,
            device,
        )?;
    }
    Ok(())
}

/// S126: an answer with a non-empty reply goes out in the channel under the user's name,
/// addressed only to the partner who asked and quoting the partner's source message when one is
/// known; the normal send path then queues that partner's run. Dismissals never call this.
fn deliver_answer(
    tx: &rusqlite::Transaction<'_>,
    channel: &str,
    partner: Option<&str>,
    source: Option<&str>,
    reply: &str,
    now: i64,
) -> Result<()> {
    deliver_answer_from(tx, channel, partner, source, reply, now, "desktop")
}

fn deliver_answer_from(
    tx: &rusqlite::Transaction<'_>,
    channel: &str,
    partner: Option<&str>,
    source: Option<&str>,
    reply: &str,
    now: i64,
    device: &str,
) -> Result<()> {
    let kind: String = tx.query_row("SELECT kind FROM channel WHERE id=?", [channel], |r| {
        r.get(0)
    })?;
    let recipients = if kind == "direct" {
        None
    } else {
        let Some(partner) = partner else {
            return Ok(());
        };
        if !owner_allowed(tx, channel, partner)? {
            // The asker is no longer an active member of this team: record the answer only.
            return Ok(());
        }
        Some(vec![partner.to_string()])
    };
    let input = SendMessage {
        request_id: Uuid::new_v4().to_string(),
        text: reply.to_string(),
        draft_revision: None,
        recipient_ids: recipients,
        reply_to_id: source.map(str::to_string),
        attachments: None,
        reply_excerpt: None,
        injected_ids: None,
        note: None,
    };
    crate::commands::send_tx_from(tx, channel, &input, now, None, None, device)?;
    Ok(())
}

/// S129: user acceptance / return of a submitted deliverable. Only `submitted` rows can be
/// reviewed (`submitted` -> `accepted` | `returned`); an accepted or already-returned row answers
/// ALREADY_REVIEWED. A return needs a non-empty note and reaches the submitter the same way an
/// answer reaches an asker: directed quoted message + queue that partner's run. Accepting records
/// the decision only.
fn review_submission(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    r: &ReviewSubmission,
    now: i64,
) -> Result<String> {
    let decision = r.decision.as_str();
    if decision != "accept" && decision != "return" {
        return Err(Error::Invalid);
    }
    match (&r.reply, decision) {
        (Some(reply), "return") => {
            if reply.trim().is_empty() || reply.len() > db::MAX_TEXT {
                return Err(Error::Invalid);
            }
        }
        (None, "return") | (Some(_), "accept") => return Err(Error::Invalid),
        (None, "accept") => {}
        _ => unreachable!(),
    }
    let (c, partner, source) = tx
        .query_row(
            "SELECT channel_id,partner_id,source_message_id FROM submission_report WHERE id=?",
            [id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?
        .ok_or(Error::Missing)?;
    let state = if decision == "accept" {
        "accepted"
    } else {
        "returned"
    };
    if tx.execute(
        "UPDATE submission_report SET state=?, review_note=?, reviewed_at=? WHERE id=? AND state='submitted'",
        params![state, r.reply, now, id],
    )? != 1
    {
        return Err(Error::AlreadyReviewed);
    }
    if let Some(reply) = r.reply.as_deref() {
        deliver_answer(tx, &c, Some(&partner), source.as_deref(), reply, now)?;
    }
    Ok(c)
}

pub(crate) const STATUSES: [&str; 3] = ["pending", "in_progress", "completed"];
pub(crate) const TITLE_MAX: usize = 200;
pub(crate) const DESCRIPTION_MAX: usize = 4000;
const BLOCKED_BY_MAX: usize = 50;

pub(crate) fn transition_allowed(from: &str, to: &str) -> bool {
    from == to
        || matches!(
            (from, to),
            ("pending", "in_progress")
                | ("in_progress", "pending")
                | ("pending", "completed")
                | ("in_progress", "completed")
                | ("completed", "in_progress")
        )
}

pub(crate) fn task_for_update(tx: &Connection, id: &str) -> Result<(String, String, i64)> {
    tx.query_row(
        "SELECT channel_id,status,updated_at FROM task WHERE id=?",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )
    .optional()?
    .ok_or(Error::Missing)
}

/// Strictly increasing revision for optimistic concurrency checks (`expectedUpdatedAt`).
pub(crate) fn next_stamp(now: i64, updated: i64) -> i64 {
    if now > updated { now } else { updated + 1 }
}

pub(crate) fn owner_allowed(tx: &Connection, channel: &str, partner: &str) -> Result<bool> {
    Ok(tx
        .prepare_cached(
            "SELECT 1 FROM channel c WHERE c.id=? AND (
                (c.kind='direct' AND c.partner_id=? AND EXISTS(SELECT 1 FROM active_member a WHERE a.team_id=c.team_id AND a.partner_id=c.partner_id))
                OR (c.kind='team' AND EXISTS(SELECT 1 FROM active_member a WHERE a.team_id=c.team_id AND a.partner_id=?)))",
        )?
        .exists(params![channel, partner, partner])?)
}

pub(crate) fn clean_blocked_by(
    tx: &Connection,
    channel: &str,
    self_id: Option<&str>,
    raw: &[String],
) -> Result<Vec<String>> {
    if raw.len() > BLOCKED_BY_MAX {
        return Err(Error::Invalid);
    }
    let mut out: Vec<String> = Vec::with_capacity(raw.len());
    for dep in raw {
        let dep = dep.trim();
        if dep.is_empty() || Some(dep) == self_id || out.iter().any(|d| d == dep) {
            return Err(Error::Invalid);
        }
        if !tx
            .prepare_cached("SELECT 1 FROM task WHERE id=? AND channel_id=?")?
            .exists(params![dep, channel])?
        {
            return Err(Error::Invalid);
        }
        out.push(dep.to_string());
    }
    Ok(out)
}

pub(crate) fn has_cycle(
    tx: &Connection,
    channel: &str,
    id: &str,
    new_deps: &[String],
) -> Result<bool> {
    let mut graph: HashMap<String, Vec<String>> = HashMap::new();
    {
        let mut stmt = tx.prepare("SELECT id,blocked_by FROM task WHERE channel_id=?")?;
        let rows = stmt
            .query_map([channel], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for (task, raw) in rows {
            graph.insert(task, reads::parse_blocked_by(&raw));
        }
    }
    graph.insert(id.to_string(), new_deps.to_vec());
    let mut stack: Vec<String> = new_deps.to_vec();
    let mut seen: HashSet<String> = HashSet::new();
    while let Some(node) = stack.pop() {
        if node == id {
            return Ok(true);
        }
        if !seen.insert(node.clone()) {
            continue;
        }
        if let Some(deps) = graph.get(&node) {
            stack.extend(deps.iter().cloned());
        }
    }
    Ok(false)
}

pub(crate) fn has_incomplete_dependency(
    tx: &Connection,
    channel: &str,
    blocked_by: &str,
) -> Result<bool> {
    for dep in reads::parse_blocked_by(blocked_by) {
        let status = tx
            .query_row(
                "SELECT status FROM task WHERE id=? AND channel_id=?",
                params![dep, channel],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        if let Some(status) = status {
            if reads::canonical_status(&status) != "completed" {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn create_task(
    tx: &Connection,
    channel: &str,
    t: &CreateTask,
    device: &DesktopIdentity,
    now: i64,
) -> Result<String> {
    db::require_channel(tx, channel)?;
    let title = t.title.trim();
    if title.is_empty() || title.chars().count() > TITLE_MAX || title.chars().any(char::is_control)
    {
        return Err(Error::Invalid);
    }
    let description = t
        .description
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if description.is_some_and(|s| s.chars().count() > DESCRIPTION_MAX || s.contains('\0')) {
        return Err(Error::Invalid);
    }
    let deps = match &t.blocked_by {
        Some(raw) => clean_blocked_by(tx, channel, None, raw)?,
        None => Vec::new(),
    };
    if let Some(owner) = &t.owner_id {
        if !owner_allowed(tx, channel, owner)? {
            return Err(Error::Invalid);
        }
    }
    let id = uuid::Uuid::new_v4().to_string();
    let blocked = serde_json::to_string(&deps).map_err(|_| Error::Storage)?;
    tx.execute(
        "INSERT INTO task(id,channel_id,title,version,status,device_id,description,blocked_by,owner_id,created_at,updated_at,created_by,batch_id,position)
         VALUES(?,?,?,1,'pending',?,?,?,?,?,?,'user',?1,?10)",
        params![
            id,
            channel,
            title,
            device.id(),
            description,
            blocked,
            t.owner_id,
            now,
            now,
            goal_board::next_position(tx, channel, None)?
        ],
    )?;
    Ok(id)
}

// Move within a sibling group. Never interpret a partial or stale page as
// the full board. A null anchor appends to the end of the group.
fn reorder(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    input: &ReorderTask,
    now: i64,
    device: &str,
) -> Result<String> {
    let (channel, _, updated) = task_for_update(tx, id)?;
    if updated != input.expected_updated_at {
        return Err(Error::Revision);
    }
    let mut rows = tx
        .prepare(
            "SELECT id,position,updated_at FROM task WHERE channel_id=?1
         AND parent_id IS (SELECT parent_id FROM task WHERE id=?2)
         ORDER BY position,created_at,id",
        )?
        .query_map(params![channel, id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let index = rows.iter().position(|r| r.0 == id).ok_or(Error::Revision)?;
    let moved = rows.remove(index);
    let insert = match &input.before_id {
        None => rows.len(),
        Some(anchor) => rows
            .iter()
            .position(|r| r.0 == *anchor)
            .ok_or(Error::Invalid)?,
    };
    rows.insert(insert, moved);
    for (position, (key, old, stamp)) in rows.into_iter().enumerate() {
        if old != position as i64 || (key == id && insert != index) {
            tx.execute(
                "UPDATE task SET position=?,updated_at=?,updated_by=? WHERE id=?",
                params![position as i64, next_stamp(now, stamp), device, key],
            )?;
        }
    }
    Ok(channel)
}

fn set_status(tx: &rusqlite::Transaction<'_>, id: &str, s: &SetStatus, now: i64) -> Result<String> {
    let (c, raw_status, updated) = task_for_update(tx, id)?;
    if updated != s.expected_updated_at {
        return Err(Error::Revision);
    }
    let to = STATUSES
        .iter()
        .copied()
        .find(|status| *status == s.status)
        .ok_or(Error::Invalid)?;
    let from = reads::canonical_status(&raw_status);
    if !transition_allowed(from, to) {
        return Err(Error::Invalid);
    }
    if to == "completed" {
        let blocked: String =
            tx.query_row("SELECT blocked_by FROM task WHERE id=?", [id], |r| r.get(0))?;
        if has_incomplete_dependency(tx, &c, &blocked)? {
            return Err(Error::Revision);
        }
    }
    let stamp = next_stamp(now, updated);
    if from != to {
        // A subsequent manual transition supersedes the restart, even if the
        // user later reopens this card. Leave unrelated holds intact.
        tx.execute(
            "UPDATE task SET auto_hold=0 WHERE id=? AND auto_hold=?",
            params![id, goal_board::RESTART_HOLD],
        )?;
    }
    if to == "completed" {
        // S231 (G1b): the user can pass an item directly from the panel, skipping review; the
        // direct pass marks review_state as passed and cancels any pending review run.
        let raw_task = goal_board::read_raw(tx, &c, id)?;
        let direct_pass = raw_task.as_ref().is_some_and(|raw| {
            raw.needs_review != 0
                && matches!(
                    raw.review_state.as_str(),
                    "none" | "waiting" | "reviewing" | "changes"
                )
        });
        crate::goal_flow::interrupt_review_tx(tx, &c, id, now)?;
        if direct_pass {
            if tx.execute(
                "UPDATE task SET status=?, updated_at=?, review_state='passed',
                        review_run_id=NULL, assign_run_id=NULL, review_base_updated_at=NULL,
                        fail_streak=0, retry_after=NULL
                 WHERE id=? AND updated_at=?",
                params![to, stamp, id, updated],
            )? != 1
            {
                return Err(Error::Revision);
            }
            if let Some(raw) = &raw_task {
                let owner = raw
                    .owner_id
                    .as_deref()
                    .map(|o| crate::peer_dispatch::partner_display(tx, &c, o))
                    .unwrap_or_default();
                let text = if owner.is_empty() {
                    format!("✓ {} · 你直接通过", raw.title)
                } else {
                    format!("✓ {} · {}做完，你直接通过", raw.title, owner)
                };
                crate::peer_dispatch::insert_system_notice_tx(tx, &c, &text, None, None, now)?;
            }
        } else {
            if tx.execute(
                "UPDATE task SET status=?, updated_at=?, assign_run_id=NULL, fail_streak=0, retry_after=NULL
                 WHERE id=? AND updated_at=?",
                params![to, stamp, id, updated],
            )? != 1
            {
                return Err(Error::Revision);
            }
            crate::goal_flow::on_task_done_tx(tx, &c, id, None, now)?;
        }
        return Ok(c);
    }
    if from == "completed" || (from != to && to == "pending") {
        crate::goal_flow::invalidate_review_tx(tx, &c, id, now)?;
    }
    if tx.execute(
        "UPDATE task SET status=?,updated_at=? WHERE id=? AND updated_at=?",
        params![to, stamp, id, updated],
    )? != 1
    {
        return Err(Error::Revision);
    }
    Ok(c)
}

/// S231 (G1b): toggles `needs_review` for one task (desktop panel only; partners never set it).
fn set_needs_review(
    tx: &rusqlite::Transaction<'_>,
    id: &str,
    n: &SetNeedsReview,
    device_id: &str,
    now: i64,
) -> Result<String> {
    let (c, _raw, updated) = task_for_update(tx, id)?;
    if updated != n.expected_updated_at {
        return Err(Error::Revision);
    }
    let stamp = next_stamp(now, updated);
    if !n.needs_review
        && goal_board::read_raw(tx, &c, id)?
            .is_some_and(|raw| matches!(raw.review_state.as_str(), "waiting" | "reviewing"))
    {
        crate::goal_flow::invalidate_review_tx(tx, &c, id, now)?;
    }
    if tx.execute(
        "UPDATE task SET needs_review=?, updated_at=?, updated_by=? WHERE id=? AND updated_at=?",
        params![i64::from(n.needs_review), stamp, device_id, id, updated],
    )? != 1
    {
        return Err(Error::Revision);
    }
    Ok(c)
}

fn set_blocked_by(tx: &Connection, id: &str, b: &SetBlockedBy, now: i64) -> Result<String> {
    let (c, _, updated) = task_for_update(tx, id)?;
    if updated != b.expected_updated_at {
        return Err(Error::Revision);
    }
    let deps = clean_blocked_by(tx, &c, Some(id), &b.blocked_by)?;
    if has_cycle(tx, &c, id, &deps)? {
        return Err(Error::Invalid);
    }
    let blocked = serde_json::to_string(&deps).map_err(|_| Error::Storage)?;
    let stamp = next_stamp(now, updated);
    if tx.execute(
        "UPDATE task SET blocked_by=?,updated_at=? WHERE id=? AND updated_at=?",
        params![blocked, stamp, id, updated],
    )? != 1
    {
        return Err(Error::Revision);
    }
    Ok(c)
}

fn assign(tx: &rusqlite::Transaction<'_>, id: &str, a: &Assign, now: i64) -> Result<String> {
    let (c, _, updated) = task_for_update(tx, id)?;
    if updated != a.expected_updated_at {
        return Err(Error::Revision);
    }
    if let Some(partner) = &a.partner_id {
        if !owner_allowed(tx, &c, partner)? {
            return Err(Error::Invalid);
        }
    }
    let stamp = next_stamp(now, updated);
    // S247 高3: 换负责人是实质修改，旧审查结论作废。
    let current_owner: Option<String> =
        tx.query_row("SELECT owner_id FROM task WHERE id=?1", [id], |r| r.get(0))?;
    if current_owner != a.partner_id {
        crate::goal_flow::invalidate_review_tx(tx, &c, id, now)?;
        tx.execute(
            "UPDATE task SET auto_hold=0 WHERE id=? AND auto_hold=?",
            params![id, goal_board::RESTART_HOLD],
        )?;
    }
    if tx.execute(
        "UPDATE task SET owner_id=?,updated_at=? WHERE id=? AND updated_at=?",
        params![a.partner_id, stamp, id, updated],
    )? != 1
    {
        return Err(Error::Revision);
    }
    Ok(c)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        for (index, sql) in crate::db::MIGRATIONS.iter().enumerate() {
            db.execute_batch(sql).unwrap();
            if index == 0 {
                db.execute_batch(include_str!("../migrations/demo.sql"))
                    .unwrap();
            }
        }
        db.execute_batch("INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at) VALUES('m','general',1,'msg','owner','You','owner','desktop','prompt',1);
 INSERT INTO recipient VALUES('m','codex');
 INSERT INTO run(id,message_id,partner_id,device_id,status,model,effort,kind) VALUES('r','m','codex','desktop','running',NULL,NULL,'reply');
 INSERT INTO tool_call VALUES('call','r','test','pending');
 INSERT INTO approval VALUES('ap','call','desktop','test','v1',9999999999999);
 INSERT INTO approval VALUES('old','call','desktop','old','v1',1);").unwrap();
        // S231: these tests exercise the manual board; autopilot is tested separately.
        db.execute_batch("UPDATE channel SET autopilot=0 WHERE id='general';")
            .unwrap();
        db
    }
    #[test]
    fn unrelated_device_cannot_see_or_decide_desktop_approval() {
        let mut db = fixture();
        let actor = DesktopIdentity::fixture("different");
        assert!(
            panel(&db, "general", None, None, actor)
                .unwrap()
                .approvals
                .is_empty()
        );
        let cmd = Action::Decide(
            "ap".into(),
            Decide {
                request_id: "once".into(),
                resource_version: "v1".into(),
                allowed: true,
            },
        );
        assert!(matches!(apply(&mut db, cmd, actor), Err(Error::Revision)));
        assert_eq!(db::seq(&db).unwrap(), 0);
        let decision = || {
            Action::Decide(
                "ap".into(),
                Decide {
                    request_id: "once".into(),
                    resource_version: "v1".into(),
                    allowed: true,
                },
            )
        };
        let original = apply(&mut db, decision(), DesktopIdentity::fixture("desktop")).unwrap();
        assert_eq!(original.device_id, "desktop");
        assert!(matches!(
            apply(&mut db, decision(), actor),
            Err(Error::KeyReuse)
        ));
    }

    #[test]
    fn expired_changed_or_already_decided_approval_cannot_be_granted() {
        let actor = DesktopIdentity::fixture("desktop");
        for allow in [true, false] {
            let mut db = fixture();
            let decide = |k: &str, id: &str, v: &str, allowed| {
                Action::Decide(
                    id.into(),
                    Decide {
                        request_id: k.into(),
                        resource_version: v.into(),
                        allowed,
                    },
                )
            };
            assert_eq!(
                panel(&db, "general", None, None, actor)
                    .unwrap()
                    .approvals
                    .len(),
                1
            );
            assert!(matches!(
                apply(&mut db, decide("a", "old", "v1", true), actor),
                Err(Error::Revision)
            ));
            assert!(matches!(
                apply(&mut db, decide("a", "ap", "v2", true), actor),
                Err(Error::Revision)
            ));
            assert_eq!(
                apply(&mut db, decide("a", "ap", "v1", allow), actor)
                    .unwrap()
                    .seq,
                1
            );
            assert_eq!(
                apply(&mut db, decide("a", "ap", "v1", allow), actor)
                    .unwrap()
                    .seq,
                1
            );
            assert!(matches!(
                apply(&mut db, decide("b", "ap", "v1", !allow), actor),
                Err(Error::Revision)
            ));
            assert!(matches!(
                apply(&mut db, decide("a", "ap", "v1", !allow), actor),
                Err(Error::KeyReuse)
            ));
            assert!(
                panel(&db, "general", None, None, actor)
                    .unwrap()
                    .approvals
                    .is_empty()
            );
            assert_eq!(
                db.query_row("SELECT allowed FROM decision", [], |r| r.get::<_, bool>(0))
                    .unwrap(),
                allow
            );
        }
    }

    // --- S79: editable task board ------------------------------------------

    fn actor() -> DesktopIdentity {
        DesktopIdentity::fixture("desktop")
    }

    fn create_cmd(key: &str, title: &str) -> Action {
        Action::CreateTask(
            "general".into(),
            CreateTask {
                request_id: key.into(),
                title: title.into(),
                description: None,
                blocked_by: None,
                owner_id: None,
            },
        )
    }

    fn create(db: &mut Connection, key: &str, title: &str) -> String {
        apply(db, create_cmd(key, title), actor())
            .unwrap()
            .entity_id
    }

    #[test]
    fn board_tree_metadata_crosses_page_boundaries() {
        let mut db = fixture();
        let parent = create(&mut db, "tree-parent", "Parent");
        let child = create(&mut db, "tree-child", "Child");
        db.execute(
            "UPDATE task SET parent_id=?1,position=900 WHERE id=?2",
            params![parent, child],
        )
        .unwrap();
        let first = reads::board(&db, "general", 1).unwrap();
        assert_eq!(first[0].id, parent);
        assert!(first[0].has_children);
        assert!(first[0].parent_id.is_none());
        let next = reads::board_after(&db, "general", &parent, 1).unwrap();
        assert_eq!(next[0].parent_id.as_ref(), Some(&parent));
        assert!(!next[0].has_children);
    }

    fn board_row(db: &Connection, id: &str) -> reads::BoardRow {
        panel(db, "general", None, None, actor())
            .unwrap()
            .board
            .into_iter()
            .find(|r| r.id == id)
            .unwrap()
    }

    fn status_cmd(key: &str, id: &str, status: &str, expected: i64) -> Action {
        Action::SetStatus(
            id.into(),
            SetStatus {
                request_id: key.into(),
                status: status.into(),
                expected_updated_at: expected,
            },
        )
    }

    fn blocked_cmd(key: &str, id: &str, deps: &[&str], expected: i64) -> Action {
        Action::SetBlockedBy(
            id.into(),
            SetBlockedBy {
                request_id: key.into(),
                blocked_by: deps.iter().map(|s| s.to_string()).collect(),
                expected_updated_at: expected,
            },
        )
    }

    fn assign_cmd(key: &str, id: &str, partner: Option<&str>, expected: i64) -> Action {
        Action::Assign(
            id.into(),
            Assign {
                request_id: key.into(),
                partner_id: partner.map(str::to_string),
                expected_updated_at: expected,
            },
        )
    }

    fn set_status_ok(db: &mut Connection, key: &str, id: &str, to: &str) -> i64 {
        let expected = board_row(db, id).updated_at;
        apply(db, status_cmd(key, id, to, expected), actor()).unwrap();
        board_row(db, id).updated_at
    }

    #[test]
    fn desktop_board_reorder_delete_and_replay() {
        let mut db = fixture();
        let a = create(&mut db, "a1", "first");
        let b = create(&mut db, "b1", "second");
        let old = board_row(&db, &b).updated_at;
        let mv = || {
            Action::Reorder(
                b.clone(),
                ReorderTask {
                    request_id: "move-b".into(),
                    expected_updated_at: old,
                    before_id: Some(a.clone()),
                },
            )
        };
        let seq = apply(&mut db, mv(), actor()).unwrap().seq;
        assert_eq!(apply(&mut db, mv(), actor()).unwrap().seq, seq);
        let rows = reads::board(&db, "general", 100).unwrap();
        assert!(rows.iter().position(|r| r.id == b) < rows.iter().position(|r| r.id == a));
        assert_eq!(reads::board_after(&db, "general", &b, 1).unwrap()[0].id, a);
        let del = |stamp| {
            Action::Delete(
                b.clone(),
                DeleteTask {
                    request_id: "del-b".into(),
                    expected_updated_at: stamp,
                },
            )
        };
        assert!(matches!(
            apply(&mut db, del(old), actor()),
            Err(Error::Revision)
        ));
        let stamp = board_row(&db, &b).updated_at;
        let link = blocked_cmd("dep", &a, &[&b], board_row(&db, &a).updated_at);
        apply(&mut db, link, actor()).unwrap();
        assert!(matches!(
            apply(&mut db, del(stamp), actor()),
            Err(Error::TaskHasDependents)
        ));
        let unlink = blocked_cmd("unlink", &a, &[], board_row(&db, &a).updated_at);
        apply(&mut db, unlink, actor()).unwrap();
        let busy = set_status_ok(&mut db, "start", &b, "in_progress");
        assert!(matches!(
            apply(&mut db, del(busy), actor()),
            Err(Error::TaskInUse)
        ));
        let done = set_status_ok(&mut db, "done", &b, "completed");
        let removed = apply(&mut db, del(done), actor()).unwrap();
        assert_eq!(apply(&mut db, del(done), actor()).unwrap().seq, removed.seq);
        assert!(goal_board::read_raw(&db, "general", &b).unwrap().is_none());
    }

    #[test]
    fn create_task_adds_a_pending_card_with_fields_and_emits_collaboration_changed() {
        let mut db = fixture();
        let event = apply(
            &mut db,
            Action::CreateTask(
                "general".into(),
                CreateTask {
                    request_id: "create-1".into(),
                    title: "  Build the parser  ".into(),
                    description: Some("  details  ".into()),
                    blocked_by: None,
                    owner_id: Some("codex".into()),
                },
            ),
            actor(),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(&event.kind).unwrap(),
            json!("collaborationChanged")
        );
        assert_eq!(event.channel_id.as_deref(), Some("general"));
        let id = event.entity_id.clone();
        let row = board_row(&db, &id);
        assert_eq!(row.id, id);
        assert_eq!(row.title, "Build the parser");
        assert_eq!(row.status, "pending");
        assert_eq!(row.version, 1);
        assert_eq!(row.device_id, "desktop");
        assert_eq!(row.description.as_deref(), Some("details"));
        assert_eq!(row.owner_id.as_deref(), Some("codex"));
        assert_eq!(row.partner_id.as_deref(), Some("codex"));
        assert!(row.blocked_by.is_empty());
        assert!(row.updated_at > 0);
        assert_eq!(
            db.query_row("SELECT status FROM task WHERE id=?", [&id], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "pending"
        );
    }

    #[test]
    fn create_task_validates_title_description_dependencies_and_owner() {
        let mut db = fixture();
        let cmd = |channel: &str,
                   title: &str,
                   description: Option<&str>,
                   blocked_by: Option<Vec<&str>>,
                   owner: Option<&str>| {
            Action::CreateTask(
                channel.into(),
                CreateTask {
                    request_id: "bad".into(),
                    title: title.into(),
                    description: description.map(Into::into),
                    blocked_by: blocked_by.map(|v| v.into_iter().map(String::from).collect()),
                    owner_id: owner.map(Into::into),
                },
            )
        };
        assert!(matches!(
            apply(&mut db, cmd("nope", "ok", None, None, None), actor()),
            Err(Error::Missing)
        ));
        assert!(matches!(
            apply(&mut db, cmd("general", "", None, None, None), actor()),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(&mut db, cmd("general", "   ", None, None, None), actor()),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(&mut db, cmd("general", "a\nb", None, None, None), actor()),
            Err(Error::Invalid)
        ));
        let long_title = "x".repeat(201);
        assert!(matches!(
            apply(
                &mut db,
                cmd("general", &long_title, None, None, None),
                actor()
            ),
            Err(Error::Invalid)
        ));
        let long_desc = "d".repeat(4001);
        assert!(matches!(
            apply(
                &mut db,
                cmd("general", "ok", Some(&long_desc), None, None),
                actor()
            ),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(
                &mut db,
                cmd("general", "ok", None, Some(vec!["missing"]), None),
                actor()
            ),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(
                &mut db,
                cmd("general", "ok", None, Some(vec!["", "x"]), None),
                actor()
            ),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(
                &mut db,
                cmd("general", "ok", None, Some(vec!["x"; 51]), None),
                actor()
            ),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(
                &mut db,
                cmd("general", "ok", None, None, Some("nobody")),
                actor()
            ),
            Err(Error::Invalid)
        ));
        // claude is in home (general) but not in lab; direct only accepts codex.
        assert!(matches!(
            apply(
                &mut db,
                cmd("lab", "ok", None, None, Some("claude")),
                actor()
            ),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(
                &mut db,
                cmd("direct", "ok", None, None, Some("claude")),
                actor()
            ),
            Err(Error::Invalid)
        ));
        let lab = apply(
            &mut db,
            Action::CreateTask(
                "lab".into(),
                CreateTask {
                    request_id: "lab-ok".into(),
                    title: "Lab task".into(),
                    description: None,
                    blocked_by: None,
                    owner_id: Some("codex".into()),
                },
            ),
            actor(),
        )
        .unwrap()
        .entity_id;
        let direct = apply(
            &mut db,
            Action::CreateTask(
                "direct".into(),
                CreateTask {
                    request_id: "direct-ok".into(),
                    title: "Direct task".into(),
                    description: None,
                    blocked_by: None,
                    owner_id: Some("codex".into()),
                },
            ),
            actor(),
        )
        .unwrap()
        .entity_id;
        // Dependencies must belong to the same channel.
        assert!(matches!(
            apply(
                &mut db,
                cmd("general", "ok", None, Some(vec![&lab]), None),
                actor()
            ),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(
                &mut db,
                cmd("general", "ok", None, Some(vec![&direct]), None),
                actor()
            ),
            Err(Error::Invalid)
        ));
        let a = create(&mut db, "a", "A");
        let b = create(&mut db, "b", "B");
        let t = board_row(&db, &b).updated_at;
        assert!(matches!(
            apply(&mut db, blocked_cmd("dup", &b, &[&a, &a], t), actor()),
            Err(Error::Invalid)
        ));
    }

    #[test]
    fn set_status_follows_transition_rules_and_optimistic_revision() {
        let mut db = fixture();
        let id = create(&mut db, "c", "Task");
        let t0 = board_row(&db, &id).updated_at;

        assert!(matches!(
            apply(
                &mut db,
                status_cmd("s0", "missing", "completed", 0),
                actor()
            ),
            Err(Error::Missing)
        ));
        assert!(matches!(
            apply(&mut db, status_cmd("s1", &id, "done", t0), actor()),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(&mut db, status_cmd("s2", &id, "completed", t0 - 1), actor()),
            Err(Error::Revision)
        ));
        assert_eq!(board_row(&db, &id).updated_at, t0);

        // Same status is a harmless success that advances the revision.
        let e = apply(&mut db, status_cmd("s3", &id, "pending", t0), actor()).unwrap();
        assert_eq!(e.entity_id, id);
        let t1 = board_row(&db, &id).updated_at;
        assert!(t1 > t0);

        let t2 = set_status_ok(&mut db, "s4", &id, "in_progress");
        assert_eq!(board_row(&db, &id).status, "in_progress");
        let t3 = set_status_ok(&mut db, "s5", &id, "pending");
        assert_eq!(board_row(&db, &id).status, "pending");
        let t4 = set_status_ok(&mut db, "s6", &id, "completed");
        assert_eq!(board_row(&db, &id).status, "completed");
        assert!(t2 > t1 && t3 > t2 && t4 > t3);
        // completed -> pending is not allowed; completed -> in_progress reopens.
        assert!(matches!(
            apply(&mut db, status_cmd("s7", &id, "pending", t4), actor()),
            Err(Error::Invalid)
        ));
        let _t5 = set_status_ok(&mut db, "s8", &id, "in_progress");
        assert_eq!(board_row(&db, &id).status, "in_progress");
    }

    #[test]
    fn completing_a_task_requires_all_existing_dependencies_completed() {
        let mut db = fixture();
        let a_id = create(&mut db, "a", "First");
        let b_id = create(&mut db, "b", "Second");
        let b_updated = board_row(&db, &b_id).updated_at;
        apply(
            &mut db,
            blocked_cmd("dep-b", &b_id, &[&a_id], b_updated),
            actor(),
        )
        .unwrap();
        let b_row = board_row(&db, &b_id);
        assert_eq!(b_row.blocked_by, vec![a_id.clone()]);
        assert!(b_row.updated_at > b_updated);

        let before = board_row(&db, &b_id).updated_at;
        assert!(matches!(
            apply(
                &mut db,
                status_cmd("c1", &b_id, "completed", before),
                actor()
            ),
            Err(Error::Revision)
        ));
        assert_eq!(board_row(&db, &b_id).status, "pending");
        assert_eq!(board_row(&db, &b_id).updated_at, before);

        set_status_ok(&mut db, "c2", &a_id, "completed");
        set_status_ok(&mut db, "c3", &b_id, "completed");
        assert_eq!(board_row(&db, &b_id).status, "completed");

        // Dangling legacy dependencies are ignored when checking completion.
        let d_id = create(&mut db, "d", "Legacy");
        db.execute(
            "UPDATE task SET blocked_by='[\"ghost\"]' WHERE id=?",
            [&d_id],
        )
        .unwrap();
        assert_eq!(board_row(&db, &d_id).blocked_by, vec!["ghost".to_string()]);
        set_status_ok(&mut db, "c4", &d_id, "completed");
        assert_eq!(board_row(&db, &d_id).status, "completed");
    }

    #[test]
    fn set_blocked_by_validates_dependencies() {
        let mut db = fixture();
        let a = create(&mut db, "a", "A");
        let b = create(&mut db, "b", "B");
        let lab = apply(
            &mut db,
            Action::CreateTask(
                "lab".into(),
                CreateTask {
                    request_id: "lab".into(),
                    title: "Lab task".into(),
                    description: None,
                    blocked_by: None,
                    owner_id: None,
                },
            ),
            actor(),
        )
        .unwrap()
        .entity_id;
        let t = board_row(&db, &b).updated_at;
        assert!(matches!(
            apply(&mut db, blocked_cmd("d1", &b, &[&b], t), actor()),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(&mut db, blocked_cmd("d2", &b, &["missing"], t), actor()),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(&mut db, blocked_cmd("d3", &b, &[&lab], t), actor()),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(&mut db, blocked_cmd("d4", &b, &[&a, &a], t), actor()),
            Err(Error::Invalid)
        ));
        let many: Vec<&str> = (0..51).map(|_| a.as_str()).collect();
        assert!(matches!(
            apply(&mut db, blocked_cmd("d5", &b, &many, t), actor()),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(&mut db, blocked_cmd("d6", &b, &[&a], t - 1), actor()),
            Err(Error::Revision)
        ));
        assert!(matches!(
            apply(&mut db, blocked_cmd("d7", "missing", &[&a], 0), actor()),
            Err(Error::Missing)
        ));
        assert_eq!(board_row(&db, &b).blocked_by, Vec::<String>::new());

        let e = apply(&mut db, blocked_cmd("d8", &b, &[&a], t), actor()).unwrap();
        assert_eq!(e.entity_id, b);
        let row = board_row(&db, &b);
        assert_eq!(row.blocked_by, vec![a.clone()]);
        assert!(row.updated_at > t);
        apply(&mut db, blocked_cmd("d9", &b, &[], row.updated_at), actor()).unwrap();
        assert!(board_row(&db, &b).blocked_by.is_empty());
    }

    #[test]
    fn set_blocked_by_rejects_cycles() {
        let mut db = fixture();
        let a = create(&mut db, "a", "A");
        let b = create(&mut db, "b", "B");
        let c = create(&mut db, "c", "C");
        let tb = board_row(&db, &b).updated_at;
        apply(&mut db, blocked_cmd("e1", &b, &[&a], tb), actor()).unwrap();
        let tc = board_row(&db, &c).updated_at;
        apply(&mut db, blocked_cmd("e2", &c, &[&b], tc), actor()).unwrap();
        let ta = board_row(&db, &a).updated_at;
        assert!(matches!(
            apply(&mut db, blocked_cmd("e3", &a, &[&c], ta), actor()),
            Err(Error::Invalid)
        ));
        assert!(board_row(&db, &a).blocked_by.is_empty());
        assert_eq!(board_row(&db, &a).updated_at, ta);

        let d = create(&mut db, "d", "D");
        let td = board_row(&db, &d).updated_at;
        apply(&mut db, blocked_cmd("e4", &d, &[&b], td), actor()).unwrap();
        let tb2 = board_row(&db, &b).updated_at;
        assert!(matches!(
            apply(&mut db, blocked_cmd("e5", &b, &[&a, &d], tb2), actor()),
            Err(Error::Invalid)
        ));
        // Unrelated edits still work after a rejected cycle.
        apply(&mut db, blocked_cmd("e6", &b, &[&a], tb2), actor()).unwrap();
    }

    #[test]
    fn assign_changes_owner_only_with_expected_updated_at() {
        let mut db = fixture();
        let id = create(&mut db, "a", "A");
        let t = board_row(&db, &id).updated_at;
        assert!(matches!(
            apply(&mut db, assign_cmd("g1", &id, Some("nobody"), t), actor()),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(
                &mut db,
                assign_cmd("g2", &id, Some("codex"), t - 1),
                actor()
            ),
            Err(Error::Revision)
        ));
        assert!(matches!(
            apply(
                &mut db,
                assign_cmd("g3", "missing", Some("codex"), 0),
                actor()
            ),
            Err(Error::Missing)
        ));
        apply(&mut db, assign_cmd("g4", &id, Some("codex"), t), actor()).unwrap();
        let row = board_row(&db, &id);
        assert_eq!(row.owner_id.as_deref(), Some("codex"));
        assert_eq!(row.partner_id.as_deref(), Some("codex"));
        assert_eq!(row.status, "pending");
        assert!(row.updated_at > t);
        apply(
            &mut db,
            assign_cmd("g5", &id, None, row.updated_at),
            actor(),
        )
        .unwrap();
        let row = board_row(&db, &id);
        assert_eq!(row.owner_id, None);
        assert_eq!(row.partner_id, None);

        // claude is not a member of lab; direct only accepts its own partner.
        let lab = apply(
            &mut db,
            Action::CreateTask(
                "lab".into(),
                CreateTask {
                    request_id: "lab".into(),
                    title: "Lab".into(),
                    description: None,
                    blocked_by: None,
                    owner_id: None,
                },
            ),
            actor(),
        )
        .unwrap()
        .entity_id;
        let lab_updated: i64 = db
            .query_row("SELECT updated_at FROM task WHERE id=?", [&lab], |r| {
                r.get(0)
            })
            .unwrap();
        assert!(matches!(
            apply(
                &mut db,
                assign_cmd("g6", &lab, Some("claude"), lab_updated),
                actor()
            ),
            Err(Error::Invalid)
        ));
        apply(
            &mut db,
            assign_cmd("g7", &lab, Some("codex"), lab_updated),
            actor(),
        )
        .unwrap();
        let direct = apply(
            &mut db,
            Action::CreateTask(
                "direct".into(),
                CreateTask {
                    request_id: "direct".into(),
                    title: "Direct".into(),
                    description: None,
                    blocked_by: None,
                    owner_id: Some("codex".into()),
                },
            ),
            actor(),
        )
        .unwrap()
        .entity_id;
        let direct_updated: i64 = db
            .query_row("SELECT updated_at FROM task WHERE id=?", [&direct], |r| {
                r.get(0)
            })
            .unwrap();
        assert!(matches!(
            apply(
                &mut db,
                assign_cmd("g8", &direct, Some("claude"), direct_updated),
                actor()
            ),
            Err(Error::Invalid)
        ));
        apply(
            &mut db,
            assign_cmd("g9", &direct, Some("codex"), direct_updated),
            actor(),
        )
        .unwrap();
    }

    #[test]
    fn task_actions_are_idempotent_by_request_id() {
        let mut db = fixture();
        let first = apply(&mut db, create_cmd("same", "Once"), actor()).unwrap();
        let again = apply(&mut db, create_cmd("same", "Once"), actor()).unwrap();
        assert_eq!(again.seq, first.seq);
        assert_eq!(again.entity_id, first.entity_id);
        assert_eq!(
            panel(&db, "general", None, None, actor())
                .unwrap()
                .board
                .iter()
                .filter(|r| r.title == "Once")
                .count(),
            1
        );
        assert!(matches!(
            apply(&mut db, create_cmd("same", "Other"), actor()),
            Err(Error::KeyReuse)
        ));
        assert!(matches!(
            apply(
                &mut db,
                create_cmd("same", "Once"),
                DesktopIdentity::fixture("other")
            ),
            Err(Error::KeyReuse)
        ));

        let id = first.entity_id;
        let t = board_row(&db, &id).updated_at;
        let s1 = apply(&mut db, status_cmd("st", &id, "in_progress", t), actor()).unwrap();
        let s2 = apply(&mut db, status_cmd("st", &id, "in_progress", t), actor()).unwrap();
        assert_eq!(s2.seq, s1.seq);
        assert_eq!(db::seq(&db).unwrap(), 2);
        assert_eq!(board_row(&db, &id).status, "in_progress");
    }

    #[test]
    fn legacy_status_strings_are_mapped_on_read_without_rewriting_rows() {
        let db = fixture();
        let cases = [
            ("t1", "done", "completed"),
            ("t2", "closed", "completed"),
            ("t3", "resolved", "completed"),
            ("t4", "complete", "completed"),
            ("t5", "completed", "completed"),
            ("t6", "doing", "in_progress"),
            ("t7", "in_progress", "in_progress"),
            ("t8", "claimed", "in_progress"),
            ("t9", "active", "in_progress"),
            ("t10", "todo", "pending"),
            ("t11", "weird", "pending"),
        ];
        for (id, raw, _) in cases {
            db.execute(
                "INSERT INTO task(id,channel_id,title,version,status,device_id) VALUES(?,'general',?,1,?,'desktop')",
                params![id, format!("Task {id}"), raw],
            )
            .unwrap();
        }
        let board = panel(&db, "general", None, None, actor()).unwrap().board;
        for (id, raw, mapped) in cases {
            let row = board.iter().find(|r| r.id == id).unwrap();
            assert_eq!(row.status, mapped, "{id}");
            let stored: String = db
                .query_row("SELECT status FROM task WHERE id=?", [id], |r| r.get(0))
                .unwrap();
            assert_eq!(stored, raw, "old rows are not rewritten");
        }
        let row = board.iter().find(|r| r.id == "t1").unwrap();
        assert_eq!(row.description, None);
        assert_eq!(row.owner_id, None);
        assert!(row.blocked_by.is_empty());
        assert_eq!(row.updated_at, 0);
        let json = serde_json::to_value(row).unwrap();
        assert_eq!(json["status"], "completed");
        assert!(json.get("description").is_some());
        assert_eq!(json["blockedBy"], json!([]));
        assert_eq!(json["updatedAt"], 0);
        assert!(json.get("ownerId").is_some());
    }

    #[test]
    fn migration_013_backfills_task_columns_from_imported_task_and_keeps_imported_rows() {
        let mut db = Connection::open_in_memory().unwrap();
        // Use the actual migration order. Later command paths (including delete
        // tombstones) must be present when the upgraded task is edited.
        db.execute_batch(crate::db::MIGRATIONS[0]).unwrap();
        db.execute_batch(include_str!("../migrations/demo.sql"))
            .unwrap();
        for sql in &crate::db::MIGRATIONS[1..12] {
            db.execute_batch(sql).unwrap();
        }
        db.execute_batch(
            "INSERT INTO task(id,channel_id,title,version,status,device_id) VALUES('old','general','Old card',1,'done','desktop');
             INSERT INTO imported_task VALUES('old','Legacy details','codex','[\"missing-dep\"]',100,200);",
        )
        .unwrap();
        for sql in &crate::db::MIGRATIONS[12..] {
            db.execute_batch(sql).unwrap();
        }
        let row = board_row(&db, "old");
        assert_eq!(row.status, "completed");
        assert_eq!(row.description.as_deref(), Some("Legacy details"));
        assert_eq!(row.owner_id.as_deref(), Some("codex"));
        assert_eq!(row.partner_id.as_deref(), Some("codex"));
        assert_eq!(row.blocked_by, vec!["missing-dep".to_string()]);
        assert_eq!(row.updated_at, 200);
        let imported: i64 = db
            .query_row("SELECT COUNT(*) FROM imported_task", [], |r| r.get(0))
            .unwrap();
        assert_eq!(imported, 1);
        // A dangling legacy dependency never blocks reads, and completing ignores it.
        apply(
            &mut db,
            status_cmd("s1", "old", "in_progress", 200),
            actor(),
        )
        .unwrap();
        let t = board_row(&db, "old").updated_at;
        apply(&mut db, status_cmd("s2", "old", "completed", t), actor()).unwrap();
        assert_eq!(board_row(&db, "old").status, "completed");
        // SetBlockedBy still validates new values, so the dangling id cannot be re-submitted.
        let t = board_row(&db, "old").updated_at;
        assert!(matches!(
            apply(
                &mut db,
                blocked_cmd("s3", "old", &["missing-dep"], t),
                actor()
            ),
            Err(Error::Invalid)
        ));
    }

    #[test]
    fn panel_pages_older_summaries_with_before_summary_cursor() {
        let db = fixture();
        assert!(
            panel(&db, "general", None, None, actor())
                .unwrap()
                .next_summary
                .is_none()
        );
        for i in 1..=105 {
            db.execute(
                "INSERT INTO round_summary(channel_id,round_id,version,body,created_at,author_partner_id,message_id,read_at,range_start_seq,range_end_seq)
                 VALUES('general',?,1,?,?,?,?,NULL,1,1)",
                params![
                    format!("seed-{i:03}"),
                    format!("body {i}"),
                    100 + i,
                    "p1",
                    format!("m-{i:03}")
                ],
            )
            .unwrap();
        }
        // An older version and a round with no message are never visible or become a cursor.
        db.execute_batch(
            "INSERT INTO round_summary(channel_id,round_id,version,body,created_at,author_partner_id,message_id,read_at,range_start_seq,range_end_seq)
             VALUES('general','seed-105',2,'newest body',300,'p1','m-105b',NULL,1,1),
                    ('general','draft',1,'no message',301,'p1',NULL,NULL,1,1);",
        )
        .unwrap();

        let first = panel(&db, "general", None, None, actor()).unwrap();
        assert_eq!(first.summaries.len(), 100);
        assert_eq!(first.summaries[0].round_id, "seed-105");
        assert_eq!(first.summaries[0].body, "newest body");
        assert_eq!(first.summaries[99].round_id, "seed-006");
        let cursor = first.next_summary.clone().expect("older summaries exist");
        assert!(cursor.parse::<i64>().is_ok(), "cursor is a rowid: {cursor}");
        assert_eq!(first.unread_summaries, 100);

        let second = panel(&db, "general", None, Some(cursor), actor()).unwrap();
        assert_eq!(second.summaries.len(), 5);
        assert_eq!(second.summaries[0].round_id, "seed-005");
        assert_eq!(second.summaries[4].round_id, "seed-001");
        assert!(second.next_summary.is_none());
        // unreadSummaries keeps counting the newest-100 window, not the older page.
        assert_eq!(second.unread_summaries, 100);

        // Bad cursors: non-numeric, unknown rowid, or a rowid that belongs to another channel.
        assert!(matches!(
            panel(&db, "general", None, Some("not-a-rowid".into()), actor()),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            panel(&db, "general", None, Some("999999".into()), actor()),
            Err(Error::Invalid)
        ));
        db.execute_batch(
            "INSERT INTO round_summary(channel_id,round_id,version,body,created_at,author_partner_id,message_id,read_at,range_start_seq,range_end_seq)
             VALUES('lab','lab-seed',1,'lab body',1,'p1','m-lab',NULL,1,1);",
        )
        .unwrap();
        let lab_cursor: i64 = db
            .query_row(
                "SELECT rowid FROM round_summary WHERE channel_id='lab' AND round_id='lab-seed'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(matches!(
            panel(&db, "general", None, Some(lab_cursor.to_string()), actor()),
            Err(Error::Invalid)
        ));
    }

    #[test]
    fn answer_with_reply_sends_directed_quoted_message_and_queues_asker_run() {
        let mut db = fixture();
        db.execute_batch(
            "INSERT INTO question(id,channel_id,partner_id,body,state,reply,options,source_message_id)
             VALUES('q1','general','codex','要用哪一个资料库？','open',NULL,'[\"SQLite\",\"PostgreSQL\"]','m');
             UPDATE channel SET channel_seq=1 WHERE id='general';",
        )
        .unwrap();
        let event = apply(
            &mut db,
            Action::Answer(
                "q1".into(),
                Answer {
                    request_id: "ans-1".into(),
                    reply: Some("PostgreSQL".into()),
                    choice: None,
                },
            ),
            actor(),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(&event.kind).unwrap(),
            json!("collaborationChanged")
        );
        assert_eq!(event.entity_id, "q1");
        assert_eq!(event.channel_id.as_deref(), Some("general"));

        let (state, reply, options, source) = db
            .query_row(
                "SELECT state,reply,options,source_message_id FROM question WHERE id='q1'",
                [],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, Option<String>>(3)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(state, "answered");
        assert_eq!(reply.as_deref(), Some("PostgreSQL"));
        assert_eq!(options.as_deref(), Some("[\"SQLite\",\"PostgreSQL\"]"));
        assert_eq!(source.as_deref(), Some("m"));

        // The answer goes out under the user's name, quoting the partner's source message.
        let (mid, author, author_name, text, quote, seq) = db
            .query_row(
                "SELECT id,author_id,author_name,text,reply_to,channel_seq FROM message
                 WHERE channel_id='general' AND text='PostgreSQL'",
                [],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, i64>(5)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(author, "owner");
        assert_eq!(author_name, "You");
        assert_eq!(text, "PostgreSQL");
        assert_eq!(quote.as_deref(), Some("m"));
        assert_eq!(seq, 2);

        // Only the asking partner is addressed, and their run is queued on the answer message.
        let recipients: Vec<String> = db
            .prepare("SELECT partner_id FROM recipient WHERE message_id=?")
            .unwrap()
            .query_map([&mid], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(recipients, vec!["codex".to_string()]);
        let (run_partner, run_status, run_kind) = db
            .query_row(
                "SELECT r.partner_id,r.status,m.kind FROM run r JOIN message m ON m.id=r.message_id
                 WHERE r.message_id=?",
                [&mid],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(run_partner, "codex");
        assert_eq!(run_status, "queued");
        assert_eq!(run_kind, "text");
    }

    #[test]
    fn answer_without_reply_does_not_send_or_queue_anything() {
        let mut db = fixture();
        db.execute_batch(
            "INSERT INTO question(id,channel_id,partner_id,body,state,reply,options,source_message_id)
             VALUES('q2','general','codex','要不要归档？','open',NULL,NULL,'m');",
        )
        .unwrap();
        let count = |db: &Connection, table: &str| -> i64 {
            db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                .unwrap()
        };
        let before_messages = count(&db, "message");
        let before_runs = count(&db, "run");
        let before_recipients = count(&db, "recipient");
        apply(
            &mut db,
            Action::Answer(
                "q2".into(),
                Answer {
                    request_id: "ans-2".into(),
                    reply: None,
                    choice: None,
                },
            ),
            actor(),
        )
        .unwrap();
        let state: String = db
            .query_row("SELECT state FROM question WHERE id='q2'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(state, "dismissed");
        assert_eq!(count(&db, "message"), before_messages);
        assert_eq!(count(&db, "run"), before_runs);
        assert_eq!(count(&db, "recipient"), before_recipients);

        // Answering a closed question again is a conflict and changes nothing.
        assert!(matches!(
            apply(
                &mut db,
                Action::Answer(
                    "q2".into(),
                    Answer {
                        request_id: "ans-3".into(),
                        reply: Some("好".into()),
                        choice: None,
                    },
                ),
                actor(),
            ),
            Err(Error::Revision)
        ));
        assert_eq!(count(&db, "message"), before_messages);
        assert_eq!(count(&db, "run"), before_runs);
    }

    #[test]
    fn imported_card_answer_with_reply_also_sends_without_quote() {
        let mut db = fixture();
        db.execute_batch(
            "INSERT INTO imported_card(id,channel_id,partner_id,kind,body,state,created_at)
             VALUES('ic1','general','codex','ask','旧问题','open',1);
             UPDATE channel SET channel_seq=1 WHERE id='general';",
        )
        .unwrap();
        apply(
            &mut db,
            Action::Answer(
                "ic1".into(),
                Answer {
                    request_id: "ans-4".into(),
                    reply: Some("旧答案".into()),
                    choice: None,
                },
            ),
            actor(),
        )
        .unwrap();
        let (mid, text, quote) = db
            .query_row(
                "SELECT id,text,reply_to FROM message WHERE channel_id='general' AND text='旧答案'",
                [],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(text, "旧答案");
        assert!(quote.is_none());
        let recipients: Vec<String> = db
            .prepare("SELECT partner_id FROM recipient WHERE message_id=?")
            .unwrap()
            .query_map([&mid], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(recipients, vec!["codex".to_string()]);
        let status: String = db
            .query_row("SELECT status FROM run WHERE message_id=?", [&mid], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(status, "queued");
        let state: String = db
            .query_row("SELECT state FROM imported_card WHERE id='ic1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(state, "answered");
    }

    #[test]
    fn open_questions_return_options_when_present_and_omit_them_otherwise() {
        let db = fixture();
        db.execute_batch(
            "INSERT INTO question(id,channel_id,partner_id,body,state,reply,options,source_message_id)
             VALUES('qa','general','codex','带选项','open',NULL,'[\"甲\",\"乙\"]','m'),
                   ('qb','general','codex','无选项','open',NULL,NULL,'m'),
                   ('qc','general','codex','坏选项','open',NULL,'not json',NULL);",
        )
        .unwrap();
        let rows = crate::collaboration_reads::open_questions(&db, "general", 20).unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(
            rows[0].options,
            Some(vec!["甲".to_string(), "乙".to_string()])
        );
        assert_eq!(rows[1].options, None);
        assert_eq!(rows[2].options, None);
        let json = serde_json::to_value(&rows[1]).unwrap();
        assert!(json.get("options").is_none());
        let json = serde_json::to_value(&rows[0]).unwrap();
        assert_eq!(json["options"], json!(["甲", "乙"]));
    }

    fn seed_submission(db: &Connection, id: &str, text_source: &str) {
        db.execute_batch(&format!(
            "INSERT INTO task(id,channel_id,title,version,status,device_id,created_at,updated_at)
             VALUES('t1','general','结算页重做',1,'pending','desktop',1,1);
             INSERT INTO submission_report(id,channel_id,partner_id,task_id,title,summary,commit_ref,files_json,state,version,source_message_id,created_at)
             VALUES('{id}','general','codex','t1','结算页重做','第一版','abc1234','[\"src/a.ts\"]','submitted',1,'{text_source}',1);"
        ))
        .unwrap();
    }

    #[test]
    fn review_accept_marks_submission_accepted_without_sending_or_queueing() {
        let mut db = fixture();
        seed_submission(&db, "s1", "m");
        db.execute_batch("UPDATE channel SET channel_seq=1 WHERE id='general';")
            .unwrap();
        let count = |db: &Connection, table: &str| -> i64 {
            db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                .unwrap()
        };
        let before_messages = count(&db, "message");
        let before_runs = count(&db, "run");
        let before_recipients = count(&db, "recipient");
        let event = apply(
            &mut db,
            Action::ReviewSubmission(
                "s1".into(),
                ReviewSubmission {
                    request_id: "rev-1".into(),
                    decision: "accept".into(),
                    reply: None,
                },
            ),
            actor(),
        )
        .unwrap();
        assert_eq!(
            serde_json::to_value(&event.kind).unwrap(),
            json!("collaborationChanged")
        );
        assert_eq!(event.entity_id, "s1");
        assert_eq!(event.channel_id.as_deref(), Some("general"));
        let (state, note, reviewed_at) = db
            .query_row(
                "SELECT state,review_note,reviewed_at FROM submission_report WHERE id='s1'",
                [],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, Option<i64>>(2)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(state, "accepted");
        assert_eq!(note, None);
        assert!(reviewed_at.is_some_and(|t| t > 1));
        assert_eq!(count(&db, "message"), before_messages);
        assert_eq!(count(&db, "run"), before_runs);
        assert_eq!(count(&db, "recipient"), before_recipients);

        // Already accepted: a second review (accept or return) is rejected and changes nothing.
        assert!(matches!(
            apply(
                &mut db,
                Action::ReviewSubmission(
                    "s1".into(),
                    ReviewSubmission {
                        request_id: "rev-2".into(),
                        decision: "return".into(),
                        reply: Some("退回".into()),
                    },
                ),
                actor(),
            ),
            Err(Error::AlreadyReviewed)
        ));
        assert_eq!(count(&db, "message"), before_messages);
        assert_eq!(count(&db, "run"), before_runs);
    }

    #[test]
    fn review_return_requires_note_and_sends_directed_quoted_message_queueing_submitter() {
        let mut db = fixture();
        seed_submission(&db, "s2", "m");
        db.execute_batch("UPDATE channel SET channel_seq=1 WHERE id='general';")
            .unwrap();
        let count = |db: &Connection, table: &str| -> i64 {
            db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                .unwrap()
        };
        let before_messages = count(&db, "message");
        let before_runs = count(&db, "run");

        // Return needs a non-empty note; accept must not carry one; bad decision is invalid.
        for (decision, reply) in [
            ("return", None),
            ("return", Some("   ".to_string())),
            ("accept", Some("多余".to_string())),
            ("delete", None),
        ] {
            assert!(matches!(
                apply(
                    &mut db,
                    Action::ReviewSubmission(
                        "s2".into(),
                        ReviewSubmission {
                            request_id: "rev-bad".into(),
                            decision: decision.into(),
                            reply,
                        },
                    ),
                    actor(),
                ),
                Err(Error::Invalid)
            ));
        }
        assert_eq!(count(&db, "message"), before_messages);

        let event = apply(
            &mut db,
            Action::ReviewSubmission(
                "s2".into(),
                ReviewSubmission {
                    request_id: "rev-3".into(),
                    decision: "return".into(),
                    reply: Some("请补测试再交".into()),
                },
            ),
            actor(),
        )
        .unwrap();
        assert_eq!(event.entity_id, "s2");
        let (state, note) = db
            .query_row(
                "SELECT state,review_note FROM submission_report WHERE id='s2'",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .unwrap();
        assert_eq!(state, "returned");
        assert_eq!(note.as_deref(), Some("请补测试再交"));

        let (mid, author, author_name, text, quote, seq) = db
            .query_row(
                "SELECT id,author_id,author_name,text,reply_to,channel_seq FROM message
                 WHERE channel_id='general' AND text='请补测试再交'",
                [],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, i64>(5)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(author, "owner");
        assert_eq!(author_name, "You");
        assert_eq!(text, "请补测试再交");
        assert_eq!(quote.as_deref(), Some("m"));
        assert_eq!(seq, 2);
        let recipients: Vec<String> = db
            .prepare("SELECT partner_id FROM recipient WHERE message_id=?")
            .unwrap()
            .query_map([&mid], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(recipients, vec!["codex".to_string()]);
        let (run_partner, run_status) = db
            .query_row(
                "SELECT partner_id,status FROM run WHERE message_id=?",
                [&mid],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .unwrap();
        assert_eq!(run_partner, "codex");
        assert_eq!(run_status, "queued");
        assert_eq!(count(&db, "message"), before_messages + 1);
        assert_eq!(count(&db, "run"), before_runs + 1);

        // A returned submission cannot be reviewed again either.
        assert!(matches!(
            apply(
                &mut db,
                Action::ReviewSubmission(
                    "s2".into(),
                    ReviewSubmission {
                        request_id: "rev-4".into(),
                        decision: "accept".into(),
                        reply: None,
                    },
                ),
                actor(),
            ),
            Err(Error::AlreadyReviewed)
        ));
        assert_eq!(count(&db, "message"), before_messages + 1);
    }

    #[test]
    fn review_return_with_removed_partner_records_only_and_missing_submission_is_not_found() {
        let mut db = fixture();
        seed_submission(&db, "s3", "m");
        db.execute_batch(
            "DELETE FROM hidden_member WHERE team_id='home' AND partner_id='codex';
             DELETE FROM team_override WHERE team_id='home' AND partner_id='codex';
             DELETE FROM channel WHERE team_id='home' AND kind='direct' AND partner_id='codex';
             DELETE FROM membership WHERE team_id='home' AND partner_id='codex';",
        )
        .unwrap();
        let count = |db: &Connection, table: &str| -> i64 {
            db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
                .unwrap()
        };
        let before_messages = count(&db, "message");
        let before_runs = count(&db, "run");
        apply(
            &mut db,
            Action::ReviewSubmission(
                "s3".into(),
                ReviewSubmission {
                    request_id: "rev-5".into(),
                    decision: "return".into(),
                    reply: Some("退回但没有权限".into()),
                },
            ),
            actor(),
        )
        .unwrap();
        let (state, note) = db
            .query_row(
                "SELECT state,review_note FROM submission_report WHERE id='s3'",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .unwrap();
        assert_eq!(state, "returned");
        assert_eq!(note.as_deref(), Some("退回但没有权限"));
        assert_eq!(count(&db, "message"), before_messages);
        assert_eq!(count(&db, "run"), before_runs);

        assert!(matches!(
            apply(
                &mut db,
                Action::ReviewSubmission(
                    "nope".into(),
                    ReviewSubmission {
                        request_id: "rev-6".into(),
                        decision: "accept".into(),
                        reply: None,
                    },
                ),
                actor(),
            ),
            Err(Error::Missing)
        ));
    }
}
