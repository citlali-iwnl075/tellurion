//! S228: `/v1/internal/team/tasks` — team task board operated by a partner run.
//!
//! `POST /v1/internal/team/tasks` with `{runId, channelId, partnerId, op, ...}`:
//! - `op:"list"` (`status?`): `{tasks:[TeamTaskRow...]}` (≤ 100 cards)
//! - `op:"create"` (`title`, `description?`, `owner?`, `blockedBy?`, `parentId?`, `checklist?`):
//!   `{task}` (does not wake the owner; `parentId` must stay within 3 layers, checklist 0..=8)
//! - `op:"update"` (`id`, `expectedUpdatedAt`, at least one of `status` / `owner` / `checklist` /
//!   `note`): `{task}` (`note` is the 交件说明; `parentId` is refused here — moving a task goes
//!   through the task_change proposal card)
//!
//! The caller is a running partner run: `peer_dispatch::verify_sender_tx` checks the run,
//! its channel (team) and that the partner is an active member. The actor is the partner
//! (`task.device_id` = the partner's device, `task.updated_by` = the partner id).
//! Optimistic concurrency compares `expectedUpdatedAt` with `task.updated_at`.
//! Business refusals are HTTP 200 `{error, status, ...}` so the local broker can read
//! `partners` (UNKNOWN_PARTNER) and `task` (REVISION_CONFLICT = the latest card).

use axum::Json;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::collaboration::{
    DESCRIPTION_MAX, STATUSES, TITLE_MAX, clean_blocked_by, has_incomplete_dependency, next_stamp,
    owner_allowed, task_for_update, transition_allowed,
};
use crate::collaboration_reads::canonical_status;
use crate::commands::Change;
use crate::goal_board;
use crate::http::{App, Body, parse};
use crate::peer_dispatch;
use crate::wire::{TeamProposalResult, TeamTaskResult, TeamTaskRow, TeamTasks, TeamTasksList};
use crate::{Error, Result};

/// Same limits as the shared tool schema (`TEAM_DISPATCH_TASK_*`).
pub(crate) const LIST_LIMIT: usize = 100;
pub(crate) const TASK_ID_MAX: usize = 128;
pub(crate) const BLOCKED_BY_MAX: usize = 8;
const TASK_NAME_MAX: usize = 64;

pub(crate) enum TasksOutcome {
    List(TeamTasksList),
    Task(TeamTaskResult),
    /// S231 (G1b): `task_propose_change` returns the new proposal card id.
    Proposal(TeamProposalResult),
    Refused {
        code: &'static str,
        status: u16,
        extra: Option<(&'static str, Value)>,
    },
}

impl TasksOutcome {
    pub(crate) fn refused(code: &'static str, status: u16) -> Self {
        TasksOutcome::Refused {
            code,
            status,
            extra: None,
        }
    }

    pub(crate) fn refused_with(
        code: &'static str,
        status: u16,
        key: &'static str,
        value: Value,
    ) -> Self {
        TasksOutcome::Refused {
            code,
            status,
            extra: Some((key, value)),
        }
    }

    pub(crate) fn into_response(self) -> Response {
        match self {
            TasksOutcome::List(list) => Json(list).into_response(),
            TasksOutcome::Task(task) => Json(task).into_response(),
            TasksOutcome::Proposal(proposal) => Json(proposal).into_response(),
            TasksOutcome::Refused {
                code,
                status,
                extra,
            } => {
                let mut body = json!({ "error": code, "status": status });
                if let Some((key, value)) = extra {
                    body[key] = value;
                }
                Json(body).into_response()
            }
        }
    }
}

/// `POST /v1/internal/team/tasks` — internal, called by the main-process dispatch broker.
pub(crate) async fn tasks_http(State(app): State<App>, body: Body<TeamTasks>) -> Response {
    let input = match parse(body) {
        Ok(value) => value,
        Err(e) => return e.into_response(),
    };
    let outcome = app
        .db
        .mutate(move |db| {
            let now = crate::dispatch::now(db)?;
            let tx = db.transaction()?;
            let outcome = tasks(&tx, &input, now)?;
            tx.commit()?;
            Ok(outcome)
        })
        .await;
    match outcome {
        Ok(outcome) => outcome.into_response(),
        Err(e) => e.into_response(),
    }
}

pub(crate) fn valid_task_id(id: &str) -> bool {
    !id.is_empty()
        && id.chars().count() <= TASK_ID_MAX
        && !id.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn task_row_by_id(tx: &Connection, channel_id: &str, id: &str) -> Result<Option<TeamTaskRow>> {
    goal_board::read_task_row(tx, channel_id, id)
}

fn partner_names(members: &[peer_dispatch::Member]) -> Vec<String> {
    members.iter().map(|m| m.display.clone()).collect()
}

/// Resolves `owner` (a partner name) against the team's active members.
/// `Ok(Ok(None))` = omitted; `Ok(Err(outcome))` = refusal to return as-is.
fn resolve_owner(
    tx: &Connection,
    channel_id: &str,
    team_id: &str,
    raw: Option<&str>,
) -> Result<std::result::Result<Option<String>, TasksOutcome>> {
    let Some(raw) = raw else {
        return Ok(Ok(None));
    };
    let name = raw.trim();
    if name.is_empty()
        || name.chars().count() > TASK_NAME_MAX
        || name.chars().any(char::is_control)
        || name.eq_ignore_ascii_case("auto")
        || name.eq_ignore_ascii_case("all")
    {
        return Ok(Err(TasksOutcome::refused("INVALID", 400)));
    }
    let members = peer_dispatch::team_members(tx, team_id)?;
    let key = name.to_lowercase();
    let Some(member) = members
        .iter()
        .find(|m| peer_dispatch::member_matches(m, &key))
    else {
        return Ok(Err(TasksOutcome::refused_with(
            "UNKNOWN_PARTNER",
            404,
            "partners",
            json!(partner_names(&members)),
        )));
    };
    if !owner_allowed(tx, channel_id, &member.id)? {
        return Ok(Err(TasksOutcome::refused_with(
            "UNKNOWN_PARTNER",
            404,
            "partners",
            json!(partner_names(&members)),
        )));
    }
    Ok(Ok(Some(member.id.clone())))
}

pub(crate) fn tasks(tx: &Transaction<'_>, input: &TeamTasks, now: i64) -> Result<TasksOutcome> {
    if !peer_dispatch::is_valid_id(&input.run_id)
        || !peer_dispatch::is_channel_id(&input.channel_id)
        || !peer_dispatch::is_valid_id(&input.partner_id)
    {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let op = input.op.as_str();
    if !matches!(op, "list" | "create" | "update") {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let Some(team_id) =
        peer_dispatch::verify_sender_tx(tx, &input.run_id, &input.channel_id, &input.partner_id)?
    else {
        return Ok(TasksOutcome::refused("FORBIDDEN", 403));
    };
    match op {
        "list" => list(tx, input),
        "create" => create(tx, input, &team_id, now),
        _ => update(tx, input, &team_id, now),
    }
}

fn list(tx: &Connection, input: &TeamTasks) -> Result<TasksOutcome> {
    if input.id.is_some()
        || input.expected_updated_at.is_some()
        || input.title.is_some()
        || input.description.is_some()
        || input.owner.is_some()
        || input.blocked_by.is_some()
        || input.parent_id.is_some()
        || input.checklist.is_some()
        || input.note.is_some()
    {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let filter = match input.status.as_deref() {
        Some(status) if STATUSES.contains(&status) => Some(status),
        Some(_) => return Ok(TasksOutcome::refused("INVALID", 400)),
        None => None,
    };
    let raws = goal_board::list_raw(tx, &input.channel_id, "updated_at DESC, id ASC", -1)?;
    let mut tasks = Vec::new();
    for raw in &raws {
        let status = canonical_status(&raw.status);
        if filter.is_some_and(|wanted| wanted != status) {
            continue;
        }
        if tasks.len() >= LIST_LIMIT {
            break;
        }
        tasks.push(goal_board::task_row(tx, &input.channel_id, raw));
    }
    Ok(TasksOutcome::List(TeamTasksList { tasks }))
}

fn create(
    tx: &Transaction<'_>,
    input: &TeamTasks,
    team_id: &str,
    now: i64,
) -> Result<TasksOutcome> {
    if input.id.is_some()
        || input.expected_updated_at.is_some()
        || input.status.is_some()
        || input.note.is_some()
    {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let Some(raw_title) = input.title.as_deref() else {
        return Ok(TasksOutcome::refused("INVALID", 400));
    };
    let title = raw_title.trim();
    if title.is_empty() || title.chars().count() > TITLE_MAX || title.chars().any(char::is_control)
    {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let description = match input.description.as_deref() {
        None => None,
        Some(raw) => {
            if raw.chars().count() > DESCRIPTION_MAX
                || raw
                    .chars()
                    .any(|c| c.is_control() && c != '\n' && c != '\t')
            {
                return Ok(TasksOutcome::refused("INVALID", 400));
            }
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_owned())
            }
        }
    };
    let owner_id = match resolve_owner(tx, &input.channel_id, team_id, input.owner.as_deref())? {
        Ok(value) => value,
        Err(outcome) => return Ok(outcome),
    };
    let raw_blocked = input.blocked_by.clone().unwrap_or_default();
    if raw_blocked.len() > BLOCKED_BY_MAX {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let requested: Vec<String> = raw_blocked.iter().map(|id| id.trim().to_owned()).collect();
    if requested.iter().any(|id| !valid_task_id(id)) {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let deps = match clean_blocked_by(tx, &input.channel_id, None, &requested) {
        Ok(deps) => deps,
        Err(Error::Invalid | Error::Missing) => return Ok(TasksOutcome::refused("INVALID", 400)),
        Err(e) => return Err(e),
    };
    let blocked = serde_json::to_string(&deps).map_err(|_| Error::Storage)?;
    let parent_id =
        match goal_board::clean_parent(tx, &input.channel_id, input.parent_id.as_deref(), None) {
            Ok(value) => value,
            Err(Error::Invalid) => return Ok(TasksOutcome::refused("INVALID", 400)),
            Err(e) => return Err(e),
        };
    let checklist = match input.checklist.as_deref() {
        None => None,
        Some(items) => match goal_board::clean_checklist(items) {
            Ok(clean) => Some(goal_board::checklist_json(&clean)?),
            Err(Error::Invalid) => return Ok(TasksOutcome::refused("INVALID", 400)),
            Err(e) => return Err(e),
        },
    };
    let position = goal_board::next_position(tx, &input.channel_id, parent_id.as_deref())?;
    let device_id: Option<String> = tx
        .query_row(
            "SELECT device_id FROM partner WHERE id=?1",
            [input.partner_id.as_str()],
            |r| r.get(0),
        )
        .optional()?;
    let Some(device_id) = device_id else {
        return Ok(TasksOutcome::refused("FORBIDDEN", 403));
    };
    let id = Uuid::new_v4().to_string();
    // One verified tool run can create multiple cards. Keep the original run id private.
    use sha2::{Digest, Sha256};
    let batch_id = format!("run:{:x}", Sha256::digest(input.run_id.as_bytes()));
    tx.execute(
        "INSERT INTO task(id,channel_id,title,version,status,device_id,description,blocked_by,owner_id,created_at,updated_at,updated_by,parent_id,position,checklist,created_by,batch_id)
         VALUES(?1,?2,?3,1,'pending',?4,?5,?6,?7,?8,?8,?9,?10,?11,?12,?9,?13)",
        params![
            id,
            input.channel_id,
            title,
            device_id,
            description,
            blocked,
            owner_id,
            now,
            input.partner_id,
            parent_id,
            position,
            checklist,
            batch_id
        ],
    )?;
    Change::Collaboration(&input.channel_id, &id).append(tx, now, None)?;
    // S231 (G1b): a new leaf may be doable right away → run the existing dispatch tick.
    crate::goal_flow::tick_tx(tx, &input.channel_id, now)?;
    let row = task_row_by_id(tx, &input.channel_id, &id)?.ok_or(Error::Storage)?;
    Ok(TasksOutcome::Task(TeamTaskResult { task: row }))
}

fn conflict(tx: &Connection, channel_id: &str, id: &str) -> Result<TasksOutcome> {
    let Some(task) = task_row_by_id(tx, channel_id, id)? else {
        return Ok(TasksOutcome::refused("NOT_FOUND", 404));
    };
    let latest = serde_json::to_value(task).map_err(|_| Error::Storage)?;
    Ok(TasksOutcome::refused_with(
        "REVISION_CONFLICT",
        409,
        "task",
        latest,
    ))
}

fn update(
    tx: &Transaction<'_>,
    input: &TeamTasks,
    team_id: &str,
    now: i64,
) -> Result<TasksOutcome> {
    if input.title.is_some()
        || input.description.is_some()
        || input.blocked_by.is_some()
        || input.parent_id.is_some()
    {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let Some(raw_id) = input.id.as_deref() else {
        return Ok(TasksOutcome::refused("INVALID", 400));
    };
    let id = raw_id.trim();
    if !valid_task_id(id) {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let Some(expected) = input.expected_updated_at else {
        return Ok(TasksOutcome::refused("INVALID", 400));
    };
    if input.status.is_none()
        && input.owner.is_none()
        && input.checklist.is_none()
        && input.note.is_none()
    {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let new_checklist = match input.checklist.as_deref() {
        None => None,
        Some(items) => match goal_board::clean_checklist(items) {
            Ok(clean) => Some(goal_board::checklist_json(&clean)?),
            Err(Error::Invalid) => return Ok(TasksOutcome::refused("INVALID", 400)),
            Err(e) => return Err(e),
        },
    };
    let new_note = match input.note.as_deref() {
        None => None,
        Some(raw) => match goal_board::clean_note(raw) {
            Ok(value) => Some(value),
            Err(Error::Invalid) => return Ok(TasksOutcome::refused("INVALID", 400)),
            Err(e) => return Err(e),
        },
    };
    let new_status = match input.status.as_deref() {
        None => None,
        Some(status) if STATUSES.contains(&status) => Some(status),
        Some(_) => return Ok(TasksOutcome::refused("INVALID", 400)),
    };
    let new_owner = match resolve_owner(tx, &input.channel_id, team_id, input.owner.as_deref())? {
        Ok(value) => value,
        Err(outcome) => return Ok(outcome),
    };
    let (channel, raw_status, updated) = match task_for_update(tx, id) {
        Ok(value) => value,
        Err(Error::Missing) => return Ok(TasksOutcome::refused("NOT_FOUND", 404)),
        Err(e) => return Err(e),
    };
    if channel != input.channel_id {
        return Ok(TasksOutcome::refused("NOT_FOUND", 404));
    }
    if updated != expected {
        return conflict(tx, &input.channel_id, id);
    }
    let current = canonical_status(&raw_status);
    if let Some(to) = new_status {
        if !transition_allowed(current, to) {
            return Ok(TasksOutcome::refused("INVALID", 400));
        }
        if to == "completed" {
            let blocked_by: String =
                tx.query_row("SELECT blocked_by FROM task WHERE id=?1", [id], |r| {
                    r.get(0)
                })?;
            if has_incomplete_dependency(tx, &input.channel_id, &blocked_by)? {
                return Ok(TasksOutcome::refused("INVALID", 400));
            }
        }
    }
    let raw_task = goal_board::read_raw(tx, &input.channel_id, id)?.ok_or(Error::Storage)?;
    let owner_value: Option<String> = match new_owner {
        Some(owner) => Some(owner),
        None => raw_task.owner_id.clone(),
    };
    let (current_checklist, current_note, current_assign, current_review_run): (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    ) = tx.query_row(
        "SELECT checklist, submission_note, assign_run_id, review_run_id FROM task WHERE id=?1",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    let checklist_changed = new_checklist.is_some() && new_checklist != current_checklist;
    let checklist_value = match new_checklist {
        Some(value) => Some(value),
        None => current_checklist,
    };
    let note_value = match new_note {
        Some(value) => value,
        None => current_note,
    };
    // Decide whether a pass still applies before interpreting a completion request.
    let edited = checklist_changed || owner_value != raw_task.owner_id;
    let in_review = matches!(raw_task.review_state.as_str(), "waiting" | "reviewing");
    let completing = new_status == Some("completed");
    if completing && in_review {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let submitting =
        completing && raw_task.needs_review != 0 && (edited || raw_task.review_state != "passed");
    let direct_done = completing && !submitting;
    let reopening = current == "completed"
        && (new_status == Some("in_progress")
            || (edited
                && new_status.is_none()
                && raw_task.needs_review != 0
                && raw_task.review_state == "passed"));
    let status_value = if submitting || reopening {
        "in_progress"
    } else {
        new_status.unwrap_or(current)
    };
    // A rework submission keeps its return count. An edit cannot carry an old pass
    // into another submission or leave a changed task checked off as reviewed.
    let clear_review = reopening
        || (edited && (!submitting || raw_task.review_state == "passed"))
        || (in_review && status_value == "pending");
    let unlink = clear_review || completing;
    if unlink && let Some(run) = current_review_run.as_deref() {
        // Only the desktop may interrupt a live review. Peer refusals commit the
        // transaction, so this check must precede all writes.
        let live: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM run WHERE id=?1 AND status IN ('queued','running'))",
            [run],
            |r| r.get(0),
        )?;
        if live {
            return conflict(tx, &input.channel_id, id);
        }
    }
    let review_state_value = if submitting {
        "waiting"
    } else if clear_review {
        "none"
    } else if direct_done && raw_task.review_state != "none" {
        "passed"
    } else {
        &raw_task.review_state
    };
    let assign_run_value = if completing { None } else { current_assign };
    let review_run_value = if unlink { None } else { current_review_run };
    let (reviewer_value, review_round_value, review_note_value, review_base_value) = if clear_review
    {
        (None, 0, None, None)
    } else {
        (
            raw_task.reviewer_id,
            raw_task.review_round,
            raw_task.review_note,
            raw_task.review_base_updated_at,
        )
    };
    // Execution and review share storage, never a failure streak.
    let reset_streak = completing || (clear_review && in_review);
    let stamp = next_stamp(now, updated);
    let changed = tx.execute(
        "UPDATE task SET status=?1, owner_id=?2, updated_at=?3, updated_by=?4, checklist=?5, submission_note=?6,
                review_state=?7, assign_run_id=?8, review_run_id=?9,
                reviewer_id=?10, review_round=?11, review_note=?12, review_base_updated_at=?13,
                fail_streak=CASE WHEN ?17 THEN 0 ELSE fail_streak END,
                retry_after=CASE WHEN ?17 THEN NULL ELSE retry_after END
         WHERE id=?14 AND channel_id=?15 AND updated_at=?16",
        params![
            status_value,
            owner_value,
            stamp,
            input.partner_id,
            checklist_value,
            note_value,
            review_state_value,
            assign_run_value,
            review_run_value,
            reviewer_value,
            review_round_value,
            review_note_value,
            review_base_value,
            id,
            input.channel_id,
            expected,
            reset_streak
        ],
    )?;
    if changed != 1 {
        return conflict(tx, &input.channel_id, id);
    }
    Change::Collaboration(&input.channel_id, id).append(tx, stamp, None)?;
    if submitting {
        crate::goal_flow::start_review_tx(tx, &input.channel_id, id, stamp)?;
    } else if direct_done {
        crate::goal_flow::on_task_done_tx(tx, &input.channel_id, id, Some(&input.partner_id), now)?;
    }
    // S231 (G1b): 项目可能刚变成可以做（或被退回原负责人）→ 同一个派工 tick。
    crate::goal_flow::tick_tx(tx, &input.channel_id, now)?;
    let row = task_row_by_id(tx, &input.channel_id, id)?.ok_or(Error::Storage)?;
    Ok(TasksOutcome::Task(TeamTaskResult { task: row }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dispatch::{self, Job};
    use crate::wire::{ChecklistItem, SendMessage};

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
        // S231 (G1b): task tool tests disable autopilot so the dispatch tick does not grab
        // freshly created tasks behind the test's back; review submission is tested separately.
        conn.execute("UPDATE channel SET autopilot=0 WHERE id='general'", [])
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

    fn claim_one(conn: &mut Connection) -> Job {
        dispatch::claim(conn).unwrap().expect("a queued run")
    }

    /// A running run of `recipient` on `channel` (claimed, not yet settled).
    fn running_run(conn: &mut Connection, channel: &str, recipient: &str) -> String {
        let run = user_msg_at(conn, channel, Some(recipient), "hi", NOW);
        let job = claim_one(conn);
        assert_eq!(job.run_id, run);
        run
    }

    fn base(run_id: &str, partner: &str, op: &str) -> TeamTasks {
        TeamTasks {
            run_id: run_id.to_owned(),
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

    fn call(conn: &mut Connection, input: &TeamTasks, now: i64) -> TasksOutcome {
        let tx = conn.transaction().unwrap();
        let outcome = tasks(&tx, input, now).unwrap();
        tx.commit().unwrap();
        outcome
    }

    fn expect_task(outcome: TasksOutcome) -> TeamTaskRow {
        match outcome {
            TasksOutcome::Task(result) => result.task,
            TasksOutcome::Proposal(_) => panic!("expected a task, got proposal"),
            TasksOutcome::List(_) => panic!("expected a task, got list"),
            TasksOutcome::Refused { code, status, .. } => {
                panic!("expected a task, got refusal {code} {status}")
            }
        }
    }

    fn expect_refused(outcome: TasksOutcome) -> (&'static str, u16, Option<(&'static str, Value)>) {
        match outcome {
            TasksOutcome::Refused {
                code,
                status,
                extra,
            } => (code, status, extra),
            TasksOutcome::List(_) => panic!("expected a refusal, got list"),
            TasksOutcome::Proposal(_) => panic!("expected a refusal, got proposal"),
            TasksOutcome::Task(_) => panic!("expected a refusal, got task"),
        }
    }

    fn expect_list(outcome: TasksOutcome) -> Vec<TeamTaskRow> {
        match outcome {
            TasksOutcome::List(list) => list.tasks,
            TasksOutcome::Proposal(_) => panic!("expected a list, got proposal"),
            TasksOutcome::Task(_) => panic!("expected a list, got task"),
            TasksOutcome::Refused { code, status, .. } => {
                panic!("expected a list, got refusal {code} {status}")
            }
        }
    }

    fn create_input(run_id: &str, title: &str) -> TeamTasks {
        let mut input = base(run_id, "claude", "create");
        input.title = Some(title.to_owned());
        input
    }

    fn update_input(run_id: &str, id: &str, expected: i64) -> TeamTasks {
        let mut input = base(run_id, "claude", "update");
        input.id = Some(id.to_owned());
        input.expected_updated_at = Some(expected);
        input
    }

    #[test]
    fn create_list_update_roundtrip_as_partner_actor() {
        let mut conn = db();
        let run = running_run(&mut conn, CH, "claude");
        let events_before: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM event WHERE channel_id=?1",
                [CH],
                |r| r.get(0),
            )
            .unwrap();

        let mut list = base(&run, "claude", "list");
        assert!(expect_list(call(&mut conn, &list, NOW)).is_empty());

        let mut input = create_input(&run, "  Write the docs  ");
        input.description = Some("  first draft  ".to_owned());
        input.owner = Some("DeepSeek".to_owned());
        input.blocked_by = Some(vec![]);
        let task = expect_task(call(&mut conn, &input, NOW + 10));
        assert_eq!(task.title, "Write the docs");
        assert_eq!(task.status, "pending");
        assert_eq!(task.owner.as_deref(), Some("DeepSeek"));
        assert!(task.blocked_by.is_empty());
        assert_eq!(task.updated_at, NOW + 10);
        assert!(!task.id.is_empty());
        let (updated_by, device_id, description): (Option<String>, String, Option<String>) = conn
            .query_row(
                "SELECT updated_by, device_id, description FROM task WHERE id=?1",
                [&task.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(updated_by.as_deref(), Some("claude"));
        assert_eq!(device_id, "desktop");
        assert_eq!(description.as_deref(), Some("first draft"));

        let tasks = expect_list(call(&mut conn, &list, NOW + 20));
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].id, task.id);
        assert_eq!(tasks[0].owner.as_deref(), Some("DeepSeek"));

        let mut change = update_input(&run, &task.id, task.updated_at);
        change.status = Some("in_progress".to_owned());
        change.owner = Some("gemini".to_owned());
        let updated = expect_task(call(&mut conn, &change, NOW + 30));
        assert_eq!(updated.status, "in_progress");
        assert_eq!(updated.owner.as_deref(), Some("Gemini"));
        assert!(updated.updated_at > task.updated_at);
        let actor: Option<String> = conn
            .query_row("SELECT updated_by FROM task WHERE id=?1", [&task.id], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(actor.as_deref(), Some("claude"));

        list.status = Some("in_progress".to_owned());
        assert_eq!(expect_list(call(&mut conn, &list, NOW + 40)).len(), 1);
        list.status = Some("pending".to_owned());
        assert!(expect_list(call(&mut conn, &list, NOW + 40)).is_empty());

        let events_after: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM event WHERE channel_id=?1",
                [CH],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(events_after, events_before + 2);
    }

    #[test]
    fn stale_expected_updated_at_returns_latest_task() {
        let mut conn = db();
        let run = running_run(&mut conn, CH, "claude");
        let task = expect_task(call(&mut conn, &create_input(&run, "Card"), NOW + 10));

        let mut first = update_input(&run, &task.id, task.updated_at);
        first.status = Some("in_progress".to_owned());
        let newer = expect_task(call(&mut conn, &first, NOW + 20));

        let mut stale = update_input(&run, &task.id, task.updated_at);
        stale.owner = Some("gemini".to_owned());
        let (code, status, extra) = expect_refused(call(&mut conn, &stale, NOW + 30));
        assert_eq!(code, "REVISION_CONFLICT");
        assert_eq!(status, 409);
        let latest = extra.expect("latest task").1;
        assert_eq!(latest["id"], task.id.as_str());
        assert_eq!(latest["status"], "in_progress");
        assert_eq!(latest["updatedAt"], newer.updated_at);
        // The stale write did not apply.
        let owner: Option<String> = conn
            .query_row("SELECT owner_id FROM task WHERE id=?1", [&task.id], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(owner, None);
    }

    #[test]
    fn sender_must_be_a_running_member_of_the_team_channel() {
        let mut conn = db();
        let run = running_run(&mut conn, CH, "claude");
        let list = base(&run, "claude", "list");

        // Unknown run id.
        let mut unknown = base("no-such-run", "claude", "list");
        assert_eq!(
            expect_refused(call(&mut conn, &unknown, NOW)).0,
            "FORBIDDEN"
        );

        // Wrong partner for the run.
        let mut wrong = list.clone();
        wrong.partner_id = "deepseek".to_owned();
        assert_eq!(expect_refused(call(&mut conn, &wrong, NOW)).0, "FORBIDDEN");

        // Invalid base ids are INVALID.
        unknown.run_id = "bad id".to_owned();
        assert_eq!(expect_refused(call(&mut conn, &unknown, NOW)).0, "INVALID");

        // Queued (not yet running) run is refused.
        let queued = user_msg_at(&mut conn, CH, Some("gemini"), "later", NOW);
        let mut queued_input = base(&queued, "gemini", "list");
        assert_eq!(
            expect_refused(call(&mut conn, &queued_input, NOW)).0,
            "FORBIDDEN"
        );
        queued_input.op = "bogus".to_owned();
        assert_eq!(
            expect_refused(call(&mut conn, &queued_input, NOW)).0,
            "INVALID"
        );

        // Partner not in the team channel's members (lab only has codex). `send_tx`
        // refuses non-members, so seed a running run for claude on `lab` directly.
        conn.execute_batch("UPDATE channel SET channel_seq=channel_seq+1 WHERE id='lab'")
            .unwrap();
        let msg_id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at)
             SELECT ?1,'lab',channel_seq,?2,'desktop','You','system','desktop','hi',?3
             FROM channel WHERE id='lab'",
            params![msg_id, Uuid::new_v4().to_string(), NOW],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO recipient(message_id,partner_id) VALUES(?1,'claude')",
            [&msg_id],
        )
        .unwrap();
        let lab_run = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO run(id,message_id,partner_id,device_id,status,model,effort)
             VALUES(?1,?2,'claude','desktop','running',NULL,NULL)",
            params![lab_run, msg_id],
        )
        .unwrap();
        let mut lab = base(&lab_run, "claude", "list");
        lab.channel_id = "lab".to_owned();
        assert_eq!(expect_refused(call(&mut conn, &lab, NOW)).0, "FORBIDDEN");
    }

    #[test]
    fn create_rejects_invalid_fields() {
        let mut conn = db();
        let run = running_run(&mut conn, CH, "claude");

        let mut input = create_input(&run, "");
        assert_eq!(expect_refused(call(&mut conn, &input, NOW)).0, "INVALID");
        input.title = Some("x".repeat(201));
        assert_eq!(expect_refused(call(&mut conn, &input, NOW)).0, "INVALID");
        input.title = Some("ok".to_owned());
        input.description = Some("d".repeat(4001));
        assert_eq!(expect_refused(call(&mut conn, &input, NOW)).0, "INVALID");
        input.description = None;
        input.owner = Some("auto".to_owned());
        assert_eq!(expect_refused(call(&mut conn, &input, NOW)).0, "INVALID");
        input.owner = Some("all".to_owned());
        assert_eq!(expect_refused(call(&mut conn, &input, NOW)).0, "INVALID");
        input.owner = None;
        input.blocked_by = Some((0..9).map(|i| format!("t{i}")).collect());
        assert_eq!(expect_refused(call(&mut conn, &input, NOW)).0, "INVALID");
        input.blocked_by = Some(vec!["no such id".to_owned()]);
        assert_eq!(expect_refused(call(&mut conn, &input, NOW)).0, "INVALID");
        input.blocked_by = Some(vec!["missing-card".to_owned()]);
        assert_eq!(expect_refused(call(&mut conn, &input, NOW)).0, "INVALID");
        input.blocked_by = None;
        input.id = Some("t1".to_owned());
        assert_eq!(expect_refused(call(&mut conn, &input, NOW)).0, "INVALID");
        input.id = None;
        input.expected_updated_at = Some(1);
        assert_eq!(expect_refused(call(&mut conn, &input, NOW)).0, "INVALID");
        input.expected_updated_at = None;

        input.owner = Some("Nobody".to_owned());
        let (code, status, extra) = expect_refused(call(&mut conn, &input, NOW));
        assert_eq!((code, status), ("UNKNOWN_PARTNER", 404));
        let partners = extra.expect("partners").1;
        let names: Vec<&str> = partners
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(names.contains(&"Claude"));
        assert!(names.contains(&"Gemini"));
        assert!(names.contains(&"DeepSeek"));
    }

    #[test]
    fn list_rejects_extra_fields_and_bad_status() {
        let mut conn = db();
        let run = running_run(&mut conn, CH, "claude");
        let mut list = base(&run, "claude", "list");

        list.title = Some("x".to_owned());
        assert_eq!(expect_refused(call(&mut conn, &list, NOW)).0, "INVALID");
        list.title = None;
        list.status = Some("done".to_owned());
        assert_eq!(expect_refused(call(&mut conn, &list, NOW)).0, "INVALID");
        list.status = Some("completed".to_owned());
        assert!(expect_list(call(&mut conn, &list, NOW)).is_empty());
    }

    #[test]
    fn update_validates_fields_transitions_and_dependencies() {
        let mut conn = db();
        let run = running_run(&mut conn, CH, "claude");
        let a = expect_task(call(&mut conn, &create_input(&run, "A"), NOW + 10));
        let mut b_in = create_input(&run, "B");
        b_in.blocked_by = Some(vec![a.id.clone()]);
        let b = expect_task(call(&mut conn, &b_in, NOW + 20));
        assert_eq!(b.blocked_by, vec![a.id.clone()]);

        // Missing id / expectedUpdatedAt / neither status nor owner.
        let mut input = update_input(&run, &a.id, a.updated_at);
        assert_eq!(
            expect_refused(call(&mut conn, &input, NOW + 30)).0,
            "INVALID"
        );
        input.expected_updated_at = None;
        input.owner = Some("gemini".to_owned());
        assert_eq!(
            expect_refused(call(&mut conn, &input, NOW + 30)).0,
            "INVALID"
        );
        input = update_input(&run, &a.id, a.updated_at);
        input.blocked_by = Some(vec![]);
        assert_eq!(
            expect_refused(call(&mut conn, &input, NOW + 30)).0,
            "INVALID"
        );
        input.blocked_by = None;
        input.owner = Some("Nobody".to_owned());
        assert_eq!(
            expect_refused(call(&mut conn, &input, NOW + 30)).0,
            "UNKNOWN_PARTNER"
        );
        input.owner = None;
        input.status = Some("nope".to_owned());
        assert_eq!(
            expect_refused(call(&mut conn, &input, NOW + 30)).0,
            "INVALID"
        );

        // Unknown id and a card from another channel are NOT_FOUND.
        let mut missing = update_input(&run, "missing-card", 1);
        missing.status = Some("in_progress".to_owned());
        assert_eq!(
            expect_refused(call(&mut conn, &missing, NOW + 30)).0,
            "NOT_FOUND"
        );

        // Completing B before A is rejected (incomplete dependency).
        let mut finish_b = update_input(&run, &b.id, b.updated_at);
        finish_b.status = Some("completed".to_owned());
        assert_eq!(
            expect_refused(call(&mut conn, &finish_b, NOW + 40)).0,
            "INVALID"
        );

        // Complete A, then B (turn the review hand-off off for this transition test).
        conn.execute("UPDATE task SET needs_review=0 WHERE channel_id=?1", [CH])
            .unwrap();
        let a_now = expect_list(call(&mut conn, &base(&run, "claude", "list"), NOW + 45))
            .into_iter()
            .find(|t| t.id == a.id)
            .unwrap();
        let mut finish_a = update_input(&run, &a.id, a_now.updated_at);
        finish_a.status = Some("completed".to_owned());
        let a_done = expect_task(call(&mut conn, &finish_a, NOW + 50));
        assert_eq!(a_done.status, "completed");
        let b_now = expect_list(call(&mut conn, &base(&run, "claude", "list"), NOW + 60))
            .into_iter()
            .find(|t| t.id == b.id)
            .unwrap();
        finish_b = update_input(&run, &b.id, b_now.updated_at);
        finish_b.status = Some("completed".to_owned());
        assert_eq!(
            expect_task(call(&mut conn, &finish_b, NOW + 70)).status,
            "completed"
        );

        // completed -> pending is not an allowed transition.
        let c_now = expect_list(call(&mut conn, &base(&run, "claude", "list"), NOW + 80))
            .into_iter()
            .find(|t| t.id == b.id)
            .unwrap();
        let mut back = update_input(&run, &b.id, c_now.updated_at);
        back.status = Some("pending".to_owned());
        assert_eq!(
            expect_refused(call(&mut conn, &back, NOW + 90)).0,
            "INVALID"
        );
    }

    #[test]
    fn update_owner_only_keeps_status_and_other_channel_task_is_not_found() {
        let mut conn = db();
        let run = running_run(&mut conn, CH, "claude");
        let task = expect_task(call(&mut conn, &create_input(&run, "Card"), NOW + 10));

        let mut input = update_input(&run, &task.id, task.updated_at);
        input.owner = Some("claude".to_owned());
        let updated = expect_task(call(&mut conn, &input, NOW + 20));
        assert_eq!(updated.status, "pending");
        assert_eq!(updated.owner.as_deref(), Some("Claude"));

        // A task living on another channel is invisible from `general`.
        let now = NOW + 30;
        let task_id = "other-channel-task";
        conn.execute(
            "INSERT INTO task(id,channel_id,title,version,status,device_id,updated_at)
             VALUES(?1,'lab','Lab card',1,'pending','desktop',?2)",
            params![task_id, now],
        )
        .unwrap();
        let mut foreign = update_input(&run, task_id, now);
        foreign.status = Some("in_progress".to_owned());
        assert_eq!(
            expect_refused(call(&mut conn, &foreign, NOW + 40)).0,
            "NOT_FOUND"
        );
        // Same card id also cannot be completed via `general` if it's only in `lab`.
        assert_eq!(
            expect_list(call(&mut conn, &base(&run, "claude", "list"), NOW + 50)).len(),
            1
        );
    }

    #[test]
    fn list_returns_at_most_hundred_cards_newest_first() {
        let mut conn = db();
        let run = running_run(&mut conn, CH, "claude");
        let tx = conn.transaction().unwrap();
        for i in 0..103 {
            let created = NOW + i;
            tx.execute(
                "INSERT INTO task(id,channel_id,title,version,status,device_id,updated_at)
                 VALUES(?1,?2,?3,1,'pending','desktop',?4)",
                params![format!("card-{i:03}"), CH, format!("Card {i}"), created],
            )
            .unwrap();
        }
        tx.commit().unwrap();
        let tasks = expect_list(call(&mut conn, &base(&run, "claude", "list"), NOW + 1000));
        assert_eq!(tasks.len(), LIST_LIMIT);
        assert_eq!(tasks[0].id, "card-102");
        assert_eq!(tasks[99].id, "card-003");
    }

    #[test]
    fn create_with_parent_and_checklist_stores_tree_fields() {
        let mut conn = db();
        let run = running_run(&mut conn, CH, "claude");
        let root = expect_task(call(&mut conn, &create_input(&run, "Root"), NOW + 10));
        assert_eq!(root.parent_id, None);
        assert_eq!(root.position, 0);
        assert!(root.checklist.is_empty());
        assert!(root.needs_review);
        assert_eq!(root.review_state, "none");
        assert_eq!(root.review_round, 0);
        assert_eq!(root.reviewer, None);
        assert_eq!(root.review_note, None);
        assert_eq!(root.submission_note, None);

        let mut child_input = create_input(&run, "Child");
        child_input.parent_id = Some(root.id.clone());
        child_input.checklist = Some(vec![
            ChecklistItem {
                title: "  第一步  ".to_owned(),
                done: false,
            },
            ChecklistItem {
                title: "第二步".to_owned(),
                done: true,
            },
        ]);
        let child = expect_task(call(&mut conn, &child_input, NOW + 20));
        assert_eq!(child.parent_id.as_deref(), Some(root.id.as_str()));
        assert_eq!(child.position, 0);
        assert_eq!(child.checklist.len(), 2);
        assert_eq!(child.checklist[0].title, "第一步");
        assert!(!child.checklist[0].done);
        assert_eq!(child.checklist[1].title, "第二步");
        assert!(child.checklist[1].done);

        // Siblings are appended after existing ones; a second root lands at position 1.
        let mut sibling_input = create_input(&run, "Sibling");
        sibling_input.parent_id = Some(root.id.clone());
        let sibling = expect_task(call(&mut conn, &sibling_input, NOW + 30));
        assert_eq!(sibling.position, 1);
        let root2 = expect_task(call(&mut conn, &create_input(&run, "Root 2"), NOW + 40));
        assert_eq!(root2.position, 1);
        assert_eq!(root2.parent_id, None);

        // Third layer is allowed, fourth is not.
        let mut grand_input = create_input(&run, "Grand");
        grand_input.parent_id = Some(child.id.clone());
        let grand = expect_task(call(&mut conn, &grand_input, NOW + 50));
        assert_eq!(grand.parent_id.as_deref(), Some(child.id.as_str()));
        let mut too_deep = create_input(&run, "Too deep");
        too_deep.parent_id = Some(grand.id.clone());
        assert_eq!(
            expect_refused(call(&mut conn, &too_deep, NOW + 60)).0,
            "INVALID"
        );
    }

    #[test]
    fn create_rejects_unknown_parent_and_bad_checklist() {
        let mut conn = db();
        let run = running_run(&mut conn, CH, "claude");
        let mut unknown = create_input(&run, "Child");
        unknown.parent_id = Some("no-such-task".to_owned());
        assert_eq!(
            expect_refused(call(&mut conn, &unknown, NOW + 10)).0,
            "INVALID"
        );

        let mut blank_parent = create_input(&run, "Top");
        blank_parent.parent_id = Some("   ".to_owned());
        let top = expect_task(call(&mut conn, &blank_parent, NOW + 20));
        assert_eq!(top.parent_id, None);

        let mut nine = create_input(&run, "Nine");
        nine.checklist = Some(
            (0..9)
                .map(|i| ChecklistItem {
                    title: format!("step {i}"),
                    done: false,
                })
                .collect(),
        );
        assert_eq!(
            expect_refused(call(&mut conn, &nine, NOW + 30)).0,
            "INVALID"
        );

        let mut blank_item = create_input(&run, "Blank");
        blank_item.checklist = Some(vec![ChecklistItem {
            title: "   ".to_owned(),
            done: false,
        }]);
        assert_eq!(
            expect_refused(call(&mut conn, &blank_item, NOW + 40)).0,
            "INVALID"
        );

        let mut long_item = create_input(&run, "Long");
        long_item.checklist = Some(vec![ChecklistItem {
            title: "长".repeat(41),
            done: false,
        }]);
        assert_eq!(
            expect_refused(call(&mut conn, &long_item, NOW + 50)).0,
            "INVALID"
        );

        let mut with_status = create_input(&run, "Status");
        with_status.status = Some("pending".to_owned());
        assert_eq!(
            expect_refused(call(&mut conn, &with_status, NOW + 60)).0,
            "INVALID"
        );

        let mut with_note = create_input(&run, "Note");
        with_note.note = Some("done".to_owned());
        assert_eq!(
            expect_refused(call(&mut conn, &with_note, NOW + 70)).0,
            "INVALID"
        );
    }

    #[test]
    fn update_replaces_checklist_sets_note_and_refuses_parent() {
        let mut conn = db();
        let run = running_run(&mut conn, CH, "claude");
        let task = expect_task(call(&mut conn, &create_input(&run, "Card"), NOW + 10));

        let mut tick = update_input(&run, &task.id, task.updated_at);
        tick.checklist = Some(vec![
            ChecklistItem {
                title: "a".to_owned(),
                done: true,
            },
            ChecklistItem {
                title: "b".to_owned(),
                done: false,
            },
        ]);
        tick.note = Some("  做完了  \n第二行  ".to_owned());
        let with_list = expect_task(call(&mut conn, &tick, NOW + 20));
        assert_eq!(with_list.checklist.len(), 2);
        assert!(with_list.checklist[0].done);
        assert_eq!(
            with_list.submission_note.as_deref(),
            Some("做完了  \n第二行")
        );

        // Omitting checklist / note keeps the stored values.
        let mut status_only = update_input(&run, &task.id, with_list.updated_at);
        status_only.status = Some("in_progress".to_owned());
        let progressed = expect_task(call(&mut conn, &status_only, NOW + 30));
        assert_eq!(progressed.checklist.len(), 2);
        assert_eq!(
            progressed.submission_note.as_deref(),
            Some("做完了  \n第二行")
        );

        // An empty note clears it; an empty checklist clears all steps.
        let mut clear = update_input(&run, &task.id, progressed.updated_at);
        clear.note = Some("   ".to_owned());
        clear.checklist = Some(vec![]);
        let cleared = expect_task(call(&mut conn, &clear, NOW + 40));
        assert_eq!(cleared.submission_note, None);
        assert!(cleared.checklist.is_empty());

        let mut parent = update_input(&run, &task.id, cleared.updated_at);
        parent.parent_id = Some("general-root".to_owned());
        assert_eq!(
            expect_refused(call(&mut conn, &parent, NOW + 50)).0,
            "INVALID"
        );

        let mut long_note = update_input(&run, &task.id, cleared.updated_at);
        long_note.note = Some("长".repeat(2001));
        assert_eq!(
            expect_refused(call(&mut conn, &long_note, NOW + 55)).0,
            "INVALID"
        );

        let mut ctrl_note = update_input(&run, &task.id, cleared.updated_at);
        ctrl_note.note = Some("bad\u{0007}note".to_owned());
        assert_eq!(
            expect_refused(call(&mut conn, &ctrl_note, NOW + 56)).0,
            "INVALID"
        );

        // Nothing to change is refused.
        let nothing = update_input(&run, &task.id, cleared.updated_at);
        assert_eq!(
            expect_refused(call(&mut conn, &nothing, NOW + 60)).0,
            "INVALID"
        );
    }
}
