//! S236: duty model (the team's responder model) server side — design `research/partner-dispatch.md` §2b 1–5.
//!
//! The service never calls the duty model itself. It only:
//! - starts a wake and returns the state table (`POST /v1/internal/duty/status`; one call = one wake),
//! - records trigger events in `duty_event` (`limit_hit`, `reset_due`, `waiting_limited`,
//!   `auto_assign_failed`) that the main process polls through `POST /v1/internal/duty/triggers`,
//! - applies the four actions (`wake`, `reassign`, `notify-user`, `wait`) with the per-wake (3) and
//!   whole-machine rolling 24 h (60) wake limits enforced here (over the limit → HTTP 200
//!   `{error:"DUTY_LIMIT", status:429}`),
//! - inserts one `值班：…` system line in the team channel per action (display names only, never the user's name).
//!
//! The status response carries no conversation text and no file contents: only quota numbers,
//! `limited_until`, a display-safe activity label, queue counts, know-who-waits-for-whom pairs,
//! goal-board item ids/titles/reasons and the previous wake's result.
//!
//! The S228 fallback (release after `limited_until + 10 min`) lives in `partner_limit` / `dispatch`
//! and is untouched: a silent duty model can never block a queue.

use axum::Json;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::json;
use uuid::Uuid;

use crate::commands::Change;
use crate::http::{App, Body, parse};
use crate::wire::{
    ActivityPhase, DutyAction, DutyEvent, DutyLast, DutyNotifyReq, DutyPartner, DutyReassignReq,
    DutyReport, DutyReportReq, DutyStatus, DutyStatusReq, DutyTask, DutyTriggers, DutyTriggersReq,
    DutyWait, DutyWaitReq, DutyWakeReq,
};
use crate::{Error, Result};

/// S248 中11: wakes allowed per rolling 24 hours on the whole machine (all teams together).
pub(crate) const WAKES_PER_DAY: i64 = 60;
/// Actions allowed per wake (`wake` / `reassign` / `notify_user` / `wait` all count).
pub(crate) const ACTIONS_PER_WAKE: i64 = 3;
/// S248 中10: a wake older than this can no longer run actions or accept a report.
pub(crate) const WAKE_TTL_MS: i64 = 2 * 60 * 1000;
pub(crate) const DAY_MS: i64 = 24 * 60 * 60 * 1000;
/// "有排队等 limited 伙伴" reminder cadence, and the dedupe window for the other trigger events.
const WAITING_RETRY_MS: i64 = 15 * 60 * 1000;
const EVENT_GAP_MS: i64 = 15 * 60 * 1000;
const MAX_WAIT_MS: i64 = 7 * DAY_MS;
const NOTE_MAX: usize = 120;
const TEXT_MAX: usize = 500;
const TITLE_MAX: usize = 60;
const CARD_EXCERPT_MAX: usize = 60;
const REPORT_RESULTS: [&str; 4] = ["none", "acted", "timeout", "failed"];

// ---------------------------------------------------------------------------
// Outcomes (HTTP 200 for business refusals, same shape as peer_tasks / peer_dispatch)
// ---------------------------------------------------------------------------

pub(crate) enum DutyOutcome {
    Status(DutyStatus),
    Triggers(DutyTriggers),
    Action(DutyAction),
    Report(DutyReport),
    Refused { code: &'static str, status: u16 },
}

impl DutyOutcome {
    fn refused(code: &'static str, status: u16) -> Self {
        DutyOutcome::Refused { code, status }
    }

    fn into_response(self) -> Response {
        match self {
            DutyOutcome::Status(v) => Json(v).into_response(),
            DutyOutcome::Triggers(v) => Json(v).into_response(),
            DutyOutcome::Action(v) => Json(v).into_response(),
            DutyOutcome::Report(v) => Json(v).into_response(),
            DutyOutcome::Refused { code, status } => {
                Json(json!({ "error": code, "status": status })).into_response()
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

fn clip_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// The team's single `kind='team'` channel (also the goal-board channel of the team).
fn team_channel(tx: &Connection, team_id: &str) -> Result<Option<String>> {
    Ok(tx
        .query_row(
            "SELECT id FROM live_channel WHERE team_id=?1 AND kind='team' ORDER BY id ASC LIMIT 1",
            [team_id],
            |r| r.get::<_, String>(0),
        )
        .optional()?)
}

fn channel_team(tx: &Connection, channel_id: &str) -> Result<Option<String>> {
    Ok(tx
        .query_row(
            "SELECT team_id FROM live_channel WHERE id=?1",
            [channel_id],
            |r| r.get(0),
        )
        .optional()?)
}

/// S248 中10: called once when the service opens its database. Any wake still open from the
/// previous process can never continue (its model run / action request died with the process),
/// so close it: late action calls are refused and a late report cannot rewrite it. An `acted`
/// wake keeps its result; a `none` wake becomes `failed`.
pub(crate) fn recover(conn: &mut Connection) -> Result<()> {
    let now = crate::dispatch::now(conn)?;
    let tx = conn.transaction()?;
    tx.execute(
        "UPDATE duty_wake
         SET ended_at=?1, result=CASE WHEN result='none' THEN 'failed' ELSE result END
         WHERE ended_at IS NULL",
        [now],
    )?;
    tx.commit()?;
    Ok(())
}

/// S248 中10: a wake can only act while it is the current round for its team, has not ended,
/// has not expired, and still has action budget. `Ok(Ok(..))` carries the partner-limit
/// snapshot recorded when that wake started (S248 中7).
fn wake_slot(
    tx: &Connection,
    team_id: &str,
    wake_id: &str,
    now: i64,
) -> Result<std::result::Result<Option<String>, DutyOutcome>> {
    let row: Option<(String, i64, i64, Option<i64>, Option<String>)> = tx
        .query_row(
            "SELECT team_id, actions, started_at, ended_at, limit_snapshot
             FROM duty_wake WHERE id=?1",
            [wake_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    let Some((wake_team, actions, started_at, ended_at, snapshot)) = row else {
        return Ok(Err(DutyOutcome::refused("FORBIDDEN", 403)));
    };
    if wake_team != team_id {
        return Ok(Err(DutyOutcome::refused("FORBIDDEN", 403)));
    }
    if ended_at.is_some() {
        return Ok(Err(DutyOutcome::refused("WAKE_ENDED", 409)));
    }
    if now > started_at.saturating_add(WAKE_TTL_MS) {
        tx.execute(
            "UPDATE duty_wake
             SET ended_at=?1, result=CASE WHEN result='none' THEN 'failed' ELSE result END
             WHERE id=?2 AND ended_at IS NULL",
            params![now, wake_id],
        )?;
        return Ok(Err(DutyOutcome::refused("WAKE_EXPIRED", 409)));
    }
    let current: Option<Option<String>> = tx
        .query_row(
            "SELECT last_wake_id FROM duty_state WHERE team_id=?1",
            [team_id],
            |r| r.get(0),
        )
        .optional()?;
    if current.flatten().as_deref() != Some(wake_id) {
        return Ok(Err(DutyOutcome::refused("WAKE_STALE", 409)));
    }
    if actions >= ACTIONS_PER_WAKE {
        return Ok(Err(DutyOutcome::refused("DUTY_LIMIT", 429)));
    }
    Ok(Ok(snapshot))
}

fn finish_action(
    tx: &Transaction<'_>,
    wake_id: &str,
    team_id: &str,
    kind: &str,
    summary: &str,
    now: i64,
) -> Result<DutyAction> {
    let id = Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO duty_action(id,wake_id,team_id,kind,summary,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
        params![id, wake_id, team_id, kind, summary, now],
    )?;
    tx.execute(
        "UPDATE duty_wake
         SET actions=actions+1, result=CASE WHEN result='none' THEN 'acted' ELSE result END
         WHERE id=?1",
        [wake_id],
    )?;
    let actions: i64 = tx.query_row(
        "SELECT actions FROM duty_wake WHERE id=?1",
        [wake_id],
        |r| r.get(0),
    )?;
    Ok(DutyAction {
        id,
        kind: kind.to_owned(),
        summary: summary.to_owned(),
        actions_left: (ACTIONS_PER_WAKE - actions).max(0),
    })
}

// ---------------------------------------------------------------------------
// Trigger events (the "要叫值班模型" table)
// ---------------------------------------------------------------------------

#[allow(clippy::too_many_arguments)]
pub(crate) fn record_event_tx(
    tx: &Connection,
    team_id: &str,
    kind: &str,
    channel_id: Option<&str>,
    partner_id: Option<&str>,
    item_id: Option<&str>,
    note: &str,
    now: i64,
) -> Result<()> {
    if !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM team WHERE id=? AND archived=0)",
        [team_id],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(());
    }
    tx.execute(
        "INSERT INTO duty_event(id,team_id,kind,channel_id,partner_id,item_id,note,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            Uuid::new_v4().to_string(),
            team_id,
            kind,
            channel_id,
            partner_id,
            item_id,
            note,
            now
        ],
    )?;
    Ok(())
}

/// Hook from `partner_limit::on_quota_failed_tx`: someone hit the limit.
pub(crate) fn on_limit_hit_tx(
    tx: &Connection,
    channel_id: &str,
    partner_id: &str,
    now: i64,
) -> Result<()> {
    let Some(team_id) = channel_team(tx, channel_id)? else {
        return Ok(());
    };
    let pending: i64 = tx.query_row(
        "SELECT COUNT(*) FROM duty_event
         WHERE team_id=?1 AND kind='limit_hit' AND partner_id=?2 AND consumed_at IS NULL",
        params![team_id, partner_id],
        |r| r.get(0),
    )?;
    if pending > 0 {
        return Ok(());
    }
    record_event_tx(
        tx,
        &team_id,
        "limit_hit",
        Some(channel_id),
        Some(partner_id),
        None,
        "",
        now,
    )
}

/// Hook from `goal_flow::tick_tx`: autopilot could not find a free partner for a doable item.
pub(crate) fn on_auto_assign_failed_tx(
    tx: &Connection,
    team_id: &str,
    channel_id: &str,
    task_id: &str,
    title: &str,
    now: i64,
) -> Result<()> {
    let recent: i64 = tx.query_row(
        "SELECT COUNT(*) FROM duty_event
         WHERE team_id=?1 AND kind='auto_assign_failed' AND item_id=?2 AND created_at > ?3",
        params![team_id, task_id, now - EVENT_GAP_MS],
        |r| r.get(0),
    )?;
    if recent > 0 {
        return Ok(());
    }
    let note = clip_chars(title.trim(), NOTE_MAX);
    record_event_tx(
        tx,
        team_id,
        "auto_assign_failed",
        Some(channel_id),
        None,
        Some(task_id),
        &note,
        now,
    )
}

/// Periodic sweep (called from the cron timer tick): `reset_due` and `waiting_limited` events.
pub(crate) fn sweep_tx(conn: &mut Connection, now: i64) -> Result<()> {
    let tx = conn.transaction()?;
    sweep_inner(&tx, now)?;
    tx.commit()?;
    Ok(())
}

fn sweep_inner(tx: &Connection, now: i64) -> Result<()> {
    // reset_due: a limited partner's reset time has come.
    let limits: Vec<(String, i64)> = {
        let mut stmt = tx.prepare(
            "SELECT partner_id, updated_at FROM partner_limit WHERE limited_until <= ?1",
        )?;
        let rows = stmt
            .query_map([now], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    for (partner_id, updated_at) in limits {
        let seen: i64 = tx.query_row(
            "SELECT COUNT(*) FROM duty_event
             WHERE kind='reset_due' AND partner_id=?1 AND created_at >= ?2",
            params![partner_id, updated_at],
            |r| r.get(0),
        )?;
        if seen > 0 {
            continue;
        }
        let teams: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT a.team_id FROM active_member a JOIN team t ON t.id=a.team_id
                 JOIN partner_limit l ON l.partner_id=a.partner_id
                 WHERE a.partner_id=?1 AND t.archived=0 AND (t.resumed_at IS NULL OR l.limited_until>t.resumed_at)
                 ORDER BY a.team_id",
            )?;
            let rows = stmt
                .query_map([&partner_id], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for team_id in teams {
            let channel_id = team_channel(tx, &team_id)?;
            record_event_tx(
                tx,
                &team_id,
                "reset_due",
                channel_id.as_deref(),
                Some(&partner_id),
                None,
                "",
                now,
            )?;
        }
    }

    // waiting_limited: queued runs are waiting behind a limited partner — one event per
    // (team, partner) every 15 minutes.
    let team_channels: Vec<(String, String)> = {
        let mut stmt = tx.prepare(
            "SELECT t.id, c.id FROM team t JOIN live_channel c ON c.team_id=t.id AND c.kind='team' ORDER BY t.id",
        )?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    for (team_id, channel_id) in team_channels {
        let queued: Vec<(String, i64)> = {
            let mut stmt = tx.prepare(
                "SELECT r.partner_id, COUNT(*)
                 FROM run r JOIN message m ON m.id=r.message_id
                 WHERE m.channel_id=?1 AND r.status='queued'
                 GROUP BY r.partner_id ORDER BY r.partner_id",
            )?;
            let rows = stmt
                .query_map([&channel_id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for (partner_id, count) in queued {
            if crate::partner_limit::hold_until_tx(tx, &partner_id, now)?.is_none() {
                continue;
            }
            let recent: i64 = tx.query_row(
                "SELECT COUNT(*) FROM duty_event
                 WHERE team_id=?1 AND kind='waiting_limited' AND partner_id=?2 AND created_at > ?3",
                params![team_id, partner_id, now - WAITING_RETRY_MS],
                |r| r.get(0),
            )?;
            if recent > 0 {
                continue;
            }
            let note = format!("排队 {count} 条");
            record_event_tx(
                tx,
                &team_id,
                "waiting_limited",
                Some(&channel_id),
                Some(&partner_id),
                None,
                &note,
                now,
            )?;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Read side
// ---------------------------------------------------------------------------

fn pending_events(tx: &Connection, team_id: &str, team_channel_id: &str) -> Result<Vec<DutyEvent>> {
    let rows: Vec<(
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        String,
        i64,
    )> = {
        let mut stmt = tx.prepare(
            "SELECT id, kind, channel_id, partner_id, item_id, note, created_at
             FROM duty_event WHERE team_id=?1 AND consumed_at IS NULL
             ORDER BY rowid ASC LIMIT 50",
        )?;
        let rows = stmt
            .query_map([team_id], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    let events = rows
        .into_iter()
        .map(
            |(id, kind, channel_id, partner_id, item_id, note, created_at)| {
                let partner = partner_id.as_deref().map(|pid| {
                    crate::peer_dispatch::partner_display(
                        tx,
                        channel_id.as_deref().unwrap_or(team_channel_id),
                        pid,
                    )
                });
                DutyEvent {
                    id,
                    kind,
                    channel_id,
                    partner_id,
                    partner,
                    item_id,
                    note,
                    created_at,
                }
            },
        )
        .collect();
    Ok(events)
}

fn quota_status(tx: &Connection, partner_id: &str, now: i64) -> (Option<i64>, Option<i64>, bool) {
    match crate::peer_dispatch::quota_state(tx, partner_id, now) {
        Ok(q) => {
            let resets: Option<i64> = tx
                .query_row(
                    "SELECT resets FROM temp.quota_window
                     WHERE partner=?1 AND (resets IS NULL OR resets > ?2)
                     ORDER BY used DESC, resets ASC LIMIT 1",
                    params![partner_id, now],
                    |r| r.get::<_, Option<i64>>(0),
                )
                .optional()
                .ok()
                .flatten()
                .flatten();
            (q.used, resets, q.fresh)
        }
        Err(_) => (None, None, false),
    }
}

fn doing_for(tx: &Connection, team_id: &str, partner_id: &str) -> Result<Option<String>> {
    let running: Option<(String, String, String)> = tx
        .query_row(
            "SELECT r.id, r.kind, m.channel_id
             FROM run r JOIN message m ON m.id=r.message_id JOIN channel c ON c.id=m.channel_id
             WHERE c.team_id=?1 AND r.partner_id=?2 AND r.status='running'
             ORDER BY r.rowid ASC LIMIT 1",
            params![team_id, partner_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((run_id, kind, channel_id)) = running else {
        return Ok(None);
    };
    let base =
        if kind == crate::goal_flow::TASK_RUN_KIND || kind == crate::goal_flow::REVIEW_RUN_KIND {
            let title: Option<String> = if kind == crate::goal_flow::TASK_RUN_KIND {
                tx.query_row(
                    "SELECT title FROM task WHERE channel_id=?1 AND assign_run_id=?2",
                    params![channel_id, run_id],
                    |r| r.get(0),
                )
                .optional()?
            } else {
                tx.query_row(
                    "SELECT title FROM task WHERE channel_id=?1 AND review_run_id=?2",
                    params![channel_id, run_id],
                    |r| r.get(0),
                )
                .optional()?
            };
            let prefix = if kind == crate::goal_flow::TASK_RUN_KIND {
                "做任务"
            } else {
                "审查"
            };
            match title {
                Some(t) => format!("{prefix}『{}』", clip_chars(t.trim(), TITLE_MAX)),
                None => prefix.to_owned(),
            }
        } else {
            "回话".to_owned()
        };
    let step = crate::activity::lane(tx, &channel_id, partner_id)
        .ok()
        .and_then(|state| state.steps.last().cloned());
    let doing = match step {
        Some(s) if !s.trim().is_empty() => format!("{base} · {}", clip_chars(s.trim(), TITLE_MAX)),
        _ => base,
    };
    Ok(Some(doing))
}

fn waiting_rows(tx: &Connection, team_id: &str) -> Result<Vec<DutyWait>> {
    let rows: Vec<(String, String, String, i64)> = {
        let mut stmt = tx.prepare(
            "SELECT m.author_id, r.partner_id, m.channel_id, COUNT(*)
             FROM run r JOIN message m ON m.id=r.message_id JOIN channel c ON c.id=m.channel_id
             WHERE c.team_id=?1 AND r.status='queued'
             GROUP BY m.author_id, r.partner_id, m.channel_id
             ORDER BY m.author_id, r.partner_id, m.channel_id",
        )?;
        let rows = stmt
            .query_map([team_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    let mut out: Vec<(String, String, i64, String)> = Vec::new();
    for (author, target, channel, count) in rows {
        let waiter = if author == "owner" {
            "你".to_owned()
        } else {
            crate::peer_dispatch::partner_display(tx, &channel, &author)
        };
        let waiting_for = crate::peer_dispatch::partner_display(tx, &channel, &target);
        if let Some(slot) = out
            .iter_mut()
            .find(|(w, f, _, _)| *w == waiter && *f == waiting_for)
        {
            slot.2 += count;
        } else {
            out.push((waiter, waiting_for, count, channel));
        }
    }
    Ok(out
        .into_iter()
        .map(|(waiter, waiting_for, queued, channel_id)| DutyWait {
            waiter,
            waiting_for,
            queued,
            channel_id,
        })
        .collect())
}

struct TaskRowDuty {
    id: String,
    title: String,
    status: String,
    owner_id: Option<String>,
    blocked_by: String,
    review_state: String,
    auto_hold: i64,
    assign_run_id: Option<String>,
    review_run_id: Option<String>,
    reviewer_id: Option<String>,
}

/// S248 高2 补: 团队频道已设目标标题且自动分配开着，值班才可转派/指派；与
/// `goal_flow::tick_tx` 普通自动分配前的检查同条件。返回 `Some` 即拒绝，拒绝不写任何表。
fn goal_reassign_gate(tx: &Connection, channel_id: &str) -> Result<Option<DutyOutcome>> {
    let row: Option<(Option<String>, i64)> = tx
        .query_row(
            "SELECT goal_title, autopilot FROM channel WHERE id=?1 AND kind='team'",
            [channel_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((goal_title, autopilot)) = row else {
        return Ok(Some(DutyOutcome::refused("NO_GOAL", 409)));
    };
    if autopilot == 0 {
        return Ok(Some(DutyOutcome::refused("AUTOPILOT_OFF", 409)));
    }
    if !goal_title
        .as_deref()
        .is_some_and(|title| !title.trim().is_empty())
    {
        return Ok(Some(DutyOutcome::refused("NO_GOAL", 409)));
    }
    Ok(None)
}

fn task_lists(
    tx: &Connection,
    channel_id: &str,
    now: i64,
) -> Result<(Vec<DutyTask>, Vec<DutyTask>)> {
    // S248 高2 补: 未设目标或已暂停自动分配的频道，不把待办列出来让模型当可转派项目。
    if goal_reassign_gate(tx, channel_id)?.is_some() {
        return Ok((Vec::new(), Vec::new()));
    }
    let rows: Vec<TaskRowDuty> = {
        let mut stmt = tx.prepare(
            "SELECT id, title, status, owner_id, blocked_by, review_state, auto_hold,
                    assign_run_id, review_run_id, reviewer_id
             FROM task WHERE channel_id=?1
             ORDER BY position ASC, created_at ASC, id ASC LIMIT 200",
        )?;
        let rows = stmt
            .query_map([channel_id], |r| {
                Ok(TaskRowDuty {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    status: r.get(2)?,
                    owner_id: r.get(3)?,
                    blocked_by: r.get(4)?,
                    review_state: r.get(5)?,
                    auto_hold: r.get(6)?,
                    assign_run_id: r.get(7)?,
                    review_run_id: r.get(8)?,
                    reviewer_id: r.get(9)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    let run_status = |run_id: &str| -> Result<Option<String>> {
        Ok(tx
            .query_row("SELECT status FROM run WHERE id=?1", [run_id], |r| r.get(0))
            .optional()?)
    };
    let mut unclaimed = Vec::new();
    let mut stuck = Vec::new();
    for raw in rows {
        if raw.status == "completed" {
            continue;
        }
        // S247 高2: auto_hold 的项不列入清单（暂停中，等用户处理）。
        if raw.auto_hold != 0 {
            continue;
        }
        let owner = raw
            .owner_id
            .as_deref()
            .map(|id| crate::peer_dispatch::partner_display(tx, channel_id, id));
        let item = |reason: &str| DutyTask {
            task_id: raw.id.clone(),
            title: clip_chars(raw.title.trim(), TITLE_MAX),
            status: raw.status.clone(),
            owner: owner.clone(),
            reason: reason.to_owned(),
        };

        if raw.review_state == "waiting" || raw.review_state == "reviewing" {
            let queued_run = match raw.review_run_id.as_deref() {
                Some(run_id) => run_status(run_id)?.as_deref() == Some("queued"),
                None => true,
            };
            if queued_run {
                let limited_reviewer = match raw.reviewer_id.as_deref() {
                    Some(rid) => crate::partner_limit::hold_until_tx(tx, rid, now)?.is_some(),
                    None => false,
                };
                if limited_reviewer {
                    stuck.push(item("reviewer_limited"));
                } else if raw.review_run_id.is_none() {
                    stuck.push(item("review_waiting"));
                }
            }
            continue;
        }
        if raw.review_state == "changes" && raw.assign_run_id.is_none() {
            let owner_limited = match raw.owner_id.as_deref() {
                Some(oid) => crate::partner_limit::hold_until_tx(tx, oid, now)?.is_some(),
                None => false,
            };
            if owner_limited {
                stuck.push(item("rework_waiting"));
            }
            continue;
        }
        if raw.status == "pending" && raw.owner_id.is_none() {
            // S247 高2: 被依赖挡住的项目也不列入 stuck。
            if crate::collaboration::has_incomplete_dependency(tx, channel_id, &raw.blocked_by)? {
                continue;
            }
            if !crate::goal_flow::has_children(tx, channel_id, &raw.id)? {
                unclaimed.push(item("unclaimed"));
            }
            continue;
        }
        if let Some(run_id) = raw.assign_run_id.as_deref() {
            if run_status(run_id)?.as_deref() == Some("queued") {
                let owner_limited = match raw.owner_id.as_deref() {
                    Some(oid) => crate::partner_limit::hold_until_tx(tx, oid, now)?.is_some(),
                    None => false,
                };
                if owner_limited {
                    stuck.push(item("owner_limited"));
                }
            }
            continue;
        }
        if raw.status != "pending" && raw.owner_id.is_some() && raw.review_state != "passed" {
            stuck.push(item("idle"));
        }
    }
    Ok((unclaimed, stuck))
}

fn last_wake(tx: &Connection, team_id: &str) -> Result<Option<DutyLast>> {
    let row: Option<(String, i64, String)> = tx
        .query_row(
            "SELECT id, started_at, result FROM duty_wake WHERE team_id=?1 ORDER BY rowid DESC LIMIT 1",
            [team_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((wake_id, started_at, result)) = row else {
        return Ok(None);
    };
    let actions: Vec<String> = {
        let mut stmt =
            tx.prepare("SELECT summary FROM duty_action WHERE wake_id=?1 ORDER BY rowid ASC")?;
        let rows = stmt
            .query_map([&wake_id], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    Ok(Some(DutyLast {
        wake_id,
        started_at,
        result,
        actions,
    }))
}

/// `POST /v1/internal/duty/status`: starts one wake (counts toward the whole-machine 24 h limit),
/// consumes and returns exactly the pending trigger events delivered in this response, and
/// returns the state table.
pub(crate) fn status_tx(
    tx: &Transaction<'_>,
    input: &DutyStatusReq,
    now: i64,
) -> Result<DutyOutcome> {
    let team_id = input.team_id.as_str();
    if !crate::peer_dispatch::is_valid_id(team_id) {
        return Ok(DutyOutcome::refused("INVALID", 400));
    }
    let Some(channel_id) = team_channel(tx, team_id)? else {
        return Ok(DutyOutcome::refused("NOT_FOUND", 404));
    };
    // S248 中11: the daily wake budget is shared by the whole machine, not per team.
    let wakes_today: i64 = tx.query_row(
        "SELECT COUNT(*) FROM wake_usage WHERE started_at > ?1",
        [now - DAY_MS],
        |r| r.get(0),
    )?;
    if wakes_today >= WAKES_PER_DAY {
        return Ok(DutyOutcome::refused("DUTY_LIMIT", 429));
    }
    let previous_wait: Option<i64> = tx
        .query_row(
            "SELECT wait_until FROM duty_state WHERE team_id=?1",
            [team_id],
            |r| r.get(0),
        )
        .optional()?
        .flatten();
    let last = last_wake(tx, team_id)?;
    let wake_id = Uuid::new_v4().to_string();
    // S248 中7: snapshot the partner-limit versions observed by this wake.
    let limit_snapshot = crate::partner_limit::snapshot_tx(tx)?;
    tx.execute(
        "INSERT INTO duty_wake(id,team_id,started_at,actions,result,limit_snapshot)
         VALUES(?1,?2,?3,0,'none',?4)",
        params![wake_id, team_id, now, limit_snapshot],
    )?;
    tx.execute(
        "INSERT INTO duty_state(team_id,wait_until,wait_set_at,last_wake_id,last_wake_at,updated_at)
         VALUES(?1,NULL,0,?2,?3,?3)
         ON CONFLICT(team_id) DO UPDATE SET
             wait_until=NULL, wait_set_at=0, last_wake_id=?2, last_wake_at=?3, updated_at=?3",
        params![team_id, wake_id, now],
    )?;
    // S248 中9: return the events we consume; events inserted after this read stay pending for
    // the next wake instead of being swallowed between `triggers` and `status`.
    let events = pending_events(tx, team_id, &channel_id)?;
    for event in &events {
        tx.execute(
            "UPDATE duty_event SET consumed_at=?1 WHERE id=?2 AND consumed_at IS NULL",
            params![now, event.id],
        )?;
    }

    let members = crate::peer_dispatch::team_members(tx, team_id)?;
    let mut partners = Vec::with_capacity(members.len());
    for member in &members {
        let (quota_used, quota_resets_at, quota_fresh) = quota_status(tx, &member.id, now);
        let limited_until = crate::partner_limit::hold_until_tx(tx, &member.id, now)?;
        let queued: i64 = tx.query_row(
            "SELECT COUNT(*)
             FROM run r JOIN message m ON m.id=r.message_id JOIN channel c ON c.id=m.channel_id
             WHERE c.team_id=?1 AND r.partner_id=?2 AND r.status='queued'",
            params![team_id, member.id],
            |r| r.get(0),
        )?;
        let doing = doing_for(tx, team_id, &member.id)?;
        partners.push(DutyPartner {
            partner_id: member.id.clone(),
            name: member.display.clone(),
            quota_used,
            quota_resets_at,
            quota_fresh,
            limited_until,
            doing,
            queued,
        });
    }
    let waiting = waiting_rows(tx, team_id)?;
    let (unclaimed, stuck) = task_lists(tx, &channel_id, now)?;

    Ok(DutyOutcome::Status(DutyStatus {
        team_id: team_id.to_owned(),
        wake_id,
        actions_left: ACTIONS_PER_WAKE,
        wakes_today: wakes_today + 1,
        wakes_limit: WAKES_PER_DAY,
        wait_until: previous_wait,
        partners,
        unclaimed,
        stuck,
        waiting,
        events,
        last,
    }))
}

/// `POST /v1/internal/duty/triggers`: pending trigger events + the next scheduled wake time.
/// Read-only: nothing is consumed here (only `status` consumes events).
pub(crate) fn triggers_tx(tx: &Connection, input: &DutyTriggersReq) -> Result<DutyOutcome> {
    let team_id = input.team_id.as_str();
    if !crate::peer_dispatch::is_valid_id(team_id) {
        return Ok(DutyOutcome::refused("INVALID", 400));
    }
    let Some(channel_id) = team_channel(tx, team_id)? else {
        return Ok(DutyOutcome::refused("NOT_FOUND", 404));
    };
    let wait_until: Option<i64> = tx
        .query_row(
            "SELECT wait_until FROM duty_state WHERE team_id=?1",
            [team_id],
            |r| r.get(0),
        )
        .optional()?
        .flatten();
    let events = pending_events(tx, team_id, &channel_id)?;
    Ok(DutyOutcome::Triggers(DutyTriggers { wait_until, events }))
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/// `wake(partner, note)`: releases the partner's limit hold so his queued work can run again.
pub(crate) fn wake_tx(tx: &Transaction<'_>, input: &DutyWakeReq, now: i64) -> Result<DutyOutcome> {
    if !crate::peer_dispatch::is_valid_id(&input.team_id)
        || !crate::peer_dispatch::is_valid_id(&input.wake_id)
        || !crate::peer_dispatch::is_valid_id(&input.partner_id)
    {
        return Ok(DutyOutcome::refused("INVALID", 400));
    }
    if let Some(note) = &input.note {
        if note.chars().count() > NOTE_MAX {
            return Ok(DutyOutcome::refused("INVALID", 400));
        }
    }
    let Some(channel_id) = team_channel(tx, &input.team_id)? else {
        return Ok(DutyOutcome::refused("NOT_FOUND", 404));
    };
    let snapshot = match wake_slot(tx, &input.team_id, &input.wake_id, now)? {
        Ok(snapshot) => snapshot,
        Err(refused) => return Ok(refused),
    };
    let members = crate::peer_dispatch::team_members(tx, &input.team_id)?;
    let Some(member) = members.iter().find(|m| m.id == input.partner_id) else {
        return Ok(DutyOutcome::refused("UNKNOWN_PARTNER", 404));
    };
    if crate::partner_limit::hold_until_tx(tx, &input.partner_id, now)?.is_none() {
        return Ok(DutyOutcome::refused("NOT_LIMITED", 409));
    }
    // S248 中7: only release the exact hold this wake observed, and never before its reset
    // time. The +10 minute fallback stays in charge of releasing after the grace window.
    let Some((until, version)) = crate::partner_limit::current_tx(tx, &input.partner_id)? else {
        return Ok(DutyOutcome::refused("NOT_LIMITED", 409));
    };
    let Some((observed_until, observed_version)) =
        crate::partner_limit::snapshot_entry(snapshot.as_deref(), &input.partner_id)
    else {
        return Ok(DutyOutcome::refused("LIMIT_CHANGED", 409));
    };
    if observed_until != until || observed_version != version {
        return Ok(DutyOutcome::refused("LIMIT_CHANGED", 409));
    }
    if now < until {
        return Ok(DutyOutcome::refused("TOO_EARLY", 409));
    }
    tx.execute(
        "DELETE FROM partner_limit WHERE partner_id=?1",
        [&input.partner_id],
    )?;
    // Let auto assignment / rework pick the released partner up right away too.
    crate::goal_flow::tick_tx(tx, &channel_id, now)?;
    let note = input
        .note
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let summary = match note {
        Some(n) => format!(
            "值班：叫醒{}（{}）",
            member.display,
            clip_chars(n, NOTE_MAX)
        ),
        None => format!("值班：叫醒{}", member.display),
    };
    crate::peer_dispatch::insert_system_notice_tx(tx, &channel_id, &summary, None, None, now)?;
    let action = finish_action(tx, &input.wake_id, &input.team_id, "wake", &summary, now)?;
    Ok(DutyOutcome::Action(action))
}

fn partner_team_busy(tx: &Connection, team_id: &str, partner_id: &str) -> Result<bool> {
    let busy: i64 = tx.query_row(
        "SELECT COUNT(*)
         FROM run r JOIN message m ON m.id=r.message_id JOIN channel c ON c.id=m.channel_id
         WHERE c.team_id=?1 AND r.partner_id=?2 AND r.status IN ('queued','running')",
        params![team_id, partner_id],
        |r| r.get(0),
    )?;
    Ok(busy > 0)
}

fn refresh_lane_after_void(
    tx: &Transaction<'_>,
    channel_id: &str,
    partner_id: &str,
    run_id: &str,
    now: i64,
) -> Result<()> {
    if partner_id.is_empty() {
        return Ok(());
    }
    let Ok(mut state) = crate::activity::lane(tx, channel_id, partner_id) else {
        return Ok(());
    };
    let is_void =
        matches!(state.phase, ActivityPhase::Queued) && state.run_id.as_deref() == Some(run_id);
    if !is_void {
        return Ok(());
    }
    match crate::activity::head(tx, channel_id, partner_id) {
        Ok((next_run, next_message)) => {
            state.phase = ActivityPhase::Queued;
            state.run_id = Some(next_run);
            state.message_id = Some(next_message);
            state.busy_since = None;
            state.thinking_seconds = 0;
            state.steps.clear();
            crate::activity::publish(tx, state, now)?;
        }
        Err(Error::Missing) => {
            state.phase = ActivityPhase::Interrupted;
            state.busy_since = None;
            state.thinking_seconds = 0;
            state.steps.clear();
            crate::activity::publish(tx, state, now)?;
        }
        Err(e) => return Err(e),
    }
    Ok(())
}

/// `reassign(itemId, to)`: hands a goal-board item to another partner that is really free.
pub(crate) fn reassign_tx(
    tx: &Transaction<'_>,
    input: &DutyReassignReq,
    now: i64,
) -> Result<DutyOutcome> {
    if !crate::peer_dispatch::is_valid_id(&input.team_id)
        || !crate::peer_dispatch::is_valid_id(&input.wake_id)
        || !crate::peer_dispatch::is_valid_id(&input.item_id)
        || !crate::peer_dispatch::is_valid_id(&input.to)
    {
        return Ok(DutyOutcome::refused("INVALID", 400));
    }
    let Some(channel_id) = team_channel(tx, &input.team_id)? else {
        return Ok(DutyOutcome::refused("NOT_FOUND", 404));
    };
    // S248 高2 补: 同一事务先重新检查频道是否已开启目标（未设目标或暂停自动分配一律拒绝，
    // 且这一步在任何写入/动作计数之前）。
    if let Some(refused) = goal_reassign_gate(tx, &channel_id)? {
        return Ok(refused);
    }
    if let Err(refused) = wake_slot(tx, &input.team_id, &input.wake_id, now)? {
        return Ok(refused);
    }
    let members = crate::peer_dispatch::team_members(tx, &input.team_id)?;
    let Some(target) = members.iter().find(|m| m.id == input.to).cloned() else {
        return Ok(DutyOutcome::refused("UNKNOWN_PARTNER", 404));
    };
    let Some(mut raw) = crate::goal_board::read_raw(tx, &channel_id, &input.item_id)? else {
        return Ok(DutyOutcome::refused("NOT_FOUND", 404));
    };
    if raw.status == "completed" {
        return Ok(DutyOutcome::refused("TASK_DONE", 409));
    }
    if raw.review_state == "waiting" || raw.review_state == "reviewing" {
        return Ok(DutyOutcome::refused("IN_REVIEW", 409));
    }
    if raw.owner_id.as_deref() == Some(input.to.as_str()) {
        return Ok(DutyOutcome::refused("ALREADY_OWNER", 409));
    }
    // "先查对方真的有空": lane free, not limited, quota ok, not already owning another active item.
    if partner_team_busy(tx, &input.team_id, &input.to)? {
        return Ok(DutyOutcome::refused("TARGET_BUSY", 409));
    }
    if crate::partner_limit::hold_until_tx(tx, &input.to, now)?.is_some() {
        return Ok(DutyOutcome::refused("TARGET_LIMITED", 409));
    }
    // S402: a partner on today's daily-limit hold must not be an automatic reassign target
    // (same refusal as a quota hold; the hold's `until` expiry is judged by the query alone).
    if crate::daily_hold::is_held_tx(tx, &input.to, now)? {
        return Ok(DutyOutcome::refused("TARGET_LIMITED", 409));
    }
    let quota = crate::goal_flow::quota_or_default(tx, &input.to, now);
    if !(quota.sufficient || quota.uncertain) {
        return Ok(DutyOutcome::refused("TARGET_NO_QUOTA", 409));
    }
    if crate::goal_flow::owns_active_task(tx, &channel_id, &input.to)? {
        return Ok(DutyOutcome::refused("TARGET_BUSY", 409));
    }

    let old_owner = raw.owner_id.clone();
    // S248 高4 补: 原负责人必须仍受限（额度还没恢复）。status 读取后对方额度已恢复时，
    // 原负责人自己就能继续做，转派不再成立：拒绝且不改 run、不改队列、不写 duty_action、不算动作数。
    if let Some(old) = old_owner.as_deref() {
        if crate::partner_limit::hold_until_tx(tx, old, now)?.is_none() {
            return Ok(DutyOutcome::refused("OWNER_NOT_LIMITED", 409));
        }
    }
    let flow = crate::goal_flow::flow_fields(tx, &raw.id)?;
    // S247 高2: 与 goal_flow 自动分配共用资格判定：必须是叶节点、依赖已完成、未暂停（auto_hold）。
    // 被拒绝时不改原 run、不改队列，也不计入动作数。
    if flow.auto_hold != 0 {
        return Ok(DutyOutcome::refused("AUTO_HOLD", 409));
    }
    if crate::collaboration::has_incomplete_dependency(tx, &channel_id, &raw.blocked_by)? {
        return Ok(DutyOutcome::refused("BLOCKED", 409));
    }
    if crate::goal_flow::has_children(tx, &channel_id, &raw.id)? {
        return Ok(DutyOutcome::refused("NOT_LEAF", 409));
    }
    if let Some(run_id) = flow.assign_run_id.clone() {
        let run_status: Option<String> = tx
            .query_row("SELECT status FROM run WHERE id=?1", [&run_id], |r| {
                r.get(0)
            })
            .optional()?;
        match run_status.as_deref() {
            Some("running") => return Ok(DutyOutcome::refused("TASK_RUNNING", 409)),
            Some("queued") => {
                let run_kind: String =
                    tx.query_row("SELECT kind FROM run WHERE id=?1", [&run_id], |r| r.get(0))?;
                if run_kind != crate::goal_flow::TASK_RUN_KIND {
                    return Ok(DutyOutcome::refused("TASK_RUNNING", 409));
                }
                let old_partner = old_owner.clone().unwrap_or_default();
                tx.execute(
                    "UPDATE run SET status='interrupted' WHERE id=?1 AND status='queued'",
                    [&run_id],
                )?;
                crate::goal_flow::on_run_settled_tx(
                    tx,
                    &run_id,
                    &ActivityPhase::Interrupted,
                    &channel_id,
                    &old_partner,
                    &run_kind,
                    true,
                    now,
                )?;
                refresh_lane_after_void(tx, &channel_id, &old_partner, &run_id, now)?;
                raw = crate::goal_board::read_raw(tx, &channel_id, &input.item_id)?
                    .ok_or(Error::Missing)?;
            }
            _ => {}
        }
    }
    // 旧排队 run 按手动结算会把 auto_hold 置 1（高6）；转派已确认资格且即将开新链，
    // 这里清掉暂停标记、失败计数与退避，再读一次最新版本。
    let after = crate::goal_flow::flow_fields(tx, &raw.id)?;
    if after.auto_hold != 0 || after.fail_streak != 0 || after.retry_after.is_some() {
        let stamp = crate::collaboration::next_stamp(now, raw.updated_at);
        tx.execute(
            "UPDATE task SET auto_hold=0, fail_streak=0, retry_after=NULL, updated_at=?1
             WHERE id=?2 AND channel_id=?3 AND updated_at=?4",
            params![stamp, raw.id, channel_id, raw.updated_at],
        )?;
        raw =
            crate::goal_board::read_raw(tx, &channel_id, &input.item_id)?.ok_or(Error::Missing)?;
    }

    let title = clip_chars(raw.title.trim(), TITLE_MAX);
    let from = old_owner
        .as_deref()
        .filter(|old| *old != input.to.as_str())
        .map(|old| crate::peer_dispatch::partner_display(tx, &channel_id, old));
    let trigger_text = match &from {
        Some(_) => format!("值班转派：『{}』", raw.title),
        None => format!("值班指派：『{}』", raw.title),
    };
    crate::goal_flow::start_task_run_tx(tx, &channel_id, &raw, &input.to, &trigger_text, now)?;
    let summary = match &from {
        Some(old) => format!("值班：把『{}』从{}转给{}", title, old, target.display),
        None => format!("值班：把『{}』交给{}", title, target.display),
    };
    crate::peer_dispatch::insert_system_notice_tx(tx, &channel_id, &summary, None, None, now)?;
    let action = finish_action(
        tx,
        &input.wake_id,
        &input.team_id,
        "reassign",
        &summary,
        now,
    )?;
    Ok(DutyOutcome::Action(action))
}

/// The partner row a `notify_user` card is attributed to (the `question` table needs a real partner).
/// Prefers a team member whose provider matches the team's responder model, else the first member.
fn duty_card_partner(tx: &Connection, team_id: &str) -> Result<Option<String>> {
    let members = crate::peer_dispatch::team_members(tx, team_id)?;
    let responder: Option<String> = tx
        .query_row("SELECT responder FROM team WHERE id=?1", [team_id], |r| {
            r.get(0)
        })
        .optional()?;
    if let Some(provider) = responder.as_deref().and_then(|r| match r {
        "claude" => Some("anthropic"),
        "codex" => Some("openai"),
        "gemini" => Some("google"),
        "deepseek" => Some("deepseek"),
        _ => None,
    }) {
        for member in &members {
            let member_provider: Option<String> = tx
                .query_row(
                    "SELECT provider FROM partner WHERE id=?1",
                    [&member.id],
                    |r| r.get(0),
                )
                .optional()?;
            if member_provider.as_deref() == Some(provider) {
                return Ok(Some(member.id.clone()));
            }
        }
    }
    if let Some(member) = members.first() {
        return Ok(Some(member.id.clone()));
    }
    let any: Option<String> = tx
        .query_row(
            "SELECT p.id FROM partner p JOIN available_partner a ON a.id=p.id WHERE p.device_id=(SELECT device_id FROM team WHERE id=?1) ORDER BY p.id LIMIT 1",
            [team_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(any)
}

/// `notify_user(text)`: one "给你的" question card (`kind='duty_note'`) in the team channel.
pub(crate) fn notify_tx(
    tx: &Transaction<'_>,
    input: &DutyNotifyReq,
    now: i64,
) -> Result<DutyOutcome> {
    if !crate::peer_dispatch::is_valid_id(&input.team_id)
        || !crate::peer_dispatch::is_valid_id(&input.wake_id)
    {
        return Ok(DutyOutcome::refused("INVALID", 400));
    }
    let text = input.text.trim();
    if text.is_empty() || text.chars().count() > TEXT_MAX {
        return Ok(DutyOutcome::refused("INVALID", 400));
    }
    let Some(channel_id) = team_channel(tx, &input.team_id)? else {
        return Ok(DutyOutcome::refused("NOT_FOUND", 404));
    };
    if let Err(refused) = wake_slot(tx, &input.team_id, &input.wake_id, now)? {
        return Ok(refused);
    }
    let Some(card_partner) = duty_card_partner(tx, &input.team_id)? else {
        return Ok(DutyOutcome::refused("NO_PARTNER", 409));
    };
    let qid = Uuid::new_v4().to_string();
    tx.execute(
        "INSERT INTO question(id,channel_id,partner_id,body,state,reply,options,source_message_id,kind,payload)
         VALUES(?1,?2,?3,?4,'open',NULL,NULL,NULL,'duty_note',NULL)",
        params![qid, channel_id, card_partner, text],
    )?;
    let stamp = crate::collaboration::next_stamp(now, 0);
    Change::Collaboration(&channel_id, &qid).append(tx, stamp, None)?;
    let summary = format!(
        "值班：给你留了一张卡（{}）",
        clip_chars(text, CARD_EXCERPT_MAX)
    );
    crate::peer_dispatch::insert_system_notice_tx(tx, &channel_id, &summary, None, None, now)?;
    let action = finish_action(
        tx,
        &input.wake_id,
        &input.team_id,
        "notify_user",
        &summary,
        now,
    )?;
    Ok(DutyOutcome::Action(action))
}

fn wait_label(ms: i64) -> String {
    let mins = ((ms + 59_999) / 60_000).max(1);
    if mins < 60 {
        format!("下次叫醒定在 {mins} 分钟后")
    } else if mins % 60 == 0 {
        format!("下次叫醒定在 {} 小时后", mins / 60)
    } else {
        format!("下次叫醒定在 {} 小时 {} 分钟后", mins / 60, mins % 60)
    }
}

/// `wait(until)`: remembers the next wake time for the team.
pub(crate) fn wait_tx(tx: &Transaction<'_>, input: &DutyWaitReq, now: i64) -> Result<DutyOutcome> {
    if !crate::peer_dispatch::is_valid_id(&input.team_id)
        || !crate::peer_dispatch::is_valid_id(&input.wake_id)
    {
        return Ok(DutyOutcome::refused("INVALID", 400));
    }
    if input.until <= now || input.until > now + MAX_WAIT_MS {
        return Ok(DutyOutcome::refused("INVALID", 400));
    }
    let Some(channel_id) = team_channel(tx, &input.team_id)? else {
        return Ok(DutyOutcome::refused("NOT_FOUND", 404));
    };
    if let Err(refused) = wake_slot(tx, &input.team_id, &input.wake_id, now)? {
        return Ok(refused);
    }
    tx.execute(
        "INSERT INTO duty_state(team_id,wait_until,wait_set_at,updated_at) VALUES(?1,?2,?3,?3)
         ON CONFLICT(team_id) DO UPDATE SET wait_until=?2, wait_set_at=?3, updated_at=?3",
        params![input.team_id, input.until, now],
    )?;
    let summary = format!("值班：{}", wait_label(input.until - now));
    crate::peer_dispatch::insert_system_notice_tx(tx, &channel_id, &summary, None, None, now)?;
    let action = finish_action(tx, &input.wake_id, &input.team_id, "wait", &summary, now)?;
    Ok(DutyOutcome::Action(action))
}

/// `report(wake_id, result)`: the main process tells the service how the last wake ended
/// (`timeout` / `failed` / `none` / `acted`); the next `status` shows it as `last.result`.
/// S248 中10: one-shot for the current wake only; an ended/expired/stale wake cannot be
/// reported again and an `acted` wake never has its result rewritten.
pub(crate) fn report_tx(
    tx: &Connection,
    input: &DutyReportReq,
    now: i64,
) -> Result<DutyOutcome> {
    if !crate::peer_dispatch::is_valid_id(&input.team_id)
        || !crate::peer_dispatch::is_valid_id(&input.wake_id)
    {
        return Ok(DutyOutcome::refused("INVALID", 400));
    }
    if !REPORT_RESULTS.contains(&input.result.as_str()) {
        return Ok(DutyOutcome::refused("INVALID", 400));
    }
    let row: Option<(String, i64, Option<i64>, String)> = tx
        .query_row(
            "SELECT team_id, started_at, ended_at, result FROM duty_wake WHERE id=?1",
            [&input.wake_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((wake_team, started_at, ended_at, current_result)) = row else {
        return Ok(DutyOutcome::refused("FORBIDDEN", 403));
    };
    if wake_team != input.team_id {
        return Ok(DutyOutcome::refused("FORBIDDEN", 403));
    }
    if ended_at.is_some() {
        return Ok(DutyOutcome::refused("ALREADY_REPORTED", 409));
    }
    if now > started_at.saturating_add(WAKE_TTL_MS) {
        tx.execute(
            "UPDATE duty_wake
             SET ended_at=?1, result=CASE WHEN result='none' THEN 'failed' ELSE result END
             WHERE id=?2 AND ended_at IS NULL",
            params![now, input.wake_id],
        )?;
        return Ok(DutyOutcome::refused("WAKE_EXPIRED", 409));
    }
    let current: Option<Option<String>> = tx
        .query_row(
            "SELECT last_wake_id FROM duty_state WHERE team_id=?1",
            [&input.team_id],
            |r| r.get(0),
        )
        .optional()?;
    if current.flatten().as_deref() != Some(input.wake_id.as_str()) {
        return Ok(DutyOutcome::refused("WAKE_STALE", 409));
    }
    let result = if current_result == "acted" {
        "acted".to_owned()
    } else {
        input.result.clone()
    };
    tx.execute(
        "UPDATE duty_wake SET result=?1, ended_at=?2 WHERE id=?3 AND ended_at IS NULL",
        params![result, now, input.wake_id],
    )?;
    Ok(DutyOutcome::Report(DutyReport {
        wake_id: input.wake_id.clone(),
        result,
    }))
}

// ---------------------------------------------------------------------------
// HTTP handlers (internal, bearer-protected like the rest of /v1/internal/*)
// ---------------------------------------------------------------------------

pub(crate) async fn status_http(State(app): State<App>, body: Body<DutyStatusReq>) -> Response {
    let input = match parse(body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    let outcome = app
        .db
        .mutate(move |conn| {
            let now = crate::dispatch::now(conn)?;
            let tx = conn.transaction()?;
            let outcome = status_tx(&tx, &input, now)?;
            tx.commit()?;
            Ok(outcome)
        })
        .await;
    match outcome {
        Ok(o) => o.into_response(),
        Err(e) => e.into_response(),
    }
}

pub(crate) async fn triggers_http(State(app): State<App>, body: Body<DutyTriggersReq>) -> Response {
    let input = match parse(body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    let outcome = app.db.mutate(move |conn| triggers_tx(conn, &input)).await;
    match outcome {
        Ok(o) => o.into_response(),
        Err(e) => e.into_response(),
    }
}

pub(crate) async fn wake_http(State(app): State<App>, body: Body<DutyWakeReq>) -> Response {
    let input = match parse(body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    let outcome = app
        .db
        .mutate(move |conn| {
            let now = crate::dispatch::now(conn)?;
            let tx = conn.transaction()?;
            let outcome = wake_tx(&tx, &input, now)?;
            tx.commit()?;
            Ok(outcome)
        })
        .await;
    match outcome {
        Ok(o) => o.into_response(),
        Err(e) => e.into_response(),
    }
}

pub(crate) async fn reassign_http(State(app): State<App>, body: Body<DutyReassignReq>) -> Response {
    let input = match parse(body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    let outcome = app
        .db
        .mutate(move |conn| {
            let now = crate::dispatch::now(conn)?;
            let tx = conn.transaction()?;
            let outcome = reassign_tx(&tx, &input, now)?;
            tx.commit()?;
            Ok(outcome)
        })
        .await;
    match outcome {
        Ok(o) => o.into_response(),
        Err(e) => e.into_response(),
    }
}

pub(crate) async fn notify_http(State(app): State<App>, body: Body<DutyNotifyReq>) -> Response {
    let input = match parse(body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    let outcome = app
        .db
        .mutate(move |conn| {
            let now = crate::dispatch::now(conn)?;
            let tx = conn.transaction()?;
            let outcome = notify_tx(&tx, &input, now)?;
            tx.commit()?;
            Ok(outcome)
        })
        .await;
    match outcome {
        Ok(o) => o.into_response(),
        Err(e) => e.into_response(),
    }
}

pub(crate) async fn wait_http(State(app): State<App>, body: Body<DutyWaitReq>) -> Response {
    let input = match parse(body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    let outcome = app
        .db
        .mutate(move |conn| {
            let now = crate::dispatch::now(conn)?;
            let tx = conn.transaction()?;
            let outcome = wait_tx(&tx, &input, now)?;
            tx.commit()?;
            Ok(outcome)
        })
        .await;
    match outcome {
        Ok(o) => o.into_response(),
        Err(e) => e.into_response(),
    }
}

pub(crate) async fn report_http(State(app): State<App>, body: Body<DutyReportReq>) -> Response {
    let input = match parse(body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    let outcome = app
        .db
        .mutate(move |conn| {
            let now = crate::dispatch::now(conn)?;
            report_tx(conn, &input, now)
        })
        .await;
    match outcome {
        Ok(o) => o.into_response(),
        Err(e) => e.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::*;
    use uuid::Uuid;

    const NOW: i64 = 1_800_000_000_000;
    const TEAM: &str = "home";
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

    fn tag(o: &DutyOutcome) -> String {
        match o {
            DutyOutcome::Status(_) => "status".into(),
            DutyOutcome::Triggers(_) => "triggers".into(),
            DutyOutcome::Action(a) => format!("action:{}", a.kind),
            DutyOutcome::Report(_) => "report".into(),
            DutyOutcome::Refused { code, status } => format!("refused:{code}:{status}"),
        }
    }

    fn status_of(o: DutyOutcome) -> DutyStatus {
        match o {
            DutyOutcome::Status(v) => v,
            other => panic!("expected status, got {}", tag(&other)),
        }
    }

    fn triggers_of(o: DutyOutcome) -> DutyTriggers {
        match o {
            DutyOutcome::Triggers(v) => v,
            other => panic!("expected triggers, got {}", tag(&other)),
        }
    }

    fn action_of(o: DutyOutcome) -> DutyAction {
        match o {
            DutyOutcome::Action(v) => v,
            other => panic!("expected action, got {}", tag(&other)),
        }
    }

    fn assert_refused(o: DutyOutcome, code: &str, status: u16) {
        match o {
            DutyOutcome::Refused { code: c, status: s } => {
                assert_eq!((c, s), (code, status));
            }
            other => panic!("expected refused {code}/{status}, got {}", tag(&other)),
        }
    }

    fn run_status(conn: &mut Connection, now: i64) -> DutyOutcome {
        let tx = conn.transaction().unwrap();
        let out = status_tx(
            &tx,
            &DutyStatusReq {
                team_id: TEAM.into(),
            },
            now,
        )
        .unwrap();
        tx.commit().unwrap();
        out
    }

    fn run_triggers(conn: &Connection) -> DutyOutcome {
        triggers_tx(
            conn,
            &DutyTriggersReq {
                team_id: TEAM.into(),
            },
        )
        .unwrap()
    }

    fn do_wake(
        conn: &mut Connection,
        wake: &str,
        partner: &str,
        note: Option<&str>,
        now: i64,
    ) -> DutyOutcome {
        let tx = conn.transaction().unwrap();
        let out = wake_tx(
            &tx,
            &DutyWakeReq {
                team_id: TEAM.into(),
                wake_id: wake.into(),
                partner_id: partner.into(),
                note: note.map(str::to_string),
            },
            now,
        )
        .unwrap();
        tx.commit().unwrap();
        out
    }

    fn do_reassign(
        conn: &mut Connection,
        wake: &str,
        item: &str,
        to: &str,
        now: i64,
    ) -> DutyOutcome {
        let tx = conn.transaction().unwrap();
        let out = reassign_tx(
            &tx,
            &DutyReassignReq {
                team_id: TEAM.into(),
                wake_id: wake.into(),
                item_id: item.into(),
                to: to.into(),
            },
            now,
        )
        .unwrap_or_else(|e| panic!("reassign item={item} to={to} now={now}: {e:?}"));
        tx.commit().unwrap();
        out
    }

    fn do_notify(conn: &mut Connection, wake: &str, text: &str, now: i64) -> DutyOutcome {
        let tx = conn.transaction().unwrap();
        let out = notify_tx(
            &tx,
            &DutyNotifyReq {
                team_id: TEAM.into(),
                wake_id: wake.into(),
                text: text.into(),
            },
            now,
        )
        .unwrap();
        tx.commit().unwrap();
        out
    }

    fn do_wait(conn: &mut Connection, wake: &str, until: i64, now: i64) -> DutyOutcome {
        let tx = conn.transaction().unwrap();
        let out = wait_tx(
            &tx,
            &DutyWaitReq {
                team_id: TEAM.into(),
                wake_id: wake.into(),
                until,
            },
            now,
        )
        .unwrap();
        tx.commit().unwrap();
        out
    }

    fn hold(conn: &Connection, partner: &str, until: i64, updated: i64) {
        conn.execute(
            "INSERT INTO partner_limit(partner_id, limited_until, updated_at) VALUES(?1, ?2, ?3)
             ON CONFLICT(partner_id) DO UPDATE SET limited_until=excluded.limited_until,
                updated_at=excluded.updated_at",
            params![partner, until, updated],
        )
        .unwrap();
    }

    fn quota(conn: &Connection, partner: &str, used: i64, resets: Option<i64>, observed: i64) {
        conn.execute(
            "INSERT INTO quota_window(partner, bucket, minutes, used, resets, observed)
             VALUES(?1, 'all', 300, ?2, ?3, ?4)",
            params![partner, used, resets, observed],
        )
        .unwrap();
    }

    /// S248 高2 补: 开启目标标题与自动分配，值班清单/转派才成立（`db()` 默认 autopilot=0、无目标）。
    fn open_goal(conn: &Connection) {
        conn.execute(
            "UPDATE channel SET autopilot=1, goal_title='本周目标' WHERE id=?1",
            [CH],
        )
        .unwrap();
    }

    fn add_task(conn: &Connection, title: &str, status: &str, owner: Option<&str>) -> String {
        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO task(id, channel_id, title, version, status, device_id, owner_id,
                              created_at, updated_at, updated_by, position)
             VALUES(?1, ?2, ?3, 1, ?4, 'desktop', ?5, 1000, 1000, ?5,
                    (SELECT COALESCE(MAX(position), 0) + 1 FROM task WHERE channel_id=?2))",
            params![id, CH, title, status, owner],
        )
        .unwrap();
        id
    }

    fn add_child_task(conn: &Connection, title: &str, parent: &str) -> String {
        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO task(id, channel_id, title, version, status, device_id,
                              parent_id, created_at, updated_at, position)
             VALUES(?1, ?2, ?3, 1, 'pending', 'desktop', ?4, 1000, 1000,
                    (SELECT COALESCE(MAX(position), 0) + 1 FROM task WHERE channel_id=?2))",
            params![id, CH, title, parent],
        )
        .unwrap();
        id
    }

    fn add_run(conn: &Connection, author: &str, partner: &str, status: &str, kind: &str) -> String {
        let msg = Uuid::new_v4().to_string();
        let seq: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(channel_seq), 0) + 1 FROM message WHERE channel_id=?1",
                [CH],
                |r| r.get(0),
            )
            .unwrap();
        conn.execute(
            "INSERT INTO message(id, channel_id, channel_seq, request_id, author_id, author_name,
                                 avatar, device_id, text, created_at)
             VALUES(?1, ?2, ?3, ?4, ?5, '你', '', 'desktop', 'hi', 1000)",
            params![msg, CH, seq, Uuid::new_v4().to_string(), author],
        )
        .unwrap();
        conn.execute(
            "UPDATE channel SET channel_seq=?1 WHERE id=?2 AND channel_seq < ?1",
            params![seq, CH],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO recipient(message_id, partner_id) VALUES(?1, ?2)",
            params![msg, partner],
        )
        .unwrap();
        let run = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO run(id, message_id, partner_id, device_id, status, kind)
             VALUES(?1, ?2, ?3, 'desktop', ?4, ?5)",
            params![run, msg, partner, status, kind],
        )
        .unwrap();
        run
    }

    fn sys_line(conn: &Connection) -> String {
        conn.query_row(
            "SELECT text FROM message WHERE channel_id=?1 AND kind='system'
             ORDER BY rowid DESC LIMIT 1",
            [CH],
            |r| r.get(0),
        )
        .unwrap()
    }

    #[test]
    fn status_creates_wake_and_reports_panel() {
        let mut conn = db();
        open_goal(&conn);
        hold(&conn, "claude", NOW + 3_600_000, NOW - 1_000);
        quota(&conn, "claude", 67, Some(NOW + 3_600_000), NOW);
        add_run(&conn, "owner", "claude", "queued", "reply");
        add_run(&conn, "codex", "claude", "running", "reply");
        let task = add_task(&conn, "整理周报", "pending", None);

        let out = status_of(run_status(&mut conn, NOW));
        assert_eq!(out.team_id, TEAM);
        assert_eq!(out.actions_left, 3);
        assert_eq!(out.wakes_today, 1);
        assert_eq!(out.wakes_limit, 60);
        assert_eq!(out.wait_until, None);
        assert_eq!(out.partners.len(), 4);

        let claude = out
            .partners
            .iter()
            .find(|p| p.partner_id == "claude")
            .unwrap();
        assert_eq!(claude.name, "Claude");
        assert_eq!(claude.quota_used, Some(67));
        assert_eq!(claude.quota_resets_at, Some(NOW + 3_600_000));
        assert!(claude.quota_fresh);
        assert_eq!(claude.limited_until, Some(NOW + 3_600_000));
        assert_eq!(claude.queued, 1);
        assert_eq!(claude.doing.as_deref(), Some("回话"));

        let codex = out
            .partners
            .iter()
            .find(|p| p.partner_id == "codex")
            .unwrap();
        assert_eq!(codex.quota_used, None);
        assert!(!codex.quota_fresh);
        assert_eq!(codex.limited_until, None);
        assert_eq!(codex.doing, None);
        assert_eq!(codex.queued, 0);

        assert_eq!(out.waiting.len(), 1);
        let w = &out.waiting[0];
        assert_eq!(w.waiter, "你");
        assert_eq!(w.waiting_for, "Claude");
        assert_eq!(w.queued, 1);
        assert_eq!(w.channel_id, CH);

        assert_eq!(out.unclaimed.len(), 1);
        assert_eq!(out.unclaimed[0].task_id, task);
        assert_eq!(out.unclaimed[0].title, "整理周报");
        assert_eq!(out.unclaimed[0].reason, "unclaimed");
        assert!(out.stuck.is_empty());
        assert!(out.last.is_none());

        let second = status_of(run_status(&mut conn, NOW + 5_000));
        assert_eq!(second.wakes_today, 2);
        let last = second.last.expect("last wake");
        assert_eq!(last.wake_id, out.wake_id);
        assert!(last.actions.is_empty());
    }

    #[test]
    fn status_refuses_after_sixty_wakes() {
        let mut conn = db();
        for i in 0..60 {
            let out = status_of(run_status(&mut conn, NOW + i));
            assert_eq!(out.wakes_today, i + 1);
        }
        assert_refused(run_status(&mut conn, NOW + 60), "DUTY_LIMIT", 429);
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM duty_wake", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 60);
    }

    #[test]
    fn wake_allows_only_three_actions() {
        let mut conn = db();
        let s = status_of(run_status(&mut conn, NOW));
        for i in 0..3 {
            let a = action_of(do_wait(
                &mut conn,
                &s.wake_id,
                NOW + 60_000 + i,
                NOW + 1_000,
            ));
            assert_eq!(a.kind, "wait");
            assert_eq!(a.actions_left, 2 - i);
        }
        assert_refused(
            do_wait(&mut conn, &s.wake_id, NOW + 120_000, NOW + 2_000),
            "DUTY_LIMIT",
            429,
        );
        assert_refused(
            do_wait(&mut conn, "no-such-wake", NOW + 120_000, NOW + 2_000),
            "FORBIDDEN",
            403,
        );
    }

    #[test]
    fn wake_releases_limit_and_writes_notice() {
        let mut conn = db();
        hold(&conn, "claude", NOW + 60_000, NOW - 1_000);
        hold(&conn, "gemini", NOW + 60_000, NOW - 1_000);
        let s = status_of(run_status(&mut conn, NOW));

        // S248 中7: an explicit wake is only allowed once the reset time has been reached.
        assert_refused(
            do_wake(
                &mut conn,
                &s.wake_id,
                "claude",
                Some("额度回来了"),
                NOW + 1_000,
            ),
            "TOO_EARLY",
            409,
        );
        let a = action_of(do_wake(
            &mut conn,
            &s.wake_id,
            "claude",
            Some("额度回来了"),
            NOW + 60_000,
        ));
        assert_eq!(a.kind, "wake");
        assert_eq!(a.summary, "值班：叫醒Claude（额度回来了）");
        assert_eq!(a.actions_left, 2);
        assert_eq!(sys_line(&conn), "值班：叫醒Claude（额度回来了）");
        assert!(
            crate::partner_limit::hold_until_tx(&conn, "claude", NOW + 60_000)
                .unwrap()
                .is_none()
        );
        let result: String = conn
            .query_row(
                "SELECT result FROM duty_wake WHERE id=?1",
                [&s.wake_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(result, "acted");

        let a = action_of(do_wake(&mut conn, &s.wake_id, "gemini", None, NOW + 60_000));
        assert_eq!(a.summary, "值班：叫醒Gemini");
        assert_eq!(a.actions_left, 1);
        assert_refused(
            do_wake(&mut conn, &s.wake_id, "deepseek", None, NOW + 60_000),
            "NOT_LIMITED",
            409,
        );

        let s2 = status_of(run_status(&mut conn, NOW + 2_000));
        assert_refused(
            do_wake(&mut conn, &s2.wake_id, "nobody", None, NOW + 2_000),
            "UNKNOWN_PARTNER",
            404,
        );
        let long = "x".repeat(NOTE_MAX as usize + 1);
        assert_refused(
            do_wake(&mut conn, &s2.wake_id, "claude", Some(&long), NOW + 2_000),
            "INVALID",
            400,
        );
        assert_refused(
            do_wake(&mut conn, &s2.wake_id, "claude", None, NOW + 2_000),
            "NOT_LIMITED",
            409,
        );
        let tx = conn.transaction().unwrap();
        let out = wake_tx(
            &tx,
            &DutyWakeReq {
                team_id: "nope".into(),
                wake_id: s2.wake_id.clone(),
                partner_id: "claude".into(),
                note: None,
            },
            NOW,
        )
        .unwrap();
        tx.commit().unwrap();
        assert_refused(out, "NOT_FOUND", 404);
    }

    #[test]
    fn trigger_events_record_dedupe_and_consume() {
        let mut conn = db();
        on_limit_hit_tx(&conn, CH, "claude", NOW).unwrap();
        on_limit_hit_tx(&conn, CH, "claude", NOW + 1_000).unwrap();
        let out = triggers_of(run_triggers(&conn));
        assert!(out.wait_until.is_none());
        assert_eq!(out.events.len(), 1);
        let e = &out.events[0];
        assert_eq!(e.kind, "limit_hit");
        assert_eq!(e.channel_id.as_deref(), Some(CH));
        assert_eq!(e.partner_id.as_deref(), Some("claude"));
        assert_eq!(e.partner.as_deref(), Some("Claude"));
        assert_eq!(e.created_at, NOW);

        let task = add_task(&conn, "检查部署", "pending", None);
        on_auto_assign_failed_tx(&conn, TEAM, CH, &task, "检查部署", NOW).unwrap();
        on_auto_assign_failed_tx(&conn, TEAM, CH, &task, "检查部署", NOW + 60_000).unwrap();
        on_auto_assign_failed_tx(&conn, TEAM, CH, &task, "检查部署", NOW + EVENT_GAP_MS + 1)
            .unwrap();
        let out = triggers_of(run_triggers(&conn));
        assert_eq!(out.events.len(), 3);
        let failed: Vec<_> = out
            .events
            .iter()
            .filter(|e| e.kind == "auto_assign_failed")
            .collect();
        assert_eq!(failed.len(), 2);
        assert_eq!(failed[0].item_id.as_deref(), Some(task.as_str()));
        assert_eq!(failed[0].note, "检查部署");
        assert!(failed[0].partner_id.is_none());
        assert!(failed[0].partner.is_none());

        let _ = status_of(run_status(&mut conn, NOW + EVENT_GAP_MS + 10));
        let out = triggers_of(run_triggers(&conn));
        assert!(out.events.is_empty());
    }

    #[test]
    fn sweep_records_reset_due_and_waiting_limited() {
        let mut conn = db();
        hold(&conn, "claude", NOW - 1_000, NOW - 7_200_000);
        sweep_tx(&mut conn, NOW).unwrap();
        let out = triggers_of(run_triggers(&conn));
        let reset: Vec<_> = out
            .events
            .iter()
            .filter(|e| e.kind == "reset_due")
            .collect();
        assert_eq!(reset.len(), 1);
        assert_eq!(reset[0].partner_id.as_deref(), Some("claude"));
        assert_eq!(reset[0].partner.as_deref(), Some("Claude"));
        assert_eq!(reset[0].channel_id.as_deref(), Some(CH));
        sweep_tx(&mut conn, NOW + 15_000).unwrap();
        let out = triggers_of(run_triggers(&conn));
        assert_eq!(
            out.events.iter().filter(|e| e.kind == "reset_due").count(),
            1
        );

        hold(&conn, "gemini", NOW + 3_600_000, NOW);
        add_run(&conn, "owner", "gemini", "queued", "reply");
        sweep_tx(&mut conn, NOW + 20_000).unwrap();
        let out = triggers_of(run_triggers(&conn));
        let waiting: Vec<_> = out
            .events
            .iter()
            .filter(|e| e.kind == "waiting_limited")
            .collect();
        assert_eq!(waiting.len(), 1);
        assert_eq!(waiting[0].partner_id.as_deref(), Some("gemini"));
        assert_eq!(waiting[0].note, "排队 1 条");
        assert_eq!(waiting[0].channel_id.as_deref(), Some(CH));
        sweep_tx(&mut conn, NOW + 20_000 + WAITING_RETRY_MS - 1).unwrap();
        let out = triggers_of(run_triggers(&conn));
        assert_eq!(
            out.events
                .iter()
                .filter(|e| e.kind == "waiting_limited")
                .count(),
            1
        );
        sweep_tx(&mut conn, NOW + 20_000 + WAITING_RETRY_MS + 1).unwrap();
        let out = triggers_of(run_triggers(&conn));
        assert_eq!(
            out.events
                .iter()
                .filter(|e| e.kind == "waiting_limited")
                .count(),
            2
        );
    }

    #[test]
    fn status_lists_unclaimed_and_stuck_tasks() {
        let mut conn = db();
        open_goal(&conn);
        let open = add_task(&conn, "整理周报", "pending", None);
        let held = add_task(&conn, "等确认", "pending", None);
        conn.execute("UPDATE task SET auto_hold=1 WHERE id=?1", [&held])
            .unwrap();
        let blocked = add_task(&conn, "依赖任务", "pending", None);
        conn.execute(
            "UPDATE task SET blocked_by=?1 WHERE id=?2",
            params![format!("[\"{open}\"]"), blocked],
        )
        .unwrap();
        let done = add_task(&conn, "已完成", "completed", None);
        let parent = add_task(&conn, "有子任务", "pending", None);
        let child = add_child_task(&conn, "子任务", &parent);

        let out = status_of(run_status(&mut conn, NOW));
        let unclaimed: Vec<&str> = out.unclaimed.iter().map(|t| t.task_id.as_str()).collect();
        assert!(unclaimed.contains(&open.as_str()));
        assert!(!unclaimed.contains(&parent.as_str()));
        let reason = |id: &str| {
            out.stuck
                .iter()
                .find(|t| t.task_id == id)
                .map(|t| t.reason.clone())
        };
        // S247 高2: auto_hold 与被依赖挡住的项目不再列入 stuck（也不在 unclaimed）。
        assert_eq!(reason(&held), None);
        assert_eq!(reason(&blocked), None);
        assert!(!unclaimed.contains(&held.as_str()));
        assert!(!unclaimed.contains(&blocked.as_str()));
        assert!(out.stuck.iter().all(|t| t.task_id != done));
        assert!(out.stuck.iter().all(|t| t.task_id != parent));
        assert!(unclaimed.contains(&child.as_str()));
    }

    #[test]
    fn reassign_requires_goal_eligibility_and_refusal_has_no_side_effects() {
        let mut conn = db();
        open_goal(&conn);
        let s = status_of(run_status(&mut conn, NOW));
        let open = add_task(&conn, "依赖源", "pending", None);

        let held = add_task(&conn, "暂停中", "pending", None);
        conn.execute("UPDATE task SET auto_hold=1 WHERE id=?1", [&held])
            .unwrap();
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &held, "codex", NOW + 1_000),
            "AUTO_HOLD",
            409,
        );

        let blocked = add_task(&conn, "被挡住", "pending", None);
        conn.execute(
            "UPDATE task SET blocked_by=?1 WHERE id=?2",
            params![format!("[\"{open}\"]"), blocked],
        )
        .unwrap();
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &blocked, "codex", NOW + 1_000),
            "BLOCKED",
            409,
        );

        let parent = add_task(&conn, "父任务", "pending", None);
        add_child_task(&conn, "子任务", &parent);
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &parent, "codex", NOW + 1_000),
            "NOT_LEAF",
            409,
        );
        let actions: i64 = conn
            .query_row("SELECT COUNT(*) FROM duty_action", [], |r| r.get(0))
            .unwrap();
        assert_eq!(actions, 0);
        let runs: i64 = conn
            .query_row("SELECT COUNT(*) FROM run", [], |r| r.get(0))
            .unwrap();
        assert_eq!(runs, 0);

        // 已排队的原 run 不会被改：被暂停后拒绝转派，原 run 仍 queued、负责人与关联不变、动作数不变。
        let task = add_task(&conn, "写周报", "pending", None);
        let a = action_of(do_reassign(
            &mut conn,
            &s.wake_id,
            &task,
            "codex",
            NOW + 2_000,
        ));
        assert_eq!(a.actions_left, 2);
        let (owner, run): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT owner_id, assign_run_id FROM task WHERE id=?1",
                [&task],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(owner.as_deref(), Some("codex"));
        let queued_run = run.expect("assign_run_id");
        conn.execute("UPDATE task SET auto_hold=1 WHERE id=?1", [&task])
            .unwrap();
        // S248 高4 补: 原负责人仍受限（hold 未到期）才轮到 AUTO_HOLD 的拒绝。
        hold(&conn, "codex", NOW + 3_600_000, NOW + 2_500);
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &task, "claude", NOW + 3_000),
            "AUTO_HOLD",
            409,
        );
        let (run_status, owner, assign_run): (String, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT status, owner_id, assign_run_id FROM task WHERE id=?1",
                [&task],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(run_status, "in_progress");
        assert_eq!(owner.as_deref(), Some("codex"));
        assert_eq!(assign_run.as_deref(), Some(queued_run.as_str()));
        let old_status: String = conn
            .query_row("SELECT status FROM run WHERE id=?1", [&queued_run], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(old_status, "queued");
        let actions: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM duty_action WHERE kind='reassign'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(actions, 1);
    }

    #[test]
    fn reassign_hands_task_to_free_partner_and_voids_old_run() {
        let mut conn = db();
        open_goal(&conn);
        let task = add_task(&conn, "写周报", "pending", None);
        let s = status_of(run_status(&mut conn, NOW));

        let a = action_of(do_reassign(
            &mut conn,
            &s.wake_id,
            &task,
            "codex",
            NOW + 1_000,
        ));
        assert_eq!(a.kind, "reassign");
        assert_eq!(a.summary, "值班：把『写周报』交给Codex");
        assert_eq!(a.actions_left, 2);
        assert_eq!(sys_line(&conn), "值班：把『写周报』交给Codex");
        let (status, owner, assign_run): (String, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT status, owner_id, assign_run_id FROM task WHERE id=?1",
                [&task],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(status, "in_progress");
        assert_eq!(owner.as_deref(), Some("codex"));
        let first_run = assign_run.expect("assign_run_id");
        let (run_status, run_kind): (String, String) = conn
            .query_row(
                "SELECT status, kind FROM run WHERE id=?1",
                [&first_run],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(run_status, "queued");
        assert_eq!(run_kind, crate::goal_flow::TASK_RUN_KIND);

        // S248 高4 补: 原负责人 codex 仍受限时，才可从 codex 转给 claude。
        hold(&conn, "codex", NOW + 3_600_000, NOW + 1_500);
        let a = action_of(do_reassign(
            &mut conn,
            &s.wake_id,
            &task,
            "claude",
            NOW + 2_000,
        ));
        assert_eq!(a.summary, "值班：把『写周报』从Codex转给Claude");
        let old_status: String = conn
            .query_row("SELECT status FROM run WHERE id=?1", [&first_run], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(old_status, "interrupted");
        let (owner, assign_run): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT owner_id, assign_run_id FROM task WHERE id=?1",
                [&task],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(owner.as_deref(), Some("claude"));
        let reassign_run = assign_run.expect("new assign_run_id");
        assert_ne!(reassign_run.as_str(), first_run.as_str());
        // S263 (#24): 值班指派与值班转派的触发文字都带交接规则两条。
        for (run, prefix) in [
            (&first_run, "值班指派：『写周报』"),
            (&reassign_run, "值班转派：『写周报』"),
        ] {
            let text: String = conn
                .query_row(
                    "SELECT m.text FROM message m JOIN run r ON r.message_id=m.id WHERE r.id=?1",
                    [run.as_str()],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(text.starts_with(prefix), "unexpected trigger text: {text}");
            assert!(
                text.contains(crate::goal_flow::HANDOFF_RULES),
                "missing handoff rules: {text}"
            );
            assert!(text.contains("复述自己理解的任务范围"));
            assert!(text.contains("过程中不另外向用户报进度"));
            assert!(text.contains("只回报交办人（用户直接点名的照旧）"));
        }
    }

    #[test]
    fn reassign_refusals() {
        let mut conn = db();
        open_goal(&conn);
        let s = status_of(run_status(&mut conn, NOW));
        let task = add_task(&conn, "干活", "pending", None);
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &task, "nobody", NOW + 1_000),
            "UNKNOWN_PARTNER",
            404,
        );
        let missing = Uuid::new_v4().to_string();
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &missing, "codex", NOW + 1_000),
            "NOT_FOUND",
            404,
        );

        add_run(&conn, "owner", "codex", "queued", "reply");
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &task, "codex", NOW + 1_000),
            "TARGET_BUSY",
            409,
        );
        hold(&conn, "gemini", NOW + 3_600_000, NOW);
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &task, "gemini", NOW + 1_000),
            "TARGET_LIMITED",
            409,
        );
        quota(&conn, "deepseek", 80, Some(NOW + 3_600_000), NOW);
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &task, "deepseek", NOW + 1_000),
            "TARGET_NO_QUOTA",
            409,
        );

        let a = action_of(do_reassign(
            &mut conn,
            &s.wake_id,
            &task,
            "claude",
            NOW + 1_000,
        ));
        assert_eq!(a.actions_left, 2);
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &task, "claude", NOW + 1_000),
            "ALREADY_OWNER",
            409,
        );
        let done = add_task(&conn, "完成了", "completed", Some("codex"));
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &done, "claude", NOW + 1_000),
            "TASK_DONE",
            409,
        );
        let review = add_task(&conn, "审核中", "in_progress", Some("codex"));
        conn.execute(
            "UPDATE task SET review_state='waiting', needs_review=1 WHERE id=?1",
            [&review],
        )
        .unwrap();
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &review, "claude", NOW + 1_000),
            "IN_REVIEW",
            409,
        );
    }

    #[test]
    fn reassign_refuses_while_old_run_is_running() {
        let mut conn = db();
        open_goal(&conn);
        hold(&conn, "codex", NOW + 3_600_000, NOW);
        let s = status_of(run_status(&mut conn, NOW));
        let task = add_task(&conn, "运行中", "in_progress", Some("codex"));
        let run = add_run(&conn, "owner", "codex", "running", "goal_task");
        conn.execute(
            "UPDATE task SET assign_run_id=?1 WHERE id=?2",
            params![run, task],
        )
        .unwrap();
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &task, "claude", NOW + 1_000),
            "TASK_RUNNING",
            409,
        );
    }

    #[test]
    fn reassign_refuses_without_goal_or_paused_autopilot_and_lists_nothing() {
        let mut conn = db();
        open_goal(&conn);
        let task = add_task(&conn, "整理周报", "pending", None);

        // 无目标标题（NULL 或只剩空白）：status 不列待办，转派被拒。
        conn.execute("UPDATE channel SET goal_title=NULL WHERE id=?1", [CH])
            .unwrap();
        let s = status_of(run_status(&mut conn, NOW));
        assert!(s.unclaimed.is_empty());
        assert!(s.stuck.is_empty());
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &task, "codex", NOW + 1_000),
            "NO_GOAL",
            409,
        );
        conn.execute("UPDATE channel SET goal_title='   ' WHERE id=?1", [CH])
            .unwrap();
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &task, "codex", NOW + 1_100),
            "NO_GOAL",
            409,
        );

        // 已暂停自动分配：同样不列、不转派。
        conn.execute(
            "UPDATE channel SET goal_title='本周目标', autopilot=0 WHERE id=?1",
            [CH],
        )
        .unwrap();
        let s2 = status_of(run_status(&mut conn, NOW + 2_000));
        assert!(s2.unclaimed.is_empty());
        assert!(s2.stuck.is_empty());
        assert_refused(
            do_reassign(&mut conn, &s2.wake_id, &task, "codex", NOW + 3_000),
            "AUTOPILOT_OFF",
            409,
        );

        // 拒绝零副作用：任务没动、没建 run、没写 duty_action、没算动作数。
        let (status, owner, assign_run): (String, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT status, owner_id, assign_run_id FROM task WHERE id=?1",
                [&task],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(status, "pending");
        assert_eq!(owner, None);
        assert_eq!(assign_run, None);
        let runs: i64 = conn
            .query_row("SELECT COUNT(*) FROM run", [], |r| r.get(0))
            .unwrap();
        assert_eq!(runs, 0);
        let actions: i64 = conn
            .query_row("SELECT COUNT(*) FROM duty_action", [], |r| r.get(0))
            .unwrap();
        assert_eq!(actions, 0);
        let used: i64 = conn
            .query_row(
                "SELECT actions FROM duty_wake WHERE id=?1",
                [&s2.wake_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(used, 0, "refusals must not consume action budget");

        // 开启后同一个 wake 就能转派成功（证明不是永远拒绝）。
        open_goal(&conn);
        let a = action_of(do_reassign(
            &mut conn,
            &s2.wake_id,
            &task,
            "codex",
            NOW + 4_000,
        ));
        assert_eq!(a.actions_left, 2);
    }

    #[test]
    fn reassign_refuses_after_owner_quota_recovers() {
        let mut conn = db();
        open_goal(&conn);
        let task = add_task(&conn, "写周报", "pending", None);
        let s = status_of(run_status(&mut conn, NOW));
        let a = action_of(do_reassign(
            &mut conn,
            &s.wake_id,
            &task,
            "codex",
            NOW + 1_000,
        ));
        assert_eq!(a.actions_left, 2);
        let old_run: String = conn
            .query_row(
                "SELECT assign_run_id FROM task WHERE id=?1",
                [&task],
                |r| r.get(0),
            )
            .unwrap();

        // codex 额度用完 → status 把任务列为卡住（owner_limited）。
        hold(&conn, "codex", NOW + 3_600_000, NOW + 1_000);
        let s2 = status_of(run_status(&mut conn, NOW + 2_000));
        let stuck = s2
            .stuck
            .iter()
            .find(|t| t.task_id == task)
            .expect("stuck task");
        assert_eq!(stuck.reason, "owner_limited");

        // 状态读取后原负责人额度恢复（hold 消失）：转派不再成立，拒绝且零副作用。
        conn.execute("DELETE FROM partner_limit WHERE partner_id='codex'", [])
            .unwrap();
        assert_refused(
            do_reassign(&mut conn, &s2.wake_id, &task, "claude", NOW + 3_000),
            "OWNER_NOT_LIMITED",
            409,
        );
        let (owner, assign_run): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT owner_id, assign_run_id FROM task WHERE id=?1",
                [&task],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(owner.as_deref(), Some("codex"));
        assert_eq!(assign_run.as_deref(), Some(old_run.as_str()));
        let (run_status, run_partner): (String, String) = conn
            .query_row(
                "SELECT status, partner_id FROM run WHERE id=?1",
                [&old_run],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(run_status, "queued");
        assert_eq!(run_partner, "codex");
        let reassigns: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM duty_action WHERE kind='reassign'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(reassigns, 1);
        let left: i64 = conn
            .query_row(
                "SELECT actions FROM duty_wake WHERE id=?1",
                [&s2.wake_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(left, 0);

        // 仍受限时同一个 wake 内可以转派成功。
        hold(&conn, "codex", NOW + 3_600_000, NOW + 3_000);
        let a = action_of(do_reassign(
            &mut conn,
            &s2.wake_id,
            &task,
            "claude",
            NOW + 4_000,
        ));
        assert_eq!(a.actions_left, 2);
        let owner: Option<String> = conn
            .query_row("SELECT owner_id FROM task WHERE id=?1", [&task], |r| r.get(0))
            .unwrap();
        assert_eq!(owner.as_deref(), Some("claude"));
        let old_status: String = conn
            .query_row("SELECT status FROM run WHERE id=?1", [&old_run], |r| r.get(0))
            .unwrap();
        assert_eq!(old_status, "interrupted");
    }

    #[test]
    fn notify_user_inserts_card_and_system_line() {
        let mut conn = db();
        let s = status_of(run_status(&mut conn, NOW));
        let a = action_of(do_notify(
            &mut conn,
            &s.wake_id,
            "记得看明天的会议",
            NOW + 1_000,
        ));
        assert_eq!(a.kind, "notify_user");
        assert_eq!(a.actions_left, 2);
        assert_eq!(a.summary, "值班：给你留了一张卡（记得看明天的会议）");
        assert_eq!(sys_line(&conn), a.summary);
        let (kind, body, state, partner): (Option<String>, String, String, String) = conn
            .query_row(
                "SELECT kind, body, state, partner_id FROM question
                 WHERE channel_id=?1 ORDER BY rowid DESC LIMIT 1",
                [CH],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert_eq!(kind.as_deref(), Some("duty_note"));
        assert_eq!(body, "记得看明天的会议");
        assert_eq!(state, "open");
        assert_eq!(partner, "claude");

        let s2 = status_of(run_status(&mut conn, NOW + 2_000));
        assert_refused(
            do_notify(&mut conn, &s2.wake_id, "   ", NOW + 2_000),
            "INVALID",
            400,
        );
        let long = "字".repeat(TEXT_MAX as usize + 1);
        assert_refused(
            do_notify(&mut conn, &s2.wake_id, &long, NOW + 2_000),
            "INVALID",
            400,
        );
    }

    #[test]
    fn wait_sets_and_consumes_next_wake_time() {
        let mut conn = db();
        let s = status_of(run_status(&mut conn, NOW));
        let until = NOW + 3_600_000;
        let a = action_of(do_wait(&mut conn, &s.wake_id, until, NOW + 1_000));
        assert_eq!(a.kind, "wait");
        assert_eq!(a.actions_left, 2);
        assert!(a.summary.starts_with("值班：下次叫醒定在"));
        assert_eq!(sys_line(&conn), a.summary);

        let t = triggers_of(run_triggers(&conn));
        assert_eq!(t.wait_until, Some(until));

        let next = status_of(run_status(&mut conn, NOW + 5_000));
        assert_eq!(next.wait_until, Some(until));
        let t = triggers_of(run_triggers(&conn));
        assert_eq!(t.wait_until, None);

        let s2 = status_of(run_status(&mut conn, NOW + 6_000));
        assert_refused(
            do_wait(&mut conn, &s2.wake_id, NOW + 6_000, NOW + 6_000),
            "INVALID",
            400,
        );
        assert_refused(
            do_wait(
                &mut conn,
                &s2.wake_id,
                NOW + 6_000 + MAX_WAIT_MS + 1,
                NOW + 6_000,
            ),
            "INVALID",
            400,
        );
    }

    #[test]
    fn report_sets_last_wake_result() {
        let mut conn = db();
        let s = status_of(run_status(&mut conn, NOW));
        let _ = action_of(do_wait(&mut conn, &s.wake_id, NOW + 60_000, NOW + 1_000));
        // S248 中10: an action already landed → `acted`; the closing report cannot rewrite it.
        let out = report_tx(
            &conn,
            &DutyReportReq {
                team_id: TEAM.into(),
                wake_id: s.wake_id.clone(),
                result: "timeout".into(),
            },
            NOW + 1_500,
        )
        .unwrap();
        match out {
            DutyOutcome::Report(r) => {
                assert_eq!(r.wake_id, s.wake_id);
                assert_eq!(r.result, "acted");
            }
            other => panic!("expected report, got {}", tag(&other)),
        }
        assert_refused(
            report_tx(
                &conn,
                &DutyReportReq {
                    team_id: TEAM.into(),
                    wake_id: s.wake_id.clone(),
                    result: "acted".into(),
                },
                NOW + 1_600,
            )
            .unwrap(),
            "ALREADY_REPORTED",
            409,
        );
        let next = status_of(run_status(&mut conn, NOW + 2_000));
        let last = next.last.expect("last");
        assert_eq!(last.wake_id, s.wake_id);
        assert_eq!(last.result, "acted");
        assert_eq!(last.actions.len(), 1);
        assert!(last.actions[0].starts_with("值班：下次叫醒定在"));

        assert_refused(
            report_tx(
                &conn,
                &DutyReportReq {
                    team_id: TEAM.into(),
                    wake_id: s.wake_id.clone(),
                    result: "bogus".into(),
                },
                NOW + 2_100,
            )
            .unwrap(),
            "INVALID",
            400,
        );
        assert_refused(
            report_tx(
                &conn,
                &DutyReportReq {
                    team_id: "lab".into(),
                    wake_id: s.wake_id.clone(),
                    result: "acted".into(),
                },
                NOW + 2_200,
            )
            .unwrap(),
            "FORBIDDEN",
            403,
        );
        assert_refused(
            report_tx(
                &conn,
                &DutyReportReq {
                    team_id: TEAM.into(),
                    wake_id: "missing-wake".into(),
                    result: "acted".into(),
                },
                NOW + 2_300,
            )
            .unwrap(),
            "FORBIDDEN",
            403,
        );
    }

    #[test]
    fn status_returns_and_only_consumes_the_events_it_delivered() {
        let mut conn = db();
        on_limit_hit_tx(&conn, CH, "claude", NOW).unwrap();
        on_limit_hit_tx(&conn, CH, "gemini", NOW + 1_000).unwrap();
        let s = status_of(run_status(&mut conn, NOW + 2_000));
        assert_eq!(s.events.len(), 2);
        assert!(s.events.iter().any(|e| e.partner_id.as_deref() == Some("claude")));
        assert!(s.events.iter().any(|e| e.partner_id.as_deref() == Some("gemini")));
        // Everything returned was consumed.
        let t = triggers_of(run_triggers(&conn));
        assert!(t.events.is_empty());
        // An event arriving after status was read stays pending for the next wake.
        on_limit_hit_tx(&conn, CH, "deepseek", NOW + 3_000).unwrap();
        let t = triggers_of(run_triggers(&conn));
        assert_eq!(t.events.len(), 1);
        assert_eq!(t.events[0].partner_id.as_deref(), Some("deepseek"));
    }

    #[test]
    fn wake_requires_reset_time_and_unchanged_limit_version() {
        let mut conn = db();
        hold(&conn, "claude", NOW + 60_000, NOW - 1_000);
        let s = status_of(run_status(&mut conn, NOW));
        // Before the reset time the explicit wake is refused and the hold stays in place.
        assert_refused(
            do_wake(&mut conn, &s.wake_id, "claude", None, NOW + 1_000),
            "TOO_EARLY",
            409,
        );
        assert_eq!(
            crate::partner_limit::hold_until_tx(&conn, "claude", NOW + 1_000).unwrap(),
            Some(NOW + 60_000)
        );
        // A new quota failure after this wake started bumps the hold version.
        conn.execute(
            "UPDATE partner_limit SET version=version+1, limited_until=?1, updated_at=?2
             WHERE partner_id='claude'",
            params![NOW + 120_000, NOW + 2_000],
        )
        .unwrap();
        assert_refused(
            do_wake(&mut conn, &s.wake_id, "claude", None, NOW + 60_000),
            "LIMIT_CHANGED",
            409,
        );
        assert!(
            crate::partner_limit::hold_until_tx(&conn, "claude", NOW + 60_000)
                .unwrap()
                .is_some()
        );
        // The next wake observes the new version and can release it at its reset time.
        let s2 = status_of(run_status(&mut conn, NOW + 3_000));
        let a = action_of(do_wake(
            &mut conn,
            &s2.wake_id,
            "claude",
            None,
            NOW + 120_000,
        ));
        assert_eq!(a.kind, "wake");
        assert!(
            crate::partner_limit::hold_until_tx(&conn, "claude", NOW + 120_000)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn ended_stale_or_expired_wakes_cannot_act_or_rewrite_results() {
        let mut conn = db();
        hold(&conn, "claude", NOW + 60_000, NOW - 1_000);
        let s = status_of(run_status(&mut conn, NOW));
        let reported = report_tx(
            &conn,
            &DutyReportReq {
                team_id: TEAM.into(),
                wake_id: s.wake_id.clone(),
                result: "none".into(),
            },
            NOW + 1_000,
        )
        .unwrap();
        match reported {
            DutyOutcome::Report(r) => assert_eq!(r.result, "none"),
            other => panic!("expected report, got {}", tag(&other)),
        }
        // Ended wake: no actions, no second report.
        assert_refused(
            do_wake(&mut conn, &s.wake_id, "claude", None, NOW + 60_000),
            "WAKE_ENDED",
            409,
        );
        assert_refused(
            report_tx(
                &conn,
                &DutyReportReq {
                    team_id: TEAM.into(),
                    wake_id: s.wake_id.clone(),
                    result: "failed".into(),
                },
                NOW + 1_100,
            )
            .unwrap(),
            "ALREADY_REPORTED",
            409,
        );
        // An open wake from an older round is stale once a new wake starts.
        let s2 = status_of(run_status(&mut conn, NOW + 2_000));
        let s3 = status_of(run_status(&mut conn, NOW + 3_000));
        assert_refused(
            report_tx(
                &conn,
                &DutyReportReq {
                    team_id: TEAM.into(),
                    wake_id: s2.wake_id.clone(),
                    result: "timeout".into(),
                },
                NOW + 3_100,
            )
            .unwrap(),
            "WAKE_STALE",
            409,
        );
        assert_refused(
            do_wake(&mut conn, &s2.wake_id, "claude", None, NOW + 60_000),
            "WAKE_STALE",
            409,
        );
        // Expired current wake: actions and reports are refused.
        assert_refused(
            do_wake(
                &mut conn,
                &s3.wake_id,
                "claude",
                None,
                NOW + 3_000 + WAKE_TTL_MS + 1,
            ),
            "WAKE_EXPIRED",
            409,
        );
        let s4 = status_of(run_status(&mut conn, NOW + 4_000));
        assert_refused(
            report_tx(
                &conn,
                &DutyReportReq {
                    team_id: TEAM.into(),
                    wake_id: s4.wake_id.clone(),
                    result: "timeout".into(),
                },
                NOW + 4_000 + WAKE_TTL_MS + 1,
            )
            .unwrap(),
            "WAKE_EXPIRED",
            409,
        );
    }

    #[test]
    fn recovery_closes_open_wakes_after_restart() {
        let mut conn = db();
        hold(&conn, "claude", NOW + 60_000, NOW - 1_000);
        let s = status_of(run_status(&mut conn, NOW));
        let _ = action_of(do_wake(&mut conn, &s.wake_id, "claude", None, NOW + 60_000));
        recover(&mut conn).unwrap();
        let (result, ended): (String, Option<i64>) = conn
            .query_row(
                "SELECT result, ended_at FROM duty_wake WHERE id=?1",
                [&s.wake_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        // The success path never sent an explicit report; recovery still closes it as acted.
        assert_eq!(result, "acted");
        assert!(ended.is_some());
        assert_refused(
            report_tx(
                &conn,
                &DutyReportReq {
                    team_id: TEAM.into(),
                    wake_id: s.wake_id.clone(),
                    result: "failed".into(),
                },
                NOW + 60_100,
            )
            .unwrap(),
            "ALREADY_REPORTED",
            409,
        );
        // A wake that had done nothing becomes failed after the restart.
        let s2 = status_of(run_status(&mut conn, NOW + 61_000));
        recover(&mut conn).unwrap();
        let (result, ended): (String, Option<i64>) = conn
            .query_row(
                "SELECT result, ended_at FROM duty_wake WHERE id=?1",
                [&s2.wake_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(result, "failed");
        assert!(ended.is_some());
    }

    #[test]
    fn daily_wake_limit_is_shared_by_the_whole_machine() {
        let mut conn = db();
        for i in 0..WAKES_PER_DAY {
            let out = run_status(&mut conn, NOW + i);
            assert!(matches!(out, DutyOutcome::Status(_)), "wake {i} refused");
        }
        // Another team cannot wake once the machine budget is spent.
        let out = {
            let tx = conn.transaction().unwrap();
            let out = status_tx(
                &tx,
                &DutyStatusReq {
                    team_id: "lab".into(),
                },
                NOW + 100,
            )
            .unwrap();
            tx.commit().unwrap();
            out
        };
        assert_refused(out, "DUTY_LIMIT", 429);
        // 24 hours later the budget is free again.
        let out = run_status(&mut conn, NOW + DAY_MS + 10_000);
        assert!(matches!(out, DutyOutcome::Status(_)));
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
    fn s402_reassign_refuses_daily_held_target_until_it_expires() {
        let mut conn = db();
        open_goal(&conn);
        let s = status_of(run_status(&mut conn, NOW));
        let task = add_task(&conn, "写周报", "pending", None);
        // 值到 NOW + 60 秒（在值班唤醒的 2 分钟时限内）。
        daily_hold(&conn, "codex", NOW + 60_000);

        // 目标被每日上限停住 → 与额度停用同样的拒绝，不转派。
        assert_refused(
            do_reassign(&mut conn, &s.wake_id, &task, "codex", NOW + 1_000),
            "TARGET_LIMITED",
            409,
        );
        let (status, owner, assign_run): (String, Option<String>, Option<String>) = conn
            .query_row(
                "SELECT status, owner_id, assign_run_id FROM task WHERE id=?1",
                [&task],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(status, "pending");
        assert!(owner.is_none());
        assert!(assign_run.is_none());
        let reassign_actions: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM duty_action WHERE kind='reassign'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(reassign_actions, 0);

        // 没被停的伙伴照常能转派。
        let a = action_of(do_reassign(
            &mut conn,
            &s.wake_id,
            &task,
            "claude",
            NOW + 2_000,
        ));
        assert_eq!(a.kind, "reassign");
        assert_eq!(a.summary, "值班：把『写周报』交给Claude");

        // until 到点就算放行（纯查询条件，没有定时器）→ 可以转给 codex。
        let task2 = add_task(&conn, "第二件", "pending", None);
        let a2 = action_of(do_reassign(
            &mut conn,
            &s.wake_id,
            &task2,
            "codex",
            NOW + 60_000,
        ));
        assert_eq!(a2.kind, "reassign");
        assert_eq!(a2.summary, "值班：把『第二件』交给Codex");
    }
}
