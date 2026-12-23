//! S223 D1: partner-to-partner dispatch (`send_message` backend).
//!
//! `POST /v1/internal/team/send` lets a partner, from one of its own running runs, post a
//! `kind='peer'` message into its team channel addressed to another active member (by display
//! name / nickname), to `all`, or to `auto` (the service picks a free partner inside the same
//! transaction). Every recipient gets a queued run and a `peer_dispatch` row; the chain of
//! partner turns is tracked in `peer_chain` and capped by §3 of research/partner-dispatch.md.
//!
//! Response contract (shared with the main-process broker, S224 D2):
//! - success: HTTP 200 `{queued:[{partnerId,name}], picked: null | {partnerId,name,quotaUsed,quotaFresh}}`
//! - refusal: HTTP 200 `{error, status, partners?}` with codes INVALID / FORBIDDEN /
//!   UNKNOWN_PARTNER / NO_FREE_PARTNER / CHAIN_LIMIT / RUN_LIMIT / RATE_LIMIT / DEPTH_LIMIT.
//!   (HTTP 200 because the local client drops the body of non-2xx responses, and the broker
//!   needs `partners` for UNKNOWN_PARTNER / NO_FREE_PARTNER.)
//!
//! `POST /v1/channels/{channel}/chains/{chain}/stop` voids the chain's queued runs, interrupts
//! its running runs and ends the chain.
//!
//! Also hooked from the other modules (same transaction as the state change):
//! `on_run_settled_tx` (auto-report / failure notice from `dispatch::update_tx`),
//! `on_run_stopped_tx` (user stopped the team), `on_recovered_run_tx` (startup recovery).

use std::collections::HashSet;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::activity;
use crate::commands::{self, Change};
use crate::db;
use crate::dispatch;
use crate::http::{App, Body, parse};
use crate::wire::{
    ActivityPhase, ChainActive, ChainActiveList, ChainStopped, PeerPartnerState, TeamSend,
    TeamSendPicked, TeamSendQueued, TeamSendResult,
};
use crate::{Error, Result};

mod mentions;
pub(crate) use mentions::on_reply_mentions;

/// §1.1: `message` 1..=4000 characters after trimming.
pub(crate) const MESSAGE_MAX_CHARS: usize = 4000;
/// §1.1: partner names / nicknames / "all" / "auto".
pub(crate) const PARTNER_NAME_MAX_CHARS: usize = 64;
/// Same id alphabet cross_team uses (ids are uuid-shaped or slugs; `-` `_` allowed).
pub(crate) const ID_MAX_LEN: usize = 64;
/// §3: all rate limits use a 10-minute sliding window on `created_at`.
pub(crate) const WINDOW_MS: i64 = 10 * 60 * 1000;
/// §3: same team (across its channels) / 10 minutes.
pub(crate) const MAX_TEAM_PER_WINDOW: i64 = 30;
/// §3: same ordered pair A→B / 10 minutes.
pub(crate) const MAX_PAIR_PER_WINDOW: i64 = 12;
/// §3: partner turns in one chain (the user message's runs + every dispatch + every report).
pub(crate) const MAX_CHAIN_ROUNDS: i64 = 12;
/// §3: send_message calls from one run.
pub(crate) const MAX_PER_RUN: i64 = 4;
/// §3: chain depth (A→B→C→D→E); a dispatch adds 1, a report adds 0.
pub(crate) const MAX_DEPTH: i64 = 4;
/// §1.1: a quota window counts as fresh when the report is at most 30 minutes old.
pub(crate) const QUOTA_FRESH_MS: i64 = 30 * 60 * 1000;
/// §1.1: `used_percent` must be strictly below this to count as sufficient.
pub(crate) const QUOTA_SUFFICIENT_USED: i64 = 70;
/// D2 request contract: `prefer` only with `to:"auto"`, at most 8 names.
pub(crate) const MAX_PREFER: usize = 8;
/// §3: system notice inserted when a chain hits the round limit.
pub(crate) const CHAIN_LIMIT_NOTICE: &str = "这串派工已经跑了 12 轮，先停下等你看";

pub(crate) fn is_valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= ID_MAX_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Housemates rooms use hm- plus a lowercase SHA-256 digest (67 bytes).
/// Do not widen the shape of arbitrary ids, run ids or partner ids.
pub(crate) fn is_channel_id(id: &str) -> bool {
    is_valid_id(id) || crate::housemates::import_id(id)
}

pub(crate) fn is_valid_name(s: &str) -> bool {
    let s = s.trim();
    !s.is_empty()
        && s.chars().count() <= PARTNER_NAME_MAX_CHARS
        && !s.chars().any(|c| c.is_control())
}

fn is_all(to: &str) -> bool {
    to.eq_ignore_ascii_case("all")
}

fn is_auto(to: &str) -> bool {
    to.eq_ignore_ascii_case("auto")
}

fn new_id() -> String {
    Uuid::new_v4().to_string()
}

// ---------------------------------------------------------------------------------------------
// HTTP handler + outcome mapping (D2 contract)
// ---------------------------------------------------------------------------------------------

/// Outcome of a validated send attempt. All variants are HTTP 200 JSON on the wire:
/// success `{queued, picked}` or refusal `{error, status, partners?}`.
pub(crate) enum SendOutcome {
    Done(TeamSendResult),
    Refused {
        code: &'static str,
        status: u16,
        partners: Option<Value>,
    },
}

impl SendOutcome {
    fn refused(code: &'static str, status: u16) -> Self {
        SendOutcome::Refused {
            code,
            status,
            partners: None,
        }
    }

    fn refused_with(code: &'static str, status: u16, partners: Value) -> Self {
        SendOutcome::Refused {
            code,
            status,
            partners: Some(partners),
        }
    }

    fn into_response(self) -> Response {
        match self {
            SendOutcome::Done(result) => {
                // `picked` must be present even when null (the broker checks `'picked' in record`),
                // so we build the object by hand instead of serializing TeamSendResult directly
                // (its Option field is skipped when None).
                let picked = match result.picked {
                    Some(p) => serde_json::to_value(&p).unwrap_or(Value::Null),
                    None => Value::Null,
                };
                let mut body = json!({ "queued": result.queued, "picked": picked });
                if let Some(until) = result.limited_until {
                    body["limitedUntil"] = json!(until);
                }
                (StatusCode::OK, Json(body)).into_response()
            }
            SendOutcome::Refused {
                code,
                status,
                partners,
            } => {
                let mut body = json!({ "error": code, "status": status });
                if let Some(p) = partners {
                    body["partners"] = p;
                }
                (StatusCode::OK, Json(body)).into_response()
            }
        }
    }
}

/// `POST /v1/internal/team/send` — internal, called by the main-process dispatch broker.
pub(crate) async fn send_http(State(app): State<App>, body: Body<TeamSend>) -> Response {
    let input = match parse(body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    let outcome = app
        .db
        .mutate(move |db| {
            let now = dispatch::now(db)?;
            let tx = db.transaction()?;
            let outcome = send(&tx, &input, now)?;
            tx.commit()?;
            Ok(outcome)
        })
        .await;
    match outcome {
        Ok(o) => o.into_response(),
        Err(e) => e.into_response(),
    }
}

/// `POST /v1/channels/{channel}/chains/{chain}/stop` — desktop route.
pub(crate) async fn stop_chain_http(
    State(app): State<App>,
    Path((channel_id, chain_id)): Path<(String, String)>,
) -> Result<Json<ChainStopped>> {
    if !is_channel_id(&channel_id) || !is_valid_id(&chain_id) {
        return Err(Error::Invalid);
    }
    app.db
        .mutate(move |db| {
            let now = dispatch::now(db)?;
            let tx = db.transaction()?;
            let result = stop_chain(&tx, &channel_id, &chain_id, now)?;
            tx.commit()?;
            Ok(result)
        })
        .await
        .map(Json)
}

/// `GET /v1/channels/{channel}/chains/active` — desktop route, same group as chain stop.
pub(crate) async fn active_chains_http(
    State(app): State<App>,
    Path(channel_id): Path<String>,
) -> Result<Json<ChainActiveList>> {
    if !is_channel_id(&channel_id) {
        return Err(Error::Invalid);
    }
    app.db
        .call(move |db| {
            let chains = active_chains(db, &channel_id)?;
            Ok(ChainActiveList { chains })
        })
        .await
        .map(Json)
}

/// S228: still-open dispatch chains of a team channel, oldest first.
pub(crate) fn active_chains(db: &Connection, channel_id: &str) -> Result<Vec<ChainActive>> {
    let is_team = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM channel WHERE id=?1 AND kind='team')",
        [channel_id],
        |r| r.get::<_, i64>(0),
    )? != 0;
    if !is_team {
        return Err(Error::Missing);
    }
    let rows: Vec<(String, i64, i64)> = db
        .prepare(
            "SELECT id, rounds, created_at FROM peer_chain
             WHERE channel_id=?1 AND ended_at IS NULL
               AND id IN (SELECT r.chain_id FROM run r JOIN message m ON m.id=r.message_id
                          WHERE m.channel_id=?1 AND r.status IN ('queued','running'))
             ORDER BY created_at ASC, id ASC",
        )?
        .query_map([channel_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows
        .into_iter()
        .map(|(chain_id, rounds, started_at)| ChainActive {
            chain_id,
            rounds,
            max_rounds: MAX_CHAIN_ROUNDS,
            started_at,
        })
        .collect())
}

// ---------------------------------------------------------------------------------------------
// The internal send (§1.1)
// ---------------------------------------------------------------------------------------------

/// Resolved active member of a team.
#[derive(Clone)]
pub(crate) struct Member {
    pub(crate) id: String,
    /// Team display name: nickname → partner name → id (same order as team_partner_name).
    pub(crate) display: String,
    /// Lower-cased trimmed keys the member answers to: its name and its nickname.
    pub(crate) keys: Vec<String>,
}

pub(crate) fn team_members(tx: &Connection, team_id: &str) -> Result<Vec<Member>> {
    let rows: Vec<(String, String, String)> = tx
        .prepare(
            "SELECT am.partner_id, p.name, COALESCE(m.nickname,'')
             FROM active_member am
             JOIN partner p ON p.id = am.partner_id
             LEFT JOIN membership m ON m.team_id = am.team_id AND m.partner_id = am.partner_id
             WHERE am.team_id = ?1
             ORDER BY am.partner_id",
        )?
        .query_map([team_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows
        .into_iter()
        .map(|(id, name, nickname)| {
            let name_t = name.trim().to_lowercase();
            let nick_t = nickname.trim().to_lowercase();
            let display = if !nickname.trim().is_empty() {
                nickname.trim().to_owned()
            } else if !name.trim().is_empty() {
                name.trim().to_owned()
            } else {
                id.clone()
            };
            let mut keys = Vec::new();
            if !name_t.is_empty() {
                keys.push(name_t);
            }
            if !nick_t.is_empty() && !keys.contains(&nick_t) {
                keys.push(nick_t);
            }
            Member { id, display, keys }
        })
        .collect())
}

pub(crate) fn member_matches(m: &Member, key: &str) -> bool {
    m.keys.iter().any(|k| k == key)
}

/// Shared sender check for the peer routes (`/v1/internal/team/send`, `/team/tasks`):
/// the run must exist, be `running`, belong to `partner_id` on `channel_id`; the channel must be
/// a team channel and the partner must be an active member of that team.
/// `Ok(None)` → FORBIDDEN; `Ok(Some(team_id))` → allowed.
pub(crate) fn verify_sender_tx(
    tx: &Connection,
    run_id: &str,
    channel_id: &str,
    partner_id: &str,
) -> Result<Option<String>> {
    let run: Option<(String, String, String)> = tx
        .query_row(
            "SELECT r.partner_id, m.channel_id, r.status
             FROM run r JOIN message m ON m.id = r.message_id WHERE r.id = ?1",
            [run_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((run_partner_id, run_channel_id, run_status)) = run else {
        return Ok(None);
    };
    if run_partner_id != partner_id || run_channel_id != channel_id || run_status != "running" {
        return Ok(None);
    }
    let team_id: Option<String> = tx
        .query_row(
            "SELECT t.id FROM channel c JOIN team t ON t.id = c.team_id
             WHERE c.id = ?1 AND c.kind = 'team' AND t.archived=0",
            [channel_id],
            |r| r.get(0),
        )
        .optional()?;
    let Some(team_id) = team_id else {
        return Ok(None);
    };
    let sender_active = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM active_member WHERE team_id=?1 AND partner_id=?2)",
        params![team_id, partner_id],
        |r| r.get::<_, i64>(0),
    )? != 0;
    if !sender_active {
        return Ok(None);
    }
    Ok(Some(team_id))
}

/// Partners in this chain who are already waiting for a report: dispatchers whose dispatch run
/// in the chain is still queued/running (§1.1 rule 1 — excluded from `to:"auto"`).
fn chain_waiting_members(tx: &Connection, chain_id: &str) -> Result<HashSet<String>> {
    let mut stmt = tx.prepare(
        "SELECT DISTINCT d.from_partner_id FROM peer_dispatch d
         JOIN run r ON r.id = d.run_id
         WHERE d.chain_id = ?1 AND d.kind = 'dispatch' AND r.status IN ('queued', 'running')",
    )?;
    let rows = stmt.query_map([chain_id], |r| r.get::<_, String>(0))?;
    let mut out = HashSet::new();
    for row in rows {
        out.insert(row?);
    }
    Ok(out)
}

pub(crate) struct QuotaState {
    pub(crate) used: Option<i64>,
    pub(crate) fresh: bool,
    pub(crate) sufficient: bool,
    /// Has a quota window, but its newest observation is stale (or in the future):
    /// ranks after fresh sufficient partners and is only a last resort, never "sufficient".
    pub(crate) uncertain: bool,
    pub(crate) remaining: i64,
}

/// S286: partners whose quota comes from subscription windows. Only these built-in ids can
/// report quota (`quota::replace` accepts exactly `claude`, `codex`, `gemini` — the quota
/// source setting). ACP has no quota reader yet. Treat it as unknown, never
/// as an unlimited metered API. Its actual billing depends on the CLI login.
pub(crate) fn is_subscription_partner(partner_id: &str) -> bool {
    matches!(partner_id, "claude" | "codex" | "gemini")
        || crate::partners::acp_name(partner_id).is_some()
}

/// §1.1 quota rule for `to:"auto"`:
/// - API partner with no quota reporting (`deepseek`, `custom-*`) → sufficient (used = None)
/// - subscription partner (`claude`/`codex`/`gemini`) that never reported any quota → uncertain:
///   never "sufficient", only a last-resort fallback after fresh sufficient partners
/// - subscription partner whose recorded windows have all passed `resets` (resets <= now)
///   → the quota just reset, so treat as sufficient (used = None)
/// - otherwise max used% over the current windows; fresh = newest observation ≤ 30 min old;
///   sufficient = fresh && used < 70; !fresh → uncertain.
pub(crate) fn quota_state(tx: &Connection, partner_id: &str, now: i64) -> Result<QuotaState> {
    let (count, used, observed): (i64, Option<i64>, Option<i64>) = tx.query_row(
        "SELECT COUNT(*), MAX(used), MAX(observed) FROM temp.quota_window
         WHERE partner=?1 AND (resets IS NULL OR resets > ?2)",
        params![partner_id, now],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if count == 0 {
        let unknown = QuotaState {
            used: None,
            fresh: false,
            sufficient: false,
            uncertain: true,
            remaining: 100,
        };
        if !is_subscription_partner(partner_id) {
            return Ok(QuotaState {
                sufficient: true,
                uncertain: false,
                ..unknown
            });
        }
        let recorded: i64 = tx.query_row(
            "SELECT COUNT(*) FROM temp.quota_window WHERE partner=?1",
            [partner_id],
            |r| r.get(0),
        )?;
        if recorded > 0 {
            // Every recorded window has resets <= now: the quota just reset.
            return Ok(QuotaState {
                sufficient: true,
                uncertain: false,
                ..unknown
            });
        }
        return Ok(unknown);
    }
    let used = used.unwrap_or(0);
    let observed = observed.unwrap_or(0);
    let fresh = observed <= now + 60_000 && now - observed <= QUOTA_FRESH_MS;
    let sufficient = fresh && used < QUOTA_SUFFICIENT_USED;
    Ok(QuotaState {
        used: Some(used),
        fresh,
        sufficient,
        uncertain: !fresh,
        remaining: (100 - used).max(0),
    })
}

/// (busy, queued) for this partner's lane in this channel: busy = any running or queued run.
pub(crate) fn lane_busy(
    tx: &Connection,
    channel_id: &str,
    partner_id: &str,
) -> Result<(bool, i64)> {
    let queued: i64 = tx.query_row(
        "SELECT COUNT(*) FROM run r JOIN message m ON m.id = r.message_id
         WHERE m.channel_id=?1 AND r.partner_id=?2 AND r.status='queued'",
        params![channel_id, partner_id],
        |r| r.get(0),
    )?;
    let running: i64 = tx.query_row(
        "SELECT COUNT(*) FROM run r JOIN message m ON m.id = r.message_id
         WHERE m.channel_id=?1 AND r.partner_id=?2 AND r.status='running'",
        params![channel_id, partner_id],
        |r| r.get(0),
    )?;
    Ok((running > 0 || queued > 0, queued))
}

/// §1.1 tie break: "挑最久没被派工的" → max created_at of peer_dispatch rows addressed to it
/// (0 = never).
pub(crate) fn last_dispatched_at(tx: &Connection, partner_id: &str) -> Result<i64> {
    let v: Option<i64> = tx.query_row(
        "SELECT MAX(created_at) FROM peer_dispatch WHERE to_partner_id=?",
        [partner_id],
        |r| r.get(0),
    )?;
    Ok(v.unwrap_or(0))
}

/// Validates the request and performs the whole send inside the caller's transaction.
///
/// Refusal classes (all `Ok(SendOutcome::Refused)` → HTTP 200 `{error, status, partners?}`):
/// - INVALID: malformed request
/// - FORBIDDEN: unknown run / run not running / run not this partner+channel / not a team
///   channel / sender not an active member (design §5「身份核对」)
/// - UNKNOWN_PARTNER (partners = available names): `to` unknown or ambiguous
/// - NO_FREE_PARTNER (partners = per-candidate state): `auto` found nobody free & sufficient
/// - RUN_LIMIT / RATE_LIMIT / DEPTH_LIMIT / CHAIN_LIMIT: §3 limits (nothing else is written;
///   CHAIN_LIMIT additionally inserts the system notice and ends the chain)
pub(crate) fn send(tx: &Transaction<'_>, input: &TeamSend, now: i64) -> Result<SendOutcome> {
    // ---- request shape ----
    if !is_valid_id(&input.run_id)
        || !is_channel_id(&input.channel_id)
        || !is_valid_id(&input.partner_id)
    {
        return Ok(SendOutcome::refused("INVALID", 400));
    }
    let text = input.message.trim();
    if text.is_empty() || text.chars().count() > MESSAGE_MAX_CHARS {
        return Ok(SendOutcome::refused("INVALID", 400));
    }
    if !is_valid_name(&input.to) {
        return Ok(SendOutcome::refused("INVALID", 400));
    }
    let to_key = input.to.trim().to_lowercase();
    let to_all = is_all(&to_key);
    let to_auto = is_auto(&to_key);
    let prefer: Vec<String> = match &input.prefer {
        None => Vec::new(),
        Some(list) => {
            if list.len() > MAX_PREFER || (!list.is_empty() && !to_auto) {
                return Ok(SendOutcome::refused("INVALID", 400));
            }
            let mut out = Vec::with_capacity(list.len());
            for n in list {
                if !is_valid_name(n) {
                    return Ok(SendOutcome::refused("INVALID", 400));
                }
                out.push(n.trim().to_lowercase());
            }
            out
        }
    };

    let target = if to_all {
        Target::All
    } else if to_auto {
        Target::Auto(prefer)
    } else {
        Target::Named(to_key)
    };
    deliver(
        tx,
        &input.run_id,
        &input.channel_id,
        &input.partner_id,
        text,
        target,
        now,
    )
}

enum Target<'a> {
    Named(String),
    All,
    Auto(Vec<String>),
    Mentions { reply_id: &'a str },
}

// Every path shares sender authorization, rate limits, chain accounting and the run queue.
fn deliver(
    tx: &Transaction<'_>,
    run_id: &str,
    channel_id: &str,
    partner_id: &str,
    text: &str,
    target: Target<'_>,
    now: i64,
) -> Result<SendOutcome> {
    // A late call can race the stop that just interrupted its own sender.
    // Match the full identity before disclosing the chain's terminal state.
    if tx
        .prepare(
            "SELECT 1 FROM run r JOIN message m ON m.id=r.message_id
        JOIN live_channel c ON c.id=m.channel_id AND c.kind='team'
        JOIN active_member a ON a.team_id=c.team_id AND a.partner_id=r.partner_id
        JOIN peer_chain p ON p.id=r.chain_id AND p.channel_id=m.channel_id
        WHERE r.id=? AND m.channel_id=? AND r.partner_id=? AND r.status IN ('running','interrupted')
        AND p.end_reason='stopped' AND p.ended_at IS NOT NULL",
        )?
        .exists(params![run_id, channel_id, partner_id])?
    {
        return Ok(SendOutcome::refused("CHAIN_STOPPED", 409));
    }
    // ---- the run must exist, be running, and belong to this partner on this channel;
    // ---- source: a team channel, sender an active member of that team ----
    let Some(team_id) = verify_sender_tx(tx, run_id, channel_id, partner_id)? else {
        return Ok(SendOutcome::refused("FORBIDDEN", 403));
    };

    // ---- §3 limits that do not depend on the recipients ----
    let from_this_run: i64 = tx.query_row(
        "SELECT COUNT(*) FROM peer_send WHERE run_id=?",
        [run_id],
        |r| r.get(0),
    )?;
    if from_this_run >= MAX_PER_RUN {
        return Ok(SendOutcome::refused("RUN_LIMIT", 409));
    }
    let team_recent: i64 = tx.query_row(
        "SELECT COUNT(*) FROM message m JOIN channel c ON c.id = m.channel_id
         WHERE c.team_id=?1 AND m.created_at > ?2 AND (m.kind='peer'
            OR (m.peer_chain_id IS NOT NULL AND EXISTS(
                SELECT 1 FROM peer_dispatch d WHERE d.message_id=m.id AND d.kind='dispatch')))",
        params![team_id, now - WINDOW_MS],
        |r| r.get(0),
    )?;
    if team_recent >= MAX_TEAM_PER_WINDOW {
        return Ok(SendOutcome::refused("RATE_LIMIT", 429));
    }
    let parent_depth: i64 = tx
        .query_row(
            "SELECT depth FROM peer_dispatch WHERE run_id=?",
            [run_id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0);
    let new_depth = parent_depth + 1;
    if new_depth > MAX_DEPTH {
        return Ok(SendOutcome::refused("DEPTH_LIMIT", 409));
    }
    let chain_id = match ensure_chain_for_run_tx(tx, run_id, channel_id, now) {
        Err(Error::LoopLimit) => return Ok(SendOutcome::refused("CHAIN_LIMIT", 409)),
        result => result?,
    };
    let chain: Option<(i64, Option<i64>, Option<String>)> = tx
        .query_row(
            "SELECT rounds, ended_at, end_reason FROM peer_chain WHERE id=?",
            [&chain_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((chain_rounds, chain_ended, chain_end_reason)) = chain else {
        return Err(Error::Storage);
    };
    if chain_ended.is_some() {
        // A stopped chain: no new turn. A limit-ended chain: same stable code, no new notice.
        return Ok(if chain_end_reason.as_deref() == Some("limit") {
            SendOutcome::refused("CHAIN_LIMIT", 409)
        } else {
            SendOutcome::refused("CHAIN_STOPPED", 409)
        });
    }

    // ---- resolve `to` ----
    let members = team_members(tx, &team_id)?;
    let others: Vec<&Member> = members.iter().filter(|m| m.id != partner_id).collect();
    let available: Vec<String> = others.iter().map(|m| m.display.clone()).collect();
    // S228 §1.1: partners already waiting for a report in this chain are excluded from auto.
    let waiting = chain_waiting_members(tx, &chain_id)?;

    let recipients: Vec<Member>;
    let mut picked: Option<TeamSendPicked> = None;

    if let Target::Mentions { .. } = &target {
        recipients = mentions::recipients(tx, run_id, partner_id, text, &members, &waiting)?;
        if recipients.is_empty() {
            return Ok(SendOutcome::refused("UNKNOWN_PARTNER", 404));
        }
    } else if matches!(target, Target::All) {
        recipients = others.iter().map(|m| (*m).clone()).collect();
    } else if let Target::Auto(prefer) = &target {
        let candidates: Vec<&Member> = if prefer.is_empty() {
            others.clone()
        } else {
            others
                .iter()
                .copied()
                .filter(|m| prefer.iter().any(|k| member_matches(m, k)))
                .collect()
        };
        let mut states: Vec<PeerPartnerState> = Vec::with_capacity(candidates.len());
        // (member, remaining quota, last dispatched at, quota used, fresh)
        let mut pool: Vec<(Member, i64, i64, Option<i64>, bool)> = Vec::new();
        let mut fallback: Vec<(Member, i64, i64, Option<i64>, bool)> = Vec::new();
        for m in &candidates {
            let (busy, _queued) = lane_busy(tx, channel_id, &m.id)?;
            let q = quota_state(tx, &m.id, now)?;
            states.push(PeerPartnerState {
                name: m.display.clone(),
                busy,
                // D2 contract: quotaUsed is always a number (0 when there is no quota window).
                quota_used: q.used.unwrap_or(0),
                quota_fresh: q.fresh,
            });
            // S228 part 2/4: skip partners under a quota hold or already waiting for a report
            // in this chain. `hold_until_tx` covers the reset time + grace window.
            let limited = crate::partner_limit::hold_until_tx(tx, &m.id, now)?.is_some();
            // S402: skip partners the desktop put on today's daily-limit hold. `is_held_tx`
            // already ignores holds whose `until` has passed, so no timer is involved.
            let daily_held = crate::daily_hold::is_held_tx(tx, &m.id, now)?;
            let waiting_report = waiting.contains(&m.id);
            let unavailable = limited || daily_held || waiting_report;
            if !busy && !unavailable && q.sufficient {
                let last = last_dispatched_at(tx, &m.id)?;
                pool.push(((*m).clone(), q.remaining, last, q.used, q.fresh));
            } else if !busy && !unavailable && q.uncertain {
                // Stale quota numbers rank behind every fresh sufficient partner and are
                // used only when no fresh candidate exists.
                let last = last_dispatched_at(tx, &m.id)?;
                fallback.push(((*m).clone(), q.remaining, last, q.used, q.fresh));
            }
        }
        if pool.is_empty() {
            pool = fallback;
        }
        if pool.is_empty() {
            return Ok(SendOutcome::refused_with(
                "NO_FREE_PARTNER",
                409,
                json!(states),
            ));
        }
        // Most remaining quota first; tie → longest not dispatched; tie → member id.
        pool.sort_by(|a, b| {
            b.1.cmp(&a.1)
                .then_with(|| a.2.cmp(&b.2))
                .then_with(|| a.0.id.cmp(&b.0.id))
        });
        let best = pool.remove(0);
        picked = Some(TeamSendPicked {
            partner_id: best.0.id.clone(),
            name: best.0.display.clone(),
            // API partners have no quota window: emit 0 + fresh=false (broker renders the
            // "may not be the latest" hint; there is no "no quota" wording on the D2 side).
            quota_used: best.3.unwrap_or(0),
            quota_fresh: best.4,
        });
        recipients = vec![best.0];
    } else {
        // By active member name or nickname (exact after trimming, case-insensitive).
        let Target::Named(to_key) = &target else {
            return Err(Error::Invalid);
        };
        let hits: Vec<&Member> = members
            .iter()
            .filter(|m| member_matches(m, to_key))
            .collect();
        if hits.len() == 1 && hits[0].id == partner_id {
            // Sending to oneself is not allowed (D2 has no SAME_PARTNER code; INVALID).
            return Ok(SendOutcome::refused("INVALID", 400));
        }
        let hits: Vec<&Member> = hits.into_iter().filter(|m| m.id != partner_id).collect();
        if hits.len() != 1 {
            return Ok(SendOutcome::refused_with(
                "UNKNOWN_PARTNER",
                404,
                json!(available),
            ));
        }
        recipients = vec![hits[0].clone()];
    }

    // S228: named (or `all`) recipients under a quota hold still queue; report the hold time.
    let mut limited_until: Option<i64> = None;
    for r in &recipients {
        if let Some(until) = crate::partner_limit::hold_until_tx(tx, &r.id, now)? {
            limited_until = Some(limited_until.map_or(until, |prev: i64| prev.max(until)));
        }
    }

    // ---- §3 pair rate limit (per recipient A→B) ----
    for r in &recipients {
        let pair_recent: i64 = tx.query_row(
            "SELECT COUNT(*) FROM peer_usage
             WHERE from_partner_id=?1 AND to_partner_id=?2 AND created_at > ?3",
            params![partner_id, r.id, now - WINDOW_MS],
            |r| r.get(0),
        )?;
        if pair_recent >= MAX_PAIR_PER_WINDOW {
            return Ok(SendOutcome::refused("RATE_LIMIT", 429));
        }
    }

    // ---- §3 chain round limit (inserts the notice, ends the chain, writes nothing else) ----
    let rounds_added = recipients.len() as i64;
    if rounds_added > 0 && chain_rounds + rounds_added > MAX_CHAIN_ROUNDS {
        insert_system_notice_tx(
            tx,
            channel_id,
            CHAIN_LIMIT_NOTICE,
            None,
            Some(&chain_id),
            now,
        )?;
        end_chain_tx(tx, &chain_id, "limit", now)?;
        return Ok(SendOutcome::refused("CHAIN_LIMIT", 409));
    }

    // ---- write: peer message + recipient runs + peer_dispatch rows + peer_send ----
    let message_id = if let Target::Mentions { reply_id } = &target {
        // The message was just appended by dispatch::update in this same transaction.
        // A multi-mention is never labelled "all"; the complete list lives in peer_dispatch.
        let to = (recipients.len() == 1).then(|| recipients[0].id.as_str());
        if tx.execute(
            "UPDATE message SET peer_chain_id=?1,peer_to=?2
             WHERE id=?3 AND channel_id=?4 AND author_id=?5 AND kind='text' AND interrupted=0",
            params![chain_id, to, reply_id, channel_id, partner_id],
        )? != 1
        {
            return Err(Error::Revision);
        }
        (*reply_id).to_owned()
    } else {
        let peer_to_col = if matches!(target, Target::All) {
            db::PEER_ALL.to_owned()
        } else {
            recipients.first().map(|m| m.id.clone()).unwrap_or_default()
        };
        let message_id = new_id();
        Change::Message(channel_id, &message_id).append(tx, now, None)?;
        let inserted = tx.execute(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,
                                 device_id,text,created_at,kind,peer_to,peer_chain_id)
             SELECT ?1,c.id,c.channel_seq,?2,p.id,p.name,p.avatar,'desktop',?3,?4,'peer',?5,?6
             FROM channel c, partner p WHERE c.id=?7 AND p.id=?8",
            params![
                message_id,
                message_id,
                text,
                now,
                peer_to_col,
                chain_id,
                channel_id,
                partner_id
            ],
        )?;
        if inserted != 1 {
            return Err(Error::Invalid);
        }
        message_id
    };
    tx.execute(
        "INSERT INTO peer_send(run_id,message_id,created_at) VALUES(?1,?2,?3)",
        params![run_id, message_id, now],
    )?;
    let mut queued: Vec<TeamSendQueued> = Vec::with_capacity(recipients.len());
    for r in &recipients {
        let run_id = activity::enqueue(tx, channel_id, &message_id, &r.id, now)?;
        tx.execute(
            "UPDATE run SET chain_id=?1 WHERE id=?2",
            params![chain_id, run_id],
        )?;
        tx.execute(
            "INSERT INTO peer_dispatch(run_id,message_id,from_partner_id,to_partner_id,chain_id,
                                       depth,kind,created_at)
             VALUES(?1,?2,?3,?4,?5,?6,'dispatch',?7)",
            params![
                run_id, message_id, partner_id, r.id, chain_id, new_depth, now
            ],
        )?;
        queued.push(TeamSendQueued {
            partner_id: r.id.clone(),
            name: r.display.clone(),
        });
    }
    if rounds_added > 0 {
        tx.execute(
            "UPDATE peer_chain SET rounds=rounds+?1, updated_at=?2 WHERE id=?3",
            params![rounds_added, now, chain_id],
        )?;
    }
    Ok(SendOutcome::Done(TeamSendResult {
        queued,
        picked,
        limited_until,
    }))
}

// ---------------------------------------------------------------------------------------------
// Chains
// ---------------------------------------------------------------------------------------------

/// Opens a new chain for a freshly routed team-channel message (user send, cron delivery,
/// cross-team wake). The runs created for the message become the chain's first rounds.
/// Non-team channels and messages without runs are left alone (`Ok(None)`).
pub(crate) fn open_chain_for_message_tx(
    tx: &Transaction<'_>,
    channel_id: &str,
    message_id: &str,
    now: i64,
) -> Result<Option<String>> {
    open_chain_with_prior_rounds_tx(tx, channel_id, message_id, now, 0)
}

/// Cross-team wakes have independent stop controls, but inherit the sender's spent rounds.
pub(crate) fn open_chain_with_prior_rounds_tx(
    tx: &Transaction<'_>,
    channel_id: &str,
    message_id: &str,
    now: i64,
    prior_rounds: i64,
) -> Result<Option<String>> {
    let kind: Option<String> = tx
        .query_row("SELECT kind FROM channel WHERE id=?", [channel_id], |r| {
            r.get(0)
        })
        .optional()?;
    if kind.as_deref() != Some("team") {
        return Ok(None);
    }
    let pending: i64 = tx.query_row(
        "SELECT COUNT(*) FROM run WHERE message_id=? AND chain_id IS NULL",
        [message_id],
        |r| r.get(0),
    )?;
    if pending == 0 {
        return Ok(None);
    }
    if !(0..=MAX_CHAIN_ROUNDS - pending).contains(&prior_rounds) {
        return Err(Error::LoopLimit);
    }
    let chain_id = new_id();
    tx.execute(
        "INSERT INTO peer_chain(id,channel_id,rounds,created_at,updated_at) VALUES(?1,?2,?3,?4,?4)",
        params![chain_id, channel_id, prior_rounds + pending, now],
    )?;
    tx.execute(
        "UPDATE run SET chain_id=?1 WHERE message_id=?2 AND chain_id IS NULL",
        params![chain_id, message_id],
    )?;
    Ok(Some(chain_id))
}

/// Returns the run's chain id, opening a chain for its message lazily when the run predates
/// S223 (or was created by something that did not open one).
fn ensure_chain_for_run_tx(
    tx: &Transaction<'_>,
    run_id: &str,
    channel_id: &str,
    now: i64,
) -> Result<String> {
    let (existing, message_id): (Option<String>, String) = tx.query_row(
        "SELECT chain_id,message_id FROM run WHERE id=?",
        [run_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if let Some(chain_id) = existing {
        return Ok(chain_id);
    }
    // Legacy runs without a chain must pass the same initial budget check.
    open_chain_for_message_tx(tx, channel_id, &message_id, now)?.ok_or(Error::Storage)
}

/// Ends a chain with a stable reason ('limit' | 'stopped').
fn end_chain_tx(tx: &Transaction<'_>, chain_id: &str, reason: &str, now: i64) -> Result<()> {
    tx.execute(
        "UPDATE peer_chain SET ended_at=?1, end_reason=?2, updated_at=?1
         WHERE id=?3 AND ended_at IS NULL",
        params![now, reason, chain_id],
    )?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Stop chain (§6)
// ---------------------------------------------------------------------------------------------

/// Voids the chain's queued runs, interrupts its running runs (notice only, no wake), ends
/// the chain. Idempotent: calling again on an ended chain returns 0/0.
pub(crate) fn stop_chain(
    tx: &Transaction<'_>,
    channel_id: &str,
    chain_id: &str,
    now: i64,
) -> Result<ChainStopped> {
    let is_team = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM channel WHERE id=?1 AND kind='team')",
        [channel_id],
        |r| r.get::<_, i64>(0),
    )? != 0;
    if !is_team {
        return Err(Error::Missing);
    }
    let exists = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM peer_chain WHERE id=?1 AND channel_id=?2)",
        params![chain_id, channel_id],
        |r| r.get::<_, i64>(0),
    )? != 0;
    if !exists {
        return Err(Error::Missing);
    }
    let running: Vec<(String, String)> = tx
        .prepare(
            "SELECT r.id, r.partner_id FROM run r JOIN message m ON m.id = r.message_id
             WHERE r.chain_id=?1 AND m.channel_id=?2 AND r.status='running'",
        )?
        .query_map(params![chain_id, channel_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let queued: Vec<(String, String, String)> = tx
        .prepare(&format!(
            "SELECT r.id, m.id, r.partner_id FROM run r JOIN message m ON m.id = r.message_id
             WHERE r.chain_id=?1 AND m.channel_id=?2 AND r.status='queued' ORDER BY {}",
            activity::QUEUE_ORDER
        ))?
        .query_map(params![chain_id, channel_id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let voided = crate::dispatch::cancel_queued(
        tx,
        queued
            .into_iter()
            .map(|(run, message, partner)| crate::dispatch::QueuedStop {
                run,
                message,
                channel: channel_id.to_owned(),
                partner,
                reason: activity::CHAIN,
                notice: "用户已停止这条派工链",
            })
            .collect(),
        now,
    )?;
    for (run_id, partner) in &running {
        let last = activity::lane(tx, channel_id, partner)?;
        activity::stop_running(tx, last, run_id, activity::CHAIN, now)?;
        // §2 point 3: user-initiated stop → notice only, do not wake the dispatcher.
        on_run_stopped_tx(tx, channel_id, run_id, partner, "这条派工链被停了", now)?;
        crate::goal_flow::on_run_settled_tx(
            tx,
            run_id,
            &ActivityPhase::Interrupted,
            channel_id,
            partner,
            "",
            true,
            now,
        )?;
    }
    end_chain_tx(tx, chain_id, "stopped", now)?;
    Ok(ChainStopped {
        chain_id: chain_id.to_owned(),
        interrupted: running.len() as i64,
        voided,
    })
}

// ---------------------------------------------------------------------------------------------
// Auto report / failure notice hooks (§2)
// ---------------------------------------------------------------------------------------------

pub(crate) fn partner_display(tx: &Connection, channel_id: &str, partner_id: &str) -> String {
    tx.query_row(
        "SELECT team_id FROM channel WHERE id=?",
        [channel_id],
        |r| r.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
    .and_then(|team_id| commands::team_partner_name(tx, &team_id, partner_id).ok())
    .unwrap_or_else(|| partner_id.to_owned())
}

/// Inserts a `kind='system'` notice into the channel. Returns the message id.
pub(crate) fn insert_system_notice_tx(
    tx: &Transaction<'_>,
    channel_id: &str,
    text: &str,
    report_to: Option<&str>,
    chain_id: Option<&str>,
    now: i64,
) -> Result<String> {
    let id = new_id();
    Change::Message(channel_id, &id).append(tx, now, None)?;
    let inserted = tx.execute(
        "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,
                             device_id,text,created_at,kind,peer_report_to,peer_chain_id)
         SELECT ?1,id,channel_seq,?1,'system','system','system','desktop',?2,?3,'system',?4,?5
         FROM channel WHERE id=?6",
        params![id, text, now, report_to, chain_id, channel_id],
    )?;
    if inserted != 1 {
        return Err(Error::Invalid);
    }
    Ok(id)
}

/// Creates the automatic report run for the dispatcher (`kind='report'`, depth unchanged).
/// The trigger message gets `peer_report_to` = dispatcher (the "回报给 X" tag) and a chain id.
/// Returns false when the chain has ended or just hit the round limit (notice inserted).
#[allow(clippy::too_many_arguments)]
fn create_report_run_tx(
    tx: &Transaction<'_>,
    channel_id: &str,
    trigger_message_id: &str,
    from_partner_id: &str,
    to_partner_id: &str,
    chain_id: &str,
    depth: i64,
    now: i64,
) -> Result<bool> {
    let chain: Option<(i64, Option<i64>)> = tx
        .query_row(
            "SELECT rounds, ended_at FROM peer_chain WHERE id=?",
            [chain_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((rounds, ended_at)) = chain else {
        return Ok(false);
    };
    // A dispatcher can be paused or removed while their colleague is working.
    // Keep the colleague's reply even if the automatic report is no longer deliverable.
    if ended_at.is_some() || !crate::collaboration::owner_allowed(tx, channel_id, to_partner_id)? {
        return Ok(false);
    }
    if rounds + 1 > MAX_CHAIN_ROUNDS {
        insert_system_notice_tx(
            tx,
            channel_id,
            CHAIN_LIMIT_NOTICE,
            Some(to_partner_id),
            Some(chain_id),
            now,
        )?;
        end_chain_tx(tx, chain_id, "limit", now)?;
        return Ok(false);
    }
    tx.execute(
        "UPDATE message SET peer_report_to=COALESCE(peer_report_to, ?1),
                            peer_chain_id=COALESCE(peer_chain_id, ?2)
         WHERE id=?3",
        params![to_partner_id, chain_id, trigger_message_id],
    )?;
    let run_id = activity::enqueue(tx, channel_id, trigger_message_id, to_partner_id, now)?;
    tx.execute(
        "UPDATE run SET chain_id=?1, kind='report' WHERE id=?2",
        params![chain_id, run_id],
    )?;
    tx.execute(
        "INSERT INTO peer_dispatch(run_id,message_id,from_partner_id,to_partner_id,chain_id,
                                   depth,kind,created_at)
         VALUES(?1,?2,?3,?4,?5,?6,'report',?7)",
        params![
            run_id,
            trigger_message_id,
            from_partner_id,
            to_partner_id,
            chain_id,
            depth,
            now
        ],
    )?;
    tx.execute(
        "UPDATE peer_chain SET rounds=rounds+1, updated_at=?1 WHERE id=?2",
        params![now, chain_id],
    )?;
    Ok(true)
}

/// Called from `dispatch::update_tx` inside the same transaction whenever a run settles
/// (Completed / Failed / Interrupted).
///
/// §2:
/// - 2. Completed: if the run was woken by a dispatch and it did not already `send_message`
///   to its dispatcher in this run, wake the dispatcher with a `kind='report'` run whose
///   trigger is this reply.
/// - 3. Failed/Interrupted: insert a system notice「X 这一轮没跑完：…」; wake the dispatcher
///   with a `kind='report'` run on the notice, except for a manual user interrupt
///   (`manual = true` → notice only).
/// - 4. A report run itself never reports again (neither completion nor failure).
#[allow(clippy::too_many_arguments)]
pub(crate) fn on_run_settled_tx(
    tx: &Transaction<'_>,
    run_id: &str,
    phase: ActivityPhase,
    channel_id: &str,
    partner_id: &str,
    _partner_name: &str,
    _run_kind: &str,
    manual: bool,
    now: i64,
) -> Result<()> {
    let row: Option<(String, String, String, i64)> = tx
        .query_row(
            "SELECT kind,from_partner_id,chain_id,depth FROM peer_dispatch WHERE run_id=?",
            [run_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((kind, from_id, chain_id, depth)) = row else {
        return Ok(()); // ordinary run, not part of any dispatch
    };
    if kind != "dispatch" {
        // §2 point 4: report runs never auto-report again (no ping-pong).
        return Ok(());
    }
    match phase {
        ActivityPhase::Completed => {
            // "已经主动给派工的人发过信" → no automatic report.
            let already_replied = tx.query_row(
                "SELECT EXISTS(
                     SELECT 1 FROM peer_send s
                     JOIN peer_dispatch d ON d.message_id = s.message_id
                     WHERE s.run_id=?1 AND d.from_partner_id=?2 AND d.to_partner_id=?3)",
                params![run_id, partner_id, from_id],
                |r| r.get::<_, i64>(0),
            )? != 0;
            if already_replied {
                return Ok(());
            }
            let reply_id: Option<String> = tx
                .query_row(
                    "SELECT reply_id FROM run_result WHERE run_id=?",
                    [run_id],
                    |r| r.get::<_, Option<String>>(0),
                )
                .optional()?
                .flatten();
            let Some(reply_id) = reply_id else {
                return Ok(());
            };
            create_report_run_tx(
                tx, channel_id, &reply_id, partner_id, &from_id, &chain_id, depth, now,
            )?;
        }
        ActivityPhase::Failed | ActivityPhase::Interrupted => {
            let reason = if manual {
                "你手动停了这一轮"
            } else if matches!(phase, ActivityPhase::Failed) {
                "模型出错或连接断开"
            } else {
                "被打断了"
            };
            let display = partner_display(tx, channel_id, partner_id);
            let text = format!("{display}这一轮没跑完：{reason}");
            let notice = insert_system_notice_tx(
                tx,
                channel_id,
                &text,
                Some(&from_id),
                Some(&chain_id),
                now,
            )?;
            if !manual {
                create_report_run_tx(
                    tx, channel_id, &notice, partner_id, &from_id, &chain_id, depth, now,
                )?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Address the original dispatcher only. A system notice, unlike a report,
/// does not enqueue a recipient or consume another round. Identify the work
/// by its stable channel sequence without copying potentially private text.
pub(crate) fn on_queued_stop_tx(
    tx: &Transaction<'_>,
    channel: &str,
    run: &str,
    partner: &str,
    reason: &str,
    at: i64,
) -> Result<()> {
    let row: Option<(String, String, i64)> = tx
        .query_row(
            "SELECT d.from_partner_id,d.chain_id,m.channel_seq
         FROM peer_dispatch d JOIN message m ON m.id=d.message_id
         WHERE d.run_id=? AND d.kind='dispatch' AND m.channel_id=? AND d.to_partner_id=?",
            params![run, channel, partner],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    if let Some((from, chain, seq)) = row {
        let name = partner_display(tx, channel, partner);
        let text = format!("{reason}，{name}未执行你在频道消息 #{seq} 里派的工作。");
        insert_system_notice_tx(tx, channel, &text, Some(&from), Some(&chain), at)?;
    }
    Ok(())
}

/// Called from `dispatch::stop_team` for every running run it interrupts: user-initiated,
/// so only a system notice is inserted (no wake).
pub(crate) fn on_run_stopped_tx(
    tx: &Transaction<'_>,
    channel_id: &str,
    run_id: &str,
    partner_id: &str,
    reason: &str,
    now: i64,
) -> Result<()> {
    let row: Option<(String, String, String)> = tx
        .query_row(
            "SELECT kind,from_partner_id,chain_id FROM peer_dispatch WHERE run_id=?",
            [run_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((kind, from_id, chain_id)) = row else {
        return Ok(());
    };
    if kind != "dispatch" {
        return Ok(());
    }
    let display = partner_display(tx, channel_id, partner_id);
    let text = format!("{display}这一轮没跑完：{reason}");
    insert_system_notice_tx(tx, channel_id, &text, Some(&from_id), Some(&chain_id), now)?;
    Ok(())
}

/// Called from `activity::recover` for every run it marks interrupted at startup (§2 point 5):
/// same notice + wake as a normal failure.
pub(crate) fn on_recovered_run_tx(
    tx: &Transaction<'_>,
    channel_id: &str,
    run_id: &str,
    partner_id: &str,
    now: i64,
) -> Result<()> {
    let row: Option<(String, String, String, i64)> = tx
        .query_row(
            "SELECT kind,from_partner_id,chain_id,depth FROM peer_dispatch WHERE run_id=?",
            [run_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((kind, from_id, chain_id, depth)) = row else {
        return Ok(());
    };
    if kind != "dispatch" {
        return Ok(());
    }
    let display = partner_display(tx, channel_id, partner_id);
    let text = format!("{display}这一轮没跑完：服务重启，这一轮被中断了");
    let notice =
        insert_system_notice_tx(tx, channel_id, &text, Some(&from_id), Some(&chain_id), now)?;
    create_report_run_tx(
        tx, channel_id, &notice, partner_id, &from_id, &chain_id, depth, now,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dispatch::{self, Job, Update};
    use crate::wire::ActivityPhase;
    use crate::wire::SendMessage;
    use rusqlite::params;
    use serde_json::Value;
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
        conn.execute_batch(
            "CREATE TEMP TABLE quota_window (
                partner TEXT NOT NULL,
                bucket TEXT NOT NULL,
                minutes INTEGER NOT NULL,
                used INTEGER NOT NULL,
                resets INTEGER,
                observed INTEGER NOT NULL,
                PRIMARY KEY (partner, bucket, minutes)
            ) STRICT;",
        )
        .unwrap();
        conn
    }

    fn count(conn: &Connection, sql: &str, args: impl rusqlite::Params) -> i64 {
        conn.query_row(sql, args, |r| r.get(0)).unwrap()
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

    fn user_msg(conn: &mut Connection, recipient: &str, text: &str, now: i64) -> String {
        user_msg_at(conn, CH, Some(recipient), text, now)
    }

    fn claim_one(conn: &mut Connection) -> Job {
        dispatch::claim(conn).unwrap().expect("a queued run")
    }

    fn raw_send(conn: &mut Connection, input: TeamSend, now: i64) -> SendOutcome {
        let tx = conn.transaction().unwrap();
        let outcome = send(&tx, &input, now).unwrap();
        tx.commit().unwrap();
        outcome
    }

    fn sample(run_id: &str, partner: &str, to: &str) -> TeamSend {
        TeamSend {
            run_id: run_id.to_owned(),
            channel_id: CH.to_owned(),
            partner_id: partner.to_owned(),
            to: to.to_owned(),
            message: "消息".to_owned(),
            prefer: None,
        }
    }

    fn send_peer(
        conn: &mut Connection,
        run_id: &str,
        partner: &str,
        to: &str,
        message: &str,
        prefer: Option<&[&str]>,
        now: i64,
    ) -> SendOutcome {
        let mut input = sample(run_id, partner, to);
        input.message = message.to_owned();
        input.prefer = prefer.map(|list| list.iter().map(|s| (*s).to_owned()).collect());
        raw_send(conn, input, now)
    }

    fn done(outcome: SendOutcome) -> TeamSendResult {
        match outcome {
            SendOutcome::Done(result) => result,
            SendOutcome::Refused { code, status, .. } => {
                panic!("expected a successful send, refused {code} ({status})")
            }
        }
    }

    fn refused(outcome: SendOutcome, want: &str) -> (u16, Option<Value>) {
        match outcome {
            SendOutcome::Refused {
                code,
                status,
                partners,
            } => {
                assert_eq!(code, want);
                (status, partners)
            }
            SendOutcome::Done(_) => panic!("expected refusal {want}, got a successful send"),
        }
    }

    fn update_phase(conn: &mut Connection, run_id: &str, phase: ActivityPhase, text: Option<&str>) {
        dispatch::update(
            conn,
            run_id,
            Update {
                phase,
                steps: Vec::new(),
                text: text.map(str::to_owned),
                model: Some("test-model".to_owned()),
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

    fn complete(conn: &mut Connection, run_id: &str, text: &str) {
        update_phase(conn, run_id, ActivityPhase::Completed, Some(text));
    }

    fn fail(conn: &mut Connection, run_id: &str) {
        update_phase(conn, run_id, ActivityPhase::Failed, None);
    }

    fn chain_of(conn: &Connection, run_id: &str) -> String {
        conn.query_row("SELECT chain_id FROM run WHERE id=?", [run_id], |r| {
            r.get(0)
        })
        .unwrap()
    }

    fn latest_dispatch_run(conn: &Connection, to: &str) -> String {
        conn.query_row(
            "SELECT run_id FROM peer_dispatch WHERE to_partner_id=? AND kind='dispatch' ORDER BY rowid DESC LIMIT 1",
            [to],
            |r| r.get(0),
        )
        .unwrap()
    }

    fn page(conn: &Connection) -> Vec<crate::wire::Message> {
        crate::db::messages(conn, CH, None, 100).unwrap().items
    }

    fn last_message(conn: &Connection) -> crate::wire::Message {
        page(conn).pop().expect("at least one message")
    }

    fn last_system(conn: &Connection) -> crate::wire::Message {
        page(conn)
            .into_iter()
            .rev()
            .find(|m| m.kind.as_deref() == Some("system"))
            .expect("a system notice")
    }

    fn seed_peer_message(conn: &Connection, author: &str, created_at: i64) -> String {
        let id = Uuid::new_v4().to_string();
        // Keep channel.channel_seq in sync like Change::append does, so later inserts do not collide.
        conn.execute(
            "UPDATE channel SET channel_seq=channel_seq+1 WHERE id=?",
            [CH],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at,kind)
             SELECT ?1,?2,channel_seq,?3,?4,?4,'system','desktop','seeded',?5,'peer'
             FROM channel WHERE id=?2",
            params![id, CH, Uuid::new_v4().to_string(), author, created_at],
        )
        .unwrap();
        id
    }

    fn seed_dispatch(conn: &Connection, from: &str, to: &str, created_at: i64) {
        conn.execute(
            "INSERT INTO peer_dispatch(run_id,message_id,from_partner_id,to_partner_id,chain_id,depth,kind,created_at)
             VALUES (?1,?2,?3,?4,'seed-chain',1,'dispatch',?5)",
            params![Uuid::new_v4().to_string(), Uuid::new_v4().to_string(), from, to, created_at],
        )
        .unwrap();
    }

    fn set_quota(conn: &Connection, partner: &str, used: i64, observed: i64) {
        conn.execute(
            "INSERT OR REPLACE INTO temp.quota_window(partner,bucket,minutes,used,resets,observed)
             VALUES (?1,'primary',300,?2,NULL,?3)",
            params![partner, used, observed],
        )
        .unwrap();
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

    fn chain_state(conn: &Connection, chain: &str) -> (i64, Option<i64>, Option<String>) {
        conn.query_row(
            "SELECT rounds,ended_at,end_reason FROM peer_chain WHERE id=?",
            [chain],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap()
    }

    // -----------------------------------------------------------------------------------------
    // Addressing: named partner, all, auto
    // -----------------------------------------------------------------------------------------

    fn mention(conn: &mut Connection, run: &str, text: &str) {
        let done = serde_json::from_value(json!({
            "phase": "completed", "steps": [], "text": text, "peerMentions": true,
        }))
        .unwrap();
        dispatch::update(conn, run, done).unwrap();
    }

    #[test]
    fn s346_only_exact_import_room_ids_extend_the_existing_limit() {
        let id = format!("hm-{}", "f".repeat(64));
        assert!(is_channel_id(&id));
        assert!(!is_valid_id(&id));
        for bad in [
            "a".repeat(67),
            format!("hm-{}", "g".repeat(64)),
            format!("{id}a"),
        ] {
            assert!(!is_channel_id(&bad));
        }
    }

    #[test]
    fn s346_exact_mentions_use_one_reply_dedup_names_and_ignore_examples() {
        let mut conn = db();
        conn.execute_batch(
            "UPDATE membership SET nickname='Codex CLI' WHERE team_id='home' AND partner_id='gemini';
             UPDATE membership SET nickname='小鲸鱼' WHERE team_id='home' AND partner_id='deepseek';"
        ).unwrap();
        let run = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        let chain = chain_of(&conn, &run);
        let text = "示例里有 @Codex\n> @Codex\nops@codex.com\n````md\n```\n@Codex\n````\n    @Codex\n~~~\n@Codex\n~~~\n＠Codex CLI、@小鲸鱼，@Gemini 请验证\n@Claude 不要唤醒自己";
        mention(&mut conn, &run, text);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM message WHERE text=?", [text]),
            1
        );
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM peer_send WHERE run_id=?",
                [&run]
            ),
            1
        );
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM peer_dispatch", []), 2);
        assert_eq!(chain_state(&conn, &chain).0, 3);
        for id in ["gemini", "deepseek"] {
            assert_eq!(
                count(
                    &conn,
                    "SELECT COUNT(*) FROM peer_dispatch WHERE to_partner_id=?",
                    [id]
                ),
                1
            );
        }
    }

    #[test]
    fn s346_no_wake_for_ambiguous_unknown_disabled_private_interrupted_or_archived_mentions() {
        let mut conn = db();
        conn.execute_batch("UPDATE membership SET nickname='同名' WHERE team_id='home'")
            .unwrap();
        for text in [
            "@同名 工作",
            "@all 工作",
            "@auto 工作",
            "@CodexX 工作",
            "@codex.example",
            "@其他成员",
            "@Claude",
            "说明 @Codex 不会派工",
        ] {
            let run = user_msg(&mut conn, "claude", "开始", NOW);
            claim_one(&mut conn);
            mention(&mut conn, &run, text);
        }
        let run = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        complete(&mut conn, &run, "@Codex 未授权");
        let run = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        dispatch::update(
            &mut conn,
            &run,
            serde_json::from_value(json!({
                "phase":"interrupted","steps":[],"text":"@Codex 部分回复","peerMentions":true
            }))
            .unwrap(),
        )
        .unwrap();
        let run = user_msg_at(&mut conn, "direct", None, "开始", NOW);
        claim_one(&mut conn);
        mention(&mut conn, &run, "@Claude 私聊");
        let run = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        conn.execute("UPDATE team SET archived=1 WHERE id='home'", [])
            .unwrap();
        mention(&mut conn, &run, "@Codex 已归档");
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM peer_send", []), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM peer_dispatch", []), 0);
    }

    #[test]
    fn s346_mentions_and_explicit_sends_share_the_team_rate_limit() {
        let mut conn = db();
        let now = dispatch::now(&conn).unwrap();
        let run = user_msg(&mut conn, "claude", "开始", now);
        claim_one(&mut conn);
        for _ in 1..MAX_TEAM_PER_WINDOW {
            seed_peer_message(&conn, "claude", now);
        }
        mention(&mut conn, &run, "@Codex 做检查");
        let peer = claim_one(&mut conn);
        refused(
            send_peer(
                &mut conn,
                &peer.run_id,
                "codex",
                "Gemini",
                "测试",
                None,
                now + 1000,
            ),
            "RATE_LIMIT",
        );
        mention(&mut conn, &peer.run_id, "@Gemini 请检查");
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM peer_dispatch WHERE kind='dispatch'",
                []
            ),
            1
        );
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM message WHERE text='@Gemini 请检查'",
                []
            ),
            1
        );
    }

    #[test]
    fn s346_rejected_or_rolled_back_mention_does_not_leave_work_behind() {
        let mut conn = db();
        let run = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        let chain = chain_of(&conn, &run);
        conn.execute_batch(
            "CREATE TEMP TRIGGER abort_mention BEFORE INSERT ON peer_dispatch BEGIN SELECT RAISE(ABORT,'fixture'); END;"
        ).unwrap();
        let done = serde_json::from_value(
            json!({"phase":"completed","steps":[],"text":"@Codex 检查","peerMentions":true}),
        )
        .unwrap();
        assert!(dispatch::update(&mut conn, &run, done).is_err());
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM message WHERE text='@Codex 检查'",
                []
            ),
            0
        );
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM peer_send", []), 0);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run", []), 1);
        conn.execute_batch("DROP TRIGGER abort_mention").unwrap();
        conn.execute("UPDATE peer_chain SET rounds=12 WHERE id=?", [&chain])
            .unwrap();
        mention(&mut conn, &run, "@Codex 检查");
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM message WHERE text='@Codex 检查'",
                []
            ),
            1
        );
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM peer_dispatch", []), 0);
        assert_eq!(chain_state(&conn, &chain).2.as_deref(), Some("limit"));
    }

    #[test]
    fn send_named_partner_by_name_and_nickname() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        assert_eq!(claim_one(&mut conn).run_id, run1);
        let chain = chain_of(&conn, &run1);

        let result = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "DeepSeek",
            "帮我看一下",
            None,
            NOW + 1000,
        ));
        assert_eq!(result.queued.len(), 1);
        assert_eq!(result.queued[0].partner_id, "deepseek");
        assert!(result.picked.is_none());

        let target_run = latest_dispatch_run(&conn, "deepseek");
        assert_eq!(chain_of(&conn, &target_run), chain);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM run WHERE id=? AND status='queued'",
                [&target_run]
            ),
            1
        );
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM peer_dispatch
                 WHERE run_id=? AND kind='dispatch' AND from_partner_id='claude'
                   AND to_partner_id='deepseek' AND depth=1 AND chain_id=?",
                params![target_run, chain]
            ),
            1
        );

        let msg = last_message(&conn);
        assert_eq!(msg.kind.as_deref(), Some("peer"));
        assert_eq!(msg.author_id, "claude");
        assert_eq!(msg.text, "帮我看一下");
        let peer = msg.peer.as_ref().expect("peer metadata");
        assert!(!peer.all);
        assert_eq!(peer.to, vec!["deepseek".to_owned()]);
        assert!(peer.report_to.is_empty());
        assert_eq!(peer.chain_id, chain);
        assert_eq!(chain_state(&conn, &chain).0, 2);

        // A teammate's nickname works too.
        conn.execute(
            "UPDATE membership SET nickname='小迪' WHERE team_id='home' AND partner_id='deepseek'",
            [],
        )
        .unwrap();
        let result = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "小迪",
            "再看一下",
            None,
            NOW + 2000,
        ));
        assert_eq!(result.queued.len(), 1);
        assert_eq!(result.queued[0].partner_id, "deepseek");
        assert_eq!(result.queued[0].name, "小迪");
        assert_eq!(chain_state(&conn, &chain).0, 3);
        assert_eq!(last_message(&conn).text, "再看一下");
    }

    #[test]
    fn send_all_reaches_every_other_member() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        assert_eq!(claim_one(&mut conn).run_id, run1);
        let chain = chain_of(&conn, &run1);

        let result = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "all",
            "大家都看一下",
            None,
            NOW + 1000,
        ));
        let mut ids: Vec<&str> = result
            .queued
            .iter()
            .map(|q| q.partner_id.as_str())
            .collect();
        ids.sort_unstable();
        assert_eq!(ids, vec!["codex", "deepseek", "gemini"]);
        assert!(result.picked.is_none());
        ids.clear();
        for id in ["codex", "deepseek", "gemini"] {
            assert_eq!(
                count(
                    &conn,
                    "SELECT COUNT(*) FROM peer_dispatch
                     WHERE to_partner_id=? AND kind='dispatch' AND depth=1 AND chain_id=?",
                    params![id, chain]
                ),
                1
            );
            assert_eq!(
                count(
                    &conn,
                    "SELECT COUNT(*) FROM run r JOIN peer_dispatch d ON d.run_id=r.id
                     WHERE d.to_partner_id=? AND r.chain_id=? AND r.status='queued'",
                    params![id, chain]
                ),
                1
            );
        }
        let msg = last_message(&conn);
        assert_eq!(msg.kind.as_deref(), Some("peer"));
        let peer = msg.peer.as_ref().unwrap();
        assert!(peer.all);
        assert_eq!(peer.to, vec!["all".to_owned()]);
        assert_eq!(peer.chain_id, chain);
        assert_eq!(chain_state(&conn, &chain).0, 4);
    }

    #[test]
    fn rejects_self_unknown_and_bad_input() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        let base_msgs = count(&conn, "SELECT COUNT(*) FROM message", []);
        let base_runs = count(&conn, "SELECT COUNT(*) FROM run", []);

        let (status, partners) = refused(
            send_peer(&mut conn, &run1, "claude", "claude", "喂", None, NOW + 1000),
            "INVALID",
        );
        assert_eq!(status, 400);
        assert!(partners.is_none());

        let (status, partners) = refused(
            send_peer(&mut conn, &run1, "claude", "nobody", "喂", None, NOW + 1000),
            "UNKNOWN_PARTNER",
        );
        assert_eq!(status, 404);
        let partners = partners.unwrap();
        let arr = partners.as_array().unwrap();
        assert!(arr.iter().any(|v| {
            v.as_str()
                .map(|s| s.eq_ignore_ascii_case("deepseek"))
                .unwrap_or(false)
        }));
        assert!(
            arr.iter()
                .all(|v| !v.as_str().unwrap().eq_ignore_ascii_case("claude"))
        );

        refused(
            send_peer(
                &mut conn,
                &run1,
                "claude",
                "deepseek",
                "   ",
                None,
                NOW + 1000,
            ),
            "INVALID",
        );
        let long = "a".repeat(MESSAGE_MAX_CHARS + 1);
        refused(
            send_peer(
                &mut conn,
                &run1,
                "claude",
                "deepseek",
                &long,
                None,
                NOW + 1000,
            ),
            "INVALID",
        );

        // prefer is only allowed together with to:"auto", at most 8 names.
        refused(
            send_peer(
                &mut conn,
                &run1,
                "claude",
                "deepseek",
                "喂",
                Some(&["codex"]),
                NOW + 1000,
            ),
            "INVALID",
        );
        let too_many = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
        refused(
            send_peer(
                &mut conn,
                &run1,
                "claude",
                "auto",
                "喂",
                Some(&too_many),
                NOW + 1000,
            ),
            "INVALID",
        );
        refused(
            send_peer(
                &mut conn,
                &run1,
                "claude",
                "auto",
                "喂",
                Some(&["bad\nname"]),
                NOW + 1000,
            ),
            "INVALID",
        );

        // Malformed ids / missing message.
        let mut input = sample("bad id!", "claude", "deepseek");
        refused(raw_send(&mut conn, input.clone(), NOW + 1000), "INVALID");
        input = sample(&run1, "claude", "deepseek");
        input.channel_id = String::new();
        refused(raw_send(&mut conn, input.clone(), NOW + 1000), "INVALID");
        input = sample(&run1, "claude", "deepseek");
        input.partner_id = String::new();
        refused(raw_send(&mut conn, input, NOW + 1000), "INVALID");

        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message", []), base_msgs);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run", []), base_runs);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM peer_dispatch", []), 0);
    }

    #[test]
    fn rejects_non_running_and_forged_runs() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);

        // The run is still queued, not running.
        refused(
            raw_send(&mut conn, sample(&run1, "claude", "deepseek"), NOW + 1000),
            "FORBIDDEN",
        );
        assert_eq!(claim_one(&mut conn).run_id, run1);

        // Forged partner id for someone else's run.
        refused(
            raw_send(&mut conn, sample(&run1, "codex", "deepseek"), NOW + 1000),
            "FORBIDDEN",
        );
        // Forged channel id.
        let mut input = sample(&run1, "claude", "deepseek");
        input.channel_id = "lab".to_owned();
        refused(raw_send(&mut conn, input, NOW + 1000), "FORBIDDEN");
        // Unknown run.
        let mut input = sample(&run1, "claude", "deepseek");
        input.run_id = "no-such-run".to_owned();
        refused(raw_send(&mut conn, input, NOW + 1000), "FORBIDDEN");

        // A direct channel is not a team channel.
        let direct_run = user_msg_at(&mut conn, "direct", None, "私聊", NOW);
        assert_eq!(claim_one(&mut conn).run_id, direct_run);
        let mut input = sample(&direct_run, "codex", "claude");
        input.channel_id = "direct".to_owned();
        refused(raw_send(&mut conn, input, NOW + 1000), "FORBIDDEN");

        // A sender removed from the team is rejected.
        let run2 = user_msg(&mut conn, "gemini", "又说一句", NOW);
        assert_eq!(claim_one(&mut conn).run_id, run2);
        conn.execute(
            "INSERT INTO hidden_member(team_id,partner_id) VALUES('home','gemini')",
            [],
        )
        .unwrap();
        refused(
            raw_send(&mut conn, sample(&run2, "gemini", "deepseek"), NOW + 1000),
            "FORBIDDEN",
        );

        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM message WHERE kind='peer'", []),
            0
        );
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM peer_dispatch", []), 0);
    }

    // -----------------------------------------------------------------------------------------
    // to:"auto"
    // -----------------------------------------------------------------------------------------

    #[test]
    fn auto_picks_free_partner_with_most_remaining_quota() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        // Gemini is below the sufficiency threshold (80% used); deepseek has the most left.
        set_quota(&conn, "codex", 50, NOW - 1000);
        set_quota(&conn, "gemini", 80, NOW - 1000);
        set_quota(&conn, "deepseek", 20, NOW - 1000);

        let result = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "auto",
            "谁来帮我",
            None,
            NOW + 1000,
        ));
        assert_eq!(result.queued.len(), 1);
        assert_eq!(result.queued[0].partner_id, "deepseek");
        let picked = result.picked.as_ref().expect("picked");
        assert_eq!(picked.partner_id, "deepseek");
        assert_eq!(picked.quota_used, 20);
        assert!(picked.quota_fresh);
        let msg = last_message(&conn);
        let peer = msg.peer.as_ref().unwrap();
        assert!(!peer.all);
        assert_eq!(peer.to, vec!["deepseek".to_owned()]);
    }

    #[test]
    fn s402_auto_skips_daily_held_partners_until_until_expires() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        set_quota(&conn, "codex", 50, NOW - 1000);
        set_quota(&conn, "gemini", 80, NOW - 1000);
        set_quota(&conn, "deepseek", 20, NOW - 1000); // 剩最多，本来会挑它
        daily_hold(&conn, "deepseek", NOW + 3600_000);

        // deepseek 被每日上限停住 → auto 退而挑 codex（够用）。
        let result = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "auto",
            "谁来帮我",
            None,
            NOW + 1000,
        ));
        assert_eq!(result.queued.len(), 1);
        assert_eq!(result.queued[0].partner_id, "codex");

        // codex 也被停 → 剩下没被停的 gemini 额度不足（80%，fresh 但不够用，不进 pool
        // 也不进 fallback）→ 沿用现有的 NO_FREE_PARTNER 回应，不建 run / 消息 / 派工。
        daily_hold(&conn, "codex", NOW + 3600_000);
        let before_runs = count(&conn, "SELECT COUNT(*) FROM run", []);
        let before_msgs = count(&conn, "SELECT COUNT(*) FROM message", []);
        let before_dispatch = count(&conn, "SELECT COUNT(*) FROM peer_dispatch", []);
        let (status, partners) = refused(
            send_peer(&mut conn, &run1, "claude", "auto", "都停", None, NOW + 3000),
            "NO_FREE_PARTNER",
        );
        assert_eq!(status, 409);
        assert_eq!(partners.unwrap().as_array().unwrap().len(), 3);
        assert_eq!(before_runs, count(&conn, "SELECT COUNT(*) FROM run", []));
        assert_eq!(before_msgs, count(&conn, "SELECT COUNT(*) FROM message", []));
        assert_eq!(
            before_dispatch,
            count(&conn, "SELECT COUNT(*) FROM peer_dispatch", [])
        );

        // 所有够用的候选（codex / deepseek / gemini）全被停时，也是同一个 NO_FREE_PARTNER。
        daily_hold(&conn, "gemini", NOW + 3600_000);
        let (status_all, partners_all) = refused(
            send_peer(&mut conn, &run1, "claude", "auto", "全停", None, NOW + 4000),
            "NO_FREE_PARTNER",
        );
        assert_eq!(status_all, 409);
        assert_eq!(partners_all.unwrap().as_array().unwrap().len(), 3);

        // until 到点就算放行（纯查询条件，没有定时器）：deepseek 又可以自动挑了。
        let after = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "auto",
            "到点",
            None,
            NOW + 3600_000,
        ));
        assert_eq!(after.queued[0].partner_id, "deepseek");
    }

    #[test]
    fn s402_daily_hold_never_blocks_user_named_all_or_queued_work() {
        let mut conn = db();
        for p in ["codex", "gemini", "deepseek"] {
            set_quota(&conn, p, 50, NOW - 1000);
        }
        daily_hold(&conn, "claude", NOW + 3600_000);
        daily_hold(&conn, "codex", NOW + 3600_000);

        // 用户直接发给被停的 claude：不拦，建 run 并排队。
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        // 已经排队的工作：被停后照样认领给 claude（dispatch 认领 SQL 没改）。
        let job = claim_one(&mut conn);
        assert_eq!(job.run_id, run1);
        assert_eq!(job.partner_id, "claude");

        // 点名给被停的 codex：不拦（照样排队）。
        let named = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "codex",
            "点名",
            None,
            NOW + 1000,
        ));
        assert_eq!(named.queued.len(), 1);
        assert_eq!(named.queued[0].partner_id, "codex");

        // 发给全体：被停的伙伴也收得到（除了发件人 claude）。
        let all = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "all",
            "全体",
            None,
            NOW + 2000,
        ));
        let mut ids: Vec<String> = all.queued.iter().map(|q| q.partner_id.clone()).collect();
        ids.sort();
        assert_eq!(
            ids,
            vec![
                "codex".to_owned(),
                "deepseek".to_owned(),
                "gemini".to_owned()
            ]
        );

        // 排队中的 codex 工作照样被认领（先到的是点名那笔）。
        let codex_job = claim_one(&mut conn);
        assert_eq!(codex_job.partner_id, "codex");

        // 用户直接发给被停的 codex 也一样建 run。
        let direct = user_msg_at(&mut conn, CH, Some("codex"), "直接发", NOW + 3000);
        let owner: String = conn
            .query_row("SELECT partner_id FROM run WHERE id=?", [&direct], |r| r.get(0))
            .unwrap();
        assert_eq!(owner, "codex");
    }

    #[test]
    fn auto_breaks_ties_by_longest_unassigned() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        for p in ["codex", "gemini", "deepseek"] {
            set_quota(&conn, p, 10, NOW - 1000);
        }
        seed_dispatch(&conn, "claude", "codex", NOW - 1000);
        seed_dispatch(&conn, "claude", "gemini", NOW - 9000);
        seed_dispatch(&conn, "claude", "deepseek", NOW - 5000);

        let result = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "auto",
            "选人",
            None,
            NOW + 1000,
        ));
        assert_eq!(result.queued[0].partner_id, "gemini");
        let picked = result.picked.as_ref().expect("picked");
        assert_eq!(picked.partner_id, "gemini");
        assert_eq!(picked.quota_used, 10);
        assert!(picked.quota_fresh);
    }

    #[test]
    fn auto_prefers_api_partner_and_uses_unreported_subscription_as_fallback() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);

        // S286: no quota window at all. deepseek is an API partner → sufficient.
        // codex/gemini are subscription partners that never reported quota → uncertain,
        // only used as the last fallback, never counted as sufficient.
        let first = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "auto",
            "一",
            None,
            NOW + 1000,
        ));
        assert_eq!(first.queued[0].partner_id, "deepseek");
        let picked = first.picked.as_ref().expect("picked");
        assert_eq!(picked.partner_id, "deepseek");
        assert_eq!(picked.quota_used, 0);
        assert!(!picked.quota_fresh);

        // deepseek now has a queued run on its lane, so only the uncertain fallback is left;
        // ties break by id (codex before gemini), and both still report fresh = false.
        let second = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "auto",
            "二",
            None,
            NOW + 2000,
        ));
        assert_eq!(second.queued[0].partner_id, "codex");
        let picked2 = second.picked.as_ref().expect("picked");
        assert_eq!(picked2.quota_used, 0);
        assert!(!picked2.quota_fresh);
        let third = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "auto",
            "三",
            None,
            NOW + 3000,
        ));
        assert_eq!(third.queued[0].partner_id, "gemini");

        // Everyone else is busy now.
        let chain = chain_of(&conn, &run1);
        let before_msgs = count(&conn, "SELECT COUNT(*) FROM message", []);
        let before_runs = count(&conn, "SELECT COUNT(*) FROM run", []);
        let before_dispatch = count(&conn, "SELECT COUNT(*) FROM peer_dispatch", []);
        let before_chain = chain_state(&conn, &chain);
        let (status, partners) = refused(
            send_peer(&mut conn, &run1, "claude", "auto", "四", None, NOW + 4000),
            "NO_FREE_PARTNER",
        );
        assert_eq!(status, 409);
        let partners = partners.unwrap();
        let arr = partners.as_array().unwrap();
        assert_eq!(arr.len(), 3);
        for entry in arr {
            assert_eq!(entry["busy"], Value::Bool(true));
            assert_eq!(entry["quotaFresh"], Value::Bool(false));
            assert_eq!(entry["quotaUsed"].as_i64(), Some(0));
            assert!(entry["name"].as_str().is_some());
        }
        assert_eq!(
            before_msgs,
            count(&conn, "SELECT COUNT(*) FROM message", [])
        );
        assert_eq!(before_runs, count(&conn, "SELECT COUNT(*) FROM run", []));
        assert_eq!(
            before_dispatch,
            count(&conn, "SELECT COUNT(*) FROM peer_dispatch", [])
        );
        assert_eq!(before_chain, chain_state(&conn, &chain));
    }

    #[test]
    fn auto_ranks_stale_quota_behind_fresh_and_uses_it_as_fallback() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        // Codex: window exists but its newest observation is stale (31 min old).
        set_quota(&conn, "codex", 5, NOW - QUOTA_FRESH_MS - 60_000);
        // Gemini: fresh but at the 70% threshold (spent); deepseek: fresh and sufficient.
        set_quota(&conn, "gemini", 70, NOW - 1000);
        set_quota(&conn, "deepseek", 50, NOW - 1000);

        // A fresh sufficient partner always wins over the stale one, even with less remaining.
        let first = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "auto",
            "一",
            None,
            NOW + 1000,
        ));
        assert_eq!(first.queued[0].partner_id, "deepseek");
        let picked = first.picked.as_ref().expect("picked");
        assert_eq!(picked.quota_used, 50);
        assert!(picked.quota_fresh);

        // Now only the stale codex is free: it is used as a last resort and reported as not fresh.
        let second = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "auto",
            "二",
            None,
            NOW + 2000,
        ));
        assert_eq!(second.queued[0].partner_id, "codex");
        let picked = second.picked.as_ref().expect("picked");
        assert_eq!(picked.partner_id, "codex");
        assert_eq!(picked.quota_used, 5);
        assert!(!picked.quota_fresh);

        // Everyone is either busy or spent now: nothing is written.
        let before_msgs = count(&conn, "SELECT COUNT(*) FROM message", []);
        let before_runs = count(&conn, "SELECT COUNT(*) FROM run", []);
        let before_dispatch = count(&conn, "SELECT COUNT(*) FROM peer_dispatch", []);
        let (status, partners) = refused(
            send_peer(&mut conn, &run1, "claude", "auto", "三", None, NOW + 3000),
            "NO_FREE_PARTNER",
        );
        assert_eq!(status, 409);
        let partners = partners.unwrap();
        let arr = partners.as_array().unwrap();
        assert_eq!(arr.len(), 3);
        let gemini = arr
            .iter()
            .find(|e| {
                e["name"]
                    .as_str()
                    .map(|s| s.eq_ignore_ascii_case("gemini"))
                    .unwrap_or(false)
            })
            .expect("gemini state");
        assert_eq!(gemini["busy"], Value::Bool(false));
        assert_eq!(gemini["quotaFresh"], Value::Bool(true));
        assert_eq!(gemini["quotaUsed"].as_i64(), Some(70));
        assert_eq!(
            before_msgs,
            count(&conn, "SELECT COUNT(*) FROM message", [])
        );
        assert_eq!(before_runs, count(&conn, "SELECT COUNT(*) FROM run", []));
        assert_eq!(
            before_dispatch,
            count(&conn, "SELECT COUNT(*) FROM peer_dispatch", [])
        );
    }

    #[test]
    fn auto_prefer_narrows_candidates() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        set_quota(&conn, "codex", 0, NOW - 1000);
        set_quota(&conn, "gemini", 10, NOW - 1000);
        set_quota(&conn, "deepseek", 90, NOW - 1000);

        // Without prefer codex would win; prefer keeps only gemini/deepseek.
        let result = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "auto",
            "偏好的",
            Some(&["gemini", "deepseek"]),
            NOW + 1000,
        ));
        assert_eq!(result.queued[0].partner_id, "gemini");

        // Preferring only an exhausted partner reports just that candidate.
        let (status, partners) = refused(
            send_peer(
                &mut conn,
                &run1,
                "claude",
                "auto",
                "偏好的",
                Some(&["deepseek"]),
                NOW + 2000,
            ),
            "NO_FREE_PARTNER",
        );
        assert_eq!(status, 409);
        let partners = partners.unwrap();
        let arr = partners.as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["quotaUsed"].as_i64(), Some(90));
        assert_eq!(arr[0]["quotaFresh"], Value::Bool(true));
    }

    // -----------------------------------------------------------------------------------------
    // Automatic reports / failure notices (§2)
    // -----------------------------------------------------------------------------------------

    #[test]
    fn completing_a_dispatch_run_sends_automatic_report() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        assert_eq!(claim_one(&mut conn).run_id, run1);
        let chain = chain_of(&conn, &run1);

        done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "deepseek",
            "帮我查一下",
            None,
            NOW + 1000,
        ));
        let dispatch_run = latest_dispatch_run(&conn, "deepseek");

        let job = claim_one(&mut conn);
        assert_eq!(job.run_id, dispatch_run);
        let peer = job.peer.as_ref().expect("Job.peer");
        assert_eq!(peer.kind, "dispatch");
        assert_eq!(peer.from_partner_id, "claude");
        assert_eq!(peer.from_partner_name, "Claude");
        assert_eq!(peer.chain_id, chain);
        assert_eq!(peer.depth, 1);

        complete(&mut conn, &dispatch_run, "查好了");

        let report_run: String = conn
            .query_row(
                "SELECT id FROM run WHERE partner_id='claude' AND kind='report' AND chain_id=?",
                [&chain],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM run WHERE partner_id='claude' AND kind='report'",
                []
            ),
            1
        );
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM peer_dispatch
                 WHERE run_id=? AND kind='report' AND from_partner_id='deepseek'
                   AND to_partner_id='claude' AND depth=1 AND chain_id=?",
                params![report_run, chain]
            ),
            1
        );
        let reply: String = conn
            .query_row(
                "SELECT reply_id FROM run_result WHERE run_id=?",
                [&dispatch_run],
                |r| r.get(0),
            )
            .unwrap();
        let items = page(&conn);
        let reply_msg = items.iter().find(|m| m.id == reply).unwrap();
        assert_eq!(reply_msg.author_id, "deepseek");
        let meta = reply_msg.peer.as_ref().expect("reply peer info");
        assert_eq!(meta.report_to, vec!["claude".to_owned()]);
        assert_eq!(meta.chain_id, chain);
        assert!(meta.to.is_empty());
        assert!(!meta.all);
        assert_eq!(chain_state(&conn, &chain).0, 3);

        // Claude's original run finishes first; then the queued report run is claimable.
        complete(&mut conn, &run1, "好了");
        // The report run wakes the dispatcher with Job.peer kind "report".
        let job = claim_one(&mut conn);
        assert_eq!(job.run_id, report_run);
        let peer = job.peer.as_ref().expect("report Job.peer");
        assert_eq!(peer.kind, "report");
        assert_eq!(peer.from_partner_id, "deepseek");
        assert_eq!(peer.from_partner_name, "DeepSeek");
        assert_eq!(peer.chain_id, chain);
        assert_eq!(peer.depth, 1);

        // A report run never triggers another automatic report.
        let runs_before = count(&conn, "SELECT COUNT(*) FROM run", []);
        let dispatch_before = count(&conn, "SELECT COUNT(*) FROM peer_dispatch", []);
        complete(&mut conn, &report_run, "收到");
        assert_eq!(runs_before, count(&conn, "SELECT COUNT(*) FROM run", []));
        assert_eq!(
            dispatch_before,
            count(&conn, "SELECT COUNT(*) FROM peer_dispatch", [])
        );
        assert_eq!(chain_state(&conn, &chain).0, 3);
    }

    #[test]
    fn explicit_reply_suppresses_automatic_report() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        let chain = chain_of(&conn, &run1);
        done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "deepseek",
            "帮我查一下",
            None,
            NOW + 1000,
        ));
        let dispatch_run = latest_dispatch_run(&conn, "deepseek");
        assert_eq!(claim_one(&mut conn).run_id, dispatch_run);

        // Deepseek answers Claude directly through the send tool.
        let result = done(send_peer(
            &mut conn,
            &dispatch_run,
            "deepseek",
            "claude",
            "查到了",
            None,
            NOW + 2000,
        ));
        assert_eq!(result.queued[0].partner_id, "claude");
        let rounds_after_reply = chain_state(&conn, &chain).0;
        assert_eq!(rounds_after_reply, 3);

        complete(&mut conn, &dispatch_run, "查好了");
        // Claude's two runs are the original one plus the explicit dispatch from deepseek:
        // no extra automatic report run was added.
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM run WHERE partner_id='claude'",
                []
            ),
            2
        );
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM run WHERE kind='report'", []),
            0
        );
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM peer_dispatch WHERE kind='report'",
                []
            ),
            0
        );
        assert_eq!(chain_state(&conn, &chain).0, rounds_after_reply);
    }

    #[test]
    fn failed_dispatch_notifies_and_wakes_dispatcher() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        let chain = chain_of(&conn, &run1);
        done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "deepseek",
            "帮我查一下",
            None,
            NOW + 1000,
        ));
        let dispatch_run = latest_dispatch_run(&conn, "deepseek");
        assert_eq!(claim_one(&mut conn).run_id, dispatch_run);

        fail(&mut conn, &dispatch_run);

        let notice = last_system(&conn);
        assert!(notice.text.contains("DeepSeek"), "{}", notice.text);
        assert!(notice.text.contains("这一轮没跑完"), "{}", notice.text);
        assert!(notice.text.contains("模型出错"), "{}", notice.text);
        let meta = notice.peer.as_ref().expect("notice peer info");
        assert_eq!(meta.report_to, vec!["claude".to_owned()]);
        assert_eq!(meta.chain_id, chain);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM run WHERE partner_id='claude' AND kind='report'",
                []
            ),
            1
        );
        assert_eq!(chain_state(&conn, &chain).0, 3);
    }

    #[test]
    fn manual_interrupt_notifies_without_waking() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        let chain = chain_of(&conn, &run1);
        done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "deepseek",
            "帮我查一下",
            None,
            NOW + 1000,
        ));
        let dispatch_run = latest_dispatch_run(&conn, "deepseek");
        assert_eq!(claim_one(&mut conn).run_id, dispatch_run);

        dispatch::interrupt(&mut conn, &dispatch_run).unwrap();

        let notice = last_system(&conn);
        assert!(notice.text.contains("DeepSeek"), "{}", notice.text);
        assert!(notice.text.contains("这一轮没跑完"), "{}", notice.text);
        assert!(notice.text.contains("你手动停了这一轮"), "{}", notice.text);
        let meta = notice.peer.as_ref().expect("notice peer info");
        assert_eq!(meta.report_to, vec!["claude".to_owned()]);
        assert_eq!(meta.chain_id, chain);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM run WHERE partner_id='claude'",
                []
            ),
            1
        );
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM peer_dispatch WHERE kind='report'",
                []
            ),
            0
        );
        assert_eq!(chain_state(&conn, &chain).0, 2);
    }

    #[test]
    fn restart_rechecks_recipient_team_and_chain_and_notifies_exactly_once_without_wake() {
        for (change, reason, detail) in [
            (
                "INSERT INTO partner_access VALUES('deepseek','paused')",
                activity::REMOVED,
                "停用",
            ),
            (
                "DELETE FROM membership WHERE team_id='home' AND partner_id='deepseek'",
                activity::REMOVED,
                "移出",
            ),
            (
                "UPDATE team SET archived=1 WHERE id='home'",
                activity::REMOVED,
                "归档",
            ),
            (
                "UPDATE peer_chain SET end_reason='stopped',ended_at=1",
                activity::CHAIN,
                "派工链",
            ),
            ("", activity::RESTART, "12 小时"),
        ] {
            let mut conn = db();
            let run = user_msg(&mut conn, "claude", "开始", NOW);
            claim_one(&mut conn);
            done(send_peer(
                &mut conn,
                &run,
                "claude",
                "deepseek",
                "任务内容",
                None,
                NOW + 1000,
            ));
            let queued = latest_dispatch_run(&conn, "deepseek");
            conn.execute_batch(change).unwrap();
            for _ in 0..2 {
                dispatch::enable_at(
                    &mut conn,
                    NOW + if change.is_empty() {
                        13 * 3600_000
                    } else {
                        2000
                    },
                )
                .unwrap();
            }
            let state = activity::lane(&conn, CH, "deepseek").unwrap();
            assert_eq!(state.run_id.as_deref(), Some(queued.as_str()));
            assert_eq!(state.steps, [reason]);
            assert_eq!(state.queued, 0);
            let notice = last_system(&conn);
            assert!(
                notice.text.contains(detail) && notice.text.contains("频道消息 #"),
                "{}",
                notice.text
            );
            assert!(!notice.text.contains("任务内容"));
            assert_eq!(notice.peer.unwrap().report_to, ["claude"]);
            assert_eq!(
                count(
                    &conn,
                    "SELECT COUNT(*) FROM message WHERE peer_report_to='claude' AND kind='system'",
                    []
                ),
                1
            );
            assert_eq!(
                count(
                    &conn,
                    "SELECT COUNT(*) FROM run WHERE partner_id='claude'",
                    []
                ),
                1
            );
        }
    }

    #[test]
    fn stop_team_notifies_without_waking() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "deepseek",
            "帮我查一下",
            None,
            NOW + 1000,
        ));
        let dispatch_run = latest_dispatch_run(&conn, "deepseek");
        assert_eq!(claim_one(&mut conn).run_id, dispatch_run);

        dispatch::stop_team(&mut conn, "home").unwrap();

        let notice = last_system(&conn);
        assert!(notice.text.contains("DeepSeek"), "{}", notice.text);
        assert!(notice.text.contains("你停了整个团队"), "{}", notice.text);
        let meta = notice.peer.as_ref().expect("notice peer info");
        assert_eq!(meta.report_to, vec!["claude".to_owned()]);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM run WHERE partner_id='claude'",
                []
            ),
            1
        );
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM peer_dispatch WHERE kind='report'",
                []
            ),
            0
        );
    }

    #[test]
    fn recover_notifies_and_wakes_dispatcher() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        let chain = chain_of(&conn, &run1);
        done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "deepseek",
            "帮我查一下",
            None,
            NOW + 1000,
        ));
        let dispatch_run = latest_dispatch_run(&conn, "deepseek");
        assert_eq!(claim_one(&mut conn).run_id, dispatch_run);

        crate::activity::recover(&mut conn).unwrap();

        let notice = last_system(&conn);
        assert!(notice.text.contains("DeepSeek"), "{}", notice.text);
        assert!(notice.text.contains("服务重启"), "{}", notice.text);
        let meta = notice.peer.as_ref().expect("notice peer info");
        assert_eq!(meta.report_to, vec!["claude".to_owned()]);
        assert_eq!(meta.chain_id, chain);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM run WHERE partner_id='claude' AND kind='report'",
                []
            ),
            1
        );
        assert_eq!(chain_state(&conn, &chain).0, 3);
    }

    // -----------------------------------------------------------------------------------------
    // The five limits (§3)
    // -----------------------------------------------------------------------------------------

    #[test]
    fn chain_round_limit_blocks_and_ends_chain() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        let chain = chain_of(&conn, &run1);
        conn.execute("UPDATE peer_chain SET rounds=12 WHERE id=?", [&chain])
            .unwrap();

        let msgs = count(&conn, "SELECT COUNT(*) FROM message", []);
        let runs = count(&conn, "SELECT COUNT(*) FROM run", []);
        let dispatches = count(&conn, "SELECT COUNT(*) FROM peer_dispatch", []);
        let (status, partners) = refused(
            send_peer(
                &mut conn,
                &run1,
                "claude",
                "deepseek",
                "再来一轮",
                None,
                NOW + 1000,
            ),
            "CHAIN_LIMIT",
        );
        assert_eq!(status, 409);
        assert!(partners.is_none());
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message", []), msgs + 1);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run", []), runs);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM peer_dispatch", []),
            dispatches
        );
        let msg = last_message(&conn);
        assert_eq!(msg.kind.as_deref(), Some("system"));
        assert_eq!(msg.text, CHAIN_LIMIT_NOTICE);
        assert_eq!(msg.peer.as_ref().unwrap().chain_id, chain);
        let (rounds, ended_at, end_reason) = chain_state(&conn, &chain);
        assert_eq!(rounds, 12);
        assert_eq!(ended_at, Some(NOW + 1000));
        assert_eq!(end_reason.as_deref(), Some("limit"));

        // Once ended, further sends are refused without writing anything else.
        let msgs = count(&conn, "SELECT COUNT(*) FROM message", []);
        refused(
            send_peer(
                &mut conn,
                &run1,
                "claude",
                "deepseek",
                "再来一轮",
                None,
                NOW + 2000,
            ),
            "CHAIN_LIMIT",
        );
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message", []), msgs);
    }

    #[test]
    fn automatic_report_respects_chain_round_limit() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        let chain = chain_of(&conn, &run1);
        done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "deepseek",
            "帮我查一下",
            None,
            NOW + 1000,
        ));
        let dispatch_run = latest_dispatch_run(&conn, "deepseek");
        assert_eq!(claim_one(&mut conn).run_id, dispatch_run);
        conn.execute("UPDATE peer_chain SET rounds=12 WHERE id=?", [&chain])
            .unwrap();

        let runs = count(&conn, "SELECT COUNT(*) FROM run", []);
        complete(&mut conn, &dispatch_run, "查好了");
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run", []), runs);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM peer_dispatch WHERE kind='report'",
                []
            ),
            0
        );
        let (rounds, ended_at, end_reason) = chain_state(&conn, &chain);
        assert_eq!(rounds, 12);
        assert!(ended_at.is_some());
        assert_eq!(end_reason.as_deref(), Some("limit"));
        let msg = last_message(&conn);
        assert_eq!(msg.kind.as_deref(), Some("system"));
        assert_eq!(msg.text, CHAIN_LIMIT_NOTICE);
        let meta = msg.peer.as_ref().expect("notice peer info");
        assert_eq!(meta.report_to, vec!["claude".to_owned()]);
        assert_eq!(meta.chain_id, chain);
    }

    #[test]
    fn run_limit_allows_four_sends_per_run() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        for i in 0..4 {
            let result = done(send_peer(
                &mut conn,
                &run1,
                "claude",
                "deepseek",
                &format!("第{}条", i + 1),
                None,
                NOW + 1000 + i,
            ));
            assert_eq!(result.queued[0].partner_id, "deepseek");
        }
        let msgs = count(&conn, "SELECT COUNT(*) FROM message", []);
        let runs = count(&conn, "SELECT COUNT(*) FROM run", []);
        let (status, partners) = refused(
            send_peer(
                &mut conn,
                &run1,
                "claude",
                "deepseek",
                "第五条",
                None,
                NOW + 2000,
            ),
            "RUN_LIMIT",
        );
        assert_eq!(status, 409);
        assert!(partners.is_none());
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message", []), msgs);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run", []), runs);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM peer_send WHERE run_id=?",
                [&run1]
            ),
            4
        );
    }

    #[test]
    fn team_window_rate_limit_blocks_after_thirty_peer_messages() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        for _ in 0..30 {
            seed_peer_message(&conn, "codex", NOW - 1000);
        }
        let msgs = count(&conn, "SELECT COUNT(*) FROM message", []);
        let runs = count(&conn, "SELECT COUNT(*) FROM run", []);
        let (status, _) = refused(
            send_peer(
                &mut conn,
                &run1,
                "claude",
                "deepseek",
                "超了",
                None,
                NOW + 1000,
            ),
            "RATE_LIMIT",
        );
        assert_eq!(status, 429);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message", []), msgs);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run", []), runs);

        // Messages older than the 10 minute window do not count.
        let mut old = db();
        let old_run = user_msg(&mut old, "claude", "开始", NOW);
        claim_one(&mut old);
        for _ in 0..30 {
            seed_peer_message(&old, "codex", NOW - WINDOW_MS - 1000);
        }
        let ok = done(send_peer(
            &mut old,
            &old_run,
            "claude",
            "deepseek",
            "不算旧账",
            None,
            NOW + 1000,
        ));
        assert_eq!(ok.queued[0].partner_id, "deepseek");
    }

    #[test]
    fn pair_window_rate_limit_blocks_after_twelve_dispatches() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        for _ in 0..12 {
            seed_dispatch(&conn, "claude", "deepseek", NOW - 1000);
        }
        let (status, _) = refused(
            send_peer(
                &mut conn,
                &run1,
                "claude",
                "deepseek",
                "第十三条",
                None,
                NOW + 1000,
            ),
            "RATE_LIMIT",
        );
        assert_eq!(status, 429);
        // A different pair is unaffected.
        let ok = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "gemini",
            "换个人",
            None,
            NOW + 2000,
        ));
        assert_eq!(ok.queued[0].partner_id, "gemini");

        // Dispatches older than the 10 minute window do not count.
        let mut old = db();
        let old_run = user_msg(&mut old, "claude", "开始", NOW);
        claim_one(&mut old);
        for _ in 0..12 {
            seed_dispatch(&old, "claude", "deepseek", NOW - WINDOW_MS - 1000);
        }
        let ok = done(send_peer(
            &mut old,
            &old_run,
            "claude",
            "deepseek",
            "旧账不算",
            None,
            NOW + 1000,
        ));
        assert_eq!(ok.queued[0].partner_id, "deepseek");
    }

    #[test]
    fn depth_limit_blocks_the_fifth_hop() {
        let mut conn = db();
        let a = user_msg(&mut conn, "claude", "开始", NOW);
        assert_eq!(claim_one(&mut conn).run_id, a);

        done(send_peer(
            &mut conn,
            &a,
            "claude",
            "deepseek",
            "1",
            None,
            NOW + 1000,
        ));
        let b = latest_dispatch_run(&conn, "deepseek");
        assert_eq!(claim_one(&mut conn).run_id, b);

        done(send_peer(
            &mut conn,
            &b,
            "deepseek",
            "gemini",
            "2",
            None,
            NOW + 2000,
        ));
        let c = latest_dispatch_run(&conn, "gemini");
        assert_eq!(claim_one(&mut conn).run_id, c);

        done(send_peer(
            &mut conn,
            &c,
            "gemini",
            "codex",
            "3",
            None,
            NOW + 3000,
        ));
        let d = latest_dispatch_run(&conn, "codex");
        assert_eq!(claim_one(&mut conn).run_id, d);

        done(send_peer(
            &mut conn,
            &d,
            "codex",
            "claude",
            "4",
            None,
            NOW + 4000,
        ));
        let e = latest_dispatch_run(&conn, "claude");
        // Claude's first run is still running, so finish it before claiming the depth-4 run.
        complete(&mut conn, &a, "好了");
        let job = claim_one(&mut conn);
        assert_eq!(job.run_id, e);
        assert_eq!(job.peer.as_ref().expect("Job.peer").depth, 4);

        let chain = chain_of(&conn, &a);
        let depths: Vec<i64> = {
            let mut stmt = conn
                .prepare("SELECT depth FROM peer_dispatch WHERE chain_id=? ORDER BY depth")
                .unwrap();
            let rows = stmt.query_map([&chain], |r| r.get(0)).unwrap();
            rows.map(|r| r.unwrap()).collect()
        };
        assert_eq!(depths, vec![1, 2, 3, 4]);

        let msgs = count(&conn, "SELECT COUNT(*) FROM message", []);
        let runs = count(&conn, "SELECT COUNT(*) FROM run", []);
        let dispatches = count(&conn, "SELECT COUNT(*) FROM peer_dispatch", []);
        let rounds = chain_state(&conn, &chain).0;
        let (status, partners) = refused(
            send_peer(&mut conn, &e, "claude", "deepseek", "5", None, NOW + 5000),
            "DEPTH_LIMIT",
        );
        assert_eq!(status, 409);
        assert!(partners.is_none());
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message", []), msgs);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run", []), runs);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM peer_dispatch", []),
            dispatches
        );
        assert_eq!(chain_state(&conn, &chain).0, rounds);
    }

    // -----------------------------------------------------------------------------------------
    // Stopping a chain
    // -----------------------------------------------------------------------------------------

    #[test]
    fn stop_chain_interrupts_running_and_voids_queued() {
        let mut conn = db();
        let a = user_msg(&mut conn, "claude", "开始", NOW);
        assert_eq!(claim_one(&mut conn).run_id, a);
        let chain = chain_of(&conn, &a);

        let sent = done(send_peer(
            &mut conn,
            &a,
            "claude",
            "all",
            "大家一起",
            None,
            NOW + 1000,
        ));
        assert_eq!(sent.queued.len(), 3);
        let running = claim_one(&mut conn);
        let running_run = running.run_id.clone();
        let running_partner = running.partner_id.clone();
        let queued_partners: Vec<String> = sent
            .queued
            .iter()
            .filter(|q| q.partner_id != running_partner)
            .map(|q| q.partner_id.clone())
            .collect();
        assert_eq!(queued_partners.len(), 2);

        let tx = conn.transaction().unwrap();
        let stopped = stop_chain(&tx, CH, &chain, NOW + 2000).unwrap();
        tx.commit().unwrap();
        assert_eq!(stopped.chain_id, chain);
        // Claude's own run plus the one recipient that had started are interrupted;
        // the two waiting runs are voided.
        assert_eq!(stopped.interrupted, 2);
        assert_eq!(stopped.voided, 2);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM run WHERE chain_id=? AND status='interrupted'",
                [&chain]
            ),
            4
        );
        let (rounds, ended_at, end_reason) = chain_state(&conn, &chain);
        assert_eq!(rounds, 4);
        assert_eq!(ended_at, Some(NOW + 2000));
        assert_eq!(end_reason.as_deref(), Some("stopped"));

        // Every dispatched run leaves a notice, including queued work. No automatic wake.
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM message WHERE kind='system' AND peer_report_to='claude' AND text LIKE '%未执行%'",
                []
            ),
            2
        );
        let lane = activity::lane(&conn, CH, &running_partner).unwrap();
        assert_eq!(lane.steps.last().unwrap(), "interrupted.chain");
        let notice = last_system(&conn);
        assert!(notice.text.contains("这条派工链被停了"), "{}", notice.text);
        let meta = notice.peer.as_ref().expect("notice peer info");
        assert_eq!(meta.report_to, vec!["claude".to_owned()]);
        assert_eq!(meta.chain_id, chain);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM message WHERE kind='system' AND channel_id=?",
                [CH]
            ),
            3
        );
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(*) FROM peer_dispatch WHERE kind='report'",
                []
            ),
            0
        );

        for partner in &queued_partners {
            let lane = crate::activity::lane(&conn, CH, partner).unwrap();
            assert!(matches!(lane.phase, ActivityPhase::Interrupted));
        }
        let lane = crate::activity::lane(&conn, CH, &running_partner).unwrap();
        assert!(matches!(lane.phase, ActivityPhase::Interrupted));
        assert_eq!(lane.run_id.as_deref(), Some(running_run.as_str()));
        let lane = crate::activity::lane(&conn, CH, "claude").unwrap();
        assert!(matches!(lane.phase, ActivityPhase::Interrupted));

        // Stopping again is a no-op; the chain stays stopped at its original time.
        let tx = conn.transaction().unwrap();
        let again = stop_chain(&tx, CH, &chain, NOW + 3000).unwrap();
        tx.commit().unwrap();
        assert_eq!(again.interrupted, 0);
        assert_eq!(again.voided, 0);
        let (_, ended_at, end_reason) = chain_state(&conn, &chain);
        assert_eq!(ended_at, Some(NOW + 2000));
        assert_eq!(end_reason.as_deref(), Some("stopped"));

        // A run that is still marked running after the stop cannot dispatch on the stopped chain.
        conn.execute("UPDATE run SET status='running' WHERE id=?", [&a])
            .unwrap();
        let msgs = count(&conn, "SELECT COUNT(*) FROM message", []);
        let runs = count(&conn, "SELECT COUNT(*) FROM run", []);
        let (status, _) = refused(
            send_peer(
                &mut conn,
                &a,
                "claude",
                "deepseek",
                "继续",
                None,
                NOW + 4000,
            ),
            "CHAIN_STOPPED",
        );
        assert_eq!(status, 409);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message", []), msgs);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run", []), runs);
    }

    #[test]
    fn stop_chain_rejects_unknown_chain_or_wrong_channel() {
        let mut conn = db();
        let a = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        let chain = chain_of(&conn, &a);
        let tx = conn.transaction().unwrap();
        assert!(matches!(
            stop_chain(&tx, CH, "no-such-chain", NOW),
            Err(Error::Missing)
        ));
        assert!(matches!(
            stop_chain(&tx, "lab", &chain, NOW),
            Err(Error::Missing)
        ));
        assert!(matches!(
            stop_chain(&tx, "direct", &chain, NOW),
            Err(Error::Missing)
        ));
        drop(tx);
        // The real chain is untouched by the failed attempts.
        let (_, ended_at, end_reason) = chain_state(&conn, &chain);
        assert!(ended_at.is_none());
        assert!(end_reason.is_none());
    }

    fn cross(
        conn: &mut Connection,
        job: &Job,
        team: &str,
        wake: Option<&str>,
    ) -> Result<crate::wire::CrossTeamResult> {
        let tx = conn.transaction()?;
        let result = crate::cross_team::send(
            &tx,
            &crate::wire::CrossTeamSend {
                run_id: job.run_id.clone(),
                channel_id: job.channel_id.clone(),
                partner_id: job.partner_id.clone(),
                target_team_id: team.into(),
                message: "跨队".into(),
                to_partner_name: wake.map(str::to_owned),
            },
            NOW,
        )?;
        tx.commit()?;
        Ok(result)
    }

    #[test]
    fn cross_team_hops_survive_dispatch_and_report_with_separate_local_chains() {
        let mut conn = db();
        conn.execute(
            "INSERT INTO membership(team_id,partner_id) VALUES('lab','gemini')",
            [],
        )
        .unwrap();
        user_msg_at(&mut conn, "lab", Some("codex"), "开始", NOW);
        let root = claim_one(&mut conn);
        let first = chain_of(&conn, &root.run_id);
        assert_eq!(
            cross(&mut conn, &root, "home", Some("Claude")).unwrap().hop,
            1
        );
        let local = claim_one(&mut conn);
        let second = chain_of(&conn, &local.run_id);
        assert_ne!(first, second);
        assert_eq!(chain_state(&conn, &second).0, 2);
        let tx = conn.transaction().unwrap();
        stop_chain(&tx, "lab", &first, NOW).unwrap();
        tx.commit().unwrap();
        assert_eq!(active_chains(&conn, CH).unwrap()[0].chain_id, second);

        done(raw_send(
            &mut conn,
            sample(&local.run_id, "claude", "deepseek"),
            NOW,
        ));
        complete(&mut conn, &local.run_id, "已交办");
        let dispatched = claim_one(&mut conn);
        assert_eq!(chain_of(&conn, &dispatched.run_id), second);
        assert_eq!(cross(&mut conn, &dispatched, "lab", None).unwrap().hop, 2);
        assert_eq!(chain_state(&conn, &second).0, 3);
        complete(&mut conn, &dispatched.run_id, "查好了");
        let report = claim_one(&mut conn);
        assert_eq!(report.kind, "report");
        assert_eq!(chain_state(&conn, &second).0, 4);
        assert_eq!(
            cross(&mut conn, &report, "lab", Some("Gemini"))
                .unwrap()
                .hop,
            2
        );
        let back = claim_one(&mut conn);
        let third = chain_of(&conn, &back.run_id);
        assert_ne!(first, third);
        assert_eq!(chain_state(&conn, &third).0, 5);
        let mut input = sample(&back.run_id, "gemini", "codex");
        input.channel_id = "lab".into();
        done(raw_send(&mut conn, input, NOW));
        let next = claim_one(&mut conn);
        assert_eq!(chain_state(&conn, &third).0, 6);
        let before = conn.total_changes();
        assert!(matches!(
            cross(&mut conn, &next, "home", None),
            Err(Error::LoopLimit)
        ));
        assert_eq!(conn.total_changes(), before);
        assert_eq!(
            count(
                &conn,
                "SELECT COUNT(DISTINCT chain_id) FROM cross_team_message",
                []
            ),
            1
        );
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM cross_team_message", []),
            3
        );
    }

    #[test]
    fn wake_at_round_twelve_can_only_leave_notes() {
        let mut conn = db();
        let run = user_msg(&mut conn, "claude", "开始", NOW);
        let job = claim_one(&mut conn);
        let chain = chain_of(&conn, &run);
        conn.execute("UPDATE peer_chain SET rounds=11 WHERE id=?", [&chain])
            .unwrap();
        cross(&mut conn, &job, "lab", Some("Codex")).unwrap();
        let last = claim_one(&mut conn);
        let final_chain = chain_of(&conn, &last.run_id);
        assert_eq!(chain_state(&conn, &final_chain).0, MAX_CHAIN_ROUNDS);
        let before = conn.total_changes();
        assert!(matches!(
            cross(&mut conn, &last, "home", Some("Claude")),
            Err(Error::LoopLimit)
        ));
        assert_eq!(conn.total_changes(), before);
        assert_eq!(cross(&mut conn, &last, "home", None).unwrap().hop, 2);
        assert_eq!(chain_state(&conn, &final_chain).0, MAX_CHAIN_ROUNDS);
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM run", []), 2);
    }

    #[test]
    fn initial_recipients_share_the_round_limit_even_for_legacy_messages() {
        let mut conn = db();
        let mut ids = Vec::new();
        for i in 0..=MAX_CHAIN_ROUNDS {
            let id = format!("person-{i}");
            conn.execute(
                "INSERT INTO partner(id,device_id,provider,name,avatar) VALUES(?1,'desktop','custom',?1,'custom')",
                [&id],
            ).unwrap();
            conn.execute(
                "INSERT INTO membership(team_id,partner_id) VALUES('home',?)",
                [&id],
            )
            .unwrap();
            ids.push(id);
        }
        let mut input = SendMessage {
            request_id: new_id(),
            text: "一起处理".into(),
            draft_revision: None,
            recipient_ids: Some(ids.clone()),
            reply_to_id: None,
            attachments: None,
            reply_excerpt: None,
            injected_ids: None,
            note: None,
        };
        let tx = conn.transaction().unwrap();
        assert!(matches!(
            commands::send_tx(&tx, CH, &input, NOW, None, None),
            Err(Error::Invalid)
        ));
        assert_eq!(count(&tx, "SELECT COUNT(*) FROM run", []), 0);
        tx.rollback().unwrap();
        assert_eq!(count(&conn, "SELECT COUNT(*) FROM message", []), 0);
        let extra = ids.pop().unwrap();
        input.recipient_ids = Some(ids);
        let tx = conn.transaction().unwrap();
        commands::send_tx(&tx, CH, &input, NOW, None, None).unwrap();
        tx.commit().unwrap();
        let chain = active_chains(&conn, CH).unwrap().pop().unwrap();
        assert_eq!(chain.rounds, MAX_CHAIN_ROUNDS);
        assert_eq!(
            count(&conn, "SELECT COUNT(*) FROM run", []),
            MAX_CHAIN_ROUNDS
        );

        // Simulate pre-026 runs. Lazy creation cannot grandfather an oversized group.
        let tx = conn.transaction().unwrap();
        let mid: String = tx
            .query_row("SELECT message_id FROM run LIMIT 1", [], |r| r.get(0))
            .unwrap();
        tx.execute("UPDATE run SET chain_id=NULL", []).unwrap();
        tx.execute("DELETE FROM peer_chain", []).unwrap();
        let run = activity::enqueue(&tx, CH, &mid, &extra, NOW).unwrap();
        assert!(matches!(
            ensure_chain_for_run_tx(&tx, &run, CH, NOW),
            Err(Error::LoopLimit)
        ));
        assert_eq!(count(&tx, "SELECT COUNT(*) FROM peer_chain", []), 0);
        assert_eq!(
            count(
                &tx,
                "SELECT COUNT(*) FROM run WHERE chain_id IS NOT NULL",
                []
            ),
            0
        );
    }

    #[test]
    fn quota_held_chain_stays_visible_until_the_last_run_settles() {
        let mut conn = db();
        let run = user_msg(&mut conn, "claude", "等额度", NOW);
        let chain = chain_of(&conn, &run);
        let now = dispatch::now(&conn).unwrap();
        conn.execute(
            "INSERT INTO partner_limit(partner_id,limited_until,updated_at) VALUES('claude',?1,?2)",
            params![now + 60_000, now],
        )
        .unwrap();
        assert!(dispatch::claim(&mut conn).unwrap().is_none());
        assert_eq!(active_chains(&conn, CH).unwrap()[0].chain_id, chain);
        conn.execute("DELETE FROM partner_limit WHERE partner_id='claude'", [])
            .unwrap();
        assert_eq!(claim_one(&mut conn).run_id, run);
        assert_eq!(active_chains(&conn, CH).unwrap()[0].chain_id, chain);
        fail(&mut conn, &run);
        assert!(active_chains(&conn, CH).unwrap().is_empty());
    }

    #[test]
    fn active_chains_lists_only_open_chains_of_the_channel() {
        let mut conn = db();
        let a = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        let chain_a = chain_of(&conn, &a);
        complete(&mut conn, &a, "第一条完成");
        assert!(active_chains(&conn, CH).unwrap().is_empty());
        let b = user_msg_at(&mut conn, CH, Some("claude"), "第二条", NOW + 500);
        claim_one(&mut conn);
        let chain_b = chain_of(&conn, &b);
        assert_ne!(chain_a, chain_b);
        // An open chain in another team channel must not leak into this list.
        let lab = user_msg_at(&mut conn, "lab", Some("codex"), "实验室", NOW + 600);
        assert_ne!(chain_of(&conn, &lab), chain_a);

        // Close the first chain through the normal stop path; only the second stays open.
        let tx = conn.transaction().unwrap();
        stop_chain(&tx, CH, &chain_a, NOW + 1000).unwrap();
        tx.commit().unwrap();

        let active = active_chains(&conn, CH).unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].chain_id, chain_b);
        assert_eq!(active[0].rounds, 1);
        assert_eq!(active[0].max_rounds, 12);
        assert_eq!(active[0].max_rounds, MAX_CHAIN_ROUNDS);
        assert_eq!(active[0].started_at, NOW + 500);

        // Unknown and non-team channels are Missing, like the stop route.
        assert!(matches!(
            active_chains(&conn, "no-such"),
            Err(Error::Missing)
        ));
        assert!(matches!(
            active_chains(&conn, "direct"),
            Err(Error::Missing)
        ));
    }

    #[test]
    fn quota_state_marks_unreported_subscription_partners_uncertain_not_sufficient() {
        let conn = db();
        for id in ["claude", "codex", "gemini"] {
            let q = quota_state(&conn, id, NOW).unwrap();
            assert_eq!(q.used, None, "{id}");
            assert!(!q.fresh, "{id}");
            assert!(!q.sufficient, "{id}");
            assert!(q.uncertain, "{id}");
            assert_eq!(q.remaining, 100, "{id}");
        }
        // API partners have no quota window and stay sufficient (built-in deepseek + custom ones).
        for id in ["deepseek", "custom-demo"] {
            let q = quota_state(&conn, id, NOW).unwrap();
            assert_eq!(q.used, None, "{id}");
            assert!(!q.fresh, "{id}");
            assert!(q.sufficient, "{id}");
            assert!(!q.uncertain, "{id}");
            assert_eq!(q.remaining, 100, "{id}");
        }
        assert!(is_subscription_partner("claude"));
        assert!(is_subscription_partner("codex"));
        assert!(is_subscription_partner("gemini"));
        for id in ["qwen", "kimi", "copilot", "cursor", "opencode"] {
            assert!(is_subscription_partner(id));
        }
        assert!(!is_subscription_partner("deepseek"));
        assert!(!is_subscription_partner("custom-demo"));
    }

    #[test]
    fn quota_state_treats_expired_subscription_windows_as_just_reset() {
        let conn = db();
        conn.execute(
            "INSERT INTO temp.quota_window(partner,bucket,minutes,used,resets,observed)
             VALUES ('codex','primary',300,95,?1,?2)",
            params![NOW - 1000, NOW - 86_400_000],
        )
        .unwrap();
        let reset = quota_state(&conn, "codex", NOW).unwrap();
        assert_eq!(reset.used, None);
        assert!(!reset.fresh);
        assert!(reset.sufficient);
        assert!(!reset.uncertain);
        assert_eq!(reset.remaining, 100);

        // A window that has not reset yet (resets > now) with a stale observation is still
        // uncertain, not sufficient.
        conn.execute(
            "INSERT OR REPLACE INTO temp.quota_window(partner,bucket,minutes,used,resets,observed)
             VALUES ('codex','primary',300,95,?1,?2)",
            params![NOW + 60_000, NOW - QUOTA_FRESH_MS - 1000],
        )
        .unwrap();
        let stale = quota_state(&conn, "codex", NOW).unwrap();
        assert_eq!(stale.used, Some(95));
        assert!(!stale.sufficient);
        assert!(stale.uncertain);
    }

    #[test]
    fn auto_counts_expired_subscription_window_as_reset_before_unreported() {
        let mut conn = db();
        let run1 = user_msg(&mut conn, "claude", "开始", NOW);
        claim_one(&mut conn);
        conn.execute(
            "INSERT INTO temp.quota_window(partner,bucket,minutes,used,resets,observed)
             VALUES ('codex','primary',300,95,?1,?2)",
            params![NOW - 1000, NOW - 86_400_000],
        )
        .unwrap();

        // codex's only window has passed resets → just reset → sufficient like API deepseek;
        // a tie on remaining and last-dispatched breaks by id, so codex comes first.
        let first = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "auto",
            "一",
            None,
            NOW + 1000,
        ));
        assert_eq!(first.queued[0].partner_id, "codex");
        let picked = first.picked.as_ref().expect("picked");
        assert_eq!(picked.quota_used, 0);
        assert!(!picked.quota_fresh);

        // gemini never reported quota → uncertain; API deepseek is picked before it.
        let second = done(send_peer(
            &mut conn,
            &run1,
            "claude",
            "auto",
            "二",
            None,
            NOW + 2000,
        ));
        assert_eq!(second.queued[0].partner_id, "deepseek");
    }
}
