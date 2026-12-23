//! S231 (G1) goal board — task tree fields, goal channel fields and reads.
//!
//! Routes added here:
//! - `POST /v1/internal/team/goal` (`TeamGoal { runId, channelId, partnerId }`) → `GoalView`.
//!   Internal, bearer-protected, the run must belong to the channel and the partner must be
//!   an active member (same check as the other `/v1/internal/team/*` routes). Business
//!   refusals are HTTP 200 `{error, status}` like `peer_tasks`.
//! - `GET  /v1/channels/{channel}/goal` → `GoalView` (desktop board/panel read).
//! - `POST /v1/channels/{channel}/goal` (`GoalPatch { goalTitle?, autopilot? }`) → `GoalView`.
//!   Desktop write for the goal title and the autopilot switch; toggling autopilot inserts
//!   the channel system line 「已暂停自动分配」/「已继续自动分配」.
//!
//! `GoalView.tasks` is a flat list (max 200) with `parent_id` + `position`; the caller builds
//! the tree. Ordering is `position ASC, created_at ASC, id ASC`.

use std::collections::HashSet;

use axum::Json;
use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use serde_json::json;

use crate::collaboration_reads::{canonical_status, parse_blocked_by};
use crate::commands::Change;
use crate::http::{App, Body, parse};
use crate::peer_dispatch;
use crate::wire::{ChecklistItem, GoalPatch, GoalView, TeamGoal, TeamTaskRow};
use crate::{Error, Result};

/// A task chain may have at most 3 layers (root = 1, child = 2, grandchild = 3).
pub(crate) const MAX_TASK_DEPTH: usize = 3;
/// Checklist: 0..=8 steps, each title 1..=40 chars.
pub(crate) const CHECKLIST_MAX: usize = 8;
pub(crate) const CHECKLIST_TITLE_MAX: usize = 40;
/// Goal title: 1..=200 chars after trimming (`goalTitle: ""` clears it).
pub(crate) const GOAL_TITLE_MAX: usize = 200;
/// `goal_view` returns at most 200 task rows.
pub(crate) const GOAL_TASKS_LIMIT: usize = 200;
/// `task_update.note` (交件说明), 0..=2000 chars; empty clears it.
pub(crate) const SUBMISSION_NOTE_MAX: usize = 2000;

/// Column list shared by every `task` → `TeamTaskRow` reader. Keep in sync with
/// `TaskRaw::from_row`.
pub(crate) const TASK_COLUMNS: &str = "id,title,status,owner_id,blocked_by,updated_at,parent_id,position,checklist,needs_review,review_state,reviewer_id,review_round,review_note,description,submission_note,review_base_updated_at";

/// Ordering used by the goal board reads (`position` first, then creation order).
pub(crate) const ORDER_GOAL: &str = "position ASC, created_at ASC, id ASC";

/// One `task` row with the columns from 028, before turning ids into display names.
pub(crate) struct TaskRaw {
    pub id: String,
    pub title: String,
    pub status: String,
    pub owner_id: Option<String>,
    pub blocked_by: String,
    pub updated_at: i64,
    pub parent_id: Option<String>,
    pub position: i64,
    pub checklist: Option<String>,
    pub needs_review: i64,
    pub review_state: String,
    pub reviewer_id: Option<String>,
    pub review_round: i64,
    pub review_note: Option<String>,
    pub description: Option<String>,
    pub submission_note: Option<String>,
    /// S247 高3: the task revision (`updated_at`) snapshotted when the review was sent out.
    pub review_base_updated_at: Option<i64>,
}

impl TaskRaw {
    fn from_row(r: &Row<'_>) -> rusqlite::Result<TaskRaw> {
        Ok(TaskRaw {
            id: r.get(0)?,
            title: r.get(1)?,
            status: r.get(2)?,
            owner_id: r.get(3)?,
            blocked_by: r.get(4)?,
            updated_at: r.get(5)?,
            parent_id: r.get(6)?,
            position: r.get(7)?,
            checklist: r.get(8)?,
            needs_review: r.get(9)?,
            review_state: r.get(10)?,
            reviewer_id: r.get(11)?,
            review_round: r.get(12)?,
            review_note: r.get(13)?,
            description: r.get(14)?,
            submission_note: r.get(15)?,
            review_base_updated_at: r.get(16)?,
        })
    }
}

pub(crate) fn read_raw(tx: &Connection, channel_id: &str, id: &str) -> Result<Option<TaskRaw>> {
    let sql = format!("SELECT {TASK_COLUMNS} FROM task WHERE id=?1 AND channel_id=?2");
    Ok(tx
        .query_row(&sql, params![id, channel_id], TaskRaw::from_row)
        .optional()?)
}

pub(crate) fn list_raw(
    tx: &Connection,
    channel_id: &str,
    order: &str,
    limit: i64,
) -> Result<Vec<TaskRaw>> {
    let sql =
        format!("SELECT {TASK_COLUMNS} FROM task WHERE channel_id=?1 ORDER BY {order} LIMIT ?2");
    let mut stmt = tx.prepare(&sql)?;
    let rows = stmt
        .query_map(params![channel_id, limit], TaskRaw::from_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

pub(crate) fn canonical_review_state(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "waiting" => "waiting",
        "reviewing" => "reviewing",
        "changes" => "changes",
        "passed" => "passed",
        _ => "none",
    }
}

/// `checklist` is stored as JSON text; corrupt or missing data reads as an empty list.
pub(crate) fn parse_checklist(raw: Option<&str>) -> Vec<ChecklistItem> {
    raw.and_then(|s| serde_json::from_str::<Vec<ChecklistItem>>(s).ok())
        .unwrap_or_default()
}

/// 0..=8 items, each title trimmed to 1..=40 chars with no control characters.
pub(crate) fn clean_checklist(items: &[ChecklistItem]) -> Result<Vec<ChecklistItem>> {
    if items.len() > CHECKLIST_MAX {
        return Err(Error::Invalid);
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let title = item.title.trim();
        if title.is_empty()
            || title.chars().count() > CHECKLIST_TITLE_MAX
            || title.chars().any(char::is_control)
        {
            return Err(Error::Invalid);
        }
        out.push(ChecklistItem {
            title: title.to_owned(),
            done: item.done,
        });
    }
    Ok(out)
}

pub(crate) fn checklist_json(items: &[ChecklistItem]) -> Result<String> {
    serde_json::to_string(items).map_err(|_| Error::Storage)
}

/// `task_update.note` (交件说明). Empty / whitespace clears it (`None`).
pub(crate) fn clean_note(raw: &str) -> Result<Option<String>> {
    if raw
        .chars()
        .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err(Error::Invalid);
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > SUBMISSION_NOTE_MAX {
        return Err(Error::Invalid);
    }
    Ok(Some(trimmed.to_owned()))
}

/// Validates `parent_id` against the task tree of `channel_id`:
/// - `None` / blank = top level;
/// - the parent must exist in the same channel;
/// - the new task would be at most layer 3 (`MAX_TASK_DEPTH`);
/// - `self_id` (when moving an existing task) must not be the parent or one of its ancestors.
pub(crate) fn clean_parent(
    tx: &Connection,
    channel_id: &str,
    raw: Option<&str>,
    self_id: Option<&str>,
) -> Result<Option<String>> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let pid = raw.trim();
    if pid.is_empty() {
        return Ok(None);
    }
    if pid.chars().count() > 128
        || pid.chars().any(|c| c.is_whitespace() || c.is_control())
        || self_id == Some(pid)
    {
        return Err(Error::Invalid);
    }
    let mut cursor = Some(pid.to_owned());
    let mut depth = 0usize;
    let mut seen: HashSet<String> = HashSet::new();
    while let Some(cur) = cursor {
        if !seen.insert(cur.clone()) {
            return Err(Error::Invalid);
        }
        let found: Option<Option<String>> = tx
            .query_row(
                "SELECT parent_id FROM task WHERE id=?1 AND channel_id=?2",
                params![cur, channel_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(parent_of_cur) = found else {
            return Err(Error::Invalid);
        };
        depth += 1;
        if depth >= MAX_TASK_DEPTH {
            return Err(Error::Invalid);
        }
        if self_id.is_some_and(|s| parent_of_cur.as_deref() == Some(s)) {
            return Err(Error::Invalid);
        }
        cursor = parent_of_cur;
    }
    Ok(Some(pid.to_owned()))
}

/// New tasks are appended at the end of their siblings (`MAX(position) + 1`).
pub(crate) fn next_position(
    tx: &Connection,
    channel_id: &str,
    parent_id: Option<&str>,
) -> Result<i64> {
    let max: Option<i64> = tx.query_row(
        "SELECT MAX(position) FROM task WHERE channel_id=?1 AND parent_id IS ?2",
        params![channel_id, parent_id],
        |r| r.get(0),
    )?;
    Ok(max.map_or(0, |p| p + 1))
}

pub(crate) fn task_row(tx: &Connection, channel_id: &str, raw: &TaskRaw) -> TeamTaskRow {
    TeamTaskRow {
        id: raw.id.clone(),
        title: raw.title.clone(),
        status: canonical_status(&raw.status).to_owned(),
        owner: raw
            .owner_id
            .as_deref()
            .map(|pid| peer_dispatch::partner_display(tx, channel_id, pid)),
        blocked_by: parse_blocked_by(&raw.blocked_by),
        updated_at: raw.updated_at,
        parent_id: raw.parent_id.clone(),
        position: raw.position,
        checklist: parse_checklist(raw.checklist.as_deref()),
        needs_review: raw.needs_review != 0,
        review_state: canonical_review_state(&raw.review_state).to_owned(),
        reviewer: raw
            .reviewer_id
            .as_deref()
            .map(|pid| peer_dispatch::partner_display(tx, channel_id, pid)),
        review_round: raw.review_round,
        review_note: raw.review_note.clone(),
        description: raw.description.clone(),
        submission_note: raw.submission_note.clone(),
        // Only the desktop read enriches these fields. Keep agent responses free of run ids.
        owner_id: None,
        reviewer_id: None,
        assign_run_id: None,
        review_run_id: None,
        previous_owner_id: None,
        created_by: None,
        batch_id: None,
        created_at: None,
        started_at: None,
        completed_at: None,
        interruption_reason: None,
    }
}

pub(crate) fn read_task_row(
    tx: &Connection,
    channel_id: &str,
    id: &str,
) -> Result<Option<TeamTaskRow>> {
    Ok(read_raw(tx, channel_id, id)?.map(|raw| task_row(tx, channel_id, &raw)))
}

fn team_channel(tx: &Connection, channel_id: &str) -> Result<Option<(Option<String>, i64)>> {
    Ok(tx
        .query_row(
            "SELECT goal_title, autopilot FROM channel WHERE id=?1 AND kind='team'",
            [channel_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

/// `GoalView` of a team channel: goal title, autopilot flag and the task list (≤ 200).
pub(crate) fn goal_view(tx: &Connection, channel_id: &str) -> Result<GoalView> {
    let Some((goal_title, autopilot)) = team_channel(tx, channel_id)? else {
        return Err(Error::Missing);
    };
    let tasks = list_raw(tx, channel_id, ORDER_GOAL, GOAL_TASKS_LIMIT as i64)?
        .iter()
        .map(|raw| task_row(tx, channel_id, raw))
        .collect();
    Ok(GoalView {
        goal_title,
        autopilot: autopilot != 0,
        tasks,
    })
}

/// `""` clears the goal title; otherwise trimmed 1..=200 chars with no control characters.
pub(crate) fn clean_goal_title(raw: &str) -> Result<Option<String>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > GOAL_TITLE_MAX || trimmed.chars().any(char::is_control) {
        return Err(Error::Invalid);
    }
    Ok(Some(trimmed.to_owned()))
}

/// Desktop goal patch: goal title and/or autopilot. Off→on also runs the goal tick (G1b).
pub(crate) fn patch_goal(
    tx: &Transaction<'_>,
    channel_id: &str,
    patch: &GoalPatch,
    now: i64,
) -> Result<GoalView> {
    if patch.goal_title.is_none() && patch.autopilot.is_none() {
        return Err(Error::Invalid);
    }
    crate::db::require_live_channel(tx, channel_id)?;
    let Some((old_title, old_autopilot)) = team_channel(tx, channel_id)? else {
        return Err(Error::Missing);
    };
    let was_on = old_autopilot != 0;
    let new_title = match &patch.goal_title {
        Some(raw) => clean_goal_title(raw)?,
        None => old_title.clone(),
    };
    let new_on = patch.autopilot.unwrap_or(was_on);
    if new_title != old_title || new_on != was_on {
        tx.execute(
            "UPDATE channel SET goal_title=?1, autopilot=?2 WHERE id=?3",
            params![new_title, if new_on { 1i64 } else { 0 }, channel_id],
        )?;
        Change::Collaboration(channel_id, channel_id).append(tx, now, None)?;
    }
    if patch.autopilot == Some(true) && !was_on {
        peer_dispatch::insert_system_notice_tx(tx, channel_id, "已继续自动分配", None, None, now)?;
        // S231 (G1b): turning autopilot back on is one of the dispatch tick triggers.
        crate::goal_flow::tick_tx(tx, channel_id, now)?;
    } else if patch.autopilot == Some(false) && was_on {
        peer_dispatch::insert_system_notice_tx(tx, channel_id, "已暂停自动分配", None, None, now)?;
    }
    goal_view(tx, channel_id)
}

fn goal_for_run(tx: &Connection, input: &TeamGoal) -> Result<Option<GoalView>> {
    if !peer_dispatch::is_valid_id(&input.run_id)
        || !peer_dispatch::is_channel_id(&input.channel_id)
        || !peer_dispatch::is_valid_id(&input.partner_id)
    {
        return Err(Error::Invalid);
    }
    let Some(_team_id) =
        peer_dispatch::verify_sender_tx(tx, &input.run_id, &input.channel_id, &input.partner_id)?
    else {
        return Ok(None);
    };
    Ok(Some(goal_view(tx, &input.channel_id)?))
}

fn refused(code: &'static str, status: u16) -> Response {
    Json(json!({ "error": code, "status": status })).into_response()
}

/// `POST /v1/internal/team/goal` — internal, called by the main-process tool broker.
pub(crate) async fn goal_http(State(app): State<App>, body: Body<TeamGoal>) -> Response {
    let input = match parse(body) {
        Ok(value) => value,
        Err(e) => return e.into_response(),
    };
    let outcome = app
        .db
        .mutate(move |db| {
            let tx = db.transaction()?;
            let view = goal_for_run(&tx, &input)?;
            tx.commit()?;
            Ok(view)
        })
        .await;
    match outcome {
        Ok(Some(view)) => Json(view).into_response(),
        Ok(None) => refused("FORBIDDEN", 403),
        Err(e) => e.into_response(),
    }
}

/// Observe changes in the live service, including an owner being released before a
/// replacement is chosen. Never infer transfers from free-form chat or persist them on disk.
pub(crate) fn watch_transfers(tx: &Connection) -> rusqlite::Result<()> {
    tx.execute_batch(
        "CREATE TEMP TABLE last_owner (task_id TEXT PRIMARY KEY, partner TEXT NOT NULL) STRICT;
         CREATE TEMP TRIGGER work_handoff AFTER UPDATE OF owner_id ON main.task
         WHEN OLD.owner_id IS NOT NULL AND OLD.owner_id IS NOT NEW.owner_id
         BEGIN
           INSERT INTO last_owner VALUES (OLD.id, OLD.owner_id)
             ON CONFLICT(task_id) DO UPDATE SET partner=excluded.partner;
         END;
         CREATE TEMP TRIGGER work_cleanup AFTER DELETE ON main.task
         BEGIN DELETE FROM last_owner WHERE task_id=OLD.id; END;",
    )
}

// Nonzero holds already block automatic assignment and duty takeover. Only
// a restart hold can be resumed through the desktop resume action.
pub(crate) const RESTART_HOLD: i64 = 2;

/// Bind a card to a specific active run. Display names are not identity, and a
/// manual assignment can replace the owner while a prior run still exists.
fn with_assignments(tx: &Connection, channel: &str, mut view: GoalView) -> Result<GoalView> {
    let mut query = tx.prepare(
        "SELECT t.owner_id, t.reviewer_id, a.id, r.id, l.partner,
                t.created_by, t.batch_id, NULLIF(t.created_at,0), t.started_at, t.completed_at, t.auto_hold
           FROM task t LEFT JOIN last_owner l ON l.task_id=t.id AND l.partner<>t.owner_id
           LEFT JOIN run a ON a.id=t.assign_run_id AND a.partner_id=t.owner_id AND a.status IN ('queued','running')
           LEFT JOIN run r ON r.id=t.review_run_id AND r.partner_id=t.reviewer_id AND r.status IN ('queued','running')
          WHERE t.id=?1 AND t.channel_id=?2",
    )?;
    for task in &mut view.tasks {
        let mut rows = query.query(params![task.id, channel])?;
        if let Some(row) = rows.next()? {
            task.owner_id = row.get(0)?;
            task.reviewer_id = row.get(1)?;
            task.assign_run_id = row.get(2)?;
            task.review_run_id = row.get(3)?;
            task.previous_owner_id = row.get(4)?;
            task.created_by = row.get(5)?;
            task.batch_id = row.get(6)?;
            task.created_at = row.get(7)?;
            task.started_at = row.get(8)?;
            task.completed_at = row.get(9)?;
            if row.get::<_, i64>(10)? == RESTART_HOLD
                && task.owner_id.is_some()
                && (task.status == "pending"
                    || (task.status == "in_progress" && task.review_state == "waiting"))
            {
                task.interruption_reason = Some("interrupted.restart".into());
            }
        }
    }
    Ok(view)
}

/// `GET /v1/channels/{channel}/goal` — desktop panel read.
pub(crate) async fn goal_get_http(
    State(app): State<App>,
    Path(channel_id): Path<String>,
) -> Result<Json<GoalView>> {
    if !peer_dispatch::is_channel_id(&channel_id) {
        return Err(Error::Invalid);
    }
    app.db
        .call(move |db| with_assignments(db, &channel_id, goal_view(db, &channel_id)?))
        .await
        .map(Json)
}

/// `POST /v1/channels/{channel}/goal` — desktop panel write (goal title / autopilot).
pub(crate) async fn goal_patch_http(
    State(app): State<App>,
    Path(channel_id): Path<String>,
    body: Body<GoalPatch>,
) -> Result<Json<GoalView>> {
    let patch = parse(body)?;
    if !peer_dispatch::is_channel_id(&channel_id) {
        return Err(Error::Invalid);
    }
    app.db
        .mutate(move |db| {
            let now = crate::dispatch::now(db)?;
            let tx = db.transaction()?;
            let view = patch_goal(&tx, &channel_id, &patch, now)?;
            let view = with_assignments(&tx, &channel_id, view)?;
            tx.commit()?;
            Ok(view)
        })
        .await
        .map(Json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dispatch::{self, Job};
    use crate::peer_tasks::{TasksOutcome, tasks};
    use crate::wire::{SendMessage, TeamTaskRow, TeamTasks};
    use uuid::Uuid;

    const NOW: i64 = 1_800_000_000_000;
    const CH: &str = "general";

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        for sql in crate::db::MIGRATIONS {
            conn.execute_batch(sql).unwrap();
        }
        conn.execute_batch(include_str!("../migrations/demo.sql"))
            .unwrap();
        conn
    }

    fn user_msg_at(
        conn: &mut Connection,
        channel: &str,
        recipient: Option<&str>,
        text: &str,
        now: i64,
    ) -> String {
        let tx = conn.transaction().unwrap();
        let input = SendMessage {
            request_id: Uuid::new_v4().to_string(),
            text: text.to_owned(),
            draft_revision: None,
            recipient_ids: recipient.map(|p| vec![p.to_owned()]),
            reply_to_id: None,
            attachments: None,
            reply_excerpt: None,
            injected_ids: None,
            note: None,
        };
        crate::commands::send_tx(&tx, channel, &input, now, None, None).unwrap();
        let run_id: String = tx
            .query_row(
                "SELECT r.id FROM run r JOIN message m ON m.id=r.message_id
                 WHERE m.channel_id=?1 ORDER BY r.rowid DESC LIMIT 1",
                [channel],
                |r| r.get(0),
            )
            .unwrap();
        tx.commit().unwrap();
        run_id
    }

    fn running_run(conn: &mut Connection, channel: &str, recipient: &str) -> String {
        let run = user_msg_at(conn, channel, Some(recipient), "hi", NOW);
        let job: Job = dispatch::claim(conn).unwrap().expect("a queued run");
        assert_eq!(job.run_id, run);
        run
    }

    fn tasks_input(run: &str, partner: &str, op: &str) -> TeamTasks {
        TeamTasks {
            run_id: run.to_owned(),
            channel_id: CH.to_owned(),
            partner_id: partner.to_owned(),
            op: op.to_owned(),
            status: None,
            title: None,
            description: None,
            owner: None,
            blocked_by: None,
            id: None,
            expected_updated_at: None,
            parent_id: None,
            checklist: None,
            note: None,
        }
    }

    fn create_task(
        conn: &mut Connection,
        run: &str,
        title: &str,
        parent: Option<&str>,
    ) -> TeamTaskRow {
        let mut input = tasks_input(run, "claude", "create");
        input.title = Some(title.to_owned());
        input.parent_id = parent.map(str::to_owned);
        let tx = conn.transaction().unwrap();
        let outcome = tasks(&tx, &input, NOW).unwrap();
        tx.commit().unwrap();
        match outcome {
            TasksOutcome::Task(result) => result.task,
            _ => panic!("create failed"),
        }
    }

    fn notices(conn: &Connection) -> Vec<String> {
        let mut stmt = conn
            .prepare(
                "SELECT text FROM message WHERE channel_id=?1 AND kind='system' ORDER BY rowid ASC",
            )
            .unwrap();
        stmt.query_map([CH], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<String>>>()
            .unwrap()
    }

    #[test]
    fn progress_groups_one_verified_run_and_keeps_legacy_dates_unknown() {
        let mut conn = db();
        watch_transfers(&conn).unwrap();
        let run = running_run(&mut conn, CH, "claude");
        let first = create_task(&mut conn, &run, "First", None);
        let second = create_task(&mut conn, &run, "Second", None);
        assert!(first.batch_id.is_none());
        conn.execute(
            "INSERT INTO task(id,channel_id,title,status,device_id) VALUES('legacy357',?1,'Old','done','desktop')",
            [CH],
        )
        .unwrap();
        let view = with_assignments(&conn, CH, goal_view(&conn, CH).unwrap()).unwrap();
        let find = |id: &str| view.tasks.iter().find(|t| t.id == id).unwrap();
        let a = find(&first.id);
        assert_eq!(a.created_by.as_deref(), Some("claude"));
        assert_eq!(a.created_at, Some(NOW));
        assert!(a.batch_id.is_some() && a.batch_id.as_deref() != Some(run.as_str()));
        assert_eq!(a.batch_id, find(&second.id).batch_id);
        let old = find("legacy357");
        assert!(old.created_by.is_none() && old.batch_id.is_none());
        assert!(old.created_at.is_none() && old.started_at.is_none() && old.completed_at.is_none());
    }

    #[test]
    fn live_cards_match_run_owner_and_track_transfers_without_extending_agent_view() {
        let mut conn = db();
        watch_transfers(&conn).unwrap();
        let run = running_run(&mut conn, CH, "claude");
        let item = create_task(&mut conn, &run, "Work", None);
        conn.execute(
            "UPDATE task SET owner_id='claude',assign_run_id=?1 WHERE id=?2",
            params![run, item.id],
        )
        .unwrap();
        let fetch = |db: &Connection| {
            with_assignments(db, CH, goal_view(db, CH).unwrap())
                .unwrap()
                .tasks
                .into_iter()
                .find(|t| t.id == item.id)
                .unwrap()
        };
        assert_eq!(fetch(&conn).assign_run_id, Some(run));
        let plain = serde_json::to_string(&goal_view(&conn, CH).unwrap()).unwrap();
        assert!(!plain.contains("assignRunId") && !plain.contains("ownerId"));
        let tx = conn.transaction().unwrap();
        tx.execute("UPDATE task SET owner_id=NULL WHERE id=?", [&item.id])
            .unwrap();
        tx.execute("UPDATE task SET owner_id='codex' WHERE id=?", [&item.id])
            .unwrap();
        let new = fetch(&tx);
        assert!(new.assign_run_id.is_none());
        assert_eq!(new.previous_owner_id.as_deref(), Some("claude"));
        assert_eq!(new.owner_id.as_deref(), Some("codex"));
        tx.rollback().unwrap();
        assert!(fetch(&conn).previous_owner_id.is_none());
        conn.execute("UPDATE task SET owner_id='codex' WHERE id=?", [&item.id])
            .unwrap();
        conn.execute("DELETE FROM task WHERE id=?", [&item.id])
            .unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM last_owner", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn goal_view_reads_goal_fields_and_flat_rows() {
        let mut conn = db();
        conn.execute(
            "UPDATE channel SET goal_title='做一个产品', autopilot=0 WHERE id=?1",
            [CH],
        )
        .unwrap();
        let run = running_run(&mut conn, CH, "claude");
        let root = create_task(&mut conn, &run, "Root", None);
        let child = create_task(&mut conn, &run, "Child", Some(&root.id));
        let sibling = create_task(&mut conn, &run, "Sibling", Some(&root.id));

        let view = goal_view(&conn, CH).unwrap();
        assert_eq!(view.goal_title.as_deref(), Some("做一个产品"));
        assert!(!view.autopilot);
        assert_eq!(view.tasks.len(), 3);
        let root_row = view.tasks.iter().find(|t| t.id == root.id).unwrap();
        assert_eq!(root_row.parent_id, None);
        assert_eq!(root_row.position, 0);
        let child_row = view.tasks.iter().find(|t| t.id == child.id).unwrap();
        assert_eq!(child_row.parent_id.as_deref(), Some(root.id.as_str()));
        assert_eq!(child_row.position, 0);
        assert_eq!(child_row.status, "pending");
        assert_eq!(child_row.review_state, "none");
        assert_eq!(child_row.review_round, 0);
        assert!(child_row.needs_review);
        assert!(child_row.checklist.is_empty());
        assert_eq!(child_row.reviewer, None);
        assert_eq!(child_row.review_note, None);
        assert_eq!(child_row.submission_note, None);
        let sibling_row = view.tasks.iter().find(|t| t.id == sibling.id).unwrap();
        assert_eq!(sibling_row.position, 1);

        // Defaults from the migration: autopilot on, no goal title yet.
        conn.execute(
            "UPDATE channel SET goal_title=NULL, autopilot=1 WHERE id=?1",
            [CH],
        )
        .unwrap();
        let view = goal_view(&conn, CH).unwrap();
        assert_eq!(view.goal_title, None);
        assert!(view.autopilot);

        // Non-team and unknown channels are not goal boards.
        assert!(matches!(goal_view(&conn, "direct"), Err(Error::Missing)));
        assert!(matches!(goal_view(&conn, "no-such"), Err(Error::Missing)));
    }

    #[test]
    fn goal_view_caps_at_two_hundred_rows() {
        let mut conn = db();
        let tx = conn.transaction().unwrap();
        for i in 0..205 {
            tx.execute(
                "INSERT INTO task(id,channel_id,title,version,status,device_id,updated_at,position)
                 VALUES(?1,?2,?3,1,'pending','desktop',?4,?5)",
                params![format!("row-{i:03}"), CH, format!("Row {i}"), NOW + i, i],
            )
            .unwrap();
        }
        tx.commit().unwrap();
        let view = goal_view(&conn, CH).unwrap();
        assert_eq!(view.tasks.len(), GOAL_TASKS_LIMIT);
        assert_eq!(view.tasks[0].id, "row-000");
        assert_eq!(view.tasks[199].id, "row-199");
    }

    #[test]
    fn patch_goal_sets_title_and_toggles_autopilot_with_notices() {
        let mut conn = db();
        let apply = |conn: &mut Connection, patch: GoalPatch, now: i64| {
            let tx = conn.transaction().unwrap();
            let result = patch_goal(&tx, CH, &patch, now);
            tx.commit().unwrap();
            result
        };

        // Set the goal title (trimmed); no system line for a title change.
        let view = apply(
            &mut conn,
            GoalPatch {
                goal_title: Some("  做一个产品  ".to_owned()),
                autopilot: None,
            },
            NOW + 1,
        )
        .unwrap();
        assert_eq!(view.goal_title.as_deref(), Some("做一个产品"));
        assert!(view.autopilot);
        assert!(notices(&conn).is_empty());

        // Pause autopilot → exactly one notice; pausing again adds nothing.
        let view = apply(
            &mut conn,
            GoalPatch {
                goal_title: None,
                autopilot: Some(false),
            },
            NOW + 2,
        )
        .unwrap();
        assert!(!view.autopilot);
        assert_eq!(notices(&conn), vec!["已暂停自动分配".to_owned()]);
        apply(
            &mut conn,
            GoalPatch {
                goal_title: None,
                autopilot: Some(false),
            },
            NOW + 3,
        )
        .unwrap();
        assert_eq!(notices(&conn).len(), 1);

        // Resume autopilot → second notice; the title is kept.
        let view = apply(
            &mut conn,
            GoalPatch {
                goal_title: None,
                autopilot: Some(true),
            },
            NOW + 4,
        )
        .unwrap();
        assert!(view.autopilot);
        assert_eq!(view.goal_title.as_deref(), Some("做一个产品"));
        assert_eq!(
            notices(&conn),
            vec!["已暂停自动分配".to_owned(), "已继续自动分配".to_owned()]
        );

        // "" clears the goal title; no notice is added for a title-only patch.
        let view = apply(
            &mut conn,
            GoalPatch {
                goal_title: Some("   ".to_owned()),
                autopilot: None,
            },
            NOW + 5,
        )
        .unwrap();
        assert_eq!(view.goal_title, None);
        assert_eq!(notices(&conn).len(), 2);

        // Invalid patches.
        assert!(matches!(
            apply(
                &mut conn,
                GoalPatch {
                    goal_title: None,
                    autopilot: None,
                },
                NOW + 6
            ),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(
                &mut conn,
                GoalPatch {
                    goal_title: Some("长".repeat(GOAL_TITLE_MAX + 1)),
                    autopilot: None,
                },
                NOW + 7
            ),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            apply(
                &mut conn,
                GoalPatch {
                    goal_title: Some("bad\u{0007}title".to_owned()),
                    autopilot: None,
                },
                NOW + 8
            ),
            Err(Error::Invalid)
        ));
        // Non-team / unknown channels.
        let tx = conn.transaction().unwrap();
        assert!(matches!(
            patch_goal(
                &tx,
                "direct",
                &GoalPatch {
                    goal_title: Some("x".to_owned()),
                    autopilot: None,
                },
                NOW + 9
            ),
            Err(Error::Missing)
        ));
        assert!(matches!(
            patch_goal(
                &tx,
                "nope",
                &GoalPatch {
                    goal_title: None,
                    autopilot: Some(false),
                },
                NOW + 9
            ),
            Err(Error::Missing)
        ));
        drop(tx);
    }

    #[test]
    fn goal_for_run_checks_the_sender_like_the_other_internal_routes() {
        let mut conn = db();
        let run = running_run(&mut conn, CH, "claude");
        let input = TeamGoal {
            run_id: run.clone(),
            channel_id: CH.to_owned(),
            partner_id: "claude".to_owned(),
        };
        assert!(goal_for_run(&conn, &input).unwrap().is_some());

        let wrong = TeamGoal {
            run_id: run.clone(),
            channel_id: CH.to_owned(),
            partner_id: "deepseek".to_owned(),
        };
        assert!(goal_for_run(&conn, &wrong).unwrap().is_none());

        let unknown = TeamGoal {
            run_id: "no-such-run".to_owned(),
            channel_id: CH.to_owned(),
            partner_id: "claude".to_owned(),
        };
        assert!(goal_for_run(&conn, &unknown).unwrap().is_none());

        let bad = TeamGoal {
            run_id: "bad id".to_owned(),
            channel_id: CH.to_owned(),
            partner_id: "claude".to_owned(),
        };
        assert!(matches!(goal_for_run(&conn, &bad), Err(Error::Invalid)));
    }
}
