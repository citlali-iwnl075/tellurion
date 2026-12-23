//! S231 (G1b): goal board flows — autopilot assignment, review hand-off and change proposals.
//!
//! Existing triggers for goal ticks (no new timers):
//! - when a review backoff expires (cron::timer_tick)
//! - on a partner run settling (`dispatch::update_tx_inner`)
//! - when a task becomes doable (`peer_tasks` create/update, desktop collaboration apply)
//! - when the user turns autopilot back on (`goal_board::patch_goal`)
//!
//! Auto assignment picks a free partner with the same rules as `peer_dispatch`'s `to:"auto"`
//! (lane free, quota sufficient/fresh, hold skipped, most remaining quota first, tie → longest
//! not dispatched, tie → member id). Each auto-assigned piece of work is its own chain.
//! Tasks that need review are handed to a Claude (`anthropic`) or Codex (`openai`) partner
//! that is not the owner; two "changes" rounds hand the item back to the user with a question card.
//!
//! Goal task runs (`run.kind = 'goal_task'`) and review runs (`run.kind = 'goal_review'`) use a
//! hidden trigger message (`message.kind = 'goal_trigger'`, filtered out of `db::messages` and
//! never pushed as a `message.created` event) so the channel feed stays quiet as designed §4.3.

use axum::extract::State;
use axum::response::{IntoResponse, Response};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::Value;
use uuid::Uuid;

use crate::collaboration::next_stamp;
use crate::commands::Change;
use crate::goal_board::{self, TaskRaw};
use crate::http::{App, Body, parse};
use crate::peer_dispatch::{self, QuotaState};
use crate::peer_tasks::{self, TasksOutcome};
use crate::wire::ActivityPhase;
use crate::wire::{TaskChange, TeamProposal, TeamProposalResult, TeamReview, TeamTaskResult};
use crate::{Error, Result};

pub(crate) const TASK_RUN_KIND: &str = "goal_task";
pub(crate) const REVIEW_RUN_KIND: &str = "goal_review";
pub(crate) const TRIGGER_MESSAGE_KIND: &str = "goal_trigger";
pub(crate) const MAX_REVIEW_ROUNDS: i64 = 2;
pub(crate) const FAIL_LIMIT: i64 = 2;
pub(crate) const REVIEW_NOTE_MAX: usize = 1000;
pub(crate) const REASON_MAX: usize = 500;
pub(crate) const DISCUSSED_BY_MAX: usize = 8;
/// First line of a review note shown on the channel line is clipped to this many chars.
const CHANNEL_NOTE_CHARS: usize = 60;
/// S247 高1: after a review round ends without a verdict, the same item waits at least this long
/// before it may be sent out for review again.
pub(crate) const REVIEW_RETRY_MS: i64 = 10 * 60 * 1000;
/// S263 (#24): 开工交接规则。所有派工类隐藏触发消息（自动分配、审查、审查退回、值班指派/转派）
/// 都接在提示文字后面；字面与 protocol/promptRules.mjs 的 HANDOFF_RULES 一致，改动请两边一起改。
pub(crate) const HANDOFF_RULES: &str = "交接规则：① 开工回复第一段先用两三句话复述自己理解的任务范围（用自己的话讲清要做什么、不做什么，不是照抄原话，也不是进度句）；② 受伙伴交办的工作，过程中不另外向用户报进度，做完只回报交办人（用户直接点名的照旧）。";

pub(crate) fn is_goal_run(kind: &str) -> bool {
    kind == TASK_RUN_KIND || kind == REVIEW_RUN_KIND
}

pub(crate) struct FlowFields {
    pub(crate) review_run_id: Option<String>,
    pub(crate) auto_hold: i64,
    pub(crate) assign_run_id: Option<String>,
    pub(crate) fail_streak: i64,
    pub(crate) retry_after: Option<i64>,
    pub(crate) review_base_updated_at: Option<i64>,
}

pub(crate) fn flow_fields(tx: &Connection, task_id: &str) -> Result<FlowFields> {
    let row = tx
        .query_row(
            "SELECT review_run_id, auto_hold, assign_run_id, fail_streak, retry_after,
                    review_base_updated_at
             FROM task WHERE id=?1",
            [task_id],
            |r| {
                Ok(FlowFields {
                    review_run_id: r.get(0)?,
                    auto_hold: r.get(1)?,
                    assign_run_id: r.get(2)?,
                    fail_streak: r.get(3)?,
                    retry_after: r.get(4)?,
                    review_base_updated_at: r.get(5)?,
                })
            },
        )
        .optional()?;
    Ok(row.unwrap_or(FlowFields {
        review_run_id: None,
        auto_hold: 0,
        assign_run_id: None,
        fail_streak: 0,
        retry_after: None,
        review_base_updated_at: None,
    }))
}

/// Desktop overrides must retire only this task's review, in the same transaction
/// that removes its link. Do not stop unrelated work on the reviewer's lane.
pub(crate) fn interrupt_review_tx(
    tx: &Transaction<'_>,
    channel: &str,
    id: &str,
    now: i64,
) -> Result<()> {
    let active: Option<(String, String, String, bool)> = tx
        .query_row(
            "SELECT r.id,r.partner_id,r.status,
                    r.kind=?3 AND m.channel_id=t.channel_id AND r.partner_id IS t.reviewer_id
             FROM task t JOIN run r ON r.id=t.review_run_id JOIN message m ON m.id=r.message_id
             WHERE t.id=?1 AND t.channel_id=?2 AND r.status IN ('queued','running')",
            params![id, channel, REVIEW_RUN_KIND],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((run, partner, status, valid)) = active else {
        return Ok(());
    };
    if !valid {
        return Err(Error::TaskInUse);
    }
    let mut lane = crate::activity::lane(tx, channel, &partner)?;
    if status == "running" {
        return crate::activity::advance(
            tx,
            &run,
            ActivityPhase::Interrupted,
            lane.thinking_seconds,
            lane.steps,
            now,
        );
    }
    if tx.execute(
        "UPDATE run SET status='interrupted' WHERE id=?1 AND status='queued'",
        [&run],
    )? != 1
    {
        return Err(Error::Revision);
    }
    if lane.run_id.as_deref() == Some(&run) {
        match crate::activity::head(tx, channel, &partner) {
            Ok((next, message)) => {
                lane.run_id = Some(next);
                lane.message_id = Some(message);
                lane.phase = ActivityPhase::Queued;
            }
            Err(Error::Missing) => lane.phase = ActivityPhase::Interrupted,
            Err(e) => return Err(e),
        }
        lane.busy_since = None;
        lane.thinking_seconds = 0;
        lane.steps.clear();
    }
    crate::activity::publish(tx, lane, now)
}

/// A substantive edit reopens reviewed work. The caller writes the new content,
/// checks the revision and publishes the change in this same transaction.
pub(crate) fn invalidate_review_tx(
    tx: &Transaction<'_>,
    channel: &str,
    id: &str,
    now: i64,
) -> Result<()> {
    interrupt_review_tx(tx, channel, id, now)?;
    tx.execute(
        "UPDATE task SET review_state='none', reviewer_id=NULL, review_run_id=NULL,
                review_round=0, review_note=NULL, review_base_updated_at=NULL,
                status=CASE WHEN status='completed' AND needs_review<>0 AND review_state='passed'
                            THEN 'in_progress' ELSE status END,
                fail_streak=CASE WHEN review_state IN ('waiting','reviewing') THEN 0 ELSE fail_streak END,
                retry_after=NULL
         WHERE id=?1 AND channel_id=?2",
        params![id, channel],
    )?;
    Ok(())
}

fn clip_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        text.chars().take(max).collect()
    }
}

fn first_line(text: &str) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    clip_chars(line, CHANNEL_NOTE_CHARS)
}

/// Inserts a hidden trigger message. It bumps `channel_seq` but pushes no `message.created`
/// event, and `db::messages` filters `kind='goal_trigger'` out of the channel history.
fn insert_trigger_message_tx(
    tx: &Transaction<'_>,
    channel_id: &str,
    text: &str,
    now: i64,
) -> Result<String> {
    let id = Uuid::new_v4().to_string();
    let seq: Option<i64> = tx
        .query_row(
            "UPDATE channel SET channel_seq=channel_seq+1 WHERE id=?1 RETURNING channel_seq",
            [channel_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(seq) = seq else {
        return Err(Error::Missing);
    };
    // S263 (#24): append the hand-off rules to every dispatch-like trigger text.
    let text = if text.contains(HANDOFF_RULES) {
        text.to_string()
    } else {
        format!("{text}\n{HANDOFF_RULES}")
    };
    tx.execute(
        "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,
                             device_id,text,created_at,kind)
         VALUES(?1,?2,?3,?1,'system','system','system','desktop',?4,?5,?6)",
        params![id, channel_id, seq, text, now, TRIGGER_MESSAGE_KIND],
    )?;
    Ok(id)
}

/// Partner has work in hand that is not out for review (waiting/reviewing ones do not count).
pub(crate) fn owns_active_task(
    tx: &Connection,
    channel_id: &str,
    partner_id: &str,
) -> Result<bool> {
    let count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM task
         WHERE channel_id=?1 AND owner_id=?2 AND status<>'completed'
           AND review_state NOT IN ('waiting','reviewing')",
        params![channel_id, partner_id],
        |r| r.get(0),
    )?;
    Ok(count > 0)
}

pub(crate) fn has_children(tx: &Connection, channel_id: &str, task_id: &str) -> Result<bool> {
    let count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM task WHERE channel_id=?1 AND parent_id=?2",
        params![channel_id, task_id],
        |r| r.get(0),
    )?;
    Ok(count > 0)
}

fn provider_of(tx: &Connection, partner_id: &str) -> Result<String> {
    Ok(tx
        .query_row(
            "SELECT provider FROM partner WHERE id=?1",
            [partner_id],
            |r| r.get::<_, String>(0),
        )
        .optional()?
        .unwrap_or_default())
}

fn is_review_provider(provider: &str) -> bool {
    matches!(provider, "anthropic" | "openai")
}

fn lane_free(tx: &Connection, channel_id: &str, partner_id: &str) -> Result<bool> {
    Ok(!peer_dispatch::lane_busy(tx, channel_id, partner_id)?.0)
}

/// `quota_state` reads the `temp.quota_window` table, which only exists on live connections
/// (test fixtures do not create it). Quota rules (S286: API partners without a window are
/// sufficient, subscription partners that never reported quota are uncertain, reset windows
/// are sufficient again) live in `peer_dispatch::quota_state`; this is only the missing-table
/// fallback.
pub(crate) fn quota_or_default(tx: &Connection, partner_id: &str, now: i64) -> QuotaState {
    peer_dispatch::quota_state(tx, partner_id, now).unwrap_or_else(|_| {
        let subscription = peer_dispatch::is_subscription_partner(partner_id);
        QuotaState {
            used: None,
            fresh: false,
            sufficient: !subscription,
            uncertain: subscription,
            remaining: 100,
        }
    })
}

/// Rules copied from `peer_dispatch`'s `to:"auto"` pick (fresh sufficient first, stale quota as
/// a last resort), with the extra goal-board rules: skip limited partners, skip members that
/// already have a piece of work in hand, and (for review) only Claude/Codex, never the owner.
fn pick_partner_tx(
    tx: &Transaction<'_>,
    channel_id: &str,
    team_id: &str,
    exclude: Option<&str>,
    reviewers_only: bool,
    now: i64,
) -> Result<Option<(String, String)>> {
    let members = peer_dispatch::team_members(tx, team_id)?;
    let mut pool: Vec<(String, String, i64, i64)> = Vec::new(); // id, display, remaining, last
    let mut fallback: Vec<(String, String, i64)> = Vec::new(); // id, display, last
    for m in members {
        if exclude == Some(m.id.as_str()) {
            continue;
        }
        if reviewers_only && !is_review_provider(&provider_of(tx, &m.id)?) {
            continue;
        }
        if owns_active_task(tx, channel_id, &m.id)? {
            continue;
        }
        if !lane_free(tx, channel_id, &m.id)? {
            continue;
        }
        if crate::partner_limit::hold_until_tx(tx, &m.id, now)?.is_some() {
            continue;
        }
        // S402: partners on today's daily-limit hold are skipped by automatic assignment
        // (and by automatic review picking), same as limited ones.
        if crate::daily_hold::is_held_tx(tx, &m.id, now)? {
            continue;
        }
        let q: QuotaState = quota_or_default(tx, &m.id, now);
        if q.sufficient {
            let last = peer_dispatch::last_dispatched_at(tx, &m.id)?;
            pool.push((m.id.clone(), m.display.clone(), q.remaining, last));
        } else if q.uncertain {
            let last = peer_dispatch::last_dispatched_at(tx, &m.id)?;
            fallback.push((m.id.clone(), m.display.clone(), last));
        }
    }
    if pool.is_empty() {
        if fallback.is_empty() {
            return Ok(None);
        }
        fallback.sort_by(|a, b| a.2.cmp(&b.2).then_with(|| a.0.cmp(&b.0)));
        let (id, display, _) = fallback.remove(0);
        return Ok(Some((id, display)));
    }
    pool.sort_by(|a, b| {
        b.2.cmp(&a.2)
            .then_with(|| a.3.cmp(&b.3))
            .then_with(|| a.0.cmp(&b.0))
    });
    let (id, display, _, _) = pool.remove(0);
    Ok(Some((id, display)))
}

/// Owner can be woken for a NEW goal task run right now (free lane, quota ok, not limited,
/// not held for today's daily limit). Only gates starting a run — review runs and fix runs that
/// were already queued or are running are never checked here (dispatch's claim SQL is untouched).
fn partner_ready_for_run(
    tx: &Connection,
    channel_id: &str,
    partner_id: &str,
    now: i64,
) -> Result<bool> {
    if !crate::collaboration::owner_allowed(tx, channel_id, partner_id)?
        || !lane_free(tx, channel_id, partner_id)?
    {
        return Ok(false);
    }
    if crate::partner_limit::hold_until_tx(tx, partner_id, now)?.is_some() {
        return Ok(false);
    }
    // S402: a partner held for today's daily limit is not woken automatically (this also
    // covers rework after a review rejection, which goes through this readiness check).
    if crate::daily_hold::is_held_tx(tx, partner_id, now)? {
        return Ok(false);
    }
    let q = quota_or_default(tx, partner_id, now);
    Ok(q.sufficient || q.uncertain)
}

/// Creates the hidden trigger message, queues a run for `owner_id`, gives it its own chain,
/// and links the task to the run. Returns the new run id.
#[allow(clippy::too_many_arguments)]
pub(crate) fn start_task_run_tx(
    tx: &Transaction<'_>,
    channel_id: &str,
    task: &TaskRaw,
    owner_id: &str,
    trigger_text: &str,
    now: i64,
) -> Result<String> {
    let message_id = insert_trigger_message_tx(tx, channel_id, trigger_text, now)?;
    let run_id = crate::activity::enqueue(tx, channel_id, &message_id, owner_id, now)?;
    let chain_id = peer_dispatch::open_chain_for_message_tx(tx, channel_id, &message_id, now)?
        .ok_or(Error::Storage)?;
    tx.execute(
        "UPDATE run SET kind=?1, chain_id=?2 WHERE id=?3",
        params![TASK_RUN_KIND, chain_id, run_id],
    )?;
    let stamp = next_stamp(now, task.updated_at);
    let changed = tx.execute(
        "UPDATE task SET status='in_progress', owner_id=?1, assign_run_id=?2, retry_after=NULL,
                updated_at=?3, updated_by=NULL
         WHERE id=?4 AND channel_id=?5 AND updated_at=?6",
        params![
            owner_id,
            run_id,
            stamp,
            task.id,
            channel_id,
            task.updated_at
        ],
    )?;
    if changed != 1 {
        return Err(Error::Revision);
    }
    Change::Collaboration(channel_id, &task.id).append(tx, stamp, None)?;
    Ok(run_id)
}

/// Tries to pick a reviewer for a task sitting in `review_state='waiting'`. Returns true when a
/// review run was started (`review_state` becomes `reviewing`).
pub(crate) fn start_review_tx(
    tx: &Transaction<'_>,
    channel_id: &str,
    task_id: &str,
    now: i64,
) -> Result<bool> {
    let Some(raw) = goal_board::read_raw(tx, channel_id, task_id)? else {
        return Ok(false);
    };
    if raw.status != "in_progress" || raw.review_state != "waiting" || raw.needs_review == 0 {
        return Ok(false);
    }
    let fields = flow_fields(tx, task_id)?;
    if fields.review_run_id.is_some() {
        return Ok(false);
    }
    // S247 高1/高6: 手动停止或失败暂停的项不再自动重派；上一轮无结论后至少隔 10 分钟才重派。
    if fields.auto_hold != 0 {
        return Ok(false);
    }
    if fields.retry_after.is_some_and(|at| at > now) {
        return Ok(false);
    }
    let team_id: Option<String> = tx
        .query_row(
            "SELECT team_id FROM live_channel WHERE id=?1 AND kind='team'",
            [channel_id],
            |r| r.get(0),
        )
        .optional()?
        .flatten();
    let Some(team_id) = team_id else {
        return Ok(false);
    };
    let Some((reviewer_id, _display)) =
        pick_partner_tx(tx, channel_id, &team_id, raw.owner_id.as_deref(), true, now)?
    else {
        return Ok(false);
    };
    let trigger_text = match raw.submission_note.as_deref().map(str::trim) {
        Some(note) if !note.is_empty() => {
            format!("审查『{}』：{}", raw.title, clip_chars(note, 500))
        }
        _ => format!("审查『{}』", raw.title),
    };
    let message_id = insert_trigger_message_tx(tx, channel_id, &trigger_text, now)?;
    let run_id = crate::activity::enqueue(tx, channel_id, &message_id, &reviewer_id, now)?;
    let chain_id = peer_dispatch::open_chain_for_message_tx(tx, channel_id, &message_id, now)?
        .ok_or(Error::Storage)?;
    tx.execute(
        "UPDATE run SET kind=?1, chain_id=?2 WHERE id=?3",
        params![REVIEW_RUN_KIND, chain_id, run_id],
    )?;
    let stamp = next_stamp(now, raw.updated_at);
    // S247 高3: 记下送审时的版本（本次写入的 updated_at），审查通过时必须与当前版本一致。
    let changed = tx.execute(
        "UPDATE task SET reviewer_id=?1, review_state='reviewing', review_run_id=?2,
                review_base_updated_at=?3, updated_at=?3, updated_by=NULL
         WHERE id=?4 AND channel_id=?5 AND updated_at=?6",
        params![
            reviewer_id,
            run_id,
            stamp,
            task_id,
            channel_id,
            raw.updated_at
        ],
    )?;
    if changed != 1 {
        return Err(Error::Revision);
    }
    Change::Collaboration(channel_id, task_id).append(tx, stamp, None)?;
    Ok(true)
}

/// Channel line for a task finished without review (`✓ <title> · <owner>做完`).
pub(crate) fn on_task_done_tx(
    tx: &Transaction<'_>,
    channel_id: &str,
    task_id: &str,
    actor_id: Option<&str>,
    now: i64,
) -> Result<()> {
    let Some(raw) = goal_board::read_raw(tx, channel_id, task_id)? else {
        return Ok(());
    };
    let doer = match raw.owner_id.as_deref().or(actor_id) {
        Some(id) => peer_dispatch::partner_display(tx, channel_id, id),
        None => String::new(),
    };
    let text = if doer.is_empty() {
        format!("✓ {} · 做完", raw.title)
    } else {
        format!("✓ {} · {}做完", raw.title, doer)
    };
    peer_dispatch::insert_system_notice_tx(tx, channel_id, &text, None, None, now)?;
    Ok(())
}

/// Wake quiet channels only for outstanding retries. Selection and dispatch share
/// a transaction, so a timer tick cannot race an activity-triggered review.
pub(crate) fn retry_due_reviews(conn: &mut Connection, now: i64) -> Result<()> {
    let tx = conn.transaction()?;
    let channels = {
        let mut stmt = tx.prepare(
            "SELECT DISTINCT channel_id FROM task
             WHERE retry_after<=?1 AND status='in_progress' AND review_state='waiting'
               AND needs_review<>0 AND review_run_id IS NULL AND auto_hold=0
             ORDER BY channel_id",
        )?;
        stmt.query_map([now], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for channel in channels {
        tick_tx(&tx, &channel, now)?;
    }
    tx.commit()?;
    Ok(())
}

/// The existing dispatch tick (no new timer): pick reviewers for waiting tasks, wake owners of
/// tasks returned by review, then (only when autopilot is on) auto-assign doable leaf tasks.
pub(crate) fn tick_tx(tx: &Transaction<'_>, channel_id: &str, now: i64) -> Result<()> {
    let channel: Option<(Option<String>, i64, Option<String>)> = tx
        .query_row(
            "SELECT team_id, autopilot, goal_title FROM live_channel WHERE id=?1 AND kind='team'",
            [channel_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((team_id, autopilot, goal_title)) = channel else {
        return Ok(());
    };
    let Some(team_id) = team_id else {
        return Ok(());
    };

    // 1) waiting for a reviewer → try to give it to a free Claude/Codex partner.
    let mut waiting: Vec<String> = {
        let mut stmt = tx.prepare(
            "SELECT id FROM task
             WHERE channel_id=?1 AND status='in_progress' AND review_state='waiting'
               AND needs_review<>0 AND review_run_id IS NULL
             ORDER BY updated_at ASC, id ASC",
        )?;
        let rows = stmt.query_map([channel_id], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        out
    };
    for id in waiting.drain(..) {
        start_review_tx(tx, channel_id, &id, now)?;
    }

    // 2) tasks returned by review → wake the original owner with the review note.
    let rework_ids: Vec<String> = {
        let mut stmt = tx.prepare(
            "SELECT id FROM task
             WHERE channel_id=?1 AND review_state='changes' AND status='in_progress'
               AND assign_run_id IS NULL AND auto_hold=0 AND owner_id IS NOT NULL
             ORDER BY updated_at ASC, id ASC",
        )?;
        let rows = stmt.query_map([channel_id], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        out
    };
    for id in rework_ids {
        let Some(raw) = goal_board::read_raw(tx, channel_id, &id)? else {
            continue;
        };
        let Some(owner) = raw.owner_id.clone() else {
            continue;
        };
        if !partner_ready_for_run(tx, channel_id, &owner, now)? {
            continue;
        }
        let note = raw.review_note.clone().unwrap_or_default();
        let text = if note.trim().is_empty() {
            format!("审查退回『{}』", raw.title)
        } else {
            format!("审查退回『{}』：{}", raw.title, note)
        };
        start_task_run_tx(tx, channel_id, &raw, &owner, &text, now)?;
    }

    if autopilot == 0 {
        return Ok(());
    }
    // S247 高4: 自动分配只在频道已设目标标题且 autopilot=1 时才跑；
    // 升级前就存在的旧频道没有目标标题，旧任务不会自己开工。
    let goal_set = goal_title
        .as_deref()
        .is_some_and(|title| !title.trim().is_empty());
    if !goal_set {
        return Ok(());
    }

    // 3) autopilot: free partners claim doable leaf tasks, top to bottom.
    let tasks = goal_board::list_raw(tx, channel_id, "position ASC, created_at ASC, id ASC", -1)?;
    for raw in tasks {
        if raw.status != "pending" || raw.owner_id.is_some() {
            continue;
        }
        let fields = flow_fields(tx, &raw.id)?;
        if fields.auto_hold != 0 {
            continue;
        }
        if has_children(tx, channel_id, &raw.id)? {
            continue;
        }
        if crate::collaboration::has_incomplete_dependency(tx, channel_id, &raw.blocked_by)? {
            continue;
        }
        let Some((owner_id, _display)) =
            pick_partner_tx(tx, channel_id, &team_id, None, false, now)?
        else {
            // S236: nobody can take it → leave a trigger event for the duty model.
            crate::duty::on_auto_assign_failed_tx(
                tx, &team_id, channel_id, &raw.id, &raw.title, now,
            )?;
            break;
        };
        let text = format!("自动分配：『{}』", raw.title);
        start_task_run_tx(tx, channel_id, &raw, &owner_id, &text, now)?;
    }
    Ok(())
}

/// A recovered goal may already have produced external effects. Keep its
/// original owner but require an explicit, versioned desktop resume. Do not
/// turn a restart into a provider failure or schedule an automatic retry.
pub(crate) fn hold_after_restart(
    tx: &Transaction<'_>,
    run: &str,
    channel: &str,
    now: i64,
) -> Result<()> {
    let link: Option<(String, i64, bool)> = tx
        .query_row(
            "SELECT id, updated_at, review_run_id IS ?1 FROM task
         WHERE channel_id=?2 AND (assign_run_id=?1 OR review_run_id=?1)
           AND status='in_progress'",
            params![run, channel],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((task, updated, review)) = link else {
        return Ok(());
    };
    let stamp = next_stamp(now, updated);
    let sql = if review {
        "UPDATE task SET review_state='waiting',reviewer_id=NULL,review_run_id=NULL,
                review_base_updated_at=NULL,retry_after=NULL,auto_hold=?1,updated_at=?2,updated_by=NULL
          WHERE id=?3 AND review_run_id=?4"
    } else {
        "UPDATE task SET status='pending',assign_run_id=NULL,retry_after=NULL,
                auto_hold=?1,updated_at=?2,updated_by=NULL WHERE id=?3 AND assign_run_id=?4"
    };
    if tx.execute(sql, params![goal_board::RESTART_HOLD, stamp, task, run])? != 1 {
        return Err(Error::Revision);
    }
    Change::Collaboration(channel, &task).append(tx, stamp, None)?;
    Ok(())
}

pub(crate) fn resume_tx(tx: &Transaction<'_>, id: &str, expected: i64, now: i64) -> Result<String> {
    let (channel, _, updated) = crate::collaboration::task_for_update(tx, id)?;
    crate::db::require_live_channel(tx, &channel)?;
    let task = goal_board::read_raw(tx, &channel, id)?.ok_or(Error::Missing)?;
    if updated != expected
        || has_children(tx, &channel, id)?
        || crate::collaboration::has_incomplete_dependency(tx, &channel, &task.blocked_by)?
    {
        return Err(Error::Revision);
    }
    let owner = task.owner_id.as_deref().ok_or(Error::Revision)?;
    if !crate::collaboration::owner_allowed(tx, &channel, owner)? {
        return Err(Error::Revision);
    }
    // Release the hold and create the replacement run atomically. A rejected
    // request rolls both back. Replaying the request reuses the action receipt.
    if tx.execute(
        "UPDATE task SET auto_hold=0 WHERE id=? AND updated_at=? AND auto_hold=?
        AND assign_run_id IS NULL AND review_run_id IS NULL",
        params![id, expected, goal_board::RESTART_HOLD],
    )? != 1
    {
        return Err(Error::Revision);
    }
    if task.status == "in_progress" && task.review_state == "waiting" {
        if !start_review_tx(tx, &channel, id, now)? {
            return Err(Error::TeamBusy);
        }
    } else if task.status == "pending" {
        let text = format!(
            "重启后继续『{}』。先核对上轮已经完成的工作，避免重复执行。",
            task.title
        );
        start_task_run_tx(tx, &channel, &task, owner, &text, now)?;
    } else {
        return Err(Error::Revision);
    }
    Ok(channel)
}

/// Called from `dispatch::update_tx_inner` once a run has settled (after the regular
/// `peer_dispatch::on_run_settled_tx`). Only goal runs are handled here; the tick itself is
/// triggered by the caller for every settled run in a team channel.
#[allow(clippy::too_many_arguments)]
pub(crate) fn on_run_settled_tx(
    tx: &Transaction<'_>,
    run_id: &str,
    phase: &ActivityPhase,
    channel_id: &str,
    partner_id: &str,
    run_kind: &str,
    manual: bool,
    now: i64,
) -> Result<()> {
    // S247 高6: 有些调用方（如 dispatch::stop_team）不传 run_kind；以 run 表里的 kind 为准，
    // 保证停止/中断/重启回收时都能按原 runId 找到任务关联。
    let db_kind: Option<String> = tx
        .query_row("SELECT kind FROM run WHERE id=?1", [run_id], |r| r.get(0))
        .optional()?;
    let run_kind: &str = match db_kind.as_deref() {
        Some(kind) if !kind.is_empty() => kind,
        _ => run_kind,
    };
    if run_kind == TASK_RUN_KIND {
        let task: Option<(String, i64)> = tx
            .query_row(
                "SELECT id, fail_streak FROM task
                 WHERE channel_id=?1 AND assign_run_id=?2 LIMIT 1",
                params![channel_id, run_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((task_id, fail_streak)) = task else {
            // The run already handed the task off (submitted for review / completed) or the
            // assignment was cancelled; nothing to repair.
            return Ok(());
        };
        let Some(raw) = goal_board::read_raw(tx, channel_id, &task_id)? else {
            return Ok(());
        };
        if manual {
            // The user pressed stop: back to the unclaimed pool, no failure counted, no question.
            // S247 高6: 手动停止后不要马上再派，置 auto_hold。
            let stamp = next_stamp(now, raw.updated_at);
            let changed = tx.execute(
                "UPDATE task SET status='pending', owner_id=NULL, assign_run_id=NULL,
                        auto_hold=1, retry_after=NULL, updated_at=?1, updated_by=NULL
                 WHERE id=?2 AND channel_id=?3 AND updated_at=?4",
                params![stamp, task_id, channel_id, raw.updated_at],
            )?;
            if changed == 1 {
                Change::Collaboration(channel_id, &task_id).append(tx, stamp, None)?;
            }
            return Ok(());
        }
        let failures = fail_streak + 1;
        let stamp = next_stamp(now, raw.updated_at);
        let owner = raw
            .owner_id
            .clone()
            .unwrap_or_else(|| partner_id.to_string());
        if failures >= FAIL_LIMIT {
            // 连续两次失败 → 不再自动分配，插「给你的」提问卡给用户。
            let changed = tx.execute(
                "UPDATE task SET status='pending', owner_id=NULL, assign_run_id=NULL,
                        fail_streak=0, auto_hold=1, updated_at=?1, updated_by=NULL
                 WHERE id=?2 AND channel_id=?3 AND updated_at=?4",
                params![stamp, task_id, channel_id, raw.updated_at],
            )?;
            if changed == 1 {
                Change::Collaboration(channel_id, &task_id).append(tx, stamp, None)?;
            }
            let qid = Uuid::new_v4().to_string();
            let body = format!("『{}』连续两次失败，要怎么处理？", raw.title);
            tx.execute(
                "INSERT INTO question(id,channel_id,partner_id,body,state,reply,options,
                                      source_message_id,kind,payload)
                 VALUES(?1,?2,?3,?4,'open',NULL,NULL,NULL,'question',NULL)",
                params![qid, channel_id, owner, body],
            )?;
            Change::Collaboration(channel_id, &qid).append(tx, stamp, None)?;
        } else {
            let changed = tx.execute(
                "UPDATE task SET status='pending', owner_id=NULL, assign_run_id=NULL,
                        fail_streak=?1, updated_at=?2, updated_by=NULL
                 WHERE id=?3 AND channel_id=?4 AND updated_at=?5",
                params![failures, stamp, task_id, channel_id, raw.updated_at],
            )?;
            if changed == 1 {
                Change::Collaboration(channel_id, &task_id).append(tx, stamp, None)?;
            }
        }
        return Ok(());
    }

    if run_kind == REVIEW_RUN_KIND {
        // The reviewer's run ended without a verdict (or failed). `task_review` clears
        // `review_run_id`, so a verdict is a no-op here.
        let task: Option<(String, i64)> = tx
            .query_row(
                // Only a previous inconclusive review sets retry_after. Older tasks may
                // still carry an execution failure into their first review.
                "SELECT id, CASE WHEN retry_after IS NULL THEN 0 ELSE fail_streak END FROM task
                 WHERE channel_id=?1 AND review_run_id=?2 LIMIT 1",
                params![channel_id, run_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((task_id, fail_streak)) = task else {
            return Ok(());
        };
        let Some(raw) = goal_board::read_raw(tx, channel_id, &task_id)? else {
            return Ok(());
        };
        let stamp = next_stamp(now, raw.updated_at);
        if manual {
            // S247 高6: 手动停止审查链 → 清关联并置 auto_hold，不要马上再派。
            let changed = tx.execute(
                "UPDATE task SET review_state='waiting', reviewer_id=NULL, review_run_id=NULL,
                        review_base_updated_at=NULL, auto_hold=1, fail_streak=0, retry_after=NULL,
                        updated_at=?1, updated_by=NULL
                 WHERE id=?2 AND channel_id=?3 AND updated_at=?4",
                params![stamp, task_id, channel_id, raw.updated_at],
            )?;
            if changed == 1 {
                Change::Collaboration(channel_id, &task_id).append(tx, stamp, None)?;
            }
            return Ok(());
        }
        // S247 高1: 没有调用 task_review 的审查轮次算一次失败，计入 fail_streak。
        let failures = fail_streak + 1;
        let owner = raw
            .owner_id
            .clone()
            .unwrap_or_else(|| partner_id.to_string());
        if failures >= FAIL_LIMIT {
            // 连续两次审查没有结论 → 停止自动分配，并与「连续两次失败」走同一条路建卡问用户。
            let changed = tx.execute(
                "UPDATE task SET review_state='waiting', reviewer_id=NULL, review_run_id=NULL,
                        review_base_updated_at=NULL, fail_streak=0, auto_hold=1,
                        retry_after=NULL, updated_at=?1, updated_by=NULL
                 WHERE id=?2 AND channel_id=?3 AND updated_at=?4",
                params![stamp, task_id, channel_id, raw.updated_at],
            )?;
            if changed == 1 {
                Change::Collaboration(channel_id, &task_id).append(tx, stamp, None)?;
            }
            let qid = Uuid::new_v4().to_string();
            let body = format!("『{}』审查连续两次没有结论，要怎么处理？", raw.title);
            tx.execute(
                "INSERT INTO question(id,channel_id,partner_id,body,state,reply,options,
                                      source_message_id,kind,payload)
                 VALUES(?1,?2,?3,?4,'open',NULL,NULL,NULL,'question',NULL)",
                params![qid, channel_id, owner, body],
            )?;
            Change::Collaboration(channel_id, &qid).append(tx, stamp, None)?;
        } else {
            // 退避：同一项至少隔 REVIEW_RETRY_MS 才重派审查。
            let retry_after = now.saturating_add(REVIEW_RETRY_MS);
            let changed = tx.execute(
                "UPDATE task SET review_state='waiting', reviewer_id=NULL, review_run_id=NULL,
                        review_base_updated_at=NULL, fail_streak=?1, retry_after=?2,
                        updated_at=?3, updated_by=NULL
                 WHERE id=?4 AND channel_id=?5 AND updated_at=?6",
                params![
                    failures,
                    retry_after,
                    stamp,
                    task_id,
                    channel_id,
                    raw.updated_at
                ],
            )?;
            if changed == 1 {
                Change::Collaboration(channel_id, &task_id).append(tx, stamp, None)?;
            }
        }
        return Ok(());
    }
    let _ = phase;
    Ok(())
}

fn clean_review_note(raw: Option<&str>, required: bool) -> Result<Option<String>> {
    let Some(text) = raw else {
        return if required {
            Err(Error::Invalid)
        } else {
            Ok(None)
        };
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return if required {
            Err(Error::Invalid)
        } else {
            Ok(None)
        };
    }
    if trimmed.chars().count() > REVIEW_NOTE_MAX
        || trimmed
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err(Error::Invalid);
    }
    Ok(Some(trimmed.to_string()))
}

/// `task_review` (internal): only the currently designated reviewer run may pass or return.
pub(crate) fn review_task_tx(
    tx: &Transaction<'_>,
    input: &TeamReview,
    now: i64,
) -> Result<TasksOutcome> {
    if !peer_dispatch::is_valid_id(&input.run_id)
        || !peer_dispatch::is_channel_id(&input.channel_id)
        || !peer_dispatch::is_valid_id(&input.partner_id)
        || !peer_tasks::valid_task_id(&input.id)
    {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let Some(_team_id) =
        peer_dispatch::verify_sender_tx(tx, &input.run_id, &input.channel_id, &input.partner_id)?
    else {
        return Ok(TasksOutcome::refused("FORBIDDEN", 403));
    };
    let verdict = input.verdict.trim();
    if !matches!(verdict, "pass" | "changes") {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let note = match clean_review_note(input.note.as_deref(), verdict == "changes") {
        Ok(note) => note,
        Err(_) => return Ok(TasksOutcome::refused("INVALID", 400)),
    };
    let Some(raw) = goal_board::read_raw(tx, &input.channel_id, &input.id)? else {
        return Ok(TasksOutcome::refused("NOT_FOUND", 404));
    };
    let flow = flow_fields(tx, &input.id)?;
    if raw.reviewer_id.as_deref() != Some(input.partner_id.as_str())
        || flow.review_run_id.as_deref() != Some(input.run_id.as_str())
        || raw.owner_id.as_deref() == Some(input.partner_id.as_str())
    {
        // S247 高3: 审查人不能同时是负责人。
        return Ok(TasksOutcome::refused("FORBIDDEN", 403));
    }
    if raw.status != "in_progress" || !matches!(raw.review_state.as_str(), "waiting" | "reviewing")
    {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    if flow.review_base_updated_at != Some(raw.updated_at) {
        return Ok(TasksOutcome::refused("REVISION_CONFLICT", 409));
    }
    let stamp = next_stamp(now, raw.updated_at);
    if verdict == "pass" {
        let note_value = note.clone();
        let changed = tx.execute(
            "UPDATE task SET status='completed', review_state='passed', review_note=?1,
                    review_run_id=NULL, assign_run_id=NULL, review_base_updated_at=NULL,
                    fail_streak=0, retry_after=NULL, updated_at=?2, updated_by=?3
             WHERE id=?4 AND channel_id=?5 AND updated_at=?6",
            params![
                note_value,
                stamp,
                input.partner_id,
                input.id,
                input.channel_id,
                raw.updated_at
            ],
        )?;
        if changed != 1 {
            return conflict(tx, &input.channel_id, &input.id);
        }
        Change::Collaboration(&input.channel_id, &input.id).append(tx, stamp, None)?;
        let owner = raw
            .owner_id
            .as_deref()
            .map(|id| peer_dispatch::partner_display(tx, &input.channel_id, id))
            .unwrap_or_default();
        let reviewer = peer_dispatch::partner_display(tx, &input.channel_id, &input.partner_id);
        let text = if owner.is_empty() {
            format!("✓ {} · {}审查通过", raw.title, reviewer)
        } else {
            format!("✓ {} · {}做完，{}审查通过", raw.title, owner, reviewer)
        };
        peer_dispatch::insert_system_notice_tx(tx, &input.channel_id, &text, None, None, now)?;
        let row =
            goal_board::read_task_row(tx, &input.channel_id, &input.id)?.ok_or(Error::Storage)?;
        return Ok(TasksOutcome::Task(TeamTaskResult { task: row }));
    }

    // verdict == "changes"
    let note_text = note.unwrap_or_default();
    let round = raw.review_round + 1;
    let escalated = round >= MAX_REVIEW_ROUNDS;
    let changed = tx.execute(
        "UPDATE task SET review_state='changes', review_round=?1, review_note=?2,
                review_run_id=NULL, assign_run_id=NULL, auto_hold=MAX(auto_hold, ?3),
                review_base_updated_at=NULL, fail_streak=0, retry_after=NULL,
                updated_at=?4, updated_by=?5
         WHERE id=?6 AND channel_id=?7 AND updated_at=?8",
        params![
            round,
            note_text,
            i64::from(escalated),
            stamp,
            input.partner_id,
            input.id,
            input.channel_id,
            raw.updated_at
        ],
    )?;
    if changed != 1 {
        return conflict(tx, &input.channel_id, &input.id);
    }
    Change::Collaboration(&input.channel_id, &input.id).append(tx, stamp, None)?;
    let owner_name = raw
        .owner_id
        .as_deref()
        .map(|id| peer_dispatch::partner_display(tx, &input.channel_id, id))
        .unwrap_or_default();
    let reviewer_name = peer_dispatch::partner_display(tx, &input.channel_id, &input.partner_id);
    let line = if owner_name.is_empty() {
        format!(
            "{} 退回『{}』：{}",
            reviewer_name,
            raw.title,
            first_line(&note_text)
        )
    } else {
        format!(
            "{} 退回给{}：{}",
            reviewer_name,
            owner_name,
            first_line(&note_text)
        )
    };
    peer_dispatch::insert_system_notice_tx(tx, &input.channel_id, &line, None, None, now)?;
    if escalated {
        let qid = Uuid::new_v4().to_string();
        let first = raw
            .review_note
            .as_deref()
            .map(first_line)
            .unwrap_or_default();
        let body = if first.is_empty() {
            format!(
                "『{}』审查退回两次了，要怎么处理？\n第二次：{}",
                raw.title, note_text
            )
        } else {
            format!(
                "『{}』审查退回两次了，要怎么处理？\n第一次：{}\n第二次：{}",
                raw.title, first, note_text
            )
        };
        tx.execute(
            "INSERT INTO question(id,channel_id,partner_id,body,state,reply,options,
                                  source_message_id,kind,payload)
             VALUES(?1,?2,?3,?4,'open',NULL,NULL,NULL,'question',NULL)",
            params![qid, input.channel_id, input.partner_id, body],
        )?;
        Change::Collaboration(&input.channel_id, &qid).append(tx, stamp, None)?;
    }
    let row = goal_board::read_task_row(tx, &input.channel_id, &input.id)?.ok_or(Error::Storage)?;
    Ok(TasksOutcome::Task(TeamTaskResult { task: row }))
}

fn clean_change_title(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > crate::collaboration::TITLE_MAX
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err(Error::Invalid);
    }
    Ok(trimmed.to_string())
}

fn clean_change_description(raw: Option<&str>) -> Result<Option<String>> {
    let Some(text) = raw else {
        return Ok(None);
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > crate::collaboration::DESCRIPTION_MAX || trimmed.contains('\0') {
        return Err(Error::Invalid);
    }
    Ok(Some(trimmed.to_string()))
}

fn clean_proposal_reason(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > REASON_MAX
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err(Error::Invalid);
    }
    Ok(trimmed.to_string())
}

/// `task_propose_change` (internal): builds a `task_change` proposal card. Never edits the task.
pub(crate) fn proposal_task_tx(
    tx: &Transaction<'_>,
    input: &TeamProposal,
    now: i64,
) -> Result<TasksOutcome> {
    if !peer_dispatch::is_valid_id(&input.run_id)
        || !peer_dispatch::is_channel_id(&input.channel_id)
        || !peer_dispatch::is_valid_id(&input.partner_id)
        || !peer_tasks::valid_task_id(&input.id)
    {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let Some(team_id) =
        peer_dispatch::verify_sender_tx(tx, &input.run_id, &input.channel_id, &input.partner_id)?
    else {
        return Ok(TasksOutcome::refused("FORBIDDEN", 403));
    };
    let reason = match clean_proposal_reason(&input.reason) {
        Ok(reason) => reason,
        Err(_) => return Ok(TasksOutcome::refused("INVALID", 400)),
    };
    let field = input.field.trim();
    if !matches!(field, "title" | "description" | "move" | "delete") {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let members = peer_dispatch::team_members(tx, &team_id)?;
    let mut discussed: Vec<String> = Vec::new();
    for id in &input.discussed_by {
        if !members.iter().any(|m| &m.id == id) {
            return Ok(TasksOutcome::refused("INVALID", 400));
        }
        if !discussed.contains(id) {
            discussed.push(id.clone());
        }
    }
    if discussed.len() > DISCUSSED_BY_MAX {
        return Ok(TasksOutcome::refused("INVALID", 400));
    }
    let Some(raw) = goal_board::read_raw(tx, &input.channel_id, &input.id)? else {
        return Ok(TasksOutcome::refused("NOT_FOUND", 404));
    };
    let (from, to): (Option<String>, Option<String>) = match field {
        "title" => {
            let Some(value) = input.to.as_deref() else {
                return Ok(TasksOutcome::refused("INVALID", 400));
            };
            let next = match clean_change_title(value) {
                Ok(next) => next,
                Err(_) => return Ok(TasksOutcome::refused("INVALID", 400)),
            };
            (Some(raw.title.clone()), Some(next))
        }
        "description" => {
            let next = match clean_change_description(input.to.as_deref()) {
                Ok(next) => next,
                Err(_) => return Ok(TasksOutcome::refused("INVALID", 400)),
            };
            (raw.description.clone(), next)
        }
        "move" => {
            let parent = match goal_board::clean_parent(
                tx,
                &input.channel_id,
                input.to.as_deref(),
                Some(&raw.id),
            ) {
                Ok(parent) => parent,
                Err(_) => return Ok(TasksOutcome::refused("INVALID", 400)),
            };
            (raw.parent_id.clone(), parent)
        }
        _ => (None, None), // delete
    };
    let change = TaskChange {
        task_id: raw.id.clone(),
        field: field.to_string(),
        from,
        to,
        reason,
        discussed_by: discussed,
        expected_updated_at: raw.updated_at,
    };
    let payload = serde_json::to_string(&change).map_err(|_| Error::Storage)?;
    let source: Option<String> = tx
        .query_row(
            "SELECT message_id FROM run WHERE id=?1",
            [&input.run_id],
            |r| r.get(0),
        )
        .optional()?;
    let proposer = peer_dispatch::partner_display(tx, &input.channel_id, &input.partner_id);
    let verb = match field {
        "title" => "改标题",
        "description" => "改说明",
        "move" => "换位置",
        _ => "删除",
    };
    let body = format!("{} 提议{}『{}』", proposer, verb, raw.title);
    let qid = Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO question(id,channel_id,partner_id,body,state,reply,options,
                              source_message_id,kind,payload)
         VALUES(?1,?2,?3,?4,'open',NULL,NULL,?5,'task_change',?6)",
        params![
            qid,
            input.channel_id,
            input.partner_id,
            body,
            source,
            payload
        ],
    )?;
    Change::Collaboration(&input.channel_id, &qid).append(tx, now, None)?;
    Ok(TasksOutcome::Proposal(TeamProposalResult {
        id: qid,
        task_id: input.id.clone(),
        field: field.to_string(),
    }))
}

/// Applies an approved `task_change` proposal inside the answer transaction. Any drift since
/// the proposal was created (`expected_updated_at`) is a 409 `REVISION` so the card can say
/// "项目已经变了，请重新提议".
pub(crate) fn apply_task_change_tx(
    tx: &Transaction<'_>,
    channel_id: &str,
    change: &TaskChange,
    device_id: &str,
    now: i64,
) -> Result<()> {
    let Some(raw) = goal_board::read_raw(tx, channel_id, &change.task_id)? else {
        return Err(Error::Revision);
    };
    if raw.updated_at != change.expected_updated_at {
        return Err(Error::Revision);
    }
    let stamp = next_stamp(now, raw.updated_at);
    match change.field.as_str() {
        "title" => {
            let Some(value) = change.to.as_deref() else {
                return Err(Error::Invalid);
            };
            let next = clean_change_title(value)?;
            invalidate_review_tx(tx, channel_id, &raw.id, now)?;
            let changed = tx.execute(
                "UPDATE task SET title=?1, updated_at=?2, updated_by=?3
                 WHERE id=?4 AND channel_id=?5 AND updated_at=?6",
                params![next, stamp, device_id, raw.id, channel_id, raw.updated_at],
            )?;
            if changed != 1 {
                return Err(Error::Revision);
            }
            Change::Collaboration(channel_id, &raw.id).append(tx, stamp, None)?;
        }
        "description" => {
            let next = clean_change_description(change.to.as_deref())?;
            invalidate_review_tx(tx, channel_id, &raw.id, now)?;
            let changed = tx.execute(
                "UPDATE task SET description=?1, updated_at=?2, updated_by=?3
                 WHERE id=?4 AND channel_id=?5 AND updated_at=?6",
                params![next, stamp, device_id, raw.id, channel_id, raw.updated_at],
            )?;
            if changed != 1 {
                return Err(Error::Revision);
            }
            Change::Collaboration(channel_id, &raw.id).append(tx, stamp, None)?;
        }
        "move" => {
            let parent =
                goal_board::clean_parent(tx, channel_id, change.to.as_deref(), Some(&raw.id))?;
            let position = goal_board::next_position(tx, channel_id, parent.as_deref())?;
            let changed = tx.execute(
                "UPDATE task SET parent_id=?1, position=?2, updated_at=?3, updated_by=?4
                 WHERE id=?5 AND channel_id=?6 AND updated_at=?7",
                params![
                    parent,
                    position,
                    stamp,
                    device_id,
                    raw.id,
                    channel_id,
                    raw.updated_at
                ],
            )?;
            if changed != 1 {
                return Err(Error::Revision);
            }
            Change::Collaboration(channel_id, &raw.id).append(tx, stamp, None)?;
        }
        "delete" => {
            delete_task_tx(tx, channel_id, &raw, now, false)?;
            Change::Collaboration(channel_id, &raw.id).append(tx, stamp, None)?;
        }
        _ => return Err(Error::Invalid),
    }
    Ok(())
}

pub(crate) fn delete_task_tx(
    tx: &Transaction<'_>,
    channel_id: &str,
    raw: &goal_board::TaskRaw,
    now: i64,
    desktop: bool,
) -> Result<()> {
    if desktop && crate::collaboration_reads::canonical_status(&raw.status) == "in_progress" {
        return Err(Error::TaskInUse);
    }
    // S247 中12: 被其他任务依赖，或还有在途 run 时拒绝删除，回固定错误码 TASK_IN_USE。
    let mut stmt = tx.prepare(
        "SELECT blocked_by FROM task WHERE channel_id=?1 AND id<>?2
         AND blocked_by IS NOT NULL AND blocked_by<>''",
    )?;
    let rows = stmt.query_map(params![channel_id, raw.id], |r| r.get::<_, String>(0))?;
    for row in rows {
        let blocked = row?;
        if crate::collaboration_reads::parse_blocked_by(&blocked)
            .iter()
            .any(|id| id == &raw.id)
        {
            return Err(if desktop {
                Error::TaskHasDependents
            } else {
                Error::TaskInUse
            });
        }
    }
    drop(stmt);
    let flow = flow_fields(tx, &raw.id)?;
    for linked in [flow.assign_run_id.as_deref(), flow.review_run_id.as_deref()]
        .into_iter()
        .flatten()
    {
        let status: Option<String> = tx
            .query_row("SELECT status FROM run WHERE id=?1", [linked], |r| r.get(0))
            .optional()?;
        if matches!(status.as_deref(), Some("queued") | Some("running")) {
            return Err(Error::TaskInUse);
        }
    }
    // 记录直接子项，删除父项后清 parent_id 并递增子项版本。
    let children: Vec<(String, i64)> = {
        let mut stmt = tx.prepare(
            "SELECT id, updated_at FROM task WHERE channel_id=?1 AND parent_id=?2
             ORDER BY id",
        )?;
        let rows = stmt.query_map(params![channel_id, raw.id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()?
    };
    // Retain submissions and artifacts without a dangling task reference.
    tx.execute(
        "UPDATE submission_report SET task_id=NULL WHERE task_id=?",
        [&raw.id],
    )?;
    tx.execute(
        "UPDATE artifact SET task_id=NULL WHERE task_id=?",
        [&raw.id],
    )?;
    tx.execute("DELETE FROM claim WHERE task_id=?", [&raw.id])?;
    tx.execute("DELETE FROM imported_task WHERE task_id=?", [&raw.id])?;
    let changed = tx.execute(
        "DELETE FROM task WHERE id=?1 AND channel_id=?2 AND updated_at=?3",
        params![raw.id, channel_id, raw.updated_at],
    )?;
    if changed != 1 {
        return Err(Error::Revision);
    }
    for (child_id, child_updated) in children {
        let child_stamp = next_stamp(now, child_updated);
        let cleared = tx.execute(
            "UPDATE task SET parent_id=NULL, updated_at=?1
             WHERE id=?2 AND channel_id=?3 AND updated_at=?4",
            params![child_stamp, child_id, channel_id, child_updated],
        )?;
        if cleared == 1 {
            Change::Collaboration(channel_id, &child_id).append(tx, child_stamp, None)?;
        }
    }
    Ok(())
}

fn conflict(tx: &Connection, channel_id: &str, id: &str) -> Result<TasksOutcome> {
    Ok(match goal_board::read_task_row(tx, channel_id, id)? {
        Some(task) => {
            TasksOutcome::refused_with("REVISION_CONFLICT", 409, "task", json_value(&task))
        }
        None => TasksOutcome::refused("NOT_FOUND", 404),
    })
}

fn json_value<T: serde::Serialize>(value: &T) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}

/// `POST /v1/internal/team/review` — the designated reviewer's `task_review` tool call.
pub(crate) async fn review_http(State(app): State<App>, body: Body<TeamReview>) -> Response {
    let input = match parse(body) {
        Ok(value) => value,
        Err(e) => return e.into_response(),
    };
    let outcome = app
        .db
        .mutate(move |db| {
            let now = crate::dispatch::now(db)?;
            let tx = db.transaction()?;
            let outcome = review_task_tx(&tx, &input, now)?;
            if !matches!(&outcome, TasksOutcome::Refused { .. }) {
                let channel = input.channel_id.clone();
                tick_tx(&tx, &channel, now)?;
            }
            tx.commit()?;
            Ok(outcome)
        })
        .await;
    match outcome {
        Ok(outcome) => outcome.into_response(),
        Err(e) => e.into_response(),
    }
}

/// `POST /v1/internal/team/proposal` — a partner proposes a change to an existing task.
pub(crate) async fn proposal_http(State(app): State<App>, body: Body<TeamProposal>) -> Response {
    let input = match parse(body) {
        Ok(value) => value,
        Err(e) => return e.into_response(),
    };
    let outcome = app
        .db
        .mutate(move |db| {
            let now = crate::dispatch::now(db)?;
            let tx = db.transaction()?;
            let outcome = proposal_task_tx(&tx, &input, now)?;
            tx.commit()?;
            Ok(outcome)
        })
        .await;
    match outcome {
        Ok(outcome) => outcome.into_response(),
        Err(e) => e.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::collaboration::{self, Action};
    use crate::dispatch::{self, Job};
    use crate::http::DesktopIdentity;
    use crate::wire::{
        Answer, SendMessage, SetNeedsReview, SetStatus, TeamProposal, TeamReview, TeamTaskRow,
        TeamTasks,
    };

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
        conn.execute_batch(
            "CREATE TEMP TABLE quota_window (
                partner TEXT, bucket TEXT, minutes INTEGER, used INTEGER, resets INTEGER, observed INTEGER,
                PRIMARY KEY(partner,bucket,minutes)) STRICT;",
        )
        .unwrap();
        conn.execute("UPDATE channel SET autopilot=0 WHERE id=?1", [CH])
            .unwrap();
        conn
    }

    fn set_autopilot(conn: &Connection, on: bool) {
        // S247 高4: auto assignment only runs when a goal title is set and autopilot=1.
        if on {
            conn.execute(
                "UPDATE channel SET autopilot=1,
                        goal_title=COALESCE(NULLIF(TRIM(goal_title), ''), '测试目标')
                 WHERE id=?1",
                [CH],
            )
            .unwrap();
        } else {
            conn.execute("UPDATE channel SET autopilot=0 WHERE id=?1", [CH])
                .unwrap();
        }
    }

    fn add_task(conn: &Connection, id: &str, title: &str, status: &str, owner: Option<&str>) {
        conn.execute(
            "INSERT INTO task(id, channel_id, title, version, status, device_id, owner_id, created_at, updated_at, updated_by, position)
             VALUES(?1, ?2, ?3, 1, ?4, 'desktop', ?5, 1000, 1000, ?5,
                    (SELECT COALESCE(MAX(position), 0) + 1 FROM task WHERE channel_id=?2))",
            params![id, CH, title, status, owner],
        )
        .unwrap();
    }

    fn tick(conn: &mut Connection, now: i64) {
        let tx = conn.transaction().unwrap();
        tick_tx(&tx, CH, now).unwrap();
        tx.commit().unwrap();
    }

    fn run_in_tx<T>(conn: &mut Connection, f: impl FnOnce(&Transaction<'_>) -> T) -> T {
        let tx = conn.transaction().unwrap();
        let out = f(&tx);
        tx.commit().unwrap();
        out
    }

    fn read(conn: &Connection, id: &str) -> TaskRaw {
        goal_board::read_raw(conn, CH, id).unwrap().unwrap()
    }

    fn col(conn: &Connection, name: &str, id: &str) -> Option<String> {
        let sql = format!("SELECT {name} FROM task WHERE id=?1");
        conn.query_row(&sql, [id], |r| r.get(0)).unwrap()
    }

    fn num(conn: &Connection, name: &str, id: &str) -> i64 {
        let sql = format!("SELECT {name} FROM task WHERE id=?1");
        conn.query_row(&sql, [id], |r| r.get(0)).unwrap()
    }

    fn task_run(conn: &Connection, id: &str) -> Option<String> {
        col(conn, "assign_run_id", id)
    }

    fn review_run(conn: &Connection, id: &str) -> Option<String> {
        col(conn, "review_run_id", id)
    }

    fn run_info(conn: &Connection, run: &str) -> (String, String, String) {
        conn.query_row(
            "SELECT kind, status, partner_id FROM run WHERE id=?1",
            [run],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap()
    }

    fn trigger_text(conn: &Connection, run: &str) -> String {
        conn.query_row(
            "SELECT m.text FROM message m JOIN run r ON r.message_id=m.id WHERE r.id=?1",
            [run],
            |r| r.get(0),
        )
        .unwrap()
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

    fn running_run(conn: &mut Connection, channel: &str, recipient: &str) -> String {
        let run = user_msg_at(conn, channel, Some(recipient), "hi", NOW);
        let job = claim_one(conn);
        assert_eq!(job.run_id, run);
        run
    }

    fn complete_run(conn: &mut Connection, run: &str) {
        dispatch::update(
            conn,
            run,
            dispatch::Update {
                phase: ActivityPhase::Completed,
                steps: vec![],
                text: Some("ok".into()),
                model: None,
                billing: None,
                input: None,
                output: None,
                cache_read: None,
                limit: None,
                peer_mentions: false,
            },
        )
        .unwrap();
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

    fn expect_refusal(outcome: TasksOutcome) -> (&'static str, u16) {
        match outcome {
            TasksOutcome::Refused { code, status, .. } => (code, status),
            _ => panic!("expected a refusal"),
        }
    }

    fn review_of(run: &str, partner: &str, verdict: &str, note: Option<&str>) -> TeamReview {
        TeamReview {
            run_id: run.to_owned(),
            channel_id: CH.to_owned(),
            partner_id: partner.to_owned(),
            id: "t1".to_owned(),
            verdict: verdict.to_owned(),
            note: note.map(str::to_owned),
        }
    }

    #[test]
    fn tick_auto_assigns_idle_leaf_only_with_autopilot() {
        let mut conn = db();
        add_task(&conn, "t1", "写报告", "pending", None);
        tick(&mut conn, NOW);
        assert_eq!(read(&conn, "t1").status, "pending");
        assert!(task_run(&conn, "t1").is_none());

        set_autopilot(&conn, true);
        tick(&mut conn, NOW + 1);
        let raw = read(&conn, "t1");
        assert_eq!(raw.status, "in_progress");
        // S286: claude/codex/gemini have never reported quota → uncertain; API partner
        // deepseek stays sufficient and is picked first.
        assert_eq!(raw.owner_id.as_deref(), Some("deepseek"));
        let run = task_run(&conn, "t1").expect("assign_run_id");
        assert_eq!(
            run_info(&conn, &run),
            ("goal_task".into(), "queued".into(), "deepseek".into())
        );
        let text = trigger_text(&conn, &run);
        assert!(
            text.contains("自动分配：『写报告』"),
            "unexpected trigger text: {text}"
        );
        // S263 (#24): 自动分配提示带上交接规则两条。
        assert!(
            text.contains(HANDOFF_RULES),
            "missing handoff rules: {text}"
        );
        assert!(text.contains("复述自己理解的任务范围"));
        assert!(text.contains("过程中不另外向用户报进度"));
        assert!(text.contains("只回报交办人（用户直接点名的照旧）"));

        // The hidden trigger row never reaches the public message list.
        let page = crate::db::messages(&conn, CH, None, 50).unwrap();
        assert!(page.items.iter().all(|m| !m.text.contains("自动分配")));
        let hidden: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM message WHERE channel_id=?1 AND kind='goal_trigger'",
                [CH],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hidden, 1);
    }

    #[test]
    fn tick_skips_parents_blocked_held_and_owned_tasks() {
        // A parent with an open child is not a leaf.
        let mut conn = db();
        set_autopilot(&conn, true);
        add_task(&conn, "parent", "父任务", "pending", None);
        add_task(&conn, "child", "子任务", "pending", None);
        conn.execute("UPDATE task SET parent_id='parent' WHERE id='child'", [])
            .unwrap();
        tick(&mut conn, NOW);
        let parent = read(&conn, "parent");
        assert_eq!(parent.status, "pending");
        assert!(parent.owner_id.is_none());
        // S286: no quota records → subscription partners are uncertain, API deepseek wins.
        assert_eq!(read(&conn, "child").owner_id.as_deref(), Some("deepseek"));

        // Blocked by an unfinished task.
        let mut conn = db();
        set_autopilot(&conn, true);
        add_task(&conn, "dep", "前置", "in_progress", Some("deepseek"));
        add_task(&conn, "blocked", "被挡", "pending", None);
        conn.execute(
            "UPDATE task SET blocked_by='[\"dep\"]' WHERE id='blocked'",
            [],
        )
        .unwrap();
        tick(&mut conn, NOW);
        let blocked = read(&conn, "blocked");
        assert_eq!(blocked.status, "pending");
        assert!(blocked.owner_id.is_none());
        assert!(task_run(&conn, "blocked").is_none());

        // Held after repeated failures.
        let mut conn = db();
        set_autopilot(&conn, true);
        add_task(&conn, "held", "冰封", "pending", None);
        conn.execute("UPDATE task SET auto_hold=1 WHERE id='held'", [])
            .unwrap();
        tick(&mut conn, NOW);
        assert_eq!(read(&conn, "held").status, "pending");
        assert!(task_run(&conn, "held").is_none());

        // Already owned: the tick leaves it alone.
        let mut conn = db();
        set_autopilot(&conn, true);
        add_task(&conn, "mine", "已有主", "pending", Some("deepseek"));
        tick(&mut conn, NOW);
        let mine = read(&conn, "mine");
        assert_eq!(mine.owner_id.as_deref(), Some("deepseek"));
        assert_eq!(mine.status, "pending");
    }

    #[test]
    fn tick_dispatches_review_only_to_another_claude_or_codex_by_quota() {
        // Owner claude → only codex can review.
        let mut conn = db();
        add_task(&conn, "t1", "审查我", "in_progress", Some("claude"));
        conn.execute("UPDATE task SET review_state='waiting' WHERE id='t1'", [])
            .unwrap();
        tick(&mut conn, NOW);
        let raw = read(&conn, "t1");
        assert_eq!(raw.review_state, "reviewing");
        assert_eq!(raw.reviewer_id.as_deref(), Some("codex"));
        let run = review_run(&conn, "t1").expect("review_run_id");
        assert_eq!(
            run_info(&conn, &run),
            ("goal_review".into(), "queued".into(), "codex".into())
        );
        let text = trigger_text(&conn, &run);
        assert!(text.contains("审查『审查我』"));
        // S263 (#24): 审查提示带上交接规则两条。
        assert!(
            text.contains(HANDOFF_RULES),
            "missing handoff rules: {text}"
        );
        assert!(text.contains("复述自己理解的任务范围"));
        assert!(text.contains("过程中不另外向用户报进度"));
        assert!(text.contains("只回报交办人（用户直接点名的照旧）"));

        // Owner deepseek: claude is over quota, codex is cheap → codex.
        let mut conn = db();
        add_task(&conn, "t2", "额度选人", "in_progress", Some("deepseek"));
        conn.execute("UPDATE task SET review_state='waiting' WHERE id='t2'", [])
            .unwrap();
        conn.execute(
            "INSERT INTO quota_window(partner,bucket,minutes,used,resets,observed) VALUES('claude','all',300,80,NULL,?1)",
            [NOW],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO quota_window(partner,bucket,minutes,used,resets,observed) VALUES('codex','all',300,10,NULL,?1)",
            [NOW],
        )
        .unwrap();
        tick(&mut conn, NOW);
        assert_eq!(read(&conn, "t2").reviewer_id.as_deref(), Some("codex"));

        // Owner codex and claude over quota: no reviewer, stays waiting.
        let mut conn = db();
        add_task(&conn, "t3", "没人审", "in_progress", Some("codex"));
        conn.execute("UPDATE task SET review_state='waiting' WHERE id='t3'", [])
            .unwrap();
        conn.execute(
            "INSERT INTO quota_window(partner,bucket,minutes,used,resets,observed) VALUES('claude','all',300,80,NULL,?1)",
            [NOW],
        )
        .unwrap();
        tick(&mut conn, NOW);
        let raw = read(&conn, "t3");
        assert_eq!(raw.review_state, "waiting");
        assert!(raw.reviewer_id.is_none());
        assert!(review_run(&conn, "t3").is_none());
    }

    #[test]
    fn review_pass_completes_task_and_records_notice() {
        let mut conn = db();
        add_task(&conn, "t1", "交付报告", "in_progress", Some("claude"));
        conn.execute(
            "UPDATE task SET review_state='reviewing', reviewer_id='codex', review_round=1,
                    review_base_updated_at=updated_at
             WHERE id='t1'",
            [],
        )
        .unwrap();
        let reviewer_run = running_run(&mut conn, CH, "codex");
        conn.execute(
            "UPDATE task SET review_run_id=?1 WHERE id='t1'",
            [&reviewer_run],
        )
        .unwrap();

        let pass = review_of(&reviewer_run, "codex", "pass", Some("不错"));
        let outcome = run_in_tx(&mut conn, |tx| review_task_tx(tx, &pass, NOW + 10).unwrap());
        let row = expect_task(outcome);
        assert_eq!(row.status, "completed");
        assert_eq!(row.review_state, "passed");
        assert_eq!(row.review_note.as_deref(), Some("不错"));
        assert!(task_run(&conn, "t1").is_none());
        let (author, text): (String, String) = conn
            .query_row(
                "SELECT author_id, text FROM message WHERE channel_id=?1 AND author_id='system' ORDER BY channel_seq DESC LIMIT 1",
                [CH],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(author, "system");
        assert!(text.contains("审查通过"), "unexpected notice: {text}");

        // A task that is no longer under review cannot be reviewed again.
        let again = review_of(&reviewer_run, "codex", "pass", None);
        let outcome = run_in_tx(&mut conn, |tx| {
            review_task_tx(tx, &again, NOW + 11).unwrap()
        });
        assert_eq!(expect_refusal(outcome), ("FORBIDDEN", 403));
    }

    #[test]
    fn review_changes_return_task_then_second_return_escalates() {
        let mut conn = db();
        add_task(&conn, "t1", "交付报告", "in_progress", Some("claude"));
        conn.execute(
            "UPDATE task SET review_state='reviewing', reviewer_id='codex', review_round=0,
                    review_base_updated_at=updated_at WHERE id='t1'",
            [],
        )
        .unwrap();
        let reviewer_run = running_run(&mut conn, CH, "codex");
        conn.execute(
            "UPDATE task SET review_run_id=?1 WHERE id='t1'",
            [&reviewer_run],
        )
        .unwrap();

        let bad = review_of(&reviewer_run, "codex", "maybe", Some("x"));
        let outcome = run_in_tx(&mut conn, |tx| review_task_tx(tx, &bad, NOW + 10).unwrap());
        assert_eq!(expect_refusal(outcome), ("INVALID", 400));

        let other = running_run(&mut conn, CH, "deepseek");
        let wrong = review_of(&other, "deepseek", "pass", None);
        let outcome = run_in_tx(&mut conn, |tx| {
            review_task_tx(tx, &wrong, NOW + 11).unwrap()
        });
        assert_eq!(expect_refusal(outcome), ("FORBIDDEN", 403));

        let no_note = review_of(&reviewer_run, "codex", "changes", None);
        let outcome = run_in_tx(&mut conn, |tx| {
            review_task_tx(tx, &no_note, NOW + 12).unwrap()
        });
        assert_eq!(expect_refusal(outcome), ("INVALID", 400));

        // First return: back to the owner, no escalation yet.
        let changes = review_of(&reviewer_run, "codex", "changes", Some("补上测试数据"));
        let outcome = run_in_tx(&mut conn, |tx| {
            review_task_tx(tx, &changes, NOW + 20).unwrap()
        });
        let row = expect_task(outcome);
        assert_eq!(row.status, "in_progress");
        assert_eq!(row.review_state, "changes");
        assert_eq!(row.review_round, 1);
        assert_eq!(row.review_note.as_deref(), Some("补上测试数据"));
        // S247: the return notice names the reviewer and who it went back to.
        let notice: String = conn
            .query_row(
                "SELECT text FROM message WHERE channel_id=?1 AND author_id='system'
                 ORDER BY channel_seq DESC LIMIT 1",
                [CH],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(notice, "Codex 退回给Claude：补上测试数据");
        assert!(task_run(&conn, "t1").is_none());
        assert!(review_run(&conn, "t1").is_none());

        // Settling the reviewer's run runs the tick, which hands the task back to claude.
        complete_run(&mut conn, &reviewer_run);
        complete_run(&mut conn, &other);
        let fix_run = task_run(&conn, "t1").expect("rework run");
        assert_eq!(run_info(&conn, &fix_run).0, "goal_task");
        let fix_text = trigger_text(&conn, &fix_run);
        assert!(fix_text.contains("审查退回『交付报告』"));
        // S263 (#24): 审查退回提示带上交接规则两条。
        assert!(
            fix_text.contains(HANDOFF_RULES),
            "missing handoff rules: {fix_text}"
        );
        assert!(fix_text.contains("复述自己理解的任务范围"));
        assert!(fix_text.contains("过程中不另外向用户报进度"));
        assert!(fix_text.contains("只回报交办人（用户直接点名的照旧）"));

        // Claude claims the rework run and submits the task again.
        let job = claim_one(&mut conn);
        assert_eq!(job.run_id, fix_run);
        let raw = read(&conn, "t1");
        let mut submit = base(&job.run_id, "claude", "update");
        submit.id = Some("t1".into());
        submit.status = Some("completed".into());
        submit.expected_updated_at = Some(raw.updated_at);
        let outcome = run_in_tx(&mut conn, |tx| {
            crate::peer_tasks::tasks(tx, &submit, raw.updated_at + 10).unwrap()
        });
        let row = expect_task(outcome);
        assert_eq!(row.status, "in_progress");
        assert_eq!(row.review_state, "reviewing");
        assert_eq!(row.reviewer.as_deref(), Some("Codex"));
        let review_run2 = review_run(&conn, "t1").expect("second review run");
        let job = claim_one(&mut conn);
        assert_eq!(job.run_id, review_run2);

        // Second return escalates to the user with a question card.
        let stamp = read(&conn, "t1").updated_at + 20;
        let changes2 = review_of(&review_run2, "codex", "changes", Some("还是不对"));
        let outcome = run_in_tx(&mut conn, |tx| {
            review_task_tx(tx, &changes2, stamp).unwrap()
        });
        let row = expect_task(outcome);
        assert_eq!(row.review_state, "changes");
        assert_eq!(row.review_round, 2);
        assert_eq!(num(&conn, "auto_hold", "t1"), 1);
        assert!(task_run(&conn, "t1").is_none());
        let (qcount, qbody, qpartner): (i64, String, String) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(MAX(body),''), COALESCE(MAX(partner_id),'')
                 FROM question WHERE channel_id=?1 AND kind='question' AND state='open'",
                [CH],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(qcount, 1);
        assert!(
            qbody.contains("审查退回两次"),
            "unexpected card body: {qbody}"
        );
        assert_eq!(qpartner, "codex");

        // Even with autopilot on, the tick must not re-dispatch an escalated task.
        let held_stamp = read(&conn, "t1").updated_at;
        set_autopilot(&conn, true);
        tick(&mut conn, held_stamp + 30);
        assert!(task_run(&conn, "t1").is_none());
        assert_eq!(read(&conn, "t1").status, "in_progress");
    }

    #[test]
    fn failed_goal_runs_retry_then_hold_and_ask_user() {
        let mut conn = db();
        set_autopilot(&conn, true);
        add_task(&conn, "t1", "会失败", "pending", None);
        tick(&mut conn, NOW);
        let run1 = task_run(&conn, "t1").expect("run 1");
        let job = claim_one(&mut conn);
        assert_eq!(job.run_id, run1);
        run_in_tx(&mut conn, |tx| {
            on_run_settled_tx(
                tx,
                &run1,
                &ActivityPhase::Failed,
                CH,
                "claude",
                "goal_task",
                false,
                NOW + 10,
            )
            .unwrap();
        });
        let raw = read(&conn, "t1");
        assert_eq!(raw.status, "pending");
        assert!(raw.owner_id.is_none());
        assert!(task_run(&conn, "t1").is_none());
        assert_eq!(num(&conn, "fail_streak", "t1"), 1);
        let questions: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM question WHERE channel_id=?1 AND kind='question'",
                [CH],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(questions, 0);

        // The tick assigns a retry run right away.
        run_in_tx(&mut conn, |tx| tick_tx(tx, CH, NOW + 11).unwrap());
        let run2 = task_run(&conn, "t1").expect("retry run");
        assert_ne!(run2, run1);
        let job = claim_one(&mut conn);
        assert_eq!(job.run_id, run2);
        let (_, _, owner2) = run_info(&conn, &run2);
        run_in_tx(&mut conn, |tx| {
            on_run_settled_tx(
                tx,
                &run2,
                &ActivityPhase::Failed,
                CH,
                "claude",
                "goal_task",
                false,
                NOW + 20,
            )
            .unwrap();
        });
        let raw = read(&conn, "t1");
        assert_eq!(raw.status, "pending");
        assert!(raw.owner_id.is_none());
        assert!(task_run(&conn, "t1").is_none());
        assert_eq!(num(&conn, "auto_hold", "t1"), 1);
        assert_eq!(num(&conn, "fail_streak", "t1"), 0);
        let (qbody, qpartner): (String, String) = conn
            .query_row(
                "SELECT body, partner_id FROM question WHERE channel_id=?1 AND kind='question' AND state='open'",
                [CH],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(qbody.contains("连续两次失败"), "unexpected card: {qbody}");
        assert_eq!(qpartner, owner2);

        run_in_tx(&mut conn, |tx| tick_tx(tx, CH, NOW + 30).unwrap());
        assert!(task_run(&conn, "t1").is_none());
        assert_eq!(read(&conn, "t1").status, "pending");
    }

    #[test]
    fn manual_stop_releases_goal_task_without_counting_a_failure() {
        let mut conn = db();
        set_autopilot(&conn, true);
        add_task(&conn, "t2", "手动停", "pending", None);
        tick(&mut conn, NOW);
        let run = task_run(&conn, "t2").expect("run");
        run_in_tx(&mut conn, |tx| {
            on_run_settled_tx(
                tx,
                &run,
                &ActivityPhase::Interrupted,
                CH,
                "claude",
                "goal_task",
                true,
                NOW + 10,
            )
            .unwrap();
        });
        let raw = read(&conn, "t2");
        assert_eq!(raw.status, "pending");
        assert!(raw.owner_id.is_none());
        assert!(task_run(&conn, "t2").is_none());
        assert_eq!(num(&conn, "fail_streak", "t2"), 0);
        // S247 高6: 手动停止后置 auto_hold，后续 tick 不会马上重派。
        assert_eq!(num(&conn, "auto_hold", "t2"), 1);
        tick(&mut conn, NOW + 60 * 60 * 1000);
        assert!(task_run(&conn, "t2").is_none());
        let questions: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM question WHERE channel_id=?1",
                [CH],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(questions, 0);
    }

    #[test]
    fn first_review_after_an_execution_failure_gets_its_own_retry() {
        let mut conn = db();
        add_task(&conn, "t1", "重试后交件", "in_progress", Some("claude"));
        let run = running_run(&mut conn, CH, "claude");
        conn.execute(
            "UPDATE task SET assign_run_id=?1, fail_streak=1 WHERE id='t1'",
            [&run],
        )
        .unwrap();
        let mut submit = base(&run, "claude", "update");
        submit.id = Some("t1".into());
        submit.status = Some("completed".into());
        submit.expected_updated_at = Some(read(&conn, "t1").updated_at);
        let row = expect_task(run_in_tx(&mut conn, |tx| {
            peer_tasks::tasks(tx, &submit, NOW).unwrap()
        }));
        assert_eq!(row.review_state, "reviewing");
        assert_eq!(num(&conn, "fail_streak", "t1"), 0);
        complete_run(&mut conn, &run);
        let review = claim_one(&mut conn);
        assert_eq!(Some(review.run_id.clone()), review_run(&conn, "t1"));
        complete_run(&mut conn, &review.run_id);
        assert_eq!(num(&conn, "fail_streak", "t1"), 1);
        assert_eq!(num(&conn, "auto_hold", "t1"), 0);
        assert!(num(&conn, "retry_after", "t1") > 0);
        assert_eq!(
            conn.query_row(
                "SELECT count(*) FROM question WHERE state='open'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
    }

    #[test]
    fn review_run_without_verdict_counts_failure_and_backs_off() {
        let mut conn = db();
        add_task(&conn, "t1", "交付报告", "in_progress", Some("claude"));
        // A legacy row may have carried an execution failure into review.
        conn.execute(
            "UPDATE task SET review_state='waiting', fail_streak=1 WHERE id='t1'",
            [],
        )
        .unwrap();
        tick(&mut conn, NOW);
        let first_review = review_run(&conn, "t1").expect("review_run_id");
        assert_eq!(read(&conn, "t1").reviewer_id.as_deref(), Some("codex"));

        // 只回文字：审查 run 结束但没有调用 task_review → 算一次失败。
        run_in_tx(&mut conn, |tx| {
            on_run_settled_tx(
                tx,
                &first_review,
                &ActivityPhase::Completed,
                CH,
                "codex",
                "goal_review",
                false,
                NOW + 10,
            )
            .unwrap();
        });
        let raw = read(&conn, "t1");
        assert_eq!(raw.review_state, "waiting");
        assert!(raw.reviewer_id.is_none());
        assert!(review_run(&conn, "t1").is_none());
        // 测试模拟 dispatch 结算：把已结束的审查 run 标成 completed，让搭档的通道空闲下来。
        conn.execute(
            "UPDATE run SET status='completed' WHERE id=?1",
            [&first_review],
        )
        .unwrap();
        assert_eq!(num(&conn, "fail_streak", "t1"), 1);
        assert_eq!(num(&conn, "auto_hold", "t1"), 0);
        assert_eq!(num(&conn, "retry_after", "t1"), NOW + 10 + REVIEW_RETRY_MS);

        // 退避：10 分钟内不重派。
        retry_due_reviews(&mut conn, NOW + 10 + REVIEW_RETRY_MS - 1).unwrap();
        tick(&mut conn, NOW + 10 + REVIEW_RETRY_MS - 1);
        assert!(review_run(&conn, "t1").is_none());
        assert_eq!(read(&conn, "t1").review_state, "waiting");

        // 满 10 分钟才重派审查。
        retry_due_reviews(&mut conn, NOW + 10 + REVIEW_RETRY_MS).unwrap();
        let second_review = review_run(&conn, "t1").expect("second review_run_id");
        assert_ne!(second_review, first_review);

        // 持续失败：第二次也没结论 → 停止自动分配并在「给你的」建卡。
        run_in_tx(&mut conn, |tx| {
            on_run_settled_tx(
                tx,
                &second_review,
                &ActivityPhase::Completed,
                CH,
                "codex",
                "goal_review",
                false,
                NOW + 20 + REVIEW_RETRY_MS,
            )
            .unwrap();
        });
        let raw = read(&conn, "t1");
        assert_eq!(raw.review_state, "waiting");
        assert!(raw.reviewer_id.is_none());
        assert!(review_run(&conn, "t1").is_none());
        assert_eq!(num(&conn, "auto_hold", "t1"), 1);
        assert_eq!(num(&conn, "fail_streak", "t1"), 0);
        let (body, partner): (String, String) = conn
            .query_row(
                "SELECT body, partner_id FROM question
                 WHERE channel_id=?1 AND kind='question' AND state='open'",
                [CH],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert!(
            body.contains("审查连续两次没有结论"),
            "unexpected card: {body}"
        );
        assert_eq!(partner, "claude");
        // 停止自动分配后，再等很久也不会重派。
        retry_due_reviews(&mut conn, NOW + 20 + REVIEW_RETRY_MS + 60 * 60 * 1000).unwrap();
        tick(&mut conn, NOW + 20 + REVIEW_RETRY_MS + 60 * 60 * 1000);
        assert!(review_run(&conn, "t1").is_none());
    }

    #[test]
    fn auto_assign_requires_goal_title_and_autopilot() {
        let mut conn = db();
        add_task(&conn, "t1", "旧任务", "pending", None);
        conn.execute(
            "UPDATE channel SET autopilot=1, goal_title=NULL WHERE id=?1",
            [CH],
        )
        .unwrap();
        tick(&mut conn, NOW);
        assert_eq!(read(&conn, "t1").status, "pending");

        conn.execute("UPDATE channel SET goal_title='   ' WHERE id=?1", [CH])
            .unwrap();
        tick(&mut conn, NOW + 1);
        assert_eq!(read(&conn, "t1").status, "pending");

        conn.execute(
            "UPDATE channel SET goal_title='做周报', autopilot=0 WHERE id=?1",
            [CH],
        )
        .unwrap();
        tick(&mut conn, NOW + 2);
        assert_eq!(read(&conn, "t1").status, "pending");

        conn.execute("UPDATE channel SET autopilot=1 WHERE id=?1", [CH])
            .unwrap();
        tick(&mut conn, NOW + 3);
        assert_eq!(read(&conn, "t1").status, "in_progress");
    }

    #[test]
    fn settle_without_explicit_kind_resolves_from_run_table() {
        let mut conn = db();
        set_autopilot(&conn, true);
        add_task(&conn, "t1", "写报告", "pending", None);
        tick(&mut conn, NOW);
        let run = task_run(&conn, "t1").expect("goal task run");
        let (_, _, partner) = run_info(&conn, &run);
        // dispatch::stop_team 这类调用方传空 run_kind；应按 run 表里的 kind 识别并清关联。
        run_in_tx(&mut conn, |tx| {
            on_run_settled_tx(
                tx,
                &run,
                &ActivityPhase::Interrupted,
                CH,
                &partner,
                "",
                true,
                NOW + 10,
            )
            .unwrap();
        });
        let raw = read(&conn, "t1");
        assert_eq!(raw.status, "pending");
        assert!(raw.owner_id.is_none());
        assert!(task_run(&conn, "t1").is_none());
        assert_eq!(num(&conn, "auto_hold", "t1"), 1);
    }

    #[test]
    fn restart_recovery_releases_running_goal_task_by_run_id() {
        let mut conn = db();
        set_autopilot(&conn, true);
        add_task(&conn, "t1", "写报告", "pending", None);
        tick(&mut conn, NOW);
        let run = task_run(&conn, "t1").expect("goal task run");
        let job = claim_one(&mut conn);
        assert_eq!(job.run_id, run);

        crate::activity::recover(&mut conn).unwrap();
        let raw = read(&conn, "t1");
        assert_eq!(raw.status, "pending");
        assert_eq!(raw.owner_id.as_deref(), Some(job.partner_id.as_str()));
        assert!(task_run(&conn, "t1").is_none());
        assert_eq!(num(&conn, "fail_streak", "t1"), 0);
        tick(&mut conn, NOW + 2_000);
        assert!(task_run(&conn, "t1").is_none());
        let resume = |at| {
            Action::Resume(
                "t1".into(),
                crate::wire::ResumeTask {
                    request_id: "manual-resume".into(),
                    expected_updated_at: at,
                },
            )
        };
        assert!(matches!(
            collaboration::apply(
                &mut conn,
                resume(raw.updated_at - 1),
                DesktopIdentity::fixture("desktop")
            ),
            Err(Error::Revision)
        ));
        for _ in 0..2 {
            collaboration::apply(
                &mut conn,
                resume(raw.updated_at),
                DesktopIdentity::fixture("desktop"),
            )
            .unwrap();
        }
        let again = task_run(&conn, "t1").unwrap();
        assert_ne!(again, run);
        assert_eq!(claim_one(&mut conn).run_id, again);
        assert!(dispatch::claim(&mut conn).unwrap().is_none());
    }

    #[test]
    fn both_verdicts_check_sent_revision_and_reviewer_is_not_owner() {
        let mut conn = db();
        add_task(&conn, "t1", "交付报告", "in_progress", Some("claude"));
        let review = running_run(&mut conn, CH, "codex");
        let base_rev = read(&conn, "t1").updated_at;
        conn.execute(
            "UPDATE task SET review_state='reviewing', reviewer_id='codex',
                    review_run_id=?1, review_base_updated_at=?2
             WHERE id='t1'",
            params![review, base_rev],
        )
        .unwrap();
        assert_eq!(read(&conn, "t1").review_base_updated_at, Some(base_rev));

        // 送审后任务被改（版本比送审版本新）→ 通过被拒 REVISION_CONFLICT。
        conn.execute("UPDATE task SET updated_at=updated_at+1 WHERE id='t1'", [])
            .unwrap();
        let outcome = run_in_tx(&mut conn, |tx| {
            review_task_tx(tx, &review_of(&review, "codex", "pass", None), NOW + 10).unwrap()
        });
        assert_eq!(expect_refusal(outcome), ("REVISION_CONFLICT", 409));
        let changes = review_of(&review, "codex", "changes", Some("过期的意见"));
        let outcome = run_in_tx(&mut conn, |tx| {
            review_task_tx(tx, &changes, NOW + 11).unwrap()
        });
        assert_eq!(expect_refusal(outcome), ("REVISION_CONFLICT", 409));
        let unchanged = read(&conn, "t1");
        assert_eq!(unchanged.status, "in_progress");
        assert_eq!(unchanged.review_round, 0);
        assert!(unchanged.review_note.is_none());
        assert_eq!(review_run(&conn, "t1"), Some(review.clone()));
        assert!(task_run(&conn, "t1").is_none());

        // 版本对齐但负责人被改成审查人 → 通过被拒 FORBIDDEN。
        conn.execute(
            "UPDATE task SET review_base_updated_at=updated_at, owner_id='codex' WHERE id='t1'",
            [],
        )
        .unwrap();
        let outcome = run_in_tx(&mut conn, |tx| {
            review_task_tx(tx, &review_of(&review, "codex", "pass", None), NOW + 20).unwrap()
        });
        assert_eq!(expect_refusal(outcome), ("FORBIDDEN", 403));

        // 恢复负责人后，版本一致才能通过。
        conn.execute("UPDATE task SET owner_id='claude' WHERE id='t1'", [])
            .unwrap();
        let outcome = run_in_tx(&mut conn, |tx| {
            review_task_tx(tx, &review_of(&review, "codex", "pass", None), NOW + 30).unwrap()
        });
        let row = expect_task(outcome);
        assert_eq!(row.status, "completed");
        assert_eq!(row.review_state, "passed");
        assert!(col(&conn, "review_base_updated_at", "t1").is_none());
    }

    #[test]
    fn reopen_and_substantive_edits_invalidate_review_state() {
        // 桌面重开（completed → in_progress）清掉旧 passed 审查。
        let mut conn = db();
        add_task(&conn, "t1", "做完的", "completed", Some("claude"));
        conn.execute(
            "UPDATE task SET review_state='passed', reviewer_id='codex', review_round=2,
                    review_note='OK', review_base_updated_at=1000
             WHERE id='t1'",
            [],
        )
        .unwrap();
        let raw = read(&conn, "t1");
        let reopen = SetStatus {
            request_id: Uuid::new_v4().to_string(),
            status: "in_progress".into(),
            expected_updated_at: raw.updated_at,
        };
        collaboration::apply(
            &mut conn,
            Action::SetStatus("t1".into(), reopen),
            DesktopIdentity::fixture("desktop"),
        )
        .unwrap();
        let after = read(&conn, "t1");
        assert_eq!(after.status, "in_progress");
        assert_eq!(after.review_state, "none");
        assert!(after.reviewer_id.is_none());
        assert_eq!(after.review_round, 0);
        assert!(after.review_note.is_none());
        assert_eq!(after.review_base_updated_at, None);

        // 伙伴改清单（实质修改）清掉旧审查。
        let mut conn = db();
        add_task(&conn, "t2", "改清单", "in_progress", Some("claude"));
        conn.execute(
            "UPDATE task SET review_state='passed', reviewer_id='codex', review_round=1,
                    review_run_id='r-old'
             WHERE id='t2'",
            [],
        )
        .unwrap();
        let run = running_run(&mut conn, CH, "claude");
        let raw = read(&conn, "t2");
        let mut edit = base(&run, "claude", "update");
        edit.id = Some("t2".into());
        edit.checklist = Some(vec![crate::wire::ChecklistItem {
            title: "新增一步".into(),
            done: false,
        }]);
        edit.expected_updated_at = Some(raw.updated_at);
        let outcome = run_in_tx(&mut conn, |tx| {
            crate::peer_tasks::tasks(tx, &edit, raw.updated_at + 10).unwrap()
        });
        let row = expect_task(outcome);
        assert_eq!(row.review_state, "none");
        let after = read(&conn, "t2");
        assert!(after.reviewer_id.is_none());
        assert_eq!(after.review_round, 0);
        assert!(col(&conn, "review_run_id", "t2").is_none());

        // 桌面换负责人也清掉旧审查。
        let mut conn = db();
        add_task(&conn, "t3", "换人", "in_progress", Some("claude"));
        conn.execute(
            "UPDATE task SET review_state='passed', reviewer_id='codex', review_round=1,
                    review_run_id='r-old'
             WHERE id='t3'",
            [],
        )
        .unwrap();
        let raw = read(&conn, "t3");
        let assign = crate::wire::Assign {
            request_id: Uuid::new_v4().to_string(),
            partner_id: Some("deepseek".into()),
            expected_updated_at: raw.updated_at,
        };
        collaboration::apply(
            &mut conn,
            Action::Assign("t3".into(), assign),
            DesktopIdentity::fixture("desktop"),
        )
        .unwrap();
        let after = read(&conn, "t3");
        assert_eq!(after.owner_id.as_deref(), Some("deepseek"));
        assert_eq!(after.review_state, "none");
        assert!(after.reviewer_id.is_none());
        assert_eq!(after.review_round, 0);
        assert!(col(&conn, "review_run_id", "t3").is_none());

        // 通过的标题改动提议也清掉旧审查。
        let raw = read(&conn, "t3");
        let change = crate::wire::TaskChange {
            task_id: "t3".into(),
            field: "title".into(),
            from: Some("换人".into()),
            to: Some("换人改名".into()),
            reason: "更清楚".into(),
            discussed_by: vec![],
            expected_updated_at: raw.updated_at,
        };
        run_in_tx(&mut conn, |tx| {
            apply_task_change_tx(tx, CH, &change, "desktop", raw.updated_at + 20).unwrap()
        });
        let after = read(&conn, "t3");
        assert_eq!(after.title, "换人改名");
        assert_eq!(after.review_state, "none");
        assert!(after.reviewer_id.is_none());

        // 伙伴 update 换负责人也清掉旧审查。
        let mut conn = db();
        add_task(&conn, "t4", "伙伴换人", "in_progress", Some("claude"));
        conn.execute(
            "UPDATE task SET review_state='passed', reviewer_id='codex', review_round=1,
                    review_run_id='r-old'
             WHERE id='t4'",
            [],
        )
        .unwrap();
        let run = running_run(&mut conn, CH, "claude");
        let raw = read(&conn, "t4");
        let mut edit = base(&run, "claude", "update");
        edit.id = Some("t4".into());
        edit.owner = Some("codex".into());
        edit.expected_updated_at = Some(raw.updated_at);
        let outcome = run_in_tx(&mut conn, |tx| {
            crate::peer_tasks::tasks(tx, &edit, raw.updated_at + 10).unwrap()
        });
        let row = expect_task(outcome);
        assert_eq!(row.review_state, "none");
        let after = read(&conn, "t4");
        assert_eq!(after.owner_id.as_deref(), Some("codex"));
        assert!(after.reviewer_id.is_none());
        assert!(col(&conn, "review_run_id", "t4").is_none());
    }

    #[test]
    fn completed_edits_drop_pass_and_explicit_resubmission_needs_a_new_review() {
        let mut conn = db();
        let run = running_run(&mut conn, CH, "claude");
        for id in ["owner", "list", "resubmit", "unchanged"] {
            add_task(&conn, id, id, "completed", Some("claude"));
            conn.execute(
                "UPDATE task SET review_state='passed', review_round=1, reviewer_id='codex',
                         review_note='已核对' WHERE id=?1",
                [id],
            )
            .unwrap();
            let mut edit = base(&run, "claude", "update");
            edit.id = Some(id.into());
            edit.expected_updated_at = Some(read(&conn, id).updated_at);
            match id {
                "owner" => edit.owner = Some("deepseek".into()),
                "unchanged" => edit.owner = Some("claude".into()),
                _ => {
                    edit.checklist = Some(vec![crate::wire::ChecklistItem {
                        title: "额外步骤".into(),
                        done: false,
                    }])
                }
            }
            if id == "resubmit" {
                edit.status = Some("completed".into());
            }
            let row = expect_task(run_in_tx(&mut conn, |tx| {
                peer_tasks::tasks(tx, &edit, NOW).unwrap()
            }));
            if id == "unchanged" {
                assert_eq!(row.status, "completed");
                assert_eq!(row.review_state, "passed");
                continue;
            }
            assert_eq!(row.status, "in_progress");
            let raw = read(&conn, id);
            assert_eq!(raw.review_round, 0);
            assert!(raw.review_note.is_none());
            if id == "resubmit" {
                assert_eq!(raw.review_state, "reviewing");
                assert!(review_run(&conn, id).is_some());
                assert_eq!(raw.review_base_updated_at, Some(raw.updated_at));
            } else {
                assert_eq!(raw.review_state, "none");
                assert!(raw.reviewer_id.is_none());
            }
        }
    }

    #[test]
    fn restart_preserves_recent_goal_and_review_queues_and_holds_expired_or_running_reviews() {
        for review in [false, true] {
            for (running, age) in [
                (false, 12 * 3600_000),
                (false, 12 * 3600_000 + 1),
                (true, 1),
            ] {
                let mut conn = db();
                let run = if review {
                    start_test_review(&mut conn)
                } else {
                    set_autopilot(&conn, true);
                    add_task(&conn, "t1", "写报告", "pending", None);
                    tick(&mut conn, NOW);
                    task_run(&conn, "t1").unwrap()
                };
                if running {
                    assert_eq!(claim_one(&mut conn).run_id, run);
                }
                crate::activity::recover(&mut conn).unwrap();
                dispatch::enable_at(&mut conn, NOW + age).unwrap();
                if !running && age == 12 * 3600_000 {
                    assert_eq!(claim_one(&mut conn).run_id, run);
                    continue;
                }
                assert_eq!(run_info(&conn, &run).1, "interrupted");
                assert_eq!(num(&conn, "auto_hold", "t1"), goal_board::RESTART_HOLD);
                tick(&mut conn, NOW + age + 1);
                assert!(dispatch::claim(&mut conn).unwrap().is_none());
                let task = read(&conn, "t1");
                if review {
                    assert_eq!(task.review_state, "waiting");
                }
                collaboration::apply(
                    &mut conn,
                    Action::Resume(
                        "t1".into(),
                        crate::wire::ResumeTask {
                            request_id: "continue".into(),
                            expected_updated_at: task.updated_at,
                        },
                    ),
                    DesktopIdentity::fixture("desktop"),
                )
                .unwrap();
                let next = claim_one(&mut conn);
                assert_ne!(next.run_id, run);
                assert_eq!(run_info(&conn, &next.run_id).0, run_info(&conn, &run).0);
                assert!(dispatch::claim(&mut conn).unwrap().is_none());
            }
        }
    }

    fn start_test_review(conn: &mut Connection) -> String {
        add_task(conn, "t1", "交付报告", "in_progress", Some("claude"));
        conn.execute("UPDATE task SET review_state='waiting' WHERE id='t1'", [])
            .unwrap();
        tick(conn, NOW);
        review_run(conn, "t1").unwrap()
    }

    #[test]
    fn live_review_blocks_peer_edit_and_desktop_reassignment_retires_it() {
        let mut conn = db();
        let owner_run = running_run(&mut conn, CH, "claude");
        let review = start_test_review(&mut conn);
        let stamp = read(&conn, "t1").updated_at;
        let mut edit = base(&owner_run, "claude", "update");
        edit.id = Some("t1".into());
        edit.expected_updated_at = Some(stamp);
        edit.owner = Some("deepseek".into());
        for status in ["queued", "running"] {
            if status == "running" {
                assert_eq!(claim_one(&mut conn).run_id, review);
            }
            let result = run_in_tx(&mut conn, |tx| {
                peer_tasks::tasks(tx, &edit, NOW + 5).unwrap()
            });
            assert_eq!(expect_refusal(result), ("REVISION_CONFLICT", 409));
            assert_eq!(review_run(&conn, "t1"), Some(review.clone()));
            assert_eq!(read(&conn, "t1").updated_at, stamp);
            assert_eq!(run_info(&conn, &review).1, status);
        }
        let assign = crate::wire::Assign {
            request_id: Uuid::new_v4().to_string(),
            partner_id: Some("deepseek".into()),
            expected_updated_at: stamp,
        };
        collaboration::apply(
            &mut conn,
            Action::Assign("t1".into(), assign),
            DesktopIdentity::fixture("desktop"),
        )
        .unwrap();
        assert_eq!(run_info(&conn, &review).1, "interrupted");
        assert!(review_run(&conn, "t1").is_none());
        assert_eq!(read(&conn, "t1").review_state, "none");
        assert_eq!(run_info(&conn, &owner_run).1, "running");
        assert!(
            crate::activity::lane(&conn, CH, "codex")
                .unwrap()
                .busy_since
                .is_none()
        );
    }

    #[test]
    fn edit_then_delete_cannot_orphan_a_queued_review_and_rollback_restores_it() {
        let mut conn = db();
        let review = start_test_review(&mut conn);
        let next = user_msg_at(&mut conn, CH, Some("codex"), "另一件事", NOW + 1);
        let mut change = TaskChange {
            task_id: "t1".into(),
            field: "title".into(),
            from: None,
            to: Some("修改后的任务".into()),
            reason: "修订".into(),
            discussed_by: vec![],
            expected_updated_at: read(&conn, "t1").updated_at,
        };
        let tx = conn.transaction().unwrap();
        apply_task_change_tx(&tx, CH, &change, "desktop", NOW + 2).unwrap();
        assert_eq!(run_info(&tx, &review).1, "interrupted");
        tx.rollback().unwrap();
        assert_eq!(review_run(&conn, "t1"), Some(review.clone()));
        assert_eq!(run_info(&conn, &review).1, "queued");
        change.field = "description".into();
        run_in_tx(&mut conn, |tx| {
            apply_task_change_tx(tx, CH, &change, "desktop", NOW + 3).unwrap()
        });
        change.field = "delete".into();
        change.to = None;
        change.expected_updated_at = read(&conn, "t1").updated_at;
        run_in_tx(&mut conn, |tx| {
            apply_task_change_tx(tx, CH, &change, "desktop", NOW + 4).unwrap()
        });
        assert_eq!(run_info(&conn, &review).1, "interrupted");
        let lane = crate::activity::lane(&conn, CH, "codex").unwrap();
        assert_eq!(lane.run_id, Some(next.clone()));
        assert_eq!(lane.queued, 1);
        assert_eq!(claim_one(&mut conn).run_id, next);
    }

    #[test]
    fn delete_proposal_refuses_dependents_and_inflight_runs_but_bumps_children() {
        // 被其他任务依赖 → 拒绝删除并回 TASK_IN_USE。
        let mut conn = db();
        add_task(&conn, "dep", "前置", "pending", None);
        add_task(&conn, "blocked", "被依赖", "pending", None);
        conn.execute(
            "UPDATE task SET blocked_by='[\"dep\"]' WHERE id='blocked'",
            [],
        )
        .unwrap();
        let raw = read(&conn, "dep");
        let change = crate::wire::TaskChange {
            task_id: "dep".into(),
            field: "delete".into(),
            from: Some("前置".into()),
            to: None,
            reason: "不要了".into(),
            discussed_by: vec![],
            expected_updated_at: raw.updated_at,
        };
        let err = run_in_tx(&mut conn, |tx| {
            match apply_task_change_tx(tx, CH, &change, "desktop", NOW + 10) {
                Err(e) => e,
                Ok(()) => panic!("expected TASK_IN_USE"),
            }
        });
        assert!(matches!(err, Error::TaskInUse));
        assert!(goal_board::read_raw(&conn, CH, "dep").unwrap().is_some());

        // 有在途 run → 拒绝删除。
        let mut conn = db();
        add_task(&conn, "busy", "在做", "in_progress", Some("claude"));
        let run = running_run(&mut conn, CH, "claude");
        conn.execute("UPDATE task SET assign_run_id=?1 WHERE id='busy'", [&run])
            .unwrap();
        let raw = read(&conn, "busy");
        let change = crate::wire::TaskChange {
            task_id: "busy".into(),
            field: "delete".into(),
            from: Some("在做".into()),
            to: None,
            reason: "不要了".into(),
            discussed_by: vec![],
            expected_updated_at: raw.updated_at,
        };
        let err = run_in_tx(&mut conn, |tx| {
            match apply_task_change_tx(tx, CH, &change, "desktop", NOW + 20) {
                Err(e) => e,
                Ok(()) => panic!("expected TASK_IN_USE"),
            }
        });
        assert!(matches!(err, Error::TaskInUse));
        assert!(goal_board::read_raw(&conn, CH, "busy").unwrap().is_some());

        // 删除父项时清子项 parent_id 并递增子项版本（乐观锁不吃旧值）。
        let mut conn = db();
        add_task(&conn, "p1", "父", "pending", None);
        add_task(&conn, "c1", "子", "pending", None);
        conn.execute("UPDATE task SET parent_id='p1' WHERE id='c1'", [])
            .unwrap();
        let before = read(&conn, "c1");
        let raw = read(&conn, "p1");
        let change = crate::wire::TaskChange {
            task_id: "p1".into(),
            field: "delete".into(),
            from: Some("父".into()),
            to: None,
            reason: "不要了".into(),
            discussed_by: vec![],
            expected_updated_at: raw.updated_at,
        };
        run_in_tx(&mut conn, |tx| {
            apply_task_change_tx(tx, CH, &change, "desktop", NOW + 30).unwrap()
        });
        assert!(goal_board::read_raw(&conn, CH, "p1").unwrap().is_none());
        let child = read(&conn, "c1");
        assert!(child.parent_id.is_none());
        assert!(child.updated_at > before.updated_at);
    }

    #[test]
    fn finished_goal_task_run_does_not_post_a_reply_message() {
        let mut conn = db();
        set_autopilot(&conn, true);
        add_task(&conn, "t1", "做完了吗", "pending", None);
        tick(&mut conn, NOW);
        let run = task_run(&conn, "t1").expect("run");
        let job = claim_one(&mut conn);
        assert_eq!(job.run_id, run);
        complete_run(&mut conn, &run);
        let authored: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM message WHERE channel_id=?1 AND author_id='deepseek'",
                [CH],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(authored, 0);
        let (status, reply_id): (String, Option<String>) = conn
            .query_row(
                "SELECT r.status, rr.reply_id FROM run r LEFT JOIN run_result rr ON rr.run_id=r.id WHERE r.id=?1",
                [&run],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(status, "completed");
        assert!(reply_id.is_none());
        let raw = read(&conn, "t1");
        assert_eq!(raw.status, "in_progress");
        // S286: no quota records → subscription partners are uncertain, API deepseek wins.
        assert_eq!(raw.owner_id.as_deref(), Some("deepseek"));
        assert!(task_run(&conn, "t1").is_some());
    }

    #[test]
    fn proposal_card_waits_for_user_approval_before_changing_a_task() {
        let mut conn = db();
        add_task(&conn, "t1", "原始标题", "in_progress", Some("claude"));
        let raw_before = read(&conn, "t1");
        let run = running_run(&mut conn, CH, "claude");
        let input = TeamProposal {
            run_id: run.clone(),
            channel_id: CH.to_owned(),
            partner_id: "claude".to_owned(),
            id: "t1".to_owned(),
            field: "title".to_owned(),
            to: Some("更清楚的标题".to_owned()),
            reason: "原标题太模糊".to_owned(),
            discussed_by: vec!["codex".to_owned()],
        };

        let mut bad_field = input.clone();
        bad_field.field = "status".to_owned();
        let outcome = run_in_tx(&mut conn, |tx| {
            proposal_task_tx(tx, &bad_field, NOW + 10).unwrap()
        });
        assert_eq!(expect_refusal(outcome), ("INVALID", 400));

        let mut bad_member = input.clone();
        bad_member.discussed_by = vec!["nobody".to_owned()];
        let outcome = run_in_tx(&mut conn, |tx| {
            proposal_task_tx(tx, &bad_member, NOW + 10).unwrap()
        });
        assert_eq!(expect_refusal(outcome), ("INVALID", 400));

        let outcome = run_in_tx(&mut conn, |tx| {
            proposal_task_tx(tx, &input, NOW + 11).unwrap()
        });
        let proposal = match outcome {
            TasksOutcome::Proposal(p) => p,
            _ => panic!("expected a proposal"),
        };
        assert_eq!(proposal.task_id, "t1");
        assert_eq!(proposal.field, "title");
        let (kind, state, payload, partner): (String, String, String, String) = conn
            .query_row(
                "SELECT kind, state, payload, partner_id FROM question WHERE id=?1",
                [&proposal.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(kind, "task_change");
        assert_eq!(state, "open");
        assert_eq!(partner, "claude");
        let change: TaskChange = serde_json::from_str(&payload).unwrap();
        assert_eq!(change.task_id, "t1");
        assert_eq!(change.field, "title");
        assert_eq!(change.from.as_deref(), Some("原始标题"));
        assert_eq!(change.to.as_deref(), Some("更清楚的标题"));
        assert_eq!(change.reason, "原标题太模糊");
        assert_eq!(change.discussed_by, vec!["codex".to_owned()]);
        assert_eq!(change.expected_updated_at, raw_before.updated_at);
        // Nothing changes until the user answers.
        assert_eq!(read(&conn, "t1").title, "原始标题");

        // A choice other than approve/reject is rejected.
        let bad_choice = Answer {
            request_id: Uuid::new_v4().to_string(),
            reply: None,
            choice: Some("yes".into()),
        };
        let err = match collaboration::apply(
            &mut conn,
            Action::Answer(proposal.id.clone(), bad_choice),
            DesktopIdentity::fixture("desktop"),
        ) {
            Err(e) => e,
            Ok(_) => panic!("expected an error for an unknown choice"),
        };
        assert!(matches!(err, Error::Invalid));

        // Approving applies the change and answers the card.
        let answer = Answer {
            request_id: Uuid::new_v4().to_string(),
            reply: None,
            choice: Some("approve".into()),
        };
        collaboration::apply(
            &mut conn,
            Action::Answer(proposal.id.clone(), answer),
            DesktopIdentity::fixture("desktop"),
        )
        .unwrap();
        assert_eq!(read(&conn, "t1").title, "更清楚的标题");
        let (state, reply): (String, Option<String>) = conn
            .query_row(
                "SELECT state, reply FROM question WHERE id=?1",
                [&proposal.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(state, "answered");
        assert_eq!(reply.as_deref(), Some("已同意"));

        // A stale proposal (task moved on since it was written) cannot be applied.
        let stale_input = TeamProposal {
            run_id: run.clone(),
            channel_id: CH.to_owned(),
            partner_id: "claude".to_owned(),
            id: "t1".to_owned(),
            field: "title".to_owned(),
            to: Some("过期改动".to_owned()),
            reason: "旧资料".to_owned(),
            discussed_by: vec![],
        };
        let outcome = run_in_tx(&mut conn, |tx| {
            proposal_task_tx(tx, &stale_input, NOW + 20).unwrap()
        });
        let stale = match outcome {
            TasksOutcome::Proposal(p) => p,
            _ => panic!("expected a proposal"),
        };
        conn.execute("UPDATE task SET updated_at=updated_at+5 WHERE id='t1'", [])
            .unwrap();
        let approve = Answer {
            request_id: Uuid::new_v4().to_string(),
            reply: None,
            choice: Some("approve".into()),
        };
        let err = match collaboration::apply(
            &mut conn,
            Action::Answer(stale.id.clone(), approve),
            DesktopIdentity::fixture("desktop"),
        ) {
            Err(e) => e,
            Ok(_) => panic!("expected a stale proposal to be refused"),
        };
        assert!(matches!(err, Error::Revision));
        assert_eq!(read(&conn, "t1").title, "更清楚的标题");

        // Rejecting keeps the task as is and records the user's reason.
        let reject_input = TeamProposal {
            run_id: run,
            channel_id: CH.to_owned(),
            partner_id: "claude".to_owned(),
            id: "t1".to_owned(),
            field: "title".to_owned(),
            to: Some("再改一次".to_owned()),
            reason: "想再改".to_owned(),
            discussed_by: vec![],
        };
        let outcome = run_in_tx(&mut conn, |tx| {
            proposal_task_tx(tx, &reject_input, NOW + 30).unwrap()
        });
        let card = match outcome {
            TasksOutcome::Proposal(p) => p,
            _ => panic!("expected a proposal"),
        };
        let reject = Answer {
            request_id: Uuid::new_v4().to_string(),
            reply: Some("先别改".into()),
            choice: Some("reject".into()),
        };
        collaboration::apply(
            &mut conn,
            Action::Answer(card.id.clone(), reject),
            DesktopIdentity::fixture("desktop"),
        )
        .unwrap();
        assert_eq!(read(&conn, "t1").title, "更清楚的标题");
        let (state, reply): (String, Option<String>) = conn
            .query_row(
                "SELECT state, reply FROM question WHERE id=?1",
                [&card.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(state, "answered");
        assert_eq!(reply.as_deref(), Some("先别改"));
    }

    #[test]
    fn approved_move_and_delete_proposals_change_the_board() {
        let mut conn = db();
        add_task(&conn, "a1", "甲", "in_progress", Some("claude"));
        add_task(&conn, "a2", "乙", "pending", None);
        let run = running_run(&mut conn, CH, "claude");
        let move_input = TeamProposal {
            run_id: run.clone(),
            channel_id: CH.to_owned(),
            partner_id: "claude".to_owned(),
            id: "a2".to_owned(),
            field: "move".to_owned(),
            to: Some("a1".to_owned()),
            reason: "放进甲下面".to_owned(),
            discussed_by: vec![],
        };
        let outcome = run_in_tx(&mut conn, |tx| {
            proposal_task_tx(tx, &move_input, NOW + 10).unwrap()
        });
        let card = match outcome {
            TasksOutcome::Proposal(p) => p,
            _ => panic!("expected a proposal"),
        };
        let answer = Answer {
            request_id: Uuid::new_v4().to_string(),
            reply: None,
            choice: Some("approve".into()),
        };
        collaboration::apply(
            &mut conn,
            Action::Answer(card.id, answer),
            DesktopIdentity::fixture("desktop"),
        )
        .unwrap();
        assert_eq!(read(&conn, "a2").parent_id.as_deref(), Some("a1"));

        // Deleting a parent lifts its children up instead of orphaning them.
        let del_input = TeamProposal {
            run_id: run,
            channel_id: CH.to_owned(),
            partner_id: "claude".to_owned(),
            id: "a1".to_owned(),
            field: "delete".to_owned(),
            to: None,
            reason: "不要了".to_owned(),
            discussed_by: vec![],
        };
        let outcome = run_in_tx(&mut conn, |tx| {
            proposal_task_tx(tx, &del_input, NOW + 20).unwrap()
        });
        let card = match outcome {
            TasksOutcome::Proposal(p) => p,
            _ => panic!("expected a proposal"),
        };
        let answer = Answer {
            request_id: Uuid::new_v4().to_string(),
            reply: None,
            choice: Some("approve".into()),
        };
        collaboration::apply(
            &mut conn,
            Action::Answer(card.id, answer),
            DesktopIdentity::fixture("desktop"),
        )
        .unwrap();
        assert!(goal_board::read_raw(&conn, CH, "a1").unwrap().is_none());
        assert!(read(&conn, "a2").parent_id.is_none());
    }

    #[test]
    fn needs_review_switch_and_direct_pass() {
        // needs_review off → the owner's submit completes the task directly.
        let mut conn = db();
        add_task(&conn, "t1", "不想审", "in_progress", Some("claude"));
        let raw = read(&conn, "t1");
        let off = SetNeedsReview {
            request_id: Uuid::new_v4().to_string(),
            needs_review: false,
            expected_updated_at: raw.updated_at,
        };
        collaboration::apply(
            &mut conn,
            Action::SetNeedsReview("t1".into(), off),
            DesktopIdentity::fixture("desktop"),
        )
        .unwrap();
        assert_eq!(num(&conn, "needs_review", "t1"), 0);
        let stale = SetNeedsReview {
            request_id: Uuid::new_v4().to_string(),
            needs_review: true,
            expected_updated_at: raw.updated_at,
        };
        let err = match collaboration::apply(
            &mut conn,
            Action::SetNeedsReview("t1".into(), stale),
            DesktopIdentity::fixture("desktop"),
        ) {
            Err(e) => e,
            Ok(_) => panic!("expected a stale needs-review switch to be refused"),
        };
        assert!(matches!(err, Error::Revision));
        let run = running_run(&mut conn, CH, "claude");
        let raw = read(&conn, "t1");
        let mut submit = base(&run, "claude", "update");
        submit.id = Some("t1".into());
        submit.status = Some("completed".into());
        submit.expected_updated_at = Some(raw.updated_at);
        let outcome = run_in_tx(&mut conn, |tx| {
            crate::peer_tasks::tasks(tx, &submit, raw.updated_at + 10).unwrap()
        });
        let row = expect_task(outcome);
        assert_eq!(row.status, "completed");
        assert_eq!(row.review_state, "none");

        // A desktop direct pass marks a reviewing task as passed.
        let mut conn = db();
        add_task(&conn, "t2", "面板直接过", "in_progress", Some("claude"));
        conn.execute("UPDATE task SET review_state='waiting' WHERE id='t2'", [])
            .unwrap();
        tick(&mut conn, NOW);
        let live = claim_one(&mut conn);
        assert_eq!(review_run(&conn, "t2"), Some(live.run_id.clone()));
        let raw = read(&conn, "t2");
        let done = SetStatus {
            request_id: Uuid::new_v4().to_string(),
            status: "completed".into(),
            expected_updated_at: raw.updated_at,
        };
        collaboration::apply(
            &mut conn,
            Action::SetStatus("t2".into(), done),
            DesktopIdentity::fixture("desktop"),
        )
        .unwrap();
        let after = read(&conn, "t2");
        assert_eq!(after.status, "completed");
        assert_eq!(after.review_state, "passed");
        assert!(review_run(&conn, "t2").is_none());
        assert_eq!(run_info(&conn, &live.run_id).1, "interrupted");
        assert!(task_run(&conn, "t2").is_none());

        // needs_review on → submitting sends the task to review instead of completing it.
        let mut conn = db();
        add_task(&conn, "t3", "要审查", "in_progress", Some("claude"));
        let run = running_run(&mut conn, CH, "claude");
        let raw = read(&conn, "t3");
        let mut submit = base(&run, "claude", "update");
        submit.id = Some("t3".into());
        submit.status = Some("completed".into());
        submit.expected_updated_at = Some(raw.updated_at);
        let outcome = run_in_tx(&mut conn, |tx| {
            crate::peer_tasks::tasks(tx, &submit, raw.updated_at + 10).unwrap()
        });
        let row = expect_task(outcome);
        assert_eq!(row.status, "in_progress");
        assert_eq!(row.review_state, "reviewing");
        assert_eq!(row.reviewer.as_deref(), Some("Codex"));

        // Submitting again while under review is refused.
        let raw = read(&conn, "t3");
        let mut again = base(&run, "claude", "update");
        again.id = Some("t3".into());
        again.status = Some("completed".into());
        again.expected_updated_at = Some(raw.updated_at);
        let outcome = run_in_tx(&mut conn, |tx| {
            crate::peer_tasks::tasks(tx, &again, raw.updated_at + 20).unwrap()
        });
        assert_eq!(expect_refusal(outcome), ("INVALID", 400));
    }

    #[test]
    fn quota_or_default_marks_unreported_subscription_partners_uncertain() {
        let conn = db();
        for id in ["claude", "codex", "gemini"] {
            let q = quota_or_default(&conn, id, NOW);
            assert_eq!(q.used, None, "{id}");
            assert!(!q.fresh, "{id}");
            assert!(!q.sufficient, "{id}");
            assert!(q.uncertain, "{id}");
        }
        let api = quota_or_default(&conn, "deepseek", NOW);
        assert!(api.sufficient);
        assert!(!api.uncertain);
        let custom = quota_or_default(&conn, "custom-demo", NOW);
        assert!(custom.sufficient);
        assert!(!custom.uncertain);

        // Expired windows (resets <= now) mean the quota just reset → sufficient again.
        conn.execute(
            "INSERT INTO quota_window(partner,bucket,minutes,used,resets,observed)
             VALUES ('claude','all',300,95,?1,?2)",
            params![NOW - 1000, NOW - 86_400_000],
        )
        .unwrap();
        let reset = quota_or_default(&conn, "claude", NOW);
        assert_eq!(reset.used, None);
        assert!(!reset.fresh);
        assert!(reset.sufficient);
        assert!(!reset.uncertain);
    }

    #[test]
    fn tick_auto_assign_prefers_api_partner_and_treats_reset_subscription_as_sufficient() {
        // No quota record: API deepseek wins over unreported subscription claude/codex/gemini.
        let mut conn = db();
        add_task(&conn, "t1", "自动派人", "pending", None);
        set_autopilot(&conn, true);
        tick(&mut conn, NOW + 1);
        assert_eq!(read(&conn, "t1").owner_id.as_deref(), Some("deepseek"));

        // codex's only window has passed resets → just reset → sufficient; tie with deepseek
        // on remaining and last-dispatched breaks by id, so codex wins.
        let mut conn = db();
        add_task(&conn, "t2", "刚重置", "pending", None);
        set_autopilot(&conn, true);
        conn.execute(
            "INSERT INTO quota_window(partner,bucket,minutes,used,resets,observed)
             VALUES ('codex','all',300,95,?1,?2)",
            params![NOW - 1000, NOW - 86_400_000],
        )
        .unwrap();
        tick(&mut conn, NOW + 1);
        assert_eq!(read(&conn, "t2").owner_id.as_deref(), Some("codex"));
    }

    /// S402: seed a daily-limit hold (`temp.partner_daily_hold`, created lazily because this
    /// fixture builds its own temp schema).
    fn daily_hold(conn: &Connection, partner: &str, until: i64) {
        conn.execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS partner_daily_hold (
                partner_id TEXT PRIMARY KEY, until INTEGER NOT NULL
            ) STRICT;",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO temp.partner_daily_hold(partner_id, until) VALUES (?1, ?2)
             ON CONFLICT(partner_id) DO UPDATE SET until=excluded.until",
            params![partner, until],
        )
        .unwrap();
    }

    #[test]
    fn s402_tick_auto_assign_skips_daily_held_partners_and_waits_when_all_held() {
        // 默认会挑 API 伙伴 deepseek；deepseek 被每日上限停住 → 改挑没被停的人（不碰 deepseek）。
        let mut conn = db();
        add_task(&conn, "t1", "自动派人", "pending", None);
        set_autopilot(&conn, true);
        daily_hold(&conn, "deepseek", NOW + 3600_000);
        tick(&mut conn, NOW + 1);
        let owner = read(&conn, "t1").owner_id;
        assert!(owner.is_some(), "should fall back to another free partner");
        let owner = owner.unwrap();
        assert_ne!(owner, "deepseek");
        assert!(task_run(&conn, "t1").is_some());

        // 四位全被停：不分配、不建 run，任务停在 pending 等放行。
        let mut conn = db();
        add_task(&conn, "t2", "都停了", "pending", None);
        set_autopilot(&conn, true);
        for p in ["claude", "codex", "gemini", "deepseek"] {
            daily_hold(&conn, p, NOW + 3600_000);
        }
        tick(&mut conn, NOW + 1);
        let raw = read(&conn, "t2");
        assert_eq!(raw.status, "pending");
        assert!(raw.owner_id.is_none());
        assert!(task_run(&conn, "t2").is_none());

        // until 到点（纯查询条件，没有定时器）→ 又能自动分配。
        tick(&mut conn, NOW + 3600_000);
        assert_eq!(read(&conn, "t2").owner_id.as_deref(), Some("deepseek"));
    }

    #[test]
    fn s402_tick_review_pick_skips_daily_held_reviewer() {
        // owner claude → 只能 codex 审；codex 被每日上限停住 → 不派审查，停在 waiting。
        let mut conn = db();
        add_task(&conn, "t1", "审查我", "in_progress", Some("claude"));
        conn.execute("UPDATE task SET review_state='waiting' WHERE id='t1'", [])
            .unwrap();
        daily_hold(&conn, "codex", NOW + 3600_000);
        tick(&mut conn, NOW);
        let raw = read(&conn, "t1");
        assert_eq!(raw.review_state, "waiting");
        assert!(raw.reviewer_id.is_none());
        assert!(review_run(&conn, "t1").is_none());

        // 到点放行后同一个 tick 就能派给 codex。
        tick(&mut conn, NOW + 3600_000);
        assert_eq!(read(&conn, "t1").reviewer_id.as_deref(), Some("codex"));
    }

    #[test]
    fn s402_rework_after_review_rejection_skips_daily_held_owner() {
        // 审查退回后的重新开工也要跳过被停的 owner：退回后不会建 fix run，任务留在 changes。
        let mut conn = db();
        add_task(&conn, "t1", "交付报告", "in_progress", Some("claude"));
        conn.execute(
            "UPDATE task SET review_state='reviewing', reviewer_id='codex', review_round=0,
                    review_base_updated_at=updated_at WHERE id='t1'",
            [],
        )
        .unwrap();
        let reviewer_run = running_run(&mut conn, CH, "codex");
        conn.execute(
            "UPDATE task SET review_run_id=?1 WHERE id='t1'",
            [&reviewer_run],
        )
        .unwrap();
        let changes = review_of(&reviewer_run, "codex", "changes", Some("补上测试数据"));
        let outcome = run_in_tx(&mut conn, |tx| {
            review_task_tx(tx, &changes, NOW + 20).unwrap()
        });
        let row = expect_task(outcome);
        assert_eq!(row.review_state, "changes");
        assert!(task_run(&conn, "t1").is_none());

        // owner claude 被每日上限停住：审查 run 结算触发 tick，但不会自动重开 fix run。
        daily_hold(&conn, "claude", NOW + 3600_000);
        complete_run(&mut conn, &reviewer_run);
        assert!(
            task_run(&conn, "t1").is_none(),
            "daily-held owner must not be woken for rework"
        );
        let raw = read(&conn, "t1");
        assert_eq!(raw.status, "in_progress");
        assert_eq!(raw.review_state, "changes");

        // until 到点后，下一次 tick 才把退回的工作重新开给 owner。
        tick(&mut conn, NOW + 3600_000);
        let fix_run = task_run(&conn, "t1").expect("rework run after hold expires");
        assert_eq!(run_info(&conn, &fix_run).0, "goal_task");
        assert_eq!(run_info(&conn, &fix_run).2, "claude");
    }

    #[test]
    fn s402_daily_hold_never_stops_a_review_or_fix_run_already_started() {
        // 每日上限只挡「还没开工的新 run」：已派出去的审查与修复 run 照样领、照样结算。
        let mut conn = db();
        add_task(&conn, "t1", "审查中", "in_progress", Some("claude"));
        let reviewer_run = running_run(&mut conn, CH, "codex");
        conn.execute(
            "UPDATE task SET review_state='reviewing', reviewer_id='codex', review_round=0,
                    review_base_updated_at=updated_at, review_run_id=?1 WHERE id='t1'",
            [&reviewer_run],
        )
        .unwrap();
        add_task(&conn, "t2", "修复中", "in_progress", Some("claude"));
        let fix_run = running_run(&mut conn, CH, "claude");
        conn.execute(
            "UPDATE task SET review_state='changes', review_note='补测试', assign_run_id=?1
             WHERE id='t2'",
            [&fix_run],
        )
        .unwrap();

        daily_hold(&conn, "codex", NOW + 3600_000);
        daily_hold(&conn, "claude", NOW + 3600_000);

        // tick 不撤、不重派已经在审查或修复中的任务。
        tick(&mut conn, NOW + 1000);
        let r1 = read(&conn, "t1");
        assert_eq!(r1.review_state, "reviewing");
        assert_eq!(r1.reviewer_id.as_deref(), Some("codex"));
        assert_eq!(review_run(&conn, "t1").as_deref(), Some(reviewer_run.as_str()));
        let review_info = run_info(&conn, &reviewer_run);
        assert_eq!(review_info.1, "running");
        assert_eq!(review_info.2, "codex");
        let r2 = read(&conn, "t2");
        assert_eq!(r2.review_state, "changes");
        assert_eq!(task_run(&conn, "t2").as_deref(), Some(fix_run.as_str()));
        let fix_info = run_info(&conn, &fix_run);
        assert_eq!(fix_info.1, "running");
        assert_eq!(fix_info.2, "claude");

        // 被停的 codex 仍能结算已经在跑的审查（run 本身没被挡）→ 退回成 changes；
        // 结算触发 tick 时 claude 被停，所以不会马上重开 fix run。
        let changes = review_of(&reviewer_run, "codex", "changes", Some("补测试"));
        let outcome = run_in_tx(&mut conn, |tx| {
            review_task_tx(tx, &changes, NOW + 2000).unwrap()
        });
        let row = expect_task(outcome);
        assert_eq!(row.review_state, "changes");
        complete_run(&mut conn, &reviewer_run);
        assert!(
            task_run(&conn, "t1").is_none(),
            "held owner must still wait before the rework run starts"
        );

        // 已排队给被停伙伴的工作仍能被认领（dispatch 认领 SQL 没动）。
        let queued = user_msg_at(&mut conn, CH, Some("codex"), "排队活", NOW + 3000);
        let job = claim_one(&mut conn);
        assert_eq!(job.run_id, queued);
        assert_eq!(job.partner_id, "codex");
        assert_eq!(run_info(&conn, &queued).1, "running");
    }
}
